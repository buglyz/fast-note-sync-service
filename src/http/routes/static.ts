import { Hono } from "hono";
import type { Env } from "../../types/env";
import { encodeHash32 } from "../../lib/hash";
import { getFileExt } from "../../lib/path";
import { buildSafeAttachmentHeaders, escapeScriptJson } from "../../lib/security";
import { FileService } from "../../services/file-service";
import type { AppVariables } from "../context";

function injectApiUrl(html: string, apiUrl: string): string {
  const script = apiUrl
    ? `<script>localStorage.setItem('API_URL', ${escapeScriptJson(apiUrl)});</script>`
    : "<script>localStorage.removeItem('API_URL');</script>";
  if (html.includes("</body>")) {
    return html.replace("</body>", `${script}</body>`);
  }
  return html + script;
}

async function fetchStaticHtml(env: Env, reqUrl: string, assetPath: string): Promise<string | null> {
  if (!env.ASSETS) return null;
  const target = new URL(assetPath, reqUrl);
  const res = await env.ASSETS.fetch(new Request(target.toString()));
  if (!res.ok) return null;
  return res.text();
}

export function createStaticRoutes(): Hono<{ Bindings: Env; Variables: AppVariables }> {
  const router = new Hono<{ Bindings: Env; Variables: AppVariables }>();

  router.get("/", (c) => c.redirect("/webgui/", 302));

  router.get("/webgui", (c) => c.redirect("/webgui/", 302));

  router.get("/webgui/*", async (c) => {
    const html = await fetchStaticHtml(c.env, c.req.url, "/index.html");
    if (!html) return c.text("WebGUI assets not found", 404);
    const out = injectApiUrl(html, c.get("config").server.extApiUrl);
    return c.html(out, 200);
  });

  router.get("/share/:side/:token", async (c) => {
    const html = await fetchStaticHtml(c.env, c.req.url, "/share.html");
    if (!html) return c.text("Share page assets not found", 404);
    const out = injectApiUrl(html, c.get("config").server.extApiUrl);
    return c.html(out, 200);
  });

  // 附件白名单静态访问入口（复刻 internal/routers/router_static.go /attachments/:uid/:vault/*）
  router.get("/attachments/:uid/:vault/*", async (c) => {
    const cfg = c.get("config").attachmentStatic;
    if (!cfg.isEnable || cfg.allowedTypes.length === 0) {
      return c.text("Not Found", 404);
    }

    const uidStr = c.req.param("uid");
    const uid = Number.parseInt(uidStr, 10);
    if (!Number.isFinite(uid) || uid <= 0) return c.text("Not Found", 404);

    const urlPath = new URL(c.req.url).pathname;
    // 基于原始 URL 路径分段切片，避免中文/空格 Vault 名经解码后长度错位
    const rawParts = urlPath.split("/");
    // ["", "attachments", rawUid, rawVault, ...rest]
    if (rawParts.length < 5) return c.text("Not Found", 404);
    let vault = "";
    let filePath = "";
    try {
      vault = decodeURIComponent(rawParts[3]);
      filePath = decodeURIComponent(rawParts.slice(4).join("/")).replace(/^\/+/, "");
    } catch {
      return c.text("Bad Request", 400);
    }
    if (!vault || !filePath) return c.text("Not Found", 404);

    const allowedVaults = cfg.allowedVaults[uidStr] ?? [];
    if (!allowedVaults.includes(vault)) return c.text("Not Found", 404);

    const ext = getFileExt(filePath);
    if (!cfg.allowedTypes.map((t) => t.toLowerCase()).includes(ext)) {
      return c.text("Not Found", 404);
    }

    try {
      const info = await new FileService(c.env, c.get("config")).getContentInfo(uid, {
        vault,
        path: filePath,
        pathHash: encodeHash32(filePath),
      });
      const obj = await c.env.BUCKET.get(info.r2Key);
      if (!obj) return c.text("Not Found", 404);

      const headers = buildSafeAttachmentHeaders({
        contentType: info.contentType,
        filePath,
        etag: info.etag,
        cacheControl: "public, s-maxage=31536000, max-age=31536000, must-revalidate",
      });
      return new Response(obj.body, { status: 200, headers });
    } catch {
      return c.text("Not Found", 404);
    }
  });

  // 其他静态资源（/assets/*, /static/*）透传给 Cloudflare Workers Static Assets
  router.get("*", async (c) => {
    if (c.env.ASSETS) {
      const res = await c.env.ASSETS.fetch(c.req.raw);
      if (res.status !== 404) return res;
    }
    return c.json({ code: 304, status: false, message: "Not Found API" }, 404);
  });

  return router;
}
