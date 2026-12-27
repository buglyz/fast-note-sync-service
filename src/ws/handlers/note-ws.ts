import { Codes, isAppCode } from "../../lib/code";
import { mergeTexts, mergeTextsIgnoreConflictIgnoreDelete } from "../../lib/diff";
import { encodeHash32 } from "../../lib/hash";
import { verifyPermissions } from "../../lib/permission";
import { toSafeAppCode } from "../../lib/security";
import { nowMilli } from "../../lib/time";
import { clampPipelineWindow } from "../../types/env";
import { WSSendAction } from "../../lib/ws-actions";
import { NoteService } from "../../services/note-service";
import { NoteHistoryService } from "../../services/note-history-service";
import { VaultService } from "../../services/vault-service";
import { collectSyncBatch, handleSyncPageAck, storeSyncDownloadQueue } from "../pipeline";
import type { WSQueuedMessage, WsClientContext } from "../types";

interface NoteCheckItem {
  path: string;
  pathHash: string;
  contentHash: string;
  mtime: number;
  ctime: number;
}

interface NoteDelItem {
  path: string;
  pathHash: string;
}

export async function handleNoteModify(
  ctx: WsClientContext,
  payload: Record<string, unknown>
): Promise<void> {
  const vault = String(payload.vault ?? "");
  const path = String(payload.path ?? "");
  const pathHash = String(payload.pathHash ?? "");
  const content = String(payload.content ?? "");
  const contentHash = String(payload.contentHash ?? "");
  const baseHash = String(payload.baseHash ?? "");
  const baseHashMissing = Boolean(payload.baseHashMissing);
  const ctime = Number(payload.ctime ?? 0);
  const mtime = Number(payload.mtime ?? 0);
  const createOnly = Boolean(payload.createOnly);
  const context = String(payload.context ?? "");
  const isConflictResolved = Boolean(payload.isConflictResolved);

  if (!vault || !path || !pathHash || !contentHash || !mtime || !ctime) {
    ctx.toResponse(Codes.ErrorInvalidParams.withDetails("vault, path, pathHash, contentHash, ctime, mtime are required"));
    return;
  }

  const uid = ctx.meta.uid;
  const noteSvc = new NoteService(ctx.env, ctx.config, ctx.clientMeta());
  const historySvc = new NoteHistoryService(ctx.env, ctx.config);

  try {
    await new VaultService(ctx.env).getOrCreate(uid, vault);
    const { mode, row: checkedRow, dto: nodeCheck } = await noteSvc.updateCheckWithRow(uid, {
      vault,
      path,
      pathHash,
      contentHash,
      ctime,
      mtime,
    });

    if (mode === "UpdateContent" || mode === "Create") {
      let isExcludeSelf = true;
      let finalContent = content;
      let finalContentHash = contentHash;
      let finalMtime = mtime;

      if (nodeCheck) {
        const serverHash = nodeCheck.contentHash;
        if (serverHash === contentHash) {
          ctx.toResponse(
            Codes.Success.withData({
              lastTime: nodeCheck.lastTime,
              path,
              pathHash,
            })
              .withVault(vault)
              .withContext(context),
            WSSendAction.NoteModifyAck
          );
          return;
        }

        const strategy = ctx.meta.offlineSyncStrategy;

        // manualMerge 硬冲突保护：返回 530 及三版本内容
        if (
          strategy === "manualMerge" &&
          !isConflictResolved &&
          (serverHash !== baseHash || baseHashMissing || !baseHash)
        ) {
          let baseContent: string | null = null;
          if (!baseHashMissing && baseHash) {
            const hist = await historySvc.getByNoteIdAndHash(uid, nodeCheck.id, baseHash);
            if (hist) baseContent = hist.content;
          }
          if (baseContent === null) baseContent = nodeCheck.content;

          ctx.toResponse(
            Codes.ErrorSyncConflict.withData({
              path,
              pathHash,
              serverContent: nodeCheck.content,
              baseContent,
              serverHash,
            })
              .withVault(vault)
              .withContext(context),
            WSSendAction.NoteSyncNeedPush
          );
          return;
        }

        const needMerge = ctx.consumeDiffMergePath(path);
        if (needMerge) {
          if (isConflictResolved) {
            isExcludeSelf = false;
          } else if (strategy && serverHash !== baseHash) {
            let baseContent = "";
            let baseHashNotFound = false;

            if (!baseHashMissing && baseHash) {
              const hist = await historySvc.getByNoteIdAndHash(uid, nodeCheck.id, baseHash);
              if (hist) baseContent = hist.content;
              else baseHashNotFound = true;
            } else {
              baseHashNotFound = true;
            }

            if (baseHashNotFound) {
              baseContent = nodeCheck.content;
            }

            const pc1First = strategy === "ignoreTimeMerge" ? true : mtime <= nodeCheck.mtime;
            let mergeResult = { content: "", hasConflict: false, conflictInfo: "" };

            if (!baseHashNotFound) {
              mergeResult = mergeTexts(baseContent, content, nodeCheck.content, pc1First);
            }

            if (mergeResult.hasConflict || baseHashNotFound) {
              mergeResult.content = mergeTextsIgnoreConflictIgnoreDelete(
                baseContent,
                content,
                nodeCheck.content,
                pc1First
              );
              // 创建冲突副本保存客户端原文并向所有在线设备广播该冲突副本
              const { note: conflictNote } = await noteSvc.createConflictFile(uid, {
                vault,
                originalPath: path,
                clientContent: content,
                ctime,
                mtime,
              });
              ctx.broadcastResponse(
                Codes.Success.withData({
                  path: conflictNote.path,
                  pathHash: conflictNote.pathHash,
                  content: conflictNote.content,
                  contentHash: conflictNote.contentHash,
                  ctime: conflictNote.ctime,
                  mtime: conflictNote.mtime,
                  lastTime: conflictNote.lastTime,
                }).withVault(vault),
                false,
                WSSendAction.NoteSyncModify
              );
              ctx.toResponse(
                Codes.ErrorSyncConflict.withData({ path, pathHash })
                  .withVault(vault)
                  .withContext(context),
                WSSendAction.NoteSyncNeedPush
              );
            }

            finalContent = mergeResult.content;
            finalContentHash = encodeHash32(finalContent);
            finalMtime = nowMilli();
            isExcludeSelf = false;
          }
        }
      }

      try {
        const { note } = await noteSvc.modifyOrCreate(
          uid,
          {
            vault,
            path,
            pathHash,
            content: finalContent,
            contentHash: finalContentHash,
            ctime,
            mtime: finalMtime,
            createOnly,
          },
          true,
          checkedRow
        );

        ctx.toResponse(
          Codes.Success.withData({
            lastTime: note.lastTime,
            path: note.path,
            pathHash: note.pathHash,
          })
            .withVault(vault)
            .withContext(context),
          WSSendAction.NoteModifyAck
        );

        ctx.broadcastResponse(
          Codes.Success.withData({
            path: note.path,
            pathHash: note.pathHash,
            content: note.content,
            contentHash: note.contentHash,
            ctime: note.ctime,
            mtime: note.mtime,
            lastTime: note.lastTime,
          }).withVault(vault),
          isExcludeSelf,
          WSSendAction.NoteSyncModify
        );
      } catch (e) {
        if (isAppCode(e, Codes.ErrorStaleReviveRejected)) {
          ctx.toResponse(
            Codes.Success.withData({ lastTime: 0, path, pathHash })
              .withVault(vault)
              .withContext(context),
            WSSendAction.NoteModifyAck
          );
          if (checkedRow) {
            ctx.toResponse(
              Codes.Success.withData({
                path: checkedRow.path,
                pathHash: checkedRow.path_hash,
                ctime: checkedRow.ctime,
                mtime: checkedRow.mtime,
                size: checkedRow.size,
                lastTime: checkedRow.updated_timestamp,
              })
                .withVault(vault)
                .withContext(context),
              WSSendAction.NoteSyncDelete
            );
          }
          return;
        }
        throw e;
      }
      return;
    }

    if (mode === "UpdateMtime" && nodeCheck) {
      ctx.toResponse(
        Codes.Success.withData({
          path: nodeCheck.path,
          ctime: nodeCheck.ctime,
          mtime: nodeCheck.mtime,
          lastTime: nodeCheck.lastTime,
        })
          .withVault(vault)
          .withContext(context),
        WSSendAction.NoteSyncMtime
      );
      return;
    }

    if (nodeCheck) {
      ctx.toResponse(
        Codes.Success.withData({
          lastTime: nodeCheck.lastTime,
          path,
          pathHash,
        })
          .withVault(vault)
          .withContext(context),
        WSSendAction.NoteModifyAck
      );
    } else {
      ctx.toResponse(Codes.SuccessNoUpdate.withVault(vault).withContext(context));
    }
  } catch (e) {
    ctx.toResponse(toSafeAppCode(ctx.config, Codes.ErrorNoteModifyOrCreateFailed, e));
  }
}

export async function handleNoteCheck(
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
        Codes.Success.withData({ path, pathHash }).withVault(vault),
        WSSendAction.NoteSyncNeedPush
      );
      return;
    }
    const noteSvc = new NoteService(ctx.env, ctx.config, ctx.clientMeta());
    const { mode, dto: nodeCheck } = await noteSvc.updateCheckWithRow(uid, {
      vault,
      path,
      pathHash,
      contentHash,
      ctime,
      mtime,
    });

    if (mode === "UpdateContent" || mode === "Create") {
      ctx.toResponse(
        Codes.Success.withData({
          path: nodeCheck?.path ?? path,
          pathHash: nodeCheck?.pathHash ?? pathHash,
        }).withVault(vault),
        WSSendAction.NoteSyncNeedPush
      );
      return;
    }
    if (mode === "UpdateMtime" && nodeCheck) {
      ctx.toResponse(
        Codes.Success.withData({
          path: nodeCheck.path,
          ctime: nodeCheck.ctime,
          mtime: nodeCheck.mtime,
          lastTime: nodeCheck.lastTime,
        }).withVault(vault),
        WSSendAction.NoteSyncMtime
      );
      return;
    }
    ctx.toResponse(Codes.SuccessNoUpdate.withVault(vault));
  } catch (e) {
    ctx.toResponse(toSafeAppCode(ctx.config, Codes.ErrorNoteUpdateCheckFailed, e));
  }
}

export async function handleNoteDelete(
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
    const noteSvc = new NoteService(ctx.env, ctx.config, ctx.clientMeta());
    const note = await noteSvc.delete(uid, { vault, path, pathHash });

    ctx.toResponse(
      Codes.Success.withData({
        lastTime: note.lastTime,
        path: note.path,
        pathHash: note.pathHash,
      })
        .withVault(vault)
        .withContext(context),
      WSSendAction.NoteDeleteAck
    );

    ctx.broadcastResponse(
      Codes.Success.withData({
        path: note.path,
        pathHash: note.pathHash,
        ctime: note.ctime,
        mtime: note.mtime,
        size: note.size,
        lastTime: note.lastTime,
      }).withVault(vault),
      true,
      WSSendAction.NoteSyncDelete
    );
  } catch (e) {
    ctx.toResponse(toSafeAppCode(ctx.config, Codes.ErrorNoteDeleteFailed, e));
  }
}

export async function handleNoteRename(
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

  try {
    const uid = ctx.meta.uid;
    const noteSvc = new NoteService(ctx.env, ctx.config, ctx.clientMeta());
    const { oldNote, newNote } = await noteSvc.rename(uid, {
      vault,
      path,
      pathHash,
      oldPath,
      oldPathHash,
    });

    ctx.toResponse(
      Codes.Success.withData({
        lastTime: newNote.lastTime,
        path: newNote.path,
        pathHash: newNote.pathHash,
      })
        .withVault(vault)
        .withContext(context),
      WSSendAction.NoteRenameAck
    );

    ctx.broadcastResponse(
      Codes.Success.withData({
        path: newNote.path,
        pathHash: newNote.pathHash,
        contentHash: newNote.contentHash,
        ctime: newNote.ctime,
        mtime: newNote.mtime,
        size: newNote.size,
        oldPath: oldNote.path,
        oldPathHash: oldNote.pathHash,
        lastTime: newNote.lastTime,
      }).withVault(vault),
      true,
      WSSendAction.NoteSyncRename
    );
  } catch (e) {
    ctx.toResponse(toSafeAppCode(ctx.config, Codes.ErrorRenameNoteTargetExist, e));
  }
}

export async function handleNoteRePush(
  ctx: WsClientContext,
  payload: Record<string, unknown>
): Promise<void> {
  const vault = String(payload.vault ?? "");
  const path = String(payload.path ?? "");
  const pathHash = String(payload.pathHash ?? "");
  const isRecycle = Boolean(payload.isRecycle);
  if (!vault) return;

  const uid = ctx.meta.uid;
  const noteSvc = new NoteService(ctx.env, ctx.config, ctx.clientMeta());
  try {
    const note = await noteSvc.get(uid, { vault, path, pathHash, isRecycle });
    ctx.toResponse(
      Codes.Success.withData({
        path: note.path,
        pathHash: note.pathHash,
        content: note.content,
        contentHash: note.contentHash,
        ctime: note.ctime,
        mtime: note.mtime,
        lastTime: note.lastTime,
      }).withVault(vault),
      WSSendAction.NoteSyncModify
    );
  } catch {
    ctx.toResponse(
      Codes.Success.withData({
        path,
        pathHash,
        ctime: 0,
        mtime: 0,
        size: 0,
        lastTime: 0,
      }).withVault(vault),
      WSSendAction.NoteSyncDelete
    );
  }
}

export async function handleNoteSync(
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

  const collected = collectSyncBatch<NoteCheckItem, NoteDelItem>(ctx, {
    typeName: "note",
    batchAckAction: WSSendAction.NoteSyncBatchAck,
    context,
    vault,
    batchIndex,
    totalBatches,
    items: Array.isArray(payload.notes) ? (payload.notes as NoteCheckItem[]) : [],
    delItems: Array.isArray(payload.delNotes) ? (payload.delNotes as NoteDelItem[]) : [],
    missingItems: Array.isArray(payload.missingNotes)
      ? (payload.missingNotes as NoteDelItem[])
      : [],
  });
  if (!collected) return;

  const uid = ctx.meta.uid;
  const hasWrite = verifyPermissions(ctx.meta.scope, "ws", ctx.meta.clientType, "note_w");
  const vaultSvc = new VaultService(ctx.env);
  const syncStartTime = nowMilli();
  if (hasWrite) {
    await vaultSvc.getOrCreate(uid, vault);
  } else {
    const existingVault = await vaultSvc.getByName(uid, vault);
    if (!existingVault) {
      ctx.meta.isFirstSync = true;
      ctx.saveMeta();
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
        WSSendAction.NoteSyncEnd
      );
      return;
    }
  }
  const noteSvc = new NoteService(ctx.env, ctx.config, ctx.clientMeta());

  const list = await noteSvc.listByLastTimeMeta(uid, vault, lastTime);

  const cNotes = new Map<string, NoteCheckItem>();
  const cKeys = new Set<string>();
  for (const n of collected.items) {
    cNotes.set(n.pathHash, n);
    cKeys.add(n.pathHash);
  }

  const messageQueue: WSQueuedMessage[] = [];
  let needUploadCount = 0;
  let needModifyCount = 0;
  let needSyncMtimeCount = 0;
  let needDeleteCount = 0;
  const cDelKeys = new Set<string>();

  // 处理客户端删除的笔记（只读客户端严禁删除或广播删除）
  if (hasWrite && collected.delItems.length > 0) {
    const existsMap = await noteSvc.existsBatch(
      uid,
      vault,
      collected.delItems.map((d) => d.pathHash)
    );
    for (const del of collected.delItems) {
      cDelKeys.add(del.pathHash);
      if (existsMap[del.pathHash]) {
        try {
          const deleted = await noteSvc.delete(uid, {
            vault,
            path: del.path,
            pathHash: del.pathHash,
          });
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
            WSSendAction.NoteSyncDelete
          );
        } catch {
          // ignore
        }
      } else {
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
          WSSendAction.NoteSyncDelete
        );
      }
    }
  }

  // 处理增量同步时客户端缺失的笔记
  if (lastTime > 0 && collected.missingItems.length > 0) {
    for (const m of collected.missingItems) {
      try {
        const note = await noteSvc.get(uid, { vault, path: m.path, pathHash: m.pathHash });
        messageQueue.push({
          context,
          action: WSSendAction.NoteSyncModify,
          data: {
            path: note.path,
            pathHash: note.pathHash,
            content: note.content,
            contentHash: note.contentHash,
            ctime: note.ctime,
            mtime: note.mtime,
            lastTime: note.lastTime,
          },
        });
        needModifyCount++;
        cDelKeys.add(note.pathHash);
      } catch {
        // skip
      }
    }
  }

  const strategy = ctx.meta.offlineSyncStrategy;

  for (const note of list) {
    if (cDelKeys.has(note.pathHash)) continue;
    if (note.action === "delete") {
      cKeys.delete(note.pathHash);
      messageQueue.push({
        context,
        action: WSSendAction.NoteSyncDelete,
        data: {
          path: note.path,
          pathHash: note.pathHash,
          ctime: note.ctime,
          mtime: note.mtime,
          size: note.size,
          lastTime: note.lastTime,
        },
      });
      needDeleteCount++;
      continue;
    }

    const cNote = cNotes.get(note.pathHash);
    if (cNote) {
      cKeys.delete(note.pathHash);
      if (note.contentHash === cNote.contentHash && note.mtime === cNote.mtime) continue;

      if (note.contentHash !== cNote.contentHash) {
        if (cNote.mtime < note.mtime) {
          if (strategy === "ignoreTimeMerge" || strategy === "manualMerge") {
            ctx.markDiffMergePath(note.path);
            messageQueue.push({
              context,
              action: WSSendAction.NoteSyncNeedPush,
              data: { path: note.path, pathHash: note.pathHash },
            });
            needUploadCount++;
          } else {
            messageQueue.push({
              context,
              action: WSSendAction.NoteSyncModify,
              noteId: note.id,
              data: {
                path: note.path,
                pathHash: note.pathHash,
                content: "",
                contentHash: note.contentHash,
                ctime: note.ctime,
                mtime: note.mtime,
                lastTime: note.lastTime,
              },
            });
            needModifyCount++;
          }
        } else {
          if (strategy === "ignoreTimeMerge" || strategy === "newTimeMerge" || strategy === "manualMerge") {
            ctx.markDiffMergePath(note.path);
          }
          messageQueue.push({
            context,
            action: WSSendAction.NoteSyncNeedPush,
            data: { path: note.path, pathHash: note.pathHash },
          });
          needUploadCount++;
        }
      } else {
        messageQueue.push({
          context,
          action: WSSendAction.NoteSyncMtime,
          data: {
            path: note.path,
            ctime: note.ctime,
            mtime: note.mtime,
            lastTime: note.lastTime,
          },
        });
        needSyncMtimeCount++;
      }
    } else {
      messageQueue.push({
        context,
        action: WSSendAction.NoteSyncModify,
        noteId: note.id,
        data: {
          path: note.path,
          pathHash: note.pathHash,
          content: "",
          contentHash: note.contentHash,
          ctime: note.ctime,
          mtime: note.mtime,
          lastTime: note.lastTime,
        },
      });
      needModifyCount++;
    }
  }

  for (const ph of cKeys) {
    const cn = cNotes.get(ph)!;
    if (strategy === "ignoreTimeMerge" || strategy === "newTimeMerge" || strategy === "manualMerge") {
      ctx.markDiffMergePath(cn.path);
    }
    messageQueue.push({
      context,
      action: WSSendAction.NoteSyncNeedPush,
      data: { path: cn.path, pathHash: cn.pathHash },
    });
    needUploadCount++;
  }

  ctx.meta.isFirstSync = true;
  ctx.saveMeta();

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
    WSSendAction.NoteSyncEnd
  );

  if (messageQueue.length > 0) {
    storeSyncDownloadQueue(ctx, {
      context,
      typeName: "note",
      vault,
      messageQueue,
      pageSize: ctx.config.app.syncDownChunkNum > 0 ? ctx.config.app.syncDownChunkNum : 50,
      sentPage: 0,
      ackedPage: 0,
      window: ctx.meta.protoVersion >= 2 ? clampPipelineWindow(ctx.config.app.pipelineWindowDown) : 0,
      updatedAt: Date.now(),
      fillContents: (noteIds: number[]) => noteSvc.getContentsByIds(uid, noteIds),
    });
  }
}

export async function handleNoteSyncPageAck(
  ctx: WsClientContext,
  payload: Record<string, unknown>
): Promise<void> {
  await handleSyncPageAck(ctx, "note", WSSendAction.NoteSyncEnd, {
    context: String(payload.context ?? ""),
    vault: String(payload.vault ?? ""),
    pageIndex: Number(payload.pageIndex ?? 0),
  });
}
