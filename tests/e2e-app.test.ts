import { describe, it, expect } from "vitest";
import { createApp } from "../src/index";
import { createMockEnv } from "./helpers/mock-cf";
import { encodeHash32, encodeHash32Bytes } from "../src/lib/hash";
import { buildConfigFromEnv } from "../src/types/env";
import { AppCode } from "../src/lib/code";
import { encodeFileChunkFrame } from "../src/lib/ws-actions";
import { handleNoteModify, handleNoteSync, handleNoteSyncPageAck } from "../src/ws/handlers/note-ws";
import {
  handleFileUploadCheck,
  handleFileUploadChunkBinary,
  handleFileChunkDownload,
} from "../src/ws/handlers/file-ws";
import { handleFolderSync, handleFolderModify } from "../src/ws/handlers/folder-ws";
import { handleSettingModify, handleSettingSync } from "../src/ws/handlers/setting-ws";
import type { SyncBatchEntry, SyncDownloadEntry, UploadChunkSession, WsClientContext } from "../src/ws/types";

describe("全链路端到端兼容性测试（REST API + 分享 + MCP + WebSocket 同步流水线）", () => {
  it("完整验证用户/WebGUI限制/Token/Vault/笔记/历史/双链/附件R2/分享/MCP", async () => {
    const { env, broadcasts } = createMockEnv();
    const app = createApp();

    const req = (path: string, init?: RequestInit) =>
      app.fetch(new Request(`https://sync.example.com${path}`, init), env);

    // 1. 健康检查 & 版本
    const healthRes = (await (await req("/api/health")).json()) as { code: number; data: { status: string } };
    expect(healthRes.code).toBe(1);
    expect(healthRes.data.status).toBe("ok");

    // 2. 未带 x-client: webgui 注册应被 RequireWebGUI 拦截 (code 314)
    const blockedReg = (await (
      await req("/api/user/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          email: "alice@example.com",
          username: "alice",
          password: "password123",
          confirmPassword: "password123",
        }),
      })
    ).json()) as { code: number };
    expect(blockedReg.code).toBe(314);

    // 3. 带 x-client: webgui 注册并拿到 Login Token
    const regJson = (await (
      await req("/api/user/register", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-client": "webgui" },
        body: JSON.stringify({
          email: "alice@example.com",
          username: "alice",
          password: "password123",
          confirmPassword: "password123",
        }),
      })
    ).json()) as { code: number; data: { uid: number; token: string } };
    expect(regJson.code).toBe(2);
    const webguiToken = regJson.data.token;

    // 4. 铸造全协议 API/WS/MCP Token（模拟“复制 API 配置”）
    const tokJson = (await (
      await req("/api/token", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${webguiToken}`,
          "x-client": "webgui",
        },
        body: JSON.stringify({
          clientType: "obsidianPlugin",
          protocol: "rest,ws,mcp",
          client: "*",
          function: "*",
          expiredDays: 365,
        }),
      })
    ).json()) as { code: number; data: { token: string } };
    expect(tokJson.code).toBe(2);
    const apiToken = tokJson.data.token;
    const apiHeaders = {
      Authorization: `Bearer ${apiToken}`,
      "Content-Type": "application/json",
      "x-client": "obsidianPlugin",
      "x-client-name": "TestMac",
      "x-client-version": "2.5.0",
    };

    // 5. 创建笔记（自动创建 Vault 与父目录，自动生成历史快照与双链索引，并广播 WS）
    const createNoteRes = (await (
      await req("/api/note", {
        method: "POST",
        headers: apiHeaders,
        body: JSON.stringify({
          vault: "MyVault",
          path: "Projects/Alpha.md",
          content: "---\ntitle: Alpha\n---\nLink to [[TargetNote]] and embed ![[logo.png]]",
        }),
      })
    ).json()) as { code: number; data: { id: number; path: string; version: number } };
    expect(createNoteRes.code).toBe(2);
    expect(broadcasts.some((b) => b.action === "NoteSyncModify")).toBe(true);

    // 6. 笔记 Append / PatchFrontmatter / Replace
    const fmRes = (await (
      await req("/api/note/frontmatter", {
        method: "PATCH",
        headers: apiHeaders,
        body: JSON.stringify({
          vault: "MyVault",
          path: "Projects/Alpha.md",
          updates: { status: "active" },
        }),
      })
    ).json()) as { code: number; data: { content: string } };
    expect(fmRes.code).toBe(3);
    expect(fmRes.data.content).toContain("status: active");

    const repRes = (await (
      await req("/api/note/replace", {
        method: "POST",
        headers: apiHeaders,
        body: JSON.stringify({
          vault: "MyVault",
          path: "Projects/Alpha.md",
          find: "Alpha",
          replace: "Beta",
          all: true,
        }),
      })
    ).json()) as { code: number; data: { matchCount: number; note: { content: string } } };
    expect(repRes.data.matchCount).toBe(1);
    expect(repRes.data.note.content).toContain("title: Beta");

    // 7. 笔记历史版本列表 & 详情（校验 PascalCase diffs）
    const histList = (await (
      await req("/api/note/histories?vault=MyVault&path=Projects/Alpha.md", { headers: apiHeaders })
    ).json()) as { code: number; data: { list: { id: number; version: number }[] } };
    expect(histList.code).toBe(1);
    expect(histList.data.list.length).toBeGreaterThanOrEqual(2);

    const histDetail = (await (
      await req(`/api/note/history?id=${histList.data.list[0].id}`, { headers: apiHeaders })
    ).json()) as { code: number; data: { diffs: { Type: number; Text: string }[] } };
    expect(histDetail.code).toBe(1);
    expect(Array.isArray(histDetail.data.diffs)).toBe(true);
    expect(typeof histDetail.data.diffs[0].Type).toBe("number");

    // 8. 双链反链与出链查询
    const outlinks = (await (
      await req("/api/note/outlinks?vault=MyVault&path=Projects/Alpha.md", { headers: apiHeaders })
    ).json()) as { code: number; data: { path: string }[] };
    expect(outlinks.data.some((l) => l.path === "TargetNote")).toBe(true);

    const backlinks = (await (
      await req("/api/note/backlinks?vault=MyVault&path=TargetNote.md", { headers: apiHeaders })
    ).json()) as { code: number; data: { path: string }[] };
    expect(backlinks.data.some((l) => l.path === "Projects/Alpha.md")).toBe(true);

    // 9. 文件夹目录树
    const tree = (await (
      await req("/api/folder/tree?vault=MyVault", { headers: apiHeaders })
    ).json()) as { code: number; data: { folders: { path: string; noteCount: number }[] } };
    expect(tree.code).toBe(1);
    expect(tree.data.folders[0].path).toBe("Projects");
    expect(tree.data.folders[0].noteCount).toBe(1);

    // 10. 附件 multipart 上传到 R2 + GET /api/file 流式下载 + GET /api/file/info 元数据
    const imgBytes = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
    const form = new FormData();
    form.append("vault", "MyVault");
    form.append("path", "assets/logo.png");
    form.append("file", new File([imgBytes], "logo.png", { type: "image/png" }));

    const uploadRes = (await (
      await req("/api/file", {
        method: "POST",
        headers: { Authorization: `Bearer ${apiToken}`, "x-client": "obsidianPlugin" },
        body: form,
      })
    ).json()) as { code: number; data: { id: number; contentHash: string } };
    expect(uploadRes.code).toBe(2);

    const fileBinRes = await req("/api/file?vault=MyVault&path=assets/logo.png", { headers: apiHeaders });
    expect(fileBinRes.status).toBe(200);
    expect(fileBinRes.headers.get("Content-Type")).toBe("image/png");
    expect(Array.from(new Uint8Array(await fileBinRes.arrayBuffer()))).toEqual(Array.from(imgBytes));

    const fileInfoJson = (await (
      await req("/api/file/info?vault=MyVault&path=assets/logo.png", { headers: apiHeaders })
    ).json()) as { code: number; data: { path: string; size: number } };
    expect(fileInfoJson.code).toBe(1);
    expect(fileInfoJson.data.size).toBe(8);

    // 11. 密码分享（自动绑定嵌入的 logo.png）与受控访问
    const shareCreate = (await (
      await req("/api/share", {
        method: "POST",
        headers: apiHeaders,
        body: JSON.stringify({
          vault: "MyVault",
          path: "Projects/Alpha.md",
          pathHash: encodeHash32("Projects/Alpha.md"),
          password: "secret",
        }),
      })
    ).json()) as { code: number; data: { id: number; token: string; isPassword: boolean } };
    expect(shareCreate.code).toBe(2);
    expect(shareCreate.data.token.length).toBe(54);

    // 未带密码 -> 483
    const shareNoPwd = (await (
      await req(`/api/share/note?id=${shareCreate.data.id}&shareToken=${shareCreate.data.token}`)
    ).json()) as { code: number };
    expect(shareNoPwd.code).toBe(483);

    // 密码正确 -> 拿到正文与 fileLinks，且可通过分享链接下载嵌入图片
    const shareOk = (await (
      await req(`/api/share/note?id=${shareCreate.data.id}&shareToken=${shareCreate.data.token}&password=secret`)
    ).json()) as { code: number; data: { content: string; fileLinks: Record<string, string> } };
    expect(shareOk.code).toBe(1);
    expect(shareOk.data.fileLinks["logo.png"]).toContain("/api/share/file");

    const sharedImgRes = await req(`${shareOk.data.fileLinks["logo.png"]}&password=secret`);
    expect(sharedImgRes.status).toBe(200);
    expect(Array.from(new Uint8Array(await sharedImgRes.arrayBuffer()))).toEqual(Array.from(imgBytes));

    // 12. MCP StreamableHTTP 协议验证
    const mcpInit = (await (
      await req("/api/mcp", {
        method: "POST",
        headers: { ...apiHeaders, "X-Default-Vault-Name": "MyVault" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
      })
    ).json()) as { result: { serverInfo: { name: string } } };
    expect(mcpInit.result.serverInfo.name).toBe("fast-note-sync-service");

    const mcpCall = (await (
      await req("/api/mcp", {
        method: "POST",
        headers: { ...apiHeaders, "X-Default-Vault-Name": "MyVault" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "tools/call",
          params: {
            name: "note_create_or_update",
            arguments: { path: "AI/FromMCP.md", content: "Created via MCP" },
          },
        }),
      })
    ).json()) as { result: { isError: boolean; structuredContent: { path: string } } };
    expect(mcpCall.result.isError).toBe(false);
    expect(mcpCall.result.structuredContent.path).toBe("AI/FromMCP.md");
  });

  it("完整验证 WebSocket 同步流水线（分批上行 + 1-based 分页下行 + 三方合并 + 多分片 R2 上传/下载）", async () => {
    const { env } = createMockEnv();
    const config = buildConfigFromEnv(env);

    const sentText: { action: string; res: ReturnType<AppCode["toRes"]> }[] = [];
    const sentBinary: Uint8Array[] = [];
    const diffMerge = new Set<string>();
    const sessions = new Map<string, UploadChunkSession>();
    const batchCache = new Map<string, SyncBatchEntry>();
    const downloadCache = new Map<string, SyncDownloadEntry>();

    const ctx: WsClientContext = {
      ws: {} as WebSocket,
      env,
      config,
      meta: {
        traceId: "trace-ws-1",
        uid: 1,
        nickname: "tester",
        tokenId: 1,
        scope: "p:ws c:* f:*",
        vaults: "",
        clientName: "Mac",
        clientType: "obsidianPlugin",
        clientVersion: "2.5.0",
        clientPlatform: { isDesktop: true },
        offlineSyncStrategy: "newTimeMerge",
        protocol: "protobuf",
        protoVersion: 2,
        pbEnabled: true,
        useProtobuf: true,
        lang: "zh_cn",
        remoteAddr: "127.0.0.1",
        userAgent: "obsidian",
        startTime: "2026-12-26 10:00:00",
        isAuth: true,
        isFirstSync: false,
      },
      saveMeta: () => {},
      clientMeta: () => ({ clientType: "obsidianPlugin", clientName: "Mac", clientVersion: "2.5.0" }),
      toResponse: (c, action = "") => {
        sentText.push({ action, res: c.toRes("zh_cn") });
      },
      broadcastResponse: (c, _excludeSelf, action) => {
        sentText.push({ action: `BROADCAST:${action}`, res: c.toRes("zh_cn") });
      },
      sendBinaryFrame: (frame) => {
        sentBinary.push(frame);
      },
      markDiffMergePath: (p) => diffMerge.add(p),
      consumeDiffMergePath: (p) => {
        const had = diffMerge.has(p);
        diffMerge.delete(p);
        return had;
      },
      getUploadSession: (_uid, sid) => sessions.get(sid),
      getUploadSessionByPathHash: (_uid, ph) => Array.from(sessions.values()).find((s) => s.pathHash === ph),
      setUploadSession: (_uid, s) => sessions.set(s.id, s),
      removeUploadSession: (_uid, sid) => sessions.delete(sid),
      cleanUploadSessionsByPathHash: async () => {},
      getBatchCache: () => batchCache,
      getDownloadCache: () => downloadCache,
      dispatchAction: async () => {},
    };

    // 1. 通过 NoteModify 写入 3 篇笔记到服务端
    const now = Date.now();
    for (const i of [1, 2, 3]) {
      const p = `Notes/N${i}.md`;
      const content = `Content ${i}`;
      await handleNoteModify(ctx, {
        vault: "SyncVault",
        path: p,
        pathHash: encodeHash32(p),
        content,
        contentHash: encodeHash32(content),
        ctime: now,
        mtime: now,
        context: "init",
      });
    }
    expect(sentText.filter((m) => m.action === "NoteModifyAck").length).toBe(3);

    // 2. 模拟新设备发起 2 批 NoteSync（totalBatches = 2），验证 BatchAck + NoteSyncEnd + 1-based 分页滑动窗口
    sentText.length = 0;
    await handleNoteSync(ctx, {
      context: "sync-ctx-1",
      vault: "SyncVault",
      lastTime: 0,
      batchIndex: 0,
      totalBatches: 2,
      notes: [],
    });
    expect(sentText.length).toBe(1);
    expect(sentText[0].action).toBe("NoteSyncBatchAck");

    await handleNoteSync(ctx, {
      context: "sync-ctx-1",
      vault: "SyncVault",
      lastTime: 0,
      batchIndex: 1,
      totalBatches: 2,
      notes: [],
    });
    expect(sentText.some((m) => m.action === "NoteSyncEnd")).toBe(true);
    const endMsg = sentText.find((m) => m.action === "NoteSyncEnd")!;
    expect((endMsg.res.data as { needModifyCount: number }).needModifyCount).toBe(3);

    // 客户端发 pageIndex = -1 拉取窗口（SYNC_DOWN_CHUNK_NUM=2, PIPELINE_WINDOW_DOWN=2 -> 一次性推送第 0 页(2条)和第 1 页(1条)）
    sentText.length = 0;
    await handleNoteSyncPageAck(ctx, { context: "sync-ctx-1", vault: "SyncVault", pageIndex: -1 });
    const pageMsgs = sentText.filter((m) => m.action === "NoteSyncPage");
    const modifyMsgs = sentText.filter((m) => m.action === "NoteSyncModify");
    expect(pageMsgs.length).toBe(2);
    expect(pageMsgs[0].res.pageIndex).toBe(1); // 1-based wire value for page 0
    expect(pageMsgs[1].res.pageIndex).toBe(2); // 1-based wire value for page 1
    expect(modifyMsgs.length).toBe(3);
    // 验证懒加载正文已正确填充
    expect((modifyMsgs[0].res.data as { content: string }).content).toContain("Content ");

    // 3. 验证多分片二进制附件上传（FILE_CHUNK_SIZE=4B，上传 10 字节 = 3 片）与分片下载
    sentText.length = 0;
    sentBinary.length = 0;
    const fileData = new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    const fileHash = encodeHash32Bytes(fileData);
    await handleFileUploadCheck(ctx, {
      vault: "SyncVault",
      path: "bin/test.bin",
      pathHash: encodeHash32("bin/test.bin"),
      contentHash: fileHash,
      size: fileData.byteLength,
      ctime: now,
      mtime: now,
      context: "file-ctx",
    });

    const uploadCmd = sentText.find((m) => m.action === "FileUpload")!;
    const { sessionId, chunkSize } = uploadCmd.res.data as { sessionId: string; chunkSize: number };
    expect(chunkSize).toBe(4);

    // 发送 3 个 "00" 分片
    for (let idx = 0; idx < 3; idx++) {
      const slice = fileData.subarray(idx * 4, Math.min((idx + 1) * 4, fileData.byteLength));
      const frame = encodeFileChunkFrame(sessionId, idx, slice);
      await handleFileUploadChunkBinary(ctx, frame.subarray(2));
    }
    expect(sentText.some((m) => m.action === "FileUploadAck")).toBe(true);

    // 触发分片下载，校验完整字节重建
    sentBinary.length = 0;
    await handleFileChunkDownload(ctx, {
      vault: "SyncVault",
      path: "bin/test.bin",
      pathHash: encodeHash32("bin/test.bin"),
      context: "dl-ctx",
    });
    expect(sentBinary.length).toBe(3);
    const reassembled = new Uint8Array(10);
    let pos = 0;
    for (const f of sentBinary) {
      const chunk = f.subarray(42);
      reassembled.set(chunk, pos);
      pos += chunk.byteLength;
    }
    expect(Array.from(reassembled)).toEqual(Array.from(fileData));

    // 4. 验证 Folder & Setting 同步动作
    await handleFolderModify(ctx, { vault: "SyncVault", path: "Docs/Sub", pathHash: encodeHash32("Docs/Sub") });
    await handleFolderSync(ctx, { vault: "SyncVault", context: "f-sync", lastTime: 0, folders: [] });
    await handleSettingModify(ctx, {
      vault: "SyncVault",
      path: "app.json",
      pathHash: encodeHash32("app.json"),
      content: '{"theme":"moonstone"}',
      contentHash: encodeHash32('{"theme":"moonstone"}'),
      ctime: now,
      mtime: now,
    });
    await handleSettingSync(ctx, { vault: "SyncVault", context: "s-sync", lastTime: 0, settings: [] });
    expect(sentText.some((m) => m.action === "FolderSyncEnd")).toBe(true);
    expect(sentText.some((m) => m.action === "SettingSyncEnd")).toBe(true);
  });

  it("回归验证 WebGUI 系统设置接口、分享路径数组格式与 JSON Body 删除笔记库", async () => {
    const { env } = createMockEnv();
    const app = createApp();
    const req = (path: string, init?: RequestInit) =>
      app.fetch(new Request(`https://sync.example.com${path}`, init), env);

    // 注册 WebGUI 用户（使用与预编译前端一致的 X-Client: WebGui）
    const regJson = (await (
      await req("/api/user/register", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Client": "WebGui" },
        body: JSON.stringify({
          email: "admin@example.com",
          username: "admin1",
          password: "password123",
          confirmPassword: "password123",
        }),
      })
    ).json()) as { code: number; data: { uid: number; token: string } };
    expect(regJson.code).toBe(2);

    const webHeaders = {
      Authorization: `Bearer ${regJson.data.token}`,
      "Content-Type": "application/json",
      "X-Client": "WebGui",
    };

    // 1. 设置当前用户为管理员并校验系统设置所需全部接口字段
    const setAdmin = (await (
      await req("/api/admin/config", {
        method: "POST",
        headers: webHeaders,
        body: JSON.stringify({ adminUid: regJson.data.uid }),
      })
    ).json()) as { code: number };
    expect(setAdmin.code).toBe(3);

    const sysInfo = (await (await req("/api/admin/systeminfo", { headers: webHeaders })).json()) as {
      code: number;
      data: {
        cpu: { loadAvg: { load1: number; load5: number; load15: number } };
        runtimeStatus: { numGc: number };
        host: { kernelVersion: string };
      };
    };
    expect(sysInfo.code).toBe(1);
    expect(typeof sysInfo.data.cpu.loadAvg.load1).toBe("number");
    expect(typeof sysInfo.data.cpu.loadAvg.load5).toBe("number");
    expect(typeof sysInfo.data.cpu.loadAvg.load15).toBe("number");
    expect(typeof sysInfo.data.runtimeStatus.numGc).toBe("number");
    expect(typeof sysInfo.data.host.kernelVersion).toBe("string");

    const usersList = (await (
      await req("/api/admin/users/list?page=1&pageSize=3", { headers: webHeaders })
    ).json()) as { code: number; data: { list: unknown[]; pager: { totalRows: number } } };
    expect(usersList.code).toBe(1);
    expect(Array.isArray(usersList.data.list)).toBe(true);
    expect(usersList.data.pager.totalRows).toBe(1);

    const probe = (await (await req("/api/version/probe", { headers: webHeaders })).json()) as {
      code: number;
      data: { github: { ok: boolean; latencyMs: number }; cnb: { ok: boolean; latencyMs: number }; recommended: string };
    };
    expect(probe.code).toBe(1);
    expect(probe.data.github.ok).toBe(true);
    expect(typeof probe.data.github.latencyMs).toBe("number");

    // 2. 创建笔记库 -> 校验 /api/notes/share-paths 返回纯数组 -> JSON Body 删除笔记库
    const createVault = (await (
      await req("/api/vault", {
        method: "POST",
        headers: webHeaders,
        body: JSON.stringify({ vault: "DelVault" }),
      })
    ).json()) as { code: number; data: { id: number } };
    expect(createVault.code).toBe(2);

    const sharePaths = (await (
      await req("/api/notes/share-paths?vault=DelVault", { headers: webHeaders })
    ).json()) as { code: number; data: unknown };
    expect(sharePaths.code).toBe(1);
    expect(Array.isArray(sharePaths.data)).toBe(true);

    const delVault = (await (
      await req("/api/vault", {
        method: "DELETE",
        headers: webHeaders,
        body: JSON.stringify({ id: createVault.data.id }),
      })
    ).json()) as { code: number };
    expect(delVault.code).toBe(4);
  });
});
