import { describe, it, expect, vi } from "vitest";
import { createMockEnv } from "./helpers/mock-cf";
import { buildConfigFromEnv } from "../src/types/env";
import { UserService } from "../src/services/user-service";
import { NoteService } from "../src/services/note-service";
import { StorageService } from "../src/services/storage-service";
import { BackupService } from "../src/services/backup-service";
import { GitSyncService } from "../src/services/git-sync-service";

describe("批次二可靠性回归：备份打包与 Git 同步一致性及并发锁（H13 / H14）", () => {
  it("备份拒收加密模式/全禁用不报成功/多目标单次打包；Git 同步清理远端已删文件与并发锁", async () => {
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
});
