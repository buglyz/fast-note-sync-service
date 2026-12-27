import path from "node:path";
import protobuf from "protobufjs";
import { describe, it, expect, beforeAll, vi } from "vitest";
import { createApp } from "../src/index";
import { SyncHubDO } from "../src/ws/sync-hub-do";
import { createMockEnv } from "./helpers/mock-cf";
import { UserService } from "../src/services/user-service";
import { TokenService } from "../src/services/token-service";
import { VaultService } from "../src/services/vault-service";
import { StorageService } from "../src/services/storage-service";
import { BackupService } from "../src/services/backup-service";
import { buildConfigFromEnv, type Env } from "../src/types/env";
import { encodeHash32 } from "../src/lib/hash";
import { calcNextBackupRunTimex, calcNextCronRunUtcMs, parseTimexUtcMs } from "../src/lib/cron";
import { MAINTENANCE_INTERVAL_MS, MIN_ALARM_DELAY_MS } from "../src/services/maintenance-service";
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

/** 创建带完整 KV 与 alarm 状态的内存 DurableObjectState 桩 */
function createMockDOState() {
  const kv = new Map<string, unknown>();
  let alarmMs: number | null = null;
  let setAlarmCount = 0;

  const storage = {
    async get<T>(key: string): Promise<T | undefined> {
      return kv.get(key) as T | undefined;
    },
    async put(key: string, value: unknown): Promise<void> {
      kv.set(key, value);
    },
    async delete(key: string): Promise<boolean> {
      return kv.delete(key);
    },
    async getAlarm(): Promise<number | null> {
      return alarmMs;
    },
    async setAlarm(scheduledTime: number | Date): Promise<void> {
      alarmMs = scheduledTime instanceof Date ? scheduledTime.getTime() : scheduledTime;
      setAlarmCount++;
    },
    async deleteAlarm(): Promise<void> {
      alarmMs = null;
    },
  };

  const state = {
    storage,
    setWebSocketAutoResponse: () => {},
    acceptWebSocket: () => {},
    getWebSockets: () => [],
    waitUntil: () => {},
  } as unknown as DurableObjectState;

  return {
    state,
    getAlarm: () => alarmMs,
    clearAlarmForTrigger: () => {
      alarmMs = null;
    },
    getSetAlarmCount: () => setAlarmCount,
  };
}

describe("SyncHubDO Durable Object alarm 自动备份调度与 UTC Cron 计算", () => {
  it("UTC timex 解析与标准 5 字段 Cron 计算准确且不受本地时区影响", () => {
    // 严格按 UTC 解析 D1 timex 字符串
    expect(parseTimexUtcMs("2026-12-27 12:30:45")).toBe(Date.UTC(2026, 11, 27, 12, 30, 45));
    expect(parseTimexUtcMs("0000-00-00 00:00:00")).toBeNull();
    expect(parseTimexUtcMs("")).toBeNull();

    const baseMs = Date.UTC(2026, 11, 27, 10, 14, 20); // 2026-12-27 10:14:20 UTC (周日)

    // daily -> 次日 00:00:00 UTC
    expect(calcNextBackupRunTimex("daily", undefined, baseMs)).toBe("2026-12-28 00:00:00");
    // weekly -> 周一 00:00:00 UTC（2026-12-28 为周一）
    expect(calcNextBackupRunTimex("weekly", undefined, baseMs)).toBe("2026-12-28 00:00:00");
    // monthly -> 下月 1 号 00:00:00 UTC
    expect(calcNextBackupRunTimex("monthly", undefined, baseMs)).toBe("2027-01-01 00:00:00");
    // custom: 每 15 分钟
    expect(calcNextBackupRunTimex("custom", "*/15 * * * *", baseMs)).toBe("2026-12-27 10:15:00");
    // custom: @hourly
    expect(calcNextBackupRunTimex("custom", "@hourly", baseMs)).toBe("2026-12-27 11:00:00");
    // 闰年 2 月 29 日跨年跳月
    expect(calcNextCronRunUtcMs("0 0 29 2 *", baseMs)).toBe(Date.UTC(2028, 1, 29, 0, 0, 0));
    // 非法 Cron 返回 null
    expect(calcNextBackupRunTimex("custom", "not-a-cron", baseMs)).toBeNull();
  });

  it("SyncHubDO 根据备份配置动态调整 alarm，alarm() 触发后执行到期备份并续约下一次闹钟", async () => {
    const { env } = createMockEnv();
    const config = buildConfigFromEnv(env);
    const mockDO = createMockDOState();
    const hub = new SyncHubDO(mockDO.state, env);

    const fixedNow = Date.UTC(2026, 11, 27, 12, 0, 0);

    // 1. 尚无启用备份时，调度回退为 24 小时后的每日维护清理
    const initPlan = (await (
      await hub.fetch(
        new Request("https://sync-hub/internal/scheduler/sync", {
          method: "POST",
          body: JSON.stringify({ nowMs: fixedNow }),
        })
      )
    ).json()) as { reason: string; nextAlarmMs: number };
    expect(initPlan.reason).toBe("maintenance");
    expect(initPlan.nextAlarmMs).toBe(fixedNow + MAINTENANCE_INTERVAL_MS);
    expect(mockDO.getAlarm()).toBe(fixedNow + MAINTENANCE_INTERVAL_MS);

    // 2. 创建用户、笔记库、笔记、WebDAV 存储和自动备份任务
    const userSvc = new UserService(env, config);
    const reg = await userSvc.register(
      {
        email: "backup@example.com",
        username: "backupuser",
        password: "password123",
        confirmPassword: "password123",
      },
      { clientType: "webgui", ip: "127.0.0.1", userAgent: "Mozilla" }
    );
    const vaultSvc = new VaultService(env);
    const vault = await vaultSvc.getOrCreate(reg.uid, "BackupVault");
    await env.DB.prepare(
      `INSERT INTO note (uid, vault_id, action, path, path_hash, content, content_hash, version, size, ctime, mtime, updated_timestamp, created_at, updated_at)
       VALUES (?, ?, 'create', 'hello.md', 'h1', '# Auto Backup', 'ch1', 1, 13, 1, 1, 1, '2026-12-27 12:00:00', '2026-12-27 12:00:00')`
    )
      .bind(reg.uid, vault.id)
      .run();

    const storage = await new StorageService(env, config).createOrUpdate(reg.uid, {
      type: "webdav",
      endpoint: "https://webdav.example.test/dav",
      customPath: "obsidian",
      user: "u",
      password: "p",
      isEnabled: 1,
    });

    const backupSvc = new BackupService(env, config);
    const cfg = await backupSvc.updateConfig(reg.uid, {
      vault: "BackupVault",
      type: "full",
      storageIds: JSON.stringify([storage.id]),
      isEnabled: true,
      cronStrategy: "custom",
      cronExpression: "*/30 * * * *",
    });

    // 把 next_run_time 设为比当前晚 10 分钟，验证同步后 alarm 提前至该时间
    const tenMinLater = fixedNow + 10 * 60 * 1000;
    await env.DB.prepare("UPDATE backup_config SET next_run_time = ? WHERE id = ?")
      .bind("2026-12-27 12:10:00", cfg.id)
      .run();

    const planWithBackup = (await (
      await hub.fetch(
        new Request("https://sync-hub/internal/scheduler/sync", {
          method: "POST",
          body: JSON.stringify({ nowMs: fixedNow }),
        })
      )
    ).json()) as { reason: string; nextAlarmMs: number };
    expect(planWithBackup.reason).toBe("backup");
    expect(planWithBackup.nextAlarmMs).toBe(tenMinLater);
    expect(mockDO.getAlarm()).toBe(tenMinLater);

    // 3. 将 next_run_time 改为已过期时间，验证 sync 保护最小延迟（5 秒）
    await env.DB.prepare("UPDATE backup_config SET next_run_time = ? WHERE id = ?")
      .bind("2025-01-01 00:00:00", cfg.id)
      .run();
    const overduePlan = (await (
      await hub.fetch(
        new Request("https://sync-hub/internal/scheduler/sync", {
          method: "POST",
          body: JSON.stringify({ nowMs: fixedNow }),
        })
      )
    ).json()) as { reason: string; nextAlarmMs: number };
    expect(overduePlan.reason).toBe("backup");
    expect(overduePlan.nextAlarmMs).toBe(fixedNow + MIN_ALARM_DELAY_MS);

    // 4. 触发 Durable Object alarm()，验证远端上传、历史记录写入与自动续约下一次闹钟
    const uploadedUrls: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      uploadedUrls.push(typeof input === "string" ? input : input.toString());
      return new Response(null, { status: 201 });
    });

    try {
      mockDO.clearAlarmForTrigger();
      await hub.alarm();
    } finally {
      fetchSpy.mockRestore();
    }

    expect(uploadedUrls.length).toBe(1);
    expect(uploadedUrls[0]).toContain("https://webdav.example.test/dav/obsidian/backup_BackupVault_full_");
    expect(uploadedUrls[0].endsWith(".zip")).toBe(true);

    const updatedConfigs = await backupSvc.getConfigs(reg.uid);
    expect(updatedConfigs[0].lastStatus).toBe(2);
    expect(updatedConfigs[0].nextRunTime).not.toBe("2025-01-01 00:00:00");
    expect(parseTimexUtcMs(updatedConfigs[0].nextRunTime)!).toBeGreaterThan(Date.now() - 1000);

    const histories = await backupSvc.listHistory(reg.uid, cfg.id);
    expect(histories.list.length).toBe(1);
    expect(histories.list[0].status).toBe(2);
    expect(histories.list[0].fileCount).toBe(1);

    // alarm() 结束后已自动设好下一次闹钟并写入调度状态
    const nextScheduledAlarm = mockDO.getAlarm();
    expect(nextScheduledAlarm).not.toBeNull();
    expect(nextScheduledAlarm!).toBeGreaterThan(Date.now());

    const status = (await (
      await hub.fetch(new Request("https://sync-hub/internal/scheduler/status"))
    ).json()) as { alarmMs: number | null; lastAlarmRunAt: string | null; lastMaintenanceMs: number };
    expect(status.alarmMs).toBe(nextScheduledAlarm);
    expect(status.lastAlarmRunAt).toBeTruthy();
    expect(status.lastMaintenanceMs).toBeGreaterThan(0);

    // 5. 异常配置（无有效 storageIds）到期时应记录失败并推进 next_run_time，防止闹钟死循环
    const brokenCfg = await backupSvc.updateConfig(reg.uid, {
      vault: "BackupVault",
      type: "full",
      storageIds: "[]",
      isEnabled: true,
      cronStrategy: "daily",
    });
    await env.DB.prepare("UPDATE backup_config SET next_run_time = ? WHERE id = ?")
      .bind("2025-01-01 00:00:00", brokenCfg.id)
      .run();

    mockDO.clearAlarmForTrigger();
    await hub.alarm();

    const afterBroken = (await backupSvc.getConfigs(reg.uid)).find((c) => c.id === brokenCfg.id)!;
    expect(afterBroken.lastStatus).toBe(3);
    expect(parseTimexUtcMs(afterBroken.nextRunTime)!).toBeGreaterThan(Date.now() - 1000);
  });

  it("HTTP 路由保存与删除备份配置时会同步刷新 SyncHubDO 调度并校验自定义 Cron", async () => {
    const mock = createMockEnv();
    const app = createApp();

    const regRes = (await (
      await app.fetch(
        new Request("http://localhost/api/user/register", {
          method: "POST",
          headers: { "Content-Type": "application/json", "X-Client": "WebGui" },
          body: JSON.stringify({
            email: "sched@example.com",
            username: "scheduser",
            password: "password123",
            confirmPassword: "password123",
          }),
        }),
        mock.env
      )
    ).json()) as { data: { token: string } };
    const headers = {
      "Content-Type": "application/json",
      "X-Client": "WebGui",
      Authorization: `Bearer ${regRes.data.token}`,
    };

    await app.fetch(
      new Request("http://localhost/api/vault", {
        method: "POST",
        headers,
        body: JSON.stringify({ vault: "SchedVault" }),
      }),
      mock.env
    );

    // 非法自定义 Cron 应返回参数错误，不触发调度刷新
    const badCronRes = (await (
      await app.fetch(
        new Request("http://localhost/api/backup/config", {
          method: "POST",
          headers,
          body: JSON.stringify({
            vault: "SchedVault",
            type: "full",
            storageIds: "[1]",
            isEnabled: true,
            cronStrategy: "custom",
            cronExpression: "invalid cron",
          }),
        }),
        mock.env
      )
    ).json()) as { code: number };
    expect(badCronRes.code).toBe(305);
    expect(mock.schedulerSyncs).toBe(0);

    // 合法配置保存 -> 触发 /internal/scheduler/sync
    const okCfgRes = (await (
      await app.fetch(
        new Request("http://localhost/api/backup/config", {
          method: "POST",
          headers,
          body: JSON.stringify({
            vault: "SchedVault",
            type: "full",
            storageIds: "[1]",
            isEnabled: true,
            cronStrategy: "custom",
            cronExpression: "0 */6 * * *",
          }),
        }),
        mock.env
      )
    ).json()) as { code: number; data: { id: number; nextRunTime: string | null } };
    expect(okCfgRes.code).toBe(1);
    expect(okCfgRes.data.nextRunTime).toBeTruthy();
    expect(mock.schedulerSyncs).toBe(1);

    // 删除配置 -> 再次触发 /internal/scheduler/sync
    const delCfgRes = (await (
      await app.fetch(
        new Request("http://localhost/api/backup/config", {
          method: "DELETE",
          headers,
          body: JSON.stringify({ id: okCfgRes.data.id }),
        }),
        mock.env
      )
    ).json()) as { code: number };
    expect(delCfgRes.code).toBe(4);
    expect(mock.schedulerSyncs).toBe(2);
  });
});
