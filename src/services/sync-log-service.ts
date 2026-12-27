import type { Env } from "../types/env";
import { nowTimex, parseDurationMs } from "../lib/time";
import { normalizePager, type ListResult } from "./types";

export interface SyncLogDTO {
  vaultId: number;
  type: string;
  action: string;
  changedFields: string;
  path: string;
  pathHash: string;
  size: number;
  clientName: string;
  clientType: string;
  clientVersion: string;
  status: number;
  message: string;
  createdAt: string | null;
}

interface SyncLogRow {
  id: number;
  uid: number;
  vault_id: number;
  type: string;
  action: string;
  changed_fields: string;
  path: string;
  path_hash: string;
  size: number;
  client_name: string;
  client_type: string;
  client_version: string;
  status: number;
  message: string;
  created_at: string | null;
}

export class SyncLogService {
  constructor(private readonly env: Env) {}

  async log(params: {
    uid: number;
    vaultId: number;
    type: string;
    action: string;
    changedFields?: string;
    path: string;
    pathHash: string;
    size?: number;
    clientType?: string;
    clientName?: string;
    clientVersion?: string;
    status?: number;
    message?: string;
  }): Promise<void> {
    try {
      await this.env.DB.prepare(
        `INSERT INTO sync_log
          (uid, vault_id, type, action, changed_fields, path, path_hash, size, client_name, client_type, client_version, status, message, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
        .bind(
          params.uid,
          params.vaultId,
          params.type,
          params.action,
          params.changedFields ?? "",
          params.path,
          params.pathHash,
          params.size ?? 0,
          params.clientName ?? "",
          params.clientType ?? "",
          params.clientVersion ?? "",
          params.status ?? 1,
          params.message ?? "",
          nowTimex()
        )
        .run();
    } catch {
      // 同步日志写入失败不阻断主业务流程
    }
  }

  async list(
    uid: number,
    filters: { vaultId?: number; type?: string; action?: string },
    page?: number,
    pageSize?: number
  ): Promise<ListResult<SyncLogDTO>> {
    const pager = normalizePager(page, pageSize);
    const where: string[] = ["uid = ?"];
    const binds: unknown[] = [uid];

    if (filters.vaultId !== undefined) {
      if (filters.vaultId <= 0) {
        return {
          list: [],
          pager: { page: pager.page, pageSize: pager.pageSize, totalRows: 0 },
        };
      }
      where.push("vault_id = ?");
      binds.push(filters.vaultId);
    }
    if (filters.type) {
      where.push("type = ?");
      binds.push(filters.type);
    }
    if (filters.action) {
      where.push("action = ?");
      binds.push(filters.action);
    }

    const whereSql = where.join(" AND ");
    const countRow = await this.env.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM sync_log WHERE ${whereSql}`
    )
      .bind(...binds)
      .first<{ cnt: number }>();

    const rows = await this.env.DB.prepare(
      `SELECT * FROM sync_log WHERE ${whereSql} ORDER BY id DESC LIMIT ? OFFSET ?`
    )
      .bind(...binds, pager.pageSize, pager.offset)
      .all<SyncLogRow>();

    return {
      list: (rows.results ?? []).map((r) => ({
        vaultId: r.vault_id,
        type: r.type,
        action: r.action,
        changedFields: r.changed_fields,
        path: r.path,
        pathHash: r.path_hash,
        size: r.size,
        clientName: r.client_name,
        clientType: r.client_type,
        clientVersion: r.client_version,
        status: r.status,
        message: r.message,
        createdAt: r.created_at,
      })),
      pager: {
        page: pager.page,
        pageSize: pager.pageSize,
        totalRows: countRow?.cnt ?? 0,
      },
    };
  }

  async cleanupExpired(retentionStr: string): Promise<number> {
    if (!retentionStr || retentionStr === "0") return 0;
    const ms = parseDurationMs(retentionStr, 30 * 86400 * 1000);
    if (ms <= 0) return 0;
    const cutoff = new Date(Date.now() - ms).toISOString().replace("T", " ").slice(0, 19);
    let total = 0;
    for (let round = 0; round < 10; round++) {
      const res = await this.env.DB.prepare(
        "DELETE FROM sync_log WHERE id IN (SELECT id FROM sync_log WHERE created_at < ? LIMIT 500)"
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
