import { describe, it, expect, beforeAll, vi } from "vitest";
import { SyncHubDO } from "../src/ws/sync-hub-do";
import { createMockEnv } from "./helpers/mock-cf";
import {
  ensureWebSocketPairGlobal,
  makeMemoryDOState,
  makeMockWsClientContext,
  makeWsMeta,
  MockSocket,
} from "./helpers/ws-mock";
import { buildConfigFromEnv, loadRuntimeConfig, saveRuntimeOverrides } from "../src/types/env";
import { VaultService } from "../src/services/vault-service";
import { FileService } from "../src/services/file-service";
import { NoteService } from "../src/services/note-service";
import { runScheduledMaintenance } from "../src/services/maintenance-service";
import { encodeHash32, encodeHash32Bytes } from "../src/lib/hash";
import { encodeFileChunkFrame, WSReceiveAction, WSSendAction } from "../src/lib/ws-actions";
import { handleNoteModify } from "../src/ws/handlers/note-ws";

describe("批次三性能与治理回归：配置缓存、FTS5、DO Hibernation 与留存清理（H15 ~ H18 / M7）", () => {
  beforeAll(() => {
    ensureWebSocketPairGlobal();
  });

  it("配置缓存失效、FTS5 真检索与 rowid 同步、paths>80 分块、三方合并广播、DO 休眠上传续传与留存清理", async () => {
    const { env } = createMockEnv();
    const config = buildConfigFromEnv(env);

    // H16: loadRuntimeConfig 内存缓存与写配置立即失效
    const spyPrepare = vi.spyOn(env.DB, "prepare");
    await loadRuntimeConfig(env);
    const readsAfterFirst = spyPrepare.mock.calls.length;
    await loadRuntimeConfig(env);
    expect(spyPrepare.mock.calls.length).toBe(readsAfterFirst);
    await saveRuntimeOverrides(env, { maxPageSize: 77 });
    const refreshed = await loadRuntimeConfig(env);
    expect(refreshed.app.maxPageSize).toBe(77);
    spyPrepare.mockRestore();

    // H17 + L3: FTS5 rowid 对齐、英文 FTS5 检索、中文 LIKE 回退以及 paths > 80 分块
    const noteSvc = new NoteService(env, config);
    const { note: n1 } = await noteSvc.modifyOrCreate(
      1,
      { vault: "PerfVault", path: "alpha.md", content: "Cloudflare Workers optimization benchmark" },
      false
    );
    await noteSvc.modifyOrCreate(
      1,
      { vault: "PerfVault", path: "cn.md", content: "中文全文检索与100%_通配符测试" },
      false
    );
    const ftsRow = await env.DB.prepare("SELECT rowid, note_id FROM note_fts WHERE rowid = ?")
      .bind(n1.id)
      .first<{ rowid: number; note_id: number }>();
    expect(ftsRow?.rowid).toBe(n1.id);

    const enSearch = await noteSvc.list(1, { vault: "PerfVault", keyword: "optimization", searchContent: true });
    expect(enSearch.list.map((x) => x.path)).toEqual(["alpha.md"]);

    const cnSearch = await noteSvc.list(1, { vault: "PerfVault", keyword: "100%_", searchContent: true });
    expect(cnSearch.list.map((x) => x.path)).toEqual(["cn.md"]);

    const manyPaths = Array.from({ length: 95 }, (_, i) => (i === 90 ? "alpha.md" : `missing-${i}.md`)).join(",");
    const chunkedList = await noteSvc.list(1, { vault: "PerfVault", paths: manyPaths });
    expect(chunkedList.list.map((x) => x.path)).toEqual(["alpha.md"]);

    // 校验 Vault 增量统计准确
    const vInfo = await new VaultService(env).getByName(1, "PerfVault");
    expect(vInfo!.noteCount).toBe(2);

    // M7: 三方合并冲突副本广播到所有在线设备（excludeSelf === false）
    const sentConflict: { action: string; excludeSelf?: boolean; data?: unknown }[] = [];
    const { note: mergeNote } = await noteSvc.modifyOrCreate(
      1,
      { vault: "PerfVault", path: "merge.md", content: "line1-server" },
      false
    );
    const mergeCtx = makeMockWsClientContext({
      env,
      config,
      meta: { traceId: "m1", offlineSyncStrategy: "newTimeMerge" },
      diffPaths: new Set<string>(["merge.md"]),
      onText: (m) => sentConflict.push(m),
    });

    await handleNoteModify(mergeCtx, {
      vault: "PerfVault",
      path: "merge.md",
      pathHash: mergeNote.pathHash,
      content: "line1-client",
      contentHash: encodeHash32("line1-client"),
      baseHash: "missing-base-hash",
      ctime: Date.now(),
      mtime: Date.now() + 1000,
    });
    expect(
      sentConflict.some(
        (m) =>
          m.action === `B:${WSSendAction.NoteSyncModify}` &&
          m.excludeSelf === false &&
          String((m.data as { path?: string })?.path ?? "").includes(".conflict-")
      )
    ).toBe(true);

    // H15: SyncHubDO 持久化上传会话，模拟 Hibernation 重建 DO 实例后无损续传第二片完成上传
    const kv = new Map<string, unknown>();
    const hibSock = new MockSocket();
    hibSock.serializeAttachment(
      makeWsMeta("hib-1", {
        uid: 1,
        nickname: "u1",
        tokenId: 1,
        scope: "p:ws c:* f:*",
        clientName: "Mac",
        isAuth: true,
      })
    );

    const hubBeforeHib = new SyncHubDO(makeMemoryDOState(kv, () => [hibSock]), env);
    const data2Chunks = new Uint8Array([1, 2, 3, 4, 5, 6]); // 6B / 4B = 2 chunks
    const ts = Date.now();
    await hubBeforeHib.webSocketMessage(
      hibSock as unknown as WebSocket,
      `${WSReceiveAction.FileUploadCheck}|${JSON.stringify({
        vault: "PerfVault",
        path: "hib.bin",
        pathHash: encodeHash32("hib.bin"),
        contentHash: encodeHash32Bytes(data2Chunks),
        size: 6,
        ctime: ts,
        mtime: ts,
        context: "hib-ctx",
      })}`
    );
    const uploadMsg = hibSock.sent.map(String).find((m) => m.startsWith(`${WSSendAction.FileUpload}|`))!;
    const sid = (JSON.parse(uploadMsg.slice(WSSendAction.FileUpload.length + 1)).data as { sessionId: string })
      .sessionId;

    // 休眠前仅发第 0 片
    const f0 = encodeFileChunkFrame(sid, 0, data2Chunks.subarray(0, 4));
    await hubBeforeHib.webSocketMessage(
      hibSock as unknown as WebSocket,
      f0.buffer.slice(f0.byteOffset, f0.byteOffset + f0.byteLength)
    );

    // 模拟 DO Hibernation 内存全清空：构造全新 SyncHubDO 实例共享同一 ctx.storage，发第 1 片
    hibSock.sent.length = 0;
    const hubAfterHib = new SyncHubDO(makeMemoryDOState(kv, () => [hibSock]), env);
    const f1 = encodeFileChunkFrame(sid, 1, data2Chunks.subarray(4, 6));
    await hubAfterHib.webSocketMessage(
      hibSock as unknown as WebSocket,
      f1.buffer.slice(f1.byteOffset, f1.byteOffset + f1.byteLength)
    );
    expect(hibSock.sent.map(String).some((m) => m.startsWith(`${WSSendAction.FileUploadAck}|`))).toBe(true);
    const savedHibFile = await new FileService(env, config).get(1, { vault: "PerfVault", path: "hib.bin" });
    expect(savedHibFile.size).toBe(6);

    // H18: runScheduledMaintenance 清理过期 auth_token_log、backup_history、git_sync_history 与 R2 孤立 temp/uploads/*
    const oldTime = "2020-01-01 00:00:00";
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO auth_token_log (token_id, uid, protocol, client, ip, ua, status_code, created_at) VALUES (1, 1, 'rest', 'webgui', '127.0.0.1', 'UA', 200, ?)"
      ).bind(oldTime),
      env.DB.prepare(
        "INSERT INTO backup_history (uid, config_id, storage_id, type, status, created_at, updated_at) VALUES (1, 1, 1, 'full', 2, ?, ?)"
      ).bind(oldTime, oldTime),
      env.DB.prepare(
        "INSERT INTO git_sync_history (uid, config_id, status, message, created_at, updated_at) VALUES (1, 1, 2, 'ok', ?, ?)"
      ).bind(oldTime, oldTime),
    ]);
    await env.BUCKET.put("temp/uploads/orphan-session/0", new Uint8Array([1, 2, 3]));
    (env.BUCKET as unknown as { _setUploadedAt: (k: string, d: Date) => void })._setUploadedAt(
      "temp/uploads/orphan-session/0",
      new Date("2020-01-01T00:00:00Z")
    );

    const mRes = await runScheduledMaintenance(env, { runCleanup: true });
    expect(mRes.tokenLogsCleaned).toBe(1);
    expect(mRes.backupHistoriesCleaned).toBe(1);
    expect(mRes.gitHistoriesCleaned).toBe(1);
    expect(mRes.tempUploadsCleaned).toBe(1);
    expect(await env.BUCKET.head("temp/uploads/orphan-session/0")).toBeNull();
  });
});
