import path from "node:path";
import protobuf from "protobufjs";
import { describe, it, expect, beforeAll } from "vitest";
import { SyncHubDO } from "../src/ws/sync-hub-do";
import { createMockEnv } from "./helpers/mock-cf";
import { UserService } from "../src/services/user-service";
import { TokenService } from "../src/services/token-service";
import { buildConfigFromEnv, type Env } from "../src/types/env";
import { encodeHash32 } from "../src/lib/hash";
import { PROTOBUF_PREFIX, WSReceiveAction, WSSendAction } from "../src/lib/ws-actions";

/** 模拟 Cloudflare Workers Hibernation WebSocket */
class MockServerWebSocket {
  attachment: unknown = null;
  sent: (string | Uint8Array)[] = [];
  closed = false;
  closeCode = 0;
  closeReason = "";

  serializeAttachment(value: unknown): void {
    this.attachment = structuredClone(value);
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
  close(code = 1000, reason = ""): void {
    this.closed = true;
    this.closeCode = code;
    this.closeReason = reason;
  }
}

describe("SyncHubDO WebSocket 握手、Protobuf 提前升级与多设备广播", () => {
  let root: protobuf.Root;

  beforeAll(async () => {
    root = await protobuf.load(path.resolve("proto/v1/sync.proto"));
    if (typeof (globalThis as Record<string, unknown>).WebSocketRequestResponsePair === "undefined") {
      (globalThis as Record<string, unknown>).WebSocketRequestResponsePair = class {
        constructor(
          public req: string,
          public res: string
        ) {}
      };
    }
  });

  it("验证 pv=2&pb=1&protocol=protobuf 握手：Authorization 以 JSON 回复，随后立即切换 pb 二进制帧收发与多设备广播", async () => {
    const { env } = createMockEnv();
    const config = buildConfigFromEnv(env);
    const userSvc = new UserService(env, config);
    const reg = await userSvc.register(
      {
        email: "ws@example.com",
        username: "wsuser",
        password: "password123",
        confirmPassword: "password123",
      },
      { clientType: "webgui", ip: "127.0.0.1", userAgent: "Mozilla" }
    );
    const tok = await new TokenService(env, config).issueManualToken(reg.uid, reg.username, {
      clientType: "obsidianPlugin",
      protocol: "ws,rest",
      client: "*",
      function: "*",
      expiredDays: 30,
    });

    const sockets: MockServerWebSocket[] = [];
    const mockCtx = {
      setWebSocketAutoResponse: () => {},
      acceptWebSocket: (ws: MockServerWebSocket) => sockets.push(ws),
      getWebSockets: () => sockets.filter((s) => !s.closed),
    } as unknown as DurableObjectState;

    const hub = new SyncHubDO(mockCtx, env as Env);

    // 模拟设备 A（启用 pv=2 & pb=1 & protocol=protobuf）
    const sockA = new MockServerWebSocket();
    sockets.push(sockA);
    sockA.serializeAttachment({
      traceId: "trace-A",
      uid: 0,
      nickname: "",
      tokenId: 0,
      scope: "",
      vaults: "",
      clientName: "MacA",
      clientType: "obsidianPlugin",
      clientVersion: "2.5.0",
      clientPlatform: {},
      offlineSyncStrategy: "",
      protocol: "protobuf",
      protoVersion: 2,
      pbEnabled: true,
      useProtobuf: false,
      lang: "zh_cn",
      remoteAddr: "127.0.0.1",
      userAgent: "Obsidian/1.8",
      startTime: "2026-01-01 00:00:00",
      isAuth: false,
      isFirstSync: false,
    });

    // 模拟设备 B（经典 JSON 模式）
    const sockB = new MockServerWebSocket();
    sockets.push(sockB);
    sockB.serializeAttachment({
      traceId: "trace-B",
      uid: 0,
      nickname: "",
      tokenId: 0,
      scope: "",
      vaults: "",
      clientName: "PhoneB",
      clientType: "obsidianPlugin",
      clientVersion: "2.5.0",
      clientPlatform: {},
      offlineSyncStrategy: "",
      protocol: "",
      protoVersion: 1,
      pbEnabled: false,
      useProtobuf: false,
      lang: "en",
      remoteAddr: "127.0.0.2",
      userAgent: "Obsidian/1.8",
      startTime: "2026-01-01 00:00:00",
      isAuth: false,
      isFirstSync: false,
    });

    // 1. 设备 A 和设备 B 发送 Authorization|<JWT>
    await hub.webSocketMessage(
      sockA as unknown as WebSocket,
      `${WSReceiveAction.Authorization}|${tok.token}`
    );
    await hub.webSocketMessage(
      sockB as unknown as WebSocket,
      `${WSReceiveAction.Authorization}|${tok.token}`
    );

    // 校验设备 A 的 Authorization 响应恒为 JSON 文本帧，且携带 pv>=2 协商块与 protobufAck: true
    expect(typeof sockA.sent[0]).toBe("string");
    const authTextA = sockA.sent[0] as string;
    expect(authTextA.startsWith(`${WSSendAction.Authorization}|`)).toBe(true);
    const authJsonA = JSON.parse(authTextA.slice(`${WSSendAction.Authorization}|`.length));
    expect(authJsonA.code).toBe(1);
    expect(authJsonA.data.protobufAck).toBe(true);
    expect(authJsonA.data.pipelineWindowUp).toBeGreaterThanOrEqual(1);
    expect(authJsonA.data.syncUpChunkNum).toBe(config.app.syncUpChunkNum);

    // 校验连接 A 已在 Authorization 后立即升级为 Protobuf（持久化在 Hibernation attachment 中）
    const metaA = sockA.deserializeAttachment() as {
      useProtobuf: boolean;
      isAuth: boolean;
      uid: number;
    };
    expect(metaA.isAuth).toBe(true);
    expect(metaA.uid).toBe(reg.uid);
    expect(metaA.useProtobuf).toBe(true);

    // 2. 用官方 protobufjs + sync.proto 构造模拟插件上行二进制 "pb" 帧（NoteModify）
    const WSMessage = root.lookupType("proto.v1.WSMessage");
    const WSResponse = root.lookupType("proto.v1.WSResponse");
    const NoteModifyReq = root.lookupType("proto.v1.NoteModifyOrCreateRequest");
    const NoteModifyAckMsg = root.lookupType("proto.v1.NoteModifyAckMessage");

    const noteContent = "# Hello Protobuf V2";
    const innerReqBytes = NoteModifyReq.encode(
      NoteModifyReq.create({
        vault: "PBVault",
        path: "pb-note.md",
        pathHash: encodeHash32("pb-note.md"),
        content: noteContent,
        contentHash: encodeHash32(noteContent),
        ctime: 1700000001000,
        mtime: 1700000002000,
        baseHashMissing: true,
      })
    ).finish();

    const envBytes = WSMessage.encode(
      WSMessage.create({ type: WSReceiveAction.NoteModify, data: innerReqBytes })
    ).finish();

    const pbFrame = new Uint8Array(2 + envBytes.byteLength);
    pbFrame[0] = 0x70; // 'p'
    pbFrame[1] = 0x62; // 'b'
    pbFrame.set(envBytes, 2);

    await hub.webSocketMessage(
      sockA as unknown as WebSocket,
      pbFrame.buffer.slice(pbFrame.byteOffset, pbFrame.byteOffset + pbFrame.byteLength)
    );

    // 校验设备 A（写入方）收到官方 protobufjs 可无缝反解的 "pb" 二进制帧（NoteModifyAck）
    const replyA = sockA.sent[sockA.sent.length - 1];
    expect(replyA instanceof Uint8Array).toBe(true);
    const replyABytes = replyA as Uint8Array;
    expect(new TextDecoder().decode(replyABytes.subarray(0, 2))).toBe(PROTOBUF_PREFIX);

    const decodedEnv = WSMessage.toObject(WSMessage.decode(replyABytes.subarray(2))) as {
      type: string;
      data: Uint8Array;
    };
    expect(decodedEnv.type).toBe(WSSendAction.NoteModifyAck);

    const decodedResp = WSResponse.toObject(WSResponse.decode(decodedEnv.data)) as {
      code: number;
      status: boolean;
      data: Uint8Array;
    };
    expect(decodedResp.code).toBe(1);
    expect(decodedResp.status).toBe(true);

    const decodedAck = NoteModifyAckMsg.toObject(NoteModifyAckMsg.decode(decodedResp.data), {
      longs: Number,
    }) as { lastTime: number; path: string; pathHash: string };
    expect(decodedAck.path).toBe("pb-note.md");
    expect(decodedAck.pathHash).toBe(encodeHash32("pb-note.md"));
    expect(decodedAck.lastTime).toBeGreaterThan(0);

    // 校验设备 B（JSON 客户端）同时收到多设备 JSON 广播帧
    const broadcastB = sockB.sent[sockB.sent.length - 1];
    expect(typeof broadcastB).toBe("string");
    expect((broadcastB as string).startsWith(`${WSSendAction.NoteSyncModify}|`)).toBe(true);
    const bJson = JSON.parse((broadcastB as string).slice(`${WSSendAction.NoteSyncModify}|`.length));
    expect(bJson.data.path).toBe("pb-note.md");
    expect(bJson.data.content).toBe(noteContent);

    // 3. 验证内部管理 RPC：/internal/clients 与 /internal/clients/:traceId 踢线
    const clientsRes = await hub.fetch(new Request("https://sync-hub/internal/clients"));
    const clients = (await clientsRes.json()) as { traceId: string; uid: number }[];
    expect(clients.length).toBe(2);

    const kickRes = await hub.fetch(
      new Request("https://sync-hub/internal/clients/trace-B", { method: "DELETE" })
    );
    const kickBody = (await kickRes.json()) as { kicked: boolean };
    expect(kickBody.kicked).toBe(true);
    expect(sockB.closed).toBe(true);
  });
});
