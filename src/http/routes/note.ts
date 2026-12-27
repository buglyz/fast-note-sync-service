import { Hono } from "hono";
import type { Env } from "../../types/env";
import { Codes } from "../../lib/code";
import { WSSendAction } from "../../lib/ws-actions";
import { NoteService } from "../../services/note-service";
import { NoteEditService } from "../../services/note-edit-service";
import { NoteHistoryService } from "../../services/note-history-service";
import { serializeNoteDTO } from "../../services/types";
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

export function createNoteRoutes(): Hono<{ Bindings: Env; Variables: AppVariables }> {
  const router = new Hono<{ Bindings: Env; Variables: AppVariables }>();
  router.use("/note", userAuthMiddleware);
  router.use("/note/*", userAuthMiddleware);
  router.use("/notes", userAuthMiddleware);

  const broadcastNoteModify = (
    env: Env,
    uid: number,
    vault: string,
    note: ReturnType<typeof serializeNoteDTO>
  ) =>
    broadcastToUserViaDO(
      env,
      uid,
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

  router.get("/note", async (c) => {
    const user = c.get("user")!;
    const vault = c.req.query("vault") || "";
    const path = c.req.query("path") || "";
    const pathHash = c.req.query("pathHash") || "";
    const isRecycle = toBool(c.req.query("isRecycle"));
    if (!vault || (!path && !pathHash)) return respond(c, Codes.ErrorInvalidParams);
    assertVaultAccess(c, vault);
    try {
      const note = await new NoteService(c.env, c.get("config"), getClientMeta(c)).get(user.uid, {
        vault,
        path,
        pathHash,
        isRecycle,
      });
      return respond(c, Codes.Success.withData(serializeNoteDTO(note)));
    } catch (e) {
      return respondError(c, Codes.ErrorNoteGetFailed, e);
    }
  });

  router.post("/note", async (c) => {
    const user = c.get("user")!;
    const body = await parseBodyOrQuery<Record<string, unknown>>(c);
    const vault = String(body.vault ?? "");
    const path = String(body.path ?? "");
    if (!vault || !path) return respond(c, Codes.ErrorInvalidParams);
    assertVaultAccess(c, vault);
    try {
      const svc = new NoteService(c.env, c.get("config"), getClientMeta(c));
      const { isNew, note } = await svc.modifyOrCreate(
        user.uid,
        {
          vault,
          path,
          pathHash: typeof body.pathHash === "string" ? body.pathHash : "",
          content: String(body.content ?? ""),
          contentHash: typeof body.contentHash === "string" ? body.contentHash : "",
          ctime: toNum(body.ctime, 0),
          mtime: toNum(body.mtime, 0),
          createOnly: toBool(body.createOnly),
        },
        false
      );
      const out = serializeNoteDTO(note);
      await broadcastNoteModify(c.env, user.uid, vault, out);
      return respond(c, (isNew ? Codes.SuccessCreate : Codes.SuccessUpdate).withData(out));
    } catch (e) {
      return respondError(c, Codes.ErrorNoteModifyOrCreateFailed, e);
    }
  });

  router.delete("/note", async (c) => {
    const user = c.get("user")!;
    const body = await parseBodyOrQuery<Record<string, unknown>>(c);
    const vault = String(c.req.query("vault") || body.vault || "");
    const path = String(c.req.query("path") || body.path || "");
    const pathHash = String(c.req.query("pathHash") || body.pathHash || "");
    if (!vault || (!path && !pathHash)) return respond(c, Codes.ErrorInvalidParams);
    assertVaultAccess(c, vault);
    try {
      const note = await new NoteService(c.env, c.get("config"), getClientMeta(c)).delete(user.uid, {
        vault,
        path,
        pathHash,
      });
      await broadcastToUserViaDO(
        c.env,
        user.uid,
        Codes.Success.withData({
          path: note.path,
          pathHash: note.pathHash,
          ctime: note.ctime,
          mtime: note.mtime,
          size: note.size,
          lastTime: note.lastTime,
        }).withVault(vault),
        WSSendAction.NoteSyncDelete
      );
      return respond(c, Codes.SuccessDelete.withData(serializeNoteDTO(note)));
    } catch (e) {
      return respondError(c, Codes.ErrorNoteDeleteFailed, e);
    }
  });

  router.put("/note/restore", async (c) => {
    const user = c.get("user")!;
    const body = await parseBodyOrQuery<Record<string, unknown>>(c);
    const vault = String(body.vault ?? "");
    const path = String(body.path ?? "");
    const pathHash = String(body.pathHash ?? "");
    if (!vault || (!path && !pathHash)) return respond(c, Codes.ErrorInvalidParams);
    assertVaultAccess(c, vault);
    try {
      const note = await new NoteService(c.env, c.get("config"), getClientMeta(c)).restore(user.uid, {
        vault,
        path,
        pathHash,
      });
      const out = serializeNoteDTO(note);
      await broadcastNoteModify(c.env, user.uid, vault, out);
      return respond(c, Codes.Success.withData(out));
    } catch (e) {
      return respondError(c, Codes.Failed, e);
    }
  });

  router.post("/note/rename", async (c) => {
    const user = c.get("user")!;
    const body = await parseBodyOrQuery<Record<string, unknown>>(c);
    const vault = String(body.vault ?? "");
    const path = String(body.path ?? "");
    const oldPath = String(body.oldPath ?? "");
    if (!vault || !path || !oldPath) return respond(c, Codes.ErrorInvalidParams);
    assertVaultAccess(c, vault);
    try {
      const { oldNote, newNote } = await new NoteService(c.env, c.get("config"), getClientMeta(c)).rename(user.uid, {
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
        WSSendAction.NoteSyncRename
      );
      return respond(c, Codes.SuccessUpdate.withData(serializeNoteDTO(newNote)));
    } catch (e) {
      return respondError(c, Codes.ErrorNoteRenameFailed, e);
    }
  });

  router.get("/notes", async (c) => {
    const user = c.get("user")!;
    const vault = c.req.query("vault") || "";
    if (!vault) return respond(c, Codes.ErrorInvalidParams);
    assertVaultAccess(c, vault);
    const { page, pageSize } = parsePageParams(c);
    try {
      const res = await new NoteService(c.env, c.get("config"), getClientMeta(c)).list(
        user.uid,
        {
          vault,
          keyword: c.req.query("keyword") || "",
          isRecycle: toBool(c.req.query("isRecycle")),
          searchMode: c.req.query("searchMode") || "",
          searchContent: toBool(c.req.query("searchContent")),
          sortBy: c.req.query("sortBy") || "",
          sortOrder: c.req.query("sortOrder") || "",
          paths: c.req.query("paths") || "",
        },
        page,
        pageSize
      );
      return respondList(c, Codes.Success, res.list, res.pager.totalRows, res.pager.page, res.pager.pageSize);
    } catch (e) {
      return respondError(c, Codes.ErrorNoteListFailed, e);
    }
  });

  router.delete("/note/recycle-clear", async (c) => {
    const user = c.get("user")!;
    const body = await parseBodyOrQuery<Record<string, unknown>>(c);
    const vault = String(body.vault || c.req.query("vault") || "");
    if (!vault) return respond(c, Codes.ErrorInvalidParams);
    assertVaultAccess(c, vault);
    try {
      await new NoteService(c.env, c.get("config"), getClientMeta(c)).recycleClear(user.uid, {
        vault,
        path: String(body.path || c.req.query("path") || ""),
        pathHash: String(body.pathHash || c.req.query("pathHash") || ""),
      });
      return respond(c, Codes.SuccessDelete);
    } catch (e) {
      return respondError(c, Codes.ErrorNoteDeleteFailed, e);
    }
  });

  // 高级编辑操作：frontmatter / append / prepend / replace
  router.patch("/note/frontmatter", async (c) => {
    const user = c.get("user")!;
    const body = await parseBodyOrQuery<Record<string, unknown>>(c);
    const vault = String(body.vault ?? "");
    const path = String(body.path ?? "");
    if (!vault || !path) return respond(c, Codes.ErrorInvalidParams);
    assertVaultAccess(c, vault);
    try {
      const note = await new NoteEditService(c.env, c.get("config"), getClientMeta(c)).patchFrontmatter(user.uid, {
        vault,
        path,
        pathHash: String(body.pathHash ?? ""),
        updates: (body.updates as Record<string, unknown>) || undefined,
        remove: Array.isArray(body.remove) ? body.remove.map(String) : undefined,
      });
      const out = serializeNoteDTO(note);
      await broadcastNoteModify(c.env, user.uid, vault, out);
      return respond(c, Codes.SuccessUpdate.withData(out));
    } catch (e) {
      return respondError(c, Codes.ErrorNoteContentModifyFailed, e);
    }
  });

  router.post("/note/append", async (c) => {
    const user = c.get("user")!;
    const body = await parseBodyOrQuery<Record<string, unknown>>(c);
    const vault = String(body.vault ?? "");
    const path = String(body.path ?? "");
    const content = String(body.content ?? "");
    if (!vault || !path || !content) return respond(c, Codes.ErrorInvalidParams);
    assertVaultAccess(c, vault);
    try {
      const note = await new NoteEditService(c.env, c.get("config"), getClientMeta(c)).append(user.uid, {
        vault,
        path,
        pathHash: String(body.pathHash ?? ""),
        content,
      });
      const out = serializeNoteDTO(note);
      await broadcastNoteModify(c.env, user.uid, vault, out);
      return respond(c, Codes.SuccessUpdate.withData(out));
    } catch (e) {
      return respondError(c, Codes.ErrorNoteContentModifyFailed, e);
    }
  });

  router.post("/note/prepend", async (c) => {
    const user = c.get("user")!;
    const body = await parseBodyOrQuery<Record<string, unknown>>(c);
    const vault = String(body.vault ?? "");
    const path = String(body.path ?? "");
    const content = String(body.content ?? "");
    if (!vault || !path || !content) return respond(c, Codes.ErrorInvalidParams);
    assertVaultAccess(c, vault);
    try {
      const note = await new NoteEditService(c.env, c.get("config"), getClientMeta(c)).prepend(user.uid, {
        vault,
        path,
        pathHash: String(body.pathHash ?? ""),
        content,
      });
      const out = serializeNoteDTO(note);
      await broadcastNoteModify(c.env, user.uid, vault, out);
      return respond(c, Codes.SuccessUpdate.withData(out));
    } catch (e) {
      return respondError(c, Codes.ErrorNoteContentModifyFailed, e);
    }
  });

  router.post("/note/replace", async (c) => {
    const user = c.get("user")!;
    const body = await parseBodyOrQuery<Record<string, unknown>>(c);
    const vault = String(body.vault ?? "");
    const path = String(body.path ?? "");
    const find = String(body.find ?? "");
    if (!vault || !path || !find) return respond(c, Codes.ErrorInvalidParams);
    assertVaultAccess(c, vault);
    try {
      const res = await new NoteEditService(c.env, c.get("config"), getClientMeta(c)).replace(user.uid, {
        vault,
        path,
        pathHash: String(body.pathHash ?? ""),
        find,
        replace: String(body.replace ?? ""),
        regex: toBool(body.regex),
        all: body.all !== undefined ? toBool(body.all) : true,
        failIfNoMatch: toBool(body.failIfNoMatch),
      });
      const outNote = serializeNoteDTO(res.note);
      if (res.matchCount > 0) {
        await broadcastNoteModify(c.env, user.uid, vault, outNote);
      }
      return respond(c, Codes.SuccessUpdate.withData({ matchCount: res.matchCount, note: outNote }));
    } catch (e) {
      return respondError(c, Codes.ErrorNoteContentModifyFailed, e);
    }
  });

  // 双链查询
  router.get("/note/backlinks", async (c) => {
    const user = c.get("user")!;
    const vault = c.req.query("vault") || "";
    const path = c.req.query("path") || "";
    if (!vault || !path) return respond(c, Codes.ErrorInvalidParams);
    assertVaultAccess(c, vault);
    try {
      const list = await new NoteEditService(c.env, c.get("config"), getClientMeta(c)).getBacklinks(user.uid, {
        vault,
        path,
        pathHash: c.req.query("pathHash") || "",
      });
      return respond(c, Codes.Success.withData(list));
    } catch (e) {
      return respondError(c, Codes.Failed, e);
    }
  });

  router.get("/note/outlinks", async (c) => {
    const user = c.get("user")!;
    const vault = c.req.query("vault") || "";
    const path = c.req.query("path") || "";
    if (!vault || !path) return respond(c, Codes.ErrorInvalidParams);
    assertVaultAccess(c, vault);
    try {
      const list = await new NoteEditService(c.env, c.get("config"), getClientMeta(c)).getOutlinks(user.uid, {
        vault,
        path,
        pathHash: c.req.query("pathHash") || "",
      });
      return respond(c, Codes.Success.withData(list));
    } catch (e) {
      return respondError(c, Codes.Failed, e);
    }
  });

  // 笔记历史版本
  router.get("/note/history", async (c) => {
    const user = c.get("user")!;
    const id = toNum(c.req.query("id"), 0);
    if (id <= 0) return respond(c, Codes.ErrorInvalidParams);
    try {
      const detail = await new NoteHistoryService(c.env, c.get("config")).get(
        user.uid,
        id,
        c.get("vaults") || ""
      );
      return respond(c, Codes.Success.withData(detail));
    } catch (e) {
      return respondError(c, Codes.ErrorHistoryNotFound, e);
    }
  });

  router.get("/note/histories", async (c) => {
    const user = c.get("user")!;
    const vault = c.req.query("vault") || "";
    const path = c.req.query("path") || "";
    const pathHash = c.req.query("pathHash") || "";
    if (!vault || (!path && !pathHash)) return respond(c, Codes.ErrorInvalidParams);
    assertVaultAccess(c, vault);
    const { page, pageSize } = parsePageParams(c);
    try {
      const res = await new NoteHistoryService(c.env, c.get("config")).list(
        user.uid,
        { vault, path, pathHash, isRecycle: toBool(c.req.query("isRecycle")) },
        page,
        pageSize
      );
      return respondList(c, Codes.Success, res.list, res.pager.totalRows, res.pager.page, res.pager.pageSize);
    } catch (e) {
      return respondError(c, Codes.ErrorHistoryNotFound, e);
    }
  });

  router.put("/note/history/restore", async (c) => {
    const user = c.get("user")!;
    const body = await parseBodyOrQuery<Record<string, unknown>>(c);
    const vault = String(body.vault ?? "");
    const historyId = toNum(body.historyId, 0);
    if (!vault || historyId <= 0) return respond(c, Codes.ErrorInvalidParams);
    assertVaultAccess(c, vault);
    try {
      const restored = await new NoteHistoryService(c.env, c.get("config")).restoreFromHistory(
        user.uid,
        historyId,
        { expectedVault: vault, allowedVaults: c.get("vaults") || "" }
      );
      const out = serializeNoteDTO(restored);
      await broadcastNoteModify(c.env, user.uid, vault, out);
      return respond(c, Codes.SuccessUpdate.withData(out));
    } catch (e) {
      return respondError(c, Codes.ErrorHistoryRestoreFailed, e);
    }
  });

  return router;
}
