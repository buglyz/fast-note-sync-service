import { describe, it, expect, vi } from "vitest";
import { createApp } from "../src/index";
import { createMockEnv } from "./helpers/mock-cf";
import { buildConfigFromEnv, loadRuntimeConfig, type Env } from "../src/types/env";
import { UserService } from "../src/services/user-service";
import { NoteService } from "../src/services/note-service";
import { NoteEditService } from "../src/services/note-edit-service";
import { ShareService } from "../src/services/share-service";
import { matchConfigSyncRules } from "../src/lib/git-rules";
import { assertSafeExternalUrl, validateR2AccountId } from "../src/lib/security";

describe("批次一安全回归：密钥持久化、Web 防护、SSRF 与 ReDoS（H6 ~ H10 / L1）", () => {
  it("H7 + H8 + L1: 模板注入转义、附件私有缓存/XSS 沙箱、?token= 限定与 CORS 收紧", async () => {
    const { env } = createMockEnv();
    const app = createApp();
    const req = (path: string, init?: RequestInit) =>
      app.fetch(new Request(`https://sync.example.com${path}`, init), env);

    const u1 = (await (
      await req("/api/user/register", {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Client": "WebGui" },
        body: JSON.stringify({
          email: "web@example.com",
          username: "webadmin",
          password: "password123",
          confirmPassword: "password123",
        }),
      })
    ).json()) as { data: { uid: number; token: string } };
    const u1Headers = {
      Authorization: `Bearer ${u1.data.token}`,
      "Content-Type": "application/json",
      "X-Client": "WebGui",
    };

    // H7: injectApiUrl 转义 </script> 防止闭合脚本注入
    await req("/api/admin/config", {
      method: "POST",
      headers: u1Headers,
      body: JSON.stringify({ extApiUrl: "https://sync.example.com</script><script>alert(1)</script>" }),
    });
    const htmlEnv = {
      ...env,
      ASSETS: {
        async fetch() {
          return new Response("<html><body><div id='app'></div></body></html>");
        },
      },
    } as unknown as Env;
    const guiRes = await app.fetch(new Request("https://sync.example.com/webgui/"), htmlEnv);
    const guiHtml = await guiRes.text();
    expect(guiHtml).not.toContain("</script><script>alert(1)");
    expect(guiHtml).toContain("\\u003c/script\\u003e");

    // H7 + L1: 上传 SVG 附件，校验私有缓存头、CSP sandbox、Content-Disposition 与安全响应头
    const svgForm = new FormData();
    svgForm.append("vault", "VaultA");
    svgForm.append("path", "xss.svg");
    svgForm.append(
      "file",
      new File([new TextEncoder().encode("<svg onload=alert(1)/>")], "xss.svg", { type: "image/svg+xml" })
    );
    await req("/api/file", {
      method: "POST",
      headers: { Authorization: `Bearer ${u1.data.token}`, "X-Client": "WebGui" },
      body: svgForm,
    });

    const svgDownload = await req(`/api/file?vault=VaultA&path=xss.svg&token=${encodeURIComponent(u1.data.token)}`);
    expect(svgDownload.status).toBe(200);
    expect(svgDownload.headers.get("Cache-Control")).toContain("private");
    expect(svgDownload.headers.get("Cache-Control")).not.toContain("public");
    expect(svgDownload.headers.get("Vary")).toContain("Authorization");
    expect(svgDownload.headers.get("Content-Security-Policy")).toContain("sandbox");
    expect(svgDownload.headers.get("Content-Disposition")).toContain("attachment");
    expect(svgDownload.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(svgDownload.headers.get("Referrer-Policy")).toBe("no-referrer");

    // 普通 API 禁止 ?token= query 传递认证令牌
    const queryTokNotes = (await (
      await req(`/api/notes?vault=VaultA&token=${encodeURIComponent(u1.data.token)}`)
    ).json()) as { code: number };
    expect(queryTokNotes.code).toBe(307);

    // H8: 默认 CORS 不再反射 Origin + Allow-Credentials: true；白名单模式严格匹配
    const corsDefaultRes = await req("/api/health", { headers: { Origin: "https://evil.attacker" } });
    expect(corsDefaultRes.headers.get("Access-Control-Allow-Origin")).toBe("*");
    expect(corsDefaultRes.headers.get("Access-Control-Allow-Credentials")).toBeNull();

    const strictCorsEnv = { ...env, CORS_ALLOWED_ORIGINS: "https://trusted.app" } as Env;
    const corsBlocked = await app.fetch(
      new Request("https://sync.example.com/api/health", { headers: { Origin: "https://evil.attacker" } }),
      strictCorsEnv
    );
    expect(corsBlocked.headers.get("Access-Control-Allow-Origin")).toBeNull();
    expect(corsBlocked.headers.get("Vary")).toContain("Origin");

    const corsAllowed = await app.fetch(
      new Request("https://sync.example.com/api/health", { headers: { Origin: "https://trusted.app" } }),
      strictCorsEnv
    );
    expect(corsAllowed.headers.get("Access-Control-Allow-Origin")).toBe("https://trusted.app");
    expect(corsAllowed.headers.get("Access-Control-Allow-Credentials")).toBe("true");
  });

  it("H6 + H9 + H10: 未配密钥原子随机生成、SSRF/短链代理阻断、以及 ReDoS 防护", async () => {
    const { env } = createMockEnv();
    // H6: 未配置 AUTH_TOKEN_KEY / SHARE_TOKEN_KEY 时自动生成 64 位十六进制随机密钥并落库保持稳定
    const noSecretEnv: Env = { ...env, AUTH_TOKEN_KEY: "", SHARE_TOKEN_KEY: "" };
    const cfg1 = await loadRuntimeConfig(noSecretEnv);
    const cfg2 = await loadRuntimeConfig(noSecretEnv);
    expect(cfg1.security.authTokenKey).toMatch(/^[a-f0-9]{64}$/);
    expect(cfg1.security.shareTokenKey).toMatch(/^[a-f0-9]{64}$/);
    expect(cfg1.security.authTokenKey).not.toBe("fast-note-sync-Auth-Token");
    expect(cfg1.security.shareTokenKey).not.toBe("fns");
    expect(cfg1.security.authTokenKey).toBe(cfg2.security.authTokenKey);
    expect(cfg1.security.shareTokenKey).toBe(cfg2.security.shareTokenKey);

    // H9: SSRF 与 R2 Account ID 主机名注入阻断
    expect(() => assertSafeExternalUrl("http://127.0.0.1:8080/a", { allowHttp: true })).toThrow();
    expect(() => assertSafeExternalUrl("http://169.254.169.254/latest/meta-data", { allowHttp: true })).toThrow();
    expect(() => assertSafeExternalUrl("http://10.0.0.5/dav", { allowHttp: true })).toThrow();
    expect(() => assertSafeExternalUrl("http://[::1]/dav", { allowHttp: true })).toThrow();
    expect(() => assertSafeExternalUrl("http://[::ffff:127.0.0.1]/dav", { allowHttp: true })).toThrow();
    expect(() => assertSafeExternalUrl("https://localhost/api", { allowHttp: true })).toThrow();
    expect(() => assertSafeExternalUrl("file:///etc/passwd", { allowHttp: true })).toThrow();
    expect(() => assertSafeExternalUrl("https://user:pass@example.com/dav", { allowHttp: true })).toThrow();
    expect(assertSafeExternalUrl("https://s3.us-east-1.amazonaws.com/bucket", { allowHttp: true }).hostname).toBe(
      "s3.us-east-1.amazonaws.com"
    );
    expect(validateR2AccountId("abc123def456")).toBe(true);
    expect(validateR2AccountId("evil.com#@")).toBe(false);
    expect(validateR2AccountId("127.0.0.1/path")).toBe(false);

    // H9: 短链禁止代签任意外部 URL
    const config = buildConfigFromEnv(env);
    const reg = await new UserService(env, config).register(
      { email: "sl@example.com", username: "sluser", password: "password123", confirmPassword: "password123" },
      { clientType: "webgui", ip: "127.0.0.1", userAgent: "UA" }
    );
    await new NoteService(env, config).modifyOrCreate(
      reg.uid,
      { vault: "V1", path: "n.md", content: "hello" },
      false
    );
    const shareSvc = new ShareService(env, config);
    await shareSvc.create(reg.uid, { vault: "V1", path: "n.md" });
    await expect(
      shareSvc.createShortLink(
        reg.uid,
        { vault: "V1", path: "n.md", url: "https://phishing.evil/login" },
        "https://sync.example.com"
      )
    ).rejects.toThrow();

    // H10: NoteEditService.replace 拦截嵌套量词 ReDoS，同时放行合法带捕获组正则
    const editSvc = new NoteEditService(env, config);
    await expect(
      editSvc.replace(reg.uid, {
        vault: "V1",
        path: "n.md",
        find: "(a+)+$",
        replace: "x",
        regex: true,
      })
    ).rejects.toMatchObject({ code: 443 });

    const okReplace = await editSvc.replace(reg.uid, {
      vault: "V1",
      path: "n.md",
      find: "(he)(llo)",
      replace: "$2-$1",
      regex: true,
      all: true,
    });
    expect(okReplace.matchCount).toBe(1);
    expect(okReplace.note.content).toBe("llo-he");

    // H10: git-rules 线性 glob 匹配器面对恶意多 ** 瞬间完成
    const t0 = Date.now();
    const evilRule = ".obsidian/" + "**/".repeat(25) + "target.json";
    const evilPath = ".obsidian/" + "a/".repeat(40) + "miss.json";
    expect(matchConfigSyncRules(evilPath, [evilRule])).toBe(false);
    expect(Date.now() - t0).toBeLessThan(100);
  });

  it("Workers 全局作用域约束：导入入口与 env 模块时不调用 crypto 随机 API，请求阶段再惰性生成", async () => {
    vi.resetModules();
    const getRandomValuesSpy = vi.spyOn(crypto, "getRandomValues");
    const randomUUIDSpy = vi.spyOn(crypto, "randomUUID");
    try {
      const envMod = await import("../src/types/env");
      await import("../src/index");
      expect(getRandomValuesSpy).not.toHaveBeenCalled();
      expect(randomUUIDSpy).not.toHaveBeenCalled();

      const { env } = createMockEnv();
      const noSecretEnv: Env = { ...env, AUTH_TOKEN_KEY: "", SHARE_TOKEN_KEY: "" };
      const cfgA = envMod.buildConfigFromEnv(noSecretEnv);
      const cfgB = envMod.buildConfigFromEnv(noSecretEnv);
      expect(cfgA.security.authTokenKey).toMatch(/^[a-f0-9]{64}$/);
      expect(cfgA.security.shareTokenKey).toMatch(/^[a-f0-9]{64}$/);
      expect(cfgA.security.authTokenKey).toBe(cfgB.security.authTokenKey);
      expect(cfgA.security.shareTokenKey).toBe(cfgB.security.shareTokenKey);
      expect(getRandomValuesSpy).toHaveBeenCalledTimes(2);
    } finally {
      getRandomValuesSpy.mockRestore();
      randomUUIDSpy.mockRestore();
    }
  });
});
