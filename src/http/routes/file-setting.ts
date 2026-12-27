import { Hono } from "hono";
import type { Env } from "../../types/env";
import { Codes } from "../../lib/code";
import { encodeHash32 } from "../../lib/hash";
import { buildSafeAttachmentHeaders } from "../../lib/security";
import { WSSendAction } from "../../lib/ws-actions";
import { FileService } from "../../services/file-service";
import { SettingService } from "../../services/setting-service";
import { serializeFileDTO, serializeSettingDTO } from "../../services/types";
import { broadcastToUserViaDO } from "../../ws/sync-hub-do";
import {
  assertVaultAccess,
  getClientMeta,
  parseBodyOrQuery,
  parsePageParams,
  respond,
  respondError,
  respondList,
  toBool,
  toNum,
  type AppVariables,
} from "../context";
import { userAuthMiddleware } from "../middleware";

const MAX_DIRECT_UPLOAD_BYTES = 25 * 1024 * 1024; // 25MB 直传上限，防止 Worker 128MB OOM

export function createFileSettingRoutes(): Hono<{ Bindings: Env; Variables: AppVariables }> {
  const router = new Hono<{ Bindings: Env; Variables: AppVariables }>();
  router.use("/file", userAuthMiddleware);
  router.use("/file/*", userAuthMiddleware);
  router.use("/files", userAuthMiddleware);
  router.use("/setting", userAuthMiddleware);
  router.use("/setting/*", userAuthMiddleware);
  router.use("/settings", userAuthMiddleware);

  // GET /api/file 返回原始二进制流（支持 If-None-Match 304 与 R2 Range）
  router.get("/file", async (c) => {
    const user = c.get("user")!;
    const vault = c.req.query("vault") || "";
    const path = c.req.query("path") || "";
    const pathHash = c.req.query("pathHash") || (path ? encodeHash32(path) : "");
    const isRecycle = toBool(c.req.query("isRecycle"));
    if (!vault || (!path && !pathHash)) return respond(c, Codes.ErrorInvalidParams);
    assertVaultAccess(c, vault);

    try {
      const fileSvc = new FileService(c.env, c.get("config"), getClientMeta(c));
      const info = await fileSvc.getContentInfo(user.uid, { vault, path, pathHash, isRecycle });

      if (c.req.header("If-None-Match") === info.etag) {
        return c.body(null, 304, {
          ETag: info.etag,
          "Cache-Control": "private, max-age=0, must-revalidate",
          Vary: "Authorization, Token",
        });
      }

      const obj = await c.env.BUCKET.get(info.r2Key);
      if (!obj) return c.text("Not Found", 404);

      const headers = buildSafeAttachmentHeaders({
        contentType: info.contentType,
        filePath: info.path || path,
        etag: info.etag,
        mtime: info.mtime,
        cacheControl: "private, max-age=0, must-revalidate",
        vary: "Authorization, Token",
      });
      return new Response(obj.body, { status: 200, headers });
    } catch (e) {
      return respondError(c, Codes.Failed, e);
    }
  });

  // GET /api/file/info 返回附件元数据 JSON
  router.get("/file/info", async (c) => {
    const user = c.get("user")!;
    const vault = c.req.query("vault") || "";
    const path = c.req.query("path") || "";
    const pathHash = c.req.query("pathHash") || "";
    const isRecycle = toBool(c.req.query("isRecycle"));
    if (!vault || (!path && !pathHash)) return respond(c, Codes.ErrorInvalidParams);
    assertVaultAccess(c, vault);
    try {
      const file = await new FileService(c.env, c.get("config"), getClientMeta(c)).get(user.uid, {
        vault,
        path,
        pathHash,
        isRecycle,
      });
      return respond(c, Codes.Success.withData(serializeFileDTO(file)));
    } catch (e) {
      return respondError(c, Codes.ErrorFileGetFailed, e);
    }
  });

  // POST /api/file multipart/form-data 直接上传附件
  router.post("/file", async (c) => {
    const user = c.get("user")!;
    try {
      const contentLen = Number.parseInt(c.req.header("Content-Length") || "0", 10);
      if (Number.isFinite(contentLen) && contentLen > MAX_DIRECT_UPLOAD_BYTES + 1024 * 1024) {
        return respond(
          c,
          Codes.ErrorInvalidParams.withDetails("Uploaded file exceeds 25MB direct upload limit")
        );
      }
      const form = await c.req.parseBody();
      const vault = String(form.vault ?? c.req.query("vault") ?? "");
      const path = String(form.path ?? c.req.query("path") ?? "");
      const fileField = form.file;
      if (!vault || !path || !(fileField instanceof File)) {
        return respond(c, Codes.ErrorInvalidParams.withDetails("vault, path and file are required"));
      }
      assertVaultAccess(c, vault);
      if (fileField.size > MAX_DIRECT_UPLOAD_BYTES) {
        return respond(
          c,
          Codes.ErrorInvalidParams.withDetails("Uploaded file exceeds 25MB direct upload limit")
        );
      }
      const bytes = new Uint8Array(await fileField.arrayBuffer());
      const file = await new FileService(c.env, c.get("config"), getClientMeta(c)).directUpload(user.uid, {
        vault,
        path,
        pathHash: typeof form.pathHash === "string" ? form.pathHash : "",
        ctime: toNum(form.ctime, 0),
        mtime: toNum(form.mtime, 0),
        bytes,
      });
      await broadcastToUserViaDO(
        c.env,
        user.uid,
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
      return respond(c, Codes.SuccessCreate.withData(serializeFileDTO(file)));
    } catch (e) {
      return respondError(c, Codes.ErrorFileUploadFailed, e);
    }
  });

  router.delete("/file", async (c) => {
    const user = c.get("user")!;
    const body = await parseBodyOrQuery<Record<string, unknown>>(c);
    const vault = String(c.req.query("vault") || body.vault || "");
    const path = String(c.req.query("path") || body.path || "");
    const pathHash = String(c.req.query("pathHash") || body.pathHash || "");
    if (!vault || (!path && !pathHash)) return respond(c, Codes.ErrorInvalidParams);
    assertVaultAccess(c, vault);
    try {
      const file = await new FileService(c.env, c.get("config"), getClientMeta(c)).delete(user.uid, {
        vault,
        path,
        pathHash,
      });
      await broadcastToUserViaDO(
        c.env,
        user.uid,
        Codes.Success.withData({
          path: file.path,
          pathHash: file.pathHash,
          ctime: file.ctime,
          mtime: file.mtime,
          size: file.size,
          lastTime: file.lastTime,
        }).withVault(vault),
        WSSendAction.FileSyncDelete
      );
      return respond(c, Codes.SuccessDelete.withData(serializeFileDTO(file)));
    } catch (e) {
      return respondError(c, Codes.ErrorFileDeleteFailed, e);
    }
  });

  router.put("/file/restore", async (c) => {
    const user = c.get("user")!;
    const body = await parseBodyOrQuery<Record<string, unknown>>(c);
    const vault = String(body.vault ?? "");
    const path = String(body.path ?? "");
    const pathHash = String(body.pathHash ?? "");
    if (!vault || (!path && !pathHash)) return respond(c, Codes.ErrorInvalidParams);
    assertVaultAccess(c, vault);
    try {
      const file = await new FileService(c.env, c.get("config"), getClientMeta(c)).restore(user.uid, {
        vault,
        path,
        pathHash,
      });
      await broadcastToUserViaDO(
        c.env,
        user.uid,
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
      return respond(c, Codes.Success.withData(serializeFileDTO(file)));
    } catch (e) {
      return respondError(c, Codes.Failed, e);
    }
  });

  router.post("/file/rename", async (c) => {
    const user = c.get("user")!;
    const body = await parseBodyOrQuery<Record<string, unknown>>(c);
    const vault = String(body.vault ?? "");
    const path = String(body.path ?? "");
    const oldPath = String(body.oldPath ?? "");
    if (!vault || !path || !oldPath) return respond(c, Codes.ErrorInvalidParams);
    assertVaultAccess(c, vault);
    try {
      const { oldFile, newFile } = await new FileService(c.env, c.get("config"), getClientMeta(c)).rename(user.uid, {
        vault,
        path,
        pathHash: String(body.pathHash ?? ""),
        oldPath,
        oldPathHash: String(body.oldPathHash ?? ""),
      });
      await broadcastToUserViaDO(
        c.env,
        user.uid,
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
        WSSendAction.FileSyncRename
      );
      return respond(c, Codes.SuccessUpdate.withData(serializeFileDTO(newFile)));
    } catch (e) {
      return respondError(c, Codes.ErrorFileRenameFailed, e);
    }
  });

  router.get("/files", async (c) => {
    const user = c.get("user")!;
    const vault = c.req.query("vault") || "";
    if (!vault) return respond(c, Codes.ErrorInvalidParams);
    assertVaultAccess(c, vault);
    const { page, pageSize } = parsePageParams(c);
    try {
      const res = await new FileService(c.env, c.get("config"), getClientMeta(c)).list(
        user.uid,
        {
          vault,
          keyword: c.req.query("keyword") || "",
          isRecycle: toBool(c.req.query("isRecycle")),
          sortBy: c.req.query("sortBy") || "",
          sortOrder: c.req.query("sortOrder") || "",
        },
        page,
        pageSize
      );
      return respondList(
        c,
        Codes.Success,
        res.list.map(serializeFileDTO),
        res.pager.totalRows,
        res.pager.page,
        res.pager.pageSize
      );
    } catch (e) {
      return respondError(c, Codes.ErrorFileListFailed, e);
    }
  });

  router.delete("/file/recycle-clear", async (c) => {
    const user = c.get("user")!;
    const body = await parseBodyOrQuery<Record<string, unknown>>(c);
    const vault = String(body.vault || c.req.query("vault") || "");
    if (!vault) return respond(c, Codes.ErrorInvalidParams);
    assertVaultAccess(c, vault);
    try {
      await new FileService(c.env, c.get("config"), getClientMeta(c)).recycleClear(user.uid, {
        vault,
        path: String(body.path || c.req.query("path") || ""),
        pathHash: String(body.pathHash || c.req.query("pathHash") || ""),
      });
      return respond(c, Codes.SuccessDelete);
    } catch (e) {
      return respondError(c, Codes.ErrorFileDeleteFailed, e);
    }
  });

  // Setting 路由
  router.get("/setting", async (c) => {
    const user = c.get("user")!;
    const vault = c.req.query("vault") || "";
    if (!vault) return respond(c, Codes.ErrorInvalidParams);
    assertVaultAccess(c, vault);
    try {
      const s = await new SettingService(c.env, c.get("config"), getClientMeta(c)).get(user.uid, {
        vault,
        path: c.req.query("path") || "",
        pathHash: c.req.query("pathHash") || "",
      });
      return respond(c, Codes.Success.withData(serializeSettingDTO(s)));
    } catch (e) {
      return respondError(c, Codes.ErrorSettingGetFailed, e);
    }
  });

  router.post("/setting", async (c) => {
    const user = c.get("user")!;
    const body = await parseBodyOrQuery<Record<string, unknown>>(c);
    const vault = String(body.vault ?? "");
    const path = String(body.path ?? "");
    if (!vault || !path) return respond(c, Codes.ErrorInvalidParams);
    assertVaultAccess(c, vault);
    try {
      const { isNew, setting } = await new SettingService(c.env, c.get("config"), getClientMeta(c)).modifyOrCreate(
        user.uid,
        {
          vault,
          path,
          pathHash: String(body.pathHash ?? ""),
          content: String(body.content ?? ""),
          contentHash: String(body.contentHash ?? ""),
          ctime: toNum(body.ctime, 0),
          mtime: toNum(body.mtime, 0),
        },
        false
      );
      await broadcastToUserViaDO(
        c.env,
        user.uid,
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
      return respond(c, (isNew ? Codes.SuccessCreate : Codes.SuccessUpdate).withData(serializeSettingDTO(setting)));
    } catch (e) {
      return respondError(c, Codes.ErrorSettingModifyOrCreateFailed, e);
    }
  });

  router.delete("/setting", async (c) => {
    const user = c.get("user")!;
    const body = await parseBodyOrQuery<Record<string, unknown>>(c);
    const vault = String(c.req.query("vault") || body.vault || "");
    const path = String(c.req.query("path") || body.path || "");
    if (!vault || !path) return respond(c, Codes.ErrorInvalidParams);
    assertVaultAccess(c, vault);
    try {
      const setting = await new SettingService(c.env, c.get("config"), getClientMeta(c)).delete(user.uid, {
        vault,
        path,
        pathHash: String(c.req.query("pathHash") || body.pathHash || ""),
      });
      await broadcastToUserViaDO(
        c.env,
        user.uid,
        Codes.Success.withData({
          path: setting.path,
          pathHash: setting.pathHash,
          ctime: setting.ctime,
          mtime: setting.mtime,
          lastTime: setting.lastTime,
        }).withVault(vault),
        WSSendAction.SettingSyncDelete
      );
      return respond(c, Codes.SuccessDelete.withData(serializeSettingDTO(setting)));
    } catch (e) {
      return respondError(c, Codes.ErrorSettingDeleteFailed, e);
    }
  });

  router.post("/setting/rename", async (c) => {
    const user = c.get("user")!;
    const body = await parseBodyOrQuery<Record<string, unknown>>(c);
    const vault = String(body.vault ?? "");
    const oldPath = String(body.oldPath ?? "");
    const newPath = String(body.newPath ?? "");
    if (!vault || !oldPath || !newPath) return respond(c, Codes.ErrorInvalidParams);
    assertVaultAccess(c, vault);
    try {
      const { oldSetting, newSetting } = await new SettingService(c.env, c.get("config"), getClientMeta(c)).rename(user.uid, {
        vault,
        oldPath,
        oldPathHash: String(body.oldPathHash ?? ""),
        newPath,
        newPathHash: String(body.newPathHash ?? ""),
      });
      // 先广播旧路径删除，再广播新路径写入，防止其他设备残留旧配置
      await broadcastToUserViaDO(
        c.env,
        user.uid,
        Codes.Success.withData({
          path: oldSetting.path,
          pathHash: oldSetting.pathHash,
          ctime: oldSetting.ctime,
          mtime: oldSetting.mtime,
          lastTime: oldSetting.lastTime,
        }).withVault(vault),
        WSSendAction.SettingSyncDelete
      );
      await broadcastToUserViaDO(
        c.env,
        user.uid,
        Codes.Success.withData({
          vault,
          path: newSetting.path,
          pathHash: newSetting.pathHash,
          content: newSetting.content,
          contentHash: newSetting.contentHash,
          ctime: newSetting.ctime,
          mtime: newSetting.mtime,
          lastTime: newSetting.lastTime,
        }).withVault(vault),
        WSSendAction.SettingSyncModify
      );
      return respond(c, Codes.SuccessUpdate.withData(serializeSettingDTO(newSetting)));
    } catch (e) {
      return respondError(c, Codes.Failed, e);
    }
  });

  router.get("/settings", async (c) => {
    const user = c.get("user")!;
    const vault = c.req.query("vault") || "";
    if (!vault) return respond(c, Codes.ErrorInvalidParams);
    assertVaultAccess(c, vault);
    const { page, pageSize } = parsePageParams(c);
    try {
      const res = await new SettingService(c.env, c.get("config"), getClientMeta(c)).list(
        user.uid,
        { vault, keyword: c.req.query("keyword") || "" },
        page,
        pageSize
      );
      return respondList(
        c,
        Codes.Success,
        res.list.map(serializeSettingDTO),
        res.pager.totalRows,
        res.pager.page,
        res.pager.pageSize
      );
    } catch (e) {
      return respondError(c, Codes.ErrorSettingListFailed, e);
    }
  });

  return router;
}
