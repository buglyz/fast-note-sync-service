import { Codes } from "./code";
import { getBaseName, getFileExt } from "./path";

/** 校验 Cloudflare R2 Account ID（仅允许合法 DNS 标签字符，防止主机名注入） */
export function validateR2AccountId(accountId: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9-]{0,62}$/.test(accountId.trim());
}

function isPrivateOrReservedIpv4(ip: string): boolean {
  const parts = ip.split(".");
  if (parts.length !== 4) return false;
  const nums = parts.map((p) => Number(p));
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a, b] = nums;
  if (a === 0 || a === 10 || a === 127 || a >= 224) return true;
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a === 169 && b === 254) return true; // link-local & cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 0 && nums[2] === 0) return true;
  if (a === 192 && b === 168) return true;
  if (a === 198 && (b === 18 || b === 19)) return true;
  return false;
}

function isPrivateOrReservedIpv6(rawHost: string): boolean {
  const host = rawHost.replace(/^\[|\]$/g, "").toLowerCase();
  if (!host.includes(":")) return false;
  if (host === "::" || host === "::1") return true;
  if (host.startsWith("fc") || host.startsWith("fd")) return true; // ULA
  if (/^fe[89ab]/.test(host)) return true; // link-local
  if (host.startsWith("ff")) return true; // multicast
  if (host.startsWith("::ffff:")) {
    const mapped = host.slice("::ffff:".length);
    if (mapped.includes(".")) return isPrivateOrReservedIpv4(mapped);
    const hexParts = mapped.split(":");
    if (hexParts.length === 2) {
      const hi = Number.parseInt(hexParts[0], 16);
      const lo = Number.parseInt(hexParts[1], 16);
      if (Number.isFinite(hi) && Number.isFinite(lo)) {
        const ipv4 = `${(hi >> 8) & 0xff}.${hi & 0xff}.${(lo >> 8) & 0xff}.${lo & 0xff}`;
        return isPrivateOrReservedIpv4(ipv4);
      }
    }
    return true;
  }
  return false;
}

/** 校验外部出站 URL 安全性，拦截私网、环回、云元数据及非法协议（防 SSRF） */
export function assertSafeExternalUrl(
  rawUrl: string,
  opts: { allowHttp?: boolean; fieldName?: string } = {}
): URL {
  const label = opts.fieldName ?? "URL";
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw Codes.ErrorInvalidParams.withDetails(`Invalid ${label}`);
  }

  const allowedProtocols = opts.allowHttp ? ["https:", "http:"] : ["https:"];
  if (!allowedProtocols.includes(parsed.protocol)) {
    throw Codes.ErrorInvalidParams.withDetails(`Unsupported ${label} protocol: ${parsed.protocol}`);
  }
  if (parsed.username || parsed.password) {
    throw Codes.ErrorInvalidParams.withDetails(`${label} must not contain embedded credentials`);
  }

  const host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  if (
    !host ||
    host === "localhost" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    host === "metadata.google.internal" ||
    (!host.includes(".") && !host.includes(":"))
  ) {
    throw Codes.ErrorInvalidParams.withDetails(`Blocked internal or non-public host in ${label}`);
  }

  if (isPrivateOrReservedIpv4(host) || isPrivateOrReservedIpv6(host)) {
    throw Codes.ErrorInvalidParams.withDetails(`Blocked private or reserved IP in ${label}`);
  }

  return parsed;
}

/** 带强制超时与可选 3xx 重定向阻断的出站 fetch 封装 */
export async function fetchWithTimeout(
  input: string | URL,
  init: RequestInit & { timeoutMs?: number; blockRedirects?: boolean } = {}
): Promise<Response> {
  const { timeoutMs = 15_000, blockRedirects = false, ...rest } = init;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  const reqInit: RequestInit = {
    ...rest,
    signal: controller.signal,
    ...(blockRedirects ? { redirect: "manual" } : {}),
  };

  try {
    const res = await fetch(input, reqInit);
    if (blockRedirects && res.status >= 300 && res.status < 400) {
      throw new Error(`Outbound redirect (${res.status}) blocked for security`);
    }
    return res;
  } finally {
    clearTimeout(timer);
  }
}

const DANGEROUS_EXTENSIONS = new Set([
  ".html",
  ".htm",
  ".xhtml",
  ".svg",
  ".xml",
  ".js",
  ".mjs",
  ".cjs",
  ".swf",
]);

const DANGEROUS_CONTENT_TYPES = [
  "text/html",
  "application/xhtml+xml",
  "image/svg+xml",
  "application/xml",
  "text/xml",
  "application/javascript",
  "text/javascript",
  "application/ecmascript",
];

/** 判断附件是否具备同源脚本执行/存储型 XSS 风险 */
export function isDangerousActiveContent(contentType: string, filePath: string): boolean {
  const ext = getFileExt(filePath);
  if (DANGEROUS_EXTENSIONS.has(ext)) return true;
  const ct = contentType.toLowerCase();
  return DANGEROUS_CONTENT_TYPES.some((t) => ct.startsWith(t));
}

function encodeContentDispositionFilename(filePath: string): string {
  const rawName = (getBaseName(filePath) || "download").replace(/[\r\n"]/g, "_");
  const asciiFallback = rawName.replace(/[^\x20-\x7e]/g, "_") || "download";
  const encoded = encodeURIComponent(rawName).replace(
    /[!'()*]/g,
    (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`
  );
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

/** 构造安全的附件响应头（阻断私有缓存泄露、MIME 嗅探及 HTML/SVG 同源 XSS） */
export function buildSafeAttachmentHeaders(opts: {
  contentType: string;
  filePath: string;
  etag: string;
  mtime?: number;
  cacheControl: string;
  vary?: string;
}): Headers {
  const headers = new Headers();
  headers.set("Content-Type", opts.contentType);
  headers.set("Cache-Control", opts.cacheControl);
  headers.set("ETag", opts.etag);
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Referrer-Policy", "no-referrer");
  if (opts.vary) {
    headers.set("Vary", opts.vary);
  }
  if (opts.mtime !== undefined && Number.isFinite(opts.mtime) && opts.mtime > 0) {
    headers.set("Last-Modified", new Date(opts.mtime).toUTCString());
  }
  if (isDangerousActiveContent(opts.contentType, opts.filePath)) {
    headers.set("Content-Security-Policy", "sandbox; default-src 'none'");
    headers.set("Content-Disposition", encodeContentDispositionFilename(opts.filePath));
  }
  return headers;
}

/** 安全转义嵌入 HTML `<script>` 块的 JSON 字符串，防止 `</script>` 闭合注入 */
export function escapeScriptJson(value: unknown): string {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}
