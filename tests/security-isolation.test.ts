import { describe, it, expect, beforeAll } from "vitest";
import { createApp } from "../src/index";
import { SyncHubDO } from "../src/ws/sync-hub-do";
import { createMockEnv } from "./helpers/mock-cf";
import { buildConfigFromEnv, loadRuntimeConfig, type Env } from "../src/types/env";
import { UserService } from "../src/services/user-service";
import { TokenService } from "../src/services/token-service";
import { NoteService } from "../src/services/note-service";
import { NoteEditService } from "../src/services/note-edit-service";
import { ShareService } from "../src/services/share-service";
import { encodeHash32 } from "../src/lib/hash";
import { matchConfigSyncRules } from "../src/lib/git-rules";
import { assertSafeExternalUrl, validateR2AccountId } from "../src/lib/security";
import { WSReceiveAction, WSSendAction } from "../src/lib/ws-actions";

class MockSocket {
  attachment: unknown = null;
  sent: (string | Uint8Array)[] = [];
  closed = false;
  closeReason = "";

  serializeAttachment(v: unknown): void {
    this.attachment = structuredClone(v);
  }
  deserializeAttachment(): unknown {
    return this.attachment ? structuredClone(this.attachment) : null;
  }
  send(data: string | ArrayBuffer | ArrayBufferView): void {
    if (typeof data === "string") {
      this.sent.push(data);
    } else if (data instanceof ArrayBuffer) {
      this.sent.push(new Uint8Array(data.slice(0)));
    } else {
      this.sent.push(
        new Uint8Array(data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength))
      );
    }
  }
  close(_code = 1000, reason = ""): void {
    this.closed = true;
    this.closeReason = reason;
  }
}

function makeWsMeta(traceId: string, overrides: Record<string, unknown> = {}) {
  return {
    traceId,
    uid: 0,
    nickname: "",
    tokenId: 0,
    scope: "",
    vaults: "",
    clientName: traceId,
    clientType: "obsidianPlugin",
    clientVersion: "2.5.0",
    clientPlatform: {},
    offlineSyncStrategy: "",
    protocol: "",
    protoVersion: 2,
    pbEnabled: false,
    useProtobuf: false,
    lang: "en",
    remoteAddr: "127.0.0.1",
    userAgent: "Obsidian/1.8",
    startTime: "2026-12-27 00:00:00",
    isAuth: false,
    isFirstSync: false,
    ...overrides,
  };
}

describe("批次一安全止血与多租户隔离回归测试（H1 ~ H10 / M4 / L1）", () => {
  beforeAll(() => {
    if (typeof (globalThis as Record<string, unknown>).WebSocketRequestResponsePair === "undefined") {
      (globalThis as Record<string, unknown>).WebSocketRequestResponsePair = class {
        constructor(
          public req: string,
          public res: string
        ) {}
      };
    }
  });

  it("H1 + H2 + H4 + H5: SyncHubDO 跨租户缓存隔离、广播越权过滤、ClientInfo 鉴权防篡改、只读 delItems 拦截与用户踢线", async () => {
    const { env } = createMockEnv();
    const config = buildConfigFromEnv(env);
    const userSvc = new UserService(env, config);
    const tokSvc = new TokenService(env, config);

    const alice = await userSvc.register(
      { email: "a@example.com", username: "alice1", password: "password123", confirmPassword: "password123" },
      { clientType: "webgui", ip: "127.0.0.1", userAgent: "UA" }
    );
    const bob = await userSvc.register(
      { email: "b@example.com", username: "bob1", password: "password123", confirmPassword: "password123" },
      { clientType: "webgui", ip: "127.0.0.1", userAgent: "UA" }
    );

    // Alice 写一篇机密笔记
    await new NoteService(env, config).modifyOrCreate(
      alice.uid,
      { vault: "SecretVault", path: "secret.md", content: "TOP_SECRET_ALICE" },
      false
    );

    const aliceTok = await tokSvc.issueManualToken(alice.uid, alice.username, {
      clientType: "obsidianPlugin",
      protocol: "ws",
      client: "obsidianPlugin",
      function: "*",
    });
    const aliceVaultATok = await tokSvc.issueManualToken(alice.uid, alice.username, {
      clientType: "obsidianPlugin",
      protocol: "ws",
      client: "obsidianPlugin",
      function: "note_r",
      vaults: "PublicVault",
    });
    const aliceReadOnlyTok = await tokSvc.issueManualToken(alice.uid, alice.username, {
      clientType: "obsidianPlugin",
      protocol: "ws",
      client: "obsidianPlugin",
      function: "note_r,file_r,config_r",
    });
    const bobTok = await tokSvc.issueManualToken(bob.uid, bob.username, {
      clientType: "obsidianPlugin",
      protocol: "ws",
      client: "obsidianPlugin",
      function: "*",
    });

    const sockets: MockSocket[] = [];
    const hub = new SyncHubDO(
      {
        setWebSocketAutoResponse: () => {},
        acceptWebSocket: (ws: MockSocket) => sockets.push(ws),
        getWebSockets: () => sockets.filter((s) => !s.closed),
      } as unknown as DurableObjectState,
      env
    );

    // 未鉴权连接调用 ClientInfo 必须被拒绝
    const unauthSock = new MockSocket();
    sockets.push(unauthSock);
    unauthSock.serializeAttachment(makeWsMeta("trace-unauth"));
    await hub.webSocketMessage(
      unauthSock as unknown as WebSocket,
      `${WSReceiveAction.ClientInfo}|${JSON.stringify({ name: "Hacker", type: "webgui" })}`
    );
    expect(String(unauthSock.sent[0])).toContain('"code":307');

    // 建立 Alice(全权)、Alice(仅 PublicVault)、Alice(只读)、Bob 四个在线连接
    const sockAlice = new MockSocket();
    const sockAlicePub = new MockSocket();
    const sockAliceRo = new MockSocket();
    const sockBob = new MockSocket();
    sockets.push(sockAlice, sockAlicePub, sockAliceRo, sockBob);
    sockAlice.serializeAttachment(makeWsMeta("trace-alice"));
    sockAlicePub.serializeAttachment(makeWsMeta("trace-alice-pub"));
    sockAliceRo.serializeAttachment(makeWsMeta("trace-alice-ro"));
    sockBob.serializeAttachment(makeWsMeta("trace-bob"));

    await hub.webSocketMessage(sockAlice as unknown as WebSocket, `${WSReceiveAction.Authorization}|${aliceTok.token}`);
    await hub.webSocketMessage(sockAlicePub as unknown as WebSocket, `${WSReceiveAction.Authorization}|${aliceVaultATok.token}`);
    await hub.webSocketMessage(sockAliceRo as unknown as WebSocket, `${WSReceiveAction.Authorization}|${aliceReadOnlyTok.token}`);
    await hub.webSocketMessage(sockBob as unknown as WebSocket, `${WSReceiveAction.Authorization}|${bobTok.token}`);

    // H2: 已鉴权后发送 ClientInfo 企图篡改 clientType -> 必须维持原 clientType 不变
    await hub.webSocketMessage(
      sockAlice as unknown as WebSocket,
      `${WSReceiveAction.ClientInfo}|${JSON.stringify({ name: "MyMac", type: "webgui" })}`
    );
    expect((sockAlice.deserializeAttachment() as { clientType: string }).clientType).toBe("obsidianPlugin");

    // H1: Alice 发起 NoteSync(context="shared-ctx") 填充下载队列，随后 Bob 用相同 context="shared-ctx" 发 PageAck=-1
    sockAlice.sent.length = 0;
    sockBob.sent.length = 0;
    await hub.webSocketMessage(
      sockAlice as unknown as WebSocket,
      `${WSReceiveAction.NoteSync}|${JSON.stringify({ context: "shared-ctx", vault: "SecretVault", lastTime: 0, notes: [] })}`
    );
    await hub.webSocketMessage(
      sockBob as unknown as WebSocket,
      `${WSReceiveAction.NoteSyncPageAck}|${JSON.stringify({ context: "shared-ctx", vault: "SecretVault", pageIndex: -1 })}`
    );
    // Bob 绝不能拿到 TOP_SECRET_ALICE，只能收到空 NoteSyncEnd
    const bobOutput = sockBob.sent.map(String).join("\n");
    expect(bobOutput).not.toContain("TOP_SECRET_ALICE");
    expect(bobOutput).toContain(WSSendAction.NoteSyncEnd);

    // Alice 自己拉取 PageAck=-1 仍可正常收到机密笔记
    sockAlice.sent.length = 0;
    await hub.webSocketMessage(
      sockAlice as unknown as WebSocket,
      `${WSReceiveAction.NoteSyncPageAck}|${JSON.stringify({ context: "shared-ctx", vault: "SecretVault", pageIndex: -1 })}`
    );
    expect(sockAlice.sent.map(String).join("\n")).toContain("TOP_SECRET_ALICE");

    // H2: 向 Alice 的 SecretVault 广播时，仅授权 PublicVault 的 sockAlicePub 不得收到
    sockAlicePub.sent.length = 0;
    sockAlice.sent.length = 0;
    await hub.fetch(
      new Request("https://sync-hub/internal/broadcast", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          uid: alice.uid,
          action: WSSendAction.NoteSyncModify,
          res: { code: 1, status: true, vault: "SecretVault", data: { path: "secret.md", content: "SECRET_UPDATE" } },
        }),
      })
    );
    expect(sockAlice.sent.map(String).join("\n")).toContain("SECRET_UPDATE");
    expect(sockAlicePub.sent.length).toBe(0);

    // H4: 只读连接 sockAliceRo 发 delNotes（包括服务端存在的与不存在的路径），不得删除且不得广播删除，也不得自动建库
    sockAlice.sent.length = 0;
    await hub.webSocketMessage(
      sockAliceRo as unknown as WebSocket,
      `${WSReceiveAction.NoteSync}|${JSON.stringify({
        context: "ro-del",
        vault: "SecretVault",
        lastTime: 0,
        notes: [],
        delNotes: [
          { path: "secret.md", pathHash: encodeHash32("secret.md") },
          { path: "phantom.md", pathHash: encodeHash32("phantom.md") },
        ],
      })}`
    );
    expect(sockAlice.sent.map(String).join("\n")).not.toContain(WSSendAction.NoteSyncDelete);
    const stillThere = await new NoteService(env, config).get(alice.uid, {
      vault: "SecretVault",
      path: "secret.md",
    });
    expect(stillThere.content).toBe("TOP_SECRET_ALICE");

    // 只读连接同步不存在的 Vault 时不得创建新库
    await hub.webSocketMessage(
      sockAliceRo as unknown as WebSocket,
      `${WSReceiveAction.NoteSync}|${JSON.stringify({ context: "ro-new", vault: "GhostVault", lastTime: 0, notes: [] })}`
    );
    const ghostRow = await env.DB.prepare("SELECT id FROM vault WHERE uid = ? AND vault = 'GhostVault'")
      .bind(alice.uid)
      .first();
    expect(ghostRow).toBeNull();

    // H2: 非管理员 Bob 只能踢自己，不能按 traceId 踢 Alice
    const denyKick = (await (
      await hub.fetch(
        new Request(`https://sync-hub/internal/clients/trace-alice?uid=${bob.uid}`, { method: "DELETE" })
      )
    ).json()) as { kicked: boolean };
    expect(denyKick.kicked).toBe(false);
    expect(sockAlice.closed).toBe(false);

    // H5: /internal/user/kick 断开 Alice 所有在线连接
    await hub.fetch(
      new Request("https://sync-hub/internal/user/kick", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ uid: alice.uid }),
      })
    );
    expect(sockAlice.closed).toBe(true);
    expect(sockAlicePub.closed).toBe(true);
    expect(sockBob.closed).toBe(false);
  });

  it("H2 + H3 + H5 + H7 + H8 + L1: REST/MCP 越权防护、默认管理员收敛、配置脱敏/白名单、改密封禁失效、附件缓存/XSS 与 CORS 收紧", async () => {
    const { env, kickedUsers, tokenScopeUpdates } = createMockEnv();
    const app = createApp();
    const req = (path: string, init?: RequestInit) =>
      app.fetch(new Request(`https://sync.example.com${path}`, init), env);

    // 注册 uid=1（管理员）与 uid=2（普通用户）
    const u1 = (await (
      await req("/api/user/register", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Client": "WebGui" },
        body: JSON.stringify({ email: "u1@example.com", username: "userone", password: "password123", confirmPassword: "password123" }),
      })
    ).json()) as { data: { uid: number; token: string } };
    const u2 = (await (
      await req("/api/user/register", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Client": "WebGui" },
        body: JSON.stringify({ email: "u2@example.com", username: "usertwo", password: "password123", confirmPassword: "password123" }),
      })
    ).json()) as { data: { uid: number; token: string } };

    const u1Headers = { Authorization: `Bearer ${u1.data.token}`, "Content-Type": "application/json", "X-Client": "WebGui" };
    const u2Headers = { Authorization: `Bearer ${u2.data.token}`, "Content-Type": "application/json", "X-Client": "WebGui" };

    // H3: ADMIN_UID=0 时仅 uid=1 为管理员，uid=2 必须被拒绝
    const checkU1 = (await (await req("/api/admin/check", { headers: u1Headers })).json()) as { data: { isAdmin: boolean } };
    const checkU2 = (await (await req("/api/admin/check", { headers: u2Headers })).json()) as { data: { isAdmin: boolean } };
    expect(checkU1.data.isAdmin).toBe(true);
    expect(checkU2.data.isAdmin).toBe(false);

    const u2AdminCfg = (await (await req("/api/admin/config", { headers: u2Headers })).json()) as { code: number };
    expect(u2AdminCfg.code).toBe(411);
    const u2Gc = (await (await req("/api/admin/gc", { headers: u2Headers })).json()) as { code: number };
    expect(u2Gc.code).toBe(411);
    const u2Restart = (await (await req("/api/admin/restart", { headers: u2Headers })).json()) as { code: number };
    expect(u2Restart.code).toBe(411);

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
          extApiUrl: "https://sync.example.com</script><script>alert(1)</script>",
        }),
      })
    ).json()) as { data: Record<string, unknown> };
    expect(cfgPost.data.authTokenKey).toBeUndefined();
    expect(cfgPost.data.shareTokenKey).toBeUndefined();
    expect(cfgPost.data.unknownEvilField).toBeUndefined();
    expect(cfgPost.data.pipelineWindowUp).toBeUndefined();
    expect(cfgPost.data.maxPageSize).toBe(50);

    // H7: injectApiUrl 转义 </script> 防止闭合脚本注入
    const htmlEnv = {
      ...env,
      ASSETS: {
        async fetch() {
          return new Response("<html><body><div id='app'></div></body></html>");
        },
      },
    } as unknown as Env;
    const guiRes = await app.fetch(new Request("https://sync.example.com/webgui/"), htmlEnv);
    const guiHtml = await guiRes.text();
    expect(guiHtml).not.toContain("</script><script>alert(1)");
    expect(guiHtml).toContain("\\u003c/script\\u003e");

    // H2: REST Body vaults 与 history/restore 越权阻断 + MCP 工具级 RBAC & vault_* 越权阻断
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

    // 签发仅允许 VaultA 且仅 note_r 的受限 Token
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

    // REST Body 传 VaultB -> 被拒 (315)
    const bodyVaultBypass = (await (
      await req("/api/note", {
        method: "POST",
        headers: { ...u1Headers },
        body: JSON.stringify({ vault: "VaultA", path: "a2.md", content: "ok" }),
      })
    ).json()) as { code: number };
    expect(bodyVaultBypass.code).toBe(2);

    // 仅 VaultA 的可写 Token 企图通过 JSON Body 写 VaultB 或用 VaultA 壳恢复 VaultB 的 historyId -> 均被 315 拦截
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

    // MCP: note_r token 禁止调用 note_create_or_update 与 file_list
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

    // H7 + L1: 上传 SVG 附件，校验私有缓存头、CSP sandbox、Content-Disposition 与 ?token= 仅对 /api/file 放行
    const svgForm = new FormData();
    svgForm.append("vault", "VaultA");
    svgForm.append("path", "xss.svg");
    svgForm.append("file", new File([new TextEncoder().encode("<svg onload=alert(1)/>")], "xss.svg", { type: "image/svg+xml" }));
    await req("/api/file", {
      method: "POST",
      headers: { Authorization: `Bearer ${u1.data.token}`, "X-Client": "WebGui" },
      body: svgForm,
    });

    const svgDownload = await req(`/api/file?vault=VaultA&path=xss.svg&token=${encodeURIComponent(u1.data.token)}`);
    expect(svgDownload.status).toBe(200);
    expect(svgDownload.headers.get("Cache-Control")).toContain("private");
    expect(svgDownload.headers.get("Cache-Control")).not.toContain("public");
    expect(svgDownload.headers.get("Vary")).toContain("Authorization");
    expect(svgDownload.headers.get("Content-Security-Policy")).toContain("sandbox");
    expect(svgDownload.headers.get("Content-Disposition")).toContain("attachment");
    expect(svgDownload.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(svgDownload.headers.get("Referrer-Policy")).toBe("no-referrer");

    // 普通 API 禁止 ?token= query 传递认证令牌
    const queryTokNotes = (await (
      await req(`/api/notes?vault=VaultA&token=${encodeURIComponent(u1.data.token)}`)
    ).json()) as { code: number };
    expect(queryTokNotes.code).toBe(307);

    // H8: 默认 CORS 不再反射 Origin + Allow-Credentials: true；白名单模式严格匹配
    const corsDefaultRes = await req("/api/health", { headers: { Origin: "https://evil.attacker" } });
    expect(corsDefaultRes.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(corsDefaultRes.headers.get("Access-Control-Allow-Credentials")).toBeNull();

    const strictCorsEnv = { ...env, CORS_ALLOWED_ORIGINS: "https://trusted.app" } as Env;
    const corsBlocked = await app.fetch(
      new Request("https://sync.example.com/api/health", { headers: { Origin: "https://evil.attacker" } }),
      strictCorsEnv
    );
    expect(corsBlocked.headers.get("Access-Control-Allow-Origin")).toBeNull();
    expect(corsBlocked.headers.get("Vary")).toContain("Origin");

    const corsAllowed = await app.fetch(
      new Request("https://sync.example.com/api/health", { headers: { Origin: "https://trusted.app" } }),
      strictCorsEnv
    );
    expect(corsAllowed.headers.get("Access-Control-Allow-Origin")).toBe("https://trusted.app");
    expect(corsAllowed.headers.get("Access-Control-Allow-Credentials")).toBe("true");

    // H5: 用户修改密码后旧 Token 立即失效并通知 DO 踢线
    const chPwd = (await (
      await req("/api/user/change_password", {
        method: "POST",
        headers: u2Headers,
        body: JSON.stringify({ oldPassword: "password123", password: "newPassword456", confirmPassword: "newPassword456" }),
      })
    ).json()) as { code: number };
    expect(chPwd.code).toBe(5);
    expect(kickedUsers.some((k) => k.uid === u2.data.uid)).toBe(true);

    const u2OldTokenAfterPwd = (await (await req("/api/user/info", { headers: u2Headers })).json()) as { code: number };
    expect(u2OldTokenAfterPwd.code).toBe(308);

    // 重新登录 u2 后，管理员禁用 u2 -> 立即吊销令牌并踢线
    const u2Relogin = (await (
      await req("/api/user/login", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Client": "WebGui" },
        body: JSON.stringify({ credentials: "usertwo", password: "newPassword456" }),
      })
    ).json()) as { data: { token: string } };
    const u2NewHeaders = { Authorization: `Bearer ${u2Relogin.data.token}`, "Content-Type": "application/json", "X-Client": "WebGui" };

    await req("/api/admin/users/update", {
      method: "POST",
      headers: u1Headers,
      body: JSON.stringify({ uid: u2.data.uid, email: "u2@example.com", username: "usertwo", isDeleted: true }),
    });
    const u2AfterBan = (await (await req("/api/user/info", { headers: u2NewHeaders })).json()) as { code: number };
    expect(u2AfterBan.code).toBe(308);
  });

  it("H6 + H9 + H10: 未配密钥原子随机生成、SSRF/短链代理阻断、以及 ReDoS 防护", async () => {
    const { env } = createMockEnv();
    // H6: 未配置 AUTH_TOKEN_KEY / SHARE_TOKEN_KEY 时自动生成 64 位十六进制随机密钥并落库保持稳定
    const noSecretEnv: Env = { ...env, AUTH_TOKEN_KEY: "", SHARE_TOKEN_KEY: "" };
    const cfg1 = await loadRuntimeConfig(noSecretEnv);
    const cfg2 = await loadRuntimeConfig(noSecretEnv);
    expect(cfg1.security.authTokenKey).toMatch(/^[a-f0-9]{64}$/);
    expect(cfg1.security.shareTokenKey).toMatch(/^[a-f0-9]{64}$/);
    expect(cfg1.security.authTokenKey).not.toBe("fast-note-sync-Auth-Token");
    expect(cfg1.security.shareTokenKey).not.toBe("fns");
    expect(cfg1.security.authTokenKey).toBe(cfg2.security.authTokenKey);
    expect(cfg1.security.shareTokenKey).toBe(cfg2.security.shareTokenKey);

    // H9: SSRF 与 R2 Account ID 主机名注入阻断
    expect(() => assertSafeExternalUrl("http://127.0.0.1:8080/a", { allowHttp: true })).toThrow();
    expect(() => assertSafeExternalUrl("http://169.254.169.254/latest/meta-data", { allowHttp: true })).toThrow();
    expect(() => assertSafeExternalUrl("http://10.0.0.5/dav", { allowHttp: true })).toThrow();
    expect(() => assertSafeExternalUrl("http://[::1]/dav", { allowHttp: true })).toThrow();
    expect(() => assertSafeExternalUrl("http://[::ffff:127.0.0.1]/dav", { allowHttp: true })).toThrow();
    expect(() => assertSafeExternalUrl("https://localhost/api", { allowHttp: true })).toThrow();
    expect(() => assertSafeExternalUrl("file:///etc/passwd", { allowHttp: true })).toThrow();
    expect(() => assertSafeExternalUrl("https://user:pass@example.com/dav", { allowHttp: true })).toThrow();
    expect(assertSafeExternalUrl("https://s3.us-east-1.amazonaws.com/bucket", { allowHttp: true }).hostname).toBe(
      "s3.us-east-1.amazonaws.com"
    );
    expect(validateR2AccountId("abc123def456")).toBe(true);
    expect(validateR2AccountId("evil.com#@")).toBe(false);
    expect(validateR2AccountId("127.0.0.1/path")).toBe(false);

    // H9: 短链禁止代签任意外部 URL
    const config = buildConfigFromEnv(env);
    const reg = await new UserService(env, config).register(
      { email: "sl@example.com", username: "sluser", password: "password123", confirmPassword: "password123" },
      { clientType: "webgui", ip: "127.0.0.1", userAgent: "UA" }
    );
    await new NoteService(env, config).modifyOrCreate(
      reg.uid,
      { vault: "V1", path: "n.md", content: "hello" },
      false
    );
    const shareSvc = new ShareService(env, config);
    await shareSvc.create(reg.uid, { vault: "V1", path: "n.md" });
    await expect(
      shareSvc.createShortLink(
        reg.uid,
        { vault: "V1", path: "n.md", url: "https://phishing.evil/login" },
        "https://sync.example.com"
      )
    ).rejects.toThrow();

    // H10: NoteEditService.replace 拦截嵌套量词 ReDoS，同时放行合法带捕获组正则
    const editSvc = new NoteEditService(env, config);
    await expect(
      editSvc.replace(reg.uid, {
        vault: "V1",
        path: "n.md",
        find: "(a+)+$",
        replace: "x",
        regex: true,
      })
    ).rejects.toMatchObject({ code: 443 });

    const okReplace = await editSvc.replace(reg.uid, {
      vault: "V1",
      path: "n.md",
      find: "(he)(llo)",
      replace: "$2-$1",
      regex: true,
      all: true,
    });
    expect(okReplace.matchCount).toBe(1);
    expect(okReplace.note.content).toBe("llo-he");

    // H10: git-rules 线性 glob 匹配器面对恶意多 ** 瞬间完成
    const t0 = Date.now();
    const evilRule = ".obsidian/" + "**/".repeat(25) + "target.json";
    const evilPath = ".obsidian/" + "a/".repeat(40) + "miss.json";
    expect(matchConfigSyncRules(evilPath, [evilRule])).toBe(false);
    expect(Date.now() - t0).toBeLessThan(100);
  });
});
