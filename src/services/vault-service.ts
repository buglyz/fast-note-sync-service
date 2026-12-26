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
    const res = await this.env.DB.prepare(
      `INSERT INTO vault (uid, vault, note_count, note_size, file_count, file_size, is_deleted, created_at, updated_at)
       VALUES (?, ?, 0, 0, 0, 0, 0, ?, ?)`
    )
      .bind(uid, name, now, now)
      .run();

    const id = Number(res.meta?.last_row_id ?? 0);
    const created = await this.env.DB.prepare("SELECT * FROM vault WHERE id = ?")
      .bind(id)
      .first<VaultRow>();
    return this.toDTO(created!);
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

    // 清理关联的 R2 文件对象
    const files = await this.env.DB.prepare(
      "SELECT save_path FROM file WHERE uid = ? AND vault_id = ? AND save_path != ''"
    )
      .bind(uid, id)
      .all<{ save_path: string }>();
    for (const f of files.results ?? []) {
      await this.env.BUCKET.delete(f.save_path).catch(() => {});
    }

    await this.env.DB.batch([
      this.env.DB.prepare("DELETE FROM note_fts WHERE uid = ? AND vault_id = ?").bind(uid, id),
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

  /** 重建 FTS5 全文搜索索引 */
  async rebuildFtsIndex(uid: number, vaultId: number): Promise<number> {
    const existing = await this.getById(uid, vaultId);
    if (!existing) throw Codes.ErrorVaultNotFound;

    await this.env.DB.prepare("DELETE FROM note_fts WHERE uid = ? AND vault_id = ?")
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
            "INSERT INTO note_fts (note_id, uid, vault_id, path, content) VALUES (?, ?, ?, ?, ?)"
          ).bind(n.id, uid, vaultId, n.path, n.content)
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
        this.env.DB.prepare("DELETE FROM note_fts WHERE note_id = ? AND uid = ?").bind(itemId, uid),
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
        await this.env.BUCKET.delete(row.save_path).catch(() => {});
      }
      await this.env.DB.prepare("DELETE FROM file WHERE id = ? AND vault_id = ? AND uid = ?")
        .bind(itemId, vaultId, uid)
        .run();
      await this.refreshFileStats(uid, vaultId);
    }
  }
}
