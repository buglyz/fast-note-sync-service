/**
 * 路径安全校验与规范化（100% 对齐原版 pkg/util/path.go）
 */

export function validateSafeRelPath(rel: string): boolean {
  if (!rel || rel.includes("\0") || rel.includes("\\")) return false;
  if (rel.startsWith("/") || /^[A-Za-z]:/.test(rel)) return false;

  const segments = rel.split("/");
  for (const seg of segments) {
    if (seg === "..") return false;
  }

  const cleaned = cleanPosixPath(rel);
  if (cleaned === "." || cleaned === ".." || cleaned.startsWith("/")) {
    return false;
  }
  return true;
}

export function validatePath(p: string): boolean {
  if (!validateSafeRelPath(p)) return false;
  try {
    const decoded = decodeURIComponent(p);
    if (decoded !== p && !validateSafeRelPath(decoded)) return false;
  } catch {
    // 非法百分号编码忽略，保留原始合法文件名如 "100%完成.md"
  }
  return true;
}

export function validateVaultName(name: string): boolean {
  const trimmed = name.trim();
  if (!trimmed || name.includes("\0")) return false;
  if (name === "." || name === "..") return false;
  if (name.includes("/") || name.includes("\\") || name.includes("..")) return false;
  if (/^[A-Za-z]:/.test(name)) return false;
  return true;
}

export function cleanPosixPath(p: string): string {
  const replaced = p.replace(/\\/g, "/");
  const isAbs = replaced.startsWith("/");
  const stack: string[] = [];
  for (const part of replaced.split("/")) {
    if (!part || part === ".") continue;
    if (part === "..") {
      if (stack.length > 0 && stack[stack.length - 1] !== "..") {
        stack.pop();
      } else if (!isAbs) {
        stack.push("..");
      }
    } else {
      stack.push(part);
    }
  }
  const joined = stack.join("/");
  if (isAbs) return "/" + joined;
  return joined || ".";
}

export function trimSlashes(p: string): string {
  return p.replace(/^\/+|\/+$/g, "");
}

export function getParentDir(p: string): string {
  const clean = trimSlashes(p);
  const idx = clean.lastIndexOf("/");
  return idx >= 0 ? clean.slice(0, idx) : "";
}

export function getBaseName(p: string): string {
  const clean = trimSlashes(p);
  const idx = clean.lastIndexOf("/");
  return idx >= 0 ? clean.slice(idx + 1) : clean;
}

export function getFileExt(p: string): string {
  const base = getBaseName(p);
  const idx = base.lastIndexOf(".");
  return idx > 0 ? base.slice(idx).toLowerCase() : "";
}

export function generatePathVariations(p: string): string[] {
  const stripped = p.endsWith(".md") ? p.slice(0, -3) : p;
  if (!stripped) return [];
  const parts = stripped.split("/");
  const variations: string[] = [];
  for (let i = parts.length - 1; i >= 0; i--) {
    variations.push(parts.slice(i).join("/"));
  }
  return variations;
}

export function guessContentType(filePath: string): string {
  const ext = getFileExt(filePath);
  const map: Record<string, string> = {
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".gif": "image/gif",
    ".webp": "image/webp",
    ".svg": "image/svg+xml",
    ".ico": "image/x-icon",
    ".bmp": "image/bmp",
    ".avif": "image/avif",
    ".pdf": "application/pdf",
    ".mp3": "audio/mpeg",
    ".wav": "audio/wav",
    ".ogg": "audio/ogg",
    ".m4a": "audio/mp4",
    ".flac": "audio/flac",
    ".mp4": "video/mp4",
    ".webm": "video/webm",
    ".mov": "video/quicktime",
    ".md": "text/markdown; charset=utf-8",
    ".txt": "text/plain; charset=utf-8",
    ".json": "application/json; charset=utf-8",
    ".css": "text/css; charset=utf-8",
    ".js": "application/javascript; charset=utf-8",
    ".html": "text/html; charset=utf-8",
    ".xml": "application/xml; charset=utf-8",
    ".csv": "text/csv; charset=utf-8",
    ".zip": "application/zip",
    ".woff2": "font/woff2",
    ".woff": "font/woff",
    ".ttf": "font/ttf",
  };
  return map[ext] ?? "application/octet-stream";
}
