import type { AppConfig, Env } from "../types/env";
import { Codes } from "../lib/code";
import { encodeHash32, encodeHash32Bytes } from "../lib/hash";
import { getBaseName, getParentDir, guessContentType, trimSlashes, validateSafeRelPath } from "../lib/path";
import { escapeSqlLike } from "../lib/security";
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

  /** 使用不可变 UUID 对象键，防止重命名复用旧路径后重传覆盖仍被引用的 R2 对象 */
  buildR2Key(uid: number, vaultId: number, _pathHash?: string): string {
    return `files/u_${uid}/v_${vaultId}/${crypto.randomUUID()}`;
  }

  /** 前置校验墓碑闸门，避免先组装写入 R2 后再被拒绝导致对象覆盖或泄漏 */
  async isStaleRevivePath(
    uid: number,
    vault: string,
    pathHash: string,
    mtime: number,
    ctime: number
  ): Promise<boolean> {
    const vaultRow = await this.vaultSvc.getByName(uid, vault);
    if (!vaultRow) return false;
    const existing = await this.env.DB.prepare(
      "SELECT action, updated_timestamp FROM file WHERE uid = ? AND vault_id = ? AND path_hash = ? LIMIT 1"
    )
      .bind(uid, vaultRow.id, pathHash)
      .first<{ action: string; updated_timestamp: number }>();
    if (!existing || existing.action !== "delete") return false;
    return isStaleRevive(mtime, ctime, existing.updated_timestamp);
  }

  async get(
    uid: number,
    params: { vault: string; path?: string; pathHash?: string; isRecycle?: boolean }
  ): Promise<FileDTO> {
    const vaultId = await this.vaultSvc.mustGetId(uid, params.vault);
    const ph = params.path ? encodeHash32(params.path) : params.pathHash || "";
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
    const row = await this.env.DB.prepare(
      "SELECT * FROM file WHERE id = ? AND uid = ? AND action != 'delete'"
    )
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
    const ph = encodeHash32(params.path);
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
          if (params.savePath && params.savePath !== existing.save_path) {
            await this.deleteR2IfUnreferenced(uid, 0, params.savePath);
          }
          throw Codes.ErrorStaleReviveRejected;
        }
        action = "create";
      }

      const oldSavePath = existing.save_path;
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

      if (oldSavePath && oldSavePath !== params.savePath) {
        await this.deleteR2IfUnreferenced(uid, existing.id, oldSavePath);
      }

      const wasDeleted = existing.action === "delete";
      await this.vaultSvc.adjustFileStats(
        uid,
        vault.id,
        wasDeleted ? 1 : 0,
        wasDeleted ? params.size : params.size - existing.size
      );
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

    await this.vaultSvc.adjustFileStats(uid, vault.id, 1, params.size);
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
    const ph = encodeHash32(params.path);
    const nowMs = nowMilli();
    const ctime = params.ctime || nowMs;
    const mtime = params.mtime || nowMs;

    if (await this.isStaleRevivePath(uid, params.vault, ph, mtime, ctime)) {
      throw Codes.ErrorStaleReviveRejected;
    }

    const contentHash = encodeHash32Bytes(params.bytes);
    const r2Key = this.buildR2Key(uid, vault.id, ph);

    await this.env.BUCKET.put(r2Key, params.bytes, {
      httpMetadata: { contentType: guessContentType(params.path) },
    });

    try {
      const { file } = await this.uploadComplete(uid, {
        vault: params.vault,
        path: params.path,
        pathHash: ph,
        contentHash,
        savePath: r2Key,
        size: params.bytes.byteLength,
        ctime,
        mtime,
      });
      return file;
    } catch (err) {
      await this.env.BUCKET.delete(r2Key).catch(() => {});
      throw err;
    }
  }

  async getContentInfo(
    uid: number,
    params: { vault: string; path: string; pathHash?: string; isRecycle?: boolean }
  ): Promise<{
    r2Key: string;
    path: string;
    contentType: string;
    mtime: number;
    etag: string;
    fileName: string;
    size: number;
  }> {
    const file = await this.get(uid, params);
    return {
      r2Key: file.savePath,
      path: file.path,
      contentType: guessContentType(file.path),
      mtime: file.mtime,
      etag: `"${file.contentHash}"`,
      fileName: getBaseName(file.path),
      size: file.size,
    };
  }

  async delete(uid: number, params: { vault: string; path: string; pathHash?: string }): Promise<FileDTO> {
    const vaultId = await this.vaultSvc.mustGetId(uid, params.vault);
    const ph = params.path ? encodeHash32(params.path) : params.pathHash || "";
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
    // 软删除附件时同步吊销关联的附件分享记录
    await this.env.DB.batch([
      this.env.DB.prepare(
        "UPDATE file SET action = 'delete', rename = 0, updated_timestamp = ?, updated_at = ? WHERE id = ? AND uid = ?"
      ).bind(nowMs, now, existing.id, uid),
      this.env.DB.prepare(
        "UPDATE user_share SET status = 2, updated_at = ? WHERE uid = ? AND res_type = 'file' AND res_id = ? AND status = 1"
      ).bind(now, uid, existing.id),
    ]);

    await this.vaultSvc.adjustFileStats(uid, vaultId, -1, -existing.size);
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
    const ph = params.path ? encodeHash32(params.path) : params.pathHash || "";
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

    await this.vaultSvc.adjustFileStats(uid, vaultId, 1, row.size);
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
    const newPh = encodeHash32(newPath);
    const oldPh = oldPath ? encodeHash32(oldPath) : params.oldPathHash || "";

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

    const markOldDeletedStmt = this.env.DB.prepare(
      "UPDATE file SET action = 'delete', rename = 1, updated_timestamp = ?, updated_at = ? WHERE id = ? AND uid = ?"
    ).bind(nowMs, now, oldRow.id, uid);

    // 原子化重命名并复用不可变 R2 save_path（无需拷贝大二进制对象，旧路径新上传会生成新 UUID Key）
    let newId: number;
    if (existTarget) {
      await this.env.DB.batch([
        markOldDeletedStmt,
        this.env.DB.prepare(
          `UPDATE file
           SET action = 'create', rename = 0, path = ?, path_hash = ?, fid = ?, content_hash = ?, save_path = ?,
               size = ?, ctime = ?, mtime = ?, updated_timestamp = ?, updated_at = ?
           WHERE id = ? AND uid = ?`
        ).bind(
          newPath,
          newPh,
          newFid,
          oldRow.content_hash,
          oldRow.save_path,
          oldRow.size,
          oldRow.ctime,
          oldRow.mtime,
          nowMs,
          now,
          existTarget.id,
          uid
        ),
        this.env.DB.prepare(
          "UPDATE user_share SET res_id = ?, updated_at = ? WHERE uid = ? AND res_type = 'file' AND res_id = ?"
        ).bind(existTarget.id, now, uid, oldRow.id),
      ]);
      newId = existTarget.id;
    } else {
      const results = await this.env.DB.batch([
        markOldDeletedStmt,
        this.env.DB.prepare(
          `INSERT INTO file
            (uid, vault_id, action, fid, path, path_hash, content_hash, save_path, rename, size, ctime, mtime, updated_timestamp, created_at, updated_at)
           VALUES (?, ?, 'create', ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?)`
        ).bind(
          uid,
          vaultId,
          newFid,
          newPath,
          newPh,
          oldRow.content_hash,
          oldRow.save_path,
          oldRow.size,
          oldRow.ctime,
          oldRow.mtime,
          nowMs,
          now,
          now
        ),
      ]);
      newId = Number((results[1] as { meta?: { last_row_id?: number } })?.meta?.last_row_id ?? 0);
      if (newId > 0) {
        await this.env.DB.prepare(
          "UPDATE user_share SET res_id = ?, updated_at = ? WHERE uid = ? AND res_type = 'file' AND res_id = ?"
        )
          .bind(newId, now, uid, oldRow.id)
          .run();
      }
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
      where.push("path LIKE ? ESCAPE '\\'");
      binds.push(`%${escapeSqlLike(params.keyword.trim())}%`);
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
      const ph = params.path ? encodeHash32(params.path) : params.pathHash || "";
      const row = await this.env.DB.prepare(
        "SELECT id, save_path FROM file WHERE uid = ? AND vault_id = ? AND path_hash = ? AND action = 'delete' LIMIT 1"
      )
        .bind(uid, vaultId, ph)
        .first<{ id: number; save_path: string }>();
      if (!row) return;
      await this.env.DB.prepare("DELETE FROM file WHERE id = ? AND uid = ?").bind(row.id, uid).run();
      await this.deleteR2IfUnreferenced(uid, row.id, row.save_path);
      return;
    }

    // 分批删除 D1 记录，再按未引用键批量 BUCKET.delete(keys[])
    const BATCH_LIMIT = 200;
    const IN_CHUNK = 80;
    while (true) {
      const rows = await this.env.DB.prepare(
        "SELECT id, save_path FROM file WHERE uid = ? AND vault_id = ? AND action = 'delete' LIMIT ?"
      )
        .bind(uid, vaultId, BATCH_LIMIT)
        .all<{ id: number; save_path: string }>();
      const list = rows.results ?? [];
      if (list.length === 0) break;

      const ids = list.map((r) => r.id);
      for (let i = 0; i < ids.length; i += IN_CHUNK) {
        const slice = ids.slice(i, i + IN_CHUNK);
        await this.env.DB.prepare(
          `DELETE FROM file WHERE uid = ? AND id IN (${slice.map(() => "?").join(",")})`
        )
          .bind(uid, ...slice)
          .run();
      }

      const candidateKeys = Array.from(new Set(list.map((r) => r.save_path).filter(Boolean)));
      await this.deleteR2KeysIfUnreferenced(uid, candidateKeys);

      if (list.length < BATCH_LIMIT) break;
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

  /** 批量检查一组 R2 save_path 是否已无任何数据库行引用，并批量从 R2 删除 */
  private async deleteR2KeysIfUnreferenced(uid: number, savePaths: string[]): Promise<void> {
    if (savePaths.length === 0) return;
    const stillReferenced = new Set<string>();
    const IN_CHUNK = 80;
    for (let i = 0; i < savePaths.length; i += IN_CHUNK) {
      const slice = savePaths.slice(i, i + IN_CHUNK);
      const rows = await this.env.DB.prepare(
        `SELECT DISTINCT save_path FROM file WHERE uid = ? AND save_path IN (${slice.map(() => "?").join(",")})`
      )
        .bind(uid, ...slice)
        .all<{ save_path: string }>();
      for (const r of rows.results ?? []) {
        stillReferenced.add(r.save_path);
      }
    }
    const toDelete = savePaths.filter((k) => !stillReferenced.has(k));
    for (let i = 0; i < toDelete.length; i += 500) {
      await this.env.BUCKET.delete(toDelete.slice(i, i + 500)).catch(() => {});
    }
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
        "SELECT id, uid, save_path FROM file WHERE action = 'delete' AND updated_timestamp > 0 AND updated_timestamp < ? LIMIT ?"
      )
        .bind(cutoff, BATCH_LIMIT)
        .all<{ id: number; uid: number; save_path: string }>();
      const list = rows.results ?? [];
      if (list.length === 0) break;

      const ids = list.map((r) => r.id);
      for (let i = 0; i < ids.length; i += IN_CHUNK) {
        const slice = ids.slice(i, i + IN_CHUNK);
        await this.env.DB.prepare(
          `DELETE FROM file WHERE id IN (${slice.map(() => "?").join(",")})`
        )
          .bind(...slice)
          .run();
      }

      const keysByUid = new Map<number, Set<string>>();
      for (const r of list) {
        if (!r.save_path) continue;
        let set = keysByUid.get(r.uid);
        if (!set) {
          set = new Set<string>();
          keysByUid.set(r.uid, set);
        }
        set.add(r.save_path);
      }
      for (const [uid, keySet] of keysByUid.entries()) {
        await this.deleteR2KeysIfUnreferenced(uid, Array.from(keySet));
      }

      totalCleaned += list.length;
      if (list.length < BATCH_LIMIT) break;
    }
    return totalCleaned;
  }
}
