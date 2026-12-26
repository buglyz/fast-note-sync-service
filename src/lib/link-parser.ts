/**
 * Obsidian Wiki 链接与嵌入资源解析器（复刻 pkg/util/link_parser.go）
 */

export interface WikiLink {
  path: string;
  alias: string;
  isEmbed: boolean;
}

const WIKI_LINK_REGEX = /(!?)\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g;
const MARKDOWN_LINK_REGEX = /(!?)\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;

export function parseWikiLinks(content: string): WikiLink[] {
  if (!content) return [];
  const seen = new Set<string>();
  const links: WikiLink[] = [];

  WIKI_LINK_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = WIKI_LINK_REGEX.exec(content)) !== null) {
    const isEmbed = match[1] === "!";
    const rawPath = match[2].trim();
    const alias = match[3] ? match[3].trim() : "";
    const key = `${isEmbed ? "1" : "0"}:${rawPath}`;
    if (seen.has(key)) continue;
    seen.add(key);
    links.push({ path: rawPath, alias, isEmbed });
  }
  return links;
}

/** 提取笔记中引用的媒体/附件路径（含 ![[...]] 与 ![alt](path)），用于分享自动关联附件 */
export function extractEmbeddedFilePaths(content: string): string[] {
  const results = new Set<string>();
  for (const link of parseWikiLinks(content)) {
    if (link.isEmbed) {
      const clean = link.path.split("#")[0].trim();
      if (clean && !clean.endsWith(".md")) {
        results.add(clean);
      }
    }
  }

  MARKDOWN_LINK_REGEX.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = MARKDOWN_LINK_REGEX.exec(content)) !== null) {
    const isEmbed = match[1] === "!";
    if (!isEmbed) continue;
    let target = match[3].trim();
    if (/^https?:\/\//i.test(target) || target.startsWith("data:")) continue;
    try {
      target = decodeURIComponent(target);
    } catch {
      // ignore
    }
    target = target.split("#")[0].split("?")[0].trim();
    if (target) results.add(target);
  }
  return Array.from(results);
}
