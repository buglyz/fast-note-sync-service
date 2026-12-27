/**
 * Git 同步路径安全校验与 configSyncRules 匹配工具
 * 100% 兼容原版精确/目录前缀白名单规则，同时支持 glob 通配符（* / **）与 "!" 排除规则
 */

/**
 * 规范化仓库内相对路径并拦截路径穿越（..）和 .git 目录写入
 */
export function sanitizeGitRepoPath(raw: string): string | null {
  const normalized = raw.trim().replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+/g, "/");
  if (!normalized) return null;

  const segments = normalized.split("/");
  if (segments.some((seg) => seg === "" || seg === "." || seg === "..")) {
    return null;
  }
  if (segments[0].toLowerCase() === ".git") {
    return null;
  }

  return normalized;
}

/**
 * 规范化 Obsidian 配置路径：确保位于 .obsidian/ 下并通过安全校验
 */
export function normalizeSettingGitPath(raw: string): string | null {
  const trimmed = raw.trim().replace(/\\/g, "/").replace(/^\/+/, "").replace(/\/+/g, "/");
  if (!trimmed) return null;
  const withPrefix =
    trimmed === ".obsidian" || trimmed.startsWith(".obsidian/")
      ? trimmed
      : `.obsidian/${trimmed}`;
  return sanitizeGitRepoPath(withPrefix);
}

const MAX_GLOB_PATTERN_LENGTH = 256;

/**
 * 线性复杂度 / 多项式最坏上界 glob 匹配器（支持 `**`、`*`、`?`），彻底免疫多 `**` 嵌套引发的 ReDoS
 */
function matchGlobLinear(targetPath: string, rawPattern: string): boolean {
  if (rawPattern.length > MAX_GLOB_PATTERN_LENGTH) return false;
  // 归一化连续 `*` 与重复 `/**/`，防止无意义膨胀
  const pattern = rawPattern
    .replace(/\*{3,}/g, "**")
    .replace(/(?:\/\*\*){2,}/g, "/**");

  // 解析为扁平 token 列表，以保证 DP 状态维度可控
  type Tok =
    | { kind: "globstar_dir" } // "**/" 匹配 0 个或多个完整目录前缀
    | { kind: "globstar" } // "**" 匹配任意字符（含 "/"）
    | { kind: "star" } // "*" 匹配非 "/" 任意长度
    | { kind: "qmark" } // "?" 匹配单个非 "/" 字符
    | { kind: "lit"; ch: string };

  const tokens: Tok[] = [];
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        if (pattern[i + 2] === "/") {
          tokens.push({ kind: "globstar_dir" });
          i += 2;
        } else {
          tokens.push({ kind: "globstar" });
          i += 1;
        }
      } else {
        tokens.push({ kind: "star" });
      }
    } else if (ch === "?") {
      tokens.push({ kind: "qmark" });
    } else {
      tokens.push({ kind: "lit", ch });
    }
  }

  const m = tokens.length;
  const n = targetPath.length;
  let prev = new Uint8Array(n + 1);
  prev[0] = 1;

  for (let ti = 0; ti < m; ti++) {
    const tok = tokens[ti];
    const curr = new Uint8Array(n + 1);

    if (tok.kind === "globstar") {
      let seen = false;
      for (let j = 0; j <= n; j++) {
        if (prev[j]) seen = true;
        if (seen) curr[j] = 1;
      }
    } else if (tok.kind === "globstar_dir") {
      // 匹配空串（0 层目录）或以 "/" 结尾的任意前缀
      let seen = false;
      for (let j = 0; j <= n; j++) {
        if (prev[j]) {
          curr[j] = 1;
          seen = true;
        }
        if (seen && j > 0 && targetPath[j - 1] === "/") {
          curr[j] = 1;
        }
      }
    } else if (tok.kind === "star") {
      let active = false;
      for (let j = 0; j <= n; j++) {
        if (j > 0 && targetPath[j - 1] === "/") {
          active = false;
        }
        if (prev[j]) active = true;
        if (active) curr[j] = 1;
      }
    } else if (tok.kind === "qmark") {
      for (let j = 1; j <= n; j++) {
        if (prev[j - 1] && targetPath[j - 1] !== "/") {
          curr[j] = 1;
        }
      }
    } else {
      for (let j = 1; j <= n; j++) {
        if (prev[j - 1] && targetPath[j - 1] === tok.ch) {
          curr[j] = 1;
        }
      }
    }

    prev = curr;
  }

  return prev[n] === 1;
}

function matchSinglePattern(targetPath: string, rawPattern: string): boolean {
  const cleanPattern = rawPattern
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .replace(/\/+/g, "/");
  if (!cleanPattern) return false;

  // 若用户简写 "appearance.json" 或 "themes/"（未带 .obsidian/），同时兼容匹配 ".obsidian/..."
  const candidates =
    cleanPattern === ".obsidian" || cleanPattern.startsWith(".obsidian/")
      ? [cleanPattern]
      : [cleanPattern, `.obsidian/${cleanPattern}`];

  for (const rule of candidates) {
    if (rule.includes("*") || rule.includes("?")) {
      const stripped = rule.endsWith("/") ? `${rule}**` : rule;
      if (matchGlobLinear(targetPath, stripped)) return true;
      continue;
    }

    const withoutTrailingSlash = rule.replace(/\/+$/, "");
    if (!withoutTrailingSlash) continue;
    if (targetPath === withoutTrailingSlash) return true;
    if (targetPath.startsWith(`${withoutTrailingSlash}/`)) return true;
  }

  return false;
}

/**
 * 判断一条规范化后的配置路径（如 ".obsidian/appearance.json"）是否命中 configSyncRules。
 * - 无任何有效包含规则时返回 false（与原版保持一致，防止误上传全量 .obsidian）
 * - 支持 "!" 前缀作为排除规则，排除优先于包含（如先含 ".obsidian/plugins/"，再排除 "!.obsidian/plugins/*\/data.json"）
 */
export function matchConfigSyncRules(settingGitPath: string, rules: string[]): boolean {
  if (!settingGitPath || !Array.isArray(rules) || rules.length === 0) {
    return false;
  }

  const includes: string[] = [];
  const excludes: string[] = [];

  for (const raw of rules) {
    const trimmed = String(raw ?? "").trim();
    if (!trimmed) continue;
    if (trimmed.startsWith("!")) {
      const pat = trimmed.slice(1).trim();
      if (pat) excludes.push(pat);
    } else {
      includes.push(trimmed);
    }
  }

  if (includes.length === 0) return false;

  const included = includes.some((rule) => matchSinglePattern(settingGitPath, rule));
  if (!included) return false;

  const excluded = excludes.some((rule) => matchSinglePattern(settingGitPath, rule));
  return !excluded;
}
