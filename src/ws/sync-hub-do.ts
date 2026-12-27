import { DurableObject } from "cloudflare:workers";
import {
  clampPipelineWindow,
  loadRuntimeConfig,
  SERVER_BUILD_TIME,
  SERVER_GIT_TAG,
  SERVER_VERSION,
  type AppConfig,
  type Env,
} from "../types/env";
import { AppCode, Codes, isAppCode, type ResPayload } from "../lib/code";
import { matchWildcard, verifyPermissions } from "../lib/permission";
import { decodeActionPayload } from "../lib/proto/decode";
import { decodeWsEnvelope, encodeWsResponseToProtobuf } from "../lib/proto/envelope";
import { parseUserToken } from "../lib/token";
import { formatTimex, nowTimex } from "../lib/time";
import { PROTOBUF_PREFIX, VAULT_FILE_MSG_TYPE, WSReceiveAction, WSSendAction } from "../lib/ws-actions";
import { TokenService } from "../services/token-service";
import { UserService } from "../services/user-service";
import { ShareService } from "../services/share-service";
import { GitSyncService } from "../services/git-sync-service";
import {
  computeNextAlarmPlan,
  MAINTENANCE_INTERVAL_MS,
  runScheduledMaintenance,
  type NextAlarmPlan,
  type PendingGitSyncJob,
} from "../services/maintenance-service";
import { runWsInterceptors } from "./interceptor";
import { evictExpiredCaches } from "./pipeline";
import {
  handleNoteCheck,
  handleNoteDelete,
  handleNoteModify,
  handleNoteRename,
  handleNoteRePush,
  handleNoteSync,
  handleNoteSyncPageAck,
} from "./handlers/note-ws";
import {
  handleFileChunkDownload,
  handleFileDelete,
  handleFileRename,
  handleFileRePush,
  handleFileSync,
  handleFileSyncPageAck,
  handleFileUploadCheck,
  handleFileUploadChunkBinary,
} from "./handlers/file-ws";
import {
  handleFolderDelete,
  handleFolderModify,
  handleFolderRename,
  handleFolderSync,
  handleFolderSyncPageAck,
} from "./handlers/folder-ws";
import {
  handleSettingCheck,
  handleSettingClear,
  handleSettingDelete,
  handleSettingModify,
  handleSettingRePush,
  handleSettingSync,
  handleSettingSyncPageAck,
} from "./handlers/setting-ws";
import type {
  SyncBatchEntry,
  SyncDownloadEntry,
  UploadChunkSession,
  WsClientContext,
  WsConnMeta,
} from "./types";

const textDecoder = new TextDecoder();
const STORAGE_KEY_LAST_MAINTENANCE = "scheduler:lastMaintenanceMs";
const STORAGE_KEY_LAST_ALARM_RUN = "scheduler:lastAlarmRunAt";
const STORAGE_KEY_PENDING_GIT_SYNCS = "scheduler:pendingGitSyncs";
const GIT_NO_CONFIG_CACHE_TTL_MS = 60 * 1000;

const NOTE_MUTATION_ACTIONS = new Set<string>([
  WSSendAction.NoteSyncModify,
  WSSendAction.NoteSyncDelete,
  WSSendAction.NoteSyncRename,
]);

const SETTING_MUTATION_ACTIONS = new Set<string>([
  WSSendAction.SettingSyncModify,
  WSSendAction.SettingSyncDelete,
  WSSendAction.SettingSyncClear,
]);

/**
 * Cloudflare Durable Object 实时同步中心
 * 支持 WebSocket Hibernation API、多设备实时广播、JSON/Protobuf 双协议、R2 分片传输与 alarm 定时调度
 */
export class SyncHubDO extends DurableObject<Env> {
  private readonly diffMergeByTrace = new Map<string, Map<string, number>>();
  private readonly uploadSessionsByUid = new Map<number, Map<string, UploadChunkSession>>();
  private readonly batchCache = new Map<string, SyncBatchEntry>();
  private readonly downloadCache = new Map<string, SyncDownloadEntry>();
  private readonly gitNoConfigCache = new Map<string, number>();
  private alarmBootstrapped = false;
  private alarmRunning = false;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
  }

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);

    // 1. WebSocket 升级入口：/api/user/sync
    if (request.headers.get("Upgrade")?.toLowerCase() === "websocket") {
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);

      const traceId =
        request.headers.get("X-Trace-ID") ||
        request.headers.get("X-Request-ID") ||
        crypto.randomUUID();
      const langRaw = url.searchParams.get("lang") || request.headers.get("lang") || "";
      const pvRaw = Number.parseInt(url.searchParams.get("pv") || "0", 10);

      const meta: WsConnMeta = {
        traceId,
        uid: 0,
        nickname: "",
        tokenId: 0,
        scope: "",
        vaults: "",
        clientName: decodeURIComponent(url.searchParams.get("clientName") || ""),
        clientType: url.searchParams.get("client") || request.headers.get("x-client") || "",
        clientVersion: url.searchParams.get("clientVersion") || "",
        clientPlatform: {},
        offlineSyncStrategy: "",
        protocol: url.searchParams.get("protocol") || "",
        protoVersion: Number.isFinite(pvRaw) ? pvRaw : 0,
        pbEnabled: url.searchParams.get("pb") === "1",
        useProtobuf: false,
        lang: langRaw.toLowerCase().replace(/-/g, "_"),
        remoteAddr:
          request.headers.get("CF-Connecting-IP") ||
          request.headers.get("X-Real-IP") ||
          request.headers.get("X-Forwarded-For")?.split(",")[0]?.trim() ||
          "",
        userAgent: request.headers.get("User-Agent") || "",
        startTime: nowTimex(),
        isAuth: false,
        isFirstSync: false,
      };

      this.ctx.acceptWebSocket(server);
      server.serializeAttachment(meta);
      if (!this.alarmBootstrapped && typeof this.ctx.waitUntil === "function") {
        this.ctx.waitUntil(this.ensureAlarmBootstrapped());
      }

      return new Response(null, { status: 101, webSocket: client });
    }

    // 2. 内部管理与广播 RPC（供 Worker HTTP/MCP 路由调用）
    if (url.pathname === "/internal/broadcast" && request.method === "POST") {
      const body = (await request.json()) as {
        uid: number;
        action: string;
        res: ResPayload;
      };
      this.broadcastRawToUser(body.uid, body.res, body.action);
      await this.maybeScheduleGitSync(body.uid, body.res, body.action);
      return Response.json({ ok: true });
    }

    if (url.pathname === "/internal/clients" && request.method === "GET") {
      return Response.json(this.getConnectedClients());
    }

    if (url.pathname.startsWith("/internal/clients/") && request.method === "DELETE") {
      const traceId = decodeURIComponent(url.pathname.slice("/internal/clients/".length));
      const kicked = this.kickClient(traceId);
      return Response.json({ kicked });
    }

    if (url.pathname === "/internal/token/kick" && request.method === "POST") {
      const body = (await request.json()) as { uid: number; tokenId: number };
      this.kickToken(body.uid, body.tokenId);
      return Response.json({ ok: true });
    }

    if (url.pathname === "/internal/token/scope" && request.method === "POST") {
      const body = (await request.json()) as { uid: number; tokenId: number; scope: string };
      this.updateTokenScope(body.uid, body.tokenId, body.scope);
      return Response.json({ ok: true });
    }

    if (url.pathname.startsWith("/internal/token/active/") && request.method === "GET") {
      const uid = Number.parseInt(url.pathname.slice("/internal/token/active/".length), 10);
      return Response.json(this.getActiveTokenClients(uid));
    }

    if (url.pathname === "/internal/scheduler/sync" && request.method === "POST") {
      let nowMs: number | undefined;
      try {
        const raw = await request.text();
        if (raw.trim()) {
          const parsed = JSON.parse(raw) as { nowMs?: unknown };
          if (typeof parsed.nowMs === "number" && Number.isFinite(parsed.nowMs)) {
            nowMs = parsed.nowMs;
          }
        }
      } catch {
        // 忽略空 body 或非 JSON body
      }
      const plan = await this.syncAlarmSchedule(nowMs);
      return Response.json({ ok: true, ...plan });
    }

    if (url.pathname === "/internal/scheduler/git-config-changed" && request.method === "POST") {
      const body = (await request.json().catch(() => ({}))) as {
        uid?: number;
        configId?: number;
        removedOrDisabled?: boolean;
      };
      await this.handleGitConfigChanged(body);
      return Response.json({ ok: true });
    }

    if (url.pathname === "/internal/scheduler/status" && request.method === "GET") {
      const status = await this.getSchedulerStatus();
      return Response.json(status);
    }

    return new Response("Not Found", { status: 404 });
  }

  /**
   * Cloudflare Durable Object Alarm 回调：统一执行到期 Git 延迟同步、计划备份与每日留存清理，零 Cron 配额占用
   */
  async alarm(): Promise<void> {
    if (this.alarmRunning) return;
    this.alarmRunning = true;

    const nowMs = Date.now();
    let cleanupRan = false;
    try {
      // 1. 先摘除并执行已到期的 Git 延迟同步任务（先摘除再执行，避免失败死循环且允许同步期间新变更重新入队）
      const dueGitJobs = await this.takeDueGitSyncJobs(nowMs);
      if (dueGitJobs.length > 0) {
        const config = await loadRuntimeConfig(this.env);
        const gitSvc = new GitSyncService(this.env, config);
        for (const job of dueGitJobs) {
          await gitSvc.executeIfEnabled(job.uid, job.configId).catch(() => {});
        }
      }

      // 2. 执行到期计划备份，并在达到 24 小时周期时顺带执行留存清理
      const lastMaintenanceMs =
        (await this.ctx.storage?.get<number>(STORAGE_KEY_LAST_MAINTENANCE)) ?? 0;
      const shouldRunCleanup =
        lastMaintenanceMs <= 0 || nowMs - lastMaintenanceMs >= MAINTENANCE_INTERVAL_MS - 60_000;

      const result = await runScheduledMaintenance(this.env, {
        runCleanup: shouldRunCleanup,
        nowMs,
      });
      cleanupRan = result.cleanupRan;
    } finally {
      try {
        if (this.ctx.storage) {
          if (cleanupRan) {
            await this.ctx.storage.put(STORAGE_KEY_LAST_MAINTENANCE, nowMs);
          }
          await this.ctx.storage.put(STORAGE_KEY_LAST_ALARM_RUN, formatTimex(nowMs)!);
        }
        await this.syncAlarmSchedule(Date.now(), true);
      } finally {
        this.alarmRunning = false;
      }
    }
  }

  private runBackground(task: Promise<unknown>): void {
    const safe = task.catch(() => {});
    if (typeof this.ctx.waitUntil === "function") {
      this.ctx.waitUntil(safe);
    }
  }

  private async loadPendingGitSyncs(): Promise<Record<string, PendingGitSyncJob>> {
    const stored = await this.ctx.storage?.get<Record<string, PendingGitSyncJob>>(
      STORAGE_KEY_PENDING_GIT_SYNCS
    );
    return stored ? { ...stored } : {};
  }

  private async takeDueGitSyncJobs(nowMs: number): Promise<PendingGitSyncJob[]> {
    const storage = this.ctx.storage;
    if (!storage) return [];
    const pending = await this.loadPendingGitSyncs();
    const due: PendingGitSyncJob[] = [];
    let changed = false;

    for (const [key, job] of Object.entries(pending)) {
      if (!job || !Number.isFinite(job.dueAtMs)) {
        delete pending[key];
        changed = true;
        continue;
      }
      // 允许 1 秒边缘唤醒误差
      if (job.dueAtMs <= nowMs + 1000) {
        due.push(job);
        delete pending[key];
        changed = true;
      }
    }

    if (changed) {
      await storage.put(STORAGE_KEY_PENDING_GIT_SYNCS, pending);
    }
    return due;
  }

  private async handleGitConfigChanged(opts: {
    uid?: number;
    configId?: number;
    removedOrDisabled?: boolean;
  }): Promise<void> {
    // 清除对应用户的无配置负缓存（或全量清空），保证新启用的配置立即生效
    if (opts.uid && opts.uid > 0) {
      const prefix = `${opts.uid}:`;
      for (const key of Array.from(this.gitNoConfigCache.keys())) {
        if (key.startsWith(prefix)) this.gitNoConfigCache.delete(key);
      }
    } else {
      this.gitNoConfigCache.clear();
    }

    if (opts.removedOrDisabled && opts.configId && opts.configId > 0 && this.ctx.storage) {
      const pending = await this.loadPendingGitSyncs();
      const key = String(opts.configId);
      if (key in pending) {
        delete pending[key];
        await this.ctx.storage.put(STORAGE_KEY_PENDING_GIT_SYNCS, pending);
      }
    }

    await this.syncAlarmSchedule();
  }

  private async maybeScheduleGitSync(
    uid: number,
    res: ResPayload,
    action: string,
    nowMs: number = Date.now()
  ): Promise<void> {
    if (!uid || uid <= 0 || !this.ctx.storage) return;
    const isNoteMutation = NOTE_MUTATION_ACTIONS.has(action);
    const isSettingMutation = SETTING_MUTATION_ACTIONS.has(action);
    if (!isNoteMutation && !isSettingMutation) return;

    const vaultName = typeof res.vault === "string" ? res.vault.trim() : "";
    if (!vaultName) return;

    // 对于单个设置变更，提取 path 以便按 configSyncRules 精准过滤（如跳过 workspace.json）
    const changedPath =
      isSettingMutation &&
      action !== WSSendAction.SettingSyncClear &&
      res.data &&
      typeof res.data === "object" &&
      typeof (res.data as Record<string, unknown>).path === "string"
        ? String((res.data as Record<string, unknown>).path)
        : undefined;

    const cacheKey = `${uid}:${vaultName}:${isSettingMutation ? 1 : 0}`;
    const cachedUntil = this.gitNoConfigCache.get(cacheKey);
    if (cachedUntil && nowMs < cachedUntil) {
      return;
    }

    try {
      const config = await loadRuntimeConfig(this.env);
      const gitSvc = new GitSyncService(this.env, config);
      const configs = await gitSvc.findAutoSyncConfigsByVaultName(
        uid,
        vaultName,
        isSettingMutation,
        changedPath
      );

      if (configs.length === 0) {
        // 仅当不是因单条 changedPath 未命中规则时才写负缓存，避免误屏蔽同库下其他命中规则的配置
        if (!changedPath) {
          this.gitNoConfigCache.set(cacheKey, nowMs + GIT_NO_CONFIG_CACHE_TTL_MS);
        }
        return;
      }

      const pending = await this.loadPendingGitSyncs();
      for (const item of configs) {
        pending[String(item.configId)] = {
          configId: item.configId,
          uid,
          vaultId: item.vaultId,
          dueAtMs: nowMs + Math.max(1, item.delaySec) * 1000,
        };
      }
      await this.ctx.storage.put(STORAGE_KEY_PENDING_GIT_SYNCS, pending);
      await this.syncAlarmSchedule(nowMs);
    } catch {
      // Git 延迟调度失败不阻断同步主链路
    }
  }

  private async ensureAlarmBootstrapped(): Promise<void> {
    if (this.alarmBootstrapped || !this.ctx.storage) return;
    try {
      await this.syncAlarmSchedule();
      this.alarmBootstrapped = true;
    } catch {
      // 允许下次请求重试
    }
  }

  private async syncAlarmSchedule(
    nowMs: number = Date.now(),
    forceSet = false
  ): Promise<NextAlarmPlan> {
    const storage = this.ctx.storage;
    const [lastMaintenanceMs, pendingGitSyncs] = await Promise.all([
      storage?.get<number>(STORAGE_KEY_LAST_MAINTENANCE),
      this.loadPendingGitSyncs(),
    ]);
    const plan = await computeNextAlarmPlan(this.env, {
      lastMaintenanceMs: lastMaintenanceMs ?? 0,
      pendingGitSyncs,
      nowMs,
    });

    if (storage) {
      const currentAlarm = await storage.getAlarm();
      if (forceSet || currentAlarm === null || Math.abs(currentAlarm - plan.nextAlarmMs) > 1000) {
        await storage.setAlarm(plan.nextAlarmMs);
      }
      this.alarmBootstrapped = true;
    }

    return plan;
  }

  private async getSchedulerStatus(): Promise<Record<string, unknown>> {
    const storage = this.ctx.storage;
    if (!storage) {
      return {
        alarmMs: null,
        alarmAt: null,
        lastMaintenanceMs: 0,
        lastAlarmRunAt: null,
        pendingGitSyncCount: 0,
        pendingGitSyncs: [],
      };
    }
    const [alarmMs, lastMaintenanceMs, lastAlarmRunAt, pendingGitSyncs] = await Promise.all([
      storage.getAlarm(),
      storage.get<number>(STORAGE_KEY_LAST_MAINTENANCE),
      storage.get<string>(STORAGE_KEY_LAST_ALARM_RUN),
      this.loadPendingGitSyncs(),
    ]);
    const pendingList = Object.values(pendingGitSyncs);
    return {
      alarmMs: alarmMs ?? null,
      alarmAt: formatTimex(alarmMs),
      lastMaintenanceMs: lastMaintenanceMs ?? 0,
      lastMaintenanceAt: formatTimex(lastMaintenanceMs),
      lastAlarmRunAt: lastAlarmRunAt ?? null,
      pendingGitSyncCount: pendingList.length,
      pendingGitSyncs: pendingList,
    };
  }

  async webSocketMessage(ws: WebSocket, message: string | ArrayBuffer): Promise<void> {
    evictExpiredCaches(this.batchCache, this.downloadCache);
    const meta = this.readMeta(ws);
    if (!meta) return;

    const config = await loadRuntimeConfig(this.env);
    const clientCtx = this.createClientContext(ws, meta, config);

    try {
      // 二进制帧处理："00" 文件分片 或 "pb" Protobuf 信封
      if (message instanceof ArrayBuffer) {
        const bytes = new Uint8Array(message);
        if (bytes.byteLength < 2) return;
        const prefix = textDecoder.decode(bytes.subarray(0, 2));
        const body = bytes.subarray(2);

        if (prefix === VAULT_FILE_MSG_TYPE) {
          await handleFileUploadChunkBinary(clientCtx, body);
          return;
        }

        if (prefix === PROTOBUF_PREFIX) {
          if (!meta.useProtobuf) return;
          const envMsg = decodeWsEnvelope(body);
          const decoded = decodeActionPayload(envMsg.type, envMsg.data);
          if (!decoded) return;
          await this.routeMessage(clientCtx, envMsg.type, decoded);
          return;
        }
        return;
      }

      // 文本帧处理
      if (message === "close") {
        ws.close(1000, "ClientClose");
        return;
      }

      const sepIdx = message.indexOf("|");
      if (sepIdx === -1) return;
      const action = message.slice(0, sepIdx);
      const rawData = message.slice(sepIdx + 1);

      // Authorization 直接携带原始 JWT 字符串（非 JSON 对象）
      if (action === WSReceiveAction.Authorization) {
        await this.handleAuthorization(clientCtx, rawData);
        return;
      }

      let payload: Record<string, unknown> = {};
      if (rawData.trim()) {
        try {
          payload = JSON.parse(rawData) as Record<string, unknown>;
        } catch {
          clientCtx.toResponse(Codes.ErrorInvalidParams.withDetails("Invalid JSON payload"));
          return;
        }
      }

      await this.routeMessage(clientCtx, action, payload);
    } catch (err) {
      clientCtx.toResponse(
        isAppCode(err) ? err : Codes.ErrorServerInternal.withDetails(String(err))
      );
    }
  }

  async webSocketClose(ws: WebSocket): Promise<void> {
    const meta = this.readMeta(ws);
    if (meta) {
      this.diffMergeByTrace.delete(meta.traceId);
    }
  }

  async webSocketError(ws: WebSocket): Promise<void> {
    const meta = this.readMeta(ws);
    if (meta) {
      this.diffMergeByTrace.delete(meta.traceId);
    }
  }

  private readMeta(ws: WebSocket): WsConnMeta | null {
    try {
      return (ws.deserializeAttachment() as WsConnMeta | null) ?? null;
    } catch {
      return null;
    }
  }

  private sendResToSocket(ws: WebSocket, meta: WsConnMeta, res: ResPayload, action: string): void {
    try {
      if (meta.useProtobuf && action) {
        const pbFrame = encodeWsResponseToProtobuf(action, res);
        ws.send(pbFrame);
        return;
      }
      const jsonStr = JSON.stringify(res);
      ws.send(action ? `${action}|${jsonStr}` : jsonStr);
    } catch {
      // 忽略已断开连接的写失败
    }
  }

  private broadcastRawToUser(uid: number, res: ResPayload, action: string, excludeWs?: WebSocket): void {
    for (const sock of this.ctx.getWebSockets()) {
      if (excludeWs && sock === excludeWs) continue;
      const m = this.readMeta(sock);
      if (!m || !m.isAuth || m.uid !== uid) continue;
      this.sendResToSocket(sock, m, res, action);
    }
  }

  private createClientContext(ws: WebSocket, meta: WsConnMeta, config: AppConfig): WsClientContext {
    const saveMeta = () => {
      try {
        ws.serializeAttachment(meta);
      } catch {
        // ignore if socket closed
      }
    };

    const clientCtx: WsClientContext = {
      ws,
      env: this.env,
      config,
      meta,
      saveMeta,
      clientMeta: () => ({
        clientType: meta.clientType,
        clientName: meta.clientName,
        clientVersion: meta.clientVersion,
      }),
      toResponse: (codeObj: AppCode, action = "") => {
        const shouldSend =
          config.app.isReturnSuccess ||
          action !== "" ||
          codeObj.code > 200 ||
          codeObj.haveData ||
          codeObj.haveDetails;
        if (!shouldSend) return;
        this.sendResToSocket(ws, meta, codeObj.toRes(meta.lang), action);
      },
      broadcastResponse: (codeObj: AppCode, excludeSelf: boolean, action: string) => {
        if (!meta.isAuth || meta.uid <= 0) return;
        const payload = codeObj.toRes(meta.lang);
        this.broadcastRawToUser(
          meta.uid,
          payload,
          action,
          excludeSelf ? ws : undefined
        );
        this.runBackground(this.maybeScheduleGitSync(meta.uid, payload, action));
      },
      sendBinaryFrame: (frame: Uint8Array) => {
        try {
          ws.send(frame);
        } catch {
          // ignore closed socket
        }
      },
      markDiffMergePath: (path: string) => {
        let map = this.diffMergeByTrace.get(meta.traceId);
        if (!map) {
          map = new Map<string, number>();
          this.diffMergeByTrace.set(meta.traceId, map);
        }
        map.set(path, Date.now());
      },
      consumeDiffMergePath: (path: string) => {
        const map = this.diffMergeByTrace.get(meta.traceId);
        if (!map || !map.has(path)) return false;
        map.delete(path);
        return true;
      },
      getUploadSession: (uid: number, sessionId: string) =>
        this.uploadSessionsByUid.get(uid)?.get(sessionId),
      getUploadSessionByPathHash: (uid: number, pathHash: string) => {
        const map = this.uploadSessionsByUid.get(uid);
        if (!map) return undefined;
        for (const s of map.values()) {
          if (s.pathHash === pathHash) return s;
        }
        return undefined;
      },
      setUploadSession: (uid: number, session: UploadChunkSession) => {
        let map = this.uploadSessionsByUid.get(uid);
        if (!map) {
          map = new Map<string, UploadChunkSession>();
          this.uploadSessionsByUid.set(uid, map);
        }
        map.set(session.id, session);
      },
      removeUploadSession: (uid: number, sessionId: string) => {
        const map = this.uploadSessionsByUid.get(uid);
        if (!map) return;
        map.delete(sessionId);
        if (map.size === 0) this.uploadSessionsByUid.delete(uid);
      },
      cleanUploadSessionsByPathHash: async (uid: number, pathHash: string) => {
        const map = this.uploadSessionsByUid.get(uid);
        if (!map) return;
        for (const [sid, s] of Array.from(map.entries())) {
          if (s.pathHash === pathHash) {
            map.delete(sid);
            for (const idx of s.uploadedChunks) {
              await this.env.BUCKET.delete(`${s.r2TempPrefix}/${idx}`).catch(() => {});
            }
          }
        }
      },
      getBatchCache: () => this.batchCache,
      getDownloadCache: () => this.downloadCache,
      dispatchAction: async (action: string, payload: Record<string, unknown>) => {
        await this.dispatchBusinessAction(clientCtx, action, payload);
      },
    };
    return clientCtx;
  }

  private async handleAuthorization(ctx: WsClientContext, rawToken: string): Promise<void> {
    const tokenStr = rawToken.trim().replace(/^"(.*)"$/, "$1");
    const tokenSvc = new TokenService(this.env, ctx.config);
    const userSvc = new UserService(this.env, ctx.config);

    try {
      const userEntity = await parseUserToken(
        tokenStr,
        ctx.config.security.authTokenKey,
        ctx.config.machineId
      );

      const dbToken = await tokenSvc.getActiveToken(userEntity.uid, userEntity.tokenId);
      if (!dbToken) {
        ctx.toResponse(Codes.ErrorInvalidUserAuthToken, WSSendAction.Authorization);
        ctx.ws.close(1000, "AuthorizationFaild");
        return;
      }

      if (dbToken.token_string && userEntity.nonce !== dbToken.token_string) {
        ctx.toResponse(
          Codes.ErrorInvalidUserAuthToken.withDetails("Token has been rotated"),
          WSSendAction.Authorization
        );
        ctx.ws.close(1000, "AuthorizationFaild");
        return;
      }

      if (!verifyPermissions(dbToken.scope, "ws", ctx.meta.clientType, "")) {
        ctx.toResponse(
          Codes.ErrorAuthTokenScopeRestricted.withDetails("Permission denied: Handshake"),
          WSSendAction.Authorization
        );
        ctx.ws.close(1000, "AuthorizationFaild");
        return;
      }

      if (
        dbToken.issue_type === 1 &&
        dbToken.client_type &&
        !matchWildcard(dbToken.client_type, ctx.meta.clientType)
      ) {
        ctx.toResponse(
          Codes.ErrorAuthTokenClientRestricted.withDetails("Client mismatch"),
          WSSendAction.Authorization
        );
        ctx.ws.close(1000, "AuthorizationFaild");
        return;
      }

      if (dbToken.user_agent && !matchWildcard(dbToken.user_agent, ctx.meta.userAgent)) {
        ctx.toResponse(Codes.ErrorAuthTokenUARestricted, WSSendAction.Authorization);
        ctx.ws.close(1000, "AuthorizationFaild");
        return;
      }

      if (dbToken.bound_ip && !matchWildcard(dbToken.bound_ip, ctx.meta.remoteAddr)) {
        ctx.toResponse(Codes.ErrorAuthTokenIPRestricted, WSSendAction.Authorization);
        ctx.ws.close(1000, "AuthorizationFaild");
        return;
      }

      const userInfo = await userSvc.getInfo(userEntity.uid);
      if (!userInfo) {
        ctx.toResponse(Codes.ErrorInvalidUserAuthToken, WSSendAction.Authorization);
        ctx.ws.close(1000, "AuthorizationFaild");
        return;
      }

      await tokenSvc.recordAccessLog({
        tokenId: dbToken.id,
        uid: userEntity.uid,
        protocol: "ws",
        client: ctx.meta.clientType,
        clientName: ctx.meta.clientName,
        clientVersion: ctx.meta.clientVersion,
        ip: ctx.meta.remoteAddr,
        ua: ctx.meta.userAgent,
        statusCode: 101,
      });

      ctx.meta.isAuth = true;
      ctx.meta.uid = userEntity.uid;
      ctx.meta.nickname = userInfo.username;
      ctx.meta.tokenId = dbToken.id;
      ctx.meta.scope = dbToken.scope;
      ctx.meta.vaults = dbToken.vaults;
      // 注意：Authorization 响应本身必须始终以 JSON 文本帧发出，提前升级 pb 严格在响应发出之后执行
      ctx.meta.useProtobuf = false;
      ctx.saveMeta();

      const sharedPaths = await new ShareService(this.env, ctx.config)
        .listSharedNotePaths(userEntity.uid)
        .catch(() => [] as string[]);

      const authData: Record<string, unknown> = {
        version: SERVER_VERSION,
        gitTag: SERVER_GIT_TAG,
        buildTime: SERVER_BUILD_TIME,
        changelog: "",
        paths: sharedPaths,
      };

      const protobufAck = ctx.meta.protocol === "protobuf" && ctx.meta.pbEnabled;
      if (ctx.meta.protoVersion >= 2) {
        authData.syncUpChunkNum = ctx.config.app.syncUpChunkNum;
        authData.syncDownChunkNum = ctx.config.app.syncDownChunkNum;
        authData.pipelineWindowUp = clampPipelineWindow(ctx.config.app.pipelineWindowUp);
        authData.pipelineWindowDown = clampPipelineWindow(ctx.config.app.pipelineWindowDown);
        authData.protobufAck = protobufAck;
      }

      ctx.toResponse(Codes.Success.withData(authData), WSSendAction.Authorization);

      if (ctx.meta.protoVersion >= 2) {
        ctx.meta.useProtobuf = protobufAck;
        ctx.saveMeta();
      }
    } catch (e) {
      ctx.toResponse(
        isAppCode(e) ? e : Codes.ErrorInvalidUserAuthToken,
        WSSendAction.Authorization
      );
      ctx.ws.close(1000, "AuthorizationFaild");
    }
  }

  private handleClientInfo(ctx: WsClientContext, payload: Record<string, unknown>): void {
    const useProtobuf = ctx.meta.protocol === "protobuf" && Boolean(payload.protobuf);
    ctx.meta.clientName = String(payload.name ?? ctx.meta.clientName);
    ctx.meta.clientType = String(payload.type ?? ctx.meta.clientType);
    ctx.meta.clientVersion = String(payload.version ?? ctx.meta.clientVersion);
    ctx.meta.offlineSyncStrategy = String(payload.offlineSyncStrategy ?? "");
    ctx.meta.clientPlatform = {
      isDesktop: Boolean(payload.isDesktop),
      isMobile: Boolean(payload.isMobile),
      isPhone: Boolean(payload.isPhone),
      isTablet: Boolean(payload.isTablet),
      isMacOS: Boolean(payload.isMacOS),
      isWin: Boolean(payload.isWin),
      isLinux: Boolean(payload.isLinux),
    };
    ctx.meta.useProtobuf = useProtobuf;
    ctx.saveMeta();
    this.diffMergeByTrace.set(ctx.meta.traceId, new Map());

    ctx.toResponse(
      Codes.Success.withData({
        githubAvailable: false,
        versionIsNew: false,
        versionNewName: SERVER_VERSION,
        versionNewLink: "",
        versionNewChangelog: "",
        versionNewChangelogContent: "",
        versionHistory: [],
        pluginVersionIsNew: false,
        pluginVersionNewName: ctx.meta.clientVersion,
        pluginVersionNewLink: "",
        pluginVersionNewChangelog: "",
        pluginVersionNewChangelogContent: "",
        pluginVersionHistory: [],
        syncUpChunkNum: ctx.config.app.syncUpChunkNum,
        syncDownChunkNum: ctx.config.app.syncDownChunkNum,
        pipelineWindowUp: clampPipelineWindow(ctx.config.app.pipelineWindowUp),
        pipelineWindowDown: clampPipelineWindow(ctx.config.app.pipelineWindowDown),
      }),
      WSSendAction.ClientInfo
    );
  }

  private async routeMessage(
    ctx: WsClientContext,
    action: string,
    payload: Record<string, unknown>
  ): Promise<void> {
    if (action === WSReceiveAction.ClientInfo) {
      this.handleClientInfo(ctx, payload);
      return;
    }

    const allowed = await runWsInterceptors(ctx, action, payload);
    if (!allowed) return;

    await this.dispatchBusinessAction(ctx, action, payload);
  }

  private async dispatchBusinessAction(
    ctx: WsClientContext,
    action: string,
    payload: Record<string, unknown>
  ): Promise<void> {
    switch (action) {
      case WSReceiveAction.NoteModify:
        await handleNoteModify(ctx, payload);
        return;
      case WSReceiveAction.NoteCheck:
        await handleNoteCheck(ctx, payload);
        return;
      case WSReceiveAction.NoteDelete:
        await handleNoteDelete(ctx, payload);
        return;
      case WSReceiveAction.NoteRename:
        await handleNoteRename(ctx, payload);
        return;
      case WSReceiveAction.NoteRePush:
        await handleNoteRePush(ctx, payload);
        return;
      case WSReceiveAction.NoteSync:
        await handleNoteSync(ctx, payload);
        return;
      case WSReceiveAction.NoteSyncPageAck:
        await handleNoteSyncPageAck(ctx, payload);
        return;

      case WSReceiveAction.FileUploadCheck:
        await handleFileUploadCheck(ctx, payload);
        return;
      case WSReceiveAction.FileDelete:
        await handleFileDelete(ctx, payload);
        return;
      case WSReceiveAction.FileRename:
        await handleFileRename(ctx, payload);
        return;
      case WSReceiveAction.FileChunkDownload:
        await handleFileChunkDownload(ctx, payload);
        return;
      case WSReceiveAction.FileRePush:
        await handleFileRePush(ctx, payload);
        return;
      case WSReceiveAction.FileSync:
        await handleFileSync(ctx, payload);
        return;
      case WSReceiveAction.FileSyncPageAck:
        await handleFileSyncPageAck(ctx, payload);
        return;

      case WSReceiveAction.FolderModify:
        await handleFolderModify(ctx, payload);
        return;
      case WSReceiveAction.FolderDelete:
        await handleFolderDelete(ctx, payload);
        return;
      case WSReceiveAction.FolderRename:
        await handleFolderRename(ctx, payload);
        return;
      case WSReceiveAction.FolderSync:
        await handleFolderSync(ctx, payload);
        return;
      case WSReceiveAction.FolderSyncPageAck:
        await handleFolderSyncPageAck(ctx, payload);
        return;

      case WSReceiveAction.SettingModify:
        await handleSettingModify(ctx, payload);
        return;
      case WSReceiveAction.SettingCheck:
        await handleSettingCheck(ctx, payload);
        return;
      case WSReceiveAction.SettingDelete:
        await handleSettingDelete(ctx, payload);
        return;
      case WSReceiveAction.SettingClear:
        await handleSettingClear(ctx, payload);
        return;
      case WSReceiveAction.SettingRePush:
        await handleSettingRePush(ctx, payload);
        return;
      case WSReceiveAction.SettingSync:
        await handleSettingSync(ctx, payload);
        return;
      case WSReceiveAction.SettingSyncPageAck:
        await handleSettingSyncPageAck(ctx, payload);
        return;
    }
  }

  private getConnectedClients(): Record<string, unknown>[] {
    const out: Record<string, unknown>[] = [];
    for (const sock of this.ctx.getWebSockets()) {
      const m = this.readMeta(sock);
      if (!m) continue;
      out.push({
        uid: m.uid ? String(m.uid) : "",
        nickname: m.nickname,
        clientName: m.clientName,
        clientType: m.clientType,
        clientVersion: m.clientVersion,
        platformInfo: m.clientPlatform,
        remoteAddr: m.remoteAddr,
        startTime: m.startTime,
        traceId: m.traceId,
        tokenId: m.tokenId,
      });
    }
    return out;
  }

  private kickClient(traceId: string): boolean {
    for (const sock of this.ctx.getWebSockets()) {
      const m = this.readMeta(sock);
      if (m && m.traceId === traceId) {
        sock.close(1000, "kicked by admin");
        return true;
      }
    }
    return false;
  }

  private kickToken(uid: number, tokenId: number): void {
    for (const sock of this.ctx.getWebSockets()) {
      const m = this.readMeta(sock);
      if (m && m.uid === uid && m.tokenId === tokenId) {
        sock.close(1000, "TokenRotatedOrRevoked");
      }
    }
  }

  private updateTokenScope(uid: number, tokenId: number, scope: string): void {
    for (const sock of this.ctx.getWebSockets()) {
      const m = this.readMeta(sock);
      if (m && m.uid === uid && m.tokenId === tokenId) {
        m.scope = scope;
        sock.serializeAttachment(m);
      }
    }
  }

  private getActiveTokenClients(uid: number): Record<string, string[]> {
    const result: Record<string, string[]> = {};
    for (const sock of this.ctx.getWebSockets()) {
      const m = this.readMeta(sock);
      if (!m || !m.isAuth || m.uid !== uid || m.tokenId <= 0) continue;
      const key = String(m.tokenId);
      if (!result[key]) result[key] = [];
      if (m.clientName && !result[key].includes(m.clientName)) {
        result[key].push(m.clientName);
      }
    }
    return result;
  }
}

/** 获取全局 SyncHub Durable Object Stub */
export function getSyncHubStub(env: Env): DurableObjectStub {
  const id = env.SYNC_HUB.idFromName("default");
  return env.SYNC_HUB.get(id);
}

/** 通知 SyncHubDO 重新计算并同步下一次 Durable Object alarm 调度时间 */
export async function syncSchedulerViaDO(env: Env): Promise<boolean> {
  try {
    const stub = getSyncHubStub(env);
    const resp = await stub.fetch("https://sync-hub/internal/scheduler/sync", {
      method: "POST",
    });
    return resp.ok;
  } catch {
    return false;
  }
}

/** 通知 SyncHubDO Git 同步配置已新增/更新/删除（刷新缓存并清理已停用或删除的待同步队列） */
export async function notifyGitConfigChangedViaDO(
  env: Env,
  opts: { uid: number; configId?: number; removedOrDisabled?: boolean }
): Promise<boolean> {
  try {
    const stub = getSyncHubStub(env);
    const resp = await stub.fetch("https://sync-hub/internal/scheduler/git-config-changed", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(opts),
    });
    return resp.ok;
  } catch {
    return false;
  }
}

/** 从 HTTP/MCP 路由向指定用户的所有在线 WS 客户端推送消息 */
export async function broadcastToUserViaDO(
  env: Env,
  uid: number,
  codeObj: AppCode,
  action: string
): Promise<void> {
  try {
    const stub = getSyncHubStub(env);
    await stub.fetch("https://sync-hub/internal/broadcast", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ uid, action, res: codeObj.toRes("en") }),
    });
  } catch {
    // 广播失败不阻断 HTTP/MCP 主业务返回
  }
}
