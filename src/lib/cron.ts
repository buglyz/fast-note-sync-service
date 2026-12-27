/**
 * UTC Cron 表达式解析与定时时间计算工具
 * 全栈时间字段统一使用 UTC（与 formatTimex / D1 存储格式一致），避免开发机与生产环境时区漂移
 */
import { formatTimex } from "./time";

interface CronMatcher {
  minutes: Set<number>;
  hours: Set<number>;
  daysOfMonth: Set<number>;
  months: Set<number>;
  daysOfWeek: Set<number>;
  domWildcard: boolean;
  dowWildcard: boolean;
}

const CRON_ALIASES: Record<string, string> = {
  "@hourly": "0 * * * *",
  "@daily": "0 0 * * *",
  "@midnight": "0 0 * * *",
  "@weekly": "0 0 * * 1",
  "@monthly": "0 0 1 * *",
  "@yearly": "0 0 1 1 *",
  "@annually": "0 0 1 1 *",
};

const TIMEX_UTC_RE = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})$/;

/**
 * 按 UTC 严格解析 D1 timex 字符串（"YYYY-MM-DD HH:MM:SS"）或 ISO 8601 字符串为毫秒时间戳
 */
export function parseTimexUtcMs(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.startsWith("0000-") || trimmed.startsWith("0001-")) {
    return null;
  }

  const m = TIMEX_UTC_RE.exec(trimmed);
  if (m) {
    const year = Number.parseInt(m[1], 10);
    const month = Number.parseInt(m[2], 10);
    const day = Number.parseInt(m[3], 10);
    const hour = Number.parseInt(m[4], 10);
    const minute = Number.parseInt(m[5], 10);
    const second = Number.parseInt(m[6], 10);
    const ms = Date.UTC(year, month - 1, day, hour, minute, second);
    return Number.isFinite(ms) ? ms : null;
  }

  // 带时区偏移或 Z 后缀的 ISO 时间直接按标准解析
  if (/[zZ]|[+-]\d{2}:?\d{2}$/.test(trimmed)) {
    const ms = Date.parse(trimmed);
    return Number.isFinite(ms) ? ms : null;
  }

  return null;
}

function parseCronField(
  token: string,
  min: number,
  max: number,
  normalizeDow = false
): Set<number> | null {
  const result = new Set<number>();
  const parts = token.split(",");

  for (const rawPart of parts) {
    const part = rawPart.trim();
    if (!part) return null;

    const stepSplit = part.split("/");
    if (stepSplit.length > 2) return null;

    const rangeExpr = stepSplit[0];
    let step = 1;
    if (stepSplit.length === 2) {
      if (!/^\d+$/.test(stepSplit[1])) return null;
      step = Number.parseInt(stepSplit[1], 10);
      if (step <= 0) return null;
    }

    let start: number;
    let end: number;

    if (rangeExpr === "*") {
      start = min;
      end = max;
    } else if (rangeExpr.includes("-")) {
      const bounds = rangeExpr.split("-");
      if (bounds.length !== 2 || !/^\d+$/.test(bounds[0]) || !/^\d+$/.test(bounds[1])) {
        return null;
      }
      start = Number.parseInt(bounds[0], 10);
      end = Number.parseInt(bounds[1], 10);
      if (start < min || end > max || start > end) return null;
    } else {
      if (!/^\d+$/.test(rangeExpr)) return null;
      start = Number.parseInt(rangeExpr, 10);
      if (start < min || start > max) return null;
      // 支持标准 cron 的 "5/15" 写法（从 5 开始步进到 max），单值无步进时仅匹配自身
      end = stepSplit.length === 2 ? max : start;
    }

    for (let v = start; v <= end; v += step) {
      result.add(normalizeDow && v === 7 ? 0 : v);
    }
  }

  return result.size > 0 ? result : null;
}

function parseCronExpression(rawExpr: string): CronMatcher | null {
  const trimmed = rawExpr.trim();
  if (!trimmed) return null;
  const expanded = CRON_ALIASES[trimmed.toLowerCase()] ?? trimmed;
  const fields = expanded.split(/\s+/);
  if (fields.length !== 5) return null;

  const [minTok, hourTok, domTok, monthTok, dowTok] = fields;
  const minutes = parseCronField(minTok, 0, 59);
  const hours = parseCronField(hourTok, 0, 23);
  const daysOfMonth = parseCronField(domTok, 1, 31);
  const months = parseCronField(monthTok, 1, 12);
  const daysOfWeek = parseCronField(dowTok, 0, 7, true);

  if (!minutes || !hours || !daysOfMonth || !months || !daysOfWeek) {
    return null;
  }

  return {
    minutes,
    hours,
    daysOfMonth,
    months,
    daysOfWeek,
    domWildcard: domTok === "*",
    dowWildcard: dowTok === "*",
  };
}

/** 将备份定时策略与自定义表达式映射为标准 5 字段 Cron 表达式 */
export function resolveBackupCronExpression(strategy: string, customExpr?: string): string {
  switch (strategy) {
    case "daily":
      return "0 0 * * *";
    case "weekly":
      return "0 0 * * 1";
    case "monthly":
      return "0 0 1 * *";
    case "custom":
    case "cron":
      return (customExpr ?? "").trim();
    default:
      return "0 0 * * *";
  }
}

/** 校验 Cron 表达式是否合法 */
export function isValidCronExpression(expr: string): boolean {
  return parseCronExpression(expr) !== null;
}

/**
 * 计算大于 fromMs 的下一次 UTC Cron 触发时间（毫秒时间戳）
 * 采用跳月/跳日/跳时步进算法，最坏跨 5 年搜索也只需极少迭代
 */
export function calcNextCronRunUtcMs(expr: string, fromMs: number = Date.now()): number | null {
  const matcher = parseCronExpression(expr);
  if (!matcher) return null;

  // 向上对齐到下一个整分钟
  const startMs = Math.floor(fromMs / 60_000) * 60_000 + 60_000;
  const cursor = new Date(startMs);
  const maxYear = cursor.getUTCFullYear() + 5;

  const dayMatches = (d: Date): boolean => {
    const domHit = matcher.daysOfMonth.has(d.getUTCDate());
    const dowHit = matcher.daysOfWeek.has(d.getUTCDay());
    if (matcher.domWildcard && matcher.dowWildcard) return true;
    if (matcher.domWildcard) return dowHit;
    if (matcher.dowWildcard) return domHit;
    // 标准 Vixie Cron 语义：DOM 和 DOW 同时受限时取并集
    return domHit || dowHit;
  };

  for (let guard = 0; guard < 10_000 && cursor.getUTCFullYear() <= maxYear; guard++) {
    const month = cursor.getUTCMonth() + 1;
    if (!matcher.months.has(month)) {
      cursor.setUTCMonth(cursor.getUTCMonth() + 1, 1);
      cursor.setUTCHours(0, 0, 0, 0);
      continue;
    }

    if (!dayMatches(cursor)) {
      cursor.setUTCDate(cursor.getUTCDate() + 1);
      cursor.setUTCHours(0, 0, 0, 0);
      continue;
    }

    const hour = cursor.getUTCHours();
    if (!matcher.hours.has(hour)) {
      cursor.setUTCHours(hour + 1, 0, 0, 0);
      continue;
    }

    const minute = cursor.getUTCMinutes();
    if (!matcher.minutes.has(minute)) {
      cursor.setUTCMinutes(minute + 1, 0, 0);
      continue;
    }

    return cursor.getTime();
  }

  return null;
}

/**
 * 计算下一次计划备份时间并格式化为 UTC timex 字符串；
 * 若策略为 custom/cron 且表达式无效则返回 null（供上层显式报错或兜底）
 */
export function calcNextBackupRunTimex(
  strategy: string,
  customExpr?: string,
  fromMs: number = Date.now()
): string | null {
  const expr = resolveBackupCronExpression(strategy, customExpr);
  const nextMs = calcNextCronRunUtcMs(expr, fromMs);
  if (nextMs === null) return null;
  return formatTimex(nextMs);
}
