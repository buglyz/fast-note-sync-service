/**
 * 与原版 Obsidian 插件和 Go 服务端 100% 一致的哈希计算工具
 */

const FILE_HASH_THRESHOLD = 10 * 1024 * 1024; // 10MB
const FILE_HASH_SLICE_SIZE = 5 * 1024 * 1024; // 5MB
const textEncoder = new TextEncoder();

const MD5_S = new Uint8Array([
  7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22, 7, 12, 17, 22,
  5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20, 5, 9, 14, 20,
  4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23, 4, 11, 16, 23,
  6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21, 6, 10, 15, 21,
]);
const MD5_K = new Uint32Array(64);
for (let i = 0; i < 64; i++) {
  MD5_K[i] = Math.floor(Math.abs(Math.sin(i + 1)) * 0x100000000) >>> 0;
}

/** 字符串 32 位滚动哈希（按 UTF-16 code unit 计算，与插件 hashContent & Go EncodeHash32 完全一致） */
export function encodeHash32(content: string): string {
  let hash = 0;
  for (let i = 0; i < content.length; i++) {
    const ch = content.charCodeAt(i);
    hash = ((hash << 5) - hash + ch) | 0;
  }
  return String(hash);
}

/** 计算大文件中段采样起点（与插件 hash_utils.ts 保持一致） */
export function computeMidSliceStart(size: number): number {
  const idealStart = Math.floor(size / 2) - Math.floor(FILE_HASH_SLICE_SIZE / 2);
  const maxStart = Math.max(0, size - FILE_HASH_SLICE_SIZE);
  return Math.min(Math.max(0, idealStart), maxStart);
}

/** 字节数组 32 位滚动哈希（>10MB 时采样前 5MB + 中 5MB + 后 5MB，与原版插件 hashArrayBuffer 一致） */
export function encodeHash32Bytes(data: Uint8Array): string {
  const size = data.byteLength;
  let hash = 0;

  if (size <= FILE_HASH_THRESHOLD) {
    for (let i = 0; i < size; i++) {
      hash = ((hash << 5) - hash + data[i]) | 0;
    }
    return String(hash);
  }

  const headLen = Math.min(size, FILE_HASH_SLICE_SIZE);
  const midStart = computeMidSliceStart(size);
  const midLen = Math.min(FILE_HASH_SLICE_SIZE, size - midStart);
  const tailStart = Math.max(0, size - FILE_HASH_SLICE_SIZE);

  for (let i = 0; i < headLen; i++) {
    hash = ((hash << 5) - hash + data[i]) | 0;
  }
  for (let i = midStart; i < midStart + midLen; i++) {
    hash = ((hash << 5) - hash + data[i]) | 0;
  }
  for (let i = tailStart; i < size; i++) {
    hash = ((hash << 5) - hash + data[i]) | 0;
  }
  return String(hash);
}

/** 增量计算多段分片数据的滚动哈希 */
export function computeRollingHashChunks(chunks: Uint8Array[]): string {
  let hash = 0;
  for (const chunk of chunks) {
    for (let i = 0; i < chunk.byteLength; i++) {
      hash = ((hash << 5) - hash + chunk[i]) | 0;
    }
  }
  return String(hash);
}

/** 计算 UTF-8 字节长度（对齐 Go len(string)） */
export function utf8ByteLength(str: string): number {
  return textEncoder.encode(str).byteLength;
}

/** SHA-256 十六进制字符串 */
export async function sha256Hex(input: string | Uint8Array): Promise<string> {
  const bytes = typeof input === "string" ? textEncoder.encode(input) : input;
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return bytesToHex(new Uint8Array(digest));
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

/** 纯 JS RFC1321 MD5（Cloudflare Workers WebCrypto 不支持 MD5，用于兼容 ETag/签名等） */
export function encodeMD5(input: string | Uint8Array): string {
  const msg = typeof input === "string" ? textEncoder.encode(input) : input;
  const origBitLen = msg.length * 8;
  const padLen = ((56 - ((msg.length + 1) % 64)) + 64) % 64;
  const padded = new Uint8Array(msg.length + 1 + padLen + 8);
  padded.set(msg, 0);
  padded[msg.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(padded.length - 8, origBitLen >>> 0, true);
  view.setUint32(padded.length - 4, Math.floor(origBitLen / 0x100000000) >>> 0, true);

  let a0 = 0x67452301;
  let b0 = 0xefcdab89;
  let c0 = 0x98badcfe;
  let d0 = 0x10325476;

  const M = new Uint32Array(16);
  for (let offset = 0; offset < padded.length; offset += 64) {
    for (let j = 0; j < 16; j++) {
      M[j] = view.getUint32(offset + j * 4, true);
    }
    let A = a0;
    let B = b0;
    let C = c0;
    let D = d0;
    for (let i = 0; i < 64; i++) {
      let F: number;
      let g: number;
      if (i < 16) {
        F = (B & C) | (~B & D);
        g = i;
      } else if (i < 32) {
        F = (D & B) | (~D & C);
        g = (5 * i + 1) % 16;
      } else if (i < 48) {
        F = B ^ C ^ D;
        g = (3 * i + 5) % 16;
      } else {
        F = C ^ (B | ~D);
        g = (7 * i) % 16;
      }
      const sum = (F + A + MD5_K[i] + M[g]) >>> 0;
      A = D;
      D = C;
      C = B;
      B = (B + ((sum << MD5_S[i]) | (sum >>> (32 - MD5_S[i])))) >>> 0;
    }
    a0 = (a0 + A) >>> 0;
    b0 = (b0 + B) >>> 0;
    c0 = (c0 + C) >>> 0;
    d0 = (d0 + D) >>> 0;
  }

  const out = new Uint8Array(16);
  const outView = new DataView(out.buffer);
  outView.setUint32(0, a0, true);
  outView.setUint32(4, b0, true);
  outView.setUint32(8, c0, true);
  outView.setUint32(12, d0, true);
  return bytesToHex(out);
}
