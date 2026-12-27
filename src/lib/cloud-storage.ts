import { encodeBasicAuth, encodeRfc3986 } from "./encoding";
import { bytesToHex, sha256Hex } from "./hash";
import { assertSafeExternalUrl, fetchWithTimeout, validateR2AccountId } from "./security";

export interface RemoteStorageConfig {
  type: string; // "s3" | "aws-s3" | "r2" | "cloudflare-r2" | "oss" | "aliyun-oss" | "minio" | "webdav"
  endpoint: string;
  region: string;
  accountId: string;
  bucketName: string;
  accessKeyId: string;
  accessKeySecret: string;
  customPath: string;
  user: string;
  password: string;
}

const enc = new TextEncoder();

async function hmacRaw(key: Uint8Array, msg: string): Promise<Uint8Array> {
  const k = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(msg)));
}

function encodeS3Path(key: string): string {
  return key
    .split("/")
    .filter((s) => s.length > 0)
    .map((s) => encodeRfc3986(s))
    .join("/");
}

function buildS3Url(cfg: RemoteStorageConfig, objectKey: string): { url: URL; region: string } {
  const cleanKey = encodeS3Path(
    [cfg.customPath.replace(/^\/+|\/+$/g, ""), objectKey.replace(/^\/+/, "")]
      .filter(Boolean)
      .join("/")
  );
  const t = cfg.type.toLowerCase();
  let base = cfg.endpoint.trim();

  if ((t === "r2" || t === "cloudflare-r2") && !base && cfg.accountId) {
    const accountId = cfg.accountId.trim();
    if (!validateR2AccountId(accountId)) {
      throw new Error("Invalid Cloudflare R2 accountId");
    }
    base = `https://${accountId}.r2.cloudflarestorage.com`;
  } else if ((t === "s3" || t === "aws-s3") && !base) {
    const safeRegion = (cfg.region || "us-east-1").trim();
    if (!/^[a-z0-9-]+$/i.test(safeRegion)) {
      throw new Error("Invalid S3 region");
    }
    base = `https://s3.${safeRegion}.amazonaws.com`;
  }
  if (!base) {
    throw new Error("Storage endpoint is required");
  }
  if (!/^https?:\/\//i.test(base)) {
    base = `https://${base}`;
  }
  base = base.replace(/\/+$/, "");

  const bucket = cfg.bucketName.trim();
  const fullUrlStr = bucket
    ? `${base}/${encodeRfc3986(bucket)}/${cleanKey}`
    : `${base}/${cleanKey}`;
  const fullUrl = assertSafeExternalUrl(fullUrlStr, {
    allowHttp: true,
    fieldName: "storage endpoint",
  });
  const region = cfg.region || (t.includes("r2") ? "auto" : "us-east-1");
  return { url: fullUrl, region };
}

/** 纯 WebCrypto AWS Signature V4 签名请求（兼容 S3 / R2 / MinIO / 阿里云 OSS S3兼容端点） */
async function signedS3Request(
  cfg: RemoteStorageConfig,
  method: "PUT" | "HEAD" | "GET" | "DELETE",
  objectKey: string,
  body?: Uint8Array,
  contentType = "application/octet-stream"
): Promise<Response> {
  const { url, region } = buildS3Url(cfg, objectKey);
  const now = new Date();
  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, "");
  const dateStamp = amzDate.slice(0, 8);
  const payloadHash = await sha256Hex(body ?? new Uint8Array(0));

  const canonicalHeaders = `host:${url.host}\nx-amz-content-sha256:${payloadHash}\nx-amz-date:${amzDate}\n`;
  const signedHeaders = "host;x-amz-content-sha256;x-amz-date";
  const canonicalRequest = [
    method,
    url.pathname,
    url.search ? url.search.slice(1) : "",
    canonicalHeaders,
    signedHeaders,
    payloadHash,
  ].join("\n");

  const scope = `${dateStamp}/${region}/s3/aws4_request`;
  const stringToSign = [
    "AWS4-HMAC-SHA256",
    amzDate,
    scope,
    await sha256Hex(canonicalRequest),
  ].join("\n");

  const kDate = await hmacRaw(enc.encode(`AWS4${cfg.accessKeySecret}`), dateStamp);
  const kRegion = await hmacRaw(kDate, region);
  const kService = await hmacRaw(kRegion, "s3");
  const kSigning = await hmacRaw(kService, "aws4_request");
  const signature = bytesToHex(await hmacRaw(kSigning, stringToSign));

  const headers: Record<string, string> = {
    "x-amz-date": amzDate,
    "x-amz-content-sha256": payloadHash,
    Authorization: `AWS4-HMAC-SHA256 Credential=${cfg.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
  };
  if (method === "PUT") {
    headers["Content-Type"] = contentType;
  }

  return fetchWithTimeout(url.toString(), {
    method,
    headers,
    body: method === "PUT" ? body : undefined,
    timeoutMs: method === "PUT" ? 30_000 : 15_000,
    blockRedirects: true,
  });
}

async function webdavRequest(
  cfg: RemoteStorageConfig,
  method: string,
  relPath: string,
  body?: Uint8Array,
  contentType = "application/octet-stream"
): Promise<Response> {
  let base = cfg.endpoint.trim().replace(/\/+$/, "");
  if (!base) {
    throw new Error("WebDAV endpoint is required");
  }
  if (!/^https?:\/\//i.test(base)) base = `https://${base}`;
  const fullPath = [cfg.customPath.replace(/^\/+|\/+$/g, ""), relPath.replace(/^\/+/, "")]
    .filter(Boolean)
    .map((p) => encodeS3Path(p))
    .join("/");
  const targetUrl = assertSafeExternalUrl(fullPath ? `${base}/${fullPath}` : `${base}/`, {
    allowHttp: true,
    fieldName: "WebDAV endpoint",
  });

  const headers: Record<string, string> = {};
  if (cfg.user || cfg.password) {
    headers.Authorization = encodeBasicAuth(cfg.user, cfg.password);
  }
  if (method === "PUT") {
    headers["Content-Type"] = contentType;
  }
  if (method === "PROPFIND") {
    headers.Depth = "0";
  }

  return fetchWithTimeout(targetUrl.toString(), {
    method,
    headers,
    body: method === "PUT" ? body : undefined,
    timeoutMs: method === "PUT" ? 30_000 : 15_000,
    blockRedirects: true,
  });
}

async function ensureWebdavParentDirs(cfg: RemoteStorageConfig, relPath: string): Promise<void> {
  const parts = relPath.replace(/^\/+/, "").split("/").filter(Boolean);
  if (parts.length <= 1) return;
  let cur = "";
  for (let i = 0; i < parts.length - 1; i++) {
    cur = cur ? `${cur}/${parts[i]}` : parts[i];
    await webdavRequest(cfg, "MKCOL", cur).catch(() => {});
  }
}

/** 校验远程存储连通性 */
export async function validateRemoteStorage(cfg: RemoteStorageConfig): Promise<void> {
  const t = cfg.type.toLowerCase();
  if (t === "webdav") {
    const res = await webdavRequest(cfg, "PROPFIND", "");
    if (!res.ok && res.status !== 207) {
      throw new Error(`WebDAV validation failed with HTTP ${res.status}`);
    }
    return;
  }
  if (t === "local-fs" || t === "localfs") {
    throw new Error("local-fs is not supported on Cloudflare Workers; please use R2/S3/OSS/MinIO/WebDAV");
  }

  const probeKey = `.fns-probe-${Date.now()}`;
  const putRes = await signedS3Request(cfg, "PUT", probeKey, enc.encode("ok"), "text/plain");
  if (!putRes.ok) {
    throw new Error(`Object storage validation failed with HTTP ${putRes.status}`);
  }
  await signedS3Request(cfg, "DELETE", probeKey).catch(() => {});
}

/** 上传文件到远程存储（WebDAV 或 S3/R2/OSS/MinIO） */
export async function uploadToRemoteStorage(
  cfg: RemoteStorageConfig,
  objectKey: string,
  data: Uint8Array,
  contentType = "application/octet-stream"
): Promise<void> {
  const t = cfg.type.toLowerCase();
  if (t === "webdav") {
    await ensureWebdavParentDirs(cfg, objectKey);
    const res = await webdavRequest(cfg, "PUT", objectKey, data, contentType);
    if (!res.ok) {
      throw new Error(`WebDAV upload failed (${res.status}) for ${objectKey}`);
    }
    return;
  }

  const res = await signedS3Request(cfg, "PUT", objectKey, data, contentType);
  if (!res.ok) {
    throw new Error(`S3/R2/OSS upload failed (${res.status}) for ${objectKey}`);
  }
}
