import { Codes } from "../lib/code";
import { WSSendAction } from "../lib/ws-actions";
import type { SyncBatchEntry, SyncDownloadEntry, WsClientContext } from "./types";

const SYNC_BATCH_TTL_MS = 5 * 60 * 1000;
const SYNC_DOWNLOAD_TTL_MS = 30 * 60 * 1000;
const MAX_TOTAL_BATCHES = 500;
const MAX_SYNC_BATCH_ITEMS = 50_000;
const MAX_CACHE_ENTRIES_PER_CLIENT = 8;

function enforcePerClientLimit<T extends { updatedAt: number }>(
  cache: Map<string, T>,
  uid: number,
  traceId: string,
  incomingKey: string
): void {
  if (cache.has(incomingKey)) return;
  const prefix = `${uid}:${traceId}:`;
  let count = 0;
  let oldestKey: string | null = null;
  let oldestTs = Infinity;
  for (const [k, v] of cache.entries()) {
    if (!k.startsWith(prefix)) continue;
    count++;
    if (v.updatedAt < oldestTs) {
      oldestTs = v.updatedAt;
      oldestKey = k;
    }
  }
  if (count >= MAX_CACHE_ENTRIES_PER_CLIENT && oldestKey) {
    cache.delete(oldestKey);
  }
}

export function syncCacheKey(
  uid: number,
  traceId: string,
  context: string,
  typeName: string
): string {
  return `${uid}:${traceId}:${context}:${typeName}`;
}

/** 连接关闭或被踢下线时清理该连接的同步缓存条目，避免内存泄漏与残留消费 */
export function clearSyncCachesForClient(
  batchCache: Map<string, SyncBatchEntry>,
  downloadCache: Map<string, SyncDownloadEntry>,
  uid: number,
  traceId: string
): void {
  const prefix = `${uid}:${traceId}:`;
  for (const k of Array.from(batchCache.keys())) {
    if (k.startsWith(prefix)) batchCache.delete(k);
  }
  for (const k of Array.from(downloadCache.keys())) {
    if (k.startsWith(prefix)) downloadCache.delete(k);
  }
}

export function evictExpiredCaches(
  batchCache: Map<string, SyncBatchEntry>,
  downloadCache: Map<string, SyncDownloadEntry>
): void {
  const now = Date.now();
  for (const [k, v] of batchCache.entries()) {
    if (now - v.updatedAt > SYNC_BATCH_TTL_MS) batchCache.delete(k);
  }
  for (const [k, v] of downloadCache.entries()) {
    if (now - v.updatedAt > SYNC_DOWNLOAD_TTL_MS) downloadCache.delete(k);
  }
}

/**
 * 统一处理四类 Sync 上行分批收集（Note/File/Setting/Folder）
 * 返回 null 表示批次未集齐（已发送 BatchAck，等待后续批次）；
 * 返回聚合后的数组表示全部批次已齐，可以进入差量比对。
 */
export function collectSyncBatch<TItem, TDel>(
  ctx: WsClientContext,
  opts: {
    typeName: "note" | "file" | "setting" | "folder";
    batchAckAction: string;
    context: string;
    vault: string;
    batchIndex: number;
    totalBatches: number;
    items: TItem[];
    delItems: TDel[];
    missingItems: TDel[];
  }
): { items: TItem[]; delItems: TDel[]; missingItems: TDel[] } | null {
  if (!opts.totalBatches || opts.totalBatches <= 1) {
    return {
      items: opts.items,
      delItems: opts.delItems,
      missingItems: opts.missingItems,
    };
  }

  if (
    !Number.isInteger(opts.totalBatches) ||
    opts.totalBatches > MAX_TOTAL_BATCHES ||
    !Number.isInteger(opts.batchIndex) ||
    opts.batchIndex < 0 ||
    opts.batchIndex >= opts.totalBatches
  ) {
    ctx.toResponse(
      Codes.ErrorInvalidParams.withDetails("Invalid sync batchIndex or totalBatches")
        .withVault(opts.vault)
        .withContext(opts.context)
    );
    return null;
  }

  const cache = ctx.getBatchCache();
  const key = syncCacheKey(ctx.meta.uid, ctx.meta.traceId, opts.context, opts.typeName);
  let entry = cache.get(key);
  if (!entry) {
    enforcePerClientLimit(cache, ctx.meta.uid, ctx.meta.traceId, key);
    entry = {
      items: [],
      delItems: [],
      missingItems: [],
      receivedCount: 0,
      totalBatches: opts.totalBatches,
      receivedIndexes: new Set<number>(),
      updatedAt: Date.now(),
    };
    cache.set(key, entry);
  }

  if (!entry.receivedIndexes.has(opts.batchIndex)) {
    const nextTotalItems =
      entry.items.length +
      entry.delItems.length +
      entry.missingItems.length +
      opts.items.length +
      opts.delItems.length +
      opts.missingItems.length;
    if (nextTotalItems > MAX_SYNC_BATCH_ITEMS) {
      cache.delete(key);
      ctx.toResponse(
        Codes.ErrorInvalidParams.withDetails("Sync batch exceeds maximum item limit")
          .withVault(opts.vault)
          .withContext(opts.context)
      );
      return null;
    }
    entry.receivedIndexes.add(opts.batchIndex);
    entry.items.push(...opts.items);
    entry.delItems.push(...opts.delItems);
    entry.missingItems.push(...opts.missingItems);
    entry.receivedCount++;
    entry.updatedAt = Date.now();
  }

  // 无条件先发 BatchAck（包括最后一批），确保新老客户端均可正确推进窗口
  ctx.toResponse(
    Codes.Success.withData({
      context: opts.context,
      batchIndex: opts.batchIndex,
    })
      .withVault(opts.vault)
      .withContext(opts.context),
    opts.batchAckAction
  );

  if (entry.receivedCount < entry.totalBatches) {
    return null;
  }

  cache.delete(key);
  return {
    items: entry.items as TItem[],
    delItems: entry.delItems as TDel[],
    missingItems: entry.missingItems as TDel[],
  };
}

/** 启动下行分页缓存（等待客户端发 pageIndex = -1 首次拉取） */
export function storeSyncDownloadQueue(
  ctx: WsClientContext,
  entry: SyncDownloadEntry
): void {
  if (entry.messageQueue.length === 0) return;
  const cache = ctx.getDownloadCache();
  const key = syncCacheKey(ctx.meta.uid, ctx.meta.traceId, entry.context, entry.typeName);
  enforcePerClientLimit(cache, ctx.meta.uid, ctx.meta.traceId, key);
  cache.set(key, entry);
}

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
