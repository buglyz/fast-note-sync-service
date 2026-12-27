import { loadRuntimeConfig, type Env } from "../types/env";
import { parseTimexUtcMs } from "../lib/cron";
import { formatTimex, parseDurationMs } from "../lib/time";
import { BackupService } from "./backup-service";
import { FileService } from "./file-service";
import { GitSyncService } from "./git-sync-service";
import { NoteService } from "./note-service";
import { SyncLogService } from "./sync-log-service";
import { TokenService } from "./token-service";

/** 每日数据留存清理周期（24 小时） */
export const MAINTENANCE_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** 防止已到期或异常配置引起紧循环唤醒的最小闹钟延迟（5 秒） */
export const MIN_ALARM_DELAY_MS = 5 * 1000;

/** Git 变更防抖延迟闹钟的最小保护间隔（1 秒） */
export const MIN_GIT_ALARM_DELAY_MS = 1000;

export interface PendingGitSyncJob {
  configId: number;
  uid: number;
  vaultId: number;
  dueAtMs: number;
}

export interface MaintenanceRunResult {
  backupsExecuted: number;
  notesCleaned: number;
  filesCleaned: number;
  logsCleaned: number;
  tokenLogsCleaned: number;
  backupHistoriesCleaned: number;
  gitHistoriesCleaned: number;
  tempUploadsCleaned: number;
  cleanupRan: boolean;
}

export interface NextAlarmPlan {
  nextAlarmMs: number;
  nextAlarmAt: string;
  reason: "git" | "backup" | "maintenance";
  nextGitSyncMs: number | null;
  nextGitSyncAt: string | null;
  nextBackupMs: number | null;
  nextBackupAt: string | null;
  nextMaintenanceMs: number;
  nextMaintenanceAt: string;
}

/** 扫描并清理 R2 中超时的孤立分片对象（temp/uploads/*） */
async function cleanupOrphanR2TempUploads(
  env: Env,
  timeoutStr: string,
  nowMs: number
): Promise<number> {
  if (typeof env.BUCKET.list !== "function") return 0;
  const ttlMs = parseDurationMs(timeoutStr, 24 * 60 * 60 * 1000);
  const cutoffMs = nowMs - Math.max(60_000, ttlMs);
  let cursor: string | undefined;
  let cleaned = 0;

  for (let page = 0; page < 5; page++) {
    const listed = await env.BUCKET.list({
      prefix: "temp/uploads/",
      limit: 200,
      ...(cursor ? { cursor } : {}),
    });
    const expiredKeys: string[] = [];
    for (const obj of listed.objects ?? []) {
      const uploadedMs =
        obj.uploaded instanceof Date ? obj.uploaded.getTime() : Number(obj.uploaded ?? 0);
      if (uploadedMs > 0 && uploadedMs < cutoffMs) {
        expiredKeys.push(obj.key);
      }
    }
    if (expiredKeys.length > 0) {
      await env.BUCKET.delete(expiredKeys).catch(() => {});
      cleaned += expiredKeys.length;
    }
    if (!listed.truncated || !listed.cursor) break;
    cursor = listed.cursor;
  }
  return cleaned;
}

/**
 * 执行定时维护任务（供 Durable Object alarm 与可选 Cron Triggers 复用）
 */
export async function runScheduledMaintenance(
  env: Env,
  options?: { runCleanup?: boolean; nowMs?: number }
): Promise<MaintenanceRunResult> {
  const config = await loadRuntimeConfig(env);
  const nowMs = options?.nowMs ?? Date.now();
  const runCleanup = options?.runCleanup !== false;

  const backupSvc = new BackupService(env, config);
  const backupPromise = backupSvc.runDueBackups(nowMs).catch(() => 0);

  if (!runCleanup) {
    const backupsExecuted = await backupPromise;
    return {
      backupsExecuted,
      notesCleaned: 0,
      filesCleaned: 0,
      logsCleaned: 0,
      tokenLogsCleaned: 0,
      backupHistoriesCleaned: 0,
      gitHistoriesCleaned: 0,
      tempUploadsCleaned: 0,
      cleanupRan: false,
    };
  }

  const [
    backupsRes,
    notesRes,
    filesRes,
    logsRes,
    tokenLogsRes,
    backupHistRes,
    gitHistRes,
    tempUploadsRes,
  ] = await Promise.allSettled([
    backupPromise,
    new NoteService(env, config).cleanupExpiredSoftDeletes(config.app.softDeleteRetentionTime),
    new FileService(env, config).cleanupExpiredSoftDeletes(config.app.softDeleteRetentionTime),
    new SyncLogService(env).cleanupExpired(config.app.syncLogRetentionTime),
    new TokenService(env, config).cleanupExpiredLogs(config.app.syncLogRetentionTime),
    backupSvc.cleanupExpiredHistory(30),
    new GitSyncService(env, config).cleanupExpiredHistory(30),
    cleanupOrphanR2TempUploads(env, config.app.uploadSessionTimeout, nowMs),
  ]);

  return {
    backupsExecuted: backupsRes.status === "fulfilled" ? backupsRes.value : 0,
    notesCleaned: notesRes.status === "fulfilled" ? notesRes.value : 0,
    filesCleaned: filesRes.status === "fulfilled" ? filesRes.value : 0,
    logsCleaned: logsRes.status === "fulfilled" ? logsRes.value : 0,
    tokenLogsCleaned: tokenLogsRes.status === "fulfilled" ? tokenLogsRes.value : 0,
    backupHistoriesCleaned: backupHistRes.status === "fulfilled" ? backupHistRes.value : 0,
    gitHistoriesCleaned: gitHistRes.status === "fulfilled" ? gitHistRes.value : 0,
    tempUploadsCleaned: tempUploadsRes.status === "fulfilled" ? tempUploadsRes.value : 0,
    cleanupRan: true,
  };
}

/**
 * 综合待执行 Git 延迟任务、D1 已启用最早计划备份时间与每日留存清理周期，计算下一次 Durable Object alarm 触发点
 */
export async function computeNextAlarmPlan(
  env: Env,
  opts: {
    lastMaintenanceMs: number;
    pendingGitSyncs?: Record<string, PendingGitSyncJob>;
    nowMs?: number;
  }
): Promise<NextAlarmPlan> {
  const nowMs = opts.nowMs ?? Date.now();
  const minAllowedMs = nowMs + MIN_ALARM_DELAY_MS;

  const rawMaintenanceMs =
    opts.lastMaintenanceMs > 0
      ? opts.lastMaintenanceMs + MAINTENANCE_INTERVAL_MS
      : nowMs + MAINTENANCE_INTERVAL_MS;
  const nextMaintenanceMs = Math.max(rawMaintenanceMs, minAllowedMs);

  let nextBackupMs: number | null = null;
  try {
    const row = await env.DB.prepare(
      `SELECT MIN(next_run_time) AS earliest
       FROM backup_config
       WHERE is_enabled = 1 AND next_run_time IS NOT NULL AND next_run_time != ''`
    ).first<{ earliest: string | null }>();
    nextBackupMs = parseTimexUtcMs(row?.earliest);
  } catch {
    nextBackupMs = null;
  }

  let nextGitSyncMs: number | null = null;
  for (const job of Object.values(opts.pendingGitSyncs ?? {})) {
    if (!job || !Number.isFinite(job.dueAtMs)) continue;
    if (nextGitSyncMs === null || job.dueAtMs < nextGitSyncMs) {
      nextGitSyncMs = job.dueAtMs;
    }
  }

  let nextAlarmMs = nextMaintenanceMs;
  let reason: "git" | "backup" | "maintenance" = "maintenance";

  if (nextBackupMs !== null) {
    const clampedBackupMs = Math.max(nextBackupMs, minAllowedMs);
    if (clampedBackupMs <= nextAlarmMs) {
      nextAlarmMs = clampedBackupMs;
      reason = "backup";
    }
  }

  if (nextGitSyncMs !== null) {
    const clampedGitMs = Math.max(nextGitSyncMs, nowMs + MIN_GIT_ALARM_DELAY_MS);
    if (clampedGitMs <= nextAlarmMs) {
      nextAlarmMs = clampedGitMs;
      reason = "git";
    }
  }

  return {
    nextAlarmMs,
    nextAlarmAt: formatTimex(nextAlarmMs)!,
    reason,
    nextGitSyncMs,
    nextGitSyncAt: formatTimex(nextGitSyncMs),
    nextBackupMs,
    nextBackupAt: formatTimex(nextBackupMs),
    nextMaintenanceMs,
    nextMaintenanceAt: formatTimex(nextMaintenanceMs)!,
  };
}
