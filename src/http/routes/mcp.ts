import { Hono } from "hono";
import { SERVER_VERSION, type Env } from "../../types/env";
import { Codes } from "../../lib/code";
import { verifyVaultAccess } from "../../lib/permission";
import { WSSendAction } from "../../lib/ws-actions";
import { VaultService } from "../../services/vault-service";
import { FolderService } from "../../services/folder-service";
import { NoteService } from "../../services/note-service";
import { NoteEditService } from "../../services/note-edit-service";
import { FileService } from "../../services/file-service";
import { serializeFileDTO, serializeNoteDTO } from "../../services/types";
import { broadcastToUserViaDO } from "../../ws/sync-hub-do";
import { getClientMeta, toBool, toNum, type AppContext, type AppVariables } from "../context";
import { userAuthMiddleware } from "../middleware";

interface JsonRpcRequest {
  jsonrpc?: string;
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

interface McpToolDef {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

const MCP_TOOLS: McpToolDef[] = [
  { name: "vault_list", description: "List all accessible vaults", inputSchema: { type: "object", properties: {} } },
  { name: "vault_get", description: "Get vault by ID", inputSchema: { type: "object", properties: { id: { type: "number" } }, required: ["id"] } },
  { name: "vault_create_or_update", description: "Create or update a vault", inputSchema: { type: "object", properties: { vault: { type: "string" }, id: { type: "number" } }, required: ["vault"] } },
  { name: "vault_delete", description: "Delete a vault by ID", inputSchema: { type: "object", properties: { id: { type: "number" } }, required: ["id"] } },
  { name: "folder_delete", description: "Delete a folder in vault", inputSchema: { type: "object", properties: { vault: { type: "string" }, path: { type: "string" } }, required: ["path"] } },
  { name: "note_list", description: "List or search notes in a vault", inputSchema: { type: "object", properties: { vault: { type: "string" }, keyword: { type: "string" }, searchMode: { type: "string" }, searchContent: { type: "boolean" }, isRecycle: { type: "boolean" }, page: { type: "number" }, pageSize: { type: "number" } } } },
  { name: "note_get", description: "Read a note content by path", inputSchema: { type: "object", properties: { vault: { type: "string" }, path: { type: "string" }, isRecycle: { type: "boolean" } }, required: ["path"] } },
  { name: "note_create_or_update", description: "Create or update a note", inputSchema: { type: "object", properties: { vault: { type: "string" }, path: { type: "string" }, content: { type: "string" }, createOnly: { type: "boolean" } }, required: ["path", "content"] } },
  { name: "note_delete", description: "Move a note to recycle bin", inputSchema: { type: "object", properties: { vault: { type: "string" }, path: { type: "string" } }, required: ["path"] } },
  { name: "note_rename", description: "Rename or move a note", inputSchema: { type: "object", properties: { vault: { type: "string" }, oldPath: { type: "string" }, newPath: { type: "string" }, path: { type: "string" } }, required: ["oldPath"] } },
  { name: "note_restore", description: "Restore a note from recycle bin", inputSchema: { type: "object", properties: { vault: { type: "string" }, path: { type: "string" } }, required: ["path"] } },
  { name: "note_recycle_clear", description: "Clear note recycle bin", inputSchema: { type: "object", properties: { vault: { type: "string" }, path: { type: "string" } } } },
  { name: "note_patch_frontmatter", description: "Update or remove YAML frontmatter fields", inputSchema: { type: "object", properties: { vault: { type: "string" }, path: { type: "string" }, updates: { type: "object" }, remove: { type: "array", items: { type: "string" } } }, required: ["path"] } },
  { name: "note_append", description: "Append content to a note", inputSchema: { type: "object", properties: { vault: { type: "string" }, path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] } },
  { name: "note_prepend", description: "Prepend content after frontmatter", inputSchema: { type: "object", properties: { vault: { type: "string" }, path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] } },
  { name: "note_replace", description: "Find and replace text in a note", inputSchema: { type: "object", properties: { vault: { type: "string" }, path: { type: "string" }, find: { type: "string" }, replace: { type: "string" }, regex: { type: "boolean" }, all: { type: "boolean" }, failIfNoMatch: { type: "boolean" } }, required: ["path", "find", "replace"] } },
  { name: "note_get_backlinks", description: "Get backlinks pointing to a note", inputSchema: { type: "object", properties: { vault: { type: "string" }, path: { type: "string" } }, required: ["path"] } },
  { name: "note_get_outlinks", description: "Get outgoing wiki links from a note", inputSchema: { type: "object", properties: { vault: { type: "string" }, path: { type: "string" } }, required: ["path"] } },
  { name: "file_list", description: "List attachments in a vault", inputSchema: { type: "object", properties: { vault: { type: "string" }, keyword: { type: "string" }, isRecycle: { type: "boolean" }, page: { type: "number" }, pageSize: { type: "number" } } } },
  { name: "file_get_info", description: "Get attachment metadata", inputSchema: { type: "object", properties: { vault: { type: "string" }, path: { type: "string" } }, required: ["path"] } },
  { name: "file_read", description: "Read attachment binary as base64", inputSchema: { type: "object", properties: { vault: { type: "string" }, path: { type: "string" } }, required: ["path"] } },
  { name: "file_write", description: "Write base64 attachment content to vault", inputSchema: { type: "object", properties: { vault: { type: "string" }, path: { type: "string" }, content: { type: "string" } }, required: ["path", "content"] } },
  { name: "file_delete", description: "Delete an attachment", inputSchema: { type: "object", properties: { vault: { type: "string" }, path: { type: "string" } }, required: ["path"] } },
  { name: "file_rename", description: "Rename an attachment", inputSchema: { type: "object", properties: { vault: { type: "string" }, oldPath: { type: "string" }, newPath: { type: "string" } }, required: ["oldPath", "newPath"] } },
  { name: "file_restore", description: "Restore an attachment from recycle bin", inputSchema: { type: "object", properties: { vault: { type: "string" }, path: { type: "string" } }, required: ["path"] } },
  { name: "file_recycle_clear", description: "Clear attachment recycle bin", inputSchema: { type: "object", properties: { vault: { type: "string" }, path: { type: "string" } } } },
];

function resolveVault(c: AppContext, args: Record<string, unknown>): string {
  const argVault = typeof args.vault === "string" ? args.vault.trim() : "";
  const headerVault = (c.req.header("X-Default-Vault-Name") || "").trim();
  const v = !argVault || argVault === "default" ? headerVault : argVault;
  if (!v) throw new Error("vault is required (or set X-Default-Vault-Name header)");
  const allowed = c.get("vaults") || "";
  if (allowed && !verifyVaultAccess(allowed, v)) {
    throw new Error(`vault access restricted: ${v}`);
  }
  return v;
}

function bytesToBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.byteLength; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
}

function base64ToBytes(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function executeMcpTool(
  c: AppContext,
  name: string,
  args: Record<string, unknown>
): Promise<unknown> {
  const uid = c.get("user")!.uid;
  const config = c.get("config");
  const client = getClientMeta(c);
  const vaultSvc = new VaultService(c.env);
  const noteSvc = new NoteService(c.env, config, client);
  const noteEditSvc = new NoteEditService(c.env, config, client);
  const fileSvc = new FileService(c.env, config, client);

  switch (name) {
    case "vault_list":
      return { vaults: await vaultSvc.list(uid, c.get("vaults") || "") };
    case "vault_get":
      return await vaultSvc.getById(uid, toNum(args.id, 0));
    case "vault_create_or_update":
      return await vaultSvc.createOrUpdate(uid, {
        id: toNum(args.id, 0),
        vault: String(args.vault ?? ""),
      });
    case "vault_delete":
      await vaultSvc.delete(uid, toNum(args.id, 0));
      return { deleted: true };

    case "folder_delete": {
      const vault = resolveVault(c, args);
      const res = await new FolderService(c.env, client).delete(uid, { vault, path: String(args.path ?? "") });
      await broadcastToUserViaDO(
        c.env,
        uid,
        Codes.Success.withData({ path: res.path, pathHash: res.pathHash, ctime: res.ctime, mtime: res.mtime, lastTime: res.lastTime }).withVault(vault),
        WSSendAction.FolderSyncDelete
      );
      return res;
    }

    case "note_list": {
      const vault = resolveVault(c, args);
      return await noteSvc.list(
        uid,
        {
          vault,
          keyword: String(args.keyword ?? ""),
          searchMode: String(args.searchMode ?? ""),
          searchContent: toBool(args.searchContent),
          isRecycle: toBool(args.isRecycle),
        },
        toNum(args.page, 1),
        toNum(args.pageSize, 20)
      );
    }
    case "note_get": {
      const vault = resolveVault(c, args);
      const note = await noteSvc.get(uid, { vault, path: String(args.path ?? ""), isRecycle: toBool(args.isRecycle) });
      return serializeNoteDTO(note);
    }
    case "note_create_or_update": {
      const vault = resolveVault(c, args);
      const { note } = await noteSvc.modifyOrCreate(
        uid,
        { vault, path: String(args.path ?? ""), content: String(args.content ?? ""), createOnly: toBool(args.createOnly) },
        false
      );
      await broadcastToUserViaDO(
        c.env,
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
      return serializeNoteDTO(note);
    }
    case "note_delete": {
      const vault = resolveVault(c, args);
      const note = await noteSvc.delete(uid, { vault, path: String(args.path ?? "") });
      await broadcastToUserViaDO(
        c.env,
        uid,
        Codes.Success.withData({ path: note.path, pathHash: note.pathHash, ctime: note.ctime, mtime: note.mtime, size: note.size, lastTime: note.lastTime }).withVault(vault),
        WSSendAction.NoteSyncDelete
      );
      return serializeNoteDTO(note);
    }
    case "note_rename": {
      const vault = resolveVault(c, args);
      const newPath = String(args.newPath ?? args.path ?? "");
      const { oldNote, newNote } = await noteSvc.rename(uid, { vault, oldPath: String(args.oldPath ?? ""), path: newPath });
      await broadcastToUserViaDO(
        c.env,
        uid,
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
      return serializeNoteDTO(newNote);
    }
    case "note_restore": {
      const vault = resolveVault(c, args);
      const note = await noteSvc.restore(uid, { vault, path: String(args.path ?? "") });
      await broadcastToUserViaDO(
        c.env,
        uid,
        Codes.Success.withData({ path: note.path, pathHash: note.pathHash, content: note.content, contentHash: note.contentHash, ctime: note.ctime, mtime: note.mtime, lastTime: note.lastTime }).withVault(vault),
        WSSendAction.NoteSyncModify
      );
      return serializeNoteDTO(note);
    }
    case "note_recycle_clear": {
      const vault = resolveVault(c, args);
      await noteSvc.recycleClear(uid, { vault, path: String(args.path ?? "") });
      return { cleared: true };
    }
    case "note_patch_frontmatter": {
      const vault = resolveVault(c, args);
      const note = await noteEditSvc.patchFrontmatter(uid, {
        vault,
        path: String(args.path ?? ""),
        updates: args.updates as Record<string, unknown> | undefined,
        remove: Array.isArray(args.remove) ? args.remove.map(String) : undefined,
      });
      await broadcastToUserViaDO(
        c.env,
        uid,
        Codes.Success.withData({ path: note.path, pathHash: note.pathHash, content: note.content, contentHash: note.contentHash, ctime: note.ctime, mtime: note.mtime, lastTime: note.lastTime }).withVault(vault),
        WSSendAction.NoteSyncModify
      );
      return serializeNoteDTO(note);
    }
    case "note_append": {
      const vault = resolveVault(c, args);
      const note = await noteEditSvc.append(uid, { vault, path: String(args.path ?? ""), content: String(args.content ?? "") });
      await broadcastToUserViaDO(
        c.env,
        uid,
        Codes.Success.withData({ path: note.path, pathHash: note.pathHash, content: note.content, contentHash: note.contentHash, ctime: note.ctime, mtime: note.mtime, lastTime: note.lastTime }).withVault(vault),
        WSSendAction.NoteSyncModify
      );
      return serializeNoteDTO(note);
    }
    case "note_prepend": {
      const vault = resolveVault(c, args);
      const note = await noteEditSvc.prepend(uid, { vault, path: String(args.path ?? ""), content: String(args.content ?? "") });
      await broadcastToUserViaDO(
        c.env,
        uid,
        Codes.Success.withData({ path: note.path, pathHash: note.pathHash, content: note.content, contentHash: note.contentHash, ctime: note.ctime, mtime: note.mtime, lastTime: note.lastTime }).withVault(vault),
        WSSendAction.NoteSyncModify
      );
      return serializeNoteDTO(note);
    }
    case "note_replace": {
      const vault = resolveVault(c, args);
      const res = await noteEditSvc.replace(uid, {
        vault,
        path: String(args.path ?? ""),
        find: String(args.find ?? ""),
        replace: String(args.replace ?? ""),
        regex: toBool(args.regex),
        all: args.all !== undefined ? toBool(args.all) : true,
        failIfNoMatch: args.failIfNoMatch !== undefined ? toBool(args.failIfNoMatch) : true,
      });
      if (res.matchCount > 0) {
        await broadcastToUserViaDO(
          c.env,
          uid,
          Codes.Success.withData({ path: res.note.path, pathHash: res.note.pathHash, content: res.note.content, contentHash: res.note.contentHash, ctime: res.note.ctime, mtime: res.note.mtime, lastTime: res.note.lastTime }).withVault(vault),
          WSSendAction.NoteSyncModify
        );
      }
      return { matchCount: res.matchCount, note: serializeNoteDTO(res.note) };
    }
    case "note_get_backlinks":
      return { links: await noteEditSvc.getBacklinks(uid, { vault: resolveVault(c, args), path: String(args.path ?? "") }) };
    case "note_get_outlinks":
      return { links: await noteEditSvc.getOutlinks(uid, { vault: resolveVault(c, args), path: String(args.path ?? "") }) };

    case "file_list": {
      const vault = resolveVault(c, args);
      const res = await fileSvc.list(uid, { vault, keyword: String(args.keyword ?? ""), isRecycle: toBool(args.isRecycle) }, toNum(args.page, 1), toNum(args.pageSize, 20));
      return { list: res.list.map(serializeFileDTO), pager: res.pager };
    }
    case "file_get_info":
      return serializeFileDTO(await fileSvc.get(uid, { vault: resolveVault(c, args), path: String(args.path ?? "") }));
    case "file_read": {
      const vault = resolveVault(c, args);
      const info = await fileSvc.getContentInfo(uid, { vault, path: String(args.path ?? "") });
      const obj = await c.env.BUCKET.get(info.r2Key);
      if (!obj) throw new Error("Attachment object not found");
      const bytes = new Uint8Array(await obj.arrayBuffer());
      return { path: String(args.path ?? ""), contentType: info.contentType, size: bytes.byteLength, content: bytesToBase64(bytes) };
    }
    case "file_write": {
      const vault = resolveVault(c, args);
      const bytes = base64ToBytes(String(args.content ?? ""));
      const file = await fileSvc.directUpload(uid, { vault, path: String(args.path ?? ""), bytes });
      await broadcastToUserViaDO(
        c.env,
        uid,
        Codes.Success.withData({ path: file.path, pathHash: file.pathHash, contentHash: file.contentHash, size: file.size, ctime: file.ctime, mtime: file.mtime, lastTime: file.lastTime }).withVault(vault),
        WSSendAction.FileSyncUpdate
      );
      return serializeFileDTO(file);
    }
    case "file_delete": {
      const vault = resolveVault(c, args);
      const file = await fileSvc.delete(uid, { vault, path: String(args.path ?? "") });
      await broadcastToUserViaDO(
        c.env,
        uid,
        Codes.Success.withData({ path: file.path, pathHash: file.pathHash, ctime: file.ctime, mtime: file.mtime, size: file.size, lastTime: file.lastTime }).withVault(vault),
        WSSendAction.FileSyncDelete
      );
      return serializeFileDTO(file);
    }
    case "file_rename": {
      const vault = resolveVault(c, args);
      const { oldFile, newFile } = await fileSvc.rename(uid, { vault, oldPath: String(args.oldPath ?? ""), path: String(args.newPath ?? "") });
      await broadcastToUserViaDO(
        c.env,
        uid,
        Codes.Success.withData({ path: newFile.path, pathHash: newFile.pathHash, contentHash: newFile.contentHash, ctime: newFile.ctime, mtime: newFile.mtime, size: newFile.size, lastTime: newFile.lastTime, oldPath: oldFile.path, oldPathHash: oldFile.pathHash }).withVault(vault),
        WSSendAction.FileSyncRename
      );
      return serializeFileDTO(newFile);
    }
    case "file_restore": {
      const vault = resolveVault(c, args);
      const file = await fileSvc.restore(uid, { vault, path: String(args.path ?? "") });
      return serializeFileDTO(file);
    }
    case "file_recycle_clear": {
      await fileSvc.recycleClear(uid, { vault: resolveVault(c, args), path: String(args.path ?? "") });
      return { cleared: true };
    }
    default:
      throw new Error(`Unknown MCP tool: ${name}`);
  }
}

async function handleJsonRpc(c: AppContext, req: JsonRpcRequest): Promise<Record<string, unknown> | null> {
  const id = req.id ?? null;

  if (req.method === "notifications/initialized" || req.method === "notifications/cancelled") {
    return null;
  }

  if (req.method === "initialize") {
    return {
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: "2025-03-26",
        capabilities: { tools: { listChanged: false } },
        serverInfo: { name: "fast-note-sync-service", version: SERVER_VERSION },
      },
    };
  }

  if (req.method === "ping") {
    return { jsonrpc: "2.0", id, result: {} };
  }

  if (req.method === "tools/list") {
    return { jsonrpc: "2.0", id, result: { tools: MCP_TOOLS } };
  }

  if (req.method === "tools/call") {
    const toolName = String(req.params?.name ?? "");
    const args = (req.params?.arguments as Record<string, unknown>) ?? {};
    try {
      const structured = await executeMcpTool(c, toolName, args);
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: JSON.stringify(structured, null, 2) }],
          structuredContent: structured,
          isError: false,
        },
      };
    } catch (e) {
      return {
        jsonrpc: "2.0",
        id,
        result: {
          content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }],
          isError: true,
        },
      };
    }
  }

  return {
    jsonrpc: "2.0",
    id,
    error: { code: -32601, message: `Method not found: ${req.method}` },
  };
}

export function createMcpRoutes(): Hono<{ Bindings: Env; Variables: AppVariables }> {
  const router = new Hono<{ Bindings: Env; Variables: AppVariables }>();
  router.use("/mcp", userAuthMiddleware);
  router.use("/mcp/*", userAuthMiddleware);

  // StreamableHTTP 传输（POST /api/mcp, GET /api/mcp, DELETE /api/mcp）
  router.post("/mcp", async (c) => {
    const sessionId = c.req.header("Mcp-Session-Id") || crypto.randomUUID();
    const body = (await c.req.json()) as JsonRpcRequest | JsonRpcRequest[];

    if (Array.isArray(body)) {
      const replies = [];
      for (const item of body) {
        const res = await handleJsonRpc(c, item);
        if (res) replies.push(res);
      }
      c.header("Mcp-Session-Id", sessionId);
      return c.json(replies, 200);
    }

    const res = await handleJsonRpc(c, body);
    c.header("Mcp-Session-Id", sessionId);
    if (!res) return c.body(null, 202);
    return c.json(res, 200);
  });

  router.get("/mcp", () => {
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(": connected\n\n"));
      },
    });
    return new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      },
    });
  });

  router.delete("/mcp", (c) => c.body(null, 200));

  // Legacy SSE 兼容端点（GET /api/mcp/sse & POST /api/mcp/message）
  router.get("/mcp/sse", () => {
    const sessionId = crypto.randomUUID();
    const endpoint = `/api/mcp/message?sessionId=${sessionId}`;
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(`event: endpoint\ndata: ${endpoint}\n\n`));
      },
    });
    return new Response(stream, {
      status: 200,
      headers: {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache",
        Connection: "keep-alive",
      },
    });
  });

  router.post("/mcp/message", async (c) => {
    const body = (await c.req.json()) as JsonRpcRequest;
    const res = await handleJsonRpc(c, body);
    if (!res) return c.body(null, 202);
    return c.json(res, 200);
  });

  return router;
}
