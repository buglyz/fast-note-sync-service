import bcrypt from "bcryptjs";

const PBKDF2_PREFIX = "$pbkdf2-sha256$";
const PBKDF2_ITERATIONS = 100000;

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return btoa(binary);
}

function fromBase64(b64: string): Uint8Array {
  const binary = atob(b64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function timingSafeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

/**
 * 生成密码哈希：优先使用 WebCrypto PBKDF2-SHA256（硬件加速，Cloudflare Workers CPU 耗时 < 2ms）
 */
export async function generatePasswordHash(password: string): Promise<string> {
  const salt = new Uint8Array(16);
  crypto.getRandomValues(salt);
  const keyMaterial = await crypto.subtle.importKey(
    "raw",
    new TextEncoder().encode(password),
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
  return `${PBKDF2_PREFIX}${PBKDF2_ITERATIONS}$${toBase64(salt)}$${toBase64(new Uint8Array(derived))}`;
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
    const salt = fromBase64(parts[1]);
    const expected = fromBase64(parts[2]);
    const keyMaterial = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(password),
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
    return timingSafeEqual(new Uint8Array(derived), expected);
  }

  if (hash.startsWith("$2a$") || hash.startsWith("$2b$") || hash.startsWith("$2y$")) {
    return bcrypt.compareSync(password, hash);
  }

  return false;
}
