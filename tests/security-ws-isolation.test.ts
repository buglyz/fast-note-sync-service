import { describe, it, expect, beforeAll } from "vitest";
import { SyncHubDO } from "../src/ws/sync-hub-do";
import { createMockEnv } from "./helpers/mock-cf";
import { ensureWebSocketPairGlobal, makeWsMeta, MockSocket } from "./helpers/ws-mock";
import { buildConfigFromEnv } from "../src/types/env";
import { UserService } from "../src/services/user-service";
import { TokenService } from "../src/services/token-service";
import { NoteService } from "../src/services/note-service";
import { encodeHash32 } from "../src/lib/hash";
import { WSReceiveAction, WSSendAction } from "../src/lib/ws-actions";

describe("批次一安全回归：WebSocket 多租户隔离与写权限门控（H1 / H2 / H4 / H5）", () => {
  beforeAll(() => {
    ensureWebSocketPairGlobal();
  });

  it("SyncHubDO 跨租户缓存隔离、广播越权过滤、ClientInfo 鉴权防篡改、只读 delItems 拦截与用户踢线", async () => {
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

    // H4: 只读连接 sockAliceRo 发 delNotes 不得删除且不得广播删除，也不得自动建库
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

    await hub.webSocketMessage(
      sockAliceRo as unknown as WebSocket,
      `${WSReceiveAction.NoteSync}|${JSON.stringify({ context: "ro-new", vault: "GhostVault", lastTime: 0, notes: [] })}`
    );
    const ghostRow = await env.DB.prepare("SELECT id FROM vault WHERE uid = ? AND vault = 'GhostVault'")
      .bind(alice.uid)
      .first();
    expect(ghostRow).toBeNull();

    // H2: 非管理员 Bob 不能按 traceId 踢 Alice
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
});
