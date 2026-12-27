-- 增量性能索引、活跃唯一性约束与 FTS5 rowid 对齐迁移
-- 注意：若线上存量库曾因并发写入产生过重名活跃用户或重名活跃仓库，请先排查去重后再应用本迁移：
--   SELECT username, COUNT(*) FROM user WHERE is_deleted = 0 GROUP BY username HAVING COUNT(*) > 1;
--   SELECT LOWER(email), COUNT(*) FROM user WHERE is_deleted = 0 GROUP BY LOWER(email) HAVING COUNT(*) > 1;
--   SELECT uid, vault, COUNT(*) FROM vault WHERE is_deleted = 0 GROUP BY uid, vault HAVING COUNT(*) > 1;

-- 1. 附件引用计数与定时留存清理复合索引（H18）
CREATE INDEX IF NOT EXISTS idx_file_uid_save_path ON file(uid, save_path);
CREATE INDEX IF NOT EXISTS idx_note_action_ts ON note(action, updated_timestamp);
CREATE INDEX IF NOT EXISTS idx_file_action_ts ON file(action, updated_timestamp);
CREATE INDEX IF NOT EXISTS idx_sync_log_created ON sync_log(created_at);
CREATE INDEX IF NOT EXISTS idx_auth_token_log_created ON auth_token_log(created_at);
CREATE INDEX IF NOT EXISTS idx_backup_history_created ON backup_history(created_at);
CREATE INDEX IF NOT EXISTS idx_git_sync_history_created ON git_sync_history(created_at);

-- 2. 活跃用户与活跃笔记库条件唯一索引，阻断并发注册/建库产生重复行（M2）
CREATE UNIQUE INDEX IF NOT EXISTS uidx_user_username_active
  ON user(username) WHERE is_deleted = 0;
CREATE UNIQUE INDEX IF NOT EXISTS uidx_user_email_active
  ON user(LOWER(email)) WHERE is_deleted = 0;
CREATE UNIQUE INDEX IF NOT EXISTS uidx_vault_uid_name_active
  ON vault(uid, vault) WHERE is_deleted = 0;

-- 3. 一次性重建 note_fts 使 rowid = note.id，确保删除走 O(log N) 主键定位且全文检索生效（H17）
DELETE FROM note_fts;
INSERT INTO note_fts (rowid, note_id, uid, vault_id, path, content)
SELECT id, id, uid, vault_id, path, content
FROM note
WHERE action != 'delete';

INSERT OR IGNORE INTO schema_version (version, description, applied_at)
VALUES ('1.1.0-cf', 'Optimization indexes, active uniqueness constraints, and rowid-aligned note_fts', datetime('now'));
