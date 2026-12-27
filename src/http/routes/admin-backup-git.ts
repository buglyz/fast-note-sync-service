import { Hono } from "hono";
import {
  saveRuntimeOverrides,
  SERVER_BUILD_TIME,
  SERVER_GIT_TAG,
  SERVER_VERSION,
  type Env,
} from "../../types/env";
import { Codes } from "../../lib/code";
import { UserService } from "../../services/user-service";
import { StorageService } from "../../services/storage-service";
import { BackupService } from "../../services/backup-service";
import { GitSyncService } from "../../services/git-sync-service";
import { getSyncHubStub, notifyGitConfigChangedViaDO, syncSchedulerViaDO } from "../../ws/sync-hub-do";
import {
  assertVaultAccess,
  isAdminUser,
  parseBodyOrQuery,
  parsePageParams,
  respond,
  respondError,
  respondList,
  toBool,
  toNum,
  type AppVariables,
} from "../context";
import { requireWebGUIMiddleware, userAuthMiddleware } from "../middleware";

export function createAdminBackupGitRoutes(): Hono<{ Bindings: Env; Variables: AppVariables }> {
  const router = new Hono<{ Bindings: Env; Variables: AppVariables }>();

  // ---------- 公开健康检查 / 版本 / 赞助 / WebGUI 基础配置 ----------
  router.get("/health", async (c) => {
    let dbOk = true;
    try {
      await c.env.DB.prepare("SELECT 1").first();
    } catch {
      dbOk = false;
    }
    return respond(
      c,
      Codes.Success.withData({
        status: dbOk ? "ok" : "degraded",
        runtime: "cloudflare-workers",
        version: SERVER_VERSION,
      })
    );
  });

  router.get("/version", (c) => {
    return respond(
      c,
      Codes.Success.withData({
        version: SERVER_VERSION,
        gitTag: SERVER_GIT_TAG,
        buildTime: SERVER_BUILD_TIME,
        changelog: "Cloudflare Workers TypeScript edition",
      })
    );
  });

  router.get("/version/probe", userAuthMiddleware, (c) => {
    return respond(
      c,
      Codes.Success.withData({
        github: { ok: true, latencyMs: 0 },
        cnb: { ok: true, latencyMs: 0 },
        recommended: "github",
      })
    );
  });

  router.get("/support", (c) => {
    const { page, pageSize } = parsePageParams(c);
    return respondList(c, Codes.Success, [], 0, page, pageSize);
  });

  router.get("/webgui/config", requireWebGUIMiddleware, (c) => {
    const cfg = c.get("config");
    return respond(
      c,
      Codes.Success.withData({
        passwordLoginIsEnable: cfg.user.passwordLoginIsEnable,
        fontSet: cfg.webgui.fontSet,
        registerIsEnable: cfg.user.passwordLoginIsEnable && cfg.user.registerIsEnable,
        ftsBleveEnabled: cfg.app.ftsEnabled,
      })
    );
  });

  // ---------- 管理员基础控制 ----------
  router.get("/admin/check", userAuthMiddleware, (c) => {
    return respond(c, Codes.Success.withData({ isAdmin: isAdminUser(c) }));
  });

  router.get("/admin/upgrade", userAuthMiddleware, (c) => {
    if (!isAdminUser(c)) return respond(c, Codes.ErrorUserIsNotAdmin);
    return respond(
      c,
      Codes.Failed.withDetails("Self-upgrade is managed via Wrangler deploy on Cloudflare Workers")
    );
  });

  router.get("/admin/ws_clients", userAuthMiddleware, async (c) => {
    const user = c.get("user")!;
    const stub = getSyncHubStub(c.env);
    const resp = await stub.fetch("https://sync-hub/internal/clients");
    let clients = (resp.ok ? await resp.json() : []) as { uid: string }[];
    if (!isAdminUser(c)) {
      clients = clients.filter((item) => item.uid === String(user.uid));
    }
    return respond(c, Codes.Success.withData(clients));
  });

  router.delete("/admin/ws_client/:traceId", userAuthMiddleware, async (c) => {
    const user = c.get("user")!;
    const traceId = c.req.param("traceId");
    const stub = getSyncHubStub(c.env);
    const uidQuery = isAdminUser(c) ? "" : `?uid=${encodeURIComponent(String(user.uid))}`;
    const resp = await stub.fetch(
      `https://sync-hub/internal/clients/${encodeURIComponent(traceId)}${uidQuery}`,
      { method: "DELETE" }
    );
    const data = (await resp.json()) as { kicked: boolean };
    return respond(c, data.kicked ? Codes.Success : Codes.Failed.withDetails("Client not found"));
  });

  // ---------- WebGUI 管理员配置与系统信息 ----------
  router.get("/admin/config", userAuthMiddleware, requireWebGUIMiddleware, (c) => {
    if (!isAdminUser(c)) return respond(c, Codes.ErrorUserIsNotAdmin);
    const cfg = c.get("config");
    return respond(
      c,
      Codes.Success.withData({
        fontSet: cfg.webgui.fontSet,
        registerIsEnable: cfg.user.registerIsEnable,
        fileChunkSize: cfg.app.fileChunkSize,
        softDeleteRetentionTime: cfg.app.softDeleteRetentionTime,
        uploadSessionTimeout: cfg.app.uploadSessionTimeout,
        historyKeepVersions: cfg.app.historyKeepVersions,
        historySaveDelay: cfg.app.historySaveDelay,
        adminUid: cfg.user.adminUid,
        authTokenKey: "",
        tokenExpiry: cfg.security.tokenExpiry,
        shareTokenKey: "",
        shareTokenExpiry: cfg.security.shareTokenExpiry,
        pullSource: cfg.app.pullSource,
        pullReleaseChannel: cfg.app.pullReleaseChannel,
        webguiLoginTokenExpiry: cfg.security.webguiLoginTokenExpiry,
        webguiLoginTokenBindIp: cfg.security.webguiLoginTokenBindIp,
        customResponseHeaders: cfg.server.customResponseHeaders,
        defaultPageSize: cfg.app.defaultPageSize,
        maxPageSize: cfg.app.maxPageSize,
        defaultContextTimeout: 30,
        tempPath: "/tmp",
        isReturnSussess: cfg.app.isReturnSuccess,
        syncLogRetentionTime: cfg.app.syncLogRetentionTime,
        downloadSessionTimeout: cfg.app.downloadSessionTimeout,
        workerPoolMaxWorkers: 1,
        workerPoolQueueSize: 100,
        writeQueueCapacity: 100,
        writeQueueTimeout: "30s",
        writeQueueIdleTime: "10m",
        wsReadMaxPayloadSize: "32MB",
        wsWriteMaxPayloadSize: "32MB",
        wsParallelEnabled: true,
        wsParallelGolimit: 8,
        wsCheckUtf8Enabled: false,
        wsCompressionEnabled: false,
        wsCompressionLevel: 1,
        wsCompressionThreshold: 512,
        ftsBleveEnabled: cfg.app.ftsEnabled,
        ftsBleveStoreRaw: cfg.app.ftsStoreRaw,
        gitName: cfg.app.gitName,
        gitEmail: cfg.app.gitEmail,
        pipelineWindowUp: cfg.app.pipelineWindowUp,
        pipelineWindowDown: cfg.app.pipelineWindowDown,
      })
    );
  });

  router.post("/admin/config", userAuthMiddleware, requireWebGUIMiddleware, async (c) => {
    if (!isAdminUser(c)) return respond(c, Codes.ErrorUserIsNotAdmin);
    const body = await parseBodyOrQuery<Record<string, unknown>>(c);
    const saved = await saveRuntimeOverrides(c.env, body);
    return respond(c, Codes.SuccessUpdate.withData(saved));
  });

  router.get("/admin/config/user_database", userAuthMiddleware, requireWebGUIMiddleware, (c) => {
    if (!isAdminUser(c)) return respond(c, Codes.ErrorUserIsNotAdmin);
    return respond(
      c,
      Codes.Success.withData({
        type: "sqlite",
        path: "cloudflare-d1",
        userName: "",
        password: "",
        host: "",
        port: 0,
        name: "fast-note-sync-db",
        sslMode: "",
        schema: "",
        maxIdleConns: 0,
        maxOpenConns: 0,
        connMaxLifetime: "",
        connMaxIdleTime: "",
        maxWriteConcurrency: 1,
        charset: "utf8mb4",
        parseTime: true,
      })
    );
  });

  router.post("/admin/config/user_database", userAuthMiddleware, requireWebGUIMiddleware, (c) => {
    if (!isAdminUser(c)) return respond(c, Codes.ErrorUserIsNotAdmin);
    return respond(c, Codes.Success);
  });

  router.post("/admin/config/user_database/test", userAuthMiddleware, requireWebGUIMiddleware, (c) => {
    if (!isAdminUser(c)) return respond(c, Codes.ErrorUserIsNotAdmin);
    return respond(c, Codes.Success);
  });

  router.get("/admin/config/cloudflare", userAuthMiddleware, requireWebGUIMiddleware, (c) => {
    if (!isAdminUser(c)) return respond(c, Codes.ErrorUserIsNotAdmin);
    return respond(c, Codes.Success.withData({ enabled: false, token: "", logEnabled: false }));
  });

  router.post("/admin/config/cloudflare", userAuthMiddleware, requireWebGUIMiddleware, (c) => {
    if (!isAdminUser(c)) return respond(c, Codes.ErrorUserIsNotAdmin);
    return respond(c, Codes.Success);
  });

  router.get("/admin/systeminfo", userAuthMiddleware, requireWebGUIMiddleware, (c) => {
    if (!isAdminUser(c)) return respond(c, Codes.ErrorUserIsNotAdmin);
    const nowIso = new Date().toISOString();
    return respond(
      c,
      Codes.Success.withData({
        startTime: nowIso,
        uptime: 0,
        runtimeStatus: {
          numGoroutine: 1,
          memAlloc: 0,
          memTotal: 0,
          memSys: 0,
          heapSys: 0,
          heapIdle: 0,
          heapInuse: 0,
          heapReleased: 0,
          stackSys: 0,
          mSpanSys: 0,
          mCacheSys: 0,
          buckHashSys: 0,
          gcSys: 0,
          otherSys: 0,
          nextGc: 0,
          numGc: 0,
        },
        cpu: {
          modelName: "Cloudflare Workers Edge",
          physicalCores: 1,
          logicalCores: 1,
          percent: [0],
          loadAvg: { load1: 0, load5: 0, load15: 0 },
        },
        memory: {
          total: 134217728,
          available: 134217728,
          used: 0,
          usedPercent: 0,
          swapTotal: 0,
          swapUsed: 0,
          swapUsedPercent: 0,
        },
        host: {
          hostname: "cloudflare-edge",
          os: "workers",
          osPretty: "Cloudflare Workers",
          platform: "edge",
          arch: "v8",
          kernelVersion: "workerd",
          uptime: 0,
          currentTime: nowIso,
          timezone: "UTC",
          timezoneOffset: 0,
        },
        process: {
          pid: 1,
          ppid: 0,
          name: "fast-note-sync-cf",
          cpuPercent: 0,
          memoryPercent: 0,
        },
      })
    );
  });

  router.get("/admin/gc", userAuthMiddleware, requireWebGUIMiddleware, (c) => {
    if (!isAdminUser(c)) return respond(c, Codes.ErrorUserIsNotAdmin);
    return respond(c, Codes.Success);
  });
  router.get("/admin/restart", userAuthMiddleware, requireWebGUIMiddleware, (c) => {
    if (!isAdminUser(c)) return respond(c, Codes.ErrorUserIsNotAdmin);
    return respond(c, Codes.Success);
  });

  // ---------- 管理员用户管理 ----------
  router.get("/admin/users/list", userAuthMiddleware, requireWebGUIMiddleware, async (c) => {
    if (!isAdminUser(c)) return respond(c, Codes.ErrorUserIsNotAdmin);
    const { page, pageSize } = parsePageParams(c);
    const res = await new UserService(c.env, c.get("config")).listUsers(page, pageSize);
    return respondList(c, Codes.Success, res.list, res.pager.totalRows, res.pager.page, res.pager.pageSize);
  });

  router.post("/admin/users/create", userAuthMiddleware, requireWebGUIMiddleware, async (c) => {
    if (!isAdminUser(c)) return respond(c, Codes.ErrorUserIsNotAdmin);
    const body = await parseBodyOrQuery<Record<string, unknown>>(c);
    try {
      const u = await new UserService(c.env, c.get("config")).adminCreateUser({
        email: String(body.email ?? ""),
        username: String(body.username ?? ""),
        password: String(body.password ?? ""),
      });
      return respond(c, Codes.SuccessCreate.withData(u));
    } catch (e) {
      return respondError(c, Codes.ErrorUserRegister, e);
    }
  });

  router.post("/admin/users/update", userAuthMiddleware, requireWebGUIMiddleware, async (c) => {
    if (!isAdminUser(c)) return respond(c, Codes.ErrorUserIsNotAdmin);
    const body = await parseBodyOrQuery<Record<string, unknown>>(c);
    try {
      const u = await new UserService(c.env, c.get("config")).adminUpdateUser({
        uid: toNum(body.uid, 0),
        email: String(body.email ?? ""),
        username: String(body.username ?? ""),
        password: typeof body.password === "string" ? body.password : undefined,
        isDeleted: toBool(body.isDeleted),
      });
      return respond(c, Codes.SuccessUpdate.withData(u));
    } catch (e) {
      return respondError(c, Codes.ErrorUserUpdate, e);
    }
  });

  // ---------- 存储管理 ----------
  router.get("/storage", userAuthMiddleware, requireWebGUIMiddleware, async (c) => {
    const list = await new StorageService(c.env, c.get("config")).list(c.get("user")!.uid);
    return respond(c, Codes.Success.withData(list));
  });

  router.get("/storage/enabled_types", userAuthMiddleware, requireWebGUIMiddleware, (c) => {
    const types = new StorageService(c.env, c.get("config")).getEnabledTypes();
    return respond(c, Codes.Success.withData(types));
  });

  router.post("/storage", userAuthMiddleware, requireWebGUIMiddleware, async (c) => {
    const body = await parseBodyOrQuery<Record<string, unknown>>(c);
    try {
      const data = await new StorageService(c.env, c.get("config")).createOrUpdate(c.get("user")!.uid, {
        id: toNum(body.id, 0),
        type: String(body.type ?? ""),
        endpoint: String(body.endpoint ?? ""),
        region: String(body.region ?? ""),
        accountId: String(body.accountId ?? ""),
        bucketName: String(body.bucketName ?? ""),
        accessKeyId: String(body.accessKeyId ?? ""),
        accessKeySecret: String(body.accessKeySecret ?? ""),
        customPath: String(body.customPath ?? ""),
        accessUrlPrefix: String(body.accessUrlPrefix ?? ""),
        user: String(body.user ?? ""),
        password: String(body.password ?? ""),
        isEnabled: body.isEnabled === true || toNum(body.isEnabled, 0) === 1 ? 1 : 0,
      });
      return respond(c, Codes.Success.withData(data));
    } catch (e) {
      return respondError(c, Codes.Failed, e);
    }
  });

  router.post("/storage/validate", userAuthMiddleware, requireWebGUIMiddleware, async (c) => {
    const body = await parseBodyOrQuery<Record<string, unknown>>(c);
    try {
      await new StorageService(c.env, c.get("config")).validate({
        type: String(body.type ?? ""),
        endpoint: String(body.endpoint ?? ""),
        region: String(body.region ?? ""),
        accountId: String(body.accountId ?? ""),
        bucketName: String(body.bucketName ?? ""),
        accessKeyId: String(body.accessKeyId ?? ""),
        accessKeySecret: String(body.accessKeySecret ?? ""),
        customPath: String(body.customPath ?? ""),
        user: String(body.user ?? ""),
        password: String(body.password ?? ""),
      });
      return respond(c, Codes.Success);
    } catch (e) {
      return respondError(c, Codes.ErrorStorageValidateFailed, e);
    }
  });

  router.delete("/storage", userAuthMiddleware, requireWebGUIMiddleware, async (c) => {
    const body = await parseBodyOrQuery<Record<string, unknown>>(c);
    const id = toNum(body.id, 0);
    if (id <= 0) return respond(c, Codes.ErrorInvalidParams);
    try {
      await new StorageService(c.env, c.get("config")).delete(c.get("user")!.uid, id);
      return respond(c, Codes.SuccessDelete);
    } catch (e) {
      return respondError(c, Codes.Failed, e);
    }
  });

  // ---------- 备份管理 ----------
  router.get("/backup/configs", userAuthMiddleware, requireWebGUIMiddleware, async (c) => {
    const list = await new BackupService(c.env, c.get("config")).getConfigs(c.get("user")!.uid);
    return respond(c, Codes.Success.withData(list));
  });

  router.post("/backup/config", userAuthMiddleware, requireWebGUIMiddleware, async (c) => {
    const body = await parseBodyOrQuery<Record<string, unknown>>(c);
    const vault = String(body.vault ?? "");
    if (vault) assertVaultAccess(c, vault);
    try {
      const data = await new BackupService(c.env, c.get("config")).updateConfig(c.get("user")!.uid, {
        id: toNum(body.id, 0),
        vault,
        type: String(body.type ?? "full"),
        storageIds: String(body.storageIds ?? "[]"),
        isEnabled: toBool(body.isEnabled),
        cronStrategy: String(body.cronStrategy ?? "daily"),
        cronExpression: String(body.cronExpression ?? ""),
        retentionDays: toNum(body.retentionDays, 10),
        includeVaultName: toBool(body.includeVaultName),
        passwordMode: toNum(body.passwordMode, 0),
        passwordValue: String(body.passwordValue ?? ""),
      });
      await syncSchedulerViaDO(c.env);
      return respond(c, Codes.Success.withData(data));
    } catch (e) {
      return respondError(c, Codes.Failed, e);
    }
  });

  router.delete("/backup/config", userAuthMiddleware, requireWebGUIMiddleware, async (c) => {
    const body = await parseBodyOrQuery<Record<string, unknown>>(c);
    const id = toNum(body.id, 0);
    if (id <= 0) return respond(c, Codes.ErrorInvalidParams);
    await new BackupService(c.env, c.get("config")).deleteConfig(c.get("user")!.uid, id);
    await syncSchedulerViaDO(c.env);
    return respond(c, Codes.SuccessDelete);
  });

  router.get("/backup/historys", userAuthMiddleware, requireWebGUIMiddleware, async (c) => {
    const configId = toNum(c.req.query("configId"), 0);
    const { page, pageSize } = parsePageParams(c);
    const res = await new BackupService(c.env, c.get("config")).listHistory(
      c.get("user")!.uid,
      configId,
      page,
      pageSize
    );
    return respondList(c, Codes.Success, res.list, res.pager.totalRows, res.pager.page, res.pager.pageSize);
  });

  router.post("/backup/execute", userAuthMiddleware, requireWebGUIMiddleware, async (c) => {
    const body = await parseBodyOrQuery<Record<string, unknown>>(c);
    const id = toNum(body.id, 0);
    if (id <= 0) return respond(c, Codes.ErrorBackupExecuteIDReq);
    try {
      await new BackupService(c.env, c.get("config")).execute(c.get("user")!.uid, id);
      await syncSchedulerViaDO(c.env);
      return respond(c, Codes.Success);
    } catch (e) {
      return respondError(c, Codes.ErrorBackupTaskFailed, e);
    }
  });

  // ---------- Git 同步管理 ----------
  router.get("/git-sync/configs", userAuthMiddleware, requireWebGUIMiddleware, async (c) => {
    const list = await new GitSyncService(c.env, c.get("config")).getConfigs(c.get("user")!.uid);
    return respond(c, Codes.Success.withData(list));
  });

  router.post("/git-sync/config", userAuthMiddleware, requireWebGUIMiddleware, async (c) => {
    const body = await parseBodyOrQuery<Record<string, unknown>>(c);
    const vault = String(body.vault ?? "");
    if (vault) assertVaultAccess(c, vault);
    try {
      const data = await new GitSyncService(c.env, c.get("config")).updateConfig(c.get("user")!.uid, {
        id: toNum(body.id, 0),
        vault,
        repoUrl: String(body.repoUrl ?? ""),
        username: String(body.username ?? ""),
        password: String(body.password ?? ""),
        branch: String(body.branch ?? "main"),
        isEnabled: toBool(body.isEnabled),
        delay: toNum(body.delay, 0),
        retentionDays: toNum(body.retentionDays, 7),
        includeConfig: toBool(body.includeConfig),
        configSyncRules: Array.isArray(body.configSyncRules) ? body.configSyncRules.map(String) : [],
      });
      await notifyGitConfigChangedViaDO(c.env, {
        uid: c.get("user")!.uid,
        configId: data.id,
        removedOrDisabled: !data.isEnabled || data.delay <= 0,
      });
      return respond(c, Codes.Success.withData(data));
    } catch (e) {
      return respondError(c, Codes.Failed, e);
    }
  });

  router.delete("/git-sync/config", userAuthMiddleware, requireWebGUIMiddleware, async (c) => {
    const body = await parseBodyOrQuery<Record<string, unknown>>(c);
    const id = toNum(body.id, 0);
    if (id <= 0) return respond(c, Codes.ErrorInvalidParams);
    await new GitSyncService(c.env, c.get("config")).deleteConfig(c.get("user")!.uid, id);
    await notifyGitConfigChangedViaDO(c.env, {
      uid: c.get("user")!.uid,
      configId: id,
      removedOrDisabled: true,
    });
    return respond(c, Codes.SuccessDelete);
  });

  router.post("/git-sync/validate", userAuthMiddleware, requireWebGUIMiddleware, async (c) => {
    const body = await parseBodyOrQuery<Record<string, unknown>>(c);
    try {
      await new GitSyncService(c.env, c.get("config")).validate({
        repoUrl: String(body.repoUrl ?? ""),
        username: String(body.username ?? ""),
        password: String(body.password ?? ""),
        branch: String(body.branch ?? "main"),
      });
      return respond(c, Codes.Success);
    } catch (e) {
      return respondError(c, Codes.ErrorGitSyncValidateFailed, e);
    }
  });

  router.delete("/git-sync/config/clean", userAuthMiddleware, requireWebGUIMiddleware, (c) => {
    return respond(c, Codes.Success);
  });

  router.post("/git-sync/config/execute", userAuthMiddleware, requireWebGUIMiddleware, async (c) => {
    const body = await parseBodyOrQuery<Record<string, unknown>>(c);
    const id = toNum(body.id, 0);
    if (id <= 0) return respond(c, Codes.ErrorInvalidParams);
    try {
      await new GitSyncService(c.env, c.get("config")).execute(c.get("user")!.uid, id);
      return respond(c, Codes.Success);
    } catch (e) {
      return respondError(c, Codes.ErrorGitSyncValidateFailed, e);
    }
  });

  router.get("/git-sync/histories", userAuthMiddleware, requireWebGUIMiddleware, async (c) => {
    const configId = toNum(c.req.query("configId"), 0);
    const { page, pageSize } = parsePageParams(c);
    const res = await new GitSyncService(c.env, c.get("config")).getHistories(
      c.get("user")!.uid,
      configId,
      page,
      pageSize
    );
    return respond(
      c,
      Codes.Success.withData({
        list: res.list,
        total: res.pager.totalRows,
        pager: res.pager,
      })
    );
  });

  return router;
}
