# Fast Note Sync Service (Cloudflare Workers TypeScript Edition)

基于 **TypeScript + Hono + Cloudflare Workers + D1 + R2 + Durable Objects** 重写的 [fast-note-sync-service](https://github.com/buglyz/fast-note-sync-service)，兼容原版 **Obsidian Fast Note Sync** 插件与 WebGUI 管理后台 / 分享页，并已完成桌面端与手机端排版适配。

## 目录

- [核心架构映射](#核心架构映射)
- [核心特性](#核心特性)
- [快速部署](#快速部署)
  - [方式一：绑定 GitHub 自动构建（Workers Builds，推荐）](#方式一绑定-github-自动构建workers-builds推荐)
  - [方式二：本地 Wrangler 部署](#方式二本地-wrangler-部署)
- [数据库迁移与存量升级](#数据库迁移与存量升级)
- [环境变量与密钥配置](#环境变量与密钥配置)
- [动态版本显示机制](#动态版本显示机制)
- [对接 Obsidian 插件与 MCP Server](#对接-obsidian-插件与-mcp-server)
- [项目结构](#项目结构)
- [开发验证与 CI](#开发验证与-ci)

---

## 核心架构映射

| 原 Go 服务端能力 | Cloudflare Workers 实现 |
| :--- | :--- |
| Gin HTTP 路由 & 中间件 | **Hono** + 3D-RBAC (`p: c: f:`) / WebGUI 鉴权 / Share Token 鉴权 |
| `gws` WebSocket 实时同步 | **Durable Objects (`SyncHubDO`)** + WebSocket Hibernation API |
| `proto.v1` Protobuf 二进制协议 | 零 `eval`、零依赖 Proto3 Wire 编解码器（兼容 `sync.proto`、`pb` 前缀与 `pv=2` 流水线窗口） |
| SQLite / GORM / Bleve 全文搜索 | **Cloudflare D1**（18 张兼容表 + `system_config` + `schema_version` + SQLite FTS5） |
| 本地磁盘附件存储与分片缓存 | **Cloudflare R2**（不可变 UUID Key、单片直写、`FixedLengthStream` 流式合并、Range 下载） |
| 预编译前端 WebGUI & 分享页 | **Workers Static Assets**（`public/` 动态注入 `API_URL`，适配桌面端与手机端） |
| 原生 MCP Server | StreamableHTTP (`/api/mcp`) + Legacy SSE (`/api/mcp/sse`)，内置 26 个工具 |
| 云存储备份 & Git 同步 | WebCrypto AWS SigV4 (S3 / R2 / OSS / MinIO) + WebDAV + `fflate` ZIP + GitHub REST API 原子提交 |
| 后台定时任务 | **`SyncHubDO` `alarm()`**（按需精准调度计划备份、Git 防抖自动同步与每日留存清理，零 Cron Trigger 占用） |

## 核心特性

- **实时多端同步**：支持 JSON 与 Protobuf v2 流水线窗口、冲突合并、历史版本、回收站、文件夹递归重命名及同步日志追溯。
- **Git 自动同步**：支持 `configSyncRules` 路径过滤与变更后按 `delay` 自动防抖提交，兼容空仓库初始化与远端删除同步。
- **安全与多租户隔离**：WS 分批同步缓存按 `uid:traceId:context:typeName` 隔离，HTTP / MCP / WS 全链路校验 RBAC 与 `vaults` 白名单；支持密码重置/删号全端吊销踢线；附件与分享响应启用私有缓存、Active Content 沙箱与 `nosniff`；出站请求包含 SSRF/超时校验，正则与 Glob 匹配包含 ReDoS 防护。
- **动态版本展示**：部署后在 WebGUI 看板、系统设置、`/api/version`、`/api/health`、`X-App-Version`、WS 握手与 MCP `serverInfo` 中自动透出真实 Git Commit 短哈希与部署时间。
- **移动端适配**：全站通用表格支持横向滚动且表头不竖排折行，用户管理提供手机端独立卡片视图，长标题自动截断。
- **零侵入本地开发**：`wrangler dev` 不会改写受版本控制的构建信息文件，测试与 CI 均通过隔离临时 D1 状态验证。

---

## 快速部署

### 前置依赖

- Node.js `>= 22`
- pnpm `10.x`
- Cloudflare 账号（含 Workers、D1、R2 与 Durable Objects 权限）

先准备 Cloudflare 存储资源：

```bash
# 安装依赖
pnpm install

# 创建 D1 数据库
npx wrangler d1 create fast-note-sync-db

# 创建 R2 存储桶
npx wrangler r2 bucket create fast-note-sync-bucket
```

将返回的 `database_id` 填入 [wrangler.toml](wrangler.toml) 的 `[[d1_databases]]` 段落，然后执行首次数据库迁移与生产密钥设置：

```bash
# 执行远端 D1 迁移
pnpm db:migrate:remote

# 配置生产密钥（强烈推荐）
npx wrangler secret put AUTH_TOKEN_KEY
npx wrangler secret put SHARE_TOKEN_KEY
npx wrangler secret put MACHINE_ID
```

### 方式一：绑定 GitHub 自动构建（Workers Builds，推荐）

1. 在 Cloudflare Dashboard 打开目标 Worker，绑定本 GitHub 仓库的 `main` 分支。
2. 构建配置保持默认即可（[wrangler.toml](wrangler.toml) 中的 `[build]` 会自动执行 `node scripts/gen-build-info.mjs` 注入 Git Commit 与分支信息）。
3. 每次推送到 `main` 后，Workers Builds 会自动构建并发布新版本，WebGUI「版本信息」卡片自动更新为 `2.5.0-cf (<short-sha>)` 并附带 Commit 跳转链接。

### 方式二：本地 Wrangler 部署

```bash
# 可选：复制本地环境变量模板用于 wrangler dev
cp .dev.vars.example .dev.vars

# 本地执行 D1 迁移并启动开发服务
pnpm db:migrate:local
pnpm dev

# 部署至 Cloudflare Workers
pnpm deploy
```

> **提示**：自动备份、Git 防抖同步与每日留存清理默认由 `SyncHubDO` 的 Durable Object `alarm()` 按需精准调度，不占用 Cron Trigger 配额。若需要额外的定时兜底，可取消 [wrangler.toml](wrangler.toml) 中 `[triggers]` 的注释（Workers Free 全账号上限 5 个 Cron Trigger）。

---

## 数据库迁移与存量升级

仓库 `migrations/` 目录包含以下迁移脚本：

| 文件 | 说明 |
| :--- | :--- |
| [migrations/0001_init.sql](migrations/0001_init.sql) | 初始化全部业务表、`system_config`、`schema_version` 与 `note_fts` 全文索引表 |
| [migrations/0002_optimization_indexes.sql](migrations/0002_optimization_indexes.sql) | 补充 7 个高频查询/留存清理索引、3 个活跃记录条件唯一索引，并按 `rowid = note.id` 重建对齐 `note_fts`（标记 `1.1.0-cf`） |

> **升级注意**：Workers Builds 不会自动执行 D1 DDL 迁移。从旧版本升级到包含 `0002_optimization_indexes.sql` 的版本前，建议先确认线上无重名活跃用户/邮箱/仓库，并记录 Time Travel 基线书签：

```bash
# 检查是否存在违反唯一索引的重复活跃记录（结果应全为空）
npx wrangler d1 execute fast-note-sync-db --remote --command "SELECT username, COUNT(*) FROM user WHERE is_deleted = 0 GROUP BY username HAVING COUNT(*) > 1; SELECT LOWER(email), COUNT(*) FROM user WHERE is_deleted = 0 GROUP BY LOWER(email) HAVING COUNT(*) > 1; SELECT uid, vault, COUNT(*) FROM vault WHERE is_deleted = 0 GROUP BY uid, vault HAVING COUNT(*) > 1;"

# 记录当前 Time Travel 回滚书签
npx wrangler d1 time-travel info fast-note-sync-db --json

# 应用远端增量迁移
pnpm db:migrate:remote
```

---

## 环境变量与密钥配置

### 敏感密钥（使用 `wrangler secret put` 配置）

| 变量名 | 说明 |
| :--- | :--- |
| `AUTH_TOKEN_KEY` | 用户认证 Token 签名密钥；未设置时会在首次请求原子生成 32 字节随机值并持久化至 D1 `system_config`，生产环境建议显式配置 |
| `SHARE_TOKEN_KEY` | 分享链接 Token 签名密钥；未设置时同上自动生成并持久化 |
| `MACHINE_ID` | 实例唯一标识 |

### 普通配置（在 [wrangler.toml](wrangler.toml) 的 `[vars]` 中配置）

| 变量名 | 默认值 | 说明 |
| :--- | :--- | :--- |
| `RUN_MODE` | `"release"` | 运行模式（`release` 下会自动脱敏未知内部异常细节） |
| `TOKEN_EXPIRY` | `"365d"` | 同步 API Token 有效期 |
| `SHARE_TOKEN_EXPIRY` | `"30d"` | 分享 Token 有效期 |
| `WEBGUI_LOGIN_TOKEN_EXPIRY` | `"7d"` | WebGUI 登录 Token 有效期 |
| `WEBGUI_LOGIN_TOKEN_BIND_IP` | `"false"` | WebGUI 登录 Token 是否绑定客户端 IP |
| `REGISTER_IS_ENABLE` | `"true"` | 是否允许公开注册（注册首个账号并设为管理员后建议在后台关闭） |
| `PASSWORD_LOGIN_IS_ENABLE` | `"true"` | 是否允许账号密码登录 |
| `ADMIN_UID` | `"0"` | 管理员 UID（`0` 表示尚未初始化，首个用户在后台完成初始化后写入动态配置） |
| `SOFT_DELETE_RETENTION_TIME` | `"90d"` | 回收站软删除数据保留时长 |
| `SYNC_LOG_RETENTION_TIME` | `"30d"` | 同步日志保留时长 |
| `HISTORY_KEEP_VERSIONS` | `"100"` | 单篇笔记保留的历史版本数量上限 |
| `FILE_CHUNK_SIZE` | `"512KB"` | 附件分片大小 |
| `SYNC_UP_CHUNK_NUM` / `SYNC_DOWN_CHUNK_NUM` | `"100"` / `"200"` | 上行 / 下行单批同步分批数量 |
| `PIPELINE_WINDOW_UP` / `PIPELINE_WINDOW_DOWN` | `"8"` / `"4"` | Protobuf v2 上行 / 下行流水线窗口大小（最大钳制为 `32`） |
| `EXT_API_URL` / `SHARE_BASE_URL` | `""` | 外部访问 API / 分享基础地址（留空使用当前请求域名） |
| `CORS_ALLOWED_ORIGINS` | `""` | 逗号分隔的允许跨域源白名单（为空时使用 `*` 且不开启 Credentials） |
| `SHORT_LINK_BASE_URL` / `API_KEY` / `PASSWORD` / `CLOAKING` | `https://sink.cool` 等 | 短链服务相关配置 |
| `FONT_SET` | `""` | WebGUI 默认字体 CSS 地址或关键字 |
| `ATTACHMENT_STATIC_ENABLE` / `ALLOWED_VAULTS` / `ALLOWED_TYPES` | 未启用 | 附件白名单静态直链访问控制（`/attachments/:uid/:vault/*`） |

---

## 动态版本显示机制

版本信息由 [src/lib/version.ts](src/lib/version.ts) 统一解析，按以下优先级生效：

1. **Cloudflare Workers Builds 注入的 Git 信息**：[wrangler.toml](wrangler.toml) 的 `[build]` 调用 [scripts/gen-build-info.mjs](scripts/gen-build-info.mjs)，在 `WORKERS_CI=1`（或存在 `WORKERS_CI_COMMIT_SHA`）时自动写入 [src/lib/build-info.ts](src/lib/build-info.ts)，生成形如 `2.5.0-cf (8377d5f)` 的版本号、GitHub Commit 链接与构建时间。
2. **Cloudflare `[version_metadata]` 绑定兜底**：未注入 Commit SHA（例如本地执行 `wrangler deploy`）时，自动读取 `env.CF_VERSION_METADATA` 的部署短 ID 与上传时间戳。
3. **本地开发回退**：未绑定元数据时回退至基础常量（`2.5.0-cf`），且 `gen-build-info.mjs` 不会在非 CI 环境下改动工作区文件。

版本信息同步透出至 `GET /api/version`、`GET /api/health`、`X-App-Version` 响应头、WebSocket `Authorization` / `ClientInfo` 响应以及 MCP `serverInfo.version`。

---

## 对接 Obsidian 插件与 MCP Server

### Obsidian 插件

1. 访问 `https://<your-worker>.workers.dev` 进入 WebGUI 管理后台；
2. 注册首个账号，在弹窗或「系统设置」中将其设为管理员并关闭公开注册（`registerIsEnable: false`）；
3. 在「笔记库」页面点击 **「授权 Obsidian」** 或复制 API 配置（生成含 `p:rest,ws` 权限的 Token）；
4. 打开 Obsidian 的 **Fast Note Sync** 插件设置页面，粘贴配置即可开始实时同步。

### MCP Server

支持 **StreamableHTTP**（`/api/mcp`，`GET` / `POST` / `DELETE`）与 **Legacy SSE**（`GET /api/mcp/sse` + `POST /api/mcp/message`），需携带有效用户 Token 并受 3D-RBAC 与 `vaults` 白名单约束，内置 26 个工具：

- **Vault / Folder（5）**：`vault_list`、`vault_get`、`vault_create_or_update`、`vault_delete`、`folder_delete`
- **Note（13）**：`note_list`、`note_get`、`note_create_or_update`、`note_delete`、`note_rename`、`note_restore`、`note_recycle_clear`、`note_patch_frontmatter`、`note_append`、`note_prepend`、`note_replace`、`note_get_backlinks`、`note_get_outlinks`
- **File（8）**：`file_list`、`file_get_info`、`file_read`、`file_write`、`file_delete`、`file_rename`、`file_restore`、`file_recycle_clear`

---

## 项目结构

```text
.
├── .github/workflows/ci.yml   # GitHub Actions 全链路测试工作流
├── migrations/                # Cloudflare D1 SQL 迁移脚本
├── proto/v1/sync.proto        # 原版兼容 Protobuf 协议定义
├── public/                    # WebGUI 与分享页静态构建产物
├── scripts/
│   ├── gen-build-info.mjs     # CI 构建期注入 Git Commit/Branch/Tag/时间
│   └── smoke-workerd.mjs      # 隔离 D1 迁移 + 真实 workerd 启动冒烟测试
├── src/
│   ├── index.ts               # Worker 入口、Hono 路由挂载与 SyncHubDO 导出
│   ├── types/env.ts           # Env 绑定、AppConfig 与运行时配置缓存
│   ├── http/                  # 中间件、鉴权上下文及全部 REST / MCP / 静态路由
│   ├── ws/                    # Durable Object SyncHubDO、流水线与 WS Handler
│   ├── services/              # 用户、仓库、笔记、附件、历史、备份、Git 等业务服务
│   └── lib/                   # Protobuf 编解码、Diff、SigV4、安全防护、版本解析等工具库
├── tests/                     # 协议兼容、安全隔离、可靠性、性能与动态版本测试
└── wrangler.toml              # Cloudflare Workers 部署与绑定配置
```

---

## 开发验证与 CI

```bash
# 严格 TypeScript 类型检查
pnpm run typecheck

# 运行全部单元测试与集成回归测试
pnpm test

# 校验 Wrangler 打包产物
npx wrangler deploy --dry-run

# 隔离临时目录执行全量 D1 迁移 + 启动真实 workerd 冒烟校验
# （校验 /api/health、/api/version、X-App-Version 与 /webgui/）
pnpm run test:smoke
```

仓库已配置 [.github/workflows/ci.yml](.github/workflows/ci.yml)，在推送 `main`、发起 Pull Request 或手动触发（`workflow_dispatch`）时自动执行以上全部 4 项检查，可提前拦截诸如 **Cloudflare Workers 全局作用域禁用随机 API / 定时器 / 异步 I/O** 或 D1 迁移 SQL 异常等问题。

> **开发约定**：切勿在模块顶层（global scope）直接调用 `crypto.getRandomValues()`、`crypto.randomUUID()`、`setTimeout()` 或 `fetch()`；相关逻辑必须放在请求处理器内按需执行。
