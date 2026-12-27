import type { AppConfig, Env } from "../types/env";
import { Codes } from "../lib/code";
import { encodeHash32 } from "../lib/hash";
import { extractEmbeddedFilePaths } from "../lib/link-parser";
import { getBaseName } from "../lib/path";
import { verifyVaultAccess } from "../lib/permission";
import {
  assertSafeExternalUrl,
  fetchWithTimeout,
  timingSafeEqualStrings,
} from "../lib/security";
import { generateShareToken, parseShareToken, type ShareEntity } from "../lib/token";
import { nowTimex, parseDurationMs, parseUtcTimeMs } from "../lib/time";
import { VaultService } from "./vault-service";
import { normalizePager, type ListResult } from "./types";

interface UserShareRow {
  id: number;
  uid: number;
  res_type: string;
  res_id: number;
  res: string;
  status: number;
  view_count: number;
  last_viewed_at: string | null;
  expires_at: string | null;
  password: string;
  short_link: string;
  created_at: string | null;
  updated_at: string | null;
}

export interface ShareCreateResponseDTO {
  id: number;
  type: string;
  token: string;
  isPassword: boolean;
  expiresAt: string;
  shortLink: string;
  baseUrl: string;
}

export interface ShareListItemDTO {
  id: number;
  uid: number;
  title: string;
  url: string;
  res: Record<string, string[]>;
  notePath: string;
  vaultName: string;
  isPassword: boolean;
  status: number;
  viewCount: number;
  lastViewedAt: string;
  expiresAt: string;
  shortLink: string;
  createdAt: string;
  updatedAt: string;
  baseUrl: string;
}

const ZERO_TIME_ISO = "0001-01-01T00:00:00Z";

function toIsoTime(v: string | null | undefined): string {
  if (!v) return ZERO_TIME_ISO;
  if (v.includes("T")) return v;
  return v.replace(" ", "T") + "Z";
}

export class ShareService {
  private readonly vaultSvc: VaultService;

  constructor(
    private readonly env: Env,
    private readonly config: AppConfig
  ) {
    this.vaultSvc = new VaultService(env);
  }

  /** 解析笔记内容关联的全部附件 ID，构建资源授权表（O(F + E) 集合索引匹配） */
  private async buildNoteResources(uid: number, vaultId: number, noteId: number, content: string): Promise<Record<string, string[]>> {
    const res: Record<string, string[]> = { note: [String(noteId)], file: [] };
    const embedPaths = extractEmbeddedFilePaths(content);
    if (embedPaths.length === 0) return res;

    const exactOrBaseSet = new Set<string>();
    const suffixList: string[] = [];
    for (const ep of embedPaths) {
      exactOrBaseSet.add(ep);
      if (ep.includes("/")) {
        suffixList.push(`/${ep}`);
      }
    }

    const files = await this.env.DB.prepare(
      "SELECT id, path FROM file WHERE uid = ? AND vault_id = ? AND action != 'delete'"
    )
      .bind(uid, vaultId)
      .all<{ id: number; path: string }>();

    const matchedIds = new Set<string>();
    for (const f of files.results ?? []) {
      if (exactOrBaseSet.has(f.path) || exactOrBaseSet.has(getBaseName(f.path))) {
        matchedIds.add(String(f.id));
        continue;
      }
      if (suffixList.length > 0 && suffixList.some((sfx) => f.path.endsWith(sfx))) {
        matchedIds.add(String(f.id));
      }
    }
    res.file = Array.from(matchedIds);
    return res;
  }

  /** 按路径同时查找笔记或附件资源（统一支持笔记与附件分享操作） */
  private async resolveShareTarget(
    uid: number,
    vaultId: number,
    pathHash: string,
    includeDeleted = false
  ): Promise<{ resType: "note" | "file"; resId: number; content?: string } | null> {
    const filter = includeDeleted ? "" : "AND action != 'delete'";
    const note = await this.env.DB.prepare(
      `SELECT id, content FROM note WHERE uid = ? AND vault_id = ? AND path_hash = ? ${filter} LIMIT 1`
    )
      .bind(uid, vaultId, pathHash)
      .first<{ id: number; content: string }>();
    if (note) return { resType: "note", resId: note.id, content: note.content };

    const file = await this.env.DB.prepare(
      `SELECT id FROM file WHERE uid = ? AND vault_id = ? AND path_hash = ? ${filter} LIMIT 1`
    )
      .bind(uid, vaultId, pathHash)
      .first<{ id: number }>();
    if (file) return { resType: "file", resId: file.id };
    return null;
  }

  private async signToken(shareId: number, uid: number, expiresAtIso: string | null): Promise<string> {
    let expiryMs = parseDurationMs(this.config.security.shareTokenExpiry, 30 * 86400 * 1000);
    if (expiresAtIso) {
      const diff = new Date(toIsoTime(expiresAtIso)).getTime() - Date.now();
      if (diff > 0) expiryMs = diff;
    } else {
      // 永久分享给 10 年签名有效期
      expiryMs = 10 * 365 * 86400 * 1000;
    }
    return generateShareToken({
      shareId,
      uid,
      shareTokenKey: this.config.security.shareTokenKey,
      machineId: this.config.machineId,
      expiryMs,
    });
  }

  async create(
    uid: number,
    params: { vault: string; path: string; pathHash?: string; password?: string; expireAt?: number }
  ): Promise<ShareCreateResponseDTO> {
    const vaultId = await this.vaultSvc.mustGetId(uid, params.vault);
    const ph = params.pathHash || encodeHash32(params.path);

    const note = await this.env.DB.prepare(
      "SELECT id, content FROM note WHERE uid = ? AND vault_id = ? AND path_hash = ? AND action != 'delete' LIMIT 1"
    )
      .bind(uid, vaultId, ph)
      .first<{ id: number; content: string }>();

    let resType = "note";
    let resId = 0;
    let resources: Record<string, string[]> = {};

    if (note) {
      resType = "note";
      resId = note.id;
      resources = await this.buildNoteResources(uid, vaultId, note.id, note.content);
    } else {
      const file = await this.env.DB.prepare(
        "SELECT id FROM file WHERE uid = ? AND vault_id = ? AND path_hash = ? AND action != 'delete' LIMIT 1"
      )
        .bind(uid, vaultId, ph)
        .first<{ id: number }>();
      if (!file) throw Codes.ErrorNoteNotFound;
      resType = "file";
      resId = file.id;
      resources = { file: [String(file.id)] };
    }

    const expiresAt = params.expireAt && params.expireAt > 0
      ? new Date(params.expireAt * 1000).toISOString().replace("T", " ").slice(0, 19)
      : null;
    const now = nowTimex();

    const existing = await this.env.DB.prepare(
      "SELECT * FROM user_share WHERE uid = ? AND res_type = ? AND res_id = ? LIMIT 1"
    )
      .bind(uid, resType, resId)
      .first<UserShareRow>();

    let shareId: number;
    let shortLink = "";
    const effectivePassword =
      params.password !== undefined ? params.password : existing?.password ?? "";
    if (existing) {
      await this.env.DB.prepare(
        "UPDATE user_share SET res = ?, status = 1, password = ?, expires_at = ?, updated_at = ? WHERE id = ? AND uid = ?"
      )
        .bind(JSON.stringify(resources), effectivePassword, expiresAt, now, existing.id, uid)
        .run();
      shareId = existing.id;
      shortLink = existing.short_link;
    } else {
      const r = await this.env.DB.prepare(
        `INSERT INTO user_share (uid, res_type, res_id, res, status, view_count, last_viewed_at, expires_at, password, short_link, created_at, updated_at)
         VALUES (?, ?, ?, ?, 1, 0, NULL, ?, ?, '', ?, ?)`
      )
        .bind(uid, resType, resId, JSON.stringify(resources), expiresAt, effectivePassword, now, now)
        .run();
      shareId = Number(r.meta?.last_row_id ?? 0);
    }

    const token = await this.signToken(shareId, uid, expiresAt);
    return {
      id: resId,
      type: resType,
      token,
      isPassword: Boolean(effectivePassword),
      expiresAt: toIsoTime(expiresAt),
      shortLink,
      baseUrl: this.config.server.shareBaseUrl,
    };
  }

  async query(
    uid: number,
    params: { vault: string; path: string; pathHash?: string }
  ): Promise<ShareCreateResponseDTO> {
    const vaultId = await this.vaultSvc.mustGetId(uid, params.vault);
    const ph = params.pathHash || encodeHash32(params.path);

    const note = await this.env.DB.prepare(
      "SELECT id FROM note WHERE uid = ? AND vault_id = ? AND path_hash = ? AND action != 'delete' LIMIT 1"
    )
      .bind(uid, vaultId, ph)
      .first<{ id: number }>();

    let resType = "note";
    let resId = note?.id ?? 0;
    if (!resId) {
      const file = await this.env.DB.prepare(
        "SELECT id FROM file WHERE uid = ? AND vault_id = ? AND path_hash = ? AND action != 'delete' LIMIT 1"
      )
        .bind(uid, vaultId, ph)
        .first<{ id: number }>();
      if (!file) throw Codes.ErrorShareNotFound;
      resType = "file";
      resId = file.id;
    }

    const row = await this.env.DB.prepare(
      "SELECT * FROM user_share WHERE uid = ? AND res_type = ? AND res_id = ? AND status = 1 LIMIT 1"
    )
      .bind(uid, resType, resId)
      .first<UserShareRow>();
    if (!row) throw Codes.ErrorShareNotFound;

    const token = await this.signToken(row.id, uid, row.expires_at);
    return {
      id: row.res_id,
      type: row.res_type,
      token,
      isPassword: Boolean(row.password),
      expiresAt: toIsoTime(row.expires_at),
      shortLink: row.short_link,
      baseUrl: this.config.server.shareBaseUrl,
    };
  }

  async updatePassword(
    uid: number,
    params: { vault: string; path: string; pathHash?: string; password?: string; expireAt?: number }
  ): Promise<void> {
    const vaultId = await this.vaultSvc.mustGetId(uid, params.vault);
    const ph = params.path ? encodeHash32(params.path) : params.pathHash || "";
    const target = await this.resolveShareTarget(uid, vaultId, ph, false);
    if (!target) throw Codes.ErrorShareNotFound;

    const expiresAt = params.expireAt && params.expireAt > 0
      ? new Date(params.expireAt * 1000).toISOString().replace("T", " ").slice(0, 19)
      : null;

    await this.env.DB.prepare(
      "UPDATE user_share SET password = ?, expires_at = ?, updated_at = ? WHERE uid = ? AND res_type = ? AND res_id = ? AND status = 1"
    )
      .bind(params.password ?? "", expiresAt, nowTimex(), uid, target.resType, target.resId)
      .run();
  }

  async cancel(
    uid: number,
    params: { vault?: string; id?: number; path?: string; pathHash?: string; allowedVaults?: string }
  ): Promise<void> {
    if (params.id && params.id > 0) {
      if (params.allowedVaults) {
        const shareRow = await this.env.DB.prepare(
          "SELECT res_type, res_id FROM user_share WHERE id = ? AND uid = ?"
        )
          .bind(params.id, uid)
          .first<{ res_type: string; res_id: number }>();
        if (shareRow) {
          const table = shareRow.res_type === "file" ? "file" : "note";
          const vRow = await this.env.DB.prepare(
            `SELECT v.vault FROM ${table} r JOIN vault v ON v.id = r.vault_id WHERE r.id = ? AND r.uid = ?`
          )
            .bind(shareRow.res_id, uid)
            .first<{ vault: string }>();
          if (vRow && !verifyVaultAccess(params.allowedVaults, vRow.vault)) {
            throw Codes.ErrorAuthTokenScopeRestricted.withDetails(
              `Vault access restricted: ${vRow.vault}`
            );
          }
        }
      }
      await this.env.DB.prepare(
        "UPDATE user_share SET status = 2, updated_at = ? WHERE id = ? AND uid = ?"
      )
        .bind(nowTimex(), params.id, uid)
        .run();
      return;
    }
    if (!params.vault) throw Codes.ErrorInvalidParams;
    const vaultId = await this.vaultSvc.mustGetId(uid, params.vault);
    const ph = params.path ? encodeHash32(params.path) : params.pathHash || "";
    const target = await this.resolveShareTarget(uid, vaultId, ph, true);
    if (target) {
      await this.env.DB.prepare(
        "UPDATE user_share SET status = 2, updated_at = ? WHERE uid = ? AND res_type = ? AND res_id = ?"
      )
        .bind(nowTimex(), uid, target.resType, target.resId)
        .run();
    }
  }

  async list(
    uid: number,
    params: { sortBy?: string; sortOrder?: string },
    page?: number,
    pageSize?: number
  ): Promise<ListResult<ShareListItemDTO>> {
    const pager = normalizePager(page, pageSize, this.config.app.maxPageSize);
    const sortColMap: Record<string, string> = {
      created_at: "created_at",
      updated_at: "updated_at",
      expires_at: "expires_at",
    };
    const sortCol = sortColMap[params.sortBy ?? ""] ?? "created_at";
    const sortDir = params.sortOrder?.toLowerCase() === "asc" ? "ASC" : "DESC";

    const cnt = await this.env.DB.prepare(
      "SELECT COUNT(*) AS cnt FROM user_share WHERE uid = ? AND status = 1"
    )
      .bind(uid)
      .first<{ cnt: number }>();

    const rows = await this.env.DB.prepare(
      `SELECT * FROM user_share WHERE uid = ? AND status = 1 ORDER BY ${sortCol} ${sortDir} LIMIT ? OFFSET ?`
    )
      .bind(uid, pager.pageSize, pager.offset)
      .all<UserShareRow>();

    const shareRows = rows.results ?? [];
    const noteIds = shareRows.filter((r) => r.res_type === "note").map((r) => r.res_id);
    const fileIds = shareRows.filter((r) => r.res_type !== "note").map((r) => r.res_id);

    const noteInfoMap = new Map<number, { path: string; vault: string }>();
    const fileInfoMap = new Map<number, { path: string; vault: string }>();

    const CHUNK = 80;
    for (let i = 0; i < noteIds.length; i += CHUNK) {
      const slice = noteIds.slice(i, i + CHUNK);
      const q = await this.env.DB.prepare(
        `SELECT n.id, n.path, v.vault FROM note n JOIN vault v ON v.id = n.vault_id WHERE n.uid = ? AND n.id IN (${slice.map(() => "?").join(",")})`
      )
        .bind(uid, ...slice)
        .all<{ id: number; path: string; vault: string }>();
      for (const item of q.results ?? []) {
        noteInfoMap.set(item.id, { path: item.path, vault: item.vault });
      }
    }

    for (let i = 0; i < fileIds.length; i += CHUNK) {
      const slice = fileIds.slice(i, i + CHUNK);
      const q = await this.env.DB.prepare(
        `SELECT f.id, f.path, v.vault FROM file f JOIN vault v ON v.id = f.vault_id WHERE f.uid = ? AND f.id IN (${slice.map(() => "?").join(",")})`
      )
        .bind(uid, ...slice)
        .all<{ id: number; path: string; vault: string }>();
      for (const item of q.results ?? []) {
        fileInfoMap.set(item.id, { path: item.path, vault: item.vault });
      }
    }

    const list: ShareListItemDTO[] = [];
    for (const r of shareRows) {
      const info = r.res_type === "note" ? noteInfoMap.get(r.res_id) : fileInfoMap.get(r.res_id);
      const notePath = info?.path ?? "";
      const vaultName = info?.vault ?? "";
      const token = await this.signToken(r.id, uid, r.expires_at);
      let parsedRes: Record<string, string[]> = {};
      try {
        parsedRes = JSON.parse(r.res || "{}") as Record<string, string[]>;
      } catch {
        parsedRes = {};
      }
      list.push({
        id: r.id,
        uid: r.uid,
        title: getBaseName(notePath) || String(r.res_id),
        url: `/${r.res_id}/${token}`,
        res: parsedRes,
        notePath,
        vaultName,
        isPassword: Boolean(r.password),
        status: r.status,
        viewCount: r.view_count,
        lastViewedAt: toIsoTime(r.last_viewed_at),
        expiresAt: toIsoTime(r.expires_at),
        shortLink: r.short_link,
        createdAt: toIsoTime(r.created_at),
        updatedAt: toIsoTime(r.updated_at),
        baseUrl: this.config.server.shareBaseUrl,
      });
    }

    return {
      list,
      pager: { page: pager.page, pageSize: pager.pageSize, totalRows: cnt?.cnt ?? 0 },
    };
  }

  async listSharedNotePaths(uid: number, vault?: string): Promise<string[]> {
    let sql = `SELECT n.path FROM user_share s
               JOIN note n ON n.id = s.res_id AND n.uid = s.uid
               JOIN vault v ON v.id = n.vault_id
               WHERE s.uid = ? AND s.status = 1 AND s.res_type = 'note' AND n.action != 'delete'`;
    const binds: unknown[] = [uid];
    if (vault) {
      sql += " AND v.vault = ?";
      binds.push(vault);
    }
    const rows = await this.env.DB.prepare(sql).bind(...binds).all<{ path: string }>();
    return (rows.results ?? []).map((r) => r.path);
  }

  /** 对接 SinkCool 生成分享短链 */
  async createShortLink(
    uid: number,
    params: { vault: string; path: string; pathHash?: string; url?: string; isForce?: boolean },
    fallbackOrigin: string
  ): Promise<string> {
    const queried = await this.query(uid, params);
    const shareRow = await this.env.DB.prepare(
      "SELECT * FROM user_share WHERE uid = ? AND res_type = ? AND res_id = ? AND status = 1 LIMIT 1"
    )
      .bind(uid, queried.type, queried.id)
      .first<UserShareRow>();
    if (!shareRow) throw Codes.ErrorShareNotFound;

    if (shareRow.short_link && !params.isForce) {
      return shareRow.short_link;
    }

    const base = (this.config.server.shareBaseUrl || fallbackOrigin).replace(/\/+$/, "");
    let targetUrl = `${base}/share/${queried.id}/${queried.token}`;
    if (params.url && params.url.trim()) {
      // 仅允许为本站当前分享链接生成短链，禁止代签任意外部 URL
      let parsedCustom: URL;
      let parsedBase: URL;
      try {
        parsedCustom = new URL(params.url.trim());
        parsedBase = new URL(base);
      } catch {
        throw Codes.ErrorInvalidParams.withDetails("Invalid share short link URL");
      }
      if (
        parsedCustom.origin !== parsedBase.origin ||
        !parsedCustom.pathname.startsWith("/share/")
      ) {
        throw Codes.ErrorInvalidParams.withDetails(
          "Short link target URL must match current share origin and /share/ path"
        );
      }
      targetUrl = parsedCustom.toString();
    }
    const slBase = this.config.shortLink.baseUrl.replace(/\/+$/, "");
    const safeSlUrl = assertSafeExternalUrl(`${slBase}/api/link/create`, {
      allowHttp: true,
      fieldName: "shortLinkBaseUrl",
    });

    const resp = await fetchWithTimeout(safeSlUrl.toString(), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${this.config.shortLink.apiKey}`,
      },
      body: JSON.stringify({
        url: targetUrl,
        cloaking: this.config.shortLink.cloaking,
      }),
      timeoutMs: 15_000,
      blockRedirects: true,
    });

    if (!resp.ok) {
      throw Codes.Failed.withDetails(`Short link service returned ${resp.status}`);
    }
    const data = (await resp.json()) as { link?: { slug?: string }; slug?: string };
    const slug = data.link?.slug || data.slug;
    if (!slug) throw Codes.Failed.withDetails("Invalid short link response");

    const shortUrl = `${slBase}/${slug}`;
    await this.env.DB.prepare("UPDATE user_share SET short_link = ?, updated_at = ? WHERE id = ?")
      .bind(shortUrl, nowTimex(), shareRow.id)
      .run();
    return shortUrl;
  }

  /** 校验分享令牌、有效期、密码及资源授权 */
  async verifyShare(
    token: string,
    resId: string,
    resType: "note" | "file",
    password?: string
  ): Promise<ShareEntity> {
    let parsed: ShareEntity;
    try {
      parsed = await parseShareToken(
        token,
        this.config.security.shareTokenKey,
        this.config.machineId
      );
    } catch (e) {
      if (e instanceof Error && e.message === "token expired") {
        throw Codes.ErrorShareExpired;
      }
      throw Codes.ErrorShareNotFound;
    }

    const row = await this.env.DB.prepare("SELECT * FROM user_share WHERE id = ? AND uid = ?")
      .bind(parsed.sid, parsed.uid)
      .first<UserShareRow>();
    if (!row) throw Codes.ErrorShareNotFound;
    if (row.status === 2) throw Codes.ErrorShareRevoked;
    if (row.expires_at) {
      const expMs = parseUtcTimeMs(row.expires_at);
      if (expMs !== null && Date.now() > expMs) {
        throw Codes.ErrorShareExpired;
      }
    }

    if (row.password) {
      if (!password) throw Codes.ErrorSharePasswordRequired;
      if (!timingSafeEqualStrings(password, row.password)) {
        throw Codes.ErrorSharePasswordInvalid;
      }
    }

    let resources: Record<string, string[]> = {};
    try {
      resources = JSON.parse(row.res || "{}") as Record<string, string[]>;
    } catch {
      resources = {};
    }

    const allowedList = resources[resType] ?? [];
    if (!allowedList.includes(resId) && !(row.res_type === resType && String(row.res_id) === resId)) {
      throw Codes.ErrorShareNotFound;
    }

    if (resType === "note") {
      await this.env.DB.prepare(
        "UPDATE user_share SET view_count = view_count + 1, last_viewed_at = ? WHERE id = ?"
      )
        .bind(nowTimex(), row.id)
        .run();
    }

    return { ...parsed, resources };
  }
}
