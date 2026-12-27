import { describe, it, expect, vi, beforeAll } from "vitest";
import { createMockEnv } from "./helpers/mock-cf";
import { buildConfigFromEnv } from "../src/types/env";
import { UserService } from "../src/services/user-service";
import { VaultService } from "../src/services/vault-service";
import { GitSyncService } from "../src/services/git-sync-service";
import { SyncHubDO } from "../src/ws/sync-hub-do";
import {
  matchConfigSyncRules,
  normalizeSettingGitPath,
  sanitizeGitRepoPath,
} from "../src/lib/git-rules";
import { WSSendAction } from "../src/lib/ws-actions";

async function setupVaultWithNotes(noteList: { path: string; content: string }[]) {
  const { env } = createMockEnv();
  const config = buildConfigFromEnv(env);
  const reg = await new UserService(env, config).register(
    {
      email: "git@example.com",
      username: "gituser",
      password: "password123",
      confirmPassword: "password123",
    },
    { clientType: "webgui", ip: "127.0.0.1", userAgent: "Mozilla" }
  );
  const vault = await new VaultService(env).getOrCreate(reg.uid, "Fleey");
  for (let i = 0; i < noteList.length; i++) {
    const n = noteList[i];
    await env.DB.prepare(
      `INSERT INTO note (uid, vault_id, action, path, path_hash, content, content_hash, version, size, ctime, mtime, updated_timestamp, created_at, updated_at)
       VALUES (?, ?, 'create', ?, ?, ?, ?, 1, ?, 1, 1, 1, '2026-12-27 12:00:00', '2026-12-27 12:00:00')`
    )
      .bind(reg.uid, vault.id, n.path, `ph-${i}`, n.content, `ch-${i}`, n.content.length)
      .run();
  }
  return { env, config, uid: reg.uid };
}

describe("GitSyncService GitHub 同步（含空仓库 409 初始化与 404 新分支创建）", () => {
  it("目标 GitHub 仓库为空（409 Conflict）且含多篇中文路径笔记时，自动初始化仓库并原子提交剩余文件", async () => {
    const { env, config, uid } = await setupVaultWithNotes([
      { path: "日记/2026.md", content: "# 你好世界" },
      { path: "/notes/second.md", content: "Second note" },
    ]);
    const svc = new GitSyncService(env, config);
    const cfg = await svc.updateConfig(uid, {
      vault: "Fleey",
      repoUrl: "https://github.com/buglyz/obs",
      username: "buglyz",
      password: "ghp_test_token",
      branch: "main",
      isEnabled: true,
    });

    const calls: { method: string; url: string; body?: Record<string, unknown> }[] = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : undefined;
      calls.push({ method, url, body });

      if (method === "GET" && url.endsWith("/git/ref/heads/main")) {
        return Response.json({ message: "Git Repository is empty." }, { status: 409 });
      }
      if (method === "PUT" && url.includes("/contents/")) {
        return Response.json(
          { commit: { sha: "initsha1234567", tree: { sha: "inittree1234567" } } },
          { status: 201 }
        );
      }
      if (method === "POST" && url.endsWith("/git/trees")) {
        return Response.json({ sha: "newtree1234567" }, { status: 201 });
      }
      if (method === "POST" && url.endsWith("/git/commits")) {
        return Response.json({ sha: "finalsha9876543" }, { status: 201 });
      }
      if (method === "PATCH" && url.endsWith("/git/refs/heads/main")) {
        return Response.json({ ref: "refs/heads/main" }, { status: 200 });
      }
      return new Response("Unexpected", { status: 500 });
    });

    try {
      await svc.execute(uid, cfg.id);
    } finally {
      fetchSpy.mockRestore();
    }

    // 验证空仓库初始化使用编码后的分段路径（不转义 "/"）
    const putCall = calls.find((c) => c.method === "PUT")!;
    expect(putCall.url).toBe(
      `https://api.github.com/repos/buglyz/obs/contents/${encodeURIComponent("日记")}/2026.md`
    );
    expect(putCall.body?.branch).toBe("main");

    // 验证剩余文件已归一化路径并通过 Git Data API 原子提交
    const treeCall = calls.find((c) => c.method === "POST" && c.url.endsWith("/git/trees"))!;
    expect(treeCall.body?.base_tree).toBe("inittree1234567");
    expect(treeCall.body?.tree).toEqual([
      { path: "notes/second.md", mode: "100644", type: "blob", content: "Second note" },
    ]);

    const updated = (await svc.getConfigs(uid))[0];
    expect(updated.lastStatus).toBe(2);
    expect(updated.lastMessage).toContain("Synced 2 items");
    expect(updated.lastMessage).toContain("finalsh");
  });

  it("空仓库仅 1 个文件时直接通过 Contents API 完成初始化，不发起多余提交", async () => {
    const { env, config, uid } = await setupVaultWithNotes([]);
    const svc = new GitSyncService(env, config);
    const cfg = await svc.updateConfig(uid, {
      vault: "Fleey",
      repoUrl: "https://github.com/buglyz/obs.backup.git",
      password: "ghp_test_token",
      branch: "main",
      isEnabled: true,
    });

    const methods: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      methods.push(`${method} ${url}`);

      if (method === "GET" && url.endsWith("/git/ref/heads/main")) {
        return Response.json({ message: "Git Repository is empty." }, { status: 409 });
      }
      if (method === "PUT" && url.endsWith("/contents/.gitkeep")) {
        return Response.json(
          { commit: { sha: "onlysha1234567", tree: { sha: "onlytree1234567" } } },
          { status: 201 }
        );
      }
      return new Response("Unexpected", { status: 500 });
    });

    try {
      await svc.execute(uid, cfg.id);
    } finally {
      fetchSpy.mockRestore();
    }

    expect(methods.length).toBe(2);
    expect(methods[1]).toBe("PUT https://api.github.com/repos/buglyz/obs.backup/contents/.gitkeep");
    const updated = (await svc.getConfigs(uid))[0];
    expect(updated.lastStatus).toBe(2);
    expect(updated.lastMessage).toContain("onlysha");
  });

  it("目标分支不存在（404）但仓库默认分支存在时，自动基于默认分支创建目标分支", async () => {
    const { env, config, uid } = await setupVaultWithNotes([{ path: "a.md", content: "hi" }]);
    const svc = new GitSyncService(env, config);
    const cfg = await svc.updateConfig(uid, {
      vault: "Fleey",
      repoUrl: "https://github.com/buglyz/obs",
      password: "ghp_test_token",
      branch: "notes-sync",
      isEnabled: true,
    });

    let createdRefBody: Record<string, unknown> | undefined;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      if (method === "GET" && url.endsWith("/git/ref/heads/notes-sync")) {
        return Response.json({ message: "Not Found" }, { status: 404 });
      }
      if (method === "GET" && url.endsWith("/repos/buglyz/obs")) {
        return Response.json({ default_branch: "main" }, { status: 200 });
      }
      if (method === "GET" && url.endsWith("/git/ref/heads/main")) {
        return Response.json({ object: { sha: "basecommit123" } }, { status: 200 });
      }
      if (method === "GET" && url.endsWith("/git/commits/basecommit123")) {
        return Response.json({ tree: { sha: "basetree123" } }, { status: 200 });
      }
      if (method === "POST" && url.endsWith("/git/trees")) {
        return Response.json({ sha: "newtree456" }, { status: 201 });
      }
      if (method === "POST" && url.endsWith("/git/commits")) {
        return Response.json({ sha: "newcommit456" }, { status: 201 });
      }
      if (method === "POST" && url.endsWith("/git/refs")) {
        createdRefBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return Response.json({ ref: "refs/heads/notes-sync" }, { status: 201 });
      }
      return new Response("Unexpected", { status: 500 });
    });

    try {
      await svc.execute(uid, cfg.id);
    } finally {
      fetchSpy.mockRestore();
    }

    expect(createdRefBody).toEqual({
      ref: "refs/heads/notes-sync",
      sha: "newcommit456",
    });
    expect((await svc.getConfigs(uid))[0].lastStatus).toBe(2);
  });

  it("configSyncRules 规则精确/目录前缀/glob/排除匹配与路径安全校验", () => {
    // 路径安全拦截
    expect(sanitizeGitRepoPath("../secret.md")).toBeNull();
    expect(sanitizeGitRepoPath("notes/../../etc/passwd")).toBeNull();
    expect(sanitizeGitRepoPath(".git/config")).toBeNull();
    expect(sanitizeGitRepoPath(".GIT/hooks/pre-push")).toBeNull();
    expect(sanitizeGitRepoPath("/notes\\sub//a.md")).toBe("notes/sub/a.md");

    // 设置路径规范化
    expect(normalizeSettingGitPath("appearance.json")).toBe(".obsidian/appearance.json");
    expect(normalizeSettingGitPath(".obsidian/plugins/a/data.json")).toBe(
      ".obsidian/plugins/a/data.json"
    );
    expect(normalizeSettingGitPath("../evil.json")).toBeNull();

    // 空规则绝不放行
    expect(matchConfigSyncRules(".obsidian/appearance.json", [])).toBe(false);
    expect(matchConfigSyncRules(".obsidian/appearance.json", ["!.obsidian/workspace.json"])).toBe(
      false
    );

    const rules = [
      ".obsidian/appearance.json",
      "hotkeys.json",
      ".obsidian/themes",
      ".obsidian/plugins/",
      "!.obsidian/plugins/*/data.json",
    ];
    expect(matchConfigSyncRules(".obsidian/appearance.json", rules)).toBe(true);
    expect(matchConfigSyncRules(".obsidian/hotkeys.json", rules)).toBe(true);
    expect(matchConfigSyncRules(".obsidian/themes/minimal/theme.css", rules)).toBe(true);
    expect(matchConfigSyncRules(".obsidian/themes-backup/x.css", rules)).toBe(false);
    expect(matchConfigSyncRules(".obsidian/plugins/sync/manifest.json", rules)).toBe(true);
    expect(matchConfigSyncRules(".obsidian/plugins/sync/data.json", rules)).toBe(false);
    expect(matchConfigSyncRules(".obsidian/workspace.json", rules)).toBe(false);
  });

  it("启用 includeConfig 时仅同步命中 configSyncRules 的设置文件，排除插件 data.json 密钥配置", async () => {
    const { env, config, uid } = await setupVaultWithNotes([{ path: "hello.md", content: "# hi" }]);
    const vault = (await new VaultService(env).getByName(uid, "Fleey"))!;
    const settings = [
      { path: ".obsidian/appearance.json", content: '{"theme":"moonstone"}' },
      { path: "plugins/my-ai/manifest.json", content: '{"id":"my-ai"}' },
      { path: "plugins/my-ai/data.json", content: '{"apiKey":"sk-secret-123"}' },
      { path: "workspace.json", content: '{"active":"tab1"}' },
    ];
    for (let i = 0; i < settings.length; i++) {
      await env.DB.prepare(
        `INSERT INTO setting (uid, vault_id, action, path, path_hash, content, content_hash, size, ctime, mtime, updated_timestamp, created_at, updated_at)
         VALUES (?, ?, 'create', ?, ?, ?, ?, 10, 1, 1, 1, '2026-12-27 12:00:00', '2026-12-27 12:00:00')`
      )
        .bind(uid, vault.id, settings[i].path, `sh-${i}`, settings[i].content, `sch-${i}`)
        .run();
    }

    const svc = new GitSyncService(env, config);
    const cfg = await svc.updateConfig(uid, {
      vault: "Fleey",
      repoUrl: "https://github.com/buglyz/obs",
      password: "ghp_test_token",
      branch: "main",
      isEnabled: true,
      includeConfig: true,
      configSyncRules: [
        ".obsidian/appearance.json",
        ".obsidian/plugins/",
        "!.obsidian/plugins/*/data.json",
      ],
    });

    let committedPaths: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      if (method === "GET" && url.endsWith("/git/ref/heads/main")) {
        return Response.json({ object: { sha: "head123" } }, { status: 200 });
      }
      if (method === "GET" && url.endsWith("/git/commits/head123")) {
        return Response.json({ tree: { sha: "tree123" } }, { status: 200 });
      }
      if (method === "POST" && url.endsWith("/git/trees")) {
        const body = JSON.parse(String(init?.body)) as { tree: { path: string }[] };
        committedPaths = body.tree.map((t) => t.path).sort();
        return Response.json({ sha: "newtree123" }, { status: 201 });
      }
      if (method === "POST" && url.endsWith("/git/commits")) {
        return Response.json({ sha: "newcommit123" }, { status: 201 });
      }
      if (method === "PATCH" && url.endsWith("/git/refs/heads/main")) {
        return Response.json({ ref: "refs/heads/main" }, { status: 200 });
      }
      return new Response("Unexpected", { status: 500 });
    });

    try {
      await svc.execute(uid, cfg.id);
    } finally {
      fetchSpy.mockRestore();
    }

    expect(committedPaths).toEqual([
      ".obsidian/appearance.json",
      ".obsidian/plugins/my-ai/manifest.json",
      "hello.md",
    ]);
  });
});

describe("SyncHubDO Git 变更防抖延迟自动同步（Durable Object alarm）", () => {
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

  function createMockDOState() {
    const kv = new Map<string, unknown>();
    let alarmMs: number | null = null;
    const pendingTasks: Promise<unknown>[] = [];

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
      waitUntil: (p: Promise<unknown>) => {
        pendingTasks.push(p);
      },
    } as unknown as DurableObjectState;

    return {
      state,
      kv,
      getAlarm: () => alarmMs,
      clearAlarmForTrigger: () => {
        alarmMs = null;
      },
      flushWaitUntil: async () => {
        await Promise.all(pendingTasks.splice(0));
      },
    };
  }

  it("笔记变更按 delay 防抖预约 alarm、未命中规则的设置不触发、到期后 alarm() 自动推送并清空队列", async () => {
    const { env, config, uid } = await setupVaultWithNotes([{ path: "auto.md", content: "# auto" }]);
    const gitSvc = new GitSyncService(env, config);
    const cfg = await gitSvc.updateConfig(uid, {
      vault: "Fleey",
      repoUrl: "https://github.com/buglyz/obs",
      password: "ghp_test_token",
      branch: "main",
      isEnabled: true,
      delay: 15,
      includeConfig: true,
      configSyncRules: [".obsidian/appearance.json"],
    });

    const mockDO = createMockDOState();
    const hub = new SyncHubDO(mockDO.state, env);

    // 1. workspace.json 变更未命中 configSyncRules，不应入队触发 Git 同步
    await hub.fetch(
      new Request("https://sync-hub/internal/broadcast", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          uid,
          action: WSSendAction.SettingSyncModify,
          res: {
            code: 1,
            status: true,
            vault: "Fleey",
            data: { path: "workspace.json" },
          },
        }),
      })
    );
    let status = (await (
      await hub.fetch(new Request("https://sync-hub/internal/scheduler/status"))
    ).json()) as { pendingGitSyncCount: number; alarmMs: number | null };
    expect(status.pendingGitSyncCount).toBe(0);

    // 2. 笔记修改广播 -> 立即按 delay=15s 入队并设定 alarm
    const t0 = Date.now();
    await hub.fetch(
      new Request("https://sync-hub/internal/broadcast", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          uid,
          action: WSSendAction.NoteSyncModify,
          res: { code: 1, status: true, vault: "Fleey", data: { path: "auto.md" } },
        }),
      })
    );
    status = (await (
      await hub.fetch(new Request("https://sync-hub/internal/scheduler/status"))
    ).json()) as { pendingGitSyncCount: number; alarmMs: number | null };
    expect(status.pendingGitSyncCount).toBe(1);
    expect(status.alarmMs!).toBeGreaterThanOrEqual(t0 + 14_000);
    expect(status.alarmMs!).toBeLessThanOrEqual(t0 + 20_000);

    // 3. 将 pending job 设为已到期，触发 alarm()，验证自动执行 GitHub 提交并清空队列
    const pendingMap = mockDO.kv.get("scheduler:pendingGitSyncs") as Record<
      string,
      { configId: number; uid: number; vaultId: number; dueAtMs: number }
    >;
    pendingMap[String(cfg.id)].dueAtMs = Date.now() - 1000;

    let pushedCommit = false;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method ?? "GET";
      if (method === "GET" && url.endsWith("/git/ref/heads/main")) {
        return Response.json({ object: { sha: "base123" } }, { status: 200 });
      }
      if (method === "GET" && url.endsWith("/git/commits/base123")) {
        return Response.json({ tree: { sha: "basetree123" } }, { status: 200 });
      }
      if (method === "POST" && url.endsWith("/git/trees")) {
        return Response.json({ sha: "autotree123" }, { status: 201 });
      }
      if (method === "POST" && url.endsWith("/git/commits")) {
        return Response.json({ sha: "autocommit123" }, { status: 201 });
      }
      if (method === "PATCH" && url.endsWith("/git/refs/heads/main")) {
        pushedCommit = true;
        return Response.json({ ref: "refs/heads/main" }, { status: 200 });
      }
      return new Response("Unexpected", { status: 500 });
    });

    try {
      mockDO.clearAlarmForTrigger();
      await hub.alarm();
    } finally {
      fetchSpy.mockRestore();
    }

    expect(pushedCommit).toBe(true);
    const updatedCfg = (await gitSvc.getConfigs(uid))[0];
    expect(updatedCfg.lastStatus).toBe(2);
    expect(updatedCfg.lastMessage).toContain("autocom");

    status = (await (
      await hub.fetch(new Request("https://sync-hub/internal/scheduler/status"))
    ).json()) as { pendingGitSyncCount: number; alarmMs: number | null };
    expect(status.pendingGitSyncCount).toBe(0);
    expect(status.alarmMs).not.toBeNull();

    // 4. 再次入队后关闭/删除配置，验证 git-config-changed 立即撤销队列中的待同步任务
    await hub.fetch(
      new Request("https://sync-hub/internal/broadcast", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          uid,
          action: WSSendAction.SettingSyncModify,
          res: {
            code: 1,
            status: true,
            vault: "Fleey",
            data: { path: ".obsidian/appearance.json" },
          },
        }),
      })
    );
    status = (await (
      await hub.fetch(new Request("https://sync-hub/internal/scheduler/status"))
    ).json()) as { pendingGitSyncCount: number; alarmMs: number | null };
    expect(status.pendingGitSyncCount).toBe(1);

    await hub.fetch(
      new Request("https://sync-hub/internal/scheduler/git-config-changed", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ uid, configId: cfg.id, removedOrDisabled: true }),
      })
    );
    status = (await (
      await hub.fetch(new Request("https://sync-hub/internal/scheduler/status"))
    ).json()) as { pendingGitSyncCount: number; alarmMs: number | null };
    expect(status.pendingGitSyncCount).toBe(0);
  });
});
