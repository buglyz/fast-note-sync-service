import { execSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_OUT_PATH = path.resolve(__dirname, "../src/lib/build-info.ts");

function runGit(args) {
  try {
    return execSync(`git ${args}`, {
      stdio: ["ignore", "pipe", "ignore"],
      encoding: "utf8",
    }).trim();
  } catch {
    return "";
  }
}

function parseOutPath(argv) {
  const idx = argv.indexOf("--out");
  if (idx !== -1 && argv[idx + 1]) {
    return path.resolve(argv[idx + 1]);
  }
  return DEFAULT_OUT_PATH;
}

function sanitizeCommitSha(raw) {
  const val = String(raw || "").trim();
  return /^[0-9a-f]{7,40}$/i.test(val) ? val.toLowerCase() : "";
}

function main() {
  const isWorkersCi =
    process.env.WORKERS_CI === "1" ||
    Boolean((process.env.WORKERS_CI_COMMIT_SHA || "").trim()) ||
    process.env.FORCE_GEN_BUILD_INFO === "1";

  // 本地开发（如 wrangler dev）不改写受 Git 跟踪的 build-info.ts，避免污染工作区或触发热重载循环
  if (!isWorkersCi) {
    return;
  }

  const outPath = parseOutPath(process.argv.slice(2));
  const commitSha =
    sanitizeCommitSha(process.env.WORKERS_CI_COMMIT_SHA) ||
    sanitizeCommitSha(runGit("rev-parse HEAD"));
  const rawBranch = (process.env.WORKERS_CI_BRANCH || "").trim() || runGit("rev-parse --abbrev-ref HEAD");
  const branch = rawBranch === "HEAD" ? "" : rawBranch;
  const gitTag = runGit("describe --tags --exact-match HEAD");
  const buildTime = new Date().toISOString().replace(/\.\d{3}Z$/, "Z");

  const nextContent =
    `/** 构建时自动注入的 Git/CI 元数据（本地开发默认留空，Cloudflare Workers Builds 自动填充） */\n` +
    `export interface BuildInfo {\n` +
    `  commitSha: string;\n` +
    `  branch: string;\n` +
    `  gitTag: string;\n` +
    `  buildTime: string;\n` +
    `}\n\n` +
    `export const BUILD_INFO: BuildInfo = {\n` +
    `  commitSha: ${JSON.stringify(commitSha)},\n` +
    `  branch: ${JSON.stringify(branch)},\n` +
    `  gitTag: ${JSON.stringify(gitTag)},\n` +
    `  buildTime: ${JSON.stringify(buildTime)},\n` +
    `};\n`;

  const existing = fs.existsSync(outPath) ? fs.readFileSync(outPath, "utf8") : "";
  if (existing !== nextContent) {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    fs.writeFileSync(outPath, nextContent, "utf8");
  }
}

main();
