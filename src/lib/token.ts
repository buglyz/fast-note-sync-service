import { Codes } from "./code";
import { base64UrlDecode, base64UrlEncode } from "./encoding";
import { timingSafeEqualBytes } from "./security";

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

export const DEFAULT_TOKEN_ISSUER = "fast-note-sync-service";

export interface UserEntity {
  uid: number;
  nickname: string;
  tokenId: number;
  nonce: string;
  iss?: string;
  sub?: string;
  jti?: string;
  exp?: number;
  iat?: number;
  nbf?: number;
}

export interface ShareEntity {
  sid: number;
  uid: number;
  resources: Record<string, string[]>;
  expiresAt: Date;
}

async function hmacSha256(keyBytes: Uint8Array, data: Uint8Array): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    keyBytes,
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"]
  );
  const sig = await crypto.subtle.sign("HMAC", key, data);
  return new Uint8Array(sig);
}

/** 生成兼容原版 golang-jwt HS256 的用户 JWT Token */
export async function generateUserToken(opts: {
  uid: number;
  nickname: string;
  tokenId: number;
  nonce: string;
  secretKey: string;
  machineId: string;
  expiryMs: number;
  issuer?: string;
}): Promise<string> {
  const nowSec = Math.floor(Date.now() / 1000);
  const expSec = nowSec + Math.max(1, Math.floor(opts.expiryMs / 1000));
  const header = { alg: "HS256", typ: "JWT" };
  const payload = {
    uid: opts.uid,
    nickname: opts.nickname,
    tokenId: opts.tokenId,
    nonce: opts.nonce,
    iss: opts.issuer || DEFAULT_TOKEN_ISSUER,
    sub: "user-token",
    jti: String(opts.uid),
    exp: expSec,
    nbf: nowSec,
    iat: nowSec,
  };

  const signingInput = `${base64UrlEncode(textEncoder.encode(JSON.stringify(header)))}.${base64UrlEncode(textEncoder.encode(JSON.stringify(payload)))}`;
  const keyBytes = textEncoder.encode(`${opts.secretKey}_${opts.machineId}`);
  const sig = await hmacSha256(keyBytes, textEncoder.encode(signingInput));
  return `${signingInput}.${base64UrlEncode(sig)}`;
}

/** 解析并校验用户 JWT Token（100% 兼容原版 ParseTokenWithKey，强制校验 exp 与 nbf） */
export async function parseUserToken(
  tokenString: string,
  secretKey: string,
  machineId: string
): Promise<UserEntity> {
  const parts = tokenString.split(".");
  if (parts.length !== 3) {
    throw Codes.ErrorInvalidUserAuthToken;
  }

  let header: { alg?: string };
  let payload: UserEntity;
  try {
    header = JSON.parse(textDecoder.decode(base64UrlDecode(parts[0]))) as { alg?: string };
    payload = JSON.parse(textDecoder.decode(base64UrlDecode(parts[1]))) as UserEntity;
  } catch {
    throw Codes.ErrorInvalidUserAuthToken;
  }

  if (header.alg !== "HS256") {
    throw Codes.ErrorInvalidUserAuthToken;
  }

  const signingInput = `${parts[0]}.${parts[1]}`;
  const keyBytes = textEncoder.encode(`${secretKey}_${machineId}`);
  const expectedSig = await hmacSha256(keyBytes, textEncoder.encode(signingInput));
  let actualSig: Uint8Array;
  try {
    actualSig = base64UrlDecode(parts[2]);
  } catch {
    throw Codes.ErrorInvalidUserAuthToken;
  }

  if (!timingSafeEqualBytes(expectedSig, actualSig)) {
    throw Codes.ErrorInvalidUserAuthToken;
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== "number" || !Number.isFinite(payload.exp)) {
    throw Codes.ErrorInvalidUserAuthToken;
  }
  if (nowSec > payload.exp) {
    throw Codes.ErrorTokenExpired;
  }
  if (typeof payload.nbf === "number" && Number.isFinite(payload.nbf) && nowSec < payload.nbf - 60) {
    throw Codes.ErrorInvalidUserAuthToken;
  }

  // 兼容 jti 或 uid 提取
  const uid = typeof payload.uid === "number" && payload.uid > 0
    ? payload.uid
    : Number.parseInt(String(payload.jti ?? "0"), 10);

  if (!Number.isFinite(uid) || uid <= 0) {
    throw Codes.ErrorInvalidUserAuthToken;
  }

  return {
    ...payload,
    uid,
    tokenId: typeof payload.tokenId === "number" ? payload.tokenId : 0,
    nonce: typeof payload.nonce === "string" ? payload.nonce : "",
    nickname: typeof payload.nickname === "string" ? payload.nickname : "",
  };
}

/** 生成 54 字符 HMAC-SHA256 分享 Token（与原版 pkg/app/token.go ShareGenerate 逐字节一致） */
export async function generateShareToken(opts: {
  shareId: number;
  uid: number;
  shareTokenKey: string;
  machineId: string;
  expiryMs: number;
}): Promise<string> {
  const expiresAtSec = BigInt(Math.floor((Date.now() + opts.expiryMs) / 1000));
  const payload = new Uint8Array(24);
  const view = new DataView(payload.buffer);
  view.setBigUint64(0, BigInt(opts.shareId), false);
  view.setBigUint64(8, BigInt(opts.uid), false);
  view.setBigUint64(16, expiresAtSec, false);

  const keyRaw = textEncoder.encode(`${opts.shareTokenKey}_${opts.machineId}`);
  const shaKey = new Uint8Array(await crypto.subtle.digest("SHA-256", keyRaw));
  const mac = await hmacSha256(shaKey, payload);
  const tag = mac.subarray(0, 16);

  const combined = new Uint8Array(40);
  combined.set(payload, 0);
  combined.set(tag, 24);
  return base64UrlEncode(combined);
}

/** 解析 54 字符分享 Token（校验 128-bit HMAC-SHA256 截断签名与过期时间） */
export async function parseShareToken(
  tokenString: string,
  shareTokenKey: string,
  machineId: string
): Promise<ShareEntity> {
  let data: Uint8Array;
  try {
    data = base64UrlDecode(tokenString);
  } catch {
    throw new Error("invalid token format");
  }

  if (data.byteLength !== 40) {
    throw new Error("invalid token signature");
  }

  const payload = data.subarray(0, 24);
  const tag = data.subarray(24, 40);
  const keyRaw = textEncoder.encode(`${shareTokenKey}_${machineId}`);
  const shaKey = new Uint8Array(await crypto.subtle.digest("SHA-256", keyRaw));
  const expected = (await hmacSha256(shaKey, payload)).subarray(0, 16);

  if (!timingSafeEqualBytes(tag, expected)) {
    throw new Error("invalid token signature");
  }

  const view = new DataView(payload.buffer, payload.byteOffset, 24);
  const sid = Number(view.getBigUint64(0, false));
  const uid = Number(view.getBigUint64(8, false));
  const expSec = Number(view.getBigUint64(16, false));

  if (Math.floor(Date.now() / 1000) > expSec) {
    throw new Error("token expired");
  }

  return {
    sid,
    uid,
    resources: {},
    expiresAt: new Date(expSec * 1000),
  };
}
