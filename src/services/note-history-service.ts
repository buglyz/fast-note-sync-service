import type { AppConfig, Env } from "../types/env";
import { Codes } from "../lib/code";
import { makeDiffPatchText } from "../lib/diff";
import { encodeHash32 } from "../lib/hash";
import { verifyVaultAccess } from "../lib/permission";
import { formatTimex, nowTimex } from "../lib/time";
import { VaultService } from "./vault-service";
import { normalizePager, type ListResult, type NoteDTO } from "./types";
import {
  restoreNoteFromHistoryRow,
  toNoteHistoryDTO,
  type NoteHistoryDTO,
  type NoteHistoryNoContentDTO,
  type NoteHistoryRow,
  type PreloadedSnapshotNote,
} from "./note-history-ops";

export type { NoteHistoryDTO, NoteHistoryNoContentDTO } from "./note-history-ops";

export class NoteHistoryService {
  private readonly vaultSvc: VaultService;

  constructor(
    private readonly env: Env,
    private readonly config: AppConfig
  ) {
    this.vaultSvc = new VaultService(env);
  }

  async get(uid: number, id: number, allowedVaults = ""): Promise<NoteHistoryDTO> {
    const row = await this.env.DB.prepare(
      `SELECT nh.*, v.vault AS vault_name
       FROM note_history nh
       LEFT JOIN vault v ON v.id = nh.vault_id AND v.uid = nh.uid
       WHERE nh.id = ? AND nh.uid = ?`
    )
      .bind(id, uid)
      .first<NoteHistoryRow & { vault_name?: string | null }>();
    if (!row) throw Codes.ErrorHistoryNotFound;
    if (allowedVaults && !verifyVaultAccess(allowedVaults, row.vault_name ?? "")) {
      throw Codes.ErrorAuthTokenScopeRestricted.withDetails(
        `Vault access restricted: ${row.vault_name ?? ""}`
      );
    }
    return toNoteHistoryDTO(row);
  }

  async getByNoteIdAndHash(
    uid: number,
    noteId: number,
    contentHash: string
  ): Promise<NoteHistoryDTO | null> {
    if (!contentHash) return null;
    const row = await this.env.DB.prepare(
      "SELECT * FROM note_history WHERE uid = ? AND note_id = ? AND content_hash = ? ORDER BY version DESC LIMIT 1"
    )
      .bind(uid, noteId, contentHash)
      .first<NoteHistoryRow>();
    return row ? toNoteHistoryDTO(row) : null;
  }

  async list(
    uid: number,
    params: { vault: string; path: string; pathHash?: string; isRecycle?: boolean },
    page?: number,
    pageSize?: number
  ): Promise<ListResult<NoteHistoryNoContentDTO>> {
    const vaultId = await this.vaultSvc.mustGetId(uid, params.vault);
    const ph = params.pathHash || encodeHash32(params.path);
    const actionFilter = params.isRecycle ? "action = 'delete'" : "action != 'delete'";

    const note = await this.env.DB.prepare(
      `SELECT id FROM note WHERE uid = ? AND vault_id = ? AND path_hash = ? AND ${actionFilter} LIMIT 1`
    )
      .bind(uid, vaultId, ph)
      .first<{ id: number }>();
    if (!note) throw Codes.ErrorNoteNotFound;

    const pager = normalizePager(page, pageSize, this.config.app.maxPageSize);
    const cnt = await this.env.DB.prepare(
      "SELECT COUNT(*) AS cnt FROM note_history WHERE uid = ? AND note_id = ?"
    )
      .bind(uid, note.id)
      .first<{ cnt: number }>();

    const rows = await this.env.DB.prepare(
      `SELECT id, note_id, vault_id, path, client_name, client_type, client_version, version, created_at
       FROM note_history WHERE uid = ? AND note_id = ? ORDER BY version DESC LIMIT ? OFFSET ?`
    )
      .bind(uid, note.id, pager.pageSize, pager.offset)
      .all<
        Pick<
          NoteHistoryRow,
          | "id"
          | "note_id"
          | "vault_id"
          | "path"
          | "client_name"
          | "client_type"
          | "client_version"
          | "version"
          | "created_at"
        >
      >();

    return {
      list: (rows.results ?? []).map((r) => ({
        id: r.id,
        noteId: r.note_id,
        vaultId: r.vault_id,
        path: r.path,
        clientName: r.client_name,
        clientType: r.client_type,
        clientVersion: r.client_version,
        version: r.version,
        createdAt: formatTimex(r.created_at),
      })),
      pager: {
        page: pager.page,
        pageSize: pager.pageSize,
        totalRows: cnt?.cnt ?? 0,
      },
    };
  }

  /** 生成并落库笔记快照历史版本，同时按 historyKeepVersions 裁剪最旧版本（支持传入已载入笔记免重复查库） */
  async saveSnapshotIfChanged(
    uid: number,
    noteId: number,
    preloaded?: PreloadedSnapshotNote
  ): Promise<number | null> {
    const note = preloaded
      ? {
          id: noteId,
          vault_id: preloaded.vaultId,
          path: preloaded.path,
          content: preloaded.content,
          content_hash: preloaded.contentHash,
          content_last_snapshot: preloaded.contentLastSnapshot,
          content_last_snapshot_hash: preloaded.contentLastSnapshotHash,
          client_name: preloaded.clientName,
          client_type: preloaded.clientType,
          client_version: preloaded.clientVersion,
          updated_at: preloaded.updatedAt,
        }
      : await this.env.DB.prepare(
          "SELECT id, vault_id, path, content, content_hash, content_last_snapshot, content_last_snapshot_hash, client_name, client_type, client_version, updated_at FROM note WHERE id = ? AND uid = ?"
        )
          .bind(noteId, uid)
          .first<{
            id: number;
            vault_id: number;
            path: string;
            content: string;
            content_hash: string;
            content_last_snapshot: string;
            content_last_snapshot_hash: string;
            client_name: string;
            client_type: string;
            client_version: string;
            updated_at: string | null;
          }>();

    if (!note || note.content === note.content_last_snapshot) return null;

    const patchText = makeDiffPatchText(note.content_last_snapshot, note.content);
    const latest = await this.env.DB.prepare(
      "SELECT COALESCE(MAX(version), 0) AS ver FROM note_history WHERE uid = ? AND note_id = ?"
    )
      .bind(uid, note.id)
      .first<{ ver: number }>();

    const nextVer = (latest?.ver ?? 0) + 1;
    const now = nowTimex();

    const stmts: D1PreparedStatement[] = [
      this.env.DB.prepare(
        `INSERT INTO note_history
          (uid, note_id, vault_id, path, content, content_hash, diff_patch, client_name, client_type, client_version, version, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).bind(
        uid,
        note.id,
        note.vault_id,
        note.path,
        note.content_last_snapshot,
        note.content_last_snapshot_hash,
        patchText,
        note.client_name,
        note.client_type,
        note.client_version,
        nextVer,
        note.updated_at || now,
        now
      ),
      this.env.DB.prepare(
        "UPDATE note SET content_last_snapshot = ?, content_last_snapshot_hash = ?, version = ? WHERE id = ? AND uid = ?"
      ).bind(note.content, note.content_hash, nextVer, note.id, uid),
    ];

    const keep = this.config.app.historyKeepVersions;
    if (keep > 0) {
      stmts.push(
        this.env.DB.prepare(
          `DELETE FROM note_history
           WHERE uid = ? AND note_id = ? AND id NOT IN (
             SELECT id FROM note_history WHERE uid = ? AND note_id = ? ORDER BY version DESC LIMIT ?
           )`
        ).bind(uid, note.id, uid, note.id, keep)
      );
    }

    await this.env.DB.batch(stmts);
    return nextVer;
  }

  async restoreFromHistory(
    uid: number,
    historyId: number,
    opts?: { expectedVault?: string; allowedVaults?: string }
  ): Promise<NoteDTO> {
    return restoreNoteFromHistoryRow({
      db: this.env.DB,
      vaultSvc: this.vaultSvc,
      uid,
      historyId,
      expectedVault: opts?.expectedVault,
      allowedVaults: opts?.allowedVaults,
      saveSnapshot: (u, n) => this.saveSnapshotIfChanged(u, n),
    });
  }
}
