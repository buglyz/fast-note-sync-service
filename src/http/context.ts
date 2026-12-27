import type { Context } from "hono";
import type { AppConfig, Env } from "../types/env";
import type { AppCode } from "../lib/code";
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

/** 统一输出分页列表响应（对齐 pkg/app.ToResponseList） */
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
  const ip =
    c.req.header("CF-Connecting-IP") ||
    c.req.header("X-Real-IP") ||
    c.req.header("X-Forwarded-For")?.split(",")[0]?.trim() ||
    "127.0.0.1";
  return ip === "::1" ? "127.0.0.1" : ip;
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
  return adminUid === 0 || user.uid === adminUid;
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
