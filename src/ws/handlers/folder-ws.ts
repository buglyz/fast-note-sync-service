import { Codes } from "../../lib/code";
import { verifyPermissions } from "../../lib/permission";
import { toSafeAppCode } from "../../lib/security";
import { nowMilli } from "../../lib/time";
import { clampPipelineWindow } from "../../types/env";
import { WSSendAction } from "../../lib/ws-actions";
import { FolderService } from "../../services/folder-service";
import { VaultService } from "../../services/vault-service";
import { collectSyncBatch, handleSyncPageAck, storeSyncDownloadQueue } from "../pipeline";
import type { WSQueuedMessage, WsClientContext } from "../types";

interface FolderCheckItem {
  path: string;
  pathHash: string;
  mtime: number;
}

interface FolderDelItem {
  path: string;
  pathHash: string;
}

export async function handleFolderModify(
  ctx: WsClientContext,
  payload: Record<string, unknown>
): Promise<void> {
  const vault = String(payload.vault ?? "");
  const path = String(payload.path ?? "");
  const pathHash = typeof payload.pathHash === "string" ? payload.pathHash : "";
  const context = typeof payload.context === "string" ? payload.context : "";
  if (!vault || !path) {
    ctx.toResponse(Codes.ErrorInvalidParams.withDetails("vault and path are required"));
    return;
  }

  try {
    const folderSvc = new FolderService(ctx.env, ctx.clientMeta());
    const folder = await folderSvc.updateOrCreate(ctx.meta.uid, { vault, path, pathHash });

    ctx.toResponse(
      Codes.Success.withData({
        lastTime: folder.lastTime,
        path: folder.path,
        pathHash: folder.pathHash,
      })
        .withVault(vault)
        .withContext(context),
      WSSendAction.FolderModifyAck
    );

    ctx.broadcastResponse(
      Codes.Success.withData({
        path: folder.path,
        pathHash: folder.pathHash,
        ctime: folder.ctime,
        mtime: folder.mtime,
        lastTime: folder.lastTime,
      }).withVault(vault),
      true,
      WSSendAction.FolderSyncModify
    );
  } catch (e) {
    ctx.toResponse(toSafeAppCode(ctx.config, Codes.ErrorFolderModifyOrCreateFailed, e));
  }
}

export async function handleFolderDelete(
  ctx: WsClientContext,
  payload: Record<string, unknown>
): Promise<void> {
  const vault = String(payload.vault ?? "");
  const path = String(payload.path ?? "");
  const pathHash = typeof payload.pathHash === "string" ? payload.pathHash : "";
  const context = typeof payload.context === "string" ? payload.context : "";
  if (!vault || !path) {
    ctx.toResponse(Codes.ErrorInvalidParams.withDetails("vault and path are required"));
    return;
  }

  try {
    const folderSvc = new FolderService(ctx.env, ctx.clientMeta());
    const folder = await folderSvc.delete(ctx.meta.uid, { vault, path, pathHash });

    ctx.toResponse(
      Codes.Success.withData({
        lastTime: folder.lastTime,
        path: folder.path,
        pathHash: folder.pathHash,
      })
        .withVault(vault)
        .withContext(context),
      WSSendAction.FolderDeleteAck
    );

    ctx.broadcastResponse(
      Codes.Success.withData({
        path: folder.path,
        pathHash: folder.pathHash,
        ctime: folder.ctime,
        mtime: folder.mtime,
        lastTime: folder.lastTime,
      }).withVault(vault),
      true,
      WSSendAction.FolderSyncDelete
    );
  } catch (e) {
    ctx.toResponse(toSafeAppCode(ctx.config, Codes.ErrorFolderDeleteFailed, e));
  }
}

export async function handleFolderRename(
  ctx: WsClientContext,
  payload: Record<string, unknown>
): Promise<void> {
  const vault = String(payload.vault ?? "");
  const path = String(payload.path ?? "");
  const pathHash = typeof payload.pathHash === "string" ? payload.pathHash : "";
  const oldPath = String(payload.oldPath ?? "");
  const oldPathHash = typeof payload.oldPathHash === "string" ? payload.oldPathHash : "";
  const context = typeof payload.context === "string" ? payload.context : "";
  if (!vault || !path || !oldPath) {
    ctx.toResponse(Codes.ErrorInvalidParams.withDetails("vault, path and oldPath are required"));
    return;
  }

  try {
    const folderSvc = new FolderService(ctx.env, ctx.clientMeta());
    const { oldFolder, newFolder } = await folderSvc.rename(ctx.meta.uid, {
      vault,
      path,
      pathHash,
      oldPath,
      oldPathHash,
    });

    ctx.toResponse(
      Codes.Success.withData({
        lastTime: newFolder.lastTime,
        path: newFolder.path,
        pathHash: newFolder.pathHash,
      })
        .withVault(vault)
        .withContext(context),
      WSSendAction.FolderRenameAck
    );

    if (!oldFolder) {
      ctx.broadcastResponse(
        Codes.Success.withData({
          path: newFolder.path,
          pathHash: newFolder.pathHash,
          ctime: newFolder.ctime,
          mtime: newFolder.mtime,
          lastTime: newFolder.lastTime,
        }).withVault(vault),
        true,
        WSSendAction.FolderSyncModify
      );
      return;
    }

    ctx.broadcastResponse(
      Codes.Success.withData({
        path: newFolder.path,
        pathHash: newFolder.pathHash,
        ctime: newFolder.ctime,
        mtime: newFolder.mtime,
        oldPath: oldFolder.path,
        oldPathHash: oldFolder.pathHash,
        lastTime: newFolder.lastTime,
      }).withVault(vault),
      true,
      WSSendAction.FolderSyncRename
    );
  } catch (e) {
    ctx.toResponse(toSafeAppCode(ctx.config, Codes.ErrorFolderRenameFailed, e));
  }
}

export async function handleFolderSync(
  ctx: WsClientContext,
  payload: Record<string, unknown>
): Promise<void> {
  const vault = String(payload.vault ?? "");
  const context = String(payload.context ?? "");
  const lastTime = Number(payload.lastTime ?? 0);
  const batchIndex = Number(payload.batchIndex ?? 0);
  const totalBatches = Number(payload.totalBatches ?? 0);
  if (!vault) {
    ctx.toResponse(Codes.ErrorInvalidParams.withDetails("vault is required"));
    return;
  }

  const collected = collectSyncBatch<FolderCheckItem, FolderDelItem>(ctx, {
    typeName: "folder",
    batchAckAction: WSSendAction.FolderSyncBatchAck,
    context,
    vault,
    batchIndex,
    totalBatches,
    items: Array.isArray(payload.folders) ? (payload.folders as FolderCheckItem[]) : [],
    delItems: Array.isArray(payload.delFolders) ? (payload.delFolders as FolderDelItem[]) : [],
    missingItems: Array.isArray(payload.missingFolders)
      ? (payload.missingFolders as FolderDelItem[])
      : [],
  });
  if (!collected) return;

  const uid = ctx.meta.uid;
  const hasWrite = verifyPermissions(ctx.meta.scope, "ws", ctx.meta.clientType, "note_w");
  const vaultSvc = new VaultService(ctx.env);
  if (hasWrite) {
    await vaultSvc.getOrCreate(uid, vault);
  } else {
    const existingVault = await vaultSvc.getByName(uid, vault);
    if (!existingVault) {
      ctx.toResponse(
        Codes.Success.withData({
          lastTime: nowMilli(),
          needModifyCount: 0,
          needDeleteCount: 0,
        })
          .withVault(vault)
          .withContext(context),
        WSSendAction.FolderSyncEnd
      );
      return;
    }
  }
  const folderSvc = new FolderService(ctx.env, ctx.clientMeta());

  const cFolders = new Map<string, FolderCheckItem>();
  const cFoldersKeys = new Set<string>();
  for (const f of collected.items) {
    cFolders.set(f.pathHash, f);
    cFoldersKeys.add(f.pathHash);
  }

  const messageQueue: WSQueuedMessage[] = [];
  let needModifyCount = 0;
  let needDeleteCount = 0;
  const cDelKeys = new Set<string>();

  if (hasWrite) {
    for (const del of collected.delItems) {
      cDelKeys.add(del.pathHash);
      try {
        await folderSvc.get(uid, { vault, pathHash: del.pathHash });
        const deleted = await folderSvc.delete(uid, { vault, path: del.path, pathHash: del.pathHash });
        ctx.broadcastResponse(
          Codes.Success.withData({
            path: deleted.path,
            pathHash: deleted.pathHash,
            ctime: deleted.ctime,
            mtime: deleted.mtime,
            lastTime: deleted.lastTime,
          })
            .withVault(vault)
            .withContext(context),
          true,
          WSSendAction.FolderSyncDelete
        );
      } catch {
        ctx.broadcastResponse(
          Codes.Success.withData({
            path: del.path,
            pathHash: del.pathHash,
            ctime: 0,
            mtime: 0,
            lastTime: 0,
          })
            .withVault(vault)
            .withContext(context),
          true,
          WSSendAction.FolderSyncDelete
        );
      }
    }
  }

  if (lastTime > 0 && collected.missingItems.length > 0) {
    for (const m of collected.missingItems) {
      try {
        const folder = await folderSvc.get(uid, { vault, path: m.path, pathHash: m.pathHash });
        messageQueue.push({
          context,
          action: WSSendAction.FolderSyncModify,
          data: {
            path: folder.path,
            pathHash: folder.pathHash,
            ctime: folder.ctime,
            mtime: folder.mtime,
            lastTime: folder.lastTime,
          },
        });
        needModifyCount++;
        cDelKeys.add(folder.pathHash);
      } catch {
        // 不存在跳过
      }
    }
  }

  const syncStartTime = nowMilli();
  const list = await folderSvc.listByUpdatedTimestamp(uid, vault, lastTime);

  for (const folder of list) {
    if (cDelKeys.has(folder.pathHash)) continue;
    if (folder.action === "delete") {
      cFoldersKeys.delete(folder.pathHash);
      messageQueue.push({
        context,
        action: WSSendAction.FolderSyncDelete,
        data: {
          path: folder.path,
          pathHash: folder.pathHash,
          ctime: folder.ctime,
          mtime: folder.mtime,
          lastTime: folder.lastTime,
        },
      });
      needDeleteCount++;
    } else {
      cFoldersKeys.delete(folder.pathHash);
      if (!cFolders.has(folder.pathHash)) {
        messageQueue.push({
          context,
          action: WSSendAction.FolderSyncModify,
          data: {
            path: folder.path,
            pathHash: folder.pathHash,
            ctime: folder.ctime,
            mtime: folder.mtime,
            lastTime: folder.lastTime,
          },
        });
        needModifyCount++;
      }
    }
  }

  for (const ph of cFoldersKeys) {
    const f = cFolders.get(ph)!;
    // 墓碑闸门：服务端已删除目录不得复活
    if (await folderSvc.isDeleted(uid, vault, f.pathHash)) continue;
    if (!hasWrite) continue;
    try {
      const created = await folderSvc.updateOrCreate(uid, {
        vault,
        path: f.path,
        pathHash: f.pathHash,
      });
      ctx.broadcastResponse(
        Codes.Success.withData({
          path: created.path,
          pathHash: created.pathHash,
          ctime: created.ctime,
          mtime: created.mtime,
          lastTime: created.lastTime,
        })
          .withVault(vault)
          .withContext(context),
        true,
        WSSendAction.FolderSyncModify
      );
    } catch {
      // ignore single invalid folder
    }
  }

  ctx.toResponse(
    Codes.Success.withData({
      lastTime: syncStartTime,
      needModifyCount,
      needDeleteCount,
    })
      .withVault(vault)
      .withContext(context),
    WSSendAction.FolderSyncEnd
  );

  if (messageQueue.length > 0) {
    storeSyncDownloadQueue(ctx, {
      context,
      typeName: "folder",
      vault,
      messageQueue,
      pageSize: ctx.config.app.syncDownChunkNum > 0 ? ctx.config.app.syncDownChunkNum : 50,
      sentPage: 0,
      ackedPage: 0,
      window: ctx.meta.protoVersion >= 2 ? clampPipelineWindow(ctx.config.app.pipelineWindowDown) : 0,
      updatedAt: Date.now(),
    });
  }
}

export async function handleFolderSyncPageAck(
  ctx: WsClientContext,
  payload: Record<string, unknown>
): Promise<void> {
  await handleSyncPageAck(ctx, "folder", WSSendAction.FolderSyncEnd, {
    context: String(payload.context ?? ""),
    vault: String(payload.vault ?? ""),
    pageIndex: Number(payload.pageIndex ?? 0),
  });
}
