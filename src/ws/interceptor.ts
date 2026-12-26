import { Codes } from "../lib/code";
import { verifyPermissions, verifyVaultAccess } from "../lib/permission";
import { WSReceiveAction, WSSendAction } from "../lib/ws-actions";
import type { WsClientContext } from "./types";

function resolveRBACFunction(action: string): string {
  switch (action) {
    case WSReceiveAction.NoteSync:
    case WSReceiveAction.NoteCheck:
    case WSReceiveAction.NoteRePush:
    case WSReceiveAction.FolderSync:
      return "note_r";
    case WSReceiveAction.NoteModify:
    case WSReceiveAction.NoteDelete:
    case WSReceiveAction.NoteRename:
    case WSReceiveAction.FolderModify:
    case WSReceiveAction.FolderDelete:
    case WSReceiveAction.FolderRename:
      return "note_w";
    case WSReceiveAction.FileChunkDownload:
    case WSReceiveAction.FileRePush:
    case WSReceiveAction.FileSync:
      return "file_r";
    case WSReceiveAction.FileUploadCheck:
    case WSReceiveAction.FileDelete:
    case WSReceiveAction.FileRename:
      return "file_w";
    case WSReceiveAction.SettingSync:
    case WSReceiveAction.SettingCheck:
    case WSReceiveAction.SettingRePush:
      return "config_r";
    case WSReceiveAction.SettingModify:
    case WSReceiveAction.SettingDelete:
    case WSReceiveAction.SettingClear:
      return "config_w";
    default:
      return "";
  }
}

/**
 * WebSocket 业务消息前置拦截器（100% 复刻 internal/routers/websocket_router/interceptor.go）
 * 返回 true 放行，返回 false 拦截并发送错误及写失败补偿回滚
 */
export async function runWsInterceptors(
  ctx: WsClientContext,
  action: string,
  payload: Record<string, unknown>
): Promise<boolean> {
  // 1. 认证检查
  if (!ctx.meta.isAuth || ctx.meta.uid <= 0) {
    ctx.toResponse(Codes.ErrorNotUserAuthToken);
    return false;
  }

  // 2. Vault 白名单检查
  const vault = typeof payload.vault === "string" ? payload.vault : "";
  if (ctx.meta.vaults && vault && !verifyVaultAccess(ctx.meta.vaults, vault)) {
    ctx.toResponse(
      Codes.ErrorAuthTokenScopeRestricted.withDetails(`Vault access restricted: ${vault}`),
      `${action}Ack`
    );
    return false;
  }

  // 3. 3D-RBAC 权限检查
  const fn = resolveRBACFunction(action);
  if (!fn) return true;
  if (verifyPermissions(ctx.meta.scope, "ws", ctx.meta.clientType, fn)) {
    return true;
  }

  const resPath =
    (typeof payload.path === "string" && payload.path) ||
    (typeof payload.name === "string" && payload.name) ||
    action;
  ctx.toResponse(
    Codes.ErrorAuthTokenScopeRestricted.withDetails(`Permission denied: ${resPath}`),
    `${action}Ack`
  );

  // 写操作被拒时触发回滚补偿（Rename 反向重命名，其余 RePush）
  if (fn.endsWith("_w")) {
    if (action.endsWith("Rename")) {
      const oldPath = typeof payload.oldPath === "string" ? payload.oldPath : "";
      const oldPathHash = typeof payload.oldPathHash === "string" ? payload.oldPathHash : "";
      const newPath = typeof payload.path === "string" ? payload.path : "";
      const newPathHash = typeof payload.pathHash === "string" ? payload.pathHash : "";
      if (oldPath && newPath) {
        const rollbackAction =
          fn === "file_w"
            ? WSSendAction.FileSyncRename
            : action.includes("Folder")
              ? WSSendAction.FolderSyncRename
              : WSSendAction.NoteSyncRename;
        ctx.toResponse(
          Codes.Success.withData({
            path: oldPath,
            pathHash: oldPathHash,
            oldPath: newPath,
            oldPathHash: newPathHash,
          }).withVault(vault),
          rollbackAction
        );
        return false;
      }
    }

    const rePushAction =
      fn === "note_w"
        ? WSReceiveAction.NoteRePush
        : fn === "file_w"
          ? WSReceiveAction.FileRePush
          : fn === "config_w"
            ? WSReceiveAction.SettingRePush
            : "";
    if (rePushAction) {
      await ctx.dispatchAction(rePushAction, payload);
    }
  }

  return false;
}
