import type { Context } from "hono";
import type { AppConfig, Env } from "../types/env";
import { Codes, type AppCode } from "../lib/code";
import { verifyVaultAccess } from "../lib/permission";
import { toSafeAppCode } from "../lib/security";
import type { ShareEntity, UserEntity } from "../lib/token";
import type { ClientMeta } from "../services/types";

export interface AppVariables {
  config: AppConfig;
  lang: string;
  traceId: string;
  user?: UserEntity;
  scope?: string;
  vaults?: string;
  tokenIssueType?: number;
  tokenClientType?: string;
  shareEntity?: ShareEntity;
  shareToken?: string;
}

export type AppContext = Context<{ Bindings: Env; Variables: AppVariables }>;

/** 统一输出符合原版 pkg/app.Res 的 JSON 响应（HTTP 状态码恒为 200，业务码在 JSON code 中） */
export function respond(c: AppContext, codeObj: AppCode) {
  const lang = c.get("lang") || "en";
  return c.json(codeObj.toRes(lang), 200);
}

/** 统一输出脱敏后的异常响应（release 模式屏蔽内部 SQL/R2 异常详情） */
export function respondError(c: AppContext, fallback: AppCode, err: unknown) {
  return respond(c, toSafeAppCode(c.get("config"), fallback, err));
}

/** 校验当前 Token 是否允许访问指定 Vault（覆盖 JSON/Form Body 与 historyId 等非 Query 场景） */
export function assertVaultAccess(c: AppContext, vault: string): void {
  const allowed = c.get("vaults") || "";
  if (allowed && !verifyVaultAccess(allowed, vault)) {
    throw Codes.ErrorAuthTokenScopeRestricted.withDetails(`Vault access restricted: ${vault}`);
  }
}
export function respondList(
  c: AppContext,
  codeObj: AppCode,
  list: unknown[],
  totalRows: number,
  page: number,
  pageSize: number
) {
  const lang = c.get("lang") || "en";
  const payload = codeObj
    .withData({
      list,
      pager: {
        page,
        pageSize,
        totalRows,
      },
    })
    .toRes(lang);
  return c.json(payload, 200);
}

export function getClientType(c: AppContext): string {
  return c.req.header("x-client") || c.req.query("client") || "";
}

export function getClientMeta(c: AppContext): ClientMeta {
  const rawName = c.req.header("x-client-name") || "";
  let clientName = rawName;
  try {
    if (rawName) clientName = decodeURIComponent(rawName);
  } catch {
    clientName = rawName;
  }
  return {
    clientType: getClientType(c),
    clientName,
    clientVersion: c.req.header("x-client-version") || "",
  };
}

export function getClientIP(c: AppContext): string {
  const cfIp = c.req.header("CF-Connecting-IP")?.trim();
  if (cfIp) return cfIp === "::1" ? "127.0.0.1" : cfIp;

  // 非 debug 模式下不轻信客户端可伪造的 X-Forwarded-For / X-Real-IP
  if (c.get("config")?.runMode === "debug") {
    const devIp =
      c.req.header("X-Real-IP")?.trim() ||
      c.req.header("X-Forwarded-For")?.split(",")[0]?.trim() ||
      "127.0.0.1";
    return devIp === "::1" ? "127.0.0.1" : devIp;
  }
  return "127.0.0.1";
}

export function parsePageParams(c: AppContext): { page: number; pageSize: number } {
  const pageRaw = c.req.query("page") || "1";
  const psRaw = c.req.query("pageSize") || c.req.query("page_size") || "10";
  const page = Math.max(1, Number.parseInt(pageRaw, 10) || 1);
  const maxPs = c.get("config")?.app.maxPageSize ?? 100;
  const ps = Math.min(maxPs, Math.max(1, Number.parseInt(psRaw, 10) || 10));
  return { page, pageSize: ps };
}

export function isAdminUser(c: AppContext): boolean {
  const user = c.get("user");
  if (!user || user.uid <= 0) return false;
  const adminUid = c.get("config").user.adminUid;
  // adminUid 未显式配置（0）时仅允许首位初始化账号 uid=1 担任管理员，阻断全站任意注册提权
  return adminUid > 0 ? user.uid === adminUid : user.uid === 1;
}

/** 兼容 Query + JSON body / form-urlencoded / multipart 参数合并解析（对齐 Gin BindAndValid） */
export async function parseBodyOrQuery<T extends Record<string, unknown>>(c: AppContext): Promise<T> {
  const merged: Record<string, unknown> = {};
  const url = new URL(c.req.url);
  for (const [k, v] of url.searchParams.entries()) {
    merged[k] = v;
  }

  const contentType = (c.req.header("Content-Type") || "").toLowerCase();
  if (contentType.includes("application/json")) {
    try {
      const text = await c.req.text();
      if (text.trim()) {
        const json = JSON.parse(text);
        if (json && typeof json === "object" && !Array.isArray(json)) {
          Object.assign(merged, json as Record<string, unknown>);
        }
      }
    } catch {
      // 忽略空或非法 JSON body，保留 query 参数
    }
  } else if (
    contentType.includes("application/x-www-form-urlencoded") ||
    contentType.includes("multipart/form-data")
  ) {
    try {
      const form = await c.req.parseBody();
      Object.assign(merged, form as Record<string, unknown>);
    } catch {
      // 忽略空表单 body，保留 query 参数
    }
  }
  return merged as T;
}

export function toBool(v: unknown): boolean {
  if (typeof v === "boolean") return v;
  if (typeof v === "number") return v !== 0;
  if (typeof v === "string") return v.toLowerCase() === "true" || v === "1";
  return false;
}

export function toNum(v: unknown, fallback = 0): number {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    if (Number.isFinite(n)) return n;
  }
  return fallback;
}
