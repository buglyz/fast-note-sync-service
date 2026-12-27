import { Hono } from "hono";
import type { Env } from "../../types/env";
import { Codes } from "../../lib/code";
import { getBaseName, guessContentType } from "../../lib/path";
import { buildSafeAttachmentHeaders } from "../../lib/security";
import { WSSendAction } from "../../lib/ws-actions";
import { ShareService } from "../../services/share-service";
import { NoteService } from "../../services/note-service";
import { FileService } from "../../services/file-service";
import { TokenService } from "../../services/token-service";
import { SyncLogService } from "../../services/sync-log-service";
import { VaultService } from "../../services/vault-service";
import { broadcastToUserViaDO, getSyncHubStub } from "../../ws/sync-hub-do";
import {
  assertVaultAccess,
  parseBodyOrQuery,
  parsePageParams,
  respond,
  respondError,
  respondList,
  toBool,
  toNum,
  type AppVariables,
} from "../context";
import { requireWebGUIMiddleware, shareAuthMiddleware, userAuthMiddleware } from "../middleware";

export function createShareTokenLogRoutes(): Hono<{ Bindings: Env; Variables: AppVariables }> {
  const router = new Hono<{ Bindings: Env; Variables: AppVariables }>();

  // ---------- 公开受控分享只读接口（使用 Share-Token） ----------
  router.get("/share/note", shareAuthMiddleware, async (c) => {
    const entity = c.get("shareEntity")!;
    const shareToken = c.get("shareToken")!;
    const noteId = toNum(c.req.query("id"), 0);
    if (noteId <= 0) return respond(c, Codes.ErrorInvalidParams);

    try {
      const note = await new NoteService(c.env, c.get("config")).getById(entity.uid, noteId);
      const fileLinks: Record<string, string> = {};
      const allowedFileIds = (entity.resources.file ?? [])
        .map((fidStr) => Number.parseInt(fidStr, 10))
        .filter((fid) => Number.isFinite(fid) && fid > 0);

      // 批量查询关联附件路径，消除 N+1 并过滤软删除附件
      for (let i = 0; i < allowedFileIds.length; i += 80) {
        const slice = allowedFileIds.slice(i, i + 80);
        const rows = await c.env.DB.prepare(
          `SELECT id, path FROM file WHERE uid = ? AND action != 'delete' AND id IN (${slice.map(() => "?").join(",")})`
        )
          .bind(entity.uid, ...slice)
          .all<{ id: number; path: string }>();
        for (const f of rows.results ?? []) {
          const url = `/api/share/file?id=${f.id}&shareToken=${encodeURIComponent(shareToken)}`;
          fileLinks[f.path] = url;
          fileLinks[getBaseName(f.path)] = url;
        }
      }

      return respond(
        c,
        Codes.Success.withData({
          path: note.path,
          pathHash: note.pathHash,
          content: note.content,
          contentHash: note.contentHash,
          fileLinks,
          version: note.version,
          ctime: note.ctime,
          mtime: note.mtime,
          lastTime: note.lastTime,
          updatedAt: note.updatedAt,
          createdAt: note.createdAt,
        })
      );
    } catch (e) {
      return respondError(c, Codes.ErrorNoteNotFound, e);
    }
  });

  router.get("/share/file", shareAuthMiddleware, async (c) => {
    const entity = c.get("shareEntity")!;
    const fileId = toNum(c.req.query("id"), 0);
    if (fileId <= 0) return respond(c, Codes.ErrorInvalidParams);

    try {
      const file = await new FileService(c.env, c.get("config")).getById(entity.uid, fileId);
      const obj = await c.env.BUCKET.get(file.savePath);
      if (!obj) return c.text("Not Found", 404);

      const headers = buildSafeAttachmentHeaders({
        contentType: guessContentType(file.path),
        filePath: file.path,
        etag: `"${file.contentHash}"`,
        cacheControl: "private, no-store",
        vary: "Share-Token",
      });
      return new Response(obj.body, { status: 200, headers });
    } catch {
      return c.text("Not Found", 404);
    }
  });

  // ---------- 需登录分享管理接口 ----------
  router.post("/share", userAuthMiddleware, async (c) => {
    const user = c.get("user")!;
    const body = await parseBodyOrQuery<Record<string, unknown>>(c);
    const vault = String(body.vault ?? "");
    const path = String(body.path ?? "");
    const pathHash = String(body.pathHash ?? "");
    if (!vault || !path) return respond(c, Codes.ErrorInvalidParams);
    assertVaultAccess(c, vault);
    try {
      const shareSvc = new ShareService(c.env, c.get("config"));
      const data = await shareSvc.create(user.uid, {
        vault,
        path,
        pathHash,
        password: typeof body.password === "string" ? body.password : "",
        expireAt: toNum(body.expireAt, 0),
      });
      const paths = await shareSvc.listSharedNotePaths(user.uid);
      await broadcastToUserViaDO(c.env, user.uid, Codes.Success.withData({ paths }), WSSendAction.ShareSyncRefresh);
      return respond(c, Codes.SuccessCreate.withData(data));
    } catch (e) {
      return respondError(c, Codes.Failed, e);
    }
  });

  router.get("/share", userAuthMiddleware, async (c) => {
    const user = c.get("user")!;
    const vault = c.req.query("vault") || "";
    const path = c.req.query("path") || "";
    const pathHash = c.req.query("pathHash") || "";
    if (!vault || !path) return respond(c, Codes.ErrorInvalidParams);
    assertVaultAccess(c, vault);
    try {
      const data = await new ShareService(c.env, c.get("config")).query(user.uid, {
        vault,
        path,
        pathHash,
      });
      return respond(c, Codes.Success.withData(data));
    } catch (e) {
      return respondError(c, Codes.ErrorShareNotFound, e);
    }
  });

  router.post("/share/password", userAuthMiddleware, async (c) => {
    const user = c.get("user")!;
    const body = await parseBodyOrQuery<Record<string, unknown>>(c);
    const vault = String(body.vault ?? "");
    const path = String(body.path ?? "");
    if (!vault || !path) return respond(c, Codes.ErrorInvalidParams);
    assertVaultAccess(c, vault);
    try {
      await new ShareService(c.env, c.get("config")).updatePassword(user.uid, {
        vault,
        path,
        pathHash: String(body.pathHash ?? ""),
        password: String(body.password ?? ""),
        expireAt: toNum(body.expireAt, 0),
      });
      return respond(c, Codes.SuccessUpdate);
    } catch (e) {
      return respondError(c, Codes.Failed, e);
    }
  });

  router.delete("/share", userAuthMiddleware, async (c) => {
    const user = c.get("user")!;
    const body = await parseBodyOrQuery<Record<string, unknown>>(c);
    const vault = String(body.vault || c.req.query("vault") || "");
    if (vault) assertVaultAccess(c, vault);
    try {
      const shareSvc = new ShareService(c.env, c.get("config"));
      await shareSvc.cancel(user.uid, {
        vault,
        id: toNum(body.id ?? c.req.query("id"), 0),
        path: String(body.path || c.req.query("path") || ""),
        pathHash: String(body.pathHash || c.req.query("pathHash") || ""),
        allowedVaults: c.get("vaults") || "",
      });
      const paths = await shareSvc.listSharedNotePaths(user.uid);
      await broadcastToUserViaDO(c.env, user.uid, Codes.Success.withData({ paths }), WSSendAction.ShareSyncRefresh);
      return respond(c, Codes.SuccessDelete);
    } catch (e) {
      return respondError(c, Codes.Failed, e);
    }
  });

  router.post("/share/short_link", userAuthMiddleware, async (c) => {
    const user = c.get("user")!;
    const body = await parseBodyOrQuery<Record<string, unknown>>(c);
    const vault = String(body.vault ?? "");
    const path = String(body.path ?? "");
    if (!vault || !path) return respond(c, Codes.ErrorInvalidParams);
    assertVaultAccess(c, vault);
    try {
      const origin = new URL(c.req.url).origin;
      const shortLink = await new ShareService(c.env, c.get("config")).createShortLink(
        user.uid,
        {
          vault,
          path,
          pathHash: String(body.pathHash ?? ""),
          url: String(body.url ?? ""),
          isForce: toBool(body.is_force),
        },
        origin
      );
      return respond(c, Codes.Success.withData({ shortLink }));
    } catch (e) {
      return respondError(c, Codes.Failed, e);
    }
  });

  router.get("/shares", userAuthMiddleware, async (c) => {
    const user = c.get("user")!;
    const { page, pageSize } = parsePageParams(c);
    const res = await new ShareService(c.env, c.get("config")).list(
      user.uid,
      {
        sortBy: c.req.query("sort_by") || c.req.query("sortBy") || "",
        sortOrder: c.req.query("sort_order") || c.req.query("sortOrder") || "",
      },
      page,
      pageSize
    );
    return respondList(c, Codes.Success, res.list, res.pager.totalRows, res.pager.page, res.pager.pageSize);
  });

  router.get("/notes/share-paths", userAuthMiddleware, async (c) => {
    const user = c.get("user")!;
    const vault = c.req.query("vault") || "";
    if (vault) assertVaultAccess(c, vault);
    const paths = await new ShareService(c.env, c.get("config")).listSharedNotePaths(user.uid, vault);
    return respond(c, Codes.Success.withData(paths));
  });

  // ---------- 令牌管理（仅限 WebGUI） ----------
  router.get("/tokens", userAuthMiddleware, requireWebGUIMiddleware, async (c) => {
    const user = c.get("user")!;
    let activeMap: Record<string, string[]> = {};
    try {
      const stub = getSyncHubStub(c.env);
      const r = await stub.fetch(`https://sync-hub/internal/token/active/${user.uid}`);
      if (r.ok) activeMap = (await r.json()) as Record<string, string[]>;
    } catch {
      activeMap = {};
    }
    const list = await new TokenService(c.env, c.get("config")).list(user.uid, activeMap);
    return respond(c, Codes.Success.withData(list));
  });

  router.delete("/tokens/clean-expired", userAuthMiddleware, requireWebGUIMiddleware, async (c) => {
    const user = c.get("user")!;
    const deleted = await new TokenService(c.env, c.get("config")).cleanExpired(user.uid);
    return respond(c, Codes.SuccessDelete.withData({ deleted }));
  });

  router.post("/token", userAuthMiddleware, requireWebGUIMiddleware, async (c) => {
    const user = c.get("user")!;
    const body = await parseBodyOrQuery<Record<string, unknown>>(c);
    const clientType = String(body.clientType ?? "");
    if (!clientType) return respond(c, Codes.ErrorInvalidParams.withDetails("clientType is required"));
    try {
      const data = await new TokenService(c.env, c.get("config")).issueManualToken(
        user.uid,
        user.nickname,
        {
          clientType,
          scope: String(body.scope ?? ""),
          protocol: String(body.protocol ?? ""),
          client: String(body.client ?? ""),
          function: String(body.function ?? ""),
          expiredDays: toNum(body.expiredDays, 365),
          boundIp: String(body.boundIp ?? ""),
          userAgent: String(body.userAgent ?? ""),
          vaults: String(body.vaults ?? ""),
        }
      );
      return respond(c, Codes.SuccessCreate.withData(data));
    } catch (e) {
      return respondError(c, Codes.ErrorTokenGenerate, e);
    }
  });

  router.put("/token/:id", userAuthMiddleware, requireWebGUIMiddleware, async (c) => {
    const user = c.get("user")!;
    const id = toNum(c.req.param("id"), 0);
    if (id <= 0) return respond(c, Codes.ErrorInvalidParams);
    const body = await parseBodyOrQuery<Record<string, unknown>>(c);
    try {
      const updated = await new TokenService(c.env, c.get("config")).update(user.uid, id, {
        clientType: typeof body.clientType === "string" ? body.clientType : undefined,
        scope: typeof body.scope === "string" ? body.scope : undefined,
        protocol: typeof body.protocol === "string" ? body.protocol : undefined,
        client: typeof body.client === "string" ? body.client : undefined,
        function: typeof body.function === "string" ? body.function : undefined,
        expiredDays: toNum(body.expiredDays, 0),
        boundIp: typeof body.boundIp === "string" ? body.boundIp : undefined,
        userAgent: typeof body.userAgent === "string" ? body.userAgent : undefined,
        vaults: typeof body.vaults === "string" ? body.vaults : undefined,
      });
      await getSyncHubStub(c.env)
        .fetch("https://sync-hub/internal/token/scope", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            uid: user.uid,
            tokenId: id,
            scope: updated.scope,
            vaults: updated.vaults,
          }),
        })
        .catch(() => {});
      return respond(c, Codes.SuccessUpdate.withData(updated));
    } catch (e) {
      return respondError(c, Codes.Failed, e);
    }
  });

  router.delete("/token/:id", userAuthMiddleware, requireWebGUIMiddleware, async (c) => {
    const user = c.get("user")!;
    const id = toNum(c.req.param("id"), 0);
    if (id <= 0) return respond(c, Codes.ErrorInvalidParams);
    await new TokenService(c.env, c.get("config")).revoke(user.uid, id);
    await getSyncHubStub(c.env)
      .fetch("https://sync-hub/internal/token/kick", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ uid: user.uid, tokenId: id }),
      })
      .catch(() => {});
    return respond(c, Codes.SuccessDelete);
  });

  router.post("/token/:id/rotate", userAuthMiddleware, requireWebGUIMiddleware, async (c) => {
    const user = c.get("user")!;
    const id = toNum(c.req.param("id"), 0);
    if (id <= 0) return respond(c, Codes.ErrorInvalidParams);
    try {
      const data = await new TokenService(c.env, c.get("config")).rotate(user.uid, user.nickname, id);
      await getSyncHubStub(c.env)
        .fetch("https://sync-hub/internal/token/kick", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ uid: user.uid, tokenId: id }),
        })
        .catch(() => {});
      return respond(c, Codes.SuccessUpdate.withData(data));
    } catch (e) {
      return respondError(c, Codes.Failed, e);
    }
  });

  router.get("/token/:id/logs", userAuthMiddleware, requireWebGUIMiddleware, async (c) => {
    const user = c.get("user")!;
    const id = toNum(c.req.param("id"), 0);
    if (id <= 0) return respond(c, Codes.ErrorInvalidParams);
    const { page, pageSize } = parsePageParams(c);
    const res = await new TokenService(c.env, c.get("config")).listLogs(user.uid, id, page, pageSize);
    return respondList(c, Codes.Success, res.list, res.pager.totalRows, res.pager.page, res.pager.pageSize);
  });

  // ---------- 同步日志（仅限 WebGUI） ----------
  router.get("/sync-logs", userAuthMiddleware, requireWebGUIMiddleware, async (c) => {
    const user = c.get("user")!;
    const { page, pageSize } = parsePageParams(c);
    const vaultName = c.req.query("vault") || "";
    if (vaultName) assertVaultAccess(c, vaultName);
    let vaultId: number | undefined;
    if (vaultName) {
      const v = await new VaultService(c.env).getByName(user.uid, vaultName);
      vaultId = v?.id ?? -1;
    }
    const res = await new SyncLogService(c.env).list(
      user.uid,
      {
        vaultId,
        type: c.req.query("type") || "",
        action: c.req.query("action") || "",
      },
      page,
      pageSize
    );
    return respondList(c, Codes.Success, res.list, res.pager.totalRows, res.pager.page, res.pager.pageSize);
  });

  return router;
}
