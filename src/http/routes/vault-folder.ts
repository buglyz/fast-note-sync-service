import { Hono } from "hono";
import type { Env } from "../../types/env";
import { Codes } from "../../lib/code";
import { VaultService } from "../../services/vault-service";
import { FolderService } from "../../services/folder-service";
import { NoteService } from "../../services/note-service";
import { FileService } from "../../services/file-service";
import { serializeFileDTO, serializeFolderDTO } from "../../services/types";
import {
  assertVaultAccess,
  getClientMeta,
  parseBodyOrQuery,
  parsePageParams,
  respond,
  respondError,
  respondList,
  toNum,
  type AppVariables,
} from "../context";
import { requireWebGUIMiddleware, userAuthMiddleware } from "../middleware";

export function createVaultFolderRoutes(): Hono<{ Bindings: Env; Variables: AppVariables }> {
  const router = new Hono<{ Bindings: Env; Variables: AppVariables }>();

  // Vault 查询（所有认证客户端均可）
  router.get("/vault", userAuthMiddleware, async (c) => {
    const user = c.get("user")!;
    const list = await new VaultService(c.env).list(user.uid, c.get("vaults") || "");
    return respond(c, Codes.Success.withData(list));
  });

  // Vault 增改删（仅限 WebGUI）
  router.post("/vault", userAuthMiddleware, requireWebGUIMiddleware, async (c) => {
    const user = c.get("user")!;
    const body = await parseBodyOrQuery<Record<string, unknown>>(c);
    const vault = String(body.vault ?? "");
    const id = toNum(body.id, 0);
    if (!vault) return respond(c, Codes.ErrorInvalidParams);
    assertVaultAccess(c, vault);
    try {
      const vaultSvc = new VaultService(c.env);
      if (id > 0 && c.get("vaults")) {
        const existing = await vaultSvc.getById(user.uid, id);
        if (existing) assertVaultAccess(c, existing.vault);
      }
      const data = await vaultSvc.createOrUpdate(user.uid, { id, vault });
      return respond(c, (id > 0 ? Codes.SuccessUpdate : Codes.SuccessCreate).withData(data));
    } catch (e) {
      return respondError(c, Codes.Failed, e);
    }
  });

  router.delete("/vault", userAuthMiddleware, requireWebGUIMiddleware, async (c) => {
    const user = c.get("user")!;
    const body = await parseBodyOrQuery<Record<string, unknown>>(c);
    const id = toNum(body.id, 0);
    if (id <= 0) return respond(c, Codes.ErrorInvalidParams);
    try {
      const vaultSvc = new VaultService(c.env);
      if (c.get("vaults")) {
        const existing = await vaultSvc.getById(user.uid, id);
        if (existing) assertVaultAccess(c, existing.vault);
      }
      await vaultSvc.delete(user.uid, id);
      return respond(c, Codes.SuccessDelete);
    } catch (e) {
      return respondError(c, Codes.Failed, e);
    }
  });

  router.post("/vault/rebuild-index", userAuthMiddleware, requireWebGUIMiddleware, async (c) => {
    const user = c.get("user")!;
    const body = await parseBodyOrQuery<Record<string, unknown>>(c);
    const id = toNum(body.id ?? c.req.query("id"), 0);
    if (id <= 0) return respond(c, Codes.ErrorInvalidParams);
    try {
      const vaultSvc = new VaultService(c.env);
      if (c.get("vaults")) {
        const existing = await vaultSvc.getById(user.uid, id);
        if (existing) assertVaultAccess(c, existing.vault);
      }
      const count = await vaultSvc.rebuildFtsIndex(user.uid, id);
      return respond(c, Codes.Success.withData({ indexed: count }));
    } catch (e) {
      return respondError(c, Codes.Failed, e);
    }
  });

  router.post("/vault/force-delete-item", userAuthMiddleware, requireWebGUIMiddleware, async (c) => {
    const user = c.get("user")!;
    const body = await parseBodyOrQuery<Record<string, unknown>>(c);
    const vaultId = toNum(body.vaultId, 0);
    const type = String(body.type ?? "");
    const id = toNum(body.id, 0);
    if (vaultId <= 0 || id <= 0 || (type !== "note" && type !== "file")) {
      return respond(c, Codes.ErrorInvalidParams);
    }
    try {
      const vaultSvc = new VaultService(c.env);
      if (c.get("vaults")) {
        const existing = await vaultSvc.getById(user.uid, vaultId);
        if (existing) assertVaultAccess(c, existing.vault);
      }
      await vaultSvc.forceDeleteItem(user.uid, vaultId, type, id);
      return respond(c, Codes.SuccessDelete);
    } catch (e) {
      return respondError(c, Codes.Failed, e);
    }
  });

  // Folder 路由
  router.get("/folder", userAuthMiddleware, async (c) => {
    const user = c.get("user")!;
    const vault = c.req.query("vault") || "";
    if (!vault) return respond(c, Codes.ErrorInvalidParams);
    assertVaultAccess(c, vault);
    try {
      const folder = await new FolderService(c.env, getClientMeta(c)).get(user.uid, {
        vault,
        path: c.req.query("path") || "",
        pathHash: c.req.query("pathHash") || "",
      });
      return respond(c, Codes.Success.withData(serializeFolderDTO(folder)));
    } catch (e) {
      return respondError(c, Codes.ErrorFolderGetFailed, e);
    }
  });

  router.post("/folder", userAuthMiddleware, async (c) => {
    const user = c.get("user")!;
    const body = await parseBodyOrQuery<Record<string, unknown>>(c);
    const vault = String(body.vault ?? "");
    const path = String(body.path ?? "");
    if (!vault || !path) return respond(c, Codes.ErrorInvalidParams);
    assertVaultAccess(c, vault);
    try {
      const folder = await new FolderService(c.env, getClientMeta(c)).updateOrCreate(user.uid, {
        vault,
        path,
        pathHash: typeof body.pathHash === "string" ? body.pathHash : "",
      });
      return respond(c, Codes.SuccessCreate.withData(serializeFolderDTO(folder)));
    } catch (e) {
      return respondError(c, Codes.ErrorFolderModifyOrCreateFailed, e);
    }
  });

  router.delete("/folder", userAuthMiddleware, async (c) => {
    const user = c.get("user")!;
    const body = await parseBodyOrQuery<Record<string, unknown>>(c);
    const vault = String(body.vault ?? "");
    const path = String(body.path ?? "");
    const pathHash = String(body.pathHash ?? "");
    if (!vault || (!path && !pathHash)) return respond(c, Codes.ErrorInvalidParams);
    assertVaultAccess(c, vault);
    try {
      const folder = await new FolderService(c.env, getClientMeta(c)).delete(user.uid, {
        vault,
        path,
        pathHash,
      });
      return respond(c, Codes.SuccessDelete.withData(serializeFolderDTO(folder)));
    } catch (e) {
      return respondError(c, Codes.ErrorFolderDeleteFailed, e);
    }
  });

  router.get("/folders", userAuthMiddleware, async (c) => {
    const user = c.get("user")!;
    const vault = c.req.query("vault") || "";
    if (!vault) return respond(c, Codes.ErrorInvalidParams);
    assertVaultAccess(c, vault);
    try {
      const list = await new FolderService(c.env, getClientMeta(c)).list(user.uid, {
        vault,
        path: c.req.query("path") || "",
        pathHash: c.req.query("pathHash") || "",
      });
      return respond(c, Codes.Success.withData(list.map(serializeFolderDTO)));
    } catch (e) {
      return respondError(c, Codes.ErrorFolderListFailed, e);
    }
  });

  router.get("/folder/notes", userAuthMiddleware, async (c) => {
    const user = c.get("user")!;
    const vault = c.req.query("vault") || "";
    if (!vault) return respond(c, Codes.ErrorInvalidParams);
    assertVaultAccess(c, vault);
    const { page, pageSize } = parsePageParams(c);
    try {
      const res = await new NoteService(c.env, c.get("config"), getClientMeta(c)).listByFolder(
        user.uid,
        {
          vault,
          path: c.req.query("path") || "",
          pathHash: c.req.query("pathHash") || "",
          sortBy: c.req.query("sortBy") || "",
          sortOrder: c.req.query("sortOrder") || "",
        },
        page,
        pageSize
      );
      return respondList(c, Codes.Success, res.list, res.pager.totalRows, res.pager.page, res.pager.pageSize);
    } catch (e) {
      return respondError(c, Codes.ErrorNoteListFailed, e);
    }
  });

  router.get("/folder/files", userAuthMiddleware, async (c) => {
    const user = c.get("user")!;
    const vault = c.req.query("vault") || "";
    if (!vault) return respond(c, Codes.ErrorInvalidParams);
    assertVaultAccess(c, vault);
    const { page, pageSize } = parsePageParams(c);
    try {
      const res = await new FileService(c.env, c.get("config"), getClientMeta(c)).listByFolder(
        user.uid,
        {
          vault,
          path: c.req.query("path") || "",
          pathHash: c.req.query("pathHash") || "",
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

  router.get("/folder/tree", userAuthMiddleware, async (c) => {
    const user = c.get("user")!;
    const vault = c.req.query("vault") || "";
    const depth = toNum(c.req.query("depth"), 0);
    if (!vault) return respond(c, Codes.ErrorInvalidParams);
    assertVaultAccess(c, vault);
    try {
      const tree = await new FolderService(c.env, getClientMeta(c)).getTree(user.uid, vault, depth);
      return respond(c, Codes.Success.withData(tree));
    } catch (e) {
      return respondError(c, Codes.ErrorFolderListFailed, e);
    }
  });

  return router;
}
