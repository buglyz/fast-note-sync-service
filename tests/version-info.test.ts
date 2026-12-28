import { describe, it, expect } from "vitest";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../src/index";
import { resolveServerVersionInfo, SERVER_REPO_URL } from "../src/lib/version";
import { SERVER_BUILD_TIME, SERVER_GIT_TAG, SERVER_VERSION, type Env } from "../src/types/env";
import { createMockEnv } from "./helpers/mock-cf";

describe("动态版本信息解析与构建注入", () => {
  it("优先展示 Workers Builds 注入的 Git Commit 短哈希、链接与部署时间", () => {
    const sha = "a29b4392980c3be329347b48ba4309bd7f57e49b";
    const info = resolveServerVersionInfo(
      {
        CF_VERSION_METADATA: {
          id: "d698caa3-9af3-4d10-a3e3-8bdfd06da7d0",
          tag: "",
          timestamp: "2026-12-28T10:15:30.123Z",
        },
      },
      {
        commitSha: sha,
        branch: "main",
        gitTag: "",
        buildTime: "2026-12-28T10:15:00Z",
      }
    );

    expect(info.version).toBe(`${SERVER_VERSION} (a29b439)`);
    expect(info.gitTag).toBe("a29b439");
    expect(info.commitSha).toBe(sha);
    expect(info.commitShortSha).toBe("a29b439");
    expect(info.branch).toBe("main");
    expect(info.commitUrl).toBe(`${SERVER_REPO_URL}/commit/${sha}`);
    expect(info.buildTime).toBe("2026-12-28T10:15:30Z");
    expect(info.deployId).toBe("d698caa3-9af3-4d10-a3e3-8bdfd06da7d0");
  });

  it("存在精确 Git Tag 时使用 Tag + 短哈希，并在无 CI 注入时回退到 CF_VERSION_METADATA", () => {
    const tagged = resolveServerVersionInfo(undefined, {
      commitSha: "dc89af3f0c06376ac1d77e228fa8353b66516fca",
      branch: "main",
      gitTag: "v2.6.0-cf",
      buildTime: "2026-12-28T11:00:00Z",
    });
    expect(tagged.version).toBe("v2.6.0-cf (dc89af3)");
    expect(tagged.gitTag).toBe("v2.6.0-cf");
    expect(tagged.buildTime).toBe("2026-12-28T11:00:00Z");

    const metaOnly = resolveServerVersionInfo(
      {
        CF_VERSION_METADATA: {
          id: "119b8f85-052f-45f5-94c0-373fcd4caee6",
          tag: "",
          timestamp: "2026-12-28T12:34:56.789Z",
        },
      },
      { commitSha: "", branch: "", gitTag: "", buildTime: "" }
    );
    expect(metaOnly.version).toBe(`${SERVER_VERSION} (119b8f85)`);
    expect(metaOnly.gitTag).toBe("119b8f85");
    expect(metaOnly.buildTime).toBe("2026-12-28T12:34:56Z");
    expect(metaOnly.commitUrl).toBe("");

    const localFallback = resolveServerVersionInfo(undefined, {
      commitSha: "",
      branch: "",
      gitTag: "",
      buildTime: "",
    });
    expect(localFallback.version).toBe(SERVER_VERSION);
    expect(localFallback.gitTag).toBe(SERVER_GIT_TAG);
    expect(localFallback.buildTime).toBe(SERVER_BUILD_TIME);
  });

  it("GET /api/version 与响应头 X-App-Version 自动透出 CF_VERSION_METADATA 动态版本", async () => {
    const { env } = createMockEnv();
    const versionedEnv: Env = {
      ...env,
      CF_VERSION_METADATA: {
        id: "abcdef12-3456-7890-abcd-ef1234567890",
        tag: "",
        timestamp: "2026-12-28T18:20:00.000Z",
      },
    };
    const app = createApp();
    const res = await app.fetch(new Request("https://sync.example.com/api/version"), versionedEnv);
    expect(res.status).toBe(200);
    expect(res.headers.get("X-App-Version")).toBe(`${SERVER_VERSION} (abcdef12)`);
    const body = (await res.json()) as {
      code: number;
      data: { version: string; buildTime: string; deployId: string };
    };
    expect(body.code).toBe(1);
    expect(body.data.version).toBe(`${SERVER_VERSION} (abcdef12)`);
    expect(body.data.buildTime).toBe("2026-12-28T18:20:00Z");
    expect(body.data.deployId).toBe("abcdef12-3456-7890-abcd-ef1234567890");
  });

  it("gen-build-info 脚本在本地默认不改写，在 WORKERS_CI 模式下正确生成 build-info.ts", () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "fns-build-info-"));
    const outFile = path.join(tmpDir, "build-info.ts");
    try {
      // 本地非 CI 模式不写入文件
      execFileSync(process.execPath, ["scripts/gen-build-info.mjs", "--out", outFile], {
        env: { ...process.env, WORKERS_CI: "", WORKERS_CI_COMMIT_SHA: "", FORCE_GEN_BUILD_INFO: "" },
      });
      expect(fs.existsSync(outFile)).toBe(false);

      // 模拟 Cloudflare Workers Builds 环境变量
      const sha = "a29b4392980c3be329347b48ba4309bd7f57e49b";
      execFileSync(process.execPath, ["scripts/gen-build-info.mjs", "--out", outFile], {
        env: {
          ...process.env,
          WORKERS_CI: "1",
          WORKERS_CI_COMMIT_SHA: sha,
          WORKERS_CI_BRANCH: "main",
        },
      });
      const generated = fs.readFileSync(outFile, "utf8");
      expect(generated).toContain(`commitSha: "${sha}"`);
      expect(generated).toContain(`branch: "main"`);
      expect(generated).toMatch(/buildTime: "\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z"/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
