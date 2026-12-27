import type { AppConfig, Env } from "../types/env";
import { Codes } from "../lib/code";
import { encodeHash32, utf8ByteLength } from "../lib/hash";
import { parseWikiLinks } from "../lib/link-parser";
import { getParentDir, trimSlashes, validateSafeRelPath } from "../lib/path";
import { escapeSqlLike } from "../lib/security";
import { isStaleRevive } from "../lib/stale-guard";
import { formatTimex, nowMilli, nowTimex, parseDurationMs } from "../lib/time";
import { VaultService } from "./vault-service";
import { FolderService } from "./folder-service";
import { SyncLogService } from "./sync-log-service";
import { NoteHistoryService } from "./note-history-service";
import { normalizePager, type ClientMeta, type ListResult, type NoteDTO, type NoteNoContentDTO } from "./types";

export interface NoteRow {
  id: number;
  uid: number;
  vault_id: number;
  action: string;
  rename: number;
  fid: number;
  path: string;
  path_hash: string;
  content: string;
  content_hash: string;
  content_last_snapshot: string;
  content_last_snapshot_hash: string;
  version: number;
  client_name: string;
  client_type: string;
  client_version: string;
  size: number;
  ctime: number;
  mtime: number;
  updated_timestamp: number;
  created_at: string | null;
  updated_at: string | null;
}

export class NoteService {
  readonly vaultSvc: VaultService;
  readonly folderSvc: FolderService;
  readonly syncLogSvc: SyncLogService;
  readonly historySvc: NoteHistoryService;

  constructor(
    private readonly env: Env,
    private readonly config: AppConfig,
    private readonly client: ClientMeta = { clientType: "", clientName: "", clientVersion: "" }
  ) {
    this.vaultSvc = new VaultService(env);
    this.folderSvc = new FolderService(env, client);
    this.syncLogSvc = new SyncLogService(env);
    this.historySvc = new NoteHistoryService(env, config);
  }

  toDTO(r: NoteRow): NoteDTO {
    return {
      id: r.id,
      action: r.action,
      path: r.path,
      pathHash: r.path_hash,
      content: r.content,
      contentHash: r.content_hash,
      version: r.version,
      ctime: r.ctime,
      mtime: r.mtime,
      size: r.size,
      clientName: r.client_name,
      clientType: r.client_type,
      clientVersion: r.client_version,
      lastTime: r.updated_timestamp,
      updatedAt: formatTimex(r.updated_at),
      createdAt: formatTimex(r.created_at),
    };
  }

  toNoContentDTO(r: NoteRow): NoteNoContentDTO {
    return {
      id: r.id,
      path: r.path,
      pathHash: r.path_hash,
      version: r.version,
      ctime: r.ctime,
      mtime: r.mtime,
      size: r.size,
      clientName: r.client_name,
      clientType: r.client_type,
      clientVersion: r.client_version,
      lastTime: r.updated_timestamp,
      updatedAt: formatTimex(r.updated_at),
      createdAt: formatTimex(r.created_at),
    };
  }

  /** 基于 rowid = note.id 维护 FTS5 索引，确保删除 O(log N) 无全表扫描 */
  private async upsertFts(uid: number, vaultId: number, noteId: number, path: string, content: string): Promise<void> {
    await this.env.DB.batch([
      this.env.DB.prepare("DELETE FROM note_fts WHERE rowid = ?").bind(noteId),
      this.env.DB.prepare(
        "INSERT INTO note_fts (rowid, note_id, uid, vault_id, path, content) VALUES (?, ?, ?, ?, ?, ?)"
      ).bind(noteId, noteId, uid, vaultId, path, content),
    ]);
  }

  /** 构造安全的 FTS5 unicode61 查询串；遇到 CJK、单字符或特殊符号时返回 null 回退到转义 LIKE */
  private buildSafeFtsQuery(kw: string): string | null {
    // 仅对纯 ASCII/拉丁字母数字多字词启用 FTS5 前缀匹配，确保中文任意子串查询 100% 召回
    if (!/^[A-Za-z0-9_\s-]+$/.test(kw)) return null;
    const tokens = kw
      .split(/[\s-]+/)
      .map((t) => t.trim())
      .filter(Boolean);
    if (tokens.length === 0 || tokens.some((t) => t.length < 2)) return null;
    return tokens.map((t) => `"${t.replace(/"/g, '""')}"*`).join(" ");
  }

  /** 按 ID 批量查询笔记正文（每批最多 80 个，消除 WS 下行分页 N+1 查询风暴） */
  async getContentsByIds(uid: number, noteIds: number[]): Promise<Map<number, string>> {
    const out = new Map<number, string>();
    const uniqueIds = Array.from(new Set(noteIds.filter((id) => id > 0)));
    if (uniqueIds.length === 0) return out;
    const chunkSize = 80;
    for (let i = 0; i < uniqueIds.length; i += chunkSize) {
      const slice = uniqueIds.slice(i, i + chunkSize);
      const rows = await this.env.DB.prepare(
        `SELECT id, content FROM note WHERE uid = ? AND action != 'delete' AND id IN (${slice.map(() => "?").join(",")})`
      )
        .bind(uid, ...slice)
        .all<{ id: number; content: string }>();
      for (const r of rows.results ?? []) {
        out.set(r.id, r.content);
      }
    }
    return out;
  }

  async updateNoteLinks(uid: number, vaultId: number, noteId: number, content: string): Promise<void> {
    await this.env.DB.prepare("DELETE FROM note_link WHERE source_note_id = ? AND uid = ?")
      .bind(noteId, uid)
      .run();

    const links = parseWikiLinks(content);
    if (links.length === 0) return;

    const now = nowTimex();
    const stmts = links.map((l) => {
      const targetNoAnchor = l.path.split("#")[0].trim();
      const normalized = targetNoAnchor.endsWith(".md") ? targetNoAnchor.slice(0, -3) : targetNoAnchor;
      return this.env.DB.prepare(
        `INSERT INTO note_link (source_note_id, target_path, target_path_hash, link_text, is_embed, vault_id, uid, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        noteId,
        normalized,
        encodeHash32(normalized),
        l.alias || l.path,
        l.isEmbed ? 1 : 0,
        vaultId,
        uid,
        now
      );
    });
    await this.env.DB.batch(stmts);
  }

  async get(
    uid: number,
    params: { vault: string; path: string; pathHash?: string; isRecycle?: boolean }
  ): Promise<NoteDTO> {
    const vaultId = await this.vaultSvc.mustGetId(uid, params.vault);
    const ph = params.path ? encodeHash32(params.path) : params.pathHash || "";
    const filter = params.isRecycle ? "action = 'delete'" : "action != 'delete'";
    const row = await this.env.DB.prepare(
      `SELECT * FROM note WHERE uid = ? AND vault_id = ? AND path_hash = ? AND ${filter} LIMIT 1`
    )
      .bind(uid, vaultId, ph)
      .first<NoteRow>();
    if (!row) throw Codes.ErrorNoteNotFound;
    return this.toDTO(row);
  }

  async getById(uid: number, id: number): Promise<NoteDTO> {
    const row = await this.env.DB.prepare(
      "SELECT * FROM note WHERE id = ? AND uid = ? AND action != 'delete'"
    )
      .bind(id, uid)
      .first<NoteRow>();
    if (!row) throw Codes.ErrorNoteNotFound;
    return this.toDTO(row);
  }

  async getAllRowByPathHash(uid: number, vaultId: number, pathHash: string): Promise<NoteRow | null> {
    return this.env.DB.prepare(
      "SELECT * FROM note WHERE uid = ? AND vault_id = ? AND path_hash = ? LIMIT 1"
    )
      .bind(uid, vaultId, pathHash)
      .first<NoteRow>();
  }

  async updateCheckWithRow(
    uid: number,
    params: { vault: string; path: string; pathHash: string; contentHash: string; ctime: number; mtime: number }
  ): Promise<{ mode: "" | "Create" | "UpdateContent" | "UpdateMtime"; row: NoteRow | null; dto: NoteDTO | null }> {
    const vaultId = await this.vaultSvc.mustGetId(uid, params.vault);
    const row = await this.getAllRowByPathHash(uid, vaultId, params.pathHash);
    if (!row) return { mode: "Create", row: null, dto: null };
    if (row.action === "delete") return { mode: "Create", row, dto: null };

    const dto = this.toDTO(row);
    if (row.content_hash === params.contentHash) {
      if (params.mtime < row.mtime) {
        return { mode: "UpdateMtime", row, dto };
      }
      if (params.mtime > row.mtime) {
        const nowMs = nowMilli();
        await this.env.DB.prepare(
          "UPDATE note SET mtime = ?, updated_timestamp = ?, updated_at = ? WHERE id = ? AND uid = ?"
        )
          .bind(params.mtime, nowMs, nowTimex(), row.id, uid)
          .run();
        dto.mtime = params.mtime;
        dto.lastTime = nowMs;
      }
      return { mode: "", row, dto };
    }
    return { mode: "UpdateContent", row, dto };
  }

  async modifyOrCreate(
    uid: number,
    params: {
      vault: string;
      path: string;
      pathHash?: string;
      content: string;
      contentHash?: string;
      ctime?: number;
      mtime?: number;
      createOnly?: boolean;
    },
    mtimeCheck: boolean,
    preFetchedRow?: NoteRow | null
  ): Promise<{ isNew: boolean; note: NoteDTO }> {
    if (!validateSafeRelPath(params.path)) throw Codes.ErrorInvalidPath;
    const vault = await this.vaultSvc.getOrCreate(uid, params.vault);
    const ph = encodeHash32(params.path);
    const content = params.content ?? "";
    const ch = encodeHash32(content);
    const nowMs = nowMilli();
    const now = nowTimex();
    const mtime = params.mtime || nowMs;
    const ctime = params.ctime || mtime;
    const size = utf8ByteLength(content);

    const existing = preFetchedRow !== undefined ? preFetchedRow : await this.getAllRowByPathHash(uid, vault.id, ph);

    if (existing) {
      if (existing.action !== "delete" && params.createOnly) {
        throw Codes.ErrorNoteExist;
      }

      if (mtimeCheck && existing.action !== "delete" && existing.mtime === mtime && existing.content_hash === ch) {
        return { isNew: false, note: this.toDTO(existing) };
      }

      if (mtimeCheck && existing.action !== "delete" && existing.mtime < mtime && existing.content_hash === ch) {
        await this.env.DB.prepare(
          "UPDATE note SET action = 'modify', mtime = ?, updated_timestamp = ?, updated_at = ? WHERE id = ? AND uid = ?"
        )
          .bind(mtime, nowMs, now, existing.id, uid)
          .run();
        await this.syncLogSvc.log({
          uid,
          vaultId: vault.id,
          type: "note",
          action: "modify",
          changedFields: "mtime",
          path: existing.path,
          pathHash: existing.path_hash,
          size: existing.size,
          ...this.client,
        });
        const updated = (await this.env.DB.prepare("SELECT * FROM note WHERE id = ?").bind(existing.id).first<NoteRow>())!;
        return { isNew: false, note: this.toDTO(updated) };
      }

      let action = "modify";
      if (existing.action === "delete") {
        if (isStaleRevive(mtime, ctime, existing.updated_timestamp)) {
          throw Codes.ErrorStaleReviveRejected;
        }
        action = "create";
      }

      const fid = await this.folderSvc.ensurePathFid(uid, vault.id, getParentDir(params.path));
      await this.env.DB.prepare(
        `UPDATE note
         SET path = ?, path_hash = ?, fid = ?, content = ?, content_hash = ?, size = ?, ctime = ?, mtime = ?,
             action = ?, rename = 0, version = version + 1, client_name = ?, client_type = ?, client_version = ?,
             updated_timestamp = ?, updated_at = ?
         WHERE id = ? AND uid = ?`
      )
        .bind(
          params.path,
          ph,
          fid,
          content,
          ch,
          size,
          ctime,
          mtime,
          action,
          this.client.clientName,
          this.client.clientType,
          this.client.clientVersion,
          nowMs,
          now,
          existing.id,
          uid
        )
        .run();

      await this.upsertFts(uid, vault.id, existing.id, params.path, content);
      await this.updateNoteLinks(uid, vault.id, existing.id, content);
      const nextVer = await this.historySvc.saveSnapshotIfChanged(uid, existing.id, {
        vaultId: vault.id,
        path: params.path,
        content,
        contentHash: ch,
        contentLastSnapshot: existing.content_last_snapshot,
        contentLastSnapshotHash: existing.content_last_snapshot_hash,
        clientName: this.client.clientName,
        clientType: this.client.clientType,
        clientVersion: this.client.clientVersion,
        updatedAt: now,
      });
      const wasDeleted = existing.action === "delete";
      await this.vaultSvc.adjustNoteStats(
        uid,
        vault.id,
        wasDeleted ? 1 : 0,
        wasDeleted ? size : size - existing.size
      );
      await this.syncLogSvc.log({
        uid,
        vaultId: vault.id,
        type: "note",
        action: "modify",
        changedFields: "content,mtime",
        path: params.path,
        pathHash: ph,
        size,
        ...this.client,
      });

      return {
        isNew: false,
        note: {
          id: existing.id,
          action,
          path: params.path,
          pathHash: ph,
          content,
          contentHash: ch,
          version: nextVer ?? existing.version + 1,
          ctime,
          mtime,
          size,
          clientName: this.client.clientName,
          clientType: this.client.clientType,
          clientVersion: this.client.clientVersion,
          lastTime: nowMs,
          updatedAt: now,
          createdAt: formatTimex(existing.created_at),
        },
      };
    }

    // 新建笔记
    const fid = await this.folderSvc.ensurePathFid(uid, vault.id, getParentDir(params.path));
    const res = await this.env.DB.prepare(
      `INSERT INTO note
        (uid, vault_id, action, rename, fid, path, path_hash, content, content_hash, content_last_snapshot, content_last_snapshot_hash,
         version, client_name, client_type, client_version, size, ctime, mtime, updated_timestamp, created_at, updated_at)
       VALUES (?, ?, 'create', 0, ?, ?, ?, ?, ?, '', '', 1, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        uid,
        vault.id,
        fid,
        params.path,
        ph,
        content,
        ch,
        this.client.clientName,
        this.client.clientType,
        this.client.clientVersion,
        size,
        ctime,
        mtime,
        nowMs,
        now,
        now
      )
      .run();

    const newId = Number(res.meta?.last_row_id ?? 0);
    await this.upsertFts(uid, vault.id, newId, params.path, content);
    await this.updateNoteLinks(uid, vault.id, newId, content);
    const nextVer = await this.historySvc.saveSnapshotIfChanged(uid, newId, {
      vaultId: vault.id,
      path: params.path,
      content,
      contentHash: ch,
      contentLastSnapshot: "",
      contentLastSnapshotHash: "",
      clientName: this.client.clientName,
      clientType: this.client.clientType,
      clientVersion: this.client.clientVersion,
      updatedAt: now,
    });
    await this.vaultSvc.adjustNoteStats(uid, vault.id, 1, size);
    await this.syncLogSvc.log({
      uid,
      vaultId: vault.id,
      type: "note",
      action: "create",
      path: params.path,
      pathHash: ph,
      size,
      ...this.client,
    });

    return {
      isNew: true,
      note: {
        id: newId,
        action: "create",
        path: params.path,
        pathHash: ph,
        content,
        contentHash: ch,
        version: nextVer ?? 1,
        ctime,
        mtime,
        size,
        clientName: this.client.clientName,
        clientType: this.client.clientType,
        clientVersion: this.client.clientVersion,
        lastTime: nowMs,
        updatedAt: now,
        createdAt: now,
      },
    };
  }

  async delete(uid: number, params: { vault: string; path: string; pathHash?: string }): Promise<NoteDTO> {
    const vaultId = await this.vaultSvc.mustGetId(uid, params.vault);
    const ph = params.path ? encodeHash32(params.path) : params.pathHash || "";
    const existing = await this.getAllRowByPathHash(uid, vaultId, ph);

    if (!existing) {
      return {
        id: 0,
        action: "delete",
        path: params.path,
        pathHash: ph,
        content: "",
        contentHash: "",
        version: 0,
        ctime: 0,
        mtime: 0,
        size: 0,
        clientName: this.client.clientName,
        clientType: this.client.clientType,
        clientVersion: this.client.clientVersion,
        lastTime: nowMilli(),
        updatedAt: nowTimex(),
        createdAt: nowTimex(),
      };
    }

    if (existing.action === "delete") {
      return this.toDTO(existing);
    }

    const nowMs = nowMilli();
    const now = nowTimex();
    await this.env.DB.batch([
      this.env.DB.prepare(
        `UPDATE note
         SET action = 'delete', rename = 0, client_name = ?, client_type = ?, client_version = ?, updated_timestamp = ?, updated_at = ?
         WHERE id = ? AND uid = ?`
      ).bind(this.client.clientName, this.client.clientType, this.client.clientVersion, nowMs, now, existing.id, uid),
      this.env.DB.prepare("DELETE FROM note_fts WHERE rowid = ?").bind(existing.id),
      this.env.DB.prepare(
        "UPDATE user_share SET status = 2, updated_at = ? WHERE uid = ? AND res_type = 'note' AND res_id = ? AND status = 1"
      ).bind(now, uid, existing.id),
    ]);

    await this.vaultSvc.adjustNoteStats(uid, vaultId, -1, -existing.size);
    await this.syncLogSvc.log({
      uid,
      vaultId,
      type: "note",
      action: "soft_delete",
      path: existing.path,
      pathHash: existing.path_hash,
      size: existing.size,
      ...this.client,
    });

    const updated = (await this.env.DB.prepare("SELECT * FROM note WHERE id = ?").bind(existing.id).first<NoteRow>())!;
    return this.toDTO(updated);
  }

  async restore(uid: number, params: { vault: string; path: string; pathHash?: string }): Promise<NoteDTO> {
    const vaultId = await this.vaultSvc.mustGetId(uid, params.vault);
    const ph = params.path ? encodeHash32(params.path) : params.pathHash || "";
    const row = await this.getAllRowByPathHash(uid, vaultId, ph);
    if (!row || row.action !== "delete") throw Codes.ErrorNoteNotFound;

    const nowMs = nowMilli();
    const now = nowTimex();
    const fid = await this.folderSvc.ensurePathFid(uid, vaultId, getParentDir(row.path));
    await this.env.DB.prepare(
      `UPDATE note
       SET action = 'modify', rename = 0, fid = ?, mtime = ?, client_name = ?, client_type = ?, client_version = ?, updated_timestamp = ?, updated_at = ?
       WHERE id = ? AND uid = ?`
    )
      .bind(fid, nowMs, this.client.clientName, this.client.clientType, this.client.clientVersion, nowMs, now, row.id, uid)
      .run();

    await this.upsertFts(uid, vaultId, row.id, row.path, row.content);
    await this.updateNoteLinks(uid, vaultId, row.id, row.content);
    await this.vaultSvc.adjustNoteStats(uid, vaultId, 1, row.size);
    await this.syncLogSvc.log({
      uid,
      vaultId,
      type: "note",
      action: "restore",
      path: row.path,
      pathHash: row.path_hash,
      size: row.size,
      ...this.client,
    });

    const updated = (await this.env.DB.prepare("SELECT * FROM note WHERE id = ?").bind(row.id).first<NoteRow>())!;
    return this.toDTO(updated);
  }

  async rename(
    uid: number,
    params: { vault: string; path: string; pathHash?: string; oldPath: string; oldPathHash?: string }
  ): Promise<{ oldNote: NoteDTO; newNote: NoteDTO }> {
    const newPath = trimSlashes(params.path);
    const oldPath = trimSlashes(params.oldPath);
    if (!validateSafeRelPath(newPath) || (oldPath && !validateSafeRelPath(oldPath))) {
      throw Codes.ErrorInvalidPath;
    }

    const vaultId = await this.vaultSvc.mustGetId(uid, params.vault);
    const newPh = encodeHash32(newPath);
    const oldPh = oldPath ? encodeHash32(oldPath) : params.oldPathHash || "";

    const existTarget = await this.getAllRowByPathHash(uid, vaultId, newPh);
    if (existTarget && existTarget.action !== "delete") {
      throw Codes.ErrorNoteExist;
    }

    const oldRow = await this.env.DB.prepare(
      "SELECT * FROM note WHERE uid = ? AND vault_id = ? AND path_hash = ? AND action != 'delete' LIMIT 1"
    )
      .bind(uid, vaultId, oldPh)
      .first<NoteRow>();
    if (!oldRow) throw Codes.ErrorNoteNotFound;

    const nowMs = nowMilli();
    const now = nowTimex();
    const newFid = await this.folderSvc.ensurePathFid(uid, vaultId, getParentDir(newPath));

    const markOldDeleted = this.env.DB.prepare(
      `UPDATE note
       SET action = 'delete', rename = 1, client_name = ?, client_type = ?, client_version = ?, updated_timestamp = ?, updated_at = ?
       WHERE id = ? AND uid = ?`
    ).bind(this.client.clientName, this.client.clientType, this.client.clientVersion, nowMs, now, oldRow.id, uid);

    let newId: number;
    if (existTarget) {
      await this.env.DB.batch([
        markOldDeleted,
        this.env.DB.prepare(
          `UPDATE note
           SET action = 'create', rename = 0, path = ?, path_hash = ?, fid = ?, content = ?, content_hash = ?,
               content_last_snapshot = ?, content_last_snapshot_hash = ?, size = ?, ctime = ?, mtime = ?, version = ?,
               client_name = ?, client_type = ?, client_version = ?, updated_timestamp = ?, updated_at = ?
           WHERE id = ? AND uid = ?`
        ).bind(
          newPath,
          newPh,
          newFid,
          oldRow.content,
          oldRow.content_hash,
          oldRow.content_last_snapshot,
          oldRow.content_last_snapshot_hash,
          oldRow.size,
          oldRow.ctime,
          oldRow.mtime,
          oldRow.version,
          this.client.clientName,
          this.client.clientType,
          this.client.clientVersion,
          nowMs,
          now,
          existTarget.id,
          uid
        ),
        this.env.DB.prepare("DELETE FROM note_fts WHERE rowid = ?").bind(oldRow.id),
        this.env.DB.prepare("UPDATE note_history SET note_id = ? WHERE uid = ? AND note_id = ?").bind(
          existTarget.id,
          uid,
          oldRow.id
        ),
        this.env.DB.prepare(
          "UPDATE user_share SET res_id = ?, updated_at = ? WHERE uid = ? AND res_type = 'note' AND res_id = ?"
        ).bind(existTarget.id, now, uid, oldRow.id),
      ]);
      newId = existTarget.id;
    } else {
      const results = await this.env.DB.batch([
        markOldDeleted,
        this.env.DB.prepare(
          `INSERT INTO note
            (uid, vault_id, action, rename, fid, path, path_hash, content, content_hash, content_last_snapshot, content_last_snapshot_hash,
             version, client_name, client_type, client_version, size, ctime, mtime, updated_timestamp, created_at, updated_at)
           VALUES (?, ?, 'create', 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).bind(
          uid,
          vaultId,
          newFid,
          newPath,
          newPh,
          oldRow.content,
          oldRow.content_hash,
          oldRow.content_last_snapshot,
          oldRow.content_last_snapshot_hash,
          oldRow.version,
          this.client.clientName,
          this.client.clientType,
          this.client.clientVersion,
          oldRow.size,
          oldRow.ctime,
          oldRow.mtime,
          nowMs,
          now,
          now
        ),
      ]);
      newId = Number((results[1] as { meta?: { last_row_id?: number } })?.meta?.last_row_id ?? 0);
      await this.env.DB.batch([
        this.env.DB.prepare("DELETE FROM note_fts WHERE rowid = ?").bind(oldRow.id),
        this.env.DB.prepare("UPDATE note_history SET note_id = ? WHERE uid = ? AND note_id = ?").bind(
          newId,
          uid,
          oldRow.id
        ),
        this.env.DB.prepare(
          "UPDATE user_share SET res_id = ?, updated_at = ? WHERE uid = ? AND res_type = 'note' AND res_id = ?"
        ).bind(newId, now, uid, oldRow.id),
      ]);
    }
    await this.upsertFts(uid, vaultId, newId, newPath, oldRow.content);
    await this.updateNoteLinks(uid, vaultId, newId, oldRow.content);
    await this.vaultSvc.refreshNoteStats(uid, vaultId);
    await this.syncLogSvc.log({
      uid,
      vaultId,
      type: "note",
      action: "rename",
      changedFields: "path",
      path: newPath,
      pathHash: newPh,
      size: oldRow.size,
      ...this.client,
    });

    const [updatedOld, updatedNew] = await Promise.all([
      this.env.DB.prepare("SELECT * FROM note WHERE id = ?").bind(oldRow.id).first<NoteRow>(),
      this.env.DB.prepare("SELECT * FROM note WHERE id = ?").bind(newId).first<NoteRow>(),
    ]);
    return { oldNote: this.toDTO(updatedOld!), newNote: this.toDTO(updatedNew!) };
  }

  async list(
    uid: number,
    params: {
      vault: string;
      keyword?: string;
      isRecycle?: boolean;
      searchMode?: string;
      searchContent?: boolean;
      sortBy?: string;
      sortOrder?: string;
      paths?: string;
    },
    page?: number,
    pageSize?: number
  ): Promise<ListResult<NoteNoContentDTO>> {
    const vaultId = await this.vaultSvc.mustGetId(uid, params.vault);
    const pager = normalizePager(page, pageSize, this.config.app.maxPageSize);
    const where: string[] = ["uid = ?", "vault_id = ?"];
    const binds: unknown[] = [uid, vaultId];

    if (params.isRecycle) {
      where.push("action = 'delete' AND rename = 0");
    } else {
      where.push("action != 'delete'");
    }

    const pathList = params.paths
      ? Array.from(
          new Set(
            params.paths
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean)
          )
        )
      : [];

    const kw = (params.keyword ?? "").trim();
    if (kw) {
      const searchContent = params.searchContent || params.searchMode === "content";
      if (searchContent) {
        const ftsQuery =
          this.config.app.ftsEnabled && !params.isRecycle
            ? this.buildSafeFtsQuery(kw)
            : null;
        if (ftsQuery) {
          where.push("id IN (SELECT rowid FROM note_fts WHERE note_fts MATCH ?)");
          binds.push(ftsQuery);
        } else {
          const escapedLike = `%${escapeSqlLike(kw)}%`;
          where.push("(path LIKE ? ESCAPE '\\' OR content LIKE ? ESCAPE '\\')");
          binds.push(escapedLike, escapedLike);
        }
      } else {
        where.push("path LIKE ? ESCAPE '\\'");
        binds.push(`%${escapeSqlLike(kw)}%`);
      }
    }

    const sortColMap: Record<string, string> = {
      mtime: "mtime",
      ctime: "ctime",
      path: "path",
      size: "size",
      updatedAt: "updated_at",
      createdAt: "created_at",
    };
    const sortCol = sortColMap[params.sortBy ?? ""] ?? "mtime";
    const sortDir = params.sortOrder?.toLowerCase() === "asc" ? "ASC" : "DESC";

    // 当 paths 过滤超 80 项时分块查询，防止触发 D1 单句 100 绑定参数上限
    if (pathList.length > 80) {
      const allMatched: NoteRow[] = [];
      const seenIds = new Set<number>();
      for (let i = 0; i < pathList.length; i += 80) {
        const slice = pathList.slice(i, i + 80);
        const chunkWhere = [...where, `path IN (${slice.map(() => "?").join(",")})`].join(" AND ");
        const res = await this.env.DB.prepare(
          `SELECT id, uid, vault_id, action, rename, fid, path, path_hash, '' AS content, content_hash,
                  '' AS content_last_snapshot, '' AS content_last_snapshot_hash, version, client_name,
                  client_type, client_version, size, ctime, mtime, updated_timestamp, created_at, updated_at
           FROM note WHERE ${chunkWhere}`
        )
          .bind(...binds, ...slice)
          .all<NoteRow>();
        for (const r of res.results ?? []) {
          if (!seenIds.has(r.id)) {
            seenIds.add(r.id);
            allMatched.push(r);
          }
        }
      }
      const dir = sortDir === "ASC" ? 1 : -1;
      allMatched.sort((a, b) => {
        const av = a[sortCol as keyof NoteRow];
        const bv = b[sortCol as keyof NoteRow];
        if (typeof av === "number" && typeof bv === "number") return (av - bv) * dir;
        return String(av ?? "").localeCompare(String(bv ?? "")) * dir;
      });
      const paged = allMatched.slice(pager.offset, pager.offset + pager.pageSize);
      return {
        list: paged.map((r) => this.toNoContentDTO(r)),
        pager: {
          page: pager.page,
          pageSize: pager.pageSize,
          totalRows: allMatched.length,
        },
      };
    }

    if (pathList.length > 0) {
      where.push(`path IN (${pathList.map(() => "?").join(",")})`);
      binds.push(...pathList);
    }

    const whereSql = where.join(" AND ");

    const cnt = await this.env.DB.prepare(`SELECT COUNT(*) AS cnt FROM note WHERE ${whereSql}`)
      .bind(...binds)
      .first<{ cnt: number }>();

    const rows = await this.env.DB.prepare(
      `SELECT id, uid, vault_id, action, rename, fid, path, path_hash, '' AS content, content_hash,
              '' AS content_last_snapshot, '' AS content_last_snapshot_hash, version, client_name,
              client_type, client_version, size, ctime, mtime, updated_timestamp, created_at, updated_at
       FROM note WHERE ${whereSql} ORDER BY ${sortCol} ${sortDir} LIMIT ? OFFSET ?`
    )
      .bind(...binds, pager.pageSize, pager.offset)
      .all<NoteRow>();

    return {
      list: (rows.results ?? []).map((r) => this.toNoContentDTO(r)),
      pager: {
        page: pager.page,
        pageSize: pager.pageSize,
        totalRows: cnt?.cnt ?? 0,
      },
    };
  }

  async listByFolder(
    uid: number,
    params: { vault: string; path?: string; pathHash?: string; sortBy?: string; sortOrder?: string },
    page?: number,
    pageSize?: number
  ): Promise<ListResult<NoteNoContentDTO>> {
    const vaultId = await this.vaultSvc.mustGetId(uid, params.vault);
    const pager = normalizePager(page, pageSize, this.config.app.maxPageSize);
    let fid = 0;
    const clean = params.path ? trimSlashes(params.path) : "";
    if (clean || params.pathHash) {
      const ph = params.pathHash || encodeHash32(clean);
      const folder = await this.env.DB.prepare(
        "SELECT id FROM folder WHERE uid = ? AND vault_id = ? AND path_hash = ? AND action != 'delete' LIMIT 1"
      )
        .bind(uid, vaultId, ph)
        .first<{ id: number }>();
      if (!folder) {
        return { list: [], pager: { page: pager.page, pageSize: pager.pageSize, totalRows: 0 } };
      }
      fid = folder.id;
    }

    const sortColMap: Record<string, string> = { mtime: "mtime", ctime: "ctime", path: "path", size: "size" };
    const sortCol = sortColMap[params.sortBy ?? ""] ?? "mtime";
    const sortDir = params.sortOrder?.toLowerCase() === "asc" ? "ASC" : "DESC";

    const cnt = await this.env.DB.prepare(
      "SELECT COUNT(*) AS cnt FROM note WHERE uid = ? AND vault_id = ? AND fid = ? AND action != 'delete'"
    )
      .bind(uid, vaultId, fid)
      .first<{ cnt: number }>();

    const rows = await this.env.DB.prepare(
      `SELECT id, uid, vault_id, action, rename, fid, path, path_hash, '' AS content, content_hash,
              '' AS content_last_snapshot, '' AS content_last_snapshot_hash, version, client_name,
              client_type, client_version, size, ctime, mtime, updated_timestamp, created_at, updated_at
       FROM note WHERE uid = ? AND vault_id = ? AND fid = ? AND action != 'delete'
       ORDER BY ${sortCol} ${sortDir} LIMIT ? OFFSET ?`
    )
      .bind(uid, vaultId, fid, pager.pageSize, pager.offset)
      .all<NoteRow>();

    return {
      list: (rows.results ?? []).map((r) => this.toNoContentDTO(r)),
      pager: { page: pager.page, pageSize: pager.pageSize, totalRows: cnt?.cnt ?? 0 },
    };
  }

  /** 同步阶段元数据查询（仅查元数据列，正文在分页下发时按需回填） */
  async listByLastTimeMeta(uid: number, vault: string, lastTime: number): Promise<NoteDTO[]> {
    const vaultId = await this.vaultSvc.mustGetId(uid, vault);
    const rows = await this.env.DB.prepare(
      `SELECT id, uid, vault_id, action, rename, fid, path, path_hash, '' AS content, content_hash,
              '' AS content_last_snapshot, '' AS content_last_snapshot_hash, version, client_name,
              client_type, client_version, size, ctime, mtime, updated_timestamp, created_at, updated_at
       FROM note WHERE uid = ? AND vault_id = ? AND updated_timestamp > ? ORDER BY updated_timestamp DESC`
    )
      .bind(uid, vaultId, lastTime)
      .all<NoteRow>();

    const seen = new Set<string>();
    const out: NoteDTO[] = [];
    for (const r of rows.results ?? []) {
      if (seen.has(r.path_hash)) continue;
      seen.add(r.path_hash);
      out.push(this.toDTO(r));
    }
    return out;
  }

  async existsBatch(uid: number, vault: string, pathHashes: string[]): Promise<Record<string, boolean>> {
    const out: Record<string, boolean> = {};
    if (pathHashes.length === 0) return out;
    const vaultId = await this.vaultSvc.mustGetId(uid, vault);

    const chunkSize = 80;
    for (let i = 0; i < pathHashes.length; i += chunkSize) {
      const slice = pathHashes.slice(i, i + chunkSize);
      const rows = await this.env.DB.prepare(
        `SELECT path_hash, action FROM note WHERE uid = ? AND vault_id = ? AND path_hash IN (${slice.map(() => "?").join(",")})`
      )
        .bind(uid, vaultId, ...slice)
        .all<{ path_hash: string; action: string }>();
      for (const r of rows.results ?? []) {
        out[r.path_hash] = r.action !== "delete";
      }
    }
    return out;
  }

  async recycleClear(uid: number, params: { vault: string; path?: string; pathHash?: string }): Promise<void> {
    const vaultId = await this.vaultSvc.mustGetId(uid, params.vault);
    if (params.path || params.pathHash) {
      const ph = params.path ? encodeHash32(params.path) : params.pathHash || "";
      const row = await this.env.DB.prepare(
        "SELECT id FROM note WHERE uid = ? AND vault_id = ? AND path_hash = ? AND action = 'delete' LIMIT 1"
      )
        .bind(uid, vaultId, ph)
        .first<{ id: number }>();
      if (!row) return;
      await this.env.DB.batch([
        this.env.DB.prepare("DELETE FROM note_fts WHERE rowid = ?").bind(row.id),
        this.env.DB.prepare("DELETE FROM note_history WHERE uid = ? AND note_id = ?").bind(uid, row.id),
        this.env.DB.prepare("DELETE FROM note_link WHERE uid = ? AND source_note_id = ?").bind(uid, row.id),
        this.env.DB.prepare("DELETE FROM note WHERE id = ? AND uid = ?").bind(row.id, uid),
      ]);
      return;
    }

    // 分批清理回收站笔记（每批 200 条、按 80 ID 分片 IN 删除），避免大回收站打爆 D1 子请求数
    const BATCH_LIMIT = 200;
    const IN_CHUNK = 80;
    while (true) {
      const rows = await this.env.DB.prepare(
        "SELECT id FROM note WHERE uid = ? AND vault_id = ? AND action = 'delete' LIMIT ?"
      )
        .bind(uid, vaultId, BATCH_LIMIT)
        .all<{ id: number }>();
      const ids = (rows.results ?? []).map((r) => r.id);
      if (ids.length === 0) break;

      for (let i = 0; i < ids.length; i += IN_CHUNK) {
        const slice = ids.slice(i, i + IN_CHUNK);
        const placeholders = slice.map(() => "?").join(",");
        await this.env.DB.batch([
          this.env.DB.prepare(`DELETE FROM note_fts WHERE rowid IN (${placeholders})`).bind(...slice),
          this.env.DB.prepare(
            `DELETE FROM note_history WHERE uid = ? AND note_id IN (${placeholders})`
          ).bind(uid, ...slice),
          this.env.DB.prepare(
            `DELETE FROM note_link WHERE uid = ? AND source_note_id IN (${placeholders})`
          ).bind(uid, ...slice),
          this.env.DB.prepare(`DELETE FROM note WHERE uid = ? AND id IN (${placeholders})`).bind(
            uid,
            ...slice
          ),
        ]);
      }

      if (ids.length < BATCH_LIMIT) break;
    }
  }

  /** 生成冲突副本笔记（如 foo.conflict-20261226-105500.md） */
  async createConflictFile(
    uid: number,
    params: { vault: string; originalPath: string; clientContent: string; ctime: number; mtime: number }
  ): Promise<{ conflictPath: string; note: NoteDTO }> {
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    const stamp = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}-${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}`;
    const dotIdx = params.originalPath.lastIndexOf(".");
    const conflictPath =
      dotIdx > params.originalPath.lastIndexOf("/")
        ? `${params.originalPath.slice(0, dotIdx)}.conflict-${stamp}${params.originalPath.slice(dotIdx)}`
        : `${params.originalPath}.conflict-${stamp}`;

    const { note } = await this.modifyOrCreate(
      uid,
      {
        vault: params.vault,
        path: conflictPath,
        pathHash: encodeHash32(conflictPath),
        content: params.clientContent,
        contentHash: encodeHash32(params.clientContent),
        ctime: params.ctime,
        mtime: params.mtime,
      },
      false
    );
    return { conflictPath, note };
  }

  async cleanupExpiredSoftDeletes(retentionStr: string): Promise<number> {
    if (!retentionStr || retentionStr === "0") return 0;
    const ms = parseDurationMs(retentionStr, 90 * 86400 * 1000);
    if (ms <= 0) return 0;
    const cutoff = Date.now() - ms;
    const BATCH_LIMIT = 200;
    const IN_CHUNK = 80;
    let totalCleaned = 0;

    for (let round = 0; round < 10; round++) {
      const rows = await this.env.DB.prepare(
        "SELECT id FROM note WHERE action = 'delete' AND updated_timestamp > 0 AND updated_timestamp < ? LIMIT ?"
      )
        .bind(cutoff, BATCH_LIMIT)
        .all<{ id: number }>();
      const ids = (rows.results ?? []).map((r) => r.id);
      if (ids.length === 0) break;

      for (let i = 0; i < ids.length; i += IN_CHUNK) {
        const slice = ids.slice(i, i + IN_CHUNK);
        const placeholders = slice.map(() => "?").join(",");
        await this.env.DB.batch([
          this.env.DB.prepare(`DELETE FROM note_fts WHERE rowid IN (${placeholders})`).bind(...slice),
          this.env.DB.prepare(`DELETE FROM note_history WHERE note_id IN (${placeholders})`).bind(
            ...slice
          ),
          this.env.DB.prepare(
            `DELETE FROM note_link WHERE source_note_id IN (${placeholders})`
          ).bind(...slice),
          this.env.DB.prepare(`DELETE FROM note WHERE id IN (${placeholders})`).bind(...slice),
        ]);
      }

      totalCleaned += ids.length;
      if (ids.length < BATCH_LIMIT) break;
    }
    return totalCleaned;
  }
}
