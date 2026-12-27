import type { AppConfig, Env } from "../types/env";
import { Codes } from "../lib/code";
import { encodeHash32, utf8ByteLength } from "../lib/hash";
import { validateSafeRelPath } from "../lib/path";
import { escapeSqlLike } from "../lib/security";
import { formatTimex, nowMilli, nowTimex } from "../lib/time";
import { VaultService } from "./vault-service";
import { SyncLogService } from "./sync-log-service";
import { normalizePager, type ClientMeta, type ListResult, type SettingDTO } from "./types";

interface SettingRow {
  id: number;
  uid: number;
  vault_id: number;
  action: string;
  rename: number;
  path: string;
  path_hash: string;
  content: string;
  content_hash: string;
  size: number;
  ctime: number;
  mtime: number;
  updated_timestamp: number;
  created_at: string | null;
  updated_at: string | null;
}

export class SettingService {
  private readonly vaultSvc: VaultService;
  private readonly syncLogSvc: SyncLogService;

  constructor(
    private readonly env: Env,
    private readonly config: AppConfig,
    private readonly client: ClientMeta = { clientType: "", clientName: "", clientVersion: "" }
  ) {
    this.vaultSvc = new VaultService(env);
    this.syncLogSvc = new SyncLogService(env);
  }

  private toDTO(r: SettingRow): SettingDTO {
    return {
      id: r.id,
      action: r.action,
      path: r.path,
      pathHash: r.path_hash,
      content: r.content,
      contentHash: r.content_hash,
      ctime: r.ctime,
      mtime: r.mtime,
      lastTime: r.updated_timestamp,
      updatedAt: formatTimex(r.updated_at),
      createdAt: formatTimex(r.created_at),
    };
  }

  async get(uid: number, params: { vault: string; path?: string; pathHash?: string }): Promise<SettingDTO> {
    const vaultId = await this.vaultSvc.mustGetId(uid, params.vault);
    const ph = params.path ? encodeHash32(params.path) : params.pathHash || "";
    if (!ph) throw Codes.ErrorInvalidParams;
    const row = await this.env.DB.prepare(
      "SELECT * FROM setting WHERE uid = ? AND vault_id = ? AND path_hash = ? AND action != 'delete' LIMIT 1"
    )
      .bind(uid, vaultId, ph)
      .first<SettingRow>();
    if (!row) throw Codes.ErrorSettingNotFound;
    return this.toDTO(row);
  }

  async updateCheck(
    uid: number,
    params: { vault: string; path: string; pathHash: string; contentHash: string; ctime: number; mtime: number }
  ): Promise<{ mode: "" | "Create" | "UpdateContent" | "UpdateMtime"; setting: SettingDTO | null }> {
    const vaultId = await this.vaultSvc.mustGetId(uid, params.vault);
    const row = await this.env.DB.prepare(
      "SELECT * FROM setting WHERE uid = ? AND vault_id = ? AND path_hash = ? LIMIT 1"
    )
      .bind(uid, vaultId, params.pathHash)
      .first<SettingRow>();

    if (!row || row.action === "delete") return { mode: "Create", setting: null };
    const dto = this.toDTO(row);
    if (row.content_hash === params.contentHash) {
      if (params.mtime < row.mtime) return { mode: "UpdateMtime", setting: dto };
      if (params.mtime > row.mtime) {
        const nowMs = nowMilli();
        await this.env.DB.prepare(
          "UPDATE setting SET mtime = ?, updated_timestamp = ?, updated_at = ? WHERE id = ? AND uid = ?"
        )
          .bind(params.mtime, nowMs, nowTimex(), row.id, uid)
          .run();
        dto.mtime = params.mtime;
        dto.lastTime = nowMs;
      }
      return { mode: "", setting: dto };
    }
    return { mode: "UpdateContent", setting: dto };
  }

  async modifyOrCreate(
    uid: number,
    params: { vault: string; path: string; pathHash?: string; content: string; contentHash?: string; ctime?: number; mtime?: number },
    mtimeCheck: boolean
  ): Promise<{ isNew: boolean; setting: SettingDTO }> {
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

    const existing = await this.env.DB.prepare(
      "SELECT * FROM setting WHERE uid = ? AND vault_id = ? AND path_hash = ? LIMIT 1"
    )
      .bind(uid, vault.id, ph)
      .first<SettingRow>();

    if (existing) {
      if (mtimeCheck && existing.action !== "delete" && existing.mtime === mtime && existing.content_hash === ch) {
        return { isNew: false, setting: this.toDTO(existing) };
      }
      const action = existing.action === "delete" ? "create" : "modify";
      await this.env.DB.prepare(
        `UPDATE setting
         SET path = ?, path_hash = ?, content = ?, content_hash = ?, size = ?, ctime = ?, mtime = ?, action = ?, rename = 0, updated_timestamp = ?, updated_at = ?
         WHERE id = ? AND uid = ?`
      )
        .bind(params.path, ph, content, ch, size, ctime, mtime, action, nowMs, now, existing.id, uid)
        .run();

      await this.syncLogSvc.log({
        uid,
        vaultId: vault.id,
        type: "setting",
        action: "modify",
        changedFields: "content,mtime",
        path: params.path,
        pathHash: ph,
        size,
        ...this.client,
      });

      const updated = (await this.env.DB.prepare("SELECT * FROM setting WHERE id = ?").bind(existing.id).first<SettingRow>())!;
      return { isNew: false, setting: this.toDTO(updated) };
    }

    const res = await this.env.DB.prepare(
      `INSERT INTO setting
        (uid, vault_id, action, rename, path, path_hash, content, content_hash, size, ctime, mtime, updated_timestamp, created_at, updated_at)
       VALUES (?, ?, 'create', 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
      .bind(uid, vault.id, params.path, ph, content, ch, size, ctime, mtime, nowMs, now, now)
      .run();

    await this.syncLogSvc.log({
      uid,
      vaultId: vault.id,
      type: "setting",
      action: "create",
      path: params.path,
      pathHash: ph,
      size,
      ...this.client,
    });

    const created = (await this.env.DB.prepare("SELECT * FROM setting WHERE id = ?")
      .bind(Number(res.meta?.last_row_id ?? 0))
      .first<SettingRow>())!;
    return { isNew: true, setting: this.toDTO(created) };
  }

  async delete(uid: number, params: { vault: string; path: string; pathHash?: string }): Promise<SettingDTO> {
    const vaultId = await this.vaultSvc.mustGetId(uid, params.vault);
    const ph = params.path ? encodeHash32(params.path) : params.pathHash || "";
    const existing = await this.env.DB.prepare(
      "SELECT * FROM setting WHERE uid = ? AND vault_id = ? AND path_hash = ? LIMIT 1"
    )
      .bind(uid, vaultId, ph)
      .first<SettingRow>();

    if (!existing) {
      return {
        id: 0,
        action: "delete",
        path: params.path,
        pathHash: ph,
        content: "",
        contentHash: "",
        ctime: 0,
        mtime: 0,
        lastTime: nowMilli(),
        updatedAt: nowTimex(),
        createdAt: nowTimex(),
      };
    }

    if (existing.action !== "delete") {
      const nowMs = nowMilli();
      const now = nowTimex();
      await this.env.DB.prepare(
        "UPDATE setting SET action = 'delete', rename = 0, updated_timestamp = ?, updated_at = ? WHERE id = ? AND uid = ?"
      )
        .bind(nowMs, now, existing.id, uid)
        .run();
      await this.syncLogSvc.log({
        uid,
        vaultId,
        type: "setting",
        action: "soft_delete",
        path: existing.path,
        pathHash: existing.path_hash,
        size: existing.size,
        ...this.client,
      });
    }

    const updated = (await this.env.DB.prepare("SELECT * FROM setting WHERE id = ?").bind(existing.id).first<SettingRow>())!;
    return this.toDTO(updated);
  }

  async rename(
    uid: number,
    params: { vault: string; oldPath: string; oldPathHash?: string; newPath: string; newPathHash?: string }
  ): Promise<{ oldSetting: SettingDTO; newSetting: SettingDTO }> {
    if (!validateSafeRelPath(params.newPath) || !validateSafeRelPath(params.oldPath)) {
      throw Codes.ErrorInvalidPath;
    }
    const vaultId = await this.vaultSvc.mustGetId(uid, params.vault);
    const oldPh = encodeHash32(params.oldPath);
    const newPh = encodeHash32(params.newPath);

    const oldRow = await this.env.DB.prepare(
      "SELECT * FROM setting WHERE uid = ? AND vault_id = ? AND path_hash = ? AND action != 'delete' LIMIT 1"
    )
      .bind(uid, vaultId, oldPh)
      .first<SettingRow>();
    if (!oldRow) throw Codes.ErrorSettingNotFound;

    const existTarget = await this.env.DB.prepare(
      "SELECT * FROM setting WHERE uid = ? AND vault_id = ? AND path_hash = ? LIMIT 1"
    )
      .bind(uid, vaultId, newPh)
      .first<SettingRow>();

    const nowMs = nowMilli();
    const now = nowTimex();
    const markOldDeleted = this.env.DB.prepare(
      "UPDATE setting SET action = 'delete', rename = 1, updated_timestamp = ?, updated_at = ? WHERE id = ? AND uid = ?"
    ).bind(nowMs, now, oldRow.id, uid);

    let newId: number;
    if (existTarget) {
      await this.env.DB.batch([
        markOldDeleted,
        this.env.DB.prepare(
          `UPDATE setting
           SET action = 'create', rename = 0, path = ?, path_hash = ?, content = ?, content_hash = ?, size = ?,
               ctime = ?, mtime = ?, updated_timestamp = ?, updated_at = ?
           WHERE id = ? AND uid = ?`
        ).bind(
          params.newPath,
          newPh,
          oldRow.content,
          oldRow.content_hash,
          oldRow.size,
          oldRow.ctime,
          oldRow.mtime,
          nowMs,
          now,
          existTarget.id,
          uid
        ),
      ]);
      newId = existTarget.id;
    } else {
      const results = await this.env.DB.batch([
        markOldDeleted,
        this.env.DB.prepare(
          `INSERT INTO setting
            (uid, vault_id, action, rename, path, path_hash, content, content_hash, size, ctime, mtime, updated_timestamp, created_at, updated_at)
           VALUES (?, ?, 'create', 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).bind(
          uid,
          vaultId,
          params.newPath,
          newPh,
          oldRow.content,
          oldRow.content_hash,
          oldRow.size,
          oldRow.ctime,
          oldRow.mtime,
          nowMs,
          now,
          now
        ),
      ]);
      newId = Number((results[1] as { meta?: { last_row_id?: number } })?.meta?.last_row_id ?? 0);
    }

    await this.syncLogSvc.log({
      uid,
      vaultId,
      type: "setting",
      action: "rename",
      changedFields: "path",
      path: params.newPath,
      pathHash: newPh,
      size: oldRow.size,
      ...this.client,
    });

    const [updatedOld, updatedNew] = await Promise.all([
      this.env.DB.prepare("SELECT * FROM setting WHERE id = ?").bind(oldRow.id).first<SettingRow>(),
      this.env.DB.prepare("SELECT * FROM setting WHERE id = ?").bind(newId).first<SettingRow>(),
    ]);
    return { oldSetting: this.toDTO(updatedOld!), newSetting: this.toDTO(updatedNew!) };
  }

  async clearByVault(uid: number, vault: string): Promise<void> {
    const vaultId = await this.vaultSvc.mustGetId(uid, vault);
    await this.env.DB.prepare("DELETE FROM setting WHERE uid = ? AND vault_id = ?")
      .bind(uid, vaultId)
      .run();
  }

  async list(
    uid: number,
    params: { vault: string; keyword?: string },
    page?: number,
    pageSize?: number
  ): Promise<ListResult<SettingDTO>> {
    const vaultId = await this.vaultSvc.mustGetId(uid, params.vault);
    const pager = normalizePager(page, pageSize, this.config.app.maxPageSize);
    const where: string[] = ["uid = ?", "vault_id = ?", "action != 'delete'"];
    const binds: unknown[] = [uid, vaultId];
    if (params.keyword?.trim()) {
      where.push("path LIKE ? ESCAPE '\\'");
      binds.push(`%${escapeSqlLike(params.keyword.trim())}%`);
    }
    const whereSql = where.join(" AND ");

    const cnt = await this.env.DB.prepare(`SELECT COUNT(*) AS cnt FROM setting WHERE ${whereSql}`)
      .bind(...binds)
      .first<{ cnt: number }>();
    const rows = await this.env.DB.prepare(
      `SELECT * FROM setting WHERE ${whereSql} ORDER BY updated_timestamp DESC LIMIT ? OFFSET ?`
    )
      .bind(...binds, pager.pageSize, pager.offset)
      .all<SettingRow>();

    return {
      list: (rows.results ?? []).map((r) => this.toDTO(r)),
      pager: { page: pager.page, pageSize: pager.pageSize, totalRows: cnt?.cnt ?? 0 },
    };
  }

  async sync(uid: number, vault: string, lastTime: number): Promise<SettingDTO[]> {
    const vaultId = await this.vaultSvc.mustGetId(uid, vault);
    const rows = await this.env.DB.prepare(
      "SELECT * FROM setting WHERE uid = ? AND vault_id = ? AND updated_timestamp > ? ORDER BY updated_timestamp DESC"
    )
      .bind(uid, vaultId, lastTime)
      .all<SettingRow>();
    return (rows.results ?? []).map((r) => this.toDTO(r));
  }
}
