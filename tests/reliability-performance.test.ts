import { describe, it, expect, beforeAll, vi } from "vitest";
import { createApp } from "../src/index";
import { SyncHubDO } from "../src/ws/sync-hub-do";
import { createMockEnv } from "./helpers/mock-cf";
import { buildConfigFromEnv, loadRuntimeConfig, saveRuntimeOverrides, type Env } from "../src/types/env";
import { UserService } from "../src/services/user-service";
import { TokenService } from "../src/services/token-service";
import { VaultService } from "../src/services/vault-service";
import { FileService } from "../src/services/file-service";
import { FolderService } from "../src/services/folder-service";
import { NoteService } from "../src/services/note-service";
import { ShareService } from "../src/services/share-service";
import { StorageService } from "../src/services/storage-service";
import { BackupService } from "../src/services/backup-service";
import { GitSyncService } from "../src/services/git-sync-service";
import { runScheduledMaintenance } from "../src/services/maintenance-service";
import { encodeHash32, encodeHash32Bytes } from "../src/lib/hash";
import { encodeBasicAuth, encodeRfc3986 } from "../src/lib/encoding";
import { parseFrontmatter } from "../src/lib/frontmatter";
import { ProtoReader } from "../src/lib/proto/wire";
import { parseUserToken } from "../src/lib/token";
import { encodeFileChunkFrame, WSReceiveAction, WSSendAction } from "../src/lib/ws-actions";
import { handleNoteModify } from "../src/ws/handlers/note-ws";
import {
  handleFileUploadCheck,
  handleFileUploadChunkBinary,
  handleFileChunkDownload,
} from "../src/ws/handlers/file-ws";
import type { UploadChunkSession, WsClientContext } from "../src/ws/types";

describe("批次二与批次三可靠性、一致性与性能优化回归测试（H11 ~ H18 / M2 ~ M9）", () => {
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

  it("H11: 附件重命名后重传旧路径不覆写 R2；分片边界校验、并发尾片去重、单流下载与临时片清理", async () => {
    const { env } = createMockEnv();
    const config = buildConfigFromEnv(env);
    const fileSvc = new FileService(env, config);

    // 1. 上传 a.png -> 重命名为 b.png -> 在旧路径 a.png 上传新内容 -> b.png 内容保持原样
    const bytesV1 = new Uint8Array([1, 2, 3, 4]);
    const bytesV2 = new Uint8Array([9, 8, 7, 6, 5]);
    const f1 = await fileSvc.directUpload(1, { vault: "V1", path: "a.png", bytes: bytesV1 });
    const { newFile: fB } = await fileSvc.rename(1, { vault: "V1", oldPath: "a.png", path: "b.png" });
    const fA2 = await fileSvc.directUpload(1, { vault: "V1", path: "a.png", bytes: bytesV2 });

    expect(fB.savePath).toBe(f1.savePath);
    expect(fA2.savePath).not.toBe(fB.savePath);

    const bObj = await env.BUCKET.get(fB.savePath);
    const aObj = await env.BUCKET.get(fA2.savePath);
    expect(Array.from(new Uint8Array(await bObj!.arrayBuffer()))).toEqual([1, 2, 3, 4]);
    expect(Array.from(new Uint8Array(await aObj!.arrayBuffer()))).toEqual([9, 8, 7, 6, 5]);

    // 2. WS 分片上传：越界分片拒绝、并发尾片仅完成一次、单流 BUCKET.get 仅 1 次
    const sentText: { action: string; code: number; data?: unknown }[] = [];
    const sentBin: Uint8Array[] = [];
    const sessions = new Map<string, UploadChunkSession>();
    const ctx: WsClientContext = {
      ws: {} as WebSocket,
      env,
      config,
      meta: {
        traceId: "t-file",
        uid: 1,
        nickname: "u",
        tokenId: 1,
        scope: "p:ws c:* f:*",
        vaults: "",
        clientName: "Mac",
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
        userAgent: "UA",
        startTime: "2026-12-27 00:00:00",
        isAuth: true,
        isFirstSync: false,
      },
      saveMeta: () => {},
      clientMeta: () => ({ clientType: "obsidianPlugin", clientName: "Mac", clientVersion: "2.5.0" }),
      toResponse: (c, action = "") => sentText.push({ action, code: c.code, data: c.data }),
      broadcastResponse: (c, _ex, action) => sentText.push({ action: `B:${action}`, code: c.code, data: c.data }),
      sendBinaryFrame: (frame) => sentBin.push(frame),
      markDiffMergePath: () => {},
      consumeDiffMergePath: () => false,
      getUploadSession: (_uid, sid) => sessions.get(sid),
      getUploadSessionByPathHash: (_uid, ph) => Array.from(sessions.values()).find((s) => s.pathHash === ph),
      setUploadSession: (_uid, s) => sessions.set(s.id, s),
      removeUploadSession: (_uid, sid) => sessions.delete(sid),
      cleanUploadSessionsByPathHash: async () => {},
      getBatchCache: () => new Map(),
      getDownloadCache: () => new Map(),
      dispatchAction: async () => {},
    };

    const payloadBytes = new Uint8Array([10, 20, 30, 40, 50, 60, 70, 80, 90, 100]); // 10B / 4B = 3 chunks
    const now = Date.now();
    await handleFileUploadCheck(ctx, {
      vault: "V1",
      path: "chunked.bin",
      pathHash: encodeHash32("chunked.bin"),
      contentHash: encodeHash32Bytes(payloadBytes),
      size: payloadBytes.byteLength,
      ctime: now,
      mtime: now,
      context: "c1",
    });
    const sessionId = (sentText.find((m) => m.action === WSSendAction.FileUpload)!.data as { sessionId: string }).sessionId;

    // 越界 chunkIndex=99 -> 报错 305
    sentText.length = 0;
    await handleFileUploadChunkBinary(ctx, encodeFileChunkFrame(sessionId, 99, new Uint8Array([1])).subarray(2));
    expect(sentText.some((m) => m.code === 305)).toBe(true);

    // 正常发前两片，第三片并发连发两次 -> 仅触发一次 FileUploadAck
    sentText.length = 0;
    await handleFileUploadChunkBinary(ctx, encodeFileChunkFrame(sessionId, 0, payloadBytes.subarray(0, 4)).subarray(2));
    await handleFileUploadChunkBinary(ctx, encodeFileChunkFrame(sessionId, 1, payloadBytes.subarray(4, 8)).subarray(2));
    const tailFrame = encodeFileChunkFrame(sessionId, 2, payloadBytes.subarray(8, 10)).subarray(2);
    await Promise.all([
      handleFileUploadChunkBinary(ctx, tailFrame),
      handleFileUploadChunkBinary(ctx, tailFrame),
    ]);
    expect(sentText.filter((m) => m.action === WSSendAction.FileUploadAck).length).toBe(1);

    // 临时分片应已清理干净
    const r2Keys = (env.BUCKET as unknown as { _keys: () => string[] })._keys();
    expect(r2Keys.some((k) => k.startsWith(`temp/uploads/${sessionId}`))).toBe(false);

    // 单流下载：10 字节分 3 片下发但只发起 1 次 BUCKET.get
    const beforeGets = (env.BUCKET as unknown as { _getCount: () => number })._getCount();
    sentBin.length = 0;
    await handleFileChunkDownload(ctx, { vault: "V1", path: "chunked.bin", context: "dl" });
    const afterGets = (env.BUCKET as unknown as { _getCount: () => number })._getCount();
    expect(afterGets - beforeGets).toBe(1);
    expect(sentBin.length).toBe(3);
    const rebuilt = new Uint8Array(10);
    let p = 0;
    for (const f of sentBin) {
      rebuilt.set(f.subarray(42), p);
      p += f.subarray(42).byteLength;
    }
    expect(Array.from(rebuilt)).toEqual(Array.from(payloadBytes));
  });

  it("H12 + M3 + M5 + M6 + M7 + M8: 目录 LIKE 转义与层级重命名、SyncLog -1、附件分享、中文静态路径、SigV4、畸形 Protobuf 与 MCP 边界", async () => {
    const { env, broadcasts } = createMockEnv();
    const config = buildConfigFromEnv(env);
    const app = createApp();
    const req = (path: string, init?: RequestInit) =>
      app.fetch(new Request(`https://sync.example.com${path}`, init), env);

    // 注册用户
    const reg = (await (
      await req("/api/user/register", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Client": "WebGui" },
        body: JSON.stringify({ email: "rel@example.com", username: "reluser", password: "password123", confirmPassword: "password123" }),
      })
    ).json()) as { data: { uid: number; token: string } };
    const headers = { Authorization: `Bearer ${reg.data.token}`, "Content-Type": "application/json", "X-Client": "WebGui" };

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
    const revokedBody = (await shareFileAfterDel.json()) as { code: number };
    expect(revokedBody.code).toBe(482); // ErrorShareRevoked

    // M5: 中文库名静态附件路径正确切片 + 非法百分号返回 400 不崩溃
    await fileSvc.directUpload(reg.data.uid, { vault: "中文库", path: "图/pic.png", bytes: new Uint8Array([7, 8]) });
    const staticEnv = {
      ...env,
      ATTACHMENT_STATIC_ENABLE: "true",
      ATTACHMENT_STATIC_ALLOWED_VAULTS: JSON.stringify({ [String(reg.data.uid)]: ["中文库"] }),
      ATTACHMENT_STATIC_ALLOWED_TYPES: ".png",
    } as Env;
    const cnStaticRes = await app.fetch(
      new Request(`https://sync.example.com/attachments/${reg.data.uid}/${encodeURIComponent("中文库")}/${encodeURIComponent("图")}/pic.png`),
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
    expect(() => new ProtoReader(new Uint8Array([0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01])).skip(2)).toThrow();

    // M7: parseFrontmatter 正确处理空 frontmatter 与 ----
    const emptyFm = parseFrontmatter("---\n---\nBody line\n");
    expect(emptyFm.hasFrontmatter).toBe(true);
    expect(emptyFm.yamlData).toEqual({});
    expect(emptyFm.body).toBe("Body line\n");
    const fourDash = parseFrontmatter("---\ntitle: ok\n----\nnot closed");
    expect(fourDash.hasFrontmatter).toBe(false);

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
    const mcpHeaders = { Authorization: `Bearer ${mcpTok.token}`, "Content-Type": "application/json", "x-client": "mcpClient" };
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

  it("H13 + H14: 备份拒收加密模式/全禁用不报成功/多目标单次打包/增量过滤；Git 同步清理远端已删文件与并发锁", async () => {
    const { env } = createMockEnv();
    const config = buildConfigFromEnv(env);
    const reg = await new UserService(env, config).register(
      { email: "bg@example.com", username: "bguser", password: "password123", confirmPassword: "password123" },
      { clientType: "webgui", ip: "127.0.0.1", userAgent: "UA" }
    );
    const noteSvc = new NoteService(env, config);
    await noteSvc.modifyOrCreate(reg.uid, { vault: "BV", path: "keep.md", content: "# keep" }, false);
    await noteSvc.modifyOrCreate(reg.uid, { vault: "BV", path: "gone.md", content: "# gone" }, false);
    await noteSvc.delete(reg.uid, { vault: "BV", path: "gone.md" });

    const storageSvc = new StorageService(env, config);
    const disabledSt = await storageSvc.createOrUpdate(reg.uid, {
      type: "webdav",
      endpoint: "https://dav1.example.test/dav",
      user: "u",
      password: "p",
      isEnabled: 0,
    });
    const st1 = await storageSvc.createOrUpdate(reg.uid, {
      type: "webdav",
      endpoint: "https://dav2.example.test/dav",
      user: "u",
      password: "p",
      isEnabled: 1,
    });
    const st2 = await storageSvc.createOrUpdate(reg.uid, {
      type: "webdav",
      endpoint: "https://dav3.example.test/dav",
      user: "u",
      password: "p",
      isEnabled: 1,
    });

    const backupSvc = new BackupService(env, config);
    // H13: 加密模式必须报错拒绝，不得静默上传明文
    await expect(
      backupSvc.updateConfig(reg.uid, {
        vault: "BV",
        type: "full",
        storageIds: JSON.stringify([st1.id]),
        cronStrategy: "daily",
        passwordMode: 1,
        passwordValue: "secret",
      })
    ).rejects.toMatchObject({ code: 305 });

    // H13: 目标存储全禁用时必须报错，不能报 success
    const disabledCfg = await backupSvc.updateConfig(reg.uid, {
      vault: "BV",
      type: "full",
      storageIds: JSON.stringify([disabledSt.id]),
      cronStrategy: "daily",
    });
    await expect(backupSvc.execute(reg.uid, disabledCfg.id)).rejects.toMatchObject({ code: 498 });

    // H13: 多存储目标单次打包复用上传
    const multiCfg = await backupSvc.updateConfig(reg.uid, {
      vault: "BV",
      type: "full",
      storageIds: JSON.stringify([st1.id, st2.id]),
      cronStrategy: "daily",
    });
    const uploadedBodies: number[] = [];
    const spyBackup = vi.spyOn(globalThis, "fetch").mockImplementation(async (_input, init) => {
      const b = init?.body as Uint8Array | undefined;
      uploadedBodies.push(b?.byteLength ?? 0);
      return new Response(null, { status: 201 });
    });
    try {
      await backupSvc.execute(reg.uid, multiCfg.id);
    } finally {
      spyBackup.mockRestore();
    }
    expect(uploadedBodies.length).toBe(2);
    expect(uploadedBodies[0]).toBeGreaterThan(0);
    expect(uploadedBodies[0]).toBe(uploadedBodies[1]);

    // H14: Git 同步通过远端树为已删笔记提交 sha: null，且保留 README.md 与 .github/；同时检查并发锁与 author
    const gitSvc = new GitSyncService(env, config);
    const gcfg = await gitSvc.updateConfig(reg.uid, {
      vault: "BV",
      repoUrl: "https://github.com/buglyz/vault-repo",
      password: "ghp_token",
      branch: "main",
      isEnabled: true,
    });

    let postedTree: { path: string; sha?: string | null; content?: string }[] = [];
    let postedCommit: Record<string, unknown> = {};
    const spyGit = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      if (method === "GET" && url.endsWith("/git/ref/heads/main")) {
        return Response.json({ object: { sha: "head1" } }, { status: 200 });
      }
      if (method === "GET" && url.endsWith("/git/commits/head1")) {
        return Response.json({ tree: { sha: "tree1" } }, { status: 200 });
      }
      if (method === "GET" && url.includes("/git/trees/tree1?recursive=1")) {
        return Response.json({
          tree: [
            { path: "keep.md", type: "blob" },
            { path: "gone.md", type: "blob" },
            { path: "README.md", type: "blob" },
            { path: ".github/workflows/ci.yml", type: "blob" },
          ],
          truncated: false,
        });
      }
      if (method === "POST" && url.endsWith("/git/trees")) {
        postedTree = (JSON.parse(String(init?.body)) as { tree: typeof postedTree }).tree;
        return Response.json({ sha: "tree2" }, { status: 201 });
      }
      if (method === "POST" && url.endsWith("/git/commits")) {
        postedCommit = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return Response.json({ sha: "commit2" }, { status: 201 });
      }
      if (method === "PATCH" && url.endsWith("/git/refs/heads/main")) {
        return Response.json({ ref: "refs/heads/main" }, { status: 200 });
      }
      return new Response("Unexpected", { status: 500 });
    });
    try {
      await gitSvc.execute(reg.uid, gcfg.id);
    } finally {
      spyGit.mockRestore();
    }

    expect(postedTree.find((t) => t.path === "gone.md")).toMatchObject({ path: "gone.md", sha: null });
    expect(postedTree.find((t) => t.path === "README.md")).toBeUndefined();
    expect(postedTree.find((t) => t.path === ".github/workflows/ci.yml")).toBeUndefined();
    expect(postedCommit.author).toEqual({ name: "FastNoteSync", email: "sync@fastnotesync.local" });

    // H14: 正在运行状态（last_status = 1）防重入报错 ErrorGitSyncTaskRunning (511)
    await env.DB.prepare("UPDATE git_sync_config SET last_status = 1, updated_at = ? WHERE id = ?")
      .bind(new Date().toISOString().replace("T", " ").slice(0, 19), gcfg.id)
      .run();
    await expect(gitSvc.execute(reg.uid, gcfg.id)).rejects.toMatchObject({ code: 511 });
  });

  it("H15 + H16 + H17 + H18 + M7(三方合并): 配置缓存失效、FTS5 真检索与 rowid 同步、paths>80 分块、DO Hibernation 上传恢复与留存清理", async () => {
    const { env } = createMockEnv();
    const config = buildConfigFromEnv(env);

    // H16: loadRuntimeConfig 内存缓存与写配置立即失效
    const spyPrepare = vi.spyOn(env.DB, "prepare");
    await loadRuntimeConfig(env);
    const readsAfterFirst = spyPrepare.mock.calls.length;
    await loadRuntimeConfig(env);
    expect(spyPrepare.mock.calls.length).toBe(readsAfterFirst); // 命中缓存，0 次新 D1 查询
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
    // 校验 note_fts.rowid === note.id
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

    // M7: 三方合并冲突副本广播到所有在线设备 & 空基线 "" 正常识别
    const sentConflict: { action: string; excludeSelf?: boolean; data?: unknown }[] = [];
    const { note: mergeNote } = await noteSvc.modifyOrCreate(
      1,
      { vault: "PerfVault", path: "merge.md", content: "line1-server" },
      false
    );
    const diffSet = new Set<string>(["merge.md"]);
    const mergeCtx = {
      ws: {} as WebSocket,
      env,
      config,
      meta: {
        traceId: "m1",
        uid: 1,
        nickname: "u",
        tokenId: 1,
        scope: "p:ws c:* f:*",
        vaults: "",
        clientName: "Mac",
        clientType: "obsidianPlugin",
        clientVersion: "2.5.0",
        clientPlatform: {},
        offlineSyncStrategy: "newTimeMerge",
        protocol: "",
        protoVersion: 2,
        pbEnabled: false,
        useProtobuf: false,
        lang: "en",
        remoteAddr: "127.0.0.1",
        userAgent: "UA",
        startTime: "2026-12-27 00:00:00",
        isAuth: true,
        isFirstSync: false,
      },
      saveMeta: () => {},
      clientMeta: () => ({ clientType: "obsidianPlugin", clientName: "Mac", clientVersion: "2.5.0" }),
      toResponse: (c: { data?: unknown }, action = "") => sentConflict.push({ action, data: c.data }),
      broadcastResponse: (c: { data?: unknown }, excludeSelf: boolean, action: string) =>
        sentConflict.push({ action: `B:${action}`, excludeSelf, data: c.data }),
      sendBinaryFrame: () => {},
      markDiffMergePath: (p: string) => diffSet.add(p),
      consumeDiffMergePath: (p: string) => {
        const ok = diffSet.has(p);
        diffSet.delete(p);
        return ok;
      },
      getUploadSession: () => undefined,
      getUploadSessionByPathHash: () => undefined,
      setUploadSession: () => {},
      removeUploadSession: () => {},
      cleanUploadSessionsByPathHash: async () => {},
      getBatchCache: () => new Map(),
      getDownloadCache: () => new Map(),
      dispatchAction: async () => {},
    } as unknown as WsClientContext;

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
    const makeSharedDOState = (sockRef: { sock?: unknown }) =>
      ({
        storage: {
          async get<T>(k: string) {
            return kv.get(k) as T | undefined;
          },
          async put(k: string, v: unknown) {
            kv.set(k, structuredClone(v));
          },
          async delete(k: string) {
            return kv.delete(k);
          },
          async list<T>(opts?: { prefix?: string }) {
            const out = new Map<string, T>();
            const prefix = opts?.prefix ?? "";
            for (const [k, v] of kv.entries()) {
              if (k.startsWith(prefix)) out.set(k, structuredClone(v) as T);
            }
            return out;
          },
          async getAlarm() {
            return null;
          },
          async setAlarm() {},
        },
        setWebSocketAutoResponse: () => {},
        acceptWebSocket: () => {},
        getWebSockets: () => (sockRef.sock ? [sockRef.sock] : []),
        waitUntil: (p: Promise<unknown>) => {
          void p;
        },
      }) as unknown as DurableObjectState;

    const sentHubMsgs: string[] = [];
    const hibSock = {
      att: {
        traceId: "hib-1",
        uid: 1,
        nickname: "u1",
        tokenId: 1,
        scope: "p:ws c:* f:*",
        vaults: "",
        clientName: "Mac",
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
        userAgent: "UA",
        startTime: "2026-12-27 00:00:00",
        isAuth: true,
        isFirstSync: false,
      },
      serializeAttachment(v: unknown) {
        this.att = structuredClone(v) as typeof this.att;
      },
      deserializeAttachment() {
        return structuredClone(this.att);
      },
      send(d: string) {
        sentHubMsgs.push(d);
      },
      close() {},
    };

    const hubBeforeHib = new SyncHubDO(makeSharedDOState({ sock: hibSock }), env);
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
    const uploadMsg = sentHubMsgs.find((m) => m.startsWith(`${WSSendAction.FileUpload}|`))!;
    const sid = (JSON.parse(uploadMsg.slice(WSSendAction.FileUpload.length + 1)).data as { sessionId: string }).sessionId;

    // 休眠前仅发第 0 片
    const f0 = encodeFileChunkFrame(sid, 0, data2Chunks.subarray(0, 4));
    await hubBeforeHib.webSocketMessage(
      hibSock as unknown as WebSocket,
      f0.buffer.slice(f0.byteOffset, f0.byteOffset + f0.byteLength)
    );

    // 模拟 DO Hibernation 内存全清空：构造全新 SyncHubDO 实例共享同一 ctx.storage，发第 1 片
    sentHubMsgs.length = 0;
    const hubAfterHib = new SyncHubDO(makeSharedDOState({ sock: hibSock }), env);
    const f1 = encodeFileChunkFrame(sid, 1, data2Chunks.subarray(4, 6));
    await hubAfterHib.webSocketMessage(
      hibSock as unknown as WebSocket,
      f1.buffer.slice(f1.byteOffset, f1.byteOffset + f1.byteLength)
    );
    expect(sentHubMsgs.some((m) => m.startsWith(`${WSSendAction.FileUploadAck}|`))).toBe(true);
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
