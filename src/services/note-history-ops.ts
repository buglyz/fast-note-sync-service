import { Codes } from "../lib/code";
import { applyDiffPatchText, computeHistoryDiffs, type HistoryDiffItem } from "../lib/diff";
import { encodeHash32, utf8ByteLength } from "../lib/hash";
import { verifyVaultAccess } from "../lib/permission";
import { formatTimex, nowMilli, nowTimex } from "../lib/time";
import type { VaultService } from "./vault-service";
import type { NoteDTO } from "./types";

export interface NoteHistoryRow {
  id: number;
  uid: number;
  note_id: number;
  vault_id: number;
  path: string;
  content: string;
  content_hash: string;
  diff_patch: string;
  client_name: string;
  client_type: string;
  client_version: string;
  version: number;
  created_at: string | null;
  updated_at: string | null;
}

export interface NoteHistoryDTO {
  id: number;
  noteId: number;
  vaultId: number;
  path: string;
  diffs: HistoryDiffItem[];
  content: string;
  contentHash: string;
  clientName: string;
  clientType: string;
  clientVersion: string;
  version: number;
  createdAt: string | null;
}

export interface NoteHistoryNoContentDTO {
  id: number;
  noteId: number;
  vaultId: number;
  path: string;
  clientName: string;
  clientType: string;
  clientVersion: string;
  version: number;
  createdAt: string | null;
}

export interface PreloadedSnapshotNote {
  vaultId: number;
  path: string;
  content: string;
  contentHash: string;
  contentLastSnapshot: string;
  contentLastSnapshotHash: string;
  clientName: string;
  clientType: string;
  clientVersion: string;
  updatedAt: string | null;
  currentVersion?: number;
}

export function toNoteHistoryDTO(row: NoteHistoryRow): NoteHistoryDTO {
  return {
    id: row.id,
    noteId: row.note_id,
    vaultId: row.vault_id,
    path: row.path,
    diffs: computeHistoryDiffs(row.content, row.diff_patch),
    content: row.content,
    contentHash: row.content_hash,
    clientName: row.client_name,
    clientType: row.client_type,
    clientVersion: row.client_version,
    version: row.version,
    createdAt: formatTimex(row.created_at),
  };
}

/** 校验归属并从历史快照恢复指定笔记，同时同步 FTS5、快照与 Vault 统计 */
export async function restoreNoteFromHistoryRow(params: {
  db: D1Database;
  vaultSvc: VaultService;
  uid: number;
  historyId: number;
  expectedVault?: string;
  allowedVaults?: string;
  saveSnapshot: (uid: number, noteId: number) => Promise<number | null>;
}): Promise<NoteDTO> {
  const { db, vaultSvc, uid, historyId, expectedVault, allowedVaults, saveSnapshot } = params;
  const history = await db
    .prepare(
      `SELECT nh.*, v.vault AS vault_name
       FROM note_history nh
       LEFT JOIN vault v ON v.id = nh.vault_id AND v.uid = nh.uid
       WHERE nh.id = ? AND nh.uid = ?`
    )
    .bind(historyId, uid)
    .first<NoteHistoryRow & { vault_name?: string | null }>();
  if (!history) throw Codes.ErrorHistoryNotFound;

  const actualVault = history.vault_name ?? "";
  if (allowedVaults && !verifyVaultAccess(allowedVaults, actualVault)) {
    throw Codes.ErrorAuthTokenScopeRestricted.withDetails(
      `Vault access restricted: ${actualVault}`
    );
  }
  if (expectedVault && actualVault && expectedVault !== actualVault) {
    throw Codes.ErrorHistoryNotFound;
  }

  const note = await db
    .prepare("SELECT id, vault_id, path FROM note WHERE id = ? AND uid = ?")
    .bind(history.note_id, uid)
    .first<{ id: number; vault_id: number; path: string }>();
  if (!note) throw Codes.ErrorNoteNotFound;

  const restoredContent = applyDiffPatchText(history.content, history.diff_patch);
  const restoredHash = encodeHash32(restoredContent);
  const size = utf8ByteLength(restoredContent);
  const nowMs = nowMilli();
  const now = nowTimex();

  await db.batch([
    db
      .prepare(
        `UPDATE note
         SET content = ?, content_hash = ?, size = ?, mtime = ?, action = 'modify', rename = 0, version = version + 1, updated_timestamp = ?, updated_at = ?
         WHERE id = ? AND uid = ?`
      )
      .bind(restoredContent, restoredHash, size, nowMs, nowMs, now, note.id, uid),
    db.prepare("DELETE FROM note_fts WHERE rowid = ?").bind(note.id),
    db
      .prepare(
        "INSERT INTO note_fts (rowid, note_id, uid, vault_id, path, content) VALUES (?, ?, ?, ?, ?, ?)"
      )
      .bind(note.id, note.id, uid, note.vault_id, note.path, restoredContent),
  ]);

  await saveSnapshot(uid, note.id);
  await vaultSvc.refreshNoteStats(uid, note.vault_id);

  const updated = (await db
    .prepare("SELECT * FROM note WHERE id = ? AND uid = ?")
    .bind(note.id, uid)
    .first<{
      id: number;
      action: string;
      path: string;
      path_hash: string;
      content: string;
      content_hash: string;
      version: number;
      ctime: number;
      mtime: number;
      size: number;
      client_name: string;
      client_type: string;
      client_version: string;
      updated_timestamp: number;
      updated_at: string | null;
      created_at: string | null;
    }>())!;

  return {
    id: updated.id,
    action: updated.action,
    path: updated.path,
    pathHash: updated.path_hash,
    content: updated.content,
    contentHash: updated.content_hash,
    version: updated.version,
    ctime: updated.ctime,
    mtime: updated.mtime,
    size: updated.size,
    clientName: updated.client_name,
    clientType: updated.client_type,
    clientVersion: updated.client_version,
    lastTime: updated.updated_timestamp,
    updatedAt: formatTimex(updated.updated_at),
    createdAt: formatTimex(updated.created_at),
  };
}
