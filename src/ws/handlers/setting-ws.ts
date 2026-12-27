import { Codes } from "../../lib/code";
import { verifyPermissions } from "../../lib/permission";
import { toSafeAppCode } from "../../lib/security";
import { nowMilli } from "../../lib/time";
import { clampPipelineWindow } from "../../types/env";
import { WSSendAction } from "../../lib/ws-actions";
import { SettingService } from "../../services/setting-service";
import { VaultService } from "../../services/vault-service";
import { collectSyncBatch, handleSyncPageAck, storeSyncDownloadQueue } from "../pipeline";
import type { WSQueuedMessage, WsClientContext } from "../types";

interface SettingCheckItem {
  path: string;
  pathHash: string;
  contentHash: string;
  mtime: number;
}

interface SettingDelItem {
  path: string;
  pathHash: string;
}

export async function handleSettingModify(
  ctx: WsClientContext,
  payload: Record<string, unknown>
): Promise<void> {
  const vault = String(payload.vault ?? "");
  const path = String(payload.path ?? "");
  const pathHash = String(payload.pathHash ?? "");
  const content = String(payload.content ?? "");
  const contentHash = String(payload.contentHash ?? "");
  const ctime = Number(payload.ctime ?? 0);
  const mtime = Number(payload.mtime ?? 0);
  const context = String(payload.context ?? "");
  if (!vault || !path) {
    ctx.toResponse(Codes.ErrorInvalidParams.withDetails("vault and path are required"));
    return;
  }

  try {
    const uid = ctx.meta.uid;
    await new VaultService(ctx.env).getOrCreate(uid, vault);
    const svc = new SettingService(ctx.env, ctx.config, ctx.clientMeta());
    const { mode, setting: check } = await svc.updateCheck(uid, {
      vault,
      path,
      pathHash,
      contentHash,
      ctime,
      mtime,
    });

    if (mode === "Create" || mode === "UpdateContent") {
      const { setting } = await svc.modifyOrCreate(
        uid,
        { vault, path, pathHash, content, contentHash, ctime, mtime },
        true
      );
      ctx.toResponse(
        Codes.Success.withData({
          lastTime: setting.lastTime,
          path: setting.path,
          pathHash: setting.pathHash,
        })
          .withVault(vault)
          .withContext(context),
        WSSendAction.SettingModifyAck
      );
      ctx.broadcastResponse(
        Codes.Success.withData({
          vault,
          path: setting.path,
          pathHash: setting.pathHash,
          content: setting.content,
          contentHash: setting.contentHash,
          ctime: setting.ctime,
          mtime: setting.mtime,
          lastTime: setting.lastTime,
        }).withVault(vault),
        true,
        WSSendAction.SettingSyncModify
      );
      return;
    }

    if (mode === "UpdateMtime" && check) {
      ctx.toResponse(
        Codes.Success.withData({
          lastTime: check.lastTime,
          path: check.path,
          pathHash: check.pathHash,
        })
          .withVault(vault)
          .withContext(context),
        WSSendAction.SettingModifyAck
      );
      return;
    }

    ctx.toResponse(
      Codes.SuccessNoUpdate.withData({
        lastTime: check?.lastTime ?? mtime,
        path,
        pathHash,
      })
        .withVault(vault)
        .withContext(context),
      WSSendAction.SettingModifyAck
    );
  } catch (e) {
    ctx.toResponse(toSafeAppCode(ctx.config, Codes.ErrorSettingModifyOrCreateFailed, e));
  }
}

export async function handleSettingCheck(
  ctx: WsClientContext,
  payload: Record<string, unknown>
): Promise<void> {
  const vault = String(payload.vault ?? "");
  const path = String(payload.path ?? "");
  const pathHash = String(payload.pathHash ?? "");
  const contentHash = String(payload.contentHash ?? "");
  const ctime = Number(payload.ctime ?? 0);
  const mtime = Number(payload.mtime ?? 0);
  if (!vault || !path || !pathHash) {
    ctx.toResponse(Codes.ErrorInvalidParams.withDetails("vault, path and pathHash are required"));
    return;
  }

  try {
    const uid = ctx.meta.uid;
    const vaultRow = await new VaultService(ctx.env).getByName(uid, vault);
    if (!vaultRow) {
      ctx.toResponse(
        Codes.Success.withData({ path }).withVault(vault),
        WSSendAction.SettingSyncNeedUpload
      );
      return;
    }
    const svc = new SettingService(ctx.env, ctx.config, ctx.clientMeta());
    const { mode, setting } = await svc.updateCheck(uid, {
      vault,
      path,
      pathHash,
      contentHash,
      ctime,
      mtime,
    });

    if (mode === "Create" || mode === "UpdateContent") {
      ctx.toResponse(
        Codes.Success.withData({ path: setting?.path ?? path }).withVault(vault),
        WSSendAction.SettingSyncNeedUpload
      );
      return;
    }
    if (mode === "UpdateMtime" && setting) {
      ctx.toResponse(
        Codes.Success.withData({
          path: setting.path,
          ctime: setting.ctime,
          mtime: setting.mtime,
          lastTime: setting.lastTime,
        }).withVault(vault),
        WSSendAction.SettingSyncMtime
      );
      return;
    }
    ctx.toResponse(Codes.SuccessNoUpdate.withVault(vault));
  } catch (e) {
    ctx.toResponse(toSafeAppCode(ctx.config, Codes.ErrorSettingUpdateCheckFailed, e));
  }
}

export async function handleSettingDelete(
  ctx: WsClientContext,
  payload: Record<string, unknown>
): Promise<void> {
  const vault = String(payload.vault ?? "");
  const path = String(payload.path ?? "");
  const pathHash = String(payload.pathHash ?? "");
  const context = String(payload.context ?? "");
  if (!vault || !path) {
    ctx.toResponse(Codes.ErrorInvalidParams.withDetails("vault and path are required"));
    return;
  }

  try {
    const uid = ctx.meta.uid;
    await new VaultService(ctx.env).getOrCreate(uid, vault);
    const svc = new SettingService(ctx.env, ctx.config, ctx.clientMeta());
    const setting = await svc.delete(uid, { vault, path, pathHash });

    ctx.toResponse(
      Codes.Success.withData({
        lastTime: setting.lastTime,
        path: setting.path,
        pathHash: setting.pathHash,
      })
        .withVault(vault)
        .withContext(context),
      WSSendAction.SettingDeleteAck
    );
    ctx.broadcastResponse(
      Codes.Success.withData({
        path: setting.path,
        pathHash: setting.pathHash,
        ctime: setting.ctime,
        mtime: setting.mtime,
        lastTime: setting.lastTime,
      }).withVault(vault),
      true,
      WSSendAction.SettingSyncDelete
    );
  } catch (e) {
    ctx.toResponse(toSafeAppCode(ctx.config, Codes.ErrorSettingDeleteFailed, e));
  }
}

export async function handleSettingClear(
  ctx: WsClientContext,
  payload: Record<string, unknown>
): Promise<void> {
  const vault = String(payload.vault ?? "");
  if (!vault) {
    ctx.toResponse(Codes.ErrorInvalidParams.withDetails("vault is required"));
    return;
  }
  try {
    const svc = new SettingService(ctx.env, ctx.config, ctx.clientMeta());
    await svc.clearByVault(ctx.meta.uid, vault);
    ctx.broadcastResponse(
      Codes.Success.withData(null).withVault(vault),
      false,
      WSSendAction.SettingSyncClear
    );
  } catch (e) {
    ctx.toResponse(toSafeAppCode(ctx.config, Codes.ErrorSettingDeleteFailed, e));
  }
}

export async function handleSettingRePush(
  ctx: WsClientContext,
  payload: Record<string, unknown>
): Promise<void> {
  const vault = String(payload.vault ?? "");
  const path = String(payload.path ?? "");
  const pathHash = String(payload.pathHash ?? "");
  if (!vault) return;

  const uid = ctx.meta.uid;
  const vaultRow = await new VaultService(ctx.env).getByName(uid, vault);
  if (!vaultRow) {
    ctx.toResponse(
      Codes.Success.withData({ path, pathHash, ctime: 0, mtime: 0, lastTime: 0 }).withVault(vault),
      WSSendAction.SettingSyncDelete
    );
    return;
  }
  const svc = new SettingService(ctx.env, ctx.config, ctx.clientMeta());

  try {
    const setting = await svc.get(uid, { vault, path, pathHash });
    ctx.toResponse(
      Codes.Success.withData({
        vault,
        path: setting.path,
        pathHash: setting.pathHash,
        content: setting.content,
        contentHash: setting.contentHash,
        ctime: setting.ctime,
        mtime: setting.mtime,
        lastTime: setting.lastTime,
      }).withVault(vault),
      WSSendAction.SettingSyncModify
    );
  } catch {
    ctx.toResponse(
      Codes.Success.withData({ path, pathHash, ctime: 0, mtime: 0, lastTime: 0 }).withVault(vault),
      WSSendAction.SettingSyncDelete
    );
  }
}

export async function handleSettingSync(
  ctx: WsClientContext,
  payload: Record<string, unknown>
): Promise<void> {
  const vault = String(payload.vault ?? "");
  const context = String(payload.context ?? "");
  const lastTime = Number(payload.lastTime ?? 0);
  const cover = Boolean(payload.cover);
  const batchIndex = Number(payload.batchIndex ?? 0);
  const totalBatches = Number(payload.totalBatches ?? 0);
  if (!vault) {
    ctx.toResponse(Codes.ErrorInvalidParams.withDetails("vault is required"));
    return;
  }

  const collected = collectSyncBatch<SettingCheckItem, SettingDelItem>(ctx, {
    typeName: "setting",
    batchAckAction: WSSendAction.SettingSyncBatchAck,
    context,
    vault,
    batchIndex,
    totalBatches,
    items: Array.isArray(payload.settings) ? (payload.settings as SettingCheckItem[]) : [],
    delItems: Array.isArray(payload.delSettings) ? (payload.delSettings as SettingDelItem[]) : [],
    missingItems: Array.isArray(payload.missingSettings)
      ? (payload.missingSettings as SettingDelItem[])
      : [],
  });
  if (!collected) return;

  const uid = ctx.meta.uid;
  const hasWrite = verifyPermissions(ctx.meta.scope, "ws", ctx.meta.clientType, "config_w");
  const vaultSvc = new VaultService(ctx.env);
  const syncStartTime = nowMilli();
  if (hasWrite) {
    await vaultSvc.getOrCreate(uid, vault);
  } else {
    const existingVault = await vaultSvc.getByName(uid, vault);
    if (!existingVault) {
      ctx.toResponse(
        Codes.Success.withData({
          lastTime: syncStartTime,
          needUploadCount: 0,
          needModifyCount: 0,
          needSyncMtimeCount: 0,
          needDeleteCount: 0,
        })
          .withVault(vault)
          .withContext(context),
        WSSendAction.SettingSyncEnd
      );
      return;
    }
  }
  const svc = new SettingService(ctx.env, ctx.config, ctx.clientMeta());

  const list = await svc.sync(uid, vault, lastTime);

  const cMap = new Map<string, SettingCheckItem>();
  const cKeys = new Set<string>();
  for (const s of collected.items) {
    cMap.set(s.pathHash, s);
    cKeys.add(s.pathHash);
  }

  const messageQueue: WSQueuedMessage[] = [];
  let needUploadCount = 0;
  let needModifyCount = 0;
  let needSyncMtimeCount = 0;
  let needDeleteCount = 0;
  const cDelKeys = new Set<string>();

  if (hasWrite) {
    for (const del of collected.delItems) {
      cDelKeys.add(del.pathHash);
      try {
        await svc.get(uid, { vault, pathHash: del.pathHash });
        const deleted = await svc.delete(uid, { vault, path: del.path, pathHash: del.pathHash });
        ctx.broadcastResponse(
          Codes.Success.withData({
            path: deleted.path,
            pathHash: deleted.pathHash,
            ctime: deleted.ctime,
            mtime: deleted.mtime,
            lastTime: deleted.lastTime,
          }).withVault(vault),
          true,
          WSSendAction.SettingSyncDelete
        );
      } catch {
        ctx.broadcastResponse(
          Codes.Success.withData({
            path: del.path,
            pathHash: del.pathHash,
            ctime: 0,
            mtime: 0,
            lastTime: 0,
          }).withVault(vault),
          true,
          WSSendAction.SettingSyncDelete
        );
      }
    }
  }

  if (lastTime > 0 && collected.missingItems.length > 0) {
    for (const m of collected.missingItems) {
      try {
        const s = await svc.get(uid, { vault, pathHash: m.pathHash });
        messageQueue.push({
          context,
          action: WSSendAction.SettingSyncModify,
          data: {
            vault,
            path: s.path,
            pathHash: s.pathHash,
            content: s.content,
            contentHash: s.contentHash,
            ctime: s.ctime,
            mtime: s.mtime,
            lastTime: s.lastTime,
          },
        });
        needModifyCount++;
        cDelKeys.add(s.pathHash);
      } catch {
        // skip
      }
    }
  }

  for (const s of list) {
    if (cDelKeys.has(s.pathHash)) continue;
    if (s.action === "delete") {
      cKeys.delete(s.pathHash);
      messageQueue.push({
        context,
        action: WSSendAction.SettingSyncDelete,
        data: {
          path: s.path,
          pathHash: s.pathHash,
          ctime: s.ctime,
          mtime: s.mtime,
          lastTime: s.lastTime,
        },
      });
      needDeleteCount++;
      continue;
    }

    const cs = cMap.get(s.pathHash);
    if (cs) {
      cKeys.delete(s.pathHash);
      if (s.contentHash === cs.contentHash && s.mtime === cs.mtime) continue;
      if (cover || (s.contentHash !== cs.contentHash && s.mtime >= cs.mtime)) {
        messageQueue.push({
          context,
          action: WSSendAction.SettingSyncModify,
          data: {
            vault,
            path: s.path,
            pathHash: s.pathHash,
            content: s.content,
            contentHash: s.contentHash,
            ctime: s.ctime,
            mtime: s.mtime,
            lastTime: s.lastTime,
          },
        });
        needModifyCount++;
      } else if (s.contentHash !== cs.contentHash) {
        messageQueue.push({
          context,
          action: WSSendAction.SettingSyncNeedUpload,
          data: { path: s.path },
        });
        needUploadCount++;
      } else {
        messageQueue.push({
          context,
          action: WSSendAction.SettingSyncMtime,
          data: { path: s.path, ctime: s.ctime, mtime: s.mtime, lastTime: s.lastTime },
        });
        needSyncMtimeCount++;
      }
    } else {
      messageQueue.push({
        context,
        action: WSSendAction.SettingSyncModify,
        data: {
          vault,
          path: s.path,
          pathHash: s.pathHash,
          content: s.content,
          contentHash: s.contentHash,
          ctime: s.ctime,
          mtime: s.mtime,
          lastTime: s.lastTime,
        },
      });
      needModifyCount++;
    }
  }

  for (const ph of cKeys) {
    const cs = cMap.get(ph)!;
    if (hasWrite) {
      messageQueue.push({
        context,
        action: WSSendAction.SettingSyncNeedUpload,
        data: { path: cs.path },
      });
      needUploadCount++;
    }
  }

  ctx.toResponse(
    Codes.Success.withData({
      lastTime: syncStartTime,
      needUploadCount,
      needModifyCount,
      needSyncMtimeCount,
      needDeleteCount,
    })
      .withVault(vault)
      .withContext(context),
    WSSendAction.SettingSyncEnd
  );

  if (messageQueue.length > 0) {
    storeSyncDownloadQueue(ctx, {
      context,
      typeName: "setting",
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

export async function handleSettingSyncPageAck(
  ctx: WsClientContext,
  payload: Record<string, unknown>
): Promise<void> {
  await handleSyncPageAck(ctx, "setting", WSSendAction.SettingSyncEnd, {
    context: String(payload.context ?? ""),
    vault: String(payload.vault ?? ""),
    pageIndex: Number(payload.pageIndex ?? 0),
  });
}
