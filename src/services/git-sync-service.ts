import type { AppConfig, Env } from "../types/env";
import { Codes } from "../lib/code";
import { formatTimex, nowTimex } from "../lib/time";
import { VaultService } from "./vault-service";
import { normalizePager, type ListResult } from "./types";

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
  const m = /^https?:\/\/github\.com\/([^/]+)\/([^/.]+?)(?:\.git)?\/?$/i.exec(repoUrl.trim());
  if (!m) return null;
  return { owner: m[1], repo: m[2] };
}

function toBase64Utf8(content: string): string {
  const bytes = new TextEncoder().encode(content);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin);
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

  async getConfigs(uid: number): Promise<GitSyncConfigDTO[]> {
    const rows = await this.env.DB.prepare(
      "SELECT * FROM git_sync_config WHERE uid = ? ORDER BY id DESC"
    )
      .bind(uid)
      .all<GitSyncConfigRow>();
    const vaults = await this.vaultSvc.list(uid);
    const vMap = new Map(vaults.map((v) => [v.id, v.vault]));

    return (rows.results ?? []).map((r) => {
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
        vault: vMap.get(r.vault_id) ?? "",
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
    });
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

      return (await this.getConfigs(uid)).find((c) => c.id === params.id)!;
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
    return (await this.getConfigs(uid)).find((c) => c.id === newId)!;
  }

  async deleteConfig(uid: number, id: number): Promise<void> {
    await this.env.DB.batch([
      this.env.DB.prepare("DELETE FROM git_sync_history WHERE config_id = ? AND uid = ?").bind(id, uid),
      this.env.DB.prepare("DELETE FROM git_sync_config WHERE id = ? AND uid = ?").bind(id, uid),
    ]);
  }

  async validate(params: { repoUrl: string; username?: string; password?: string; branch?: string }): Promise<void> {
    const base = params.repoUrl.trim().replace(/\/+$/, "");
    const url = `${base.endsWith(".git") ? base : `${base}.git`}/info/refs?service=git-receive-pack`;
    const headers: Record<string, string> = { "User-Agent": "fast-note-sync-cf" };
    if (params.username || params.password) {
      headers.Authorization = `Basic ${btoa(`${params.username ?? ""}:${params.password ?? ""}`)}`;
    }
    const resp = await fetch(url, { headers });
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

    const startTime = nowTimex();
    await this.env.DB.prepare(
      "UPDATE git_sync_config SET last_status = 1, updated_at = ? WHERE id = ?"
    )
      .bind(startTime, cfg.id)
      .run();

    try {
      const gh = parseGitHubRepo(cfg.repo_url);
      if (!gh) {
        throw new Error(
          "Cloudflare Workers Git sync currently supports GitHub HTTPS repositories (https://github.com/owner/repo) with Personal Access Token"
        );
      }

      const branch = cfg.branch || "main";
      const token = cfg.password || cfg.username;
      const headers = {
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github+json",
        "User-Agent": "fast-note-sync-cf",
        "Content-Type": "application/json",
      };
      const apiBase = `https://api.github.com/repos/${gh.owner}/${gh.repo}`;

      // 1. 获取当前分支 HEAD commit 与 tree
      const refRes = await fetch(`${apiBase}/git/ref/heads/${encodeURIComponent(branch)}`, { headers });
      if (!refRes.ok) throw new Error(`Failed to fetch branch ref (${refRes.status})`);
      const refJson = (await refRes.json()) as { object: { sha: string } };
      const parentSha = refJson.object.sha;

      const commitRes = await fetch(`${apiBase}/git/commits/${parentSha}`, { headers });
      if (!commitRes.ok) throw new Error(`Failed to fetch head commit (${commitRes.status})`);
      const commitJson = (await commitRes.json()) as { tree: { sha: string } };

      // 2. 收集全部有效笔记与配置构造 Git Tree
      const notes = await this.env.DB.prepare(
        "SELECT path, content FROM note WHERE uid = ? AND vault_id = ? AND action != 'delete'"
      )
        .bind(uid, cfg.vault_id)
        .all<{ path: string; content: string }>();

      const treeEntries: { path: string; mode: string; type: string; content?: string; sha?: string }[] = [];
      for (const n of notes.results ?? []) {
        treeEntries.push({ path: n.path, mode: "100644", type: "blob", content: n.content });
      }

      if (cfg.include_config === 1) {
        const settings = await this.env.DB.prepare(
          "SELECT path, content FROM setting WHERE uid = ? AND vault_id = ? AND action != 'delete'"
        )
          .bind(uid, cfg.vault_id)
          .all<{ path: string; content: string }>();
        for (const s of settings.results ?? []) {
          const p = s.path.startsWith(".obsidian/") ? s.path : `.obsidian/${s.path}`;
          treeEntries.push({ path: p, mode: "100644", type: "blob", content: s.content });
        }
      }

      if (treeEntries.length === 0) {
        treeEntries.push({ path: ".gitkeep", mode: "100644", type: "blob", content: toBase64Utf8("") });
      }

      // 3. 创建新 Tree、Commit 并更新分支 Ref
      const treeRes = await fetch(`${apiBase}/git/trees`, {
        method: "POST",
        headers,
        body: JSON.stringify({ base_tree: commitJson.tree.sha, tree: treeEntries }),
      });
      if (!treeRes.ok) throw new Error(`Failed to create git tree (${treeRes.status})`);
      const newTree = (await treeRes.json()) as { sha: string };

      const newCommitRes = await fetch(`${apiBase}/git/commits`, {
        method: "POST",
        headers,
        body: JSON.stringify({
          message: `chore: fast-note-sync snapshot (${nowTimex()})`,
          tree: newTree.sha,
          parents: [parentSha],
        }),
      });
      if (!newCommitRes.ok) throw new Error(`Failed to create git commit (${newCommitRes.status})`);
      const newCommit = (await newCommitRes.json()) as { sha: string };

      const updateRefRes = await fetch(`${apiBase}/git/refs/heads/${encodeURIComponent(branch)}`, {
        method: "PATCH",
        headers,
        body: JSON.stringify({ sha: newCommit.sha }),
      });
      if (!updateRefRes.ok) throw new Error(`Failed to update git ref (${updateRefRes.status})`);

      const endTime = nowTimex();
      const msg = `Synced ${treeEntries.length} items (commit ${newCommit.sha.slice(0, 7)})`;
      await this.env.DB.batch([
        this.env.DB.prepare(
          "UPDATE git_sync_config SET last_status = 2, last_sync_time = ?, last_message = ?, updated_at = ? WHERE id = ?"
        ).bind(endTime, msg, endTime, cfg.id),
        this.env.DB.prepare(
          "INSERT INTO git_sync_history (uid, config_id, start_time, end_time, status, message, created_at, updated_at) VALUES (?, ?, ?, ?, 2, ?, ?, ?)"
        ).bind(uid, cfg.id, startTime, endTime, msg, endTime, endTime),
      ]);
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
}
