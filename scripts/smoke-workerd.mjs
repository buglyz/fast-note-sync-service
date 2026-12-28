import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const WRANGLER_BIN = path.resolve(__dirname, "../node_modules/wrangler/bin/wrangler.js");

const PORT = Number(process.env.SMOKE_PORT || "18791");
const BASE_URL = `http://127.0.0.1:${PORT}`;
const STARTUP_TIMEOUT_MS = 30_000;
const IS_WIN = process.platform === "win32";

function runWranglerSync(args) {
  const res = spawnSync(process.execPath, [WRANGLER_BIN, ...args], {
    stdio: ["ignore", "inherit", "inherit"],
    env: { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "true" },
  });
  if (res.status !== 0) {
    throw new Error(`Command failed (${res.status}): wrangler ${args.join(" ")}`);
  }
}

function killTree(child) {
  if (!child || child.exitCode !== null || !child.pid) return;
  if (IS_WIN) {
    spawnSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  } else {
    try {
      process.kill(-child.pid, "SIGTERM");
    } catch {
      try {
        child.kill("SIGTERM");
      } catch {
        // ignore
      }
    }
  }
}

async function waitForHealth(child, logs) {
  const deadline = Date.now() + STARTUP_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(
        `wrangler dev exited early with code ${child.exitCode}\n--- logs ---\n${logs.join("")}`
      );
    }
    try {
      const res = await fetch(`${BASE_URL}/api/health`, { signal: AbortSignal.timeout(1500) });
      if (res.ok) {
        return res;
      }
    } catch {
      // server not ready yet
    }
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error(`Timed out waiting for workerd on ${BASE_URL}\n--- logs ---\n${logs.join("")}`);
}

async function main() {
  const persistDir = fs.mkdtempSync(path.join(os.tmpdir(), "fns-workerd-smoke-"));
  let child = null;
  const logs = [];

  try {
    console.log(`[smoke] Applying D1 migrations in ${persistDir}...`);
    runWranglerSync([
      "d1",
      "migrations",
      "apply",
      "fast-note-sync-db",
      "--local",
      "--persist-to",
      persistDir,
    ]);

    console.log(`[smoke] Starting workerd on ${BASE_URL}...`);
    child = spawn(
      process.execPath,
      [
        WRANGLER_BIN,
        "dev",
        "--local",
        "--ip",
        "127.0.0.1",
        "--port",
        String(PORT),
        "--persist-to",
        persistDir,
      ],
      {
        detached: !IS_WIN,
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, WRANGLER_SEND_METRICS: "false", CI: "true" },
      }
    );

    child.stdout?.on("data", (chunk) => logs.push(String(chunk)));
    child.stderr?.on("data", (chunk) => logs.push(String(chunk)));

    const healthRes = await waitForHealth(child, logs);
    const healthJson = await healthRes.json();
    if (healthJson.code !== 1 || healthJson.data?.status !== "ok") {
      throw new Error(`Unexpected /api/health payload: ${JSON.stringify(healthJson)}`);
    }
    console.log(`[smoke] /api/health OK: ${JSON.stringify(healthJson.data)}`);

    const verRes = await fetch(`${BASE_URL}/api/version`, { signal: AbortSignal.timeout(3000) });
    if (!verRes.ok) {
      throw new Error(`/api/version returned HTTP ${verRes.status}`);
    }
    const appVerHeader = verRes.headers.get("X-App-Version");
    const verJson = await verRes.json();
    if (verJson.code !== 1 || !verJson.data?.version || !appVerHeader) {
      throw new Error(`Unexpected /api/version payload: ${JSON.stringify(verJson)}`);
    }
    console.log(
      `[smoke] /api/version OK: version=${verJson.data.version}, buildTime=${verJson.data.buildTime}`
    );

    const webRes = await fetch(`${BASE_URL}/webgui/`, { signal: AbortSignal.timeout(3000) });
    const webHtml = await webRes.text();
    if (!webRes.ok || !webHtml.includes("API_URL")) {
      throw new Error(`/webgui/ check failed: HTTP ${webRes.status}`);
    }
    console.log("[smoke] /webgui/ HTML check OK");
  } finally {
    killTree(child);
    await new Promise((r) => setTimeout(r, 300));
    fs.rmSync(persistDir, { recursive: true, force: true });
  }
}

main().catch((err) => {
  console.error("[smoke] FAILED:", err);
  process.exit(1);
});
