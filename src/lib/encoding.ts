const textEncoder = new TextEncoder();
const CHUNK_SIZE = 0x8000;

/** O(N) 分块字节转 Base64（避免大缓冲逐字节字符串拼接或栈溢出） */
export function bytesToBase64(bytes: Uint8Array): string {
  if (bytes.byteLength === 0) return "";
  const parts: string[] = [];
  for (let i = 0; i < bytes.byteLength; i += CHUNK_SIZE) {
    const sub = bytes.subarray(i, Math.min(i + CHUNK_SIZE, bytes.byteLength));
    parts.push(String.fromCharCode(...sub));
  }
  return btoa(parts.join(""));
}

/** Base64 字符串解码为 Uint8Array */
export function base64ToBytes(b64: string): Uint8Array {
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

/** UTF-8 文本安全转 Base64（兼容中文及任意 Unicode，避免 btoa 抛 InvalidCharacterError） */
export function utf8ToBase64(text: string): string {
  return bytesToBase64(textEncoder.encode(text));
}

/** 构造 UTF-8 安全的 HTTP Basic Auth 凭证串 */
export function encodeBasicAuth(user: string, password: string): string {
  return `Basic ${utf8ToBase64(`${user}:${password}`)}`;
}

/** Raw URL-safe Base64 编码（无 `=` 填充） */
export function base64UrlEncode(bytes: Uint8Array): string {
  return bytesToBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

/** URL-safe Base64 解码 */
export function base64UrlDecode(str: string): Uint8Array {
  const padded = str.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (str.length % 4)) % 4);
  return base64ToBytes(padded);
}

/** 严格 RFC 3986 URI 编码（供 AWS SigV4 规范路径编码，补齐 `! ' ( ) *`） */
export function encodeRfc3986(segment: string): string {
  return encodeURIComponent(segment).replace(
    /[!'()*]/g,
    (ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`
  );
}
