import type {
  Fetcher,
  R2Bucket,
  D1Database,
  DurableObjectNamespace,
  WorkerVersionMetadata,
} from "@cloudflare/workers-types";

/** Cloudflare Workers 绑定环境变量 */
export interface Env {
  DB: D1Database;
  BUCKET: R2Bucket;
  SYNC_HUB: DurableObjectNamespace;
  ASSETS?: Fetcher;
  CF_VERSION_METADATA?: WorkerVersionMetadata;

  RUN_MODE?: string;
  AUTH_TOKEN_KEY?: string;
  SHARE_TOKEN_KEY?: string;
  TOKEN_EXPIRY?: string;
  SHARE_TOKEN_EXPIRY?: string;
  WEBGUI_LOGIN_TOKEN_EXPIRY?: string;
  WEBGUI_LOGIN_TOKEN_BIND_IP?: string;
  REGISTER_IS_ENABLE?: string;
  PASSWORD_LOGIN_IS_ENABLE?: string;
  ADMIN_UID?: string;
  SOFT_DELETE_RETENTION_TIME?: string;
  SYNC_LOG_RETENTION_TIME?: string;
  HISTORY_KEEP_VERSIONS?: string;
  FILE_CHUNK_SIZE?: string;
  SYNC_UP_CHUNK_NUM?: string;
  SYNC_DOWN_CHUNK_NUM?: string;
  PIPELINE_WINDOW_UP?: string;
  PIPELINE_WINDOW_DOWN?: string;
  EXT_API_URL?: string;
  SHARE_BASE_URL?: string;
  CORS_ALLOWED_ORIGINS?: string;
  SHORT_LINK_BASE_URL?: string;
  SHORT_LINK_API_KEY?: string;
  SHORT_LINK_PASSWORD?: string;
  SHORT_LINK_CLOAKING?: string;
  MACHINE_ID?: string;
  FONT_SET?: string;
  ATTACHMENT_STATIC_ENABLE?: string;
  ATTACHMENT_STATIC_ALLOWED_VAULTS?: string;
  ATTACHMENT_STATIC_ALLOWED_TYPES?: string;
}

/** 合并环境变量与 D1 动态配置后的完整应用配置 */
export interface AppConfig {
  runMode: "release" | "debug";
  machineId: string;
  server: {
    extApiUrl: string;
    shareBaseUrl: string;
    corsAllowedOrigins: string[];
    customResponseHeaders: Record<string, string>;
  };
  app: {
    defaultPageSize: number;
    maxPageSize: number;
    isReturnSuccess: boolean;
    softDeleteRetentionTime: string;
    syncLogRetentionTime: string;
    historyKeepVersions: number;
    historySaveDelay: string;
    uploadSessionTimeout: string;
    downloadSessionTimeout: string;
    fileChunkSize: string;
    syncUpChunkNum: number;
    syncDownChunkNum: number;
    pipelineWindowUp: number;
    pipelineWindowDown: number;
    ftsEnabled: boolean;
    ftsStoreRaw: boolean;
    pullSource: string;
    pullReleaseChannel: string;
    gitName: string;
    gitEmail: string;
  };
  security: {
    authTokenKey: string;
    tokenExpiry: string;
    shareTokenKey: string;
    shareTokenExpiry: string;
    webguiLoginTokenExpiry: string;
    webguiLoginTokenBindIp: boolean;
  };
  user: {
    passwordLoginIsEnable: boolean;
    registerIsEnable: boolean;
    adminUid: number;
  };
  webgui: {
    fontSet: string;
    title: string;
    icp: string;
    analytics: string;
  };
  shortLink: {
    baseUrl: string;
    apiKey: string;
    password: string;
    cloaking: boolean;
  };
  storage: {
    localFsEnabled: boolean;
    aliyunOssEnabled: boolean;
    awsS3Enabled: boolean;
    cloudflareR2Enabled: boolean;
    minioEnabled: boolean;
    webdavEnabled: boolean;
  };
  attachmentStatic: {
    isEnable: boolean;
    allowedVaults: Record<string, string[]>;
    allowedTypes: string[];
  };
}

export const SERVER_VERSION = "2.5.0-cf";
export const SERVER_GIT_TAG = "v2.5.0-cf";
export const SERVER_BUILD_TIME = "2026-12-26";

function parseBool(v: string | undefined, fallback: boolean): boolean {
  if (v === undefined || v === "") return fallback;
  return v.toLowerCase() === "true" || v === "1";
}

function parseIntSafe(v: string | undefined, fallback: number): number {
  if (!v) return fallback;
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? n : fallback;
}

let fallbackIsolateAuthKey: string | null = null;
let fallbackIsolateShareKey: string | null = null;

function getFallbackIsolateAuthKey(): string {
  if (!fallbackIsolateAuthKey) {
    fallbackIsolateAuthKey = generateRandomSecretHex();
  }
  return fallbackIsolateAuthKey;
}

function getFallbackIsolateShareKey(): string {
  if (!fallbackIsolateShareKey) {
    fallbackIsolateShareKey = generateRandomSecretHex();
  }
  return fallbackIsolateShareKey;
}

function generateRandomSecretHex(): string {
  const bytes = new Uint8Array(32);
  crypto.getRandomValues(bytes);
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

const RUNTIME_INT_LIMITS: Record<string, [number, number]> = {
  adminUid: [0, 2147483647],
  historyKeepVersions: [0, 10000],
  defaultPageSize: [1, 500],
  maxPageSize: [1, 1000],
  syncUpChunkNum: [1, 2000],
  syncDownChunkNum: [1, 2000],
  pipelineWindowUp: [0, 32],
  pipelineWindowDown: [0, 32],
};

const RUNTIME_BOOL_KEYS = new Set([
  "registerIsEnable",
  "passwordLoginIsEnable",
  "isReturnSussess",
  "ftsBleveEnabled",
  "ftsBleveStoreRaw",
  "webguiLoginTokenBindIp",
  "shortLinkCloaking",
]);

const RUNTIME_STRING_KEYS = new Set([
  "fontSet",
  "title",
  "icp",
  "softDeleteRetentionTime",
  "syncLogRetentionTime",
  "historySaveDelay",
  "uploadSessionTimeout",
  "downloadSessionTimeout",
  "fileChunkSize",
  "pullSource",
  "pullReleaseChannel",
  "gitName",
  "gitEmail",
  "tokenExpiry",
  "shareTokenExpiry",
  "webguiLoginTokenExpiry",
  "shortLinkApiKey",
  "shortLinkPassword",
]);

const RUNTIME_URL_KEYS = new Set(["extApiUrl", "shareBaseUrl", "shortLinkBaseUrl"]);

const FORBIDDEN_CUSTOM_HEADERS = new Set([
  "set-cookie",
  "access-control-allow-origin",
  "access-control-allow-credentials",
  "content-type",
  "content-length",
  "transfer-encoding",
]);

/** 对管理后台提交的动态配置执行严格白名单与值域校验（禁止通过该接口修改敏感签名密钥） */
export function sanitizeRuntimeOverrides(
  input: Record<string, unknown>
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, val] of Object.entries(input)) {
    if (val === undefined) continue;

    if (key in RUNTIME_INT_LIMITS) {
      const [min, max] = RUNTIME_INT_LIMITS[key];
      const num = typeof val === "number" ? val : Number(val);
      if (Number.isInteger(num) && num >= min && num <= max) {
        out[key] = num;
      }
      continue;
    }

    if (RUNTIME_BOOL_KEYS.has(key)) {
      if (typeof val === "boolean") {
        out[key] = val;
      } else if (val === "true" || val === "1" || val === 1) {
        out[key] = true;
      } else if (val === "false" || val === "0" || val === 0) {
        out[key] = false;
      }
      continue;
    }

    if (RUNTIME_STRING_KEYS.has(key)) {
      if (typeof val === "string" && val.length <= 256) {
        out[key] = val;
      }
      continue;
    }

    if (key === "analytics") {
      if (typeof val === "string" && val.length <= 2048) {
        out[key] = val;
      }
      continue;
    }

    if (RUNTIME_URL_KEYS.has(key)) {
      if (typeof val === "string" && val.length <= 512) {
        const trimmed = val.trim();
        if (
          trimmed === "" ||
          /^https?:\/\//i.test(trimmed) ||
          (key === "extApiUrl" && trimmed.startsWith("/") && !trimmed.startsWith("//"))
        ) {
          out[key] = trimmed;
        }
      }
      continue;
    }

    if (key === "customResponseHeaders" && val && typeof val === "object" && !Array.isArray(val)) {
      const cleanHeaders: Record<string, string> = {};
      let count = 0;
      for (const [hk, hv] of Object.entries(val as Record<string, unknown>)) {
        if (count >= 32) break;
        const name = hk.trim();
        if (!/^[A-Za-z0-9-]+$/.test(name)) continue;
        if (FORBIDDEN_CUSTOM_HEADERS.has(name.toLowerCase())) continue;
        if (typeof hv !== "string" || hv.length > 512 || /[\r\n]/.test(hv)) continue;
        cleanHeaders[name] = hv;
        count++;
      }
      out[key] = cleanHeaders;
    }
  }
  return out;
}

/** 钳制同步流水线窗口大小（与原版 PipelineWindowUpClamped / DownClamped 保持一致） */
export function clampPipelineWindow(val: number, max = 32): number {
  if (val <= 0) return 0;
  return Math.min(val, max);
}

/** 从 Worker Env 构造基础配置 */
export function buildConfigFromEnv(env: Env): AppConfig {
  const corsRaw = (env.CORS_ALLOWED_ORIGINS ?? "").trim();
  const corsAllowedOrigins = corsRaw
    ? corsRaw.split(",").map((s) => s.trim()).filter(Boolean)
    : [];

  let allowedVaults: Record<string, string[]> = {};
  if (env.ATTACHMENT_STATIC_ALLOWED_VAULTS) {
    try {
      allowedVaults = JSON.parse(env.ATTACHMENT_STATIC_ALLOWED_VAULTS) as Record<string, string[]>;
    } catch {
      allowedVaults = {};
    }
  }
  const allowedTypes = (env.ATTACHMENT_STATIC_ALLOWED_TYPES ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  return {
    runMode: env.RUN_MODE === "debug" ? "debug" : "release",
    machineId: env.MACHINE_ID || "cf-worker-default-machine-id",
    server: {
      extApiUrl: env.EXT_API_URL ?? "",
      shareBaseUrl: env.SHARE_BASE_URL ?? "",
      corsAllowedOrigins,
      customResponseHeaders: {},
    },
    app: {
      defaultPageSize: 10,
      maxPageSize: 100,
      isReturnSuccess: false,
      softDeleteRetentionTime: env.SOFT_DELETE_RETENTION_TIME || "90d",
      syncLogRetentionTime: env.SYNC_LOG_RETENTION_TIME || "30d",
      historyKeepVersions: parseIntSafe(env.HISTORY_KEEP_VERSIONS, 100),
      historySaveDelay: "10s",
      uploadSessionTimeout: "1d",
      downloadSessionTimeout: "1h",
      fileChunkSize: env.FILE_CHUNK_SIZE || "512KB",
      syncUpChunkNum: parseIntSafe(env.SYNC_UP_CHUNK_NUM, 100),
      syncDownChunkNum: parseIntSafe(env.SYNC_DOWN_CHUNK_NUM, 200),
      pipelineWindowUp: parseIntSafe(env.PIPELINE_WINDOW_UP, 8),
      pipelineWindowDown: parseIntSafe(env.PIPELINE_WINDOW_DOWN, 4),
      ftsEnabled: true,
      ftsStoreRaw: false,
      pullSource: "github",
      pullReleaseChannel: "stable",
      gitName: "FastNoteSync",
      gitEmail: "sync@fastnotesync.local",
    },
    security: {
      authTokenKey: env.AUTH_TOKEN_KEY?.trim() || getFallbackIsolateAuthKey(),
      tokenExpiry: env.TOKEN_EXPIRY || "365d",
      shareTokenKey: env.SHARE_TOKEN_KEY?.trim() || getFallbackIsolateShareKey(),
      shareTokenExpiry: env.SHARE_TOKEN_EXPIRY || "30d",
      webguiLoginTokenExpiry: env.WEBGUI_LOGIN_TOKEN_EXPIRY || "7d",
      webguiLoginTokenBindIp: parseBool(env.WEBGUI_LOGIN_TOKEN_BIND_IP, false),
    },
    user: {
      passwordLoginIsEnable: parseBool(env.PASSWORD_LOGIN_IS_ENABLE, true),
      registerIsEnable: parseBool(env.REGISTER_IS_ENABLE, true),
      adminUid: parseIntSafe(env.ADMIN_UID, 0),
    },
    webgui: {
      fontSet: env.FONT_SET || "",
      title: "Fast Note Sync",
      icp: "",
      analytics: "",
    },
    shortLink: {
      baseUrl: env.SHORT_LINK_BASE_URL || "https://sink.cool",
      apiKey: env.SHORT_LINK_API_KEY || "SinkCool",
      password: env.SHORT_LINK_PASSWORD || "",
      cloaking: parseBool(env.SHORT_LINK_CLOAKING, false),
    },
    storage: {
      localFsEnabled: false, // Cloudflare Workers 无本地磁盘
      aliyunOssEnabled: true,
      awsS3Enabled: true,
      cloudflareR2Enabled: true,
      minioEnabled: true,
      webdavEnabled: true,
    },
    attachmentStatic: {
      isEnable: parseBool(env.ATTACHMENT_STATIC_ENABLE, false),
      allowedVaults,
      allowedTypes,
    },
  };
}

const RUNTIME_CONFIG_CACHE_TTL_MS = 20_000;
const runtimeConfigCache = new WeakMap<
  D1Database,
  Map<string, { config: AppConfig; expiresAt: number }>
>();

function envFingerprint(env: Env): string {
  return [
    env.RUN_MODE ?? "",
    env.AUTH_TOKEN_KEY ?? "",
    env.SHARE_TOKEN_KEY ?? "",
    env.ADMIN_UID ?? "",
    env.REGISTER_IS_ENABLE ?? "",
    env.PASSWORD_LOGIN_IS_ENABLE ?? "",
    env.CORS_ALLOWED_ORIGINS ?? "",
    env.EXT_API_URL ?? "",
    env.SHARE_BASE_URL ?? "",
    env.FILE_CHUNK_SIZE ?? "",
    env.SYNC_UP_CHUNK_NUM ?? "",
    env.SYNC_DOWN_CHUNK_NUM ?? "",
    env.PIPELINE_WINDOW_UP ?? "",
    env.PIPELINE_WINDOW_DOWN ?? "",
    env.ATTACHMENT_STATIC_ENABLE ?? "",
    env.ATTACHMENT_STATIC_ALLOWED_VAULTS ?? "",
    env.ATTACHMENT_STATIC_ALLOWED_TYPES ?? "",
    env.MACHINE_ID ?? "",
  ].join("\0");
}

/** 主动失效当前 Isolate 中对应 D1 实例的运行时配置缓存 */
export function invalidateRuntimeConfigCache(db: D1Database): void {
  runtimeConfigCache.delete(db);
}

async function ensureAutoPersistedSecret(env: Env, key: string): Promise<string> {
  const candidate = generateRandomSecretHex();
  const now = new Date().toISOString().replace("T", " ").slice(0, 19);
  await env.DB.prepare(
    "INSERT OR IGNORE INTO system_config (key, value, updated_at) VALUES (?, ?, ?)"
  )
    .bind(key, candidate, now)
    .run();
  const row = await env.DB.prepare("SELECT value FROM system_config WHERE key = ?")
    .bind(key)
    .first<{ value: string }>();
  return row?.value || candidate;
}

/** 深度合并 D1 system_config 覆盖项（带 20s Isolate 内存缓存，写配置主动失效） */
export async function loadRuntimeConfig(env: Env): Promise<AppConfig> {
  const fp = envFingerprint(env);
  const nowMs = Date.now();
  const dbCache = runtimeConfigCache.get(env.DB);
  const cached = dbCache?.get(fp);
  if (cached && cached.expiresAt > nowMs) {
    return cached.config;
  }

  const base = buildConfigFromEnv(env);
  const needAutoAuth = !env.AUTH_TOKEN_KEY?.trim();
  const needAutoShare = !env.SHARE_TOKEN_KEY?.trim();
  let loadedFromDb = false;

  try {
    const keys = ["runtime_overrides"];
    if (needAutoAuth) keys.push("auto_auth_token_key");
    if (needAutoShare) keys.push("auto_share_token_key");

    const rows = await env.DB.prepare(
      `SELECT key, value FROM system_config WHERE key IN (${keys.map(() => "?").join(",")})`
    )
      .bind(...keys)
      .all<{ key: string; value: string }>();
    loadedFromDb = true;

    const cfgMap = new Map<string, string>();
    for (const r of rows.results ?? []) {
      cfgMap.set(r.key, r.value);
    }

    // 未配置环境变量密钥时，首次原子生成 32 字节随机密钥并落库，杜绝硬编码弱密钥离线伪造
    if (needAutoAuth) {
      base.security.authTokenKey =
        cfgMap.get("auto_auth_token_key") ||
        (await ensureAutoPersistedSecret(env, "auto_auth_token_key"));
    }
    if (needAutoShare) {
      base.security.shareTokenKey =
        cfgMap.get("auto_share_token_key") ||
        (await ensureAutoPersistedSecret(env, "auto_share_token_key"));
    }

    const rawOverrides = cfgMap.get("runtime_overrides");
    if (rawOverrides) {
      const overrides = sanitizeRuntimeOverrides(
        JSON.parse(rawOverrides) as Record<string, unknown>
      ) as Partial<{
        fontSet: string;
        registerIsEnable: boolean;
        passwordLoginIsEnable: boolean;
        adminUid: number;
        softDeleteRetentionTime: string;
        syncLogRetentionTime: string;
        historyKeepVersions: number;
        historySaveDelay: string;
        uploadSessionTimeout: string;
        downloadSessionTimeout: string;
        defaultPageSize: number;
        maxPageSize: number;
        isReturnSussess: boolean;
        fileChunkSize: string;
        syncUpChunkNum: number;
        syncDownChunkNum: number;
        pipelineWindowUp: number;
        pipelineWindowDown: number;
        ftsBleveEnabled: boolean;
        ftsBleveStoreRaw: boolean;
        pullSource: string;
        pullReleaseChannel: string;
        gitName: string;
        gitEmail: string;
        customResponseHeaders: Record<string, string>;
        tokenExpiry: string;
        shareTokenExpiry: string;
        webguiLoginTokenExpiry: string;
        webguiLoginTokenBindIp: boolean;
        extApiUrl: string;
        shareBaseUrl: string;
        shortLinkBaseUrl: string;
        shortLinkApiKey: string;
        shortLinkPassword: string;
        shortLinkCloaking: boolean;
        title: string;
        icp: string;
        analytics: string;
      }>;

      if (overrides.fontSet !== undefined) base.webgui.fontSet = overrides.fontSet;
      if (overrides.title !== undefined) base.webgui.title = overrides.title;
      if (overrides.icp !== undefined) base.webgui.icp = overrides.icp;
      if (overrides.analytics !== undefined) base.webgui.analytics = overrides.analytics;
      if (overrides.registerIsEnable !== undefined) base.user.registerIsEnable = overrides.registerIsEnable;
      if (overrides.passwordLoginIsEnable !== undefined) base.user.passwordLoginIsEnable = overrides.passwordLoginIsEnable;
      if (overrides.adminUid !== undefined) base.user.adminUid = overrides.adminUid;
      if (overrides.softDeleteRetentionTime !== undefined) base.app.softDeleteRetentionTime = overrides.softDeleteRetentionTime;
      if (overrides.syncLogRetentionTime !== undefined) base.app.syncLogRetentionTime = overrides.syncLogRetentionTime;
      if (overrides.historyKeepVersions !== undefined) base.app.historyKeepVersions = overrides.historyKeepVersions;
      if (overrides.historySaveDelay !== undefined) base.app.historySaveDelay = overrides.historySaveDelay;
      if (overrides.uploadSessionTimeout !== undefined) base.app.uploadSessionTimeout = overrides.uploadSessionTimeout;
      if (overrides.downloadSessionTimeout !== undefined) base.app.downloadSessionTimeout = overrides.downloadSessionTimeout;
      if (overrides.defaultPageSize !== undefined) base.app.defaultPageSize = overrides.defaultPageSize;
      if (overrides.maxPageSize !== undefined) base.app.maxPageSize = overrides.maxPageSize;
      if (overrides.isReturnSussess !== undefined) base.app.isReturnSuccess = overrides.isReturnSussess;
      if (overrides.fileChunkSize !== undefined) base.app.fileChunkSize = overrides.fileChunkSize;
      if (overrides.syncUpChunkNum !== undefined) base.app.syncUpChunkNum = overrides.syncUpChunkNum;
      if (overrides.syncDownChunkNum !== undefined) base.app.syncDownChunkNum = overrides.syncDownChunkNum;
      if (overrides.pipelineWindowUp !== undefined) base.app.pipelineWindowUp = overrides.pipelineWindowUp;
      if (overrides.pipelineWindowDown !== undefined) base.app.pipelineWindowDown = overrides.pipelineWindowDown;
      if (overrides.ftsBleveEnabled !== undefined) base.app.ftsEnabled = overrides.ftsBleveEnabled;
      if (overrides.ftsBleveStoreRaw !== undefined) base.app.ftsStoreRaw = overrides.ftsBleveStoreRaw;
      if (overrides.pullSource !== undefined) base.app.pullSource = overrides.pullSource;
      if (overrides.pullReleaseChannel !== undefined) base.app.pullReleaseChannel = overrides.pullReleaseChannel;
      if (overrides.gitName !== undefined) base.app.gitName = overrides.gitName;
      if (overrides.gitEmail !== undefined) base.app.gitEmail = overrides.gitEmail;
      if (overrides.customResponseHeaders && typeof overrides.customResponseHeaders === "object") {
        base.server.customResponseHeaders = overrides.customResponseHeaders;
      }
      if (overrides.tokenExpiry !== undefined) base.security.tokenExpiry = overrides.tokenExpiry;
      if (overrides.shareTokenExpiry !== undefined) base.security.shareTokenExpiry = overrides.shareTokenExpiry;
      if (overrides.webguiLoginTokenExpiry !== undefined) base.security.webguiLoginTokenExpiry = overrides.webguiLoginTokenExpiry;
      if (overrides.webguiLoginTokenBindIp !== undefined) base.security.webguiLoginTokenBindIp = overrides.webguiLoginTokenBindIp;
      if (overrides.extApiUrl !== undefined) base.server.extApiUrl = overrides.extApiUrl;
      if (overrides.shareBaseUrl !== undefined) base.server.shareBaseUrl = overrides.shareBaseUrl;
      if (overrides.shortLinkBaseUrl !== undefined) base.shortLink.baseUrl = overrides.shortLinkBaseUrl;
      if (overrides.shortLinkApiKey !== undefined) base.shortLink.apiKey = overrides.shortLinkApiKey;
      if (overrides.shortLinkPassword !== undefined) base.shortLink.password = overrides.shortLinkPassword;
      if (overrides.shortLinkCloaking !== undefined) base.shortLink.cloaking = overrides.shortLinkCloaking;
    }
  } catch {
    // 忽略首次未初始化表时的错误
  }

  if (loadedFromDb) {
    let perDb = runtimeConfigCache.get(env.DB);
    if (!perDb) {
      perDb = new Map();
      runtimeConfigCache.set(env.DB, perDb);
    }
    if (perDb.size >= 8) perDb.clear();
    perDb.set(fp, { config: base, expiresAt: nowMs + RUNTIME_CONFIG_CACHE_TTL_MS });
  }
  return base;
}

/** 保存动态配置覆盖项到 D1（仅写入通过白名单校验的字段，并立即失效配置缓存） */
export async function saveRuntimeOverrides(
  env: Env,
  patch: Record<string, unknown>
): Promise<Record<string, unknown>> {
  const sanitizedPatch = sanitizeRuntimeOverrides(patch);
  let existing: Record<string, unknown> = {};
  try {
    const row = await env.DB.prepare(
      "SELECT value FROM system_config WHERE key = ?"
    ).bind("runtime_overrides").first<{ value: string }>();
    if (row?.value) {
      existing = sanitizeRuntimeOverrides(
        JSON.parse(row.value) as Record<string, unknown>
      );
    }
  } catch {
    existing = {};
  }
  const merged = { ...existing, ...sanitizedPatch };
  const now = new Date().toISOString().replace("T", " ").slice(0, 19);
  await env.DB.prepare(
    "INSERT INTO system_config (key, value, updated_at) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at"
  ).bind("runtime_overrides", JSON.stringify(merged), now).run();
  invalidateRuntimeConfigCache(env.DB);
  return sanitizedPatch;
}
