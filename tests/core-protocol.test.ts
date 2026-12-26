import { describe, it, expect } from "vitest";
import { encodeHash32, encodeHash32Bytes } from "../src/lib/hash";
import { generateUserToken, parseUserToken, generateShareToken, parseShareToken } from "../src/lib/token";
import { verifyPermissions, verifyVaultAccess } from "../src/lib/permission";
import {
  mergeTexts,
  mergeTextsIgnoreConflictIgnoreDelete,
  makeDiffPatchText,
  computeHistoryDiffs,
} from "../src/lib/diff";
import { isStaleRevive } from "../src/lib/stale-guard";
import { decodeFileChunkPayload, encodeFileChunkFrame } from "../src/lib/ws-actions";
import { parseFrontmatter, mergeFrontmatter, reconstructContent } from "../src/lib/frontmatter";
import { parseWikiLinks, extractEmbeddedFilePaths } from "../src/lib/link-parser";
import { checkPasswordHash, generatePasswordHash } from "../src/lib/password";
import bcrypt from "bcryptjs";

describe("核心协议与算法兼容性单元测试", () => {
  it("encodeHash32 与原版 Obsidian 插件及 Go 端 UTF-16 滚动哈希逐字一致", () => {
    // 原版 share_dto.go 中的示例：未命名.md -> -677306325
    expect(encodeHash32("未命名.md")).toBe("-677306325");
    expect(encodeHash32("ReadMe.md")).toBe(String(jsPluginHash("ReadMe.md")));
    expect(encodeHash32("日记/🚀测试.md")).toBe(String(jsPluginHash("日记/🚀测试.md")));

    const sample = new Uint8Array([1, 2, 3, 255, 0, 42]);
    expect(encodeHash32Bytes(sample)).toBeTruthy();
  });

  it("JWT Token 与 54 字符 HMAC-SHA256 ShareToken 签发与校验", async () => {
    const jwt = await generateUserToken({
      uid: 7,
      nickname: "alice",
      tokenId: 42,
      nonce: "abc123",
      secretKey: "secret",
      machineId: "machine-1",
      expiryMs: 3600_000,
    });
    const parsed = await parseUserToken(jwt, "secret", "machine-1");
    expect(parsed.uid).toBe(7);
    expect(parsed.nickname).toBe("alice");
    expect(parsed.tokenId).toBe(42);
    expect(parsed.nonce).toBe("abc123");

    await expect(parseUserToken(jwt, "wrong-secret", "machine-1")).rejects.toBeDefined();

    const shareTok = await generateShareToken({
      shareId: 99,
      uid: 7,
      shareTokenKey: "fns",
      machineId: "machine-1",
      expiryMs: 3600_000,
    });
    // 原版 40 字节 RawURLEncoding 固定为 54 字符
    expect(shareTok.length).toBe(54);
    const parsedShare = await parseShareToken(shareTok, "fns", "machine-1");
    expect(parsedShare.sid).toBe(99);
    expect(parsedShare.uid).toBe(7);
  });

  it("密码哈希同时支持新 PBKDF2-SHA256 与原版 Go bcrypt 迁移哈希", async () => {
    const pbkdf2 = await generatePasswordHash("my-pass-123");
    expect(pbkdf2.startsWith("$pbkdf2-sha256$")).toBe(true);
    expect(await checkPasswordHash(pbkdf2, "my-pass-123")).toBe(true);
    expect(await checkPasswordHash(pbkdf2, "wrong")).toBe(false);

    const legacyBcrypt = bcrypt.hashSync("legacy-pwd", 4);
    expect(await checkPasswordHash(legacyBcrypt, "legacy-pwd")).toBe(true);
    expect(await checkPasswordHash(legacyBcrypt, "nope")).toBe(false);
  });

  it("3D-RBAC 权限校验与 Vault 白名单匹配", () => {
    expect(verifyPermissions("p:rest,ws c:obsidian* f:note_rw,file_w", "ws", "obsidianPlugin", "note_r")).toBe(true);
    expect(verifyPermissions("p:rest,ws c:obsidian* f:note_rw,file_w", "ws", "obsidianPlugin", "file_r")).toBe(true);
    expect(verifyPermissions("p:rest,ws c:obsidian* f:note_rw,file_w", "mcp", "obsidianPlugin", "note_r")).toBe(false);
    expect(verifyPermissions("p:rest c:webgui f:*", "ws", "webgui", "note_r")).toBe(false);
    expect(verifyVaultAccess("Work,Personal", "Work")).toBe(true);
    expect(verifyVaultAccess("Work,Personal", "Secret")).toBe(false);
  });

  it("三方文本合并、行冲突检测、强制合并与历史 PascalCase Diff", () => {
    const base = "line1\nline2\nline3";
    const c1 = "line1-mod\nline2\nline3";
    const c2 = "line1\nline2\nline3-mod";
    const okMerge = mergeTexts(base, c1, c2, true);
    expect(okMerge.hasConflict).toBe(false);
    expect(okMerge.content).toBe("line1-mod\nline2\nline3-mod");

    // 同行修改冲突
    const conflictMerge = mergeTexts(base, "line1-A\nline2\nline3", "line1-B\nline2\nline3", true);
    expect(conflictMerge.hasConflict).toBe(true);

    const forced = mergeTextsIgnoreConflictIgnoreDelete(base, "line1-A\nline2\nline3", "line1-B\nline2\nline3", true);
    expect(forced).toContain("A");
    expect(forced).toContain("B");

    const patch = makeDiffPatchText("hello", "hello world");
    const diffs = computeHistoryDiffs("hello", patch);
    expect(diffs).toEqual([
      { Type: 0, Text: "hello" },
      { Type: 1, Text: " world" },
    ]);
  });

  it("二进制文件分片帧 ('00' + 36B SessionID + 4B uint32 BE chunkIndex) 与墓碑闸门", () => {
    const sid = "123e4567-e89b-12d3-a456-426614174000";
    const body = new Uint8Array([10, 20, 30, 40]);
    const frame = encodeFileChunkFrame(sid, 7, body);
    expect(String.fromCharCode(frame[0], frame[1])).toBe("00");
    const decoded = decodeFileChunkPayload(frame.subarray(2))!;
    expect(decoded.sessionId).toBe(sid);
    expect(decoded.chunkIndex).toBe(7);
    expect(Array.from(decoded.chunkData)).toEqual([10, 20, 30, 40]);

    const deletedAt = Date.now();
    // 10 分钟前修改的旧重报 -> 拦截
    expect(isStaleRevive(deletedAt - 10 * 60_000, deletedAt - 20 * 60_000, deletedAt)).toBe(true);
    // 1 分钟前（容差 5 分钟内）的新建 -> 放行
    expect(isStaleRevive(deletedAt - 60_000, deletedAt - 60_000, deletedAt)).toBe(false);
  });

  it("Frontmatter 合并重构与 Obsidian WikiLinks/嵌入附件解析", () => {
    const md = "---\ntitle: Hello\ntags:\n  - a\n---\nBody text ![[pic.png]] [[Target|Alias]] ![alt](assets/photo.jpg)";
    const parsed = parseFrontmatter(md);
    expect(parsed.hasFrontmatter).toBe(true);
    expect(parsed.yamlData?.title).toBe("Hello");
    const merged = mergeFrontmatter(parsed.yamlData!, { status: "done" }, ["tags"]);
    const rebuilt = reconstructContent(merged, parsed.body);
    expect(rebuilt).toContain("status: done");
    expect(rebuilt).not.toContain("tags:");

    const links = parseWikiLinks(md);
    expect(links.length).toBe(2);
    const embeds = extractEmbeddedFilePaths(md);
    expect(embeds).toContain("pic.png");
    expect(embeds).toContain("assets/photo.jpg");
  });
});

function jsPluginHash(content: string): number {
  let hash = 0;
  for (let i = 0; i < content.length; i++) {
    const char = content.charCodeAt(i);
    hash = (hash << 5) - hash + char;
    hash &= hash;
  }
  return hash;
}
