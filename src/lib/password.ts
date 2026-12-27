import bcrypt from "bcryptjs";
import { base64ToBytes, bytesToBase64 } from "./encoding";
import { timingSafeEqualBytes } from "./security";

const PBKDF2_PREFIX = "$pbkdf2-sha256$";
const PBKDF2_ITERATIONS = 100000;
const textEncoder = new TextEncoder();

/**
 * 生成密码哈希：优先使用 WebCrypto PBKDF2-SHA256（硬件加速，Cloudflare Workers CPU 耗时 < 2ms）
 */
export async function generatePasswordHash(password: string): Promise<string> {
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    textEncoder.encode(password),
    "PBKDF2",
    false,
    ["deriveBits"]
  );
  const derived = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      salt,
      iterations: PBKDF2_ITERATIONS,
      hash: "SHA-256",
    },
    keyMaterial,
    256
  );
  return `${PBKDF2_PREFIX}${PBKDF2_ITERATIONS}$${bytesToBase64(salt)}$${bytesToBase64(new Uint8Array(derived))}`;
}

/**
 * 验证密码哈希：同时兼容新格式 PBKDF2-SHA256 与从原版 Go SQLite 迁移的 bcrypt ($2a$/$2b$/$2y$)
 */
export async function checkPasswordHash(hash: string, password: string): Promise<boolean> {
  if (!hash) return false;

  if (hash.startsWith(PBKDF2_PREFIX)) {
    const rest = hash.slice(PBKDF2_PREFIX.length);
    const parts = rest.split("$");
    if (parts.length !== 3) return false;
    const iterations = Number.parseInt(parts[0], 10);
    if (!Number.isFinite(iterations) || iterations <= 0) return false;
    const salt = base64ToBytes(parts[1]);
    const expected = base64ToBytes(parts[2]);
    const keyMaterial = await crypto.subtle.importKey(
      "raw",
      textEncoder.encode(password),
      "PBKDF2",
      false,
      ["deriveBits"]
    );
    const derived = await crypto.subtle.deriveBits(
      {
        name: "PBKDF2",
        salt,
        iterations,
        hash: "SHA-256",
      },
      keyMaterial,
      expected.byteLength * 8
    );
    return timingSafeEqualBytes(new Uint8Array(derived), expected);
  }

  if (hash.startsWith("$2a$") || hash.startsWith("$2b$") || hash.startsWith("$2y$")) {
    return bcrypt.compareSync(password, hash);
  }

  return false;
}
