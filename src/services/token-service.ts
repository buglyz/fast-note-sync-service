import type { AppConfig, Env } from "../types/env";
import { Codes } from "../lib/code";
import { generateUserToken } from "../lib/token";
import { formatTimex, nowTimex, parseDurationMs } from "../lib/time";
import { normalizePager, type ListResult } from "./types";

export interface AuthTokenRow {
  id: number;
  uid: number;
  token_string: string;
  scope: string;
  client_type: string;
  bound_ip: string;
  user_agent: string;
  vaults: string;
  status: number;
  issue_type: number;
  last_used_at: string | null;
  expired_at: string | null;
  created_at: string | null;
  updated_at: string | null;
}

export interface TokenResponseDTO {
  id: number;
  scope: string;
  clientType: string;
  boundIp: string;
  userAgent: string;
  vaults: string;
  issueType: number;
  lastUsedAt: string | null;
  expiredAt: string | null;
  createdAt: string | null;
  isWsOnline: boolean;
  activeClients: string[];
}

export interface TokenCreateResponseDTO extends TokenResponseDTO {
  token: string;
}

export interface TokenLogDTO {
  id: number;
  protocol: string;
  client: string;
  clientName: string;
  clientVersion: string;
  ip: string;
  ua: string;
  statusCode: number;
  createdAt: string | null;
}

function buildScopeString(params: {
  scope?: string;
  protocol?: string;
  client?: string;
  function?: string;
  clientType?: string;
}): string {
  const rawScope = (params.scope ?? "").trim();
  if (rawScope.includes("p:") || rawScope.includes("c:") || rawScope.includes("f:")) {
    return rawScope;
  }
  const p = (params.protocol || rawScope || "*").trim();
  const c = (params.client || "*").trim();
  const f = (params.function || "*").trim();
  return `p:${p} c:${c} f:${f}`;
}

export class TokenService {
  constructor(
    private readonly env: Env,
    private readonly config: AppConfig
  ) {}

  private rowToDTO(
    row: AuthTokenRow,
    activeClientsMap?: Record<string, string[]>
  ): TokenResponseDTO {
    const activeClients = activeClientsMap?.[String(row.id)] ?? [];
    return {
      id: row.id,
      scope: row.scope,
      clientType: row.client_type,
      boundIp: row.bound_ip,
      userAgent: row.user_agent,
      vaults: row.vaults,
      issueType: row.issue_type,
      lastUsedAt: formatTimex(row.last_used_at),
      expiredAt: formatTimex(row.expired_at),
      createdAt: formatTimex(row.created_at),
      isWsOnline: activeClients.length > 0,
      activeClients,
    };
  }

  /** 为 WebGUI 登录/注册自动签发 Login Token (issueType = 1) */
  async issueLoginToken(opts: {
    uid: number;
    nickname: string;
    clientType: string;
    ip: string;
    userAgent: string;
    rotateTokenId?: number;
  }): Promise<{ token: string; tokenId: number }> {
    const expiryMs = parseDurationMs(
      this.config.security.webguiLoginTokenExpiry,
      7 * 86400 * 1000
    );
    const boundIp = this.config.security.webguiLoginTokenBindIp ? opts.ip : "";
    const nonce = crypto.randomUUID().replace(/-/g, "");
    const now = nowTimex();
    const expiredAt = formatTimex(new Date(Date.now() + expiryMs))!;
    const clientType = opts.clientType || "webgui";
    const scope = `p:rest c:${clientType} f:*`;

    let tokenId = 0;
    if (opts.rotateTokenId && opts.rotateTokenId > 0) {
      const existing = await this.env.DB.prepare(
        "SELECT id FROM auth_token WHERE id = ? AND uid = ? AND status = 1"
      )
        .bind(opts.rotateTokenId, opts.uid)
        .first<{ id: number }>();
      if (existing) {
        await this.env.DB.prepare(
          `UPDATE auth_token
           SET token_string = ?, scope = ?, client_type = ?, bound_ip = ?, user_agent = ?, expired_at = ?, last_used_at = ?, updated_at = ?
           WHERE id = ? AND uid = ?`
        )
          .bind(nonce, scope, clientType, boundIp, opts.userAgent, expiredAt, now, now, existing.id, opts.uid)
          .run();
        tokenId = existing.id;
      }
    }

    if (tokenId === 0) {
      const res = await this.env.DB.prepare(
        `INSERT INTO auth_token
          (uid, token_string, scope, client_type, bound_ip, user_agent, vaults, status, issue_type, last_used_at, expired_at, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, '', 1, 1, ?, ?, ?, ?)`
      )
        .bind(opts.uid, nonce, scope, clientType, boundIp, opts.userAgent, now, expiredAt, now, now)
        .run();
      tokenId = Number(res.meta?.last_row_id ?? 0);
    }

    const jwt = await generateUserToken({
      uid: opts.uid,
      nickname: opts.nickname,
      tokenId,
      nonce,
      secretKey: this.config.security.authTokenKey,
      machineId: this.config.machineId,
      expiryMs,
    });
    return { token: jwt, tokenId };
  }

  /** 手动签发 API/WS/MCP 令牌 (issueType = 2) */
  async issueManualToken(
    uid: number,
    nickname: string,
    params: {
      clientType: string;
      scope?: string;
      protocol?: string;
      client?: string;
      function?: string;
      expiredDays?: number;
      boundIp?: string;
      userAgent?: string;
      vaults?: string;
    }
  ): Promise<TokenCreateResponseDTO> {
    const days = params.expiredDays && params.expiredDays > 0 ? params.expiredDays : 365;
    const expiryMs = days * 86400 * 1000;
    const nonce = crypto.randomUUID().replace(/-/g, "");
    const now = nowTimex();
    const expiredAt = formatTimex(new Date(Date.now() + expiryMs))!;
    const scope = buildScopeString(params);

    const res = await this.env.DB.prepare(
      `INSERT INTO auth_token
        (uid, token_string, scope, client_type, bound_ip, user_agent, vaults, status, issue_type, last_used_at, expired_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, 1, 2, NULL, ?, ?, ?)`
    )
      .bind(
        uid,
        nonce,
        scope,
        params.clientType,
        params.boundIp ?? "",
        params.userAgent ?? "",
        params.vaults ?? "",
        expiredAt,
        now,
        now
      )
      .run();

    const tokenId = Number(res.meta?.last_row_id ?? 0);
    const jwt = await generateUserToken({
      uid,
      nickname,
      tokenId,
      nonce,
      secretKey: this.config.security.authTokenKey,
      machineId: this.config.machineId,
      expiryMs,
    });

    const row = await this.env.DB.prepare("SELECT * FROM auth_token WHERE id = ?")
      .bind(tokenId)
      .first<AuthTokenRow>();

    return {
      ...this.rowToDTO(row!),
      token: jwt,
    };
  }

  /** 获取生效中的 Token 并校验过期状态 */
  async getActiveToken(uid: number, tokenId: number): Promise<AuthTokenRow | null> {
    if (tokenId <= 0) return null;
    const row = await this.env.DB.prepare(
      "SELECT * FROM auth_token WHERE id = ? AND uid = ? AND status = 1"
    )
      .bind(tokenId, uid)
      .first<AuthTokenRow>();
    if (!row) return null;
    if (row.expired_at) {
      const exp = new Date(row.expired_at.replace(" ", "T") + "Z").getTime();
      if (!Number.isNaN(exp) && Date.now() > exp) {
        throw Codes.ErrorTokenExpired;
      }
    }
    return row;
  }

  async list(uid: number, activeClientsMap?: Record<string, string[]>): Promise<TokenResponseDTO[]> {
    const rows = await this.env.DB.prepare(
      "SELECT * FROM auth_token WHERE uid = ? AND status = 1 ORDER BY id DESC"
    )
      .bind(uid)
      .all<AuthTokenRow>();
    return (rows.results ?? []).map((r) => this.rowToDTO(r, activeClientsMap));
  }

  async update(
    uid: number,
    tokenId: number,
    params: {
      clientType?: string;
      scope?: string;
      protocol?: string;
      client?: string;
      function?: string;
      expiredDays?: number;
      boundIp?: string;
      userAgent?: string;
      vaults?: string;
    }
  ): Promise<TokenResponseDTO> {
    const existing = await this.env.DB.prepare(
      "SELECT * FROM auth_token WHERE id = ? AND uid = ? AND status = 1"
    )
      .bind(tokenId, uid)
      .first<AuthTokenRow>();
    if (!existing) throw Codes.ErrorInvalidToken;

    const newScope =
      params.scope || params.protocol || params.client || params.function
        ? buildScopeString({
            scope: params.scope,
            protocol: params.protocol,
            client: params.client,
            function: params.function,
          })
        : existing.scope;

    let expiredAt = existing.expired_at;
    if (params.expiredDays && params.expiredDays > 0) {
      expiredAt = formatTimex(new Date(Date.now() + params.expiredDays * 86400 * 1000))!;
    }

    const now = nowTimex();
    await this.env.DB.prepare(
      `UPDATE auth_token
       SET client_type = ?, scope = ?, bound_ip = ?, user_agent = ?, vaults = ?, expired_at = ?, updated_at = ?
       WHERE id = ? AND uid = ?`
    )
      .bind(
        params.clientType ?? existing.client_type,
        newScope,
        params.boundIp ?? existing.bound_ip,
        params.userAgent ?? existing.user_agent,
        params.vaults ?? existing.vaults,
        expiredAt,
        now,
        tokenId,
        uid
      )
      .run();

    const updated = await this.env.DB.prepare("SELECT * FROM auth_token WHERE id = ?")
      .bind(tokenId)
      .first<AuthTokenRow>();
    return this.rowToDTO(updated!);
  }

  async revoke(uid: number, tokenId: number): Promise<void> {
    await this.env.DB.prepare(
      "UPDATE auth_token SET status = 0, updated_at = ? WHERE id = ? AND uid = ?"
    )
      .bind(nowTimex(), tokenId, uid)
      .run();
  }

  async rotate(uid: number, nickname: string, tokenId: number): Promise<TokenCreateResponseDTO> {
    const existing = await this.env.DB.prepare(
      "SELECT * FROM auth_token WHERE id = ? AND uid = ? AND status = 1"
    )
      .bind(tokenId, uid)
      .first<AuthTokenRow>();
    if (!existing) throw Codes.ErrorInvalidToken;

    const nonce = crypto.randomUUID().replace(/-/g, "");
    const now = nowTimex();
    let expiryMs = 365 * 86400 * 1000;
    if (existing.expired_at) {
      const remaining = new Date(existing.expired_at.replace(" ", "T") + "Z").getTime() - Date.now();
      if (remaining > 60_000) expiryMs = remaining;
    }

    await this.env.DB.prepare(
      "UPDATE auth_token SET token_string = ?, updated_at = ? WHERE id = ? AND uid = ?"
    )
      .bind(nonce, now, tokenId, uid)
      .run();

    const jwt = await generateUserToken({
      uid,
      nickname,
      tokenId,
      nonce,
      secretKey: this.config.security.authTokenKey,
      machineId: this.config.machineId,
      expiryMs,
    });

    const updated = await this.env.DB.prepare("SELECT * FROM auth_token WHERE id = ?")
      .bind(tokenId)
      .first<AuthTokenRow>();
    return { ...this.rowToDTO(updated!), token: jwt };
  }

  async cleanExpired(uid: number): Promise<number> {
    const now = nowTimex();
    const res = await this.env.DB.prepare(
      "DELETE FROM auth_token WHERE uid = ? AND (status = 0 OR (expired_at IS NOT NULL AND expired_at < ?))"
    )
      .bind(uid, now)
      .run();
    return res.meta?.changes ?? 0;
  }

  async recordAccessLog(params: {
    tokenId: number;
    uid: number;
    protocol: string;
    client: string;
    clientName: string;
    clientVersion: string;
    ip: string;
    ua: string;
    statusCode: number;
  }): Promise<void> {
    try {
      const now = nowTimex();
      await this.env.DB.batch([
        this.env.DB.prepare(
          "UPDATE auth_token SET last_used_at = ? WHERE id = ? AND uid = ?"
        ).bind(now, params.tokenId, params.uid),
        this.env.DB.prepare(
          `INSERT INTO auth_token_log
            (token_id, uid, protocol, client, client_name, client_version, ip, ua, status_code, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        ).bind(
          params.tokenId,
          params.uid,
          params.protocol,
          params.client,
          params.clientName,
          params.clientVersion,
          params.ip,
          params.ua,
          params.statusCode,
          now
        ),
      ]);
    } catch {
      // 访问日志不阻塞请求
    }
  }

  async listLogs(
    uid: number,
    tokenId: number,
    page?: number,
    pageSize?: number
  ): Promise<ListResult<TokenLogDTO>> {
    const pager = normalizePager(page, pageSize);
    const cnt = await this.env.DB.prepare(
      "SELECT COUNT(*) AS cnt FROM auth_token_log WHERE uid = ? AND token_id = ?"
    )
      .bind(uid, tokenId)
      .first<{ cnt: number }>();
    const rows = await this.env.DB.prepare(
      "SELECT * FROM auth_token_log WHERE uid = ? AND token_id = ? ORDER BY id DESC LIMIT ? OFFSET ?"
    )
      .bind(uid, tokenId, pager.pageSize, pager.offset)
      .all<{
        id: number;
        protocol: string;
        client: string;
        client_name: string;
        client_version: string;
        ip: string;
        ua: string;
        status_code: number;
        created_at: string | null;
      }>();

    return {
      list: (rows.results ?? []).map((r) => ({
        id: r.id,
        protocol: r.protocol,
        client: r.client,
        clientName: r.client_name,
        clientVersion: r.client_version,
        ip: r.ip,
        ua: r.ua,
        statusCode: r.status_code,
        createdAt: r.created_at,
      })),
      pager: {
        page: pager.page,
        pageSize: pager.pageSize,
        totalRows: cnt?.cnt ?? 0,
      },
    };
  }
}
