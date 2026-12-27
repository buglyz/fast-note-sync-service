# Fast Note Sync Service (Cloudflare Workers TypeScript Edition)

基于 **TypeScript + Hono + Cloudflare Workers + D1 + R2 + Durable Objects** 完整重写的 [fast-note-sync-service](https://github.com/buglyz/fast-note-sync-service)，100% 兼容原版 **Obsidian Fast Note Sync** 插件与预编译 WebGUI 管理后台 / 分享页。

## 核心架构映射

| 原 Go 服务端能力 | Cloudflare Workers 实现 |
| :--- | :--- |
| Gin HTTP 路由 & 中间件 | Hono + 完整 3D-RBAC (`p: c: f:`) / WebGUI 多因子鉴权 / Share Token 鉴权 |
| `gws` WebSocket 实时同步 | **Durable Objects (`SyncHubDO`)** + WebSocket Hibernation API |
| `proto.v1` Protobuf 二进制协议 | 零 `eval`、零依赖 Proto3 Wire 编解码器（100% 兼容 `sync.proto`、`pb` 前缀与 `pv=2` 流水线窗口） |
| SQLite / GORM / Bleve 全文搜索 | **Cloudflare D1**（完整 18 张兼容表结构 + SQLite FTS5 全文搜索索引） |
| 本地磁盘附件存储与分片缓存 | **Cloudflare R2**（单片直写、多分片 `FixedLengthStream` 零缓冲流式合并、Range 分片下载） |
| 预编译前端 WebGUI & 分享页 | **Workers Static Assets**（`public/` 直接复用原版前端构建产物，动态注入 `API_URL`） |
| 原生 MCP Server | StreamableHTTP (`/api/mcp`) + Legacy SSE (`/api/mcp/sse`)，含全部 26 个 Vault/Folder/Note/File 工具 |
| 云存储备份 & Git 同步 | WebCrypto AWS SigV4 (S3/R2/OSS/MinIO) + WebDAV + `fflate` ZIP 打包 + GitHub REST API 原子提交 |
| 后台定时任务 | **Durable Object `alarm()`（`SyncHubDO`）**（按需精准调度计划备份、Git 变更防抖自动同步与每日留存清理，零 Cron Trigger 配额占用） |

---

## 快速部署到 Cloudflare Workers

### 1. 安装依赖

```bash
pnpm install
```

### 2. 创建 D1 数据库与 R2 存储桶

```bash
npx wrangler d1 create fast-note-sync-db
npx wrangler r2 bucket create fast-note-sync-bucket
```

将命令返回的 `database_id` 填入 [wrangler.toml](wrangler.toml) 的 `[[d1_databases]]` 配置项中。

### 3. 执行数据库初始化迁移

```bash
# 本地开发迁移
pnpm db:migrate:local

# 生产远端迁移
pnpm db:migrate:remote
```

### 4. 配置生产密钥（推荐）

```bash
npx wrangler secret put AUTH_TOKEN_KEY
npx wrangler secret put SHARE_TOKEN_KEY
npx wrangler secret put MACHINE_ID
```

### 5. 本地调试与部署

```bash
# 本地开发运行
pnpm dev

# 部署至 Cloudflare Workers
pnpm deploy
```

---

## 对接原版 Obsidian 插件

1. 访问 `https://<your-worker>.workers.dev` 进入 WebGUI 管理后台；
2. 注册首个账号后，进入管理设置关闭公开注册（`registerIsEnable: false`）并设置 `adminUid: 1`；
3. 在管理后台点击 **「复制 API 配置」**（自动生成包含 `p:rest,ws` 权限的 Token）；
4. 打开 Obsidian 的 **Fast Note Sync** 插件设置页面，粘贴配置即可开始实时同步（支持 JSON & Protobuf v2 流水线加速、附件分片传输、冲突合并、历史版本、回收站与分享）。

## 开发验证

```bash
# 严格 TypeScript 类型检查
pnpm typecheck

# 运行 Protobuf 逐字节交叉兼容测试、核心算法单测与全链路端到端测试
pnpm test
```
