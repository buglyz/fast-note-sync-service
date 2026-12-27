import { describe, it, expect } from "vitest";
import { createApp } from "../src/index";
import { createMockEnv } from "./helpers/mock-cf";

describe("批次一安全回归：REST/MCP 越权防护、管理员收敛与会话吊销（H2 / H3 / H5）", () => {
  it("默认管理员收敛、配置脱敏/白名单、REST/MCP Vault 隔离与改密封禁失效", async () => {
    const { env, kickedUsers, tokenScopeUpdates } = createMockEnv();
    const app = createApp();
    const req = (path: string, init?: RequestInit) =>
      app.fetch(new Request(`https://sync.example.com${path}`, init), env);

    // 注册 uid=1（管理员）与 uid=2（普通用户）
    const u1 = (await (
      await req("/api/user/register", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Client": "WebGui" },
        body: JSON.stringify({
          email: "u1@example.com",
          username: "userone",
          password: "password123",
          confirmPassword: "password123",
        }),
      })
    ).json()) as { data: { uid: number; token: string } };
    const u2 = (await (
      await req("/api/user/register", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Client": "WebGui" },
        body: JSON.stringify({
          email: "u2@example.com",
          username: "usertwo",
          password: "password123",
          confirmPassword: "password123",
        }),
      })
    ).json()) as { data: { uid: number; token: string } };

    const u1Headers = {
      Authorization: `Bearer ${u1.data.token}`,
      "Content-Type": "application/json",
      "X-Client": "WebGui",
    };
    const u2Headers = {
      Authorization: `Bearer ${u2.data.token}`,
      "Content-Type": "application/json",
      "X-Client": "WebGui",
    };

    // H3: ADMIN_UID=0 时仅 uid=1 为管理员，uid=2 必须被拒绝
    const checkU1 = (await (await req("/api/admin/check", { headers: u1Headers })).json()) as {
      data: { isAdmin: boolean };
    };
    const checkU2 = (await (await req("/api/admin/check", { headers: u2Headers })).json()) as {
      data: { isAdmin: boolean };
    };
    expect(checkU1.data.isAdmin).toBe(true);
    expect(checkU2.data.isAdmin).toBe(false);

    expect(((await (await req("/api/admin/config", { headers: u2Headers })).json()) as { code: number }).code).toBe(411);
    expect(((await (await req("/api/admin/gc", { headers: u2Headers })).json()) as { code: number }).code).toBe(411);
    expect(((await (await req("/api/admin/restart", { headers: u2Headers })).json()) as { code: number }).code).toBe(411);

    // H3: GET /api/admin/config 不回显明文密钥；POST /api/admin/config 严格过滤白名单并阻断改密钥
    const cfgGet = (await (await req("/api/admin/config", { headers: u1Headers })).json()) as {
      data: { authTokenKey: string; shareTokenKey: string };
    };
    expect(cfgGet.data.authTokenKey).toBe("");
    expect(cfgGet.data.shareTokenKey).toBe("");

    const cfgPost = (await (
      await req("/api/admin/config", {
        method: "POST",
        headers: u1Headers,
        body: JSON.stringify({
          authTokenKey: "hacked-key",
          shareTokenKey: "hacked-share",
          unknownEvilField: 123,
          pipelineWindowUp: 9999,
          maxPageSize: 50,
        }),
      })
    ).json()) as { data: Record<string, unknown> };
    expect(cfgPost.data.authTokenKey).toBeUndefined();
    expect(cfgPost.data.shareTokenKey).toBeUndefined();
    expect(cfgPost.data.unknownEvilField).toBeUndefined();
    expect(cfgPost.data.pipelineWindowUp).toBeUndefined();
    expect(cfgPost.data.maxPageSize).toBe(50);

    // H2: 准备 VaultA/VaultB 笔记与历史版本
    await req("/api/note", {
      method: "POST",
      headers: u1Headers,
      body: JSON.stringify({ vault: "VaultA", path: "a.md", content: "v1" }),
    });
    await req("/api/note", {
      method: "POST",
      headers: u1Headers,
      body: JSON.stringify({ vault: "VaultB", path: "b.md", content: "secret-v1" }),
    });
    await req("/api/note", {
      method: "POST",
      headers: u1Headers,
      body: JSON.stringify({ vault: "VaultB", path: "b.md", content: "secret-v2" }),
    });
    const histB = (await (
      await req("/api/note/histories?vault=VaultB&path=b.md", { headers: u1Headers })
    ).json()) as { data: { list: { id: number }[] } };
    const histIdB = histB.data.list[0].id;

    // 签发仅允许 VaultA 且仅 note_r 的受限 Token，及仅 VaultA 可写 Token
    const scopedTokRes = (await (
      await req("/api/token", {
        method: "POST",
        headers: u1Headers,
        body: JSON.stringify({
          clientType: "mcpClient",
          protocol: "rest,mcp",
          client: "*",
          function: "note_r",
          vaults: "VaultA",
        }),
      })
    ).json()) as { data: { id: number; token: string } };
    const scopedHeaders = {
      Authorization: `Bearer ${scopedTokRes.data.token}`,
      "Content-Type": "application/json",
      "x-client": "mcpClient",
    };

    const vaultATokRes = (await (
      await req("/api/token", {
        method: "POST",
        headers: u1Headers,
        body: JSON.stringify({
          clientType: "cli",
          protocol: "rest,mcp",
          client: "*",
          function: "note_rw",
          vaults: "VaultA",
        }),
      })
    ).json()) as { data: { id: number; token: string } };
    const vaultAHeaders = {
      Authorization: `Bearer ${vaultATokRes.data.token}`,
      "Content-Type": "application/json",
      "x-client": "cli",
    };

    // 仅 VaultA 的可写 Token 企图通过 JSON Body 写 VaultB 或访问/恢复 VaultB 历史 -> 均被 315 拦截
    const restCrossWrite = (await (
      await req("/api/note", {
        method: "POST",
        headers: vaultAHeaders,
        body: JSON.stringify({ vault: "VaultB", path: "evil.md", content: "pwn" }),
      })
    ).json()) as { code: number };
    expect(restCrossWrite.code).toBe(315);

    const histCrossGet = (await (
      await req(`/api/note/history?id=${histIdB}`, { headers: vaultAHeaders })
    ).json()) as { code: number };
    expect(histCrossGet.code).toBe(315);

    const histCrossRestore = (await (
      await req("/api/note/history/restore", {
        method: "PUT",
        headers: vaultAHeaders,
        body: JSON.stringify({ vault: "VaultA", historyId: histIdB }),
      })
    ).json()) as { code: number };
    expect(histCrossRestore.code).toBe(315);

    // MCP: note_r token 禁止调用 note_create_or_update
    const mcpWriteDenied = (await (
      await req("/api/mcp", {
        method: "POST",
        headers: { ...scopedHeaders, "X-Default-Vault-Name": "VaultA" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "note_create_or_update", arguments: { path: "x.md", content: "nope" } },
        }),
      })
    ).json()) as { result: { isError: boolean; content: { text: string }[] } };
    expect(mcpWriteDenied.result.isError).toBe(true);
    expect(mcpWriteDenied.result.content[0].text).toContain("Permission denied");

    // MCP: vaults=VaultA 禁止 vault_delete VaultB
    const vaultListAll = (await (await req("/api/vault", { headers: u1Headers })).json()) as {
      data: { id: number; vault: string }[];
    };
    const vaultBId = vaultListAll.data.find((v) => v.vault === "VaultB")!.id;
    const mcpVaultDelDenied = (await (
      await req("/api/mcp", {
        method: "POST",
        headers: vaultAHeaders,
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: { name: "vault_delete", arguments: { id: vaultBId } },
        }),
      })
    ).json()) as { result: { isError: boolean; content: { text: string }[] } };
    expect(mcpVaultDelDenied.result.isError).toBe(true);
    expect(mcpVaultDelDenied.result.content[0].text).toContain("vault access restricted");

    // PUT /api/token/:id 同步传播 vaults 至 DO
    await req(`/api/token/${vaultATokRes.data.id}`, {
      method: "PUT",
      headers: u1Headers,
      body: JSON.stringify({ vaults: "VaultA,VaultB" }),
    });
    expect(tokenScopeUpdates.some((t) => t.tokenId === vaultATokRes.data.id && t.vaults === "VaultA,VaultB")).toBe(true);

    // H5: 修改密码后旧 Token 立即失效并通知 DO 踢线
    const chPwd = (await (
      await req("/api/user/change_password", {
        method: "POST",
        headers: u2Headers,
        body: JSON.stringify({
          oldPassword: "password123",
          password: "newPassword456",
          confirmPassword: "newPassword456",
        }),
      })
    ).json()) as { code: number };
    expect(chPwd.code).toBe(5);
    expect(kickedUsers.some((k) => k.uid === u2.data.uid)).toBe(true);
    expect(((await (await req("/api/user/info", { headers: u2Headers })).json()) as { code: number }).code).toBe(308);

    // 管理员禁用用户后新签发 Token 立即失效
    const u2Relogin = (await (
      await req("/api/user/login", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Client": "WebGui" },
        body: JSON.stringify({ credentials: "usertwo", password: "newPassword456" }),
      })
    ).json()) as { data: { token: string } };
    const u2NewHeaders = {
      Authorization: `Bearer ${u2Relogin.data.token}`,
      "Content-Type": "application/json",
      "X-Client": "WebGui",
    };

    await req("/api/admin/users/update", {
      method: "POST",
      headers: u1Headers,
      body: JSON.stringify({ uid: u2.data.uid, email: "u2@example.com", username: "usertwo", isDeleted: true }),
    });
    expect(((await (await req("/api/user/info", { headers: u2NewHeaders })).json()) as { code: number }).code).toBe(308);
  });
});
