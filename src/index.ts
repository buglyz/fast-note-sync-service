import { Hono } from "hono";
import type { Env } from "./types/env";
import { Codes, isAppCode } from "./lib/code";
import { baseMiddleware } from "./http/middleware";
import { respond, type AppVariables } from "./http/context";
import { createAuthUserRoutes } from "./http/routes/auth-user";
import { createVaultFolderRoutes } from "./http/routes/vault-folder";
import { createNoteRoutes } from "./http/routes/note";
import { createFileSettingRoutes } from "./http/routes/file-setting";
import { createShareTokenLogRoutes } from "./http/routes/share-token-log";
import { createAdminBackupGitRoutes } from "./http/routes/admin-backup-git";
import { createMcpRoutes } from "./http/routes/mcp";
import { createStaticRoutes } from "./http/routes/static";
import { runScheduledMaintenance } from "./services/maintenance-service";
import { getSyncHubStub, SyncHubDO, syncSchedulerViaDO } from "./ws/sync-hub-do";

export { SyncHubDO };

export function createApp(): Hono<{ Bindings: Env; Variables: AppVariables }> {
  const app = new Hono<{ Bindings: Env; Variables: AppVariables }>();

  app.use("*", baseMiddleware);

  // 全局异常兜底（返回标准 Res 结构）
  app.onError((err, c) => {
    if (isAppCode(err)) {
      return respond(c, err);
    }
    return respond(c, Codes.ErrorServerInternal.withDetails(err.message || String(err)));
  });

  // WebSocket 实时同步入口直接转发到 Durable Object SyncHubDO
  app.get("/api/user/sync", async (c) => {
    if (c.req.header("Upgrade")?.toLowerCase() !== "websocket") {
      return respond(c, Codes.ErrorInvalidParams.withDetails("WebSocket upgrade required"));
    }
    const stub = getSyncHubStub(c.env);
    return stub.fetch(c.req.raw);
  });

  // 挂载全部 /api 业务路由与 MCP 路由
  const api = new Hono<{ Bindings: Env; Variables: AppVariables }>();
  api.route("/", createAuthUserRoutes());
  api.route("/", createVaultFolderRoutes());
  api.route("/", createNoteRoutes());
  api.route("/", createFileSettingRoutes());
  api.route("/", createShareTokenLogRoutes());
  api.route("/", createAdminBackupGitRoutes());
  api.route("/", createMcpRoutes());
  app.route("/api", api);

  // 挂载 WebGUI / 分享页 / 附件静态访问与静态资源兜底
  app.route("/", createStaticRoutes());

  return app;
}

const app = createApp();
let schedulerBootstrapped = false;
let schedulerBootstrapInFlight: Promise<void> | null = null;

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    // Isolate 冷启动后异步确保 SyncHubDO alarm 调度器处于就绪状态（并发去重、幂等、不阻塞当前请求）
    if (!schedulerBootstrapped && !schedulerBootstrapInFlight && typeof ctx?.waitUntil === "function") {
      schedulerBootstrapInFlight = syncSchedulerViaDO(env)
        .then((ok) => {
          if (ok) schedulerBootstrapped = true;
        })
        .finally(() => {
          schedulerBootstrapInFlight = null;
        });
      ctx.waitUntil(schedulerBootstrapInFlight);
    }
    return app.fetch(request, env, ctx);
  },

  /** 兼容保留：若用户额外配置了 Cloudflare Cron Triggers，仍复用同一套维护与备份逻辑 */
  async scheduled(_event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(
      runScheduledMaintenance(env, { runCleanup: true }).then(() => syncSchedulerViaDO(env))
    );
  },
};
