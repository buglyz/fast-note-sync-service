import type { AppConfig, Env } from "../types/env";
import { Codes } from "../lib/code";
import { encodeBasicAuth, utf8ToBase64 } from "../lib/encoding";
import {
  matchConfigSyncRules,
  normalizeSettingGitPath,
  sanitizeGitRepoPath,
} from "../lib/git-rules";
import { assertSafeExternalUrl, fetchWithTimeout } from "../lib/security";
import { formatTimex, nowTimex } from "../lib/time";
import { VaultService } from "./vault-service";
import { normalizePager, type ListResult } from "./types";

const GIT_SYNC_LOCK_STALE_MS = 10 * 60 * 1000;
const GIT_PROTECTED_ROOT_FILES = new Set([
  "readme.md",
  "license",
  "license.md",
  ".gitignore",
  ".gitattributes",
  ".gitkeep",
]);

function isProtectedRepoPath(repoPath: string): boolean {
  const lower = repoPath.toLowerCase();
  if (lower.startsWith(".github/")) return true;
  if (!lower.includes("/") && GIT_PROTECTED_ROOT_FILES.has(lower)) return true;
  return false;
}

interface GitSyncConfigRow {
  id: number;
  uid: number;
  vault_id: number;
  repo_url: string;
  username: string;
  password: string;
  branch: string;
  is_enabled: number;
  delay: number;
  retention_days: number;
  last_sync_time: string | null;
  last_status: number;
  last_message: string;
  include_config: number;
  config_sync_rules: string;
  created_at: string | null;
  updated_at: string | null;
}

export interface GitSyncConfigDTO {
  id: number;
  uid: number;
  vault: string;
  repoUrl: string;
  username: string;
  password: string;
  branch: string;
  isEnabled: boolean;
  delay: number;
  retentionDays: number;
  lastSyncTime: string | null;
  lastStatus: number;
  lastMessage: string;
  includeConfig: boolean;
  configSyncRules: string[];
  createdAt: string | null;
  updatedAt: string | null;
}

export interface GitSyncHistoryDTO {
  id: number;
  configId: number;
  startTime: string | null;
  endTime: string | null;
  status: number;
  message: string;
  createdAt: string | null;
}

function parseGitHubRepo(repoUrl: string): { owner: string; repo: string } | null {
  const m = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?\/?$/i.exec(
    repoUrl.trim()
  );
  if (!m) return null;
  const owner = m[1];
  const repo = m[2].replace(/\.git$/i, "");
  if (!owner || !repo || owner === "." || owner === ".." || repo === "." || repo === "..") {
    return null;
  }
  return { owner, repo };
}

function encodeRepoPath(repoPath: string): string {
  return repoPath.split("/").map(encodeURIComponent).join("/");
}

async function readGitHubError(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { message?: string };
    if (body?.message) return `${res.status}: ${body.message}`;
  } catch {
    // 非 JSON 响应忽略
  }
  return String(res.status);
}

/**
 * Git 同步服务（Cloudflare Workers 适配：支持 GitHub REST API 原生提交推送与通用 HTTP Git 仓库连通性校验）
 */
export class GitSyncService {
  private readonly vaultSvc: VaultService;

  constructor(
    private readonly env: Env,
    private readonly config: AppConfig
  ) {
    this.vaultSvc = new VaultService(env);
  }

  private rowToConfigDTO(r: GitSyncConfigRow, vaultName: string): GitSyncConfigDTO {
    let rules: string[] = [];
    try {
      const p = JSON.parse(r.config_sync_rules || "[]");
      if (Array.isArray(p)) rules = p.map(String);
    } catch {
      rules = [];
    }
    return {
      id: r.id,
      uid: r.uid,
      vault: vaultName,
      repoUrl: r.repo_url,
      username: r.username,
      password: r.password,
      branch: r.branch || "main",
      isEnabled: r.is_enabled === 1,
      delay: r.delay,
      retentionDays: r.retention_days,
      lastSyncTime: formatTimex(r.last_sync_time),
      lastStatus: r.last_status,
      lastMessage: r.last_message,
      includeConfig: r.include_config === 1,
      configSyncRules: rules,
      createdAt: formatTimex(r.created_at),
      updatedAt: formatTimex(r.updated_at),
    };
  }

  async getConfigs(uid: number): Promise<GitSyncConfigDTO[]> {
    const rows = await this.env.DB.prepare(
      "SELECT * FROM git_sync_config WHERE uid = ? ORDER BY id DESC"
    )
      .bind(uid)
      .all<GitSyncConfigRow>();
    const vaults = await this.vaultSvc.list(uid);
    const vMap = new Map(vaults.map((v) => [v.id, v.vault]));

    return (rows.results ?? []).map((r) => this.rowToConfigDTO(r, vMap.get(r.vault_id) ?? ""));
  }

  async updateConfig(
    uid: number,
    params: {
      id?: number;
      vault: string;
      repoUrl: string;
      username?: string;
      password?: string;
      branch?: string;
      isEnabled?: boolean;
      delay?: number;
      retentionDays?: number;
      includeConfig?: boolean;
      configSyncRules?: string[];
    }
  ): Promise<GitSyncConfigDTO> {
    const vaultId = await this.vaultSvc.mustGetId(uid, params.vault);
    const now = nowTimex();
    const rulesJson = JSON.stringify(params.configSyncRules ?? []);

    if (params.id && params.id > 0) {
      const existing = await this.env.DB.prepare(
        "SELECT id FROM git_sync_config WHERE id = ? AND uid = ?"
      )
        .bind(params.id, uid)
        .first<{ id: number }>();
      if (!existing) throw Codes.ErrorGitSyncNotFound;

      await this.env.DB.prepare(
        `UPDATE git_sync_config
         SET vault_id = ?, repo_url = ?, username = ?, password = ?, branch = ?, is_enabled = ?,
             delay = ?, retention_days = ?, include_config = ?, config_sync_rules = ?, updated_at = ?
         WHERE id = ? AND uid = ?`
      )
        .bind(
          vaultId,
          params.repoUrl,
          params.username ?? "",
          params.password ?? "",
          params.branch || "main",
          params.isEnabled ? 1 : 0,
          params.delay ?? 0,
          params.retentionDays ?? 7,
          params.includeConfig ? 1 : 0,
          rulesJson,
          now,
          params.id,
          uid
        )
        .run();

      const updatedRow = (await this.env.DB.prepare(
        "SELECT * FROM git_sync_config WHERE id = ? AND uid = ?"
      )
        .bind(params.id, uid)
        .first<GitSyncConfigRow>())!;
      return this.rowToConfigDTO(updatedRow, params.vault);
    }

    const res = await this.env.DB.prepare(
      `INSERT INTO git_sync_config
        (uid, vault_id, repo_url, username, password, branch, is_enabled, delay, retention_days,
         last_status, last_message, include_config, config_sync_rules, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, '', ?, ?, ?, ?)`
    )
      .bind(
        uid,
        vaultId,
        params.repoUrl,
        params.username ?? "",
        params.password ?? "",
        params.branch || "main",
        params.isEnabled ? 1 : 0,
        params.delay ?? 0,
        params.retentionDays ?? 7,
        params.includeConfig ? 1 : 0,
        rulesJson,
        now,
        now
      )
      .run();

    const newId = Number(res.meta?.last_row_id ?? 0);
    const createdRow = (await this.env.DB.prepare(
      "SELECT * FROM git_sync_config WHERE id = ? AND uid = ?"
    )
      .bind(newId, uid)
      .first<GitSyncConfigRow>())!;
    return this.rowToConfigDTO(createdRow, params.vault);
  }

  async deleteConfig(uid: number, id: number): Promise<void> {
    await this.env.DB.batch([
      this.env.DB.prepare("DELETE FROM git_sync_history WHERE config_id = ? AND uid = ?").bind(id, uid),
      this.env.DB.prepare("DELETE FROM git_sync_config WHERE id = ? AND uid = ?").bind(id, uid),
    ]);
  }

  async validate(params: { repoUrl: string; username?: string; password?: string; branch?: string }): Promise<void> {
    const base = params.repoUrl.trim().replace(/\/+$/, "");
    const rawUrl = `${base.endsWith(".git") ? base : `${base}.git`}/info/refs?service=git-receive-pack`;
    const safeUrl = assertSafeExternalUrl(rawUrl, { allowHttp: true, fieldName: "repoUrl" });
    const headers: Record<string, string> = { "User-Agent": "fast-note-sync-cf" };
    if (params.username || params.password) {
      const user = params.username || "x-access-token";
      headers.Authorization = encodeBasicAuth(user, params.password ?? "");
    }
    const resp = await fetchWithTimeout(safeUrl.toString(), {
      headers,
      timeoutMs: 15_000,
      blockRedirects: true,
    });
    if (!resp.ok) {
      throw Codes.ErrorGitSyncValidateFailed.withDetails(`Git HTTP check failed with ${resp.status}`);
    }
  }

  /** 将 Vault 笔记推送到远端 GitHub 仓库（Workers 无本地 git CLI，采用 GitHub Git Data API 原子树提交） */
  async execute(uid: number, configId: number): Promise<void> {
    const cfg = await this.env.DB.prepare(
      "SELECT * FROM git_sync_config WHERE id = ? AND uid = ?"
    )
      .bind(configId, uid)
      .first<GitSyncConfigRow>();
    if (!cfg) throw Codes.ErrorGitSyncNotFound;

    const nowMs = Date.now();
    const startTime = formatTimex(nowMs)!;
    const staleBefore = formatTimex(nowMs - GIT_SYNC_LOCK_STALE_MS)!;
    // 并发防重入互斥锁（条件 UPDATE，避免手动触发与 alarm 并发引发 GitHub 422 冲突）
    const lockRes = await this.env.DB.prepare(
      `UPDATE git_sync_config
       SET last_status = 1, updated_at = ?
       WHERE id = ? AND uid = ? AND (last_status != 1 OR updated_at IS NULL OR updated_at < ?)`
    )
      .bind(startTime, cfg.id, uid, staleBefore)
      .run();
    if ((lockRes.meta?.changes ?? 0) === 0) {
      throw Codes.ErrorGitSyncTaskRunning;
    }

    try {
      const gh = parseGitHubRepo(cfg.repo_url);
      if (!gh) {
        throw new Error(
          "Cloudflare Workers Git sync currently supports GitHub HTTPS repositories (https://github.com/owner/repo) with Personal Access Token"
        );
      }

      const branch = cfg.branch || "main";
      const token = (cfg.password || cfg.username || "").trim();
      if (!token) {
        throw new Error("GitHub Personal Access Token is required in password/token field");
      }

      const headers = {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "fast-note-sync-cf",
        "Content-Type": "application/json",
      };
      const apiBase = `https://api.github.com/repos/${gh.owner}/${gh.repo}`;
      const gitAuthor = {
        name: this.config.app.gitName || "FastNoteSync",
        email: this.config.app.gitEmail || "sync@fastnotesync.local",
      };

      // 1. 收集全部有效笔记与命中 configSyncRules 的配置并做路径安全校验，同时收集软删除记录以清理远端僵尸文件
      const [notes, deletedNotes] = await Promise.all([
        this.env.DB.prepare(
          "SELECT path, content FROM note WHERE uid = ? AND vault_id = ? AND action != 'delete'"
        )
          .bind(uid, cfg.vault_id)
          .all<{ path: string; content: string }>(),
        this.env.DB.prepare(
          "SELECT path FROM note WHERE uid = ? AND vault_id = ? AND action = 'delete'"
        )
          .bind(uid, cfg.vault_id)
          .all<{ path: string }>(),
      ]);

      const entryMap = new Map<string, string>();
      for (const n of notes.results ?? []) {
        const cleanPath = sanitizeGitRepoPath(n.path);
        if (cleanPath) entryMap.set(cleanPath, n.content);
      }

      const deletedNotePaths = new Set<string>();
      for (const dn of deletedNotes.results ?? []) {
        const cleanPath = sanitizeGitRepoPath(dn.path);
        if (cleanPath && !entryMap.has(cleanPath)) {
          deletedNotePaths.add(cleanPath);
        }
      }

      let rules: string[] = [];
      const deletedSettingPaths = new Set<string>();
      if (cfg.include_config === 1) {
        try {
          const parsed = JSON.parse(cfg.config_sync_rules || "[]");
          if (Array.isArray(parsed)) rules = parsed.map(String);
        } catch {
          rules = [];
        }

        if (rules.length > 0) {
          const [settings, deletedSettings] = await Promise.all([
            this.env.DB.prepare(
              "SELECT path, content FROM setting WHERE uid = ? AND vault_id = ? AND action != 'delete'"
            )
              .bind(uid, cfg.vault_id)
              .all<{ path: string; content: string }>(),
            this.env.DB.prepare(
              "SELECT path FROM setting WHERE uid = ? AND vault_id = ? AND action = 'delete'"
            )
              .bind(uid, cfg.vault_id)
              .all<{ path: string }>(),
          ]);
          for (const s of settings.results ?? []) {
            const cleanPath = normalizeSettingGitPath(s.path);
            if (cleanPath && matchConfigSyncRules(cleanPath, rules)) {
              entryMap.set(cleanPath, s.content);
            }
          }
          for (const ds of deletedSettings.results ?? []) {
            const cleanPath = normalizeSettingGitPath(ds.path);
            if (cleanPath && !entryMap.has(cleanPath) && matchConfigSyncRules(cleanPath, rules)) {
              deletedSettingPaths.add(cleanPath);
            }
          }
        }
      }

      type GitTreeEntry =
        | { path: string; mode: "100644"; type: "blob"; content: string }
        | { path: string; mode: "100644"; type: "blob"; sha: null };

      const allEntries: { path: string; mode: "100644"; type: "blob"; content: string }[] =
        Array.from(entryMap.entries()).map(([p, content]) => ({
          path: p,
          mode: "100644",
          type: "blob",
          content,
        }));
      if (allEntries.length === 0) {
        allEntries.push({ path: ".gitkeep", mode: "100644", type: "blob", content: "" });
      }

      const commitTime = nowTimex();
      const initEmptyRepo = async (): Promise<{
        parentSha: string;
        baseTreeSha: string;
        remainingEntries: typeof allEntries;
      }> => {
        const first = allEntries[0];
        const putRes = await fetchWithTimeout(`${apiBase}/contents/${encodeRepoPath(first.path)}`, {
          method: "PUT",
          headers,
          body: JSON.stringify({
            message: `chore: fast-note-sync initial commit (${commitTime})`,
            content: utf8ToBase64(first.content),
            branch,
            author: gitAuthor,
            committer: gitAuthor,
          }),
          timeoutMs: 20_000,
        });
        if (!putRes.ok) {
          throw new Error(`Failed to initialize empty repository (${await readGitHubError(putRes)})`);
        }
        const putJson = (await putRes.json()) as {
          commit: { sha: string; tree?: { sha: string } };
        };
        let baseTreeSha = putJson.commit.tree?.sha ?? "";
        if (!baseTreeSha) {
          const cRes = await fetchWithTimeout(`${apiBase}/git/commits/${putJson.commit.sha}`, {
            headers,
            timeoutMs: 20_000,
          });
          if (!cRes.ok) {
            throw new Error(`Failed to fetch initial commit (${await readGitHubError(cRes)})`);
          }
          const cJson = (await cRes.json()) as { tree: { sha: string } };
          baseTreeSha = cJson.tree.sha;
        }
        return {
          parentSha: putJson.commit.sha,
          baseTreeSha,
          remainingEntries: allEntries.slice(1),
        };
      };

      // 2. 解析目标分支状态（兼容正常分支、409 空仓库与 404 新分支）
      let parentSha = "";
      let baseTreeSha = "";
      let branchExists = true;
      let initializedFromEmpty = false;
      let entriesToCommit: GitTreeEntry[] = [...allEntries];

      const refRes = await fetchWithTimeout(
        `${apiBase}/git/ref/heads/${encodeURIComponent(branch)}`,
        { headers, timeoutMs: 20_000 }
      );
      if (refRes.ok) {
        const refJson = (await refRes.json()) as { object: { sha: string } };
        parentSha = refJson.object.sha;
        const commitRes = await fetchWithTimeout(`${apiBase}/git/commits/${parentSha}`, {
          headers,
          timeoutMs: 20_000,
        });
        if (!commitRes.ok) {
          throw new Error(`Failed to fetch head commit (${await readGitHubError(commitRes)})`);
        }
        const commitJson = (await commitRes.json()) as { tree: { sha: string } };
        baseTreeSha = commitJson.tree.sha;
      } else if (refRes.status === 409) {
        const initialized = await initEmptyRepo();
        parentSha = initialized.parentSha;
        baseTreeSha = initialized.baseTreeSha;
        entriesToCommit = [...initialized.remainingEntries];
        initializedFromEmpty = true;
      } else if (refRes.status === 404) {
        const repoRes = await fetchWithTimeout(apiBase, { headers, timeoutMs: 20_000 });
        if (!repoRes.ok) {
          throw new Error(`Failed to fetch repository (${await readGitHubError(repoRes)})`);
        }
        const repoJson = (await repoRes.json()) as { default_branch?: string };
        const defaultBranch = repoJson.default_branch || "main";
        const defaultRefRes = await fetchWithTimeout(
          `${apiBase}/git/ref/heads/${encodeURIComponent(defaultBranch)}`,
          { headers, timeoutMs: 20_000 }
        );
        if (defaultRefRes.status === 409 || defaultRefRes.status === 404) {
          const initialized = await initEmptyRepo();
          parentSha = initialized.parentSha;
          baseTreeSha = initialized.baseTreeSha;
          entriesToCommit = [...initialized.remainingEntries];
          initializedFromEmpty = true;
        } else if (defaultRefRes.ok) {
          const defaultRefJson = (await defaultRefRes.json()) as { object: { sha: string } };
          parentSha = defaultRefJson.object.sha;
          const commitRes = await fetchWithTimeout(`${apiBase}/git/commits/${parentSha}`, {
            headers,
            timeoutMs: 20_000,
          });
          if (!commitRes.ok) {
            throw new Error(`Failed to fetch base commit (${await readGitHubError(commitRes)})`);
          }
          const commitJson = (await commitRes.json()) as { tree: { sha: string } };
          baseTreeSha = commitJson.tree.sha;
          branchExists = false;
        } else {
          throw new Error(`Failed to fetch default branch ref (${await readGitHubError(defaultRefRes)})`);
        }
      } else {
        throw new Error(`Failed to fetch branch ref (${await readGitHubError(refRes)})`);
      }

      // 2b. 拉取远端现有树，为受管范围内已删除或改名的旧路径追加 sha: null 删除项（不误删 .github/ 与 README.md 等非受管文件）
      if (!initializedFromEmpty && baseTreeSha) {
        try {
          const remoteTreeRes = await fetchWithTimeout(
            `${apiBase}/git/trees/${baseTreeSha}?recursive=1`,
            { headers, timeoutMs: 20_000 }
          );
          if (remoteTreeRes.ok) {
            const remoteTree = (await remoteTreeRes.json()) as {
              tree?: { path: string; type: string }[];
              truncated?: boolean;
            };
            if (Array.isArray(remoteTree.tree) && !remoteTree.truncated) {
              for (const item of remoteTree.tree) {
                if (item.type !== "blob" || !item.path || entryMap.has(item.path)) continue;
                if (isProtectedRepoPath(item.path)) continue;

                const isManagedDeletedNote =
                  deletedNotePaths.has(item.path) ||
                  (!item.path.startsWith(".obsidian/") && item.path.toLowerCase().endsWith(".md"));
                const isManagedDeletedSetting =
                  cfg.include_config === 1 &&
                  item.path.startsWith(".obsidian/") &&
                  (deletedSettingPaths.has(item.path) ||
                    (rules.length > 0 && matchConfigSyncRules(item.path, rules)));

                if (isManagedDeletedNote || isManagedDeletedSetting) {
                  entriesToCommit.push({
                    path: item.path,
                    mode: "100644",
                    type: "blob",
                    sha: null,
                  });
                }
              }
            }
          }
        } catch {
          // 远端树拉取失败时降级仅推送增量更新，不阻断同步
        }
      }

      // 3. 若仍有剩余条目，使用 Git Data API 原子创建 Tree、Commit 并更新/创建分支 Ref
      let finalCommitSha = parentSha;
      if (entriesToCommit.length > 0) {
        const treeRes = await fetchWithTimeout(`${apiBase}/git/trees`, {
          method: "POST",
          headers,
          body: JSON.stringify({ base_tree: baseTreeSha, tree: entriesToCommit }),
          timeoutMs: 30_000,
        });
        if (!treeRes.ok) {
          throw new Error(`Failed to create git tree (${await readGitHubError(treeRes)})`);
        }
        const newTree = (await treeRes.json()) as { sha: string };

        const newCommitRes = await fetchWithTimeout(`${apiBase}/git/commits`, {
          method: "POST",
          headers,
          body: JSON.stringify({
            message: `chore: fast-note-sync snapshot (${commitTime})`,
            tree: newTree.sha,
            parents: [parentSha],
            author: gitAuthor,
            committer: gitAuthor,
          }),
          timeoutMs: 20_000,
        });
        if (!newCommitRes.ok) {
          throw new Error(`Failed to create git commit (${await readGitHubError(newCommitRes)})`);
        }
        const newCommit = (await newCommitRes.json()) as { sha: string };
        finalCommitSha = newCommit.sha;

        if (branchExists) {
          const updateRefRes = await fetchWithTimeout(
            `${apiBase}/git/refs/heads/${encodeURIComponent(branch)}`,
            {
              method: "PATCH",
              headers,
              body: JSON.stringify({ sha: newCommit.sha }),
              timeoutMs: 20_000,
            }
          );
          if (!updateRefRes.ok) {
            throw new Error(`Failed to update git ref (${await readGitHubError(updateRefRes)})`);
          }
        } else {
          const createRefRes = await fetchWithTimeout(`${apiBase}/git/refs`, {
            method: "POST",
            headers,
            body: JSON.stringify({ ref: `refs/heads/${branch}`, sha: newCommit.sha }),
            timeoutMs: 20_000,
          });
          if (!createRefRes.ok) {
            throw new Error(`Failed to create git branch ref (${await readGitHubError(createRefRes)})`);
          }
        }
      }

      const endTime = nowTimex();
      const msg = `Synced ${allEntries.length} items (commit ${finalCommitSha.slice(0, 7)})`;
      await this.env.DB.batch([
        this.env.DB.prepare(
          "UPDATE git_sync_config SET last_status = 2, last_sync_time = ?, last_message = ?, updated_at = ? WHERE id = ?"
        ).bind(endTime, msg, endTime, cfg.id),
        this.env.DB.prepare(
          "INSERT INTO git_sync_history (uid, config_id, start_time, end_time, status, message, created_at, updated_at) VALUES (?, ?, ?, ?, 2, ?, ?, ?)"
        ).bind(uid, cfg.id, startTime, endTime, msg, endTime, endTime),
      ]);

      // 按配置保留天数清理过期 Git 同步历史
      if (cfg.retention_days > 0) {
        const cutoff = formatTimex(Date.now() - cfg.retention_days * 86400 * 1000)!;
        await this.env.DB.prepare(
          "DELETE FROM git_sync_history WHERE uid = ? AND config_id = ? AND created_at < ?"
        )
          .bind(uid, cfg.id, cutoff)
          .run()
          .catch(() => {});
      }
    } catch (e) {
      const endTime = nowTimex();
      const msg = e instanceof Error ? e.message : String(e);
      await this.env.DB.batch([
        this.env.DB.prepare(
          "UPDATE git_sync_config SET last_status = 3, last_message = ?, updated_at = ? WHERE id = ?"
        ).bind(msg, endTime, cfg.id),
        this.env.DB.prepare(
          "INSERT INTO git_sync_history (uid, config_id, start_time, end_time, status, message, created_at, updated_at) VALUES (?, ?, ?, ?, 3, ?, ?, ?)"
        ).bind(uid, cfg.id, startTime, endTime, msg, endTime, endTime),
      ]);
      throw Codes.ErrorGitSyncValidateFailed.withDetails(msg);
    }
  }

  /**
   * 按笔记库名查找启用了延迟自动同步（is_enabled = 1 且 delay > 0）的 Git 同步配置。
   * 当 isSetting 为 true 且传入 changedPath 时，会进一步按 configSyncRules 过滤，避免 workspace.json 等未纳管配置频繁触发同步。
   */
  async findAutoSyncConfigsByVaultName(
    uid: number,
    vaultName: string,
    isSetting: boolean,
    changedPath?: string
  ): Promise<{ configId: number; delaySec: number; vaultId: number }[]> {
    if (!vaultName) return [];
    const sql = isSetting
      ? `SELECT g.id AS config_id, g.delay AS delay_sec, g.vault_id AS vault_id, g.config_sync_rules AS config_sync_rules
         FROM git_sync_config g
         INNER JOIN vault v ON v.id = g.vault_id AND v.uid = g.uid
         WHERE g.uid = ? AND v.vault = ? AND v.is_deleted = 0
           AND g.is_enabled = 1 AND g.delay > 0 AND g.include_config = 1`
      : `SELECT g.id AS config_id, g.delay AS delay_sec, g.vault_id AS vault_id, '' AS config_sync_rules
         FROM git_sync_config g
         INNER JOIN vault v ON v.id = g.vault_id AND v.uid = g.uid
         WHERE g.uid = ? AND v.vault = ? AND v.is_deleted = 0
           AND g.is_enabled = 1 AND g.delay > 0`;

    const rows = await this.env.DB.prepare(sql)
      .bind(uid, vaultName)
      .all<{ config_id: number; delay_sec: number; vault_id: number; config_sync_rules: string }>();

    const normalizedSettingPath =
      isSetting && changedPath ? normalizeSettingGitPath(changedPath) : null;

    const matched: { configId: number; delaySec: number; vaultId: number }[] = [];
    for (const r of rows.results ?? []) {
      if (isSetting) {
        let rules: string[] = [];
        try {
          const parsed = JSON.parse(r.config_sync_rules || "[]");
          if (Array.isArray(parsed)) rules = parsed.map(String);
        } catch {
          rules = [];
        }
        if (rules.length === 0) continue;
        if (normalizedSettingPath && !matchConfigSyncRules(normalizedSettingPath, rules)) {
          continue;
        }
      }
      matched.push({
        configId: r.config_id,
        delaySec: r.delay_sec,
        vaultId: r.vault_id,
      });
    }
    return matched;
  }

  /**
   * 仅当配置仍然存在且处于启用状态时执行自动同步（供 Durable Object alarm 延迟触发调用）
   */
  async executeIfEnabled(uid: number, configId: number): Promise<boolean> {
    const row = await this.env.DB.prepare(
      "SELECT is_enabled FROM git_sync_config WHERE id = ? AND uid = ?"
    )
      .bind(configId, uid)
      .first<{ is_enabled: number }>();
    if (!row || row.is_enabled !== 1) return false;
    await this.execute(uid, configId);
    return true;
  }

  async getHistories(
    uid: number,
    configId?: number,
    page?: number,
    pageSize?: number
  ): Promise<ListResult<GitSyncHistoryDTO>> {
    const pager = normalizePager(page, pageSize, this.config.app.maxPageSize);
    const where = configId && configId > 0 ? "uid = ? AND config_id = ?" : "uid = ?";
    const binds = configId && configId > 0 ? [uid, configId] : [uid];

    const cnt = await this.env.DB.prepare(`SELECT COUNT(*) AS cnt FROM git_sync_history WHERE ${where}`)
      .bind(...binds)
      .first<{ cnt: number }>();
    const rows = await this.env.DB.prepare(
      `SELECT * FROM git_sync_history WHERE ${where} ORDER BY id DESC LIMIT ? OFFSET ?`
    )
      .bind(...binds, pager.pageSize, pager.offset)
      .all<{
        id: number;
        config_id: number;
        start_time: string | null;
        end_time: string | null;
        status: number;
        message: string;
        created_at: string | null;
      }>();

    return {
      list: (rows.results ?? []).map((r) => ({
        id: r.id,
        configId: r.config_id,
        startTime: formatTimex(r.start_time),
        endTime: formatTimex(r.end_time),
        status: r.status,
        message: r.message,
        createdAt: formatTimex(r.created_at),
      })),
      pager: { page: pager.page, pageSize: pager.pageSize, totalRows: cnt?.cnt ?? 0 },
    };
  }

  /** 分批清理过期 Git 同步历史，防止 git_sync_history 无限膨胀 */
  async cleanupExpiredHistory(defaultRetentionDays = 30): Promise<number> {
    const cutoff = formatTimex(Date.now() - Math.max(1, defaultRetentionDays) * 86400 * 1000)!;
    let total = 0;
    for (let round = 0; round < 10; round++) {
      const res = await this.env.DB.prepare(
        `DELETE FROM git_sync_history
         WHERE id IN (SELECT id FROM git_sync_history WHERE created_at < ? LIMIT 500)`
      )
        .bind(cutoff)
        .run();
      const changes = res.meta?.changes ?? 0;
      total += changes;
      if (changes < 500) break;
    }
    return total;
  }
}
