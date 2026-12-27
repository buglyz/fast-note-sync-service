import { zipSync, type Zippable } from "fflate";
import type { AppConfig, Env } from "../types/env";
import { Codes } from "../lib/code";
import { uploadToRemoteStorage } from "../lib/cloud-storage";
import { calcNextBackupRunTimex } from "../lib/cron";
import { getFileExt, guessContentType } from "../lib/path";
import { formatTimex, nowTimex, parseUtcTimeMs } from "../lib/time";
import { StorageService } from "./storage-service";
import { VaultService } from "./vault-service";
import { normalizePager, type ListResult } from "./types";

const MAX_BACKUP_ARCHIVE_BYTES = 40 * 1024 * 1024; // Workers 128MB 内存安全阈值
const BACKUP_LOCK_STALE_MS = 15 * 60 * 1000;
const PRECOMPRESSED_EXTS = new Set([
  ".png", ".jpg", ".jpeg", ".webp", ".gif", ".avif", ".ico",
  ".mp4", ".webm", ".mov", ".mp3", ".m4a", ".ogg", ".flac",
  ".zip", ".gz", ".7z", ".rar", ".pdf", ".woff2", ".woff",
]);
const backupTextEncoder = new TextEncoder();

interface BackupConfigRow {
  id: number;
  uid: number;
  vault_id: number;
  type: string;
  storage_ids: string;
  is_enabled: number;
  cron_strategy: string;
  cron_expression: string;
  include_vault_name: number;
  retention_days: number;
  last_run_time: string | null;
  next_run_time: string | null;
  last_status: number;
  last_message: string;
  password_mode: number;
  password_value: string;
  created_at: string | null;
  updated_at: string | null;
}

export interface BackupConfigDTO {
  id: number;
  uid: number;
  vault: string;
  type: string;
  storageIds: string;
  isEnabled: boolean;
  cronStrategy: string;
  cronExpression: string;
  retentionDays: number;
  includeVaultName: boolean;
  passwordMode: number;
  passwordValue: string;
  lastRunTime: string | null;
  nextRunTime: string | null;
  lastStatus: number;
  lastMessage: string;
  createdAt: string | null;
  updatedAt: string | null;
}

export interface BackupHistoryDTO {
  id: number;
  uid: number;
  configId: number;
  storageId: number;
  type: string;
  startTime: string | null;
  endTime: string | null;
  status: number;
  fileSize: number;
  fileCount: number;
  message: string;
  filePath: string;
  password: string;
  createdAt: string | null;
  updatedAt: string | null;
}

function calcNextRunTimeStrict(
  strategy: string,
  cronExpression?: string,
  fromMs: number = Date.now()
): string {
  const next = calcNextBackupRunTimex(strategy, cronExpression, fromMs);
  if (!next) {
    throw Codes.ErrorInvalidParams.withDetails("Invalid cron expression");
  }
  return next;
}

function calcNextRunTimeSafe(
  strategy: string,
  cronExpression?: string,
  fromMs: number = Date.now()
): string {
  return (
    calcNextBackupRunTimex(strategy, cronExpression, fromMs) ??
    calcNextBackupRunTimex("daily", undefined, fromMs)!
  );
}

export class BackupService {
  private readonly vaultSvc: VaultService;
  private readonly storageSvc: StorageService;

  constructor(
    private readonly env: Env,
    private readonly config: AppConfig
  ) {
    this.vaultSvc = new VaultService(env);
    this.storageSvc = new StorageService(env, config);
  }

  private rowToConfigDTO(r: BackupConfigRow, vaultName: string): BackupConfigDTO {
    return {
      id: r.id,
      uid: r.uid,
      vault: vaultName,
      type: r.type,
      storageIds: r.storage_ids,
      isEnabled: r.is_enabled === 1,
      cronStrategy: r.cron_strategy,
      cronExpression: r.cron_expression,
      retentionDays: r.retention_days,
      includeVaultName: r.include_vault_name === 1,
      passwordMode: r.password_mode,
      passwordValue: r.password_value,
      lastRunTime: formatTimex(r.last_run_time),
      nextRunTime: formatTimex(r.next_run_time),
      lastStatus: r.last_status,
      lastMessage: r.last_message,
      createdAt: formatTimex(r.created_at),
      updatedAt: formatTimex(r.updated_at),
    };
  }

  async getConfigs(uid: number): Promise<BackupConfigDTO[]> {
    const rows = await this.env.DB.prepare(
      "SELECT * FROM backup_config WHERE uid = ? ORDER BY id DESC"
    )
      .bind(uid)
      .all<BackupConfigRow>();
    const vaults = await this.vaultSvc.list(uid);
    const vMap = new Map(vaults.map((v) => [v.id, v.vault]));

    return (rows.results ?? []).map((r) => this.rowToConfigDTO(r, vMap.get(r.vault_id) ?? ""));
  }

  async updateConfig(
    uid: number,
    params: {
      id?: number;
      vault: string;
      type: string;
      storageIds: string;
      isEnabled?: boolean;
      cronStrategy: string;
      cronExpression?: string;
      retentionDays?: number;
      includeVaultName?: boolean;
      passwordMode?: number;
      passwordValue?: string;
    }
  ): Promise<BackupConfigDTO> {
    if (!params.vault) throw Codes.ErrorBackupVaultRequired;
    if ((params.passwordMode ?? 0) > 0) {
      throw Codes.ErrorInvalidParams.withDetails(
        "Encrypted ZIP backup is not supported on Cloudflare Workers; please set passwordMode to 0"
      );
    }
    const vaultId = await this.vaultSvc.mustGetId(uid, params.vault);
    const nowMs = Date.now();
    const now = formatTimex(nowMs)!;
    const nextRun = params.isEnabled
      ? calcNextRunTimeStrict(params.cronStrategy, params.cronExpression, nowMs)
      : null;

    if (params.id && params.id > 0) {
      const existing = await this.env.DB.prepare(
        "SELECT id FROM backup_config WHERE id = ? AND uid = ?"
      )
        .bind(params.id, uid)
        .first<{ id: number }>();
      if (!existing) throw Codes.ErrorBackupConfigNotFound;

      await this.env.DB.prepare(
        `UPDATE backup_config
         SET vault_id = ?, type = ?, storage_ids = ?, is_enabled = ?, cron_strategy = ?, cron_expression = ?,
             retention_days = ?, include_vault_name = ?, password_mode = ?, password_value = ?, next_run_time = ?, updated_at = ?
         WHERE id = ? AND uid = ?`
      )
        .bind(
          vaultId,
          params.type,
          params.storageIds,
          params.isEnabled ? 1 : 0,
          params.cronStrategy,
          params.cronExpression ?? "",
          params.retentionDays ?? 10,
          params.includeVaultName ? 1 : 0,
          params.passwordMode ?? 0,
          params.passwordValue ?? "",
          nextRun,
          now,
          params.id,
          uid
        )
        .run();

      const updatedRow = (await this.env.DB.prepare(
        "SELECT * FROM backup_config WHERE id = ? AND uid = ?"
      )
        .bind(params.id, uid)
        .first<BackupConfigRow>())!;
      return this.rowToConfigDTO(updatedRow, params.vault);
    }

    const res = await this.env.DB.prepare(
      `INSERT INTO backup_config
        (uid, vault_id, type, storage_ids, is_enabled, cron_strategy, cron_expression, include_vault_name,
         retention_days, next_run_time, last_status, last_message, password_mode, password_value, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, '', ?, ?, ?, ?)`
    )
      .bind(
        uid,
        vaultId,
        params.type,
        params.storageIds,
        params.isEnabled ? 1 : 0,
        params.cronStrategy,
        params.cronExpression ?? "",
        params.includeVaultName ? 1 : 0,
        params.retentionDays ?? 10,
        nextRun,
        params.passwordMode ?? 0,
        params.passwordValue ?? "",
        now,
        now
      )
      .run();

    const newId = Number(res.meta?.last_row_id ?? 0);
    const createdRow = (await this.env.DB.prepare(
      "SELECT * FROM backup_config WHERE id = ? AND uid = ?"
    )
      .bind(newId, uid)
      .first<BackupConfigRow>())!;
    return this.rowToConfigDTO(createdRow, params.vault);
  }

  async deleteConfig(uid: number, id: number): Promise<void> {
    await this.env.DB.batch([
      this.env.DB.prepare("DELETE FROM backup_history WHERE config_id = ? AND uid = ?").bind(id, uid),
      this.env.DB.prepare("DELETE FROM backup_config WHERE id = ? AND uid = ?").bind(id, uid),
    ]);
  }

  async listHistory(
    uid: number,
    configId: number,
    page?: number,
    pageSize?: number
  ): Promise<ListResult<BackupHistoryDTO>> {
    const pager = normalizePager(page, pageSize, this.config.app.maxPageSize);
    const cnt = await this.env.DB.prepare(
      "SELECT COUNT(*) AS cnt FROM backup_history WHERE uid = ? AND config_id = ?"
    )
      .bind(uid, configId)
      .first<{ cnt: number }>();

    const rows = await this.env.DB.prepare(
      "SELECT * FROM backup_history WHERE uid = ? AND config_id = ? ORDER BY id DESC LIMIT ? OFFSET ?"
    )
      .bind(uid, configId, pager.pageSize, pager.offset)
      .all<{
        id: number;
        uid: number;
        config_id: number;
        storage_id: number;
        type: string;
        start_time: string | null;
        end_time: string | null;
        status: number;
        file_size: number;
        file_count: number;
        message: string;
        file_path: string;
        password: string;
        created_at: string | null;
        updated_at: string | null;
      }>();

    return {
      list: (rows.results ?? []).map((r) => ({
        id: r.id,
        uid: r.uid,
        configId: r.config_id,
        storageId: r.storage_id,
        type: r.type,
        startTime: formatTimex(r.start_time),
        endTime: formatTimex(r.end_time),
        status: r.status,
        fileSize: r.file_size,
        fileCount: r.file_count,
        message: r.message,
        filePath: r.file_path,
        password: r.password,
        createdAt: formatTimex(r.created_at),
        updatedAt: formatTimex(r.updated_at),
      })),
      pager: { page: pager.page, pageSize: pager.pageSize, totalRows: cnt?.cnt ?? 0 },
    };
  }

  /** 执行单个备份/镜像任务（支持 full/incremental ZIP 归档上传或 sync 单向镜像） */
  async execute(uid: number, configId: number, nowMs: number = Date.now()): Promise<void> {
    const cfg = await this.env.DB.prepare(
      "SELECT * FROM backup_config WHERE id = ? AND uid = ?"
    )
      .bind(configId, uid)
      .first<BackupConfigRow>();
    if (!cfg) throw Codes.ErrorBackupConfigNotFound;

    // 显式拦截未实现的加密归档模式，杜绝静默上传明文压缩包
    if (cfg.password_mode > 0) {
      throw Codes.ErrorBackupTaskFailed.withDetails(
        "Encrypted ZIP backup is not supported on Cloudflare Workers; please disable backup password"
      );
    }

    const vault = await this.vaultSvc.getById(uid, cfg.vault_id);
    if (!vault) throw Codes.ErrorVaultNotFound;

    let storageIds: number[] = [];
    try {
      const parsed = JSON.parse(cfg.storage_ids);
      if (Array.isArray(parsed)) storageIds = parsed.map(Number).filter((n) => n > 0);
    } catch {
      storageIds = cfg.storage_ids
        .split(",")
        .map((s) => Number.parseInt(s.trim(), 10))
        .filter((n) => n > 0);
    }
    if (storageIds.length === 0) throw Codes.ErrorBackupStorageIDInvalid;

    // 预先解析可用存储目标，全部被禁用或删除时立即失败，不误报 success
    const enabledStorages: { id: number; remoteCfg: Parameters<typeof uploadToRemoteStorage>[0] }[] = [];
    for (const sid of storageIds) {
      const st = await this.storageSvc.getById(uid, sid);
      if (!st || st.is_enabled !== 1) continue;
      enabledStorages.push({
        id: sid,
        remoteCfg: {
          type: st.type,
          endpoint: st.endpoint,
          region: st.region,
          accountId: st.account_id,
          bucketName: st.bucket_name,
          accessKeyId: st.access_key_id,
          accessKeySecret: st.access_key_secret,
          customPath: st.custom_path,
          user: st.user,
          password: st.password,
        },
      });
    }
    if (enabledStorages.length === 0) {
      throw Codes.ErrorBackupStorageIDInvalid.withDetails("No enabled storage available for backup");
    }

    // 并发防重入锁（条件 UPDATE，避免手动触发与定时 alarm 并发叠跑；15 分钟超时自愈防死锁）
    const startTime = formatTimex(nowMs)!;
    const staleBefore = formatTimex(nowMs - BACKUP_LOCK_STALE_MS)!;
    const prevLastRunMs =
      cfg.type === "incremental" ? parseUtcTimeMs(cfg.last_run_time) : null;

    const lockRes = await this.env.DB.prepare(
      `UPDATE backup_config
       SET last_status = 1, last_run_time = ?, updated_at = ?
       WHERE id = ? AND uid = ? AND (last_status != 1 OR updated_at IS NULL OR updated_at < ?)`
    )
      .bind(startTime, startTime, cfg.id, uid, staleBefore)
      .run();
    if ((lockRes.meta?.changes ?? 0) === 0) {
      throw Codes.ErrorBackupTaskFailed.withDetails("Backup task is already running");
    }

    const notes =
      prevLastRunMs !== null
        ? await this.env.DB.prepare(
            "SELECT path, content FROM note WHERE uid = ? AND vault_id = ? AND action != 'delete' AND updated_timestamp > ?"
          )
            .bind(uid, cfg.vault_id, prevLastRunMs)
            .all<{ path: string; content: string }>()
        : await this.env.DB.prepare(
            "SELECT path, content FROM note WHERE uid = ? AND vault_id = ? AND action != 'delete'"
          )
            .bind(uid, cfg.vault_id)
            .all<{ path: string; content: string }>();

    const files =
      prevLastRunMs !== null
        ? await this.env.DB.prepare(
            "SELECT path, save_path, size FROM file WHERE uid = ? AND vault_id = ? AND action != 'delete' AND updated_timestamp > ?"
          )
            .bind(uid, cfg.vault_id, prevLastRunMs)
            .all<{ path: string; save_path: string; size: number }>()
        : await this.env.DB.prepare(
            "SELECT path, save_path, size FROM file WHERE uid = ? AND vault_id = ? AND action != 'delete'"
          )
            .bind(uid, cfg.vault_id)
            .all<{ path: string; save_path: string; size: number }>();

    const vaultPrefix = cfg.include_vault_name === 1 ? `${vault.vault}/` : "";
    let overallOk = true;
    let lastMsg = "success";

    try {
      if (cfg.type === "sync") {
        for (const target of enabledStorages) {
          try {
            let totalBytes = 0;
            let count = 0;
            for (const n of notes.results ?? []) {
              const bytes = backupTextEncoder.encode(n.content);
              await uploadToRemoteStorage(
                target.remoteCfg,
                `${vaultPrefix}${n.path}`,
                bytes,
                "text/markdown; charset=utf-8"
              );
              totalBytes += bytes.byteLength;
              count++;
            }
            for (const f of files.results ?? []) {
              const obj = await this.env.BUCKET.get(f.save_path);
              if (!obj) continue;
              const bytes = new Uint8Array(await obj.arrayBuffer());
              await uploadToRemoteStorage(
                target.remoteCfg,
                `${vaultPrefix}${f.path}`,
                bytes,
                guessContentType(f.path)
              );
              totalBytes += bytes.byteLength;
              count++;
            }
            const endTime = nowTimex();
            await this.recordHistory(
              uid,
              cfg.id,
              target.id,
              cfg.type,
              startTime,
              endTime,
              2,
              totalBytes,
              count,
              "sync completed",
              vaultPrefix
            );
          } catch (e) {
            overallOk = false;
            lastMsg = e instanceof Error ? e.message : String(e);
            await this.recordHistory(uid, cfg.id, target.id, cfg.type, startTime, nowTimex(), 3, 0, 0, lastMsg, "");
          }
        }
      } else {
        // ZIP 归档仅打包一次并在所有目标存储间复用；媒体类采用 level:0、文本类采用 level:1，并设置体积上限防 OOM
        const zipEntries: Zippable = {};
        let totalRawBytes = 0;
        let count = 0;

        for (const n of notes.results ?? []) {
          const bytes = backupTextEncoder.encode(n.content);
          totalRawBytes += bytes.byteLength;
          if (totalRawBytes > MAX_BACKUP_ARCHIVE_BYTES) {
            throw new Error(
              `Backup payload exceeds ${Math.floor(MAX_BACKUP_ARCHIVE_BYTES / (1024 * 1024))}MB archive limit; please use 'sync' mode`
            );
          }
          zipEntries[`${vaultPrefix}${n.path}`] = [bytes, { level: 1 }];
          count++;
        }

        for (const f of files.results ?? []) {
          if (totalRawBytes + Math.max(0, f.size) > MAX_BACKUP_ARCHIVE_BYTES) {
            throw new Error(
              `Backup payload exceeds ${Math.floor(MAX_BACKUP_ARCHIVE_BYTES / (1024 * 1024))}MB archive limit; please use 'sync' mode`
            );
          }
          const obj = await this.env.BUCKET.get(f.save_path);
          if (!obj) continue;
          const bytes = new Uint8Array(await obj.arrayBuffer());
          totalRawBytes += bytes.byteLength;
          if (totalRawBytes > MAX_BACKUP_ARCHIVE_BYTES) {
            throw new Error(
              `Backup payload exceeds ${Math.floor(MAX_BACKUP_ARCHIVE_BYTES / (1024 * 1024))}MB archive limit; please use 'sync' mode`
            );
          }
          const level = PRECOMPRESSED_EXTS.has(getFileExt(f.path)) ? 0 : 1;
          zipEntries[`${vaultPrefix}${f.path}`] = [bytes, { level }];
          count++;
        }

        const zipped = zipSync(zipEntries);
        const stamp = new Date().toISOString().replace(/[:.]/g, "-");
        const archiveName = `backup_${vault.vault}_${cfg.type}_${stamp}.zip`;

        for (const target of enabledStorages) {
          try {
            await uploadToRemoteStorage(target.remoteCfg, archiveName, zipped, "application/zip");
            const endTime = nowTimex();
            await this.recordHistory(
              uid,
              cfg.id,
              target.id,
              cfg.type,
              startTime,
              endTime,
              2,
              zipped.byteLength,
              count,
              "backup archive uploaded",
              archiveName
            );
          } catch (e) {
            overallOk = false;
            lastMsg = e instanceof Error ? e.message : String(e);
            await this.recordHistory(uid, cfg.id, target.id, cfg.type, startTime, nowTimex(), 3, 0, 0, lastMsg, "");
          }
        }
      }
    } catch (e) {
      overallOk = false;
      lastMsg = e instanceof Error ? e.message : String(e);
      await this.recordHistory(
        uid,
        cfg.id,
        enabledStorages[0].id,
        cfg.type,
        startTime,
        nowTimex(),
        3,
        0,
        0,
        lastMsg,
        ""
      );
    }

    const finishMs = Math.max(Date.now(), nowMs);
    const nextRun =
      cfg.is_enabled === 1
        ? calcNextRunTimeSafe(cfg.cron_strategy, cfg.cron_expression, finishMs)
        : null;
    await this.env.DB.prepare(
      "UPDATE backup_config SET last_status = ?, last_message = ?, next_run_time = ?, updated_at = ? WHERE id = ?"
    )
      .bind(overallOk ? 2 : 3, lastMsg, nextRun, formatTimex(finishMs)!, cfg.id)
      .run();

    // 按配置保留天数清理过期备份历史记录
    if (cfg.retention_days > 0) {
      const cutoff = formatTimex(finishMs - cfg.retention_days * 86400 * 1000)!;
      await this.env.DB.prepare(
        "DELETE FROM backup_history WHERE uid = ? AND config_id = ? AND created_at < ?"
      )
        .bind(uid, cfg.id, cutoff)
        .run()
        .catch(() => {});
    }
  }

  private async recordHistory(
    uid: number,
    configId: number,
    storageId: number,
    type: string,
    startTime: string,
    endTime: string,
    status: number,
    fileSize: number,
    fileCount: number,
    message: string,
    filePath: string
  ): Promise<void> {
    const now = nowTimex();
    await this.env.DB.prepare(
      `INSERT INTO backup_history
        (uid, config_id, storage_id, type, start_time, end_time, status, file_size, file_count, message, file_path, password, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?)`
    )
      .bind(uid, configId, storageId, type, startTime, endTime, status, fileSize, fileCount, message, filePath, now, now)
      .run();
  }

  /** 定时扫描并执行已到期的计划备份任务（供 Durable Object alarm 与 Cron 复用） */
  async runDueBackups(nowMs: number = Date.now()): Promise<number> {
    const now = formatTimex(nowMs)!;
    const rows = await this.env.DB.prepare(
      `SELECT id, uid, cron_strategy, cron_expression
       FROM backup_config
       WHERE is_enabled = 1 AND next_run_time IS NOT NULL AND next_run_time != '' AND next_run_time <= ?`
    )
      .bind(now)
      .all<{ id: number; uid: number; cron_strategy: string; cron_expression: string }>();

    let executed = 0;
    for (const r of rows.results ?? []) {
      try {
        await this.execute(r.uid, r.id, nowMs);
      } catch (err) {
        // 前置校验失败（如笔记库已删除或存储配置无效）时必须推进 next_run_time，防止 alarm 陷入紧循环重试
        const errMsg = err instanceof Error ? err.message : String(err);
        const fallbackNext = calcNextRunTimeSafe(r.cron_strategy, r.cron_expression, nowMs);
        await this.env.DB.prepare(
          "UPDATE backup_config SET last_status = 3, last_message = ?, next_run_time = ?, updated_at = ? WHERE id = ?"
        )
          .bind(errMsg, fallbackNext, now, r.id)
          .run()
          .catch(() => {});
      }
      executed++;
    }
    return executed;
  }

  /** 分批清理过期备份历史，防止 backup_history 无限膨胀 */
  async cleanupExpiredHistory(defaultRetentionDays = 30): Promise<number> {
    const cutoff = formatTimex(Date.now() - Math.max(1, defaultRetentionDays) * 86400 * 1000)!;
    let total = 0;
    for (let round = 0; round < 10; round++) {
      const res = await this.env.DB.prepare(
        `DELETE FROM backup_history
         WHERE id IN (SELECT id FROM backup_history WHERE created_at < ? LIMIT 500)`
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
