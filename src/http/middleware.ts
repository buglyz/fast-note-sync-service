import type { MiddlewareHandler } from "hono";
import { buildConfigFromEnv, loadRuntimeConfig, type Env } from "../types/env";
import { resolveServerVersionInfo } from "../lib/version";
import { Codes, isAppCode } from "../lib/code";
import { isWebGUIClient, matchWildcard, verifyPermissions, verifyVaultAccess } from "../lib/permission";
import { parseUserToken } from "../lib/token";
import { TokenService } from "../services/token-service";
import { ShareService } from "../services/share-service";
import {
  getClientIP,
  getClientMeta,
  getClientType,
  respond,
  type AppContext,
  type AppVariables,
} from "./context";

type MW = MiddlewareHandler<{ Bindings: Env; Variables: AppVariables }>;

function shouldSkipDbConfig(method: string, pathname: string): boolean {
  if (method === "OPTIONS") return true;
  if (method !== "GET" && method !== "HEAD") return false;
  return (
    pathname === "/" ||
    pathname === "/webgui" ||
    pathname === "/favicon.ico" ||
    pathname === "/robots.txt" ||
    pathname.startsWith("/assets/") ||
    pathname.startsWith("/static/")
  );
}

/** 加载运行时配置、语言、TraceID 与 CORS 头 */
export const baseMiddleware: MW = async (c, next) => {
  const reqPath = new URL(c.req.url).pathname;
  const config = shouldSkipDbConfig(c.req.method, reqPath)
    ? buildConfigFromEnv(c.env)
    : await loadRuntimeConfig(c.env);
  c.set("config", config);

  const rawLang =
    c.req.query("lang") ||
    c.req.header("lang") ||
    c.req.header("Accept-Language")?.split(",")[0] ||
    "en";
  c.set("lang", rawLang.toLowerCase().replace(/-/g, "_"));

  const traceId =
    c.req.header("X-Trace-ID") ||
    c.req.header("X-Request-ID") ||
    crypto.randomUUID();
  c.set("traceId", traceId);
  c.header("X-Trace-ID", traceId);
  c.header("X-App-Name", "fast-note-sync-service");
  c.header("X-App-Version", resolveServerVersionInfo(c.env).version);
  // 基础安全响应头
  c.header("X-Content-Type-Options", "nosniff");
  c.header("X-Frame-Options", "SAMEORIGIN");
  c.header("Referrer-Policy", "no-referrer");

  // CORS 处理：通配符模式不反射 Origin 且不开启 Credentials；白名单模式严格匹配并输出 Vary: Origin
  const origin = c.req.header("Origin");
  if (origin) {
    const allowed = config.server.corsAllowedOrigins;
    if (allowed.length === 0 || allowed.includes("*")) {
      c.header("Access-Control-Allow-Origin", "*");
      c.header(
        "Access-Control-Allow-Headers",
        "Authorization, Content-Type, Token, token, Share-Token, lang, x-client, x-client-name, x-client-version, X-Default-Vault-Name, X-Client, X-Client-Name, X-Client-Version, Mcp-Session-Id"
      );
      c.header("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS, HEAD");
      c.header("Access-Control-Expose-Headers", "X-Trace-ID, Mcp-Session-Id, ETag");
    } else {
      c.header("Vary", "Origin");
      if (allowed.includes(origin)) {
        c.header("Access-Control-Allow-Origin", origin);
        c.header("Access-Control-Allow-Credentials", "true");
        c.header(
          "Access-Control-Allow-Headers",
          "Authorization, Content-Type, Token, token, Share-Token, lang, x-client, x-client-name, x-client-version, X-Default-Vault-Name, X-Client, X-Client-Name, X-Client-Version, Mcp-Session-Id"
        );
        c.header("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS, HEAD");
        c.header("Access-Control-Expose-Headers", "X-Trace-ID, Mcp-Session-Id, ETag");
      }
    }
  }

  if (c.req.method === "OPTIONS") {
    return c.body(null, 204);
  }

  await next();

  // 对路由直接返回原生 new Response(...) 的响应补齐基础安全头（忽略只读资产响应头异常）
  try {
    if (!c.res.headers.has("X-Content-Type-Options")) {
      c.res.headers.set("X-Content-Type-Options", "nosniff");
    }
    if (!c.res.headers.has("X-Frame-Options")) {
      c.res.headers.set("X-Frame-Options", "SAMEORIGIN");
    }
    if (!c.res.headers.has("Referrer-Policy")) {
      c.res.headers.set("Referrer-Policy", "no-referrer");
    }
  } catch {
    // 只读 Response（如 ASSETS 静态响应）跳过原地修改
  }
};

export function extractUserAuthToken(c: AppContext): string {
  const auth = c.req.header("Authorization") || "";
  if (auth.startsWith("Bearer ")) return auth.slice(7).trim();
  if (auth && !auth.includes(" ")) return auth.trim();
  const headerToken = c.req.header("Token") || c.req.header("token") || "";
  if (headerToken) return headerToken;
  // 仅对直链文件下载端点放行 Query ?token=，避免凭证出现在普通 API URL 日志中
  const reqPath = new URL(c.req.url).pathname;
  if ((c.req.method === "GET" || c.req.method === "HEAD") && reqPath === "/api/file") {
    return c.req.query("token") || "";
  }
  return "";
}

/** 用户 Token 认证 + 3D-RBAC + Vault 访问控制中间件（完全对齐 internal/middleware/user_auth_token.go） */
export const userAuthMiddleware: MW = async (c, next) => {
  const token = extractUserAuthToken(c);
  if (!token) {
    return respond(c, Codes.ErrorNotUserAuthToken);
  }

  const config = c.get("config");
  const tokenSvc = new TokenService(c.env, config);

  let user;
  try {
    user = await parseUserToken(token, config.security.authTokenKey, config.machineId);
  } catch (e) {
    return respond(c, isAppCode(e) ? e : Codes.ErrorInvalidUserAuthToken);
  }

  let dbToken;
  try {
    dbToken = await tokenSvc.getActiveToken(user.uid, user.tokenId);
  } catch (e) {
    return respond(c, isAppCode(e) ? e : Codes.ErrorInvalidUserAuthToken);
  }
  if (!dbToken) {
    return respond(c, Codes.ErrorInvalidUserAuthToken);
  }

  if (dbToken.token_string && user.nonce !== dbToken.token_string) {
    return respond(c, Codes.ErrorInvalidUserAuthToken.withDetails("Token has been rotated"));
  }

  const reqPath = new URL(c.req.url).pathname;
  const method = c.req.method;
  const isRead = method === "GET" || method === "HEAD" || method === "OPTIONS";

  let reqClientType = getClientType(c);
  if (!reqClientType && dbToken.issue_type === 1 && reqPath === "/api/file" && isRead) {
    reqClientType = dbToken.client_type;
  }

  if (dbToken.issue_type === 1 && !matchWildcard(dbToken.client_type, reqClientType)) {
    return respond(c, Codes.ErrorAuthTokenClientRestricted.withDetails("Client mismatch"));
  }

  const ua = c.req.header("User-Agent") || "";
  if (dbToken.user_agent && !matchWildcard(dbToken.user_agent, ua)) {
    return respond(c, Codes.ErrorAuthTokenUARestricted.withDetails("User-Agent mismatch"));
  }

  const ip = getClientIP(c);
  if (dbToken.bound_ip && !matchWildcard(dbToken.bound_ip, ip)) {
    return respond(c, Codes.ErrorAuthTokenIPRestricted.withDetails("IP mismatch"));
  }

  let resource = "";
  if ((reqPath === "/api/vault" && isRead) || reqPath.startsWith("/api/note") || reqPath.startsWith("/api/folder")) {
    resource = "note";
  } else if (reqPath.startsWith("/api/file") || reqPath.startsWith("/api/storage")) {
    resource = "file";
  } else if (reqPath.startsWith("/api/setting") || reqPath.startsWith("/api/admin/config")) {
    resource = "config";
  }
  const fn = resource ? `${resource}_${isRead ? "r" : "w"}` : "";
  const protocol = reqPath.startsWith("/api/mcp") ? "mcp" : "rest";

  if (reqPath !== "/api/health" && !verifyPermissions(dbToken.scope, protocol, reqClientType, fn)) {
    const resPath = c.req.query("path") || c.req.query("name") || reqPath;
    return respond(
      c,
      Codes.ErrorAuthTokenScopeRestricted.withDetails(`Permission denied: ${resPath}`)
    );
  }

  if (dbToken.vaults) {
    const qVault = c.req.query("vault") || "";
    if (qVault && !verifyVaultAccess(dbToken.vaults, qVault)) {
      return respond(
        c,
        Codes.ErrorAuthTokenScopeRestricted.withDetails(`Vault access restricted: ${qVault}`)
      );
    }
  }

  c.set("user", user);
  c.set("scope", dbToken.scope);
  c.set("vaults", dbToken.vaults);
  c.set("tokenIssueType", dbToken.issue_type);
  c.set("tokenClientType", dbToken.client_type);

  const clientMeta = getClientMeta(c);
  const logPromise = tokenSvc.recordAccessLog({
    tokenId: dbToken.id,
    uid: dbToken.uid,
    protocol,
    client: reqClientType,
    clientName: clientMeta.clientName,
    clientVersion: clientMeta.clientVersion,
    ip,
    ua,
    statusCode: 200,
  });
  try {
    c.executionCtx.waitUntil(logPromise);
  } catch {
    void logPromise;
  }

  await next();
};

/** 仅限 WebGUI 访问控制中间件（对齐 internal/middleware/webgui_auth.go） */
export const requireWebGUIMiddleware: MW = async (c, next) => {
  const config = c.get("config");
  if (config.runMode === "debug") {
    await next();
    return;
  }

  if (!isWebGUIClient(getClientType(c))) {
    return respond(
      c,
      Codes.ErrorAuthTokenClientRestricted.withDetails("This action is restricted to webgui client only")
    );
  }

  const issueType = c.get("tokenIssueType");
  const tokenClientType = c.get("tokenClientType");
  if (issueType !== undefined) {
    if (issueType !== 1) {
      return respond(
        c,
        Codes.ErrorAuthTokenClientRestricted.withDetails(
          "Manual API tokens are not allowed to access WebGUI-only endpoints"
        )
      );
    }
    if (!matchWildcard("webgui", tokenClientType || "")) {
      return respond(
        c,
        Codes.ErrorAuthTokenClientRestricted.withDetails("Token client type does not match webgui")
      );
    }
  }

  await next();
};

/** 分享 Token 鉴权中间件（对齐 internal/middleware/share_auth_token.go） */
export const shareAuthMiddleware: MW = async (c, next) => {
  const token =
    c.req.header("Share-Token") ||
    c.req.query("shareToken") ||
    c.req.query("share_token") ||
    "";
  if (!token) {
    return respond(c, Codes.ErrorInvalidAuthToken);
  }

  const rid = c.req.query("id") || "";
  if (!rid) {
    return respond(c, Codes.ErrorInvalidParams);
  }

  const reqPath = new URL(c.req.url).pathname;
  const rtp: "note" | "file" = reqPath.includes("/file") ? "file" : "note";
  const password = c.req.query("password") || "";

  try {
    const shareSvc = new ShareService(c.env, c.get("config"));
    const entity = await shareSvc.verifyShare(token, rid, rtp, password);
    c.set("shareEntity", entity);
    c.set("shareToken", token);
    await next();
  } catch (e) {
    return respond(c, isAppCode(e) ? e : Codes.ErrorShareNotFound);
  }
};
