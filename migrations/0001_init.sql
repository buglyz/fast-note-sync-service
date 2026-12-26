-- Cloudflare D1 (SQLite) 全量初始化表结构
-- 兼容原版 fast-note-sync-service 全部 18 张业务表，并为单库 D1 补充 uid 租户隔离列与索引

-- 1. 系统动态配置表（Cloudflare Workers 无磁盘 config.yaml，通过 D1 持久化管理端修改项）
CREATE TABLE IF NOT EXISTS system_config (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL DEFAULT '',
  updated_at TEXT
);

-- 2. 用户表
CREATE TABLE IF NOT EXISTS user (
  uid INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL DEFAULT '',
  username TEXT NOT NULL DEFAULT '',
  password TEXT NOT NULL DEFAULT '',
  salt TEXT NOT NULL DEFAULT '',
  token TEXT NOT NULL DEFAULT '',
  avatar TEXT NOT NULL DEFAULT '',
  is_deleted INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT,
  created_at TEXT,
  deleted_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_user_email ON user(email);
CREATE INDEX IF NOT EXISTS idx_user_username ON user(username);

-- 3. 认证令牌表
CREATE TABLE IF NOT EXISTS auth_token (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  uid INTEGER NOT NULL DEFAULT 0,
  token_string TEXT NOT NULL DEFAULT '',
  scope TEXT NOT NULL DEFAULT '',
  client_type TEXT NOT NULL DEFAULT '',
  bound_ip TEXT NOT NULL DEFAULT '',
  user_agent TEXT NOT NULL DEFAULT '',
  vaults TEXT NOT NULL DEFAULT '',
  status INTEGER NOT NULL DEFAULT 1,
  issue_type INTEGER NOT NULL DEFAULT 1,
  last_used_at TEXT,
  expired_at TEXT,
  created_at TEXT,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_auth_token_uid ON auth_token(uid);
CREATE INDEX IF NOT EXISTS idx_auth_token_token_string ON auth_token(token_string);

-- 4. 令牌访问日志表
CREATE TABLE IF NOT EXISTS auth_token_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  token_id INTEGER NOT NULL DEFAULT 0,
  uid INTEGER NOT NULL DEFAULT 0,
  protocol TEXT NOT NULL DEFAULT '',
  client TEXT NOT NULL DEFAULT '',
  client_name TEXT NOT NULL DEFAULT '',
  client_version TEXT NOT NULL DEFAULT '',
  ip TEXT NOT NULL DEFAULT '',
  ua TEXT NOT NULL DEFAULT '',
  status_code INTEGER NOT NULL DEFAULT 0,
  created_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_auth_token_log_token_id ON auth_token_log(token_id);
CREATE INDEX IF NOT EXISTS idx_auth_token_log_uid ON auth_token_log(uid);

-- 5. 笔记仓库表
CREATE TABLE IF NOT EXISTS vault (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  uid INTEGER NOT NULL DEFAULT 0,
  vault TEXT NOT NULL DEFAULT '',
  note_count INTEGER NOT NULL DEFAULT 0,
  note_size INTEGER NOT NULL DEFAULT 0,
  file_count INTEGER NOT NULL DEFAULT 0,
  file_size INTEGER NOT NULL DEFAULT 0,
  is_deleted INTEGER NOT NULL DEFAULT 0,
  created_at TEXT,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_vault_uid_name ON vault(uid, vault);

-- 6. 文件夹表
CREATE TABLE IF NOT EXISTS folder (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  uid INTEGER NOT NULL DEFAULT 0,
  vault_id INTEGER NOT NULL DEFAULT 0,
  action TEXT NOT NULL DEFAULT '',
  path TEXT NOT NULL DEFAULT '',
  path_hash TEXT NOT NULL DEFAULT '',
  level INTEGER NOT NULL DEFAULT 0,
  fid INTEGER NOT NULL DEFAULT 0,
  ctime INTEGER NOT NULL DEFAULT 0,
  mtime INTEGER NOT NULL DEFAULT 0,
  updated_timestamp INTEGER NOT NULL DEFAULT 0,
  created_at TEXT,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_folder_uid_vault_path ON folder(uid, vault_id, path);
CREATE INDEX IF NOT EXISTS idx_folder_uid_vault_path_hash ON folder(uid, vault_id, path_hash);
CREATE INDEX IF NOT EXISTS idx_folder_uid_vault_fid ON folder(uid, vault_id, fid, path);
CREATE INDEX IF NOT EXISTS idx_folder_uid_vault_ts ON folder(uid, vault_id, updated_timestamp DESC);

-- 7. 笔记表
CREATE TABLE IF NOT EXISTS note (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  uid INTEGER NOT NULL DEFAULT 0,
  vault_id INTEGER NOT NULL DEFAULT 0,
  action TEXT NOT NULL DEFAULT '',
  rename INTEGER NOT NULL DEFAULT 0,
  fid INTEGER NOT NULL DEFAULT 0,
  path TEXT NOT NULL DEFAULT '',
  path_hash TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL DEFAULT '',
  content_hash TEXT NOT NULL DEFAULT '',
  content_last_snapshot TEXT NOT NULL DEFAULT '',
  content_last_snapshot_hash TEXT NOT NULL DEFAULT '',
  version INTEGER NOT NULL DEFAULT 0,
  client_name TEXT NOT NULL DEFAULT '',
  client_type TEXT NOT NULL DEFAULT '',
  client_version TEXT NOT NULL DEFAULT '',
  size INTEGER NOT NULL DEFAULT 0,
  ctime INTEGER NOT NULL DEFAULT 0,
  mtime INTEGER NOT NULL DEFAULT 0,
  updated_timestamp INTEGER NOT NULL DEFAULT 0,
  created_at TEXT,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_note_uid_vault_path ON note(uid, vault_id, path);
CREATE INDEX IF NOT EXISTS idx_note_uid_vault_path_hash ON note(uid, vault_id, path_hash);
CREATE INDEX IF NOT EXISTS idx_note_uid_vault_ts ON note(uid, vault_id, updated_timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_note_uid_vault_action_rename ON note(uid, vault_id, action, rename DESC);
CREATE INDEX IF NOT EXISTS idx_note_uid_vault_action_fid ON note(uid, vault_id, action, fid DESC);

-- 7b. SQLite FTS5 全文搜索索引表（替代 Go 版 Bleve）
CREATE VIRTUAL TABLE IF NOT EXISTS note_fts USING fts5(
  note_id UNINDEXED,
  uid UNINDEXED,
  vault_id UNINDEXED,
  path,
  content,
  tokenize='unicode61'
);

-- 8. 笔记历史版本表
CREATE TABLE IF NOT EXISTS note_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  uid INTEGER NOT NULL DEFAULT 0,
  note_id INTEGER NOT NULL DEFAULT 0,
  vault_id INTEGER NOT NULL DEFAULT 0,
  path TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL DEFAULT '',
  content_hash TEXT NOT NULL DEFAULT '',
  diff_patch TEXT NOT NULL DEFAULT '',
  client_name TEXT NOT NULL DEFAULT '',
  client_type TEXT NOT NULL DEFAULT '',
  client_version TEXT NOT NULL DEFAULT '',
  version INTEGER NOT NULL DEFAULT 0,
  created_at TEXT,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_note_history_uid_note ON note_history(uid, note_id);
CREATE INDEX IF NOT EXISTS idx_note_history_version ON note_history(uid, note_id, version DESC);
CREATE INDEX IF NOT EXISTS idx_note_history_hash ON note_history(uid, note_id, content_hash);

-- 9. 笔记双链表
CREATE TABLE IF NOT EXISTS note_link (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  source_note_id INTEGER NOT NULL DEFAULT 0,
  target_path TEXT NOT NULL DEFAULT '',
  target_path_hash TEXT NOT NULL DEFAULT '',
  link_text TEXT NOT NULL DEFAULT '',
  is_embed INTEGER NOT NULL DEFAULT 0,
  vault_id INTEGER NOT NULL DEFAULT 0,
  uid INTEGER NOT NULL DEFAULT 0,
  created_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_note_link_source ON note_link(source_note_id);
CREATE INDEX IF NOT EXISTS idx_note_link_target ON note_link(target_path_hash, vault_id, uid);

-- 10. 附件文件表（save_path 存储 R2 Object Key）
CREATE TABLE IF NOT EXISTS file (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  uid INTEGER NOT NULL DEFAULT 0,
  vault_id INTEGER NOT NULL DEFAULT 0,
  action TEXT NOT NULL DEFAULT '',
  fid INTEGER NOT NULL DEFAULT 0,
  path TEXT NOT NULL DEFAULT '',
  path_hash TEXT NOT NULL DEFAULT '',
  content_hash TEXT NOT NULL DEFAULT '',
  save_path TEXT NOT NULL DEFAULT '',
  rename INTEGER NOT NULL DEFAULT 0,
  size INTEGER NOT NULL DEFAULT 0,
  ctime INTEGER NOT NULL DEFAULT 0,
  mtime INTEGER NOT NULL DEFAULT 0,
  updated_timestamp INTEGER NOT NULL DEFAULT 0,
  created_at TEXT,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_file_uid_vault_path ON file(uid, vault_id, path);
CREATE INDEX IF NOT EXISTS idx_file_uid_vault_path_hash ON file(uid, vault_id, path_hash);
CREATE INDEX IF NOT EXISTS idx_file_uid_vault_ts ON file(uid, vault_id, updated_timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_file_uid_vault_action_rename ON file(uid, vault_id, action, rename DESC);
CREATE INDEX IF NOT EXISTS idx_file_uid_vault_action_fid ON file(uid, vault_id, action, fid DESC);

-- 11. Obsidian 配置同步表
CREATE TABLE IF NOT EXISTS setting (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  uid INTEGER NOT NULL DEFAULT 0,
  vault_id INTEGER NOT NULL DEFAULT 0,
  action TEXT NOT NULL DEFAULT '',
  rename INTEGER NOT NULL DEFAULT 0,
  path TEXT NOT NULL DEFAULT '',
  path_hash TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL DEFAULT '',
  content_hash TEXT NOT NULL DEFAULT '',
  size INTEGER NOT NULL DEFAULT 0,
  ctime INTEGER NOT NULL DEFAULT 0,
  mtime INTEGER NOT NULL DEFAULT 0,
  updated_timestamp INTEGER NOT NULL DEFAULT 0,
  created_at TEXT,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_setting_uid_vault_path ON setting(uid, vault_id, path);
CREATE INDEX IF NOT EXISTS idx_setting_uid_vault_path_hash ON setting(uid, vault_id, path_hash);
CREATE INDEX IF NOT EXISTS idx_setting_uid_vault_ts ON setting(uid, vault_id, updated_timestamp DESC);

-- 12. 分享表
CREATE TABLE IF NOT EXISTS user_share (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  uid INTEGER NOT NULL DEFAULT 0,
  res_type TEXT NOT NULL DEFAULT '',
  res_id INTEGER NOT NULL DEFAULT 0,
  res TEXT NOT NULL DEFAULT '',
  status INTEGER NOT NULL DEFAULT 1,
  view_count INTEGER NOT NULL DEFAULT 0,
  last_viewed_at TEXT,
  expires_at TEXT,
  password TEXT NOT NULL DEFAULT '',
  short_link TEXT NOT NULL DEFAULT '',
  created_at TEXT,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_user_share_uid ON user_share(uid);
CREATE INDEX IF NOT EXISTS idx_user_share_res ON user_share(uid, res_type, res_id);

-- 13. 同步日志表
CREATE TABLE IF NOT EXISTS sync_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  uid INTEGER NOT NULL DEFAULT 0,
  vault_id INTEGER NOT NULL DEFAULT 0,
  type TEXT NOT NULL DEFAULT '',
  action TEXT NOT NULL DEFAULT '',
  changed_fields TEXT NOT NULL DEFAULT '',
  path TEXT NOT NULL DEFAULT '',
  path_hash TEXT NOT NULL DEFAULT '',
  size INTEGER NOT NULL DEFAULT 0,
  client_name TEXT NOT NULL DEFAULT '',
  client_type TEXT NOT NULL DEFAULT '',
  client_version TEXT NOT NULL DEFAULT '',
  status INTEGER NOT NULL DEFAULT 1,
  message TEXT NOT NULL DEFAULT '',
  created_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_sync_log_uid_created ON sync_log(uid, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sync_log_uid_type ON sync_log(uid, type, action);

-- 14. 云存储配置表
CREATE TABLE IF NOT EXISTS storage (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  uid INTEGER NOT NULL DEFAULT 0,
  type TEXT NOT NULL DEFAULT '',
  endpoint TEXT NOT NULL DEFAULT '',
  region TEXT NOT NULL DEFAULT '',
  account_id TEXT NOT NULL DEFAULT '',
  bucket_name TEXT NOT NULL DEFAULT '',
  access_key_id TEXT NOT NULL DEFAULT '',
  access_key_secret TEXT NOT NULL DEFAULT '',
  custom_path TEXT NOT NULL DEFAULT '',
  access_url_prefix TEXT NOT NULL DEFAULT '',
  user TEXT NOT NULL DEFAULT '',
  password TEXT NOT NULL DEFAULT '',
  is_enabled INTEGER NOT NULL DEFAULT 0,
  is_deleted INTEGER NOT NULL DEFAULT 0,
  created_at TEXT,
  updated_at TEXT,
  deleted_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_storage_uid ON storage(uid);

-- 15. 备份配置表
CREATE TABLE IF NOT EXISTS backup_config (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  uid INTEGER NOT NULL DEFAULT 0,
  vault_id INTEGER NOT NULL DEFAULT 0,
  type TEXT NOT NULL DEFAULT '',
  storage_ids TEXT NOT NULL DEFAULT '',
  is_enabled INTEGER NOT NULL DEFAULT 0,
  cron_strategy TEXT NOT NULL DEFAULT '',
  cron_expression TEXT NOT NULL DEFAULT '',
  include_vault_name INTEGER NOT NULL DEFAULT 0,
  retention_days INTEGER NOT NULL DEFAULT 10,
  last_run_time TEXT,
  next_run_time TEXT,
  last_status INTEGER NOT NULL DEFAULT 0,
  last_message TEXT NOT NULL DEFAULT '',
  password_mode INTEGER NOT NULL DEFAULT 0,
  password_value TEXT NOT NULL DEFAULT '',
  created_at TEXT,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_backup_config_uid ON backup_config(uid);
CREATE INDEX IF NOT EXISTS idx_backup_config_next_run ON backup_config(next_run_time);

-- 16. 备份历史表
CREATE TABLE IF NOT EXISTS backup_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  uid INTEGER NOT NULL DEFAULT 0,
  config_id INTEGER NOT NULL DEFAULT 0,
  storage_id INTEGER NOT NULL DEFAULT 0,
  type TEXT NOT NULL DEFAULT '',
  start_time TEXT,
  end_time TEXT,
  status INTEGER NOT NULL DEFAULT 0,
  file_size INTEGER NOT NULL DEFAULT 0,
  file_count INTEGER NOT NULL DEFAULT 0,
  message TEXT NOT NULL DEFAULT '',
  file_path TEXT NOT NULL DEFAULT '',
  password TEXT NOT NULL DEFAULT '',
  created_at TEXT,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_backup_history_uid ON backup_history(uid, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_backup_history_config ON backup_history(config_id);

-- 17. Git 同步配置表
CREATE TABLE IF NOT EXISTS git_sync_config (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  uid INTEGER NOT NULL DEFAULT 0,
  vault_id INTEGER NOT NULL DEFAULT 0,
  repo_url TEXT NOT NULL DEFAULT '',
  username TEXT NOT NULL DEFAULT '',
  password TEXT NOT NULL DEFAULT '',
  branch TEXT NOT NULL DEFAULT 'main',
  is_enabled INTEGER NOT NULL DEFAULT 0,
  delay INTEGER NOT NULL DEFAULT 0,
  retention_days INTEGER NOT NULL DEFAULT 7,
  last_sync_time TEXT,
  last_status INTEGER NOT NULL DEFAULT 0,
  last_message TEXT NOT NULL DEFAULT '',
  include_config INTEGER NOT NULL DEFAULT 0,
  config_sync_rules TEXT NOT NULL DEFAULT '',
  created_at TEXT,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_git_sync_config_uid ON git_sync_config(uid);

-- 18. Git 同步历史表
CREATE TABLE IF NOT EXISTS git_sync_history (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  uid INTEGER NOT NULL DEFAULT 0,
  config_id INTEGER NOT NULL DEFAULT 0,
  start_time TEXT,
  end_time TEXT,
  status INTEGER NOT NULL DEFAULT 0,
  message TEXT NOT NULL DEFAULT '',
  created_at TEXT,
  updated_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_git_sync_history_uid ON git_sync_history(uid, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_git_sync_history_config ON git_sync_history(config_id);

-- 19. 模式版本表
CREATE TABLE IF NOT EXISTS schema_version (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  version TEXT NOT NULL UNIQUE,
  description TEXT NOT NULL DEFAULT '',
  applied_at TEXT NOT NULL
);

INSERT OR IGNORE INTO schema_version (version, description, applied_at)
VALUES ('1.0.0-cf', 'Initial Cloudflare D1 schema compatible with fast-note-sync-service', datetime('now'));
