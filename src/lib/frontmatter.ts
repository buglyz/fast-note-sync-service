import YAML from "yaml";

const DELIMITER = "---";

export interface ParsedFrontmatter {
  yamlData: Record<string, unknown> | null;
  body: string;
  hasFrontmatter: boolean;
}

/** 从 Markdown 正文提取 YAML Frontmatter（复刻 pkg/util/frontmatter.go） */
export function parseFrontmatter(content: string): ParsedFrontmatter {
  if (!content) {
    return { yamlData: null, body: content, hasFrontmatter: false };
  }

  let startOffset = -1;
  if (content.startsWith(`${DELIMITER}\n`)) {
    startOffset = DELIMITER.length + 1;
  } else if (content.startsWith(`${DELIMITER}\r\n`)) {
    startOffset = DELIMITER.length + 2;
  } else {
    return { yamlData: null, body: content, hasFrontmatter: false };
  }

  const rest = content.slice(startOffset);
  // 按行严格扫描独立 "---" 闭合行，正确处理空 frontmatter（---\n---）并避免误匹配 "----" 或正文内 "---foo"
  let cursor = 0;
  let closeLineStart = -1;
  let bodyStart = -1;

  while (cursor <= rest.length) {
    const nlIdx = rest.indexOf("\n", cursor);
    const lineEnd = nlIdx === -1 ? rest.length : nlIdx;
    const rawLine = rest.slice(cursor, lineEnd);
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;

    if (line === DELIMITER) {
      closeLineStart = cursor;
      bodyStart = nlIdx === -1 ? rest.length : nlIdx + 1;
      break;
    }
    if (nlIdx === -1) break;
    cursor = nlIdx + 1;
  }

  if (closeLineStart === -1) {
    return { yamlData: null, body: content, hasFrontmatter: false };
  }

  let yamlContent = rest.slice(0, closeLineStart);
  if (yamlContent.endsWith("\r\n")) {
    yamlContent = yamlContent.slice(0, -2);
  } else if (yamlContent.endsWith("\n")) {
    yamlContent = yamlContent.slice(0, -1);
  }
  const body = rest.slice(bodyStart);

  try {
    const parsed = YAML.parse(yamlContent);
    if (parsed === null || parsed === undefined) {
      return { yamlData: {}, body, hasFrontmatter: true };
    }
    if (typeof parsed !== "object" || Array.isArray(parsed)) {
      return { yamlData: null, body: content, hasFrontmatter: false };
    }
    return {
      yamlData: parsed as Record<string, unknown>,
      body,
      hasFrontmatter: true,
    };
  } catch {
    return { yamlData: null, body: content, hasFrontmatter: false };
  }
}

export function mergeFrontmatter(
  existing: Record<string, unknown>,
  updates?: Record<string, unknown>,
  removeKeys?: string[]
): Record<string, unknown> {
  const result: Record<string, unknown> = { ...existing };
  if (updates) {
    for (const [k, v] of Object.entries(updates)) {
      result[k] = v;
    }
  }
  if (removeKeys) {
    for (const key of removeKeys) {
      delete result[key];
    }
  }
  return result;
}

export function reconstructContent(
  yamlData: Record<string, unknown>,
  body: string
): string {
  if (Object.keys(yamlData).length === 0) {
    return body;
  }
  const yamlStr = YAML.stringify(yamlData);
  const normalizedYaml = yamlStr.endsWith("\n") ? yamlStr : `${yamlStr}\n`;
  return `${DELIMITER}\n${normalizedYaml}${DELIMITER}\n${body}`;
}
