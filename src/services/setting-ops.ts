import { Codes } from "../lib/code";
import { encodeHash32 } from "../lib/hash";
import { validateSafeRelPath } from "../lib/path";
import { formatTimex, nowMilli, nowTimex } from "../lib/time";
import type { SyncLogService } from "./sync-log-service";
import type { VaultService } from "./vault-service";
import type { ClientMeta, SettingDTO } from "./types";

export interface SettingRow {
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

export function toSettingDTO(r: SettingRow): SettingDTO {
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

/** 原子化执行设置文件重命名（DB.batch 保证旧路径标记删除与新路径写入一致） */
export async function renameSettingAtomic(deps: {
  db: D1Database;
  vaultSvc: VaultService;
  syncLogSvc: SyncLogService;
  client: ClientMeta;
  uid: number;
  vault: string;
  oldPath: string;
  newPath: string;
}): Promise<{ oldSetting: SettingDTO; newSetting: SettingDTO }> {
  const { db, vaultSvc, syncLogSvc, client, uid, vault, oldPath, newPath } = deps;
  if (!validateSafeRelPath(newPath) || !validateSafeRelPath(oldPath)) {
    throw Codes.ErrorInvalidPath;
  }
  const vaultId = await vaultSvc.mustGetId(uid, vault);
  const oldPh = encodeHash32(oldPath);
  const newPh = encodeHash32(newPath);

  const oldRow = await db
    .prepare(
      "SELECT * FROM setting WHERE uid = ? AND vault_id = ? AND path_hash = ? AND action != 'delete' LIMIT 1"
    )
    .bind(uid, vaultId, oldPh)
    .first<SettingRow>();
  if (!oldRow) throw Codes.ErrorSettingNotFound;

  const existTarget = await db
    .prepare("SELECT * FROM setting WHERE uid = ? AND vault_id = ? AND path_hash = ? LIMIT 1")
    .bind(uid, vaultId, newPh)
    .first<SettingRow>();

  const nowMs = nowMilli();
  const now = nowTimex();
  const markOldDeleted = db
    .prepare(
      "UPDATE setting SET action = 'delete', rename = 1, updated_timestamp = ?, updated_at = ? WHERE id = ? AND uid = ?"
    )
    .bind(nowMs, now, oldRow.id, uid);

  let newId: number;
  if (existTarget) {
    await db.batch([
      markOldDeleted,
      db
        .prepare(
          `UPDATE setting
           SET action = 'create', rename = 0, path = ?, path_hash = ?, content = ?, content_hash = ?, size = ?,
               ctime = ?, mtime = ?, updated_timestamp = ?, updated_at = ?
           WHERE id = ? AND uid = ?`
        )
        .bind(
          newPath,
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
    const results = await db.batch([
      markOldDeleted,
      db
        .prepare(
          `INSERT INTO setting
            (uid, vault_id, action, rename, path, path_hash, content, content_hash, size, ctime, mtime, updated_timestamp, created_at, updated_at)
           VALUES (?, ?, 'create', 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .bind(
          uid,
          vaultId,
          newPath,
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

  await syncLogSvc.log({
    uid,
    vaultId,
    type: "setting",
    action: "rename",
    changedFields: "path",
    path: newPath,
    pathHash: newPh,
    size: oldRow.size,
    ...client,
  });

  const [updatedOld, updatedNew] = await Promise.all([
    db.prepare("SELECT * FROM setting WHERE id = ?").bind(oldRow.id).first<SettingRow>(),
    db.prepare("SELECT * FROM setting WHERE id = ?").bind(newId).first<SettingRow>(),
  ]);
  return { oldSetting: toSettingDTO(updatedOld!), newSetting: toSettingDTO(updatedNew!) };
}
