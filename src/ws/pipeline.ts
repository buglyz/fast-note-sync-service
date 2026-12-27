import { Codes } from "../lib/code";
import { WSSendAction } from "../lib/ws-actions";
import type { SyncDownloadEntry, WsClientContext } from "./types";
import { syncCacheKey } from "./pipeline-cache";

export {
  syncCacheKey,
  clearSyncCachesForClient,
  evictExpiredCaches,
  collectSyncBatch,
  storeSyncDownloadQueue,
} from "./pipeline-cache";

function getPageAction(typeName: SyncDownloadEntry["typeName"]): string {
  switch (typeName) {
    case "note":
      return WSSendAction.NoteSyncPage;
    case "file":
      return WSSendAction.FileSyncPage;
    case "setting":
      return WSSendAction.SettingSyncPage;
    case "folder":
      return WSSendAction.FolderSyncPage;
  }
}

/** 发送 entry.sentPage 指向的一页（页元数据 + 该页所有明细），返回是否为最后一页 */
async function sendSyncPage(
  ctx: WsClientContext,
  entry: SyncDownloadEntry
): Promise<boolean> {
  const page = entry.sentPage;
  const start = page * entry.pageSize;
  const end = Math.min(start + entry.pageSize, entry.messageQueue.length);
  const chunk = entry.messageQueue.slice(start, end);
  const isLast = end >= entry.messageQueue.length;

  // 按需批量回填该页内尚未加载正文的笔记（消除每页 200~800 路并发 D1 N+1 查询风暴）
  if (entry.fillContents) {
    const noteIds: number[] = [];
    for (const msg of chunk) {
      if (msg.noteId && msg.noteId > 0) noteIds.push(msg.noteId);
    }
    if (noteIds.length > 0) {
      try {
        const contentMap = await entry.fillContents(noteIds);
        for (const msg of chunk) {
          if (msg.noteId && msg.noteId > 0) {
            const content = contentMap.get(msg.noteId);
            if (content !== undefined) {
              msg.data = { ...msg.data, content };
            }
          }
        }
      } catch {
        // 批量回填失败保持降级不阻断分页推送
      }
    }
  } else if (entry.fillContent) {
    const fill = entry.fillContent;
    const tasks: Promise<void>[] = [];
    for (const msg of chunk) {
      if (msg.noteId && msg.noteId > 0) {
        tasks.push(
          fill(msg.noteId)
            .then((content) => {
              msg.data = { ...msg.data, content };
            })
            .catch(() => {})
        );
      }
    }
    if (tasks.length > 0) {
      await Promise.all(tasks);
    }
  }

  const pageAction = getPageAction(entry.typeName);
  const tagPageIndex = (c: typeof Codes.Success) =>
    ctx.meta.protoVersion >= 2 ? c.withPageIndex(page + 1) : c;

  // 1. 先发送分页元数据声明
  ctx.toResponse(
    tagPageIndex(
      Codes.Success.withData({
        pageIndex: page,
        pageSize: entry.pageSize,
        totalCount: chunk.length,
        isLast,
      })
    )
      .withVault(entry.vault)
      .withContext(entry.context),
    pageAction
  );

  // 2. 依次发送本页全部明细消息
  for (const msg of chunk) {
    ctx.toResponse(
      tagPageIndex(Codes.Success.withData(msg.data))
        .withVault(entry.vault)
        .withContext(msg.context),
      msg.action
    );
  }

  return isLast;
}

/** 推进下行滑动窗口（100% 对齐原版 ws_sync_download_cache.go pump） */
async function pumpWindow(
  ctx: WsClientContext,
  entry: SyncDownloadEntry
): Promise<void> {
  const window = entry.window < 1 ? 1 : entry.window;
  const totalPages = Math.ceil(entry.messageQueue.length / Math.max(1, entry.pageSize));
  while (entry.sentPage < totalPages && entry.sentPage < entry.ackedPage + window) {
    const isLast = await sendSyncPage(ctx, entry);
    entry.sentPage++;
    entry.updatedAt = Date.now();
    if (isLast) {
      ctx.getDownloadCache().delete(
        syncCacheKey(ctx.meta.uid, ctx.meta.traceId, entry.context, entry.typeName)
      );
      return;
    }
  }
}

/** 统一处理四类 *SyncPageAck（100% 复刻 handlePageAck 状态机） */
export async function handleSyncPageAck(
  ctx: WsClientContext,
  typeName: SyncDownloadEntry["typeName"],
  endAction: string,
  params: { context: string; vault: string; pageIndex: number }
): Promise<void> {
  const entry = ctx.getDownloadCache().get(
    syncCacheKey(ctx.meta.uid, ctx.meta.traceId, params.context, typeName)
  );
  if (!entry) {
    // 缓存过期/重启时主动回全 0 SyncEnd，防止客户端 15s 死循环重发
    const emptyEnd =
      typeName === "folder"
        ? { lastTime: 0, needModifyCount: 0, needDeleteCount: 0 }
        : {
            lastTime: 0,
            needUploadCount: 0,
            needModifyCount: 0,
            needSyncMtimeCount: 0,
            needDeleteCount: 0,
          };
    ctx.toResponse(
      Codes.Success.withData(emptyEnd)
        .withVault(params.vault)
        .withContext(params.context),
      endAction
    );
    return;
  }

  const pageIndex = params.pageIndex;
  if (pageIndex === -1) {
    entry.ackedPage = 0;
    await pumpWindow(ctx, entry);
    return;
  }

  if (pageIndex < entry.ackedPage - 1) {
    return;
  }

  if (pageIndex === entry.ackedPage - 1) {
    entry.sentPage = entry.ackedPage;
    await pumpWindow(ctx, entry);
    return;
  }

  if (pageIndex < entry.sentPage) {
    entry.ackedPage = pageIndex + 1;
    entry.updatedAt = Date.now();
    await pumpWindow(ctx, entry);
  }
}
