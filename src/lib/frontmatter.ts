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
  const endIndex = rest.indexOf(`\n${DELIMITER}`);
  if (endIndex === -1) {
    return { yamlData: null, body: content, hasFrontmatter: false };
  }

  let yamlEndIndex = endIndex;
  if (endIndex > 0 && rest[endIndex - 1] === "\r") {
    yamlEndIndex = endIndex - 1;
  }

  const yamlContent = rest.slice(0, yamlEndIndex);
  const delimiterEnd = endIndex + 1 + DELIMITER.length;
  const postDelimiter = rest.slice(delimiterEnd);

  let bodyOffset = 0;
  if (postDelimiter.startsWith("\r\n")) {
    bodyOffset = 2;
  } else if (postDelimiter.startsWith("\n")) {
    bodyOffset = 1;
  }
  const body = rest.slice(delimiterEnd + bodyOffset);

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
