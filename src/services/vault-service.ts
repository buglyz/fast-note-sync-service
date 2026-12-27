import type { Env } from "../types/env";
import { Codes } from "../lib/code";
import { validateVaultName } from "../lib/path";
import { formatTimex, nowTimex } from "../lib/time";
import type { VaultDTO } from "./types";

interface VaultRow {
  id: number;
  uid: number;
  vault: string;
  note_count: number;
  note_size: number;
  file_count: number;
  file_size: number;
  is_deleted: number;
  created_at: string | null;
  updated_at: string | null;
}

export class VaultService {
  constructor(private readonly env: Env) {}

  private toDTO(r: VaultRow): VaultDTO {
    return {
      id: r.id,
      vault: r.vault,
      noteCount: r.note_count,
      noteSize: r.note_size,
      fileCount: r.file_count,
      fileSize: r.file_size,
      size: r.note_size + r.file_size,
      createdAt: formatTimex(r.created_at) ?? "",
      updatedAt: formatTimex(r.updated_at) ?? "",
    };
  }

  async list(uid: number, allowedVaults = ""): Promise<VaultDTO[]> {
    const rows = await this.env.DB.prepare(
      "SELECT * FROM vault WHERE uid = ? AND is_deleted = 0 ORDER BY id ASC"
    )
      .bind(uid)
      .all<VaultRow>();
    const list = (rows.results ?? []).map((r) => this.toDTO(r));
    if (!allowedVaults) return list;
    const allowed = new Set(allowedVaults.split(",").map((s) => s.trim()).filter(Boolean));
    return list.filter((v) => allowed.has(v.vault));
  }

  async getById(uid: number, id: number): Promise<VaultDTO | null> {
    const row = await this.env.DB.prepare(
      "SELECT * FROM vault WHERE id = ? AND uid = ? AND is_deleted = 0"
    )
      .bind(id, uid)
      .first<VaultRow>();
    return row ? this.toDTO(row) : null;
  }

  async getByName(uid: number, name: string): Promise<VaultDTO | null> {
    const row = await this.env.DB.prepare(
      "SELECT * FROM vault WHERE uid = ? AND vault = ? AND is_deleted = 0"
    )
      .bind(uid, name)
      .first<VaultRow>();
    return row ? this.toDTO(row) : null;
  }

  async mustGetId(uid: number, name: string): Promise<number> {
    const v = await this.getByName(uid, name);
    if (!v) throw Codes.ErrorVaultNotFound;
    return v.id;
  }

  async getOrCreate(uid: number, name: string): Promise<VaultDTO> {
    if (!validateVaultName(name)) {
      throw Codes.ErrorInvalidPath;
    }
    const existing = await this.getByName(uid, name);
    if (existing) return existing;

    const now = nowTimex();
    try {
      const res = await this.env.DB.prepare(
        `INSERT INTO vault (uid, vault, note_count, note_size, file_count, file_size, is_deleted, created_at, updated_at)
         VALUES (?, ?, 0, 0, 0, 0, 0, ?, ?)`
      )
        .bind(uid, name, now, now)
        .run();

      const id = Number(res.meta?.last_row_id ?? 0);
      return {
        id,
        vault: name,
        noteCount: 0,
        noteSize: 0,
        fileCount: 0,
        fileSize: 0,
        size: 0,
        createdAt: now,
        updatedAt: now,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/UNIQUE/i.test(msg)) {
        const raced = await this.getByName(uid, name);
        if (raced) return raced;
      }
      throw err;
    }
  }

  async createOrUpdate(uid: number, params: { id?: number; vault: string }): Promise<VaultDTO> {
    if (!validateVaultName(params.vault)) {
      throw Codes.ErrorInvalidPath;
    }
    const now = nowTimex();

    if (params.id && params.id > 0) {
      const existing = await this.getById(uid, params.id);
      if (!existing) throw Codes.ErrorVaultNotFound;
      const dup = await this.env.DB.prepare(
        "SELECT id FROM vault WHERE uid = ? AND vault = ? AND id != ? AND is_deleted = 0"
      )
        .bind(uid, params.vault, params.id)
        .first<{ id: number }>();
      if (dup) throw Codes.ErrorVaultExist;

      await this.env.DB.prepare("UPDATE vault SET vault = ?, updated_at = ? WHERE id = ? AND uid = ?")
        .bind(params.vault, now, params.id, uid)
        .run();
      return (await this.getById(uid, params.id))!;
    }

    const dup = await this.getByName(uid, params.vault);
    if (dup) throw Codes.ErrorVaultExist;

    return this.getOrCreate(uid, params.vault);
  }

  async delete(uid: number, id: number): Promise<void> {
    const existing = await this.getById(uid, id);
    if (!existing) throw Codes.ErrorVaultNotFound;

    // 批量清理关联的 R2 文件对象（每次最多 500 个，消除逐条 delete 子请求放大）
    const files = await this.env.DB.prepare(
      "SELECT DISTINCT save_path FROM file WHERE uid = ? AND vault_id = ? AND save_path != ''"
    )
      .bind(uid, id)
      .all<{ save_path: string }>();
    const r2Keys = (files.results ?? []).map((f) => f.save_path).filter(Boolean);
    for (let i = 0; i < r2Keys.length; i += 500) {
      await this.env.BUCKET.delete(r2Keys.slice(i, i + 500)).catch(() => {});
    }

    await this.env.DB.batch([
      this.env.DB.prepare(
        "DELETE FROM note_fts WHERE rowid IN (SELECT id FROM note WHERE uid = ? AND vault_id = ?)"
      ).bind(uid, id),
      this.env.DB.prepare("DELETE FROM note_link WHERE uid = ? AND vault_id = ?").bind(uid, id),
      this.env.DB.prepare("DELETE FROM note_history WHERE uid = ? AND vault_id = ?").bind(uid, id),
      this.env.DB.prepare("DELETE FROM note WHERE uid = ? AND vault_id = ?").bind(uid, id),
      this.env.DB.prepare("DELETE FROM file WHERE uid = ? AND vault_id = ?").bind(uid, id),
      this.env.DB.prepare("DELETE FROM folder WHERE uid = ? AND vault_id = ?").bind(uid, id),
      this.env.DB.prepare("DELETE FROM setting WHERE uid = ? AND vault_id = ?").bind(uid, id),
      this.env.DB.prepare("UPDATE vault SET is_deleted = 1, updated_at = ? WHERE id = ? AND uid = ?").bind(
        nowTimex(),
        id,
        uid
      ),
    ]);
  }

  /** 增量更新笔记库笔记计数与体积，消除单篇写入触发全表 COUNT/SUM */
  async adjustNoteStats(
    uid: number,
    vaultId: number,
    countDelta: number,
    sizeDelta: number
  ): Promise<void> {
    if (countDelta === 0 && sizeDelta === 0) return;
    await this.env.DB.prepare(
      `UPDATE vault
       SET note_count = MAX(0, note_count + ?), note_size = MAX(0, note_size + ?), updated_at = ?
       WHERE id = ? AND uid = ?`
    )
      .bind(countDelta, sizeDelta, nowTimex(), vaultId, uid)
      .run();
  }

  /** 增量更新笔记库附件计数与体积 */
  async adjustFileStats(
    uid: number,
    vaultId: number,
    countDelta: number,
    sizeDelta: number
  ): Promise<void> {
    if (countDelta === 0 && sizeDelta === 0) return;
    await this.env.DB.prepare(
      `UPDATE vault
       SET file_count = MAX(0, file_count + ?), file_size = MAX(0, file_size + ?), updated_at = ?
       WHERE id = ? AND uid = ?`
    )
      .bind(countDelta, sizeDelta, nowTimex(), vaultId, uid)
      .run();
  }

  async refreshNoteStats(uid: number, vaultId: number): Promise<void> {
    const row = await this.env.DB.prepare(
      "SELECT COUNT(*) AS cnt, COALESCE(SUM(size), 0) AS total FROM note WHERE uid = ? AND vault_id = ? AND action != 'delete'"
    )
      .bind(uid, vaultId)
      .first<{ cnt: number; total: number }>();
    await this.env.DB.prepare(
      "UPDATE vault SET note_count = ?, note_size = ?, updated_at = ? WHERE id = ? AND uid = ?"
    )
      .bind(row?.cnt ?? 0, row?.total ?? 0, nowTimex(), vaultId, uid)
      .run();
  }

  async refreshFileStats(uid: number, vaultId: number): Promise<void> {
    const row = await this.env.DB.prepare(
      "SELECT COUNT(*) AS cnt, COALESCE(SUM(size), 0) AS total FROM file WHERE uid = ? AND vault_id = ? AND action != 'delete'"
    )
      .bind(uid, vaultId)
      .first<{ cnt: number; total: number }>();
    await this.env.DB.prepare(
      "UPDATE vault SET file_count = ?, file_size = ?, updated_at = ? WHERE id = ? AND uid = ?"
    )
      .bind(row?.cnt ?? 0, row?.total ?? 0, nowTimex(), vaultId, uid)
      .run();
  }

  /** 重建 FTS5 全文搜索索引（严格对齐 rowid = note.id） */
  async rebuildFtsIndex(uid: number, vaultId: number): Promise<number> {
    const existing = await this.getById(uid, vaultId);
    if (!existing) throw Codes.ErrorVaultNotFound;

    await this.env.DB.prepare(
      "DELETE FROM note_fts WHERE rowid IN (SELECT id FROM note WHERE uid = ? AND vault_id = ?)"
    )
      .bind(uid, vaultId)
      .run();

    const notes = await this.env.DB.prepare(
      "SELECT id, path, content FROM note WHERE uid = ? AND vault_id = ? AND action != 'delete'"
    )
      .bind(uid, vaultId)
      .all<{ id: number; path: string; content: string }>();

    const rows = notes.results ?? [];
    const chunkSize = 50;
    for (let i = 0; i < rows.length; i += chunkSize) {
      const slice = rows.slice(i, i + chunkSize);
      await this.env.DB.batch(
        slice.map((n) =>
          this.env.DB.prepare(
            "INSERT INTO note_fts (rowid, note_id, uid, vault_id, path, content) VALUES (?, ?, ?, ?, ?, ?)"
          ).bind(n.id, n.id, uid, vaultId, n.path, n.content)
        )
      );
    }
    return rows.length;
  }

  /** 强制物理删除单条笔记或附件记录 */
  async forceDeleteItem(uid: number, vaultId: number, type: "note" | "file", itemId: number): Promise<void> {
    const existing = await this.getById(uid, vaultId);
    if (!existing) throw Codes.ErrorVaultNotFound;

    if (type === "note") {
      await this.env.DB.batch([
        this.env.DB.prepare("DELETE FROM note_fts WHERE rowid = ?").bind(itemId),
        this.env.DB.prepare("DELETE FROM note_link WHERE source_note_id = ? AND uid = ?").bind(itemId, uid),
        this.env.DB.prepare("DELETE FROM note_history WHERE note_id = ? AND uid = ?").bind(itemId, uid),
        this.env.DB.prepare("DELETE FROM note WHERE id = ? AND vault_id = ? AND uid = ?").bind(itemId, vaultId, uid),
      ]);
      await this.refreshNoteStats(uid, vaultId);
    } else {
      const row = await this.env.DB.prepare(
        "SELECT save_path FROM file WHERE id = ? AND vault_id = ? AND uid = ?"
      )
        .bind(itemId, vaultId, uid)
        .first<{ save_path: string }>();
      if (row?.save_path) {
        const otherRef = await this.env.DB.prepare(
          "SELECT id FROM file WHERE uid = ? AND save_path = ? AND id != ? LIMIT 1"
        )
          .bind(uid, row.save_path, itemId)
          .first<{ id: number }>();
        if (!otherRef) {
          await this.env.BUCKET.delete(row.save_path).catch(() => {});
        }
      }
      await this.env.DB.prepare("DELETE FROM file WHERE id = ? AND vault_id = ? AND uid = ?")
        .bind(itemId, vaultId, uid)
        .run();
      await this.refreshFileStats(uid, vaultId);
    }
  }
}
