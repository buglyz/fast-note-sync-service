import { AppCode, Codes, isAppCode } from "./code";
import type { AppConfig } from "../types/env";

export {
  validateR2AccountId,
  assertSafeExternalUrl,
  fetchWithTimeout,
  isDangerousActiveContent,
  buildSafeAttachmentHeaders,
  escapeScriptJson,
} from "./net-security";

const textEncoder = new TextEncoder();

/** 常量时间字节数组比对 */
export function timingSafeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

/** 常量时间字符串比对（防止密码/令牌比对侧信道） */
export function timingSafeEqualStrings(a: string, b: string): boolean {
  const ba = textEncoder.encode(a);
  const bb = textEncoder.encode(b);
  const maxLen = Math.max(ba.length, bb.length);
  let diff = ba.length ^ bb.length;
  for (let i = 0; i < maxLen; i++) {
    diff |= (ba[i] ?? 0) ^ (bb[i] ?? 0);
  }
  return diff === 0;
}

/** 转义 SQL LIKE 通配符，需与 `ESCAPE '\'` 配套使用 */
export function escapeSqlLike(input: string): string {
  return input.replace(/[\\%_]/g, "\\$&");
}

/** release 模式下脱敏未知异常细节，避免暴露 SQL / R2 / 内部堆栈 */
export function safeErrorDetails(
  config: AppConfig | undefined,
  err: unknown
): string | undefined {
  if (config?.runMode === "debug") {
    return err instanceof Error ? err.message : String(err);
  }
  return undefined;
}

/** 将异常安全映射为 AppCode（已受控 AppCode 原样透传，未知异常仅 debug 模式附带细节） */
export function toSafeAppCode(
  config: AppConfig | undefined,
  fallback: AppCode,
  err: unknown
): AppCode {
  if (isAppCode(err)) return err;
  const details = safeErrorDetails(config, err);
  return details ? fallback.withDetails(details) : fallback;
}

const MAX_REGEX_PATTERN_LENGTH = 256;

/** 校验用户提交的正则表达式，拦截超长或典型嵌套量词 ReDoS 模式 */
export function assertSafeRegex(pattern: string): void {
  if (!pattern || pattern.length > MAX_REGEX_PATTERN_LENGTH) {
    throw Codes.ErrorInvalidRegex.withDetails(
      `Regex pattern length must be between 1 and ${MAX_REGEX_PATTERN_LENGTH}`
    );
  }
  // 禁止反向引用与可能导致回溯爆炸的嵌套量词
  if (/\\[1-9]/.test(pattern)) {
    throw Codes.ErrorInvalidRegex.withDetails("Backreferences are not allowed in regex");
  }

  // 通过括号状态栈检测“组内含量词且组后紧跟量词”的嵌套量词结构
  const groupHasQuantifier: boolean[] = [];
  let inCharClass = false;
  let escaped = false;
  let prevWasQuantifier = false;

  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (escaped) {
      escaped = false;
      prevWasQuantifier = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      prevWasQuantifier = false;
      continue;
    }
    if (inCharClass) {
      if (ch === "]") inCharClass = false;
      continue;
    }
    if (ch === "[") {
      inCharClass = true;
      prevWasQuantifier = false;
      continue;
    }
    if (ch === "(") {
      groupHasQuantifier.push(false);
      prevWasQuantifier = false;
      continue;
    }
    if (ch === ")") {
      const innerHadQuantifier = groupHasQuantifier.pop() ?? false;
      const next = pattern[i + 1];
      const groupQuantified = next === "+" || next === "*" || next === "{";
      if (innerHadQuantifier && groupQuantified) {
        throw Codes.ErrorInvalidRegex.withDetails("Nested quantifiers are not allowed in regex");
      }
      if ((innerHadQuantifier || groupQuantified) && groupHasQuantifier.length > 0) {
        groupHasQuantifier[groupHasQuantifier.length - 1] = true;
      }
      prevWasQuantifier = false;
      continue;
    }
    if (ch === "+" || ch === "*" || ch === "{") {
      if (prevWasQuantifier) {
        throw Codes.ErrorInvalidRegex.withDetails("Consecutive quantifiers are not allowed");
      }
      if (groupHasQuantifier.length > 0) {
        groupHasQuantifier[groupHasQuantifier.length - 1] = true;
      }
      prevWasQuantifier = true;
      continue;
    }
    if (ch === "?" && prevWasQuantifier) {
      // 懒惰修饰符（如 .*?）不视为双量词
      continue;
    }
    prevWasQuantifier = false;
  }
}
