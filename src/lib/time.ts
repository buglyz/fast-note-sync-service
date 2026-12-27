/**
 * 时间与尺寸解析工具（完全对齐 Go pkg/timex 与 pkg/util/converter）
 */

export function nowMilli(): number {
  return Date.now();
}

/** 格式化为原版 timex.Time 格式："YYYY-MM-DD HH:MM:SS" */
export function formatTimex(date: Date | number | string | null | undefined): string | null {
  if (date === null || date === undefined || date === "") return null;
  if (typeof date === "string") {
    if (date.startsWith("0000-") || date.startsWith("0001-")) return null;
    if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(date)) return date;
    const parsed = new Date(date);
    if (Number.isNaN(parsed.getTime())) return date;
    date = parsed;
  } else if (typeof date === "number") {
    if (date <= 0) return null;
    date = new Date(date);
  }
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ${pad(date.getUTCHours())}:${pad(date.getUTCMinutes())}:${pad(date.getUTCSeconds())}`;
}

export function nowTimex(): string {
  return formatTimex(new Date())!;
}

/** 将 timex（"YYYY-MM-DD HH:MM:SS"）或 ISO-8601 字符串严格按 UTC 解析为毫秒时间戳 */
export function parseUtcTimeMs(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("0000-") || trimmed.startsWith("0001-")) {
    return null;
  }
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(trimmed)
    ? `${trimmed.replace(" ", "T")}Z`
    : trimmed;
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : null;
}

/** 解析时长字符串（支持 "90d", "24h", "30m", "10s", "500ms"），返回毫秒数 */
export function parseDurationMs(raw: string | undefined, defaultMs: number): number {
  if (!raw || raw === "0") return defaultMs;
  const trimmed = raw.trim().toLowerCase();
  const match = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d|w)$/.exec(trimmed);
  if (!match) return defaultMs;
  const value = Number.parseFloat(match[1]);
  const unit = match[2];
  const multipliers: Record<string, number> = {
    ms: 1,
    s: 1000,
    m: 60 * 1000,
    h: 3600 * 1000,
    d: 86400 * 1000,
    w: 7 * 86400 * 1000,
  };
  return Math.floor(value * (multipliers[unit] ?? 1000));
}

/** 解析字节大小字符串（如 "512KB", "1MB", "64MB"），返回字节数 */
export function parseSizeBytes(raw: string | undefined, defaultBytes: number): number {
  if (!raw) return defaultBytes;
  const trimmed = raw.trim().toUpperCase();
  const match = /^(\d+(?:\.\d+)?)\s*(B|KB|K|MB|M|GB|G)?$/.exec(trimmed);
  if (!match) return defaultBytes;
  const value = Number.parseFloat(match[1]);
  const unit = match[2] || "B";
  const multipliers: Record<string, number> = {
    B: 1,
    K: 1024,
    KB: 1024,
    M: 1024 * 1024,
    MB: 1024 * 1024,
    G: 1024 * 1024 * 1024,
    GB: 1024 * 1024 * 1024,
  };
  return Math.floor(value * (multipliers[unit] ?? 1));
}

/** 向上整除（对齐 util.Ceil） */
export function ceilDiv(size: number, chunkSize: number): number {
  if (size <= 0 || chunkSize <= 0) return 1;
  return Math.ceil(size / chunkSize);
}
