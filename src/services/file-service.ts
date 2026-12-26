import type { AppConfig, Env } from "../types/env";
import { Codes } from "../lib/code";
import { encodeHash32, encodeHash32Bytes } from "../lib/hash";
import { getBaseName, getParentDir, guessContentType, trimSlashes, validateSafeRelPath } from "../lib/path";
import { isStaleRevive } from "../lib/stale-guard";
import { formatTimex, nowMilli, nowTimex, parseDurationMs } from "../lib/time";
import { VaultService } from "./vault-service";
import { FolderService } from "./folder-service";
import { SyncLogService } from "./sync-log-service";
import { normalizePager, type ClientMeta, type FileDTO, type ListResult } from "./types";

interface FileRow {
  id: number;
  uid: number;
  vault_id: number;
  action: string;
  fid: number;
  path: string;
  path_hash: string;
  content_hash: string;
  save_path: string;
  rename: number;
  size: number;
  ctime: number;
  mtime: number;
  updated_timestamp: number;
  created_at: string | null;
  updated_at: string | null;
}

export class FileService {
  readonly vaultSvc: VaultService;
  readonly folderSvc: FolderService;
  readonly syncLogSvc: SyncLogService;

  constructor(
    private readonly env: Env,
    private readonly config: AppConfig,
    private readonly client: ClientMeta = { clientType: "", clientName: "", clientVersion: "" }
  ) {
    this.vaultSvc = new VaultService(env);
    this.folderSvc = new FolderService(env, client);
    this.syncLogSvc = new SyncLogService(env);
  }

  toDTO(r: FileRow): FileDTO {
    return {
      id: r.id,
      action: r.action,
      path: r.path,
      pathHash: r.path_hash,
      contentHash: r.content_hash,
      savePath: r.save_path,
      rename: r.rename,
      size: r.size,
      ctime: r.ctime,
      mtime: r.mtime,
      lastTime: r.updated_timestamp,
      updatedAt: formatTimex(r.updated_at),
      createdAt: formatTimex(r.created_at),
    };
  }

  buildR2Key(uid: number, vaultId: number, pathHash: string): string {
    return `files/u_${uid}/v_${vaultId}/${pathHash}`;
  }

  async get(
    uid: number,
    params: { vault: string; path?: string; pathHash?: string; isRecycle?: boolean }
  ): Promise<FileDTO> {
    const vaultId = await this.vaultSvc.mustGetId(uid, params.vault);
    const ph = params.pathHash || (params.path ? encodeHash32(params.path) : "");
    if (!ph) throw Codes.ErrorInvalidParams;
    const filter = params.isRecycle ? "action = 'delete'" : "action != 'delete'";

    const row = await this.env.DB.prepare(
      `SELECT * FROM file WHERE uid = ? AND vault_id = ? AND path_hash = ? AND ${filter} LIMIT 1`
    )
      .bind(uid, vaultId, ph)
      .first<FileRow>();
    if (!row) throw Codes.ErrorFileNotFound;
    return this.toDTO(row);
  }

  async getById(uid: number, id: number): Promise<FileDTO> {
    const row = await this.env.DB.prepare("SELECT * FROM file WHERE id = ? AND uid = ?")
      .bind(id, uid)
      .first<FileRow>();
    if (!row) throw Codes.ErrorFileNotFound;
    return this.toDTO(row);
  }

  async uploadCheck(
    uid: number,
    params: { vault: string; path: string; pathHash: string; contentHash: string; size: number; ctime: number; mtime: number }
  ): Promise<{ mode: "" | "Create" | "UpdateContent" | "UpdateMtime"; file: FileDTO | null }> {
    const vaultId = await this.vaultSvc.mustGetId(uid, params.vault);
    const row = await this.env.DB.prepare(
      "SELECT * FROM file WHERE uid = ? AND vault_id = ? AND path_hash = ? LIMIT 1"
    )
      .bind(uid, vaultId, params.pathHash)
      .first<FileRow>();

    if (!row) return { mode: "Create", file: null };
    if (row.action === "delete") return { mode: "Create", file: null };

    const dto = this.toDTO(row);
    if (row.content_hash === params.contentHash) {
      if (params.mtime < row.mtime) {
        return { mode: "UpdateMtime", file: dto };
      }
      if (params.mtime > row.mtime) {
        const nowMs = nowMilli();
        await this.env.DB.prepare(
          "UPDATE file SET mtime = ?, updated_timestamp = ?, updated_at = ? WHERE id = ? AND uid = ?"
        )
          .bind(params.mtime, nowMs, nowTimex(), row.id, uid)
          .run();
        dto.mtime = params.mtime;
        dto.lastTime = nowMs;
      }
      return { mode: "", file: dto };
    }
    return { mode: "UpdateContent", file: dto };
  }

  /** 文件已落入 R2（savePath 为 R2 key）后完成数据库记录写入 */
  async uploadComplete(
    uid: number,
    params: {
      vault: string;
      path: string;
      pathHash?: string;
      contentHash: string;
      savePath: string;
      size: number;
      ctime: number;
      mtime: number;
    }
  ): Promise<{ isNew: boolean; file: FileDTO }> {
    if (!validateSafeRelPath(params.path)) throw Codes.ErrorInvalidPath;
    const vault = await this.vaultSvc.getOrCreate(uid, params.vault);
    const ph = params.pathHash || encodeHash32(params.path);
    const nowMs = nowMilli();
    const now = nowTimex();

    const existing = await this.env.DB.prepare(
      "SELECT * FROM file WHERE uid = ? AND vault_id = ? AND path_hash = ? LIMIT 1"
    )
      .bind(uid, vault.id, ph)
      .first<FileRow>();

    const fid = await this.folderSvc.ensurePathFid(uid, vault.id, getParentDir(params.path));

    if (existing) {
      let action = "modify";
      if (existing.action === "delete") {
        if (isStaleRevive(params.mtime, params.ctime, existing.updated_timestamp)) {
          throw Codes.ErrorStaleReviveRejected;
        }
        action = "create";
      }

      if (existing.save_path && existing.save_path !== params.savePath) {
        await this.env.BUCKET.delete(existing.save_path).catch(() => {});
      }

      await this.env.DB.prepare(
        `UPDATE file
         SET path = ?, path_hash = ?, fid = ?, content_hash = ?, save_path = ?, size = ?,
             ctime = ?, mtime = ?, action = ?, rename = 0, updated_timestamp = ?, updated_at = ?
         WHERE id = ? AND uid = ?`
      )
        .bind(
          params.path,
          ph,
          fid,
          params.contentHash,
          params.savePath,
          params.size,
          params.ctime,
          params.mtime,
          action,
          nowMs,
          now,
          existing.id,
          uid
        )
        .run();

      await this.vaultSvc.refreshFileStats(uid, vault.id);
      await this.syncLogSvc.log({
        uid,
        vaultId: vault.id,
        type: "file",
        action: "modify",
        changedFields: "content,mtime",
        path: params.path,
        pathHash: ph,
        size: params.size,
        ...this.client,
      });

      const updated = (await this.env.DB.prepare("SELECT * FROM file WHERE id = ?").bind(existing.id).first<FileRow>())!;
      return { isNew: false, file: this.toDTO(updated) };
    }

    const res = await this.env.DB.prepare(
      `INSERT INTO file
        (uid, vault_id, action, fid, path, path_hash, content_hash, save_path, rename, size, ctime, mtime, updated_timestamp, created_at, updated_at)
       VALUES (?, ?, 'create', ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)`
    )
      .bind(
        uid,
        vault.id,
        fid,
        params.path,
        ph,
        params.contentHash,
        params.savePath,
        params.size,
        params.ctime,
        params.mtime,
        nowMs,
        now,
        now
      )
      .run();

    await this.vaultSvc.refreshFileStats(uid, vault.id);
    await this.syncLogSvc.log({
      uid,
      vaultId: vault.id,
      type: "file",
      action: "create",
      path: params.path,
      pathHash: ph,
      size: params.size,
      ...this.client,
    });

    const created = (await this.env.DB.prepare("SELECT * FROM file WHERE id = ?")
      .bind(Number(res.meta?.last_row_id ?? 0))
      .first<FileRow>())!;
    return { isNew: true, file: this.toDTO(created) };
  }

  /** REST multipart 直接上传附件至 R2 并入库 */
  async directUpload(
    uid: number,
    params: { vault: string; path: string; pathHash?: string; ctime?: number; mtime?: number; bytes: Uint8Array }
  ): Promise<FileDTO> {
    if (!validateSafeRelPath(params.path)) throw Codes.ErrorInvalidPath;
    const vault = await this.vaultSvc.getOrCreate(uid, params.vault);
    const ph = params.pathHash || encodeHash32(params.path);
    const contentHash = encodeHash32Bytes(params.bytes);
    const r2Key = this.buildR2Key(uid, vault.id, ph);

    await this.env.BUCKET.put(r2Key, params.bytes, {
      httpMetadata: { contentType: guessContentType(params.path) },
    });

    const nowMs = nowMilli();
    const { file } = await this.uploadComplete(uid, {
      vault: params.vault,
      path: params.path,
      pathHash: ph,
      contentHash,
      savePath: r2Key,
      size: params.bytes.byteLength,
      ctime: params.ctime || nowMs,
      mtime: params.mtime || nowMs,
    });
    return file;
  }

  async getContentInfo(
    uid: number,
    params: { vault: string; path: string; pathHash?: string; isRecycle?: boolean }
  ): Promise<{
    r2Key: string;
    contentType: string;
    mtime: number;
    etag: string;
    fileName: string;
    size: number;
  }> {
    const file = await this.get(uid, params);
    return {
      r2Key: file.savePath,
      contentType: guessContentType(file.path),
      mtime: file.mtime,
      etag: `"${file.contentHash}"`,
      fileName: getBaseName(file.path),
      size: file.size,
    };
  }

  async delete(uid: number, params: { vault: string; path: string; pathHash?: string }): Promise<FileDTO> {
    const vaultId = await this.vaultSvc.mustGetId(uid, params.vault);
    const ph = params.pathHash || encodeHash32(params.path);
    const existing = await this.env.DB.prepare(
      "SELECT * FROM file WHERE uid = ? AND vault_id = ? AND path_hash = ? LIMIT 1"
    )
      .bind(uid, vaultId, ph)
      .first<FileRow>();

    if (!existing) {
      return {
        id: 0,
        action: "delete",
        path: params.path,
        pathHash: ph,
        contentHash: "",
        savePath: "",
        rename: 0,
        size: 0,
        ctime: 0,
        mtime: 0,
        lastTime: nowMilli(),
        updatedAt: nowTimex(),
        createdAt: nowTimex(),
      };
    }

    if (existing.action === "delete") return this.toDTO(existing);

    const nowMs = nowMilli();
    const now = nowTimex();
    await this.env.DB.prepare(
      "UPDATE file SET action = 'delete', rename = 0, updated_timestamp = ?, updated_at = ? WHERE id = ? AND uid = ?"
    )
      .bind(nowMs, now, existing.id, uid)
      .run();

    await this.vaultSvc.refreshFileStats(uid, vaultId);
    await this.syncLogSvc.log({
      uid,
      vaultId,
      type: "file",
      action: "soft_delete",
      path: existing.path,
      pathHash: existing.path_hash,
      size: existing.size,
      ...this.client,
    });

    const updated = (await this.env.DB.prepare("SELECT * FROM file WHERE id = ?").bind(existing.id).first<FileRow>())!;
    return this.toDTO(updated);
  }

  async restore(uid: number, params: { vault: string; path: string; pathHash?: string }): Promise<FileDTO> {
    const vaultId = await this.vaultSvc.mustGetId(uid, params.vault);
    const ph = params.pathHash || encodeHash32(params.path);
    const row = await this.env.DB.prepare(
      "SELECT * FROM file WHERE uid = ? AND vault_id = ? AND path_hash = ? AND action = 'delete' LIMIT 1"
    )
      .bind(uid, vaultId, ph)
      .first<FileRow>();
    if (!row) throw Codes.ErrorFileNotFound;

    const nowMs = nowMilli();
    const now = nowTimex();
    const fid = await this.folderSvc.ensurePathFid(uid, vaultId, getParentDir(row.path));
    await this.env.DB.prepare(
      "UPDATE file SET action = 'modify', rename = 0, fid = ?, mtime = ?, updated_timestamp = ?, updated_at = ? WHERE id = ? AND uid = ?"
    )
      .bind(fid, nowMs, nowMs, now, row.id, uid)
      .run();

    await this.vaultSvc.refreshFileStats(uid, vaultId);
    const updated = (await this.env.DB.prepare("SELECT * FROM file WHERE id = ?").bind(row.id).first<FileRow>())!;
    return this.toDTO(updated);
  }

  async rename(
    uid: number,
    params: { vault: string; path: string; pathHash?: string; oldPath: string; oldPathHash?: string }
  ): Promise<{ oldFile: FileDTO; newFile: FileDTO }> {
    const newPath = trimSlashes(params.path);
    const oldPath = trimSlashes(params.oldPath);
    if (!validateSafeRelPath(newPath) || (oldPath && !validateSafeRelPath(oldPath))) {
      throw Codes.ErrorInvalidPath;
    }

    const vaultId = await this.vaultSvc.mustGetId(uid, params.vault);
    const newPh = params.pathHash || encodeHash32(newPath);
    const oldPh = params.oldPathHash || encodeHash32(oldPath);

    const existTarget = await this.env.DB.prepare(
      "SELECT * FROM file WHERE uid = ? AND vault_id = ? AND path_hash = ? LIMIT 1"
    )
      .bind(uid, vaultId, newPh)
      .first<FileRow>();
    if (existTarget && existTarget.action !== "delete") {
      throw Codes.ErrorFileExist;
    }

    const oldRow = await this.env.DB.prepare(
      "SELECT * FROM file WHERE uid = ? AND vault_id = ? AND path_hash = ? AND action != 'delete' LIMIT 1"
    )
      .bind(uid, vaultId, oldPh)
      .first<FileRow>();
    if (!oldRow) throw Codes.ErrorFileNotFound;

    const nowMs = nowMilli();
    const now = nowTimex();
    const newFid = await this.folderSvc.ensurePathFid(uid, vaultId, getParentDir(newPath));

    await this.env.DB.prepare(
      "UPDATE file SET action = 'delete', rename = 1, updated_timestamp = ?, updated_at = ? WHERE id = ? AND uid = ?"
    )
      .bind(nowMs, now, oldRow.id, uid)
      .run();

    // 复用同一 R2 save_path（无需拷贝大二进制对象）
    let newId: number;
    if (existTarget) {
      await this.env.DB.prepare(
        `UPDATE file
         SET action = 'create', rename = 0, path = ?, path_hash = ?, fid = ?, content_hash = ?, save_path = ?,
             size = ?, ctime = ?, mtime = ?, updated_timestamp = ?, updated_at = ?
         WHERE id = ? AND uid = ?`
      )
        .bind(newPath, newPh, newFid, oldRow.content_hash, oldRow.save_path, oldRow.size, oldRow.ctime, oldRow.mtime, nowMs, now, existTarget.id, uid)
        .run();
      newId = existTarget.id;
    } else {
      const res = await this.env.DB.prepare(
        `INSERT INTO file
          (uid, vault_id, action, fid, path, path_hash, content_hash, save_path, rename, size, ctime, mtime, updated_timestamp, created_at, updated_at)
         VALUES (?, ?, 'create', ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)`
      )
        .bind(uid, vaultId, newFid, newPath, newPh, oldRow.content_hash, oldRow.save_path, oldRow.size, oldRow.ctime, oldRow.mtime, nowMs, now, now)
        .run();
      newId = Number(res.meta?.last_row_id ?? 0);
    }

    await this.vaultSvc.refreshFileStats(uid, vaultId);
    const [updatedOld, updatedNew] = await Promise.all([
      this.env.DB.prepare("SELECT * FROM file WHERE id = ?").bind(oldRow.id).first<FileRow>(),
      this.env.DB.prepare("SELECT * FROM file WHERE id = ?").bind(newId).first<FileRow>(),
    ]);
    return { oldFile: this.toDTO(updatedOld!), newFile: this.toDTO(updatedNew!) };
  }

  async list(
    uid: number,
    params: { vault: string; keyword?: string; isRecycle?: boolean; sortBy?: string; sortOrder?: string },
    page?: number,
    pageSize?: number
  ): Promise<ListResult<FileDTO>> {
    const vaultId = await this.vaultSvc.mustGetId(uid, params.vault);
    const pager = normalizePager(page, pageSize, this.config.app.maxPageSize);
    const where: string[] = ["uid = ?", "vault_id = ?"];
    const binds: unknown[] = [uid, vaultId];

    if (params.isRecycle) {
      where.push("action = 'delete' AND rename = 0");
    } else {
      where.push("action != 'delete'");
    }
    if (params.keyword?.trim()) {
      where.push("path LIKE ?");
      binds.push(`%${params.keyword.trim()}%`);
    }

    const sortColMap: Record<string, string> = { mtime: "mtime", ctime: "ctime", path: "path", size: "size", updatedAt: "updated_at" };
    const sortCol = sortColMap[params.sortBy ?? ""] ?? "mtime";
    const sortDir = params.sortOrder?.toLowerCase() === "asc" ? "ASC" : "DESC";
    const whereSql = where.join(" AND ");

    const cnt = await this.env.DB.prepare(`SELECT COUNT(*) AS cnt FROM file WHERE ${whereSql}`)
      .bind(...binds)
      .first<{ cnt: number }>();

    const rows = await this.env.DB.prepare(
      `SELECT * FROM file WHERE ${whereSql} ORDER BY ${sortCol} ${sortDir} LIMIT ? OFFSET ?`
    )
      .bind(...binds, pager.pageSize, pager.offset)
      .all<FileRow>();

    return {
      list: (rows.results ?? []).map((r) => this.toDTO(r)),
      pager: { page: pager.page, pageSize: pager.pageSize, totalRows: cnt?.cnt ?? 0 },
    };
  }

  async listByFolder(
    uid: number,
    params: { vault: string; path?: string; pathHash?: string; sortBy?: string; sortOrder?: string },
    page?: number,
    pageSize?: number
  ): Promise<ListResult<FileDTO>> {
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
      "SELECT COUNT(*) AS cnt FROM file WHERE uid = ? AND vault_id = ? AND fid = ? AND action != 'delete'"
    )
      .bind(uid, vaultId, fid)
      .first<{ cnt: number }>();

    const rows = await this.env.DB.prepare(
      `SELECT * FROM file WHERE uid = ? AND vault_id = ? AND fid = ? AND action != 'delete'
       ORDER BY ${sortCol} ${sortDir} LIMIT ? OFFSET ?`
    )
      .bind(uid, vaultId, fid, pager.pageSize, pager.offset)
      .all<FileRow>();

    return {
      list: (rows.results ?? []).map((r) => this.toDTO(r)),
      pager: { page: pager.page, pageSize: pager.pageSize, totalRows: cnt?.cnt ?? 0 },
    };
  }

  async listByLastTime(uid: number, vault: string, lastTime: number): Promise<FileDTO[]> {
    const vaultId = await this.vaultSvc.mustGetId(uid, vault);
    const rows = await this.env.DB.prepare(
      "SELECT * FROM file WHERE uid = ? AND vault_id = ? AND updated_timestamp > ? ORDER BY updated_timestamp DESC"
    )
      .bind(uid, vaultId, lastTime)
      .all<FileRow>();

    const seen = new Set<string>();
    const out: FileDTO[] = [];
    for (const r of rows.results ?? []) {
      if (seen.has(r.path_hash)) continue;
      seen.add(r.path_hash);
      out.push(this.toDTO(r));
    }
    return out;
  }

  async recycleClear(uid: number, params: { vault: string; path?: string; pathHash?: string }): Promise<void> {
    const vaultId = await this.vaultSvc.mustGetId(uid, params.vault);
    if (params.path || params.pathHash) {
      const ph = params.pathHash || encodeHash32(params.path ?? "");
      const row = await this.env.DB.prepare(
        "SELECT id, save_path FROM file WHERE uid = ? AND vault_id = ? AND path_hash = ? AND action = 'delete' LIMIT 1"
      )
        .bind(uid, vaultId, ph)
        .first<{ id: number; save_path: string }>();
      if (!row) return;
      await this.deleteR2IfUnreferenced(uid, row.id, row.save_path);
      await this.env.DB.prepare("DELETE FROM file WHERE id = ? AND uid = ?").bind(row.id, uid).run();
      return;
    }

    const rows = await this.env.DB.prepare(
      "SELECT id, save_path FROM file WHERE uid = ? AND vault_id = ? AND action = 'delete'"
    )
      .bind(uid, vaultId)
      .all<{ id: number; save_path: string }>();
    for (const r of rows.results ?? []) {
      await this.deleteR2IfUnreferenced(uid, r.id, r.save_path);
      await this.env.DB.prepare("DELETE FROM file WHERE id = ? AND uid = ?").bind(r.id, uid).run();
    }
  }

  private async deleteR2IfUnreferenced(uid: number, deletingId: number, savePath: string): Promise<void> {
    if (!savePath) return;
    const ref = await this.env.DB.prepare(
      "SELECT id FROM file WHERE uid = ? AND save_path = ? AND id != ? LIMIT 1"
    )
      .bind(uid, savePath, deletingId)
      .first<{ id: number }>();
    if (!ref) {
      await this.env.BUCKET.delete(savePath).catch(() => {});
    }
  }

  async cleanupExpiredSoftDeletes(retentionStr: string): Promise<number> {
    if (!retentionStr || retentionStr === "0") return 0;
    const ms = parseDurationMs(retentionStr, 90 * 86400 * 1000);
    if (ms <= 0) return 0;
    const cutoff = Date.now() - ms;
    const rows = await this.env.DB.prepare(
      "SELECT id, uid, save_path FROM file WHERE action = 'delete' AND updated_timestamp > 0 AND updated_timestamp < ?"
    )
      .bind(cutoff)
      .all<{ id: number; uid: number; save_path: string }>();
    const list = rows.results ?? [];
    for (const r of list) {
      await this.deleteR2IfUnreferenced(r.uid, r.id, r.save_path);
      await this.env.DB.prepare("DELETE FROM file WHERE id = ?").bind(r.id).run();
    }
    return list.length;
  }
}
