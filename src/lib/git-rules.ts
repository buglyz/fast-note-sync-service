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

function escapeRegexChar(ch: string): string {
  return ch.replace(/[.+^${}()|[\]\\]/g, "\\$&");
}

function globToRegex(pattern: string): RegExp {
  let out = "^";
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (ch === "*") {
      if (pattern[i + 1] === "*") {
        // "**/" 匹配零层或多层目录；末尾 "**" 匹配任意剩余路径
        if (pattern[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 2;
        } else {
          out += ".*";
          i += 1;
        }
      } else {
        out += "[^/]*";
      }
    } else if (ch === "?") {
      out += "[^/]";
    } else {
      out += escapeRegexChar(ch);
    }
  }
  out += "$";
  return new RegExp(out);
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
      if (globToRegex(stripped).test(targetPath)) return true;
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
