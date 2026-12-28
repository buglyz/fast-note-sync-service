import {
  SERVER_BUILD_TIME,
  SERVER_GIT_TAG,
  SERVER_VERSION,
  type Env,
} from "../types/env";
import { BUILD_INFO, type BuildInfo } from "./build-info";

export const SERVER_REPO_URL = "https://github.com/buglyz/fast-note-sync-service";

export interface ServerVersionInfo {
  version: string;
  gitTag: string;
  buildTime: string;
  changelog: string;
  commitSha: string;
  commitShortSha: string;
  branch: string;
  commitUrl: string;
  deployId: string;
}

function normalizeIsoTimestamp(raw: string | undefined): string {
  const trimmed = (raw ?? "").trim();
  if (!trimmed) return "";
  const dt = new Date(trimmed);
  if (Number.isNaN(dt.getTime())) return trimmed;
  return dt.toISOString().replace(/\.\d{3}Z$/, "Z");
}

function sanitizeCommitSha(raw: string | undefined): string {
  const trimmed = (raw ?? "").trim();
  return /^[0-9a-f]{7,40}$/i.test(trimmed) ? trimmed.toLowerCase() : "";
}

/**
 * 解析当前 Worker 的真实运行版本信息：
 * 1. 优先使用 Cloudflare Workers Builds 构建期注入的 Git Commit SHA / Tag / 构建时间；
 * 2. 未注入 Commit 时（例如本地 wrangler deploy），回退到 Cloudflare version_metadata 的部署 ID 与上传时间；
 * 3. 本地开发/单测环境回退到基础版本号常量。
 */
export function resolveServerVersionInfo(
  env?: Pick<Env, "CF_VERSION_METADATA">,
  buildInfo: BuildInfo = BUILD_INFO
): ServerVersionInfo {
  const commitSha = sanitizeCommitSha(buildInfo.commitSha);
  const commitShortSha = commitSha ? commitSha.slice(0, 7) : "";
  const exactTag = (buildInfo.gitTag ?? "").trim();
  const branch = (buildInfo.branch ?? "").trim();

  const meta = env?.CF_VERSION_METADATA;
  const deployId = (meta?.id ?? "").trim();
  const deployTag = (meta?.tag ?? "").trim();
  const deployTime = normalizeIsoTimestamp(meta?.timestamp);

  const baseVersion = exactTag || SERVER_VERSION;
  let version = baseVersion;
  if (commitShortSha) {
    version = `${baseVersion} (${commitShortSha})`;
  } else if (deployTag) {
    version = `${baseVersion} (${deployTag})`;
  } else if (deployId) {
    version = `${baseVersion} (${deployId.slice(0, 8)})`;
  }

  const gitTag =
    exactTag ||
    commitShortSha ||
    deployTag ||
    (deployId ? deployId.slice(0, 8) : SERVER_GIT_TAG);

  const buildTime =
    deployTime ||
    normalizeIsoTimestamp(buildInfo.buildTime) ||
    SERVER_BUILD_TIME;

  const commitUrl = commitSha ? `${SERVER_REPO_URL}/commit/${commitSha}` : "";

  return {
    version,
    gitTag,
    buildTime,
    changelog: "Cloudflare Workers TypeScript edition",
    commitSha,
    commitShortSha,
    branch,
    commitUrl,
    deployId,
  };
}
