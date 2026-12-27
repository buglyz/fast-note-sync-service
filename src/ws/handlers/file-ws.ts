import { Codes, isAppCode } from "../../lib/code";
import { encodeHash32 } from "../../lib/hash";
import { verifyPermissions, verifyVaultAccess } from "../../lib/permission";
import { guessContentType, validateSafeRelPath } from "../../lib/path";
import { toSafeAppCode } from "../../lib/security";
import { ceilDiv, nowMilli, parseSizeBytes } from "../../lib/time";
import { clampPipelineWindow } from "../../types/env";
import { decodeFileChunkPayload, encodeFileChunkFrame, WSSendAction } from "../../lib/ws-actions";
import { FileService } from "../../services/file-service";
import { VaultService } from "../../services/vault-service";
import { collectSyncBatch, handleSyncPageAck, storeSyncDownloadQueue } from "../pipeline";
import type { UploadChunkSession, WSQueuedMessage, WsClientContext } from "../types";

const MAX_WS_UPLOAD_FILE_BYTES = 100 * 1024 * 1024; // 100MB 单文件上限

interface FileCheckItem {
  path: string;
  pathHash: string;
  contentHash: string;
  size: number;
  mtime: number;
  ctime: number;
}

interface FileDelItem {
  path: string;
  pathHash: string;
}

function getChunkSize(ctx: WsClientContext): number {
  return parseSizeBytes(ctx.config.app.fileChunkSize, 512 * 1024);
}

async function createOrReuseUploadSession(
  ctx: WsClientContext,
  opts: {
    vault: string;
    path: string;
    pathHash: string;
    contentHash: string;
    size: number;
    ctime: number;
    mtime: number;
    context: string;
  }
): Promise<UploadChunkSession> {
  const uid = ctx.meta.uid;
  const existing = ctx.getUploadSessionByPathHash(uid, opts.pathHash);
  if (
    existing &&
    !existing.isCompleted &&
    existing.contentHash === opts.contentHash &&
    existing.vault === opts.vault &&
    existing.size === opts.size
  ) {
    existing.context = opts.context;
    return existing;
  }

  await ctx.cleanUploadSessionsByPathHash(uid, opts.pathHash);

  const sessionId = crypto.randomUUID();
  const chunkSize = getChunkSize(ctx);
  const totalChunks = ceilDiv(opts.size, chunkSize);

  const session: UploadChunkSession = {
    id: sessionId,
    uid,
    vault: opts.vault,
    path: opts.path,
    pathHash: opts.pathHash,
    contentHash: opts.contentHash,
    size: opts.size,
    ctime: opts.ctime,
    mtime: opts.mtime,
    chunkSize,
    totalChunks,
    uploadedChunks: new Set<number>(),
    uploadedBytes: 0,
    createdAt: Date.now(),
    isCompleted: false,
    context: opts.context,
    r2TempPrefix: `temp/uploads/${sessionId}`,
  };
  ctx.setUploadSession(uid, session);
  return session;
}

export async function handleFileUploadCheck(
  ctx: WsClientContext,
  payload: Record<string, unknown>
): Promise<void> {
  const vault = String(payload.vault ?? "");
  const path = String(payload.path ?? "");
  const contentHash = String(payload.contentHash ?? "");
  const size = Number(payload.size ?? 0);
  const ctime = Number(payload.ctime ?? 0);
  const mtime = Number(payload.mtime ?? 0);
  const context = String(payload.context ?? "");

  if (!vault || !path || !contentHash || !mtime || !ctime) {
    ctx.toResponse(Codes.ErrorInvalidParams.withDetails("vault, path, pathHash, contentHash, ctime, mtime are required"));
    return;
  }
  if (!Number.isInteger(size) || size < 0 || size > MAX_WS_UPLOAD_FILE_BYTES) {
    ctx.toResponse(Codes.ErrorInvalidParams.withDetails("Invalid file size"));
    return;
  }
  if (!validateSafeRelPath(path)) {
    ctx.toResponse(Codes.ErrorInvalidPath);
    return;
  }
  const pathHash = encodeHash32(path);

  try {
    const uid = ctx.meta.uid;
    const vaultRow = await new VaultService(ctx.env).getByName(uid, vault);
    if (!vaultRow) {
      ctx.toResponse(Codes.ErrorVaultNotFound);
      return;
    }
    const fileSvc = new FileService(ctx.env, ctx.config, ctx.clientMeta());
    const { mode, file } = await fileSvc.uploadCheck(uid, {
      vault,
      path,
      pathHash,
      contentHash,
      size,
      ctime,
      mtime,
    });

    if (mode === "Create" || mode === "UpdateContent") {
      const session = await createOrReuseUploadSession(ctx, {
        vault,
        path,
        pathHash,
        contentHash,
        size,
        ctime,
        mtime,
        context,
      });
      ctx.toResponse(
        Codes.Success.withData({
          path: session.path,
          pathHash: session.pathHash,
          sessionId: session.id,
          chunkSize: session.chunkSize,
        })
          .withVault(vault)
          .withContext(context),
        WSSendAction.FileUpload
      );
      return;
    }

    if (mode === "UpdateMtime" && file) {
      ctx.toResponse(
        Codes.Success.withData({
          path: file.path,
          ctime: file.ctime,
          mtime: file.mtime,
          lastTime: file.lastTime,
        })
          .withVault(vault)
          .withContext(context),
        WSSendAction.FileSyncMtime
      );
      return;
    }

    ctx.toResponse(Codes.SuccessNoUpdate.withVault(vault).withContext(context));
  } catch (e) {
    ctx.toResponse(toSafeAppCode(ctx.config, Codes.ErrorFileUploadCheckFailed, e));
  }
}

async function deleteTempChunks(ctx: WsClientContext, session: UploadChunkSession): Promise<void> {
  const keys = Array.from(session.uploadedChunks).map((idx) => `${session.r2TempPrefix}/${idx}`);
  if (keys.length === 0) return;
  for (let i = 0; i < keys.length; i += 500) {
    await ctx.env.BUCKET.delete(keys.slice(i, i + 500)).catch(() => {});
  }
}

/** 将多个已上传到 R2 temp 前缀的分片合并写入最终 R2 对象（Workers 环境零缓冲流式拼接） */
async function assembleChunksToR2(
  ctx: WsClientContext,
  session: UploadChunkSession,
  finalR2Key: string,
  singleChunkData?: Uint8Array
): Promise<void> {
  const contentType = guessContentType(session.path);

  if (singleChunkData !== undefined) {
    await ctx.env.BUCKET.put(finalR2Key, singleChunkData, {
      httpMetadata: { contentType },
    });
    return;
  }

  const chunkKeys: string[] = [];
  for (let i = 0; i < session.totalChunks; i++) {
    chunkKeys.push(`${session.r2TempPrefix}/${i}`);
  }

  try {
    // Workers 运行时使用 FixedLengthStream 零内存流式写入 R2；测试环境降级 Uint8Array 拼接
    if (typeof FixedLengthStream !== "undefined") {
      const fls = new FixedLengthStream(session.uploadedBytes);
      const writer = fls.writable.getWriter();
      const putPromise = ctx.env.BUCKET.put(finalR2Key, fls.readable, {
        httpMetadata: { contentType },
      });

      try {
        for (const k of chunkKeys) {
          const obj = await ctx.env.BUCKET.get(k);
          if (!obj) throw new Error(`Missing uploaded chunk: ${k}`);
          const bytes = new Uint8Array(await obj.arrayBuffer());
          await writer.write(bytes);
        }
        await writer.close();
        await putPromise;
      } catch (err) {
        await writer.abort(err).catch(() => {});
        throw err;
      }
    } else {
      const assembled = new Uint8Array(session.uploadedBytes);
      let offset = 0;
      for (const k of chunkKeys) {
        const obj = await ctx.env.BUCKET.get(k);
        if (!obj) throw new Error(`Missing uploaded chunk: ${k}`);
        const bytes = new Uint8Array(await obj.arrayBuffer());
        assembled.set(bytes, offset);
        offset += bytes.byteLength;
      }
      await ctx.env.BUCKET.put(finalR2Key, assembled, {
        httpMetadata: { contentType },
      });
    }
  } finally {
    // 无论成功或失败均批量清理临时分片，避免孤立分片泄漏 R2 费用
    for (let i = 0; i < chunkKeys.length; i += 500) {
      await ctx.env.BUCKET.delete(chunkKeys.slice(i, i + 500)).catch(() => {});
    }
  }
}

/** 处理二进制 "00" 文件分片上传帧 */
export async function handleFileUploadChunkBinary(
  ctx: WsClientContext,
  payload: Uint8Array
): Promise<void> {
  if (!ctx.meta.isAuth || ctx.meta.uid <= 0) {
    ctx.toResponse(Codes.ErrorNotUserAuthToken);
    return;
  }
  if (!verifyPermissions(ctx.meta.scope, "ws", ctx.meta.clientType, "file_w")) {
    ctx.toResponse(Codes.ErrorAuthTokenScopeRestricted.withDetails("Permission denied: file_w"));
    return;
  }

  const parsed = decodeFileChunkPayload(payload);
  if (!parsed) return;

  const { sessionId, chunkIndex, chunkData } = parsed;
  const uid = ctx.meta.uid;
  const session = ctx.getUploadSession(uid, sessionId);
  if (!session) {
    ctx.toResponse(Codes.ErrorFileUploadSessionNotFound.withData({ sessionID: sessionId }));
    return;
  }

  if (ctx.meta.vaults && !verifyVaultAccess(ctx.meta.vaults, session.vault)) {
    ctx.toResponse(
      Codes.ErrorAuthTokenScopeRestricted.withDetails(`Vault access restricted: ${session.vault}`)
    );
    return;
  }

  if (session.isCompleted || session.isFinalizing || session.uploadedChunks.has(chunkIndex)) {
    ctx.toResponse(Codes.Success);
    return;
  }

  // 严格校验分片下标与大小边界，阻断越界分片与超额写放大
  if (!Number.isInteger(chunkIndex) || chunkIndex < 0 || chunkIndex >= session.totalChunks) {
    ctx.toResponse(Codes.ErrorInvalidParams.withDetails("Invalid chunk index"));
    return;
  }
  if (
    chunkData.byteLength > session.chunkSize ||
    session.uploadedBytes + chunkData.byteLength > session.size
  ) {
    ctx.toResponse(Codes.ErrorInvalidParams.withDetails("Chunk exceeds declared upload size"));
    return;
  }

  const isSingleChunkFastPath = session.totalChunks <= 1 && chunkIndex === 0;
  if (!isSingleChunkFastPath) {
    await ctx.env.BUCKET.put(`${session.r2TempPrefix}/${chunkIndex}`, chunkData);
  }

  // 再次检查幂等与收尾互斥（防并发帧穿插）
  if (session.isCompleted || session.isFinalizing || session.uploadedChunks.has(chunkIndex)) {
    return;
  }
  session.uploadedChunks.add(chunkIndex);
  session.uploadedBytes += chunkData.byteLength;

  if (session.uploadedChunks.size < session.totalChunks) {
    // 持久化中间分片进度，确保 DO Hibernation 唤醒后不丢已上传分片
    ctx.setUploadSession(uid, session);
    return;
  }

  if (session.uploadedChunks.size === session.totalChunks) {
    // 同步置位互斥锁，阻止并发尾片双重合并
    session.isFinalizing = true;
    let finalR2Key = "";

    try {
      if (session.uploadedBytes !== session.size) {
        throw Codes.ErrorFileUploadFailed.withDetails("Uploaded bytes mismatch declared size");
      }

      const fileSvc = new FileService(ctx.env, ctx.config, ctx.clientMeta());
      // 前置墓碑闸门检查，拒绝旧重报前绝不覆盖/写入最终 R2 对象
      const isStale = await fileSvc.isStaleRevivePath(
        uid,
        session.vault,
        session.pathHash,
        session.mtime,
        session.ctime
      );
      if (isStale) {
        throw Codes.ErrorStaleReviveRejected;
      }

      const vault = await new VaultService(ctx.env).getOrCreate(uid, session.vault);
      finalR2Key = fileSvc.buildR2Key(uid, vault.id, session.pathHash);

      await assembleChunksToR2(
        ctx,
        session,
        finalR2Key,
        isSingleChunkFastPath ? chunkData : undefined
      );

      const { file } = await fileSvc.uploadComplete(uid, {
        vault: session.vault,
        path: session.path,
        pathHash: session.pathHash,
        contentHash: session.contentHash,
        savePath: finalR2Key,
        size: session.size,
        ctime: session.ctime,
        mtime: session.mtime,
      });

      session.isCompleted = true;
      ctx.removeUploadSession(uid, session.id);

      ctx.toResponse(
        Codes.Success.withData({
          lastTime: file.lastTime,
          path: session.path,
          pathHash: session.pathHash,
        })
          .withVault(session.vault)
          .withContext(session.context),
        WSSendAction.FileUploadAck
      );

      ctx.broadcastResponse(
        Codes.Success.withData({
          path: file.path,
          pathHash: file.pathHash,
          contentHash: file.contentHash,
          size: file.size,
          ctime: file.ctime,
          mtime: file.mtime,
          lastTime: file.lastTime,
        }).withVault(session.vault),
        true,
        WSSendAction.FileSyncUpdate
      );
    } catch (e) {
      if (!isSingleChunkFastPath) {
        await deleteTempChunks(ctx, session);
      }
      if (finalR2Key) {
        await ctx.env.BUCKET.delete(finalR2Key).catch(() => {});
      }
      ctx.removeUploadSession(uid, session.id);

      if (isAppCode(e, Codes.ErrorStaleReviveRejected)) {
        ctx.toResponse(
          Codes.Success.withData({ lastTime: 0, path: session.path, pathHash: session.pathHash })
            .withVault(session.vault)
            .withContext(session.context),
          WSSendAction.FileUploadAck
        );
        ctx.toResponse(
          Codes.Success.withData({
            path: session.path,
            pathHash: session.pathHash,
            ctime: session.ctime,
            mtime: session.mtime,
            size: session.size,
            lastTime: 0,
          })
            .withVault(session.vault)
            .withContext(session.context),
          WSSendAction.FileSyncDelete
        );
        return;
      }

      ctx.toResponse(
        toSafeAppCode(ctx.config, Codes.ErrorFileModifyOrCreateFailed, e).withData({
          sessionID: sessionId,
          path: session.path,
        })
      );
    }
  }
}

export async function handleFileDelete(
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
    const vaultRow = await new VaultService(ctx.env).getByName(uid, vault);
    if (!vaultRow) {
      ctx.toResponse(Codes.ErrorVaultNotFound);
      return;
    }
    const fileSvc = new FileService(ctx.env, ctx.config, ctx.clientMeta());
    const file = await fileSvc.delete(uid, { vault, path, pathHash });

    ctx.toResponse(
      Codes.Success.withData({
        lastTime: file.lastTime,
        path: file.path,
        pathHash: file.pathHash,
      })
        .withVault(vault)
        .withContext(context),
      WSSendAction.FileDeleteAck
    );

    ctx.broadcastResponse(
      Codes.Success.withData({
        path: file.path,
        pathHash: file.pathHash,
        ctime: file.ctime,
        mtime: file.mtime,
        size: file.size,
        lastTime: file.lastTime,
      }).withVault(vault),
      true,
      WSSendAction.FileSyncDelete
    );
  } catch (e) {
    ctx.toResponse(toSafeAppCode(ctx.config, Codes.ErrorFileDeleteFailed, e));
  }
}

export async function handleFileRename(
  ctx: WsClientContext,
  payload: Record<string, unknown>
): Promise<void> {
  const vault = String(payload.vault ?? "");
  const path = String(payload.path ?? "");
  const pathHash = String(payload.pathHash ?? "");
  const oldPath = String(payload.oldPath ?? "");
  const oldPathHash = String(payload.oldPathHash ?? "");
  const context = String(payload.context ?? "");
  if (!vault || !path || !oldPath) {
    ctx.toResponse(Codes.ErrorInvalidParams.withDetails("vault, path and oldPath are required"));
    return;
  }

  const uid = ctx.meta.uid;
  const activeSession = ctx.getUploadSessionByPathHash(uid, oldPathHash);
  if (activeSession) {
    activeSession.path = path;
    activeSession.pathHash = pathHash || encodeHash32(path);
    ctx.setUploadSession(uid, activeSession);
  }

  try {
    const fileSvc = new FileService(ctx.env, ctx.config, ctx.clientMeta());
    const { oldFile, newFile } = await fileSvc.rename(uid, {
      vault,
      path,
      pathHash,
      oldPath,
      oldPathHash,
    });

    ctx.toResponse(
      Codes.Success.withData({
        lastTime: newFile.lastTime,
        path: newFile.path,
        pathHash: newFile.pathHash,
      })
        .withVault(vault)
        .withContext(context),
      WSSendAction.FileRenameAck
    );

    ctx.broadcastResponse(
      Codes.Success.withData({
        path: newFile.path,
        pathHash: newFile.pathHash,
        contentHash: newFile.contentHash,
        ctime: newFile.ctime,
        mtime: newFile.mtime,
        size: newFile.size,
        lastTime: newFile.lastTime,
        oldPath: oldFile.path,
        oldPathHash: oldFile.pathHash,
      }).withVault(vault),
      true,
      WSSendAction.FileSyncRename
    );
  } catch (e) {
    if (isAppCode(e, Codes.ErrorFileNotFound) && activeSession) {
      ctx.toResponse(
        Codes.Success.withData({ lastTime: nowMilli(), path, pathHash })
          .withVault(vault)
          .withContext(context),
        WSSendAction.FileRenameAck
      );
      return;
    }
    ctx.toResponse(toSafeAppCode(ctx.config, Codes.ErrorFileRenameFailed, e));
  }
}

/** 处理文件分片下载：先回复 FileSyncChunkDownload 元数据，再按 R2 Range 逐片发 "00" 二进制帧 */
export async function handleFileChunkDownload(
  ctx: WsClientContext,
  payload: Record<string, unknown>
): Promise<void> {
  const vault = String(payload.vault ?? "");
  const path = String(payload.path ?? "");
  const pathHash = String(payload.pathHash ?? "");
  const context = String(payload.context ?? "");
  if (!vault || (!path && !pathHash)) {
    ctx.toResponse(Codes.ErrorInvalidParams.withDetails("vault and path are required"));
    return;
  }

  try {
    const uid = ctx.meta.uid;
    const vaultRow = await new VaultService(ctx.env).getByName(uid, vault);
    if (!vaultRow) {
      ctx.toResponse(Codes.ErrorVaultNotFound);
      return;
    }
    const fileSvc = new FileService(ctx.env, ctx.config, ctx.clientMeta());
    const file = await fileSvc.get(uid, { vault, path, pathHash });

    // 单次 BUCKET.get 流式切片下发，将 N 次 R2 Range 子请求降至 1 次且内存恒定 O(chunkSize)
    const obj = await ctx.env.BUCKET.get(file.savePath);
    if (!obj) {
      ctx.toResponse(Codes.ErrorFileGetFailed.withDetails(`file not found in R2: ${file.path}`));
      return;
    }

    const sessionId = crypto.randomUUID();
    const chunkSize = getChunkSize(ctx);
    const totalSize = obj.size;
    const totalChunks = ceilDiv(totalSize, chunkSize);

    ctx.toResponse(
      Codes.Success.withData({
        path: file.path,
        contentHash: file.contentHash,
        ctime: file.ctime,
        mtime: file.mtime,
        sessionId,
        chunkSize,
        totalChunks,
        size: totalSize,
      })
        .withVault(vault)
        .withContext(context),
      WSSendAction.FileSyncChunkDownload
    );

    if (totalSize === 0) {
      ctx.sendBinaryFrame(encodeFileChunkFrame(sessionId, 0, new Uint8Array(0)));
      return;
    }

    const reader = obj.body.getReader();
    const pendingBuf = new Uint8Array(chunkSize);
    let filled = 0;
    let chunkIdx = 0;

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const piece = value instanceof Uint8Array ? value : new Uint8Array(value);
        let offset = 0;
        while (offset < piece.byteLength) {
          const take = Math.min(chunkSize - filled, piece.byteLength - offset);
          pendingBuf.set(piece.subarray(offset, offset + take), filled);
          filled += take;
          offset += take;
          if (filled === chunkSize) {
            ctx.sendBinaryFrame(encodeFileChunkFrame(sessionId, chunkIdx++, pendingBuf.slice(0, filled)));
            filled = 0;
          }
        }
      }
      if (filled > 0) {
        ctx.sendBinaryFrame(encodeFileChunkFrame(sessionId, chunkIdx++, pendingBuf.slice(0, filled)));
      }
    } finally {
      reader.releaseLock();
    }
  } catch (e) {
    ctx.toResponse(toSafeAppCode(ctx.config, Codes.ErrorFileGetFailed, e));
  }
}

export async function handleFileRePush(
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
      Codes.Success.withData({ path, pathHash, ctime: 0, mtime: 0, size: 0, lastTime: 0 }).withVault(vault),
      WSSendAction.FileSyncDelete
    );
    return;
  }
  const fileSvc = new FileService(ctx.env, ctx.config, ctx.clientMeta());

  try {
    const file = await fileSvc.get(uid, { vault, path, pathHash });
    ctx.toResponse(
      Codes.Success.withData({
        path: file.path,
        pathHash: file.pathHash,
        contentHash: file.contentHash,
        size: file.size,
        ctime: file.ctime,
        mtime: file.mtime,
        lastTime: file.lastTime,
      }).withVault(vault),
      WSSendAction.FileSyncUpdate
    );
  } catch {
    ctx.toResponse(
      Codes.Success.withData({ path, pathHash, ctime: 0, mtime: 0, size: 0, lastTime: 0 }).withVault(vault),
      WSSendAction.FileSyncDelete
    );
  }
}

export async function handleFileSync(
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

  const collected = collectSyncBatch<FileCheckItem, FileDelItem>(ctx, {
    typeName: "file",
    batchAckAction: WSSendAction.FileSyncBatchAck,
    context,
    vault,
    batchIndex,
    totalBatches,
    items: Array.isArray(payload.files) ? (payload.files as FileCheckItem[]) : [],
    delItems: Array.isArray(payload.delFiles) ? (payload.delFiles as FileDelItem[]) : [],
    missingItems: Array.isArray(payload.missingFiles)
      ? (payload.missingFiles as FileDelItem[])
      : [],
  });
  if (!collected) return;

  const uid = ctx.meta.uid;
  const hasWrite = verifyPermissions(ctx.meta.scope, "ws", ctx.meta.clientType, "file_w");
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
        WSSendAction.FileSyncEnd
      );
      return;
    }
  }
  const fileSvc = new FileService(ctx.env, ctx.config, ctx.clientMeta());

  const list = await fileSvc.listByLastTime(uid, vault, lastTime);

  const cFiles = new Map<string, FileCheckItem>();
  const cKeys = new Set<string>();
  for (const f of collected.items) {
    cFiles.set(f.pathHash, f);
    cKeys.add(f.pathHash);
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
        await fileSvc.get(uid, { vault, pathHash: del.pathHash });
        const deleted = await fileSvc.delete(uid, { vault, path: del.path, pathHash: del.pathHash });
        ctx.broadcastResponse(
          Codes.Success.withData({
            path: deleted.path,
            pathHash: deleted.pathHash,
            ctime: deleted.ctime,
            mtime: deleted.mtime,
            size: deleted.size,
            lastTime: deleted.lastTime,
          }).withVault(vault),
          true,
          WSSendAction.FileSyncDelete
        );
      } catch {
        ctx.broadcastResponse(
          Codes.Success.withData({
            path: del.path,
            pathHash: del.pathHash,
            ctime: 0,
            mtime: 0,
            size: 0,
            lastTime: 0,
          }).withVault(vault),
          true,
          WSSendAction.FileSyncDelete
        );
      }
    }
  }

  if (lastTime > 0 && collected.missingItems.length > 0) {
    for (const m of collected.missingItems) {
      try {
        const f = await fileSvc.get(uid, { vault, pathHash: m.pathHash });
        messageQueue.push({
          context,
          action: WSSendAction.FileSyncUpdate,
          data: {
            path: f.path,
            pathHash: f.pathHash,
            contentHash: f.contentHash,
            size: f.size,
            ctime: f.ctime,
            mtime: f.mtime,
            lastTime: f.lastTime,
          },
        });
        needModifyCount++;
        cDelKeys.add(f.pathHash);
      } catch {
        // skip
      }
    }
  }

  for (const f of list) {
    if (cDelKeys.has(f.pathHash)) continue;
    if (f.action === "delete") {
      cKeys.delete(f.pathHash);
      messageQueue.push({
        context,
        action: WSSendAction.FileSyncDelete,
        data: {
          path: f.path,
          pathHash: f.pathHash,
          ctime: f.ctime,
          mtime: f.mtime,
          size: f.size,
          lastTime: f.lastTime,
        },
      });
      needDeleteCount++;
      continue;
    }

    const cf = cFiles.get(f.pathHash);
    if (cf) {
      cKeys.delete(f.pathHash);
      if (f.contentHash === cf.contentHash && f.mtime === cf.mtime) continue;
      if (f.contentHash !== cf.contentHash) {
        if (f.mtime > cf.mtime) {
          messageQueue.push({
            context,
            action: WSSendAction.FileSyncUpdate,
            data: {
              path: f.path,
              pathHash: f.pathHash,
              contentHash: f.contentHash,
              size: f.size,
              ctime: f.ctime,
              mtime: f.mtime,
              lastTime: f.lastTime,
            },
          });
          needModifyCount++;
        } else if (hasWrite) {
          const session = await createOrReuseUploadSession(ctx, {
            vault,
            path: cf.path,
            pathHash: cf.pathHash,
            contentHash: cf.contentHash,
            size: cf.size,
            ctime: f.ctime,
            mtime: cf.mtime,
            context,
          });
          messageQueue.push({
            context,
            action: WSSendAction.FileUpload,
            data: {
              path: session.path,
              pathHash: session.pathHash,
              sessionId: session.id,
              chunkSize: session.chunkSize,
            },
          });
          needUploadCount++;
        }
      } else {
        messageQueue.push({
          context,
          action: WSSendAction.FileSyncMtime,
          data: { path: f.path, ctime: f.ctime, mtime: f.mtime, lastTime: f.lastTime },
        });
        needSyncMtimeCount++;
      }
    } else {
      messageQueue.push({
        context,
        action: WSSendAction.FileSyncUpdate,
        data: {
          path: f.path,
          pathHash: f.pathHash,
          contentHash: f.contentHash,
          size: f.size,
          ctime: f.ctime,
          mtime: f.mtime,
          lastTime: f.lastTime,
        },
      });
      needModifyCount++;
    }
  }

  for (const ph of cKeys) {
    const cf = cFiles.get(ph)!;
    if (hasWrite) {
      const session = await createOrReuseUploadSession(ctx, {
        vault,
        path: cf.path,
        pathHash: cf.pathHash,
        contentHash: cf.contentHash,
        size: cf.size,
        ctime: cf.ctime,
        mtime: cf.mtime,
        context,
      });
      messageQueue.push({
        context,
        action: WSSendAction.FileUpload,
        data: {
          path: session.path,
          pathHash: session.pathHash,
          sessionId: session.id,
          chunkSize: session.chunkSize,
        },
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
    WSSendAction.FileSyncEnd
  );

  if (messageQueue.length > 0) {
    storeSyncDownloadQueue(ctx, {
      context,
      typeName: "file",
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

export async function handleFileSyncPageAck(
  ctx: WsClientContext,
  payload: Record<string, unknown>
): Promise<void> {
  await handleSyncPageAck(ctx, "file", WSSendAction.FileSyncEnd, {
    context: String(payload.context ?? ""),
    vault: String(payload.vault ?? ""),
    pageIndex: Number(payload.pageIndex ?? 0),
  });
}
