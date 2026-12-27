import { describe, it, expect, vi } from "vitest";
import { createMockEnv } from "./helpers/mock-cf";
import { buildConfigFromEnv } from "../src/types/env";
import { UserService } from "../src/services/user-service";
import { VaultService } from "../src/services/vault-service";
import { GitSyncService } from "../src/services/git-sync-service";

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
});
