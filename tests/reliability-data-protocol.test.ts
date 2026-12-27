import { describe, it, expect } from "vitest";
import { createApp } from "../src/index";
import { createMockEnv } from "./helpers/mock-cf";
import { buildConfigFromEnv, type Env } from "../src/types/env";
import { TokenService } from "../src/services/token-service";
import { FileService } from "../src/services/file-service";
import { FolderService } from "../src/services/folder-service";
import { ShareService } from "../src/services/share-service";
import { encodeBasicAuth, encodeRfc3986 } from "../src/lib/encoding";
import { parseFrontmatter } from "../src/lib/frontmatter";
import { ProtoReader } from "../src/lib/proto/wire";
import { parseUserToken } from "../src/lib/token";
import { WSSendAction } from "../src/lib/ws-actions";

describe("批次二可靠性回归：目录/分享/编码/协议与 MCP 边界（H12 / M3 / M5 ~ M8）", () => {
  it("目录 LIKE 转义与层级重命名、SyncLog -1、附件分享、中文静态路径、SigV4、畸形 Protobuf 与 MCP 边界", async () => {
    const { env, broadcasts } = createMockEnv();
    const config = buildConfigFromEnv(env);
    const app = createApp();
    const req = (path: string, init?: RequestInit) =>
      app.fetch(new Request(`https://sync.example.com${path}`, init), env);

    const reg = (await (
      await req("/api/user/register", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Client": "WebGui" },
        body: JSON.stringify({
          email: "rel@example.com",
          username: "reluser",
          password: "password123",
          confirmPassword: "password123",
        }),
      })
    ).json()) as { data: { uid: number; token: string } };
    const headers = {
      Authorization: `Bearer ${reg.data.token}`,
      "Content-Type": "application/json",
      "X-Client": "WebGui",
    };

    // H12: FolderService.rename 含 "_" 路径不得误迁 axb，且多层子目录按 level ASC 无重复建行
    const folderSvc = new FolderService(env);
    await folderSvc.updateOrCreate(reg.data.uid, { vault: "FV", path: "a_b/sub/deep" });
    await folderSvc.updateOrCreate(reg.data.uid, { vault: "FV", path: "axb/keep" });
    await folderSvc.rename(reg.data.uid, { vault: "FV", oldPath: "a_b", path: "renamed" });

    const activeFolders = await env.DB.prepare(
      "SELECT path FROM folder WHERE uid = ? AND action != 'delete' ORDER BY path ASC"
    )
      .bind(reg.data.uid)
      .all<{ path: string }>();
    const paths = (activeFolders.results ?? []).map((r) => r.path);
    expect(paths).toContain("axb");
    expect(paths).toContain("axb/keep");
    expect(paths).toContain("renamed");
    expect(paths).toContain("renamed/sub");
    expect(paths).toContain("renamed/sub/deep");
    expect(new Set(paths).size).toBe(paths.length);

    // H12: SyncLog 查询不存在的 Vault 返回空列表而非全库日志
    const missingVaultLogs = (await (
      await req("/api/sync-logs?vault=NonExistentVault", { headers })
    ).json()) as { data: { list: unknown[]; pager: { totalRows: number } } };
    expect(missingVaultLogs.data.list.length).toBe(0);
    expect(missingVaultLogs.data.pager.totalRows).toBe(0);

    // M3: 附件分享支持改密、取消，软删附件自动吊销分享并禁止下载；不传 password 更新时 isPassword 保持 true
    const fileSvc = new FileService(env, config);
    await fileSvc.directUpload(reg.data.uid, { vault: "FV", path: "doc.png", bytes: new Uint8Array([1, 2, 3]) });
    const shareSvc = new ShareService(env, config);
    const sh1 = await shareSvc.create(reg.data.uid, { vault: "FV", path: "doc.png", password: "p1" });
    expect(sh1.isPassword).toBe(true);
    const sh2 = await shareSvc.create(reg.data.uid, { vault: "FV", path: "doc.png" });
    expect(sh2.isPassword).toBe(true);

    await shareSvc.updatePassword(reg.data.uid, { vault: "FV", path: "doc.png", password: "p2" });
    const shareFileOk = await req(`/api/share/file?id=${sh1.id}&shareToken=${sh1.token}&password=p2`);
    expect(shareFileOk.status).toBe(200);

    await fileSvc.delete(reg.data.uid, { vault: "FV", path: "doc.png" });
    const shareFileAfterDel = await req(`/api/share/file?id=${sh1.id}&shareToken=${sh1.token}&password=p2`);
    expect(shareFileAfterDel.status).toBe(200);
    expect(((await shareFileAfterDel.json()) as { code: number }).code).toBe(482);

    // M5: 中文库名静态附件路径正确切片 + 非法百分号返回 400 不崩溃
    await fileSvc.directUpload(reg.data.uid, { vault: "中文库", path: "图/pic.png", bytes: new Uint8Array([7, 8]) });
    const staticEnv = {
      ...env,
      ATTACHMENT_STATIC_ENABLE: "true",
      ATTACHMENT_STATIC_ALLOWED_VAULTS: JSON.stringify({ [String(reg.data.uid)]: ["中文库"] }),
      ATTACHMENT_STATIC_ALLOWED_TYPES: ".png",
    } as Env;
    const cnStaticRes = await app.fetch(
      new Request(
        `https://sync.example.com/attachments/${reg.data.uid}/${encodeURIComponent("中文库")}/${encodeURIComponent("图")}/pic.png`
      ),
      staticEnv
    );
    expect(cnStaticRes.status).toBe(200);
    const badPctRes = await app.fetch(
      new Request(`https://sync.example.com/attachments/${reg.data.uid}/%E0%A4%A/pic.png`),
      staticEnv
    );
    expect(badPctRes.status).toBe(400);

    // M6: RFC 3986 编码与 UTF-8 Basic Auth
    expect(encodeRfc3986("a!(b)'*c")).toBe("a%21%28b%29%27%2Ac");
    expect(encodeBasicAuth("用户", "密码🔑").startsWith("Basic ")).toBe(true);

    // M7: ProtoReader 拦截 fieldNumber=0 与负数/越界 WIRE_BYTES skip
    expect(() => new ProtoReader(new Uint8Array([0x00])).readTag()).toThrow();
    expect(() =>
      new ProtoReader(new Uint8Array([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01])).skip(2)
    ).toThrow();

    // M7: parseFrontmatter 正确处理空 frontmatter 与 ----
    const emptyFm = parseFrontmatter("---\n---\nBody line\n");
    expect(emptyFm.hasFrontmatter).toBe(true);
    expect(emptyFm.yamlData).toEqual({});
    expect(emptyFm.body).toBe("Body line\n");
    expect(parseFrontmatter("---\ntitle: ok\n----\nnot closed").hasFrontmatter).toBe(false);

    // M7: parseUserToken 拒绝缺 exp 的 JWT
    const unsignedHeader = btoa(JSON.stringify({ alg: "HS256", typ: "JWT" })).replace(/=+$/, "");
    const payloadNoExp = btoa(JSON.stringify({ uid: 1, tokenId: 1 })).replace(/=+$/, "");
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode("sec_mid"),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"]
    );
    const sig = new Uint8Array(
      await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${unsignedHeader}.${payloadNoExp}`))
    );
    let bin = "";
    for (const b of sig) bin += String.fromCharCode(b);
    const sigB64 = btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
    await expect(parseUserToken(`${unsignedHeader}.${payloadNoExp}.${sigB64}`, "sec", "mid")).rejects.toMatchObject({
      code: 308,
    });

    // M7: setting/rename 同时广播 SettingSyncDelete(旧路径) 与 SettingSyncModify(新路径)
    await req("/api/setting", {
      method: "POST",
      headers,
      body: JSON.stringify({ vault: "FV", path: "old.json", content: "{}" }),
    });
    broadcasts.length = 0;
    await req("/api/setting/rename", {
      method: "POST",
      headers,
      body: JSON.stringify({ vault: "FV", oldPath: "old.json", newPath: "new.json" }),
    });
    expect(broadcasts.some((b) => b.action === WSSendAction.SettingSyncDelete)).toBe(true);
    expect(broadcasts.some((b) => b.action === WSSendAction.SettingSyncModify)).toBe(true);

    // M8: MCP 非法 JSON 返回 HTTP 400 + -32700，批处理 > 20 返回 400 + -32600
    const mcpTok = await new TokenService(env, config).issueManualToken(reg.data.uid, "reluser", {
      clientType: "mcpClient",
      protocol: "mcp",
      client: "*",
      function: "*",
    });
    const mcpHeaders = {
      Authorization: `Bearer ${mcpTok.token}`,
      "Content-Type": "application/json",
      "x-client": "mcpClient",
    };
    const badJson = await req("/api/mcp", { method: "POST", headers: mcpHeaders, body: "{broken" });
    expect(badJson.status).toBe(400);
    expect(((await badJson.json()) as { error: { code: number } }).error.code).toBe(-32700);

    const hugeBatch = await req("/api/mcp", {
      method: "POST",
      headers: mcpHeaders,
      body: JSON.stringify(Array.from({ length: 21 }, (_, i) => ({ jsonrpc: "2.0", id: i, method: "ping" }))),
    });
    expect(hugeBatch.status).toBe(400);
    expect(((await hugeBatch.json()) as { error: { code: number } }).error.code).toBe(-32600);
  });
});
