import { loadRuntimeConfig, type Env } from "../types/env";
import { parseTimexUtcMs } from "../lib/cron";
import { formatTimex } from "../lib/time";
import { BackupService } from "./backup-service";
import { FileService } from "./file-service";
import { NoteService } from "./note-service";
import { SyncLogService } from "./sync-log-service";

/** 每日数据留存清理周期（24 小时） */
export const MAINTENANCE_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** 防止已到期或异常配置引起紧循环唤醒的最小闹钟延迟（5 秒） */
export const MIN_ALARM_DELAY_MS = 5 * 1000;

export interface MaintenanceRunResult {
  backupsExecuted: number;
  notesCleaned: number;
  filesCleaned: number;
  logsCleaned: number;
  cleanupRan: boolean;
}

export interface NextAlarmPlan {
  nextAlarmMs: number;
  nextAlarmAt: string;
  reason: "backup" | "maintenance";
  nextBackupMs: number | null;
  nextBackupAt: string | null;
  nextMaintenanceMs: number;
  nextMaintenanceAt: string;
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

  const backupPromise = new BackupService(env, config)
    .runDueBackups(nowMs)
    .catch(() => 0);

  if (!runCleanup) {
    const backupsExecuted = await backupPromise;
    return {
      backupsExecuted,
      notesCleaned: 0,
      filesCleaned: 0,
      logsCleaned: 0,
      cleanupRan: false,
    };
  }

  const [backupsRes, notesRes, filesRes, logsRes] = await Promise.allSettled([
    backupPromise,
    new NoteService(env, config).cleanupExpiredSoftDeletes(config.app.softDeleteRetentionTime),
    new FileService(env, config).cleanupExpiredSoftDeletes(config.app.softDeleteRetentionTime),
    new SyncLogService(env).cleanupExpired(config.app.syncLogRetentionTime),
  ]);

  return {
    backupsExecuted: backupsRes.status === "fulfilled" ? backupsRes.value : 0,
    notesCleaned: notesRes.status === "fulfilled" ? notesRes.value : 0,
    filesCleaned: filesRes.status === "fulfilled" ? filesRes.value : 0,
    logsCleaned: logsRes.status === "fulfilled" ? logsRes.value : 0,
    cleanupRan: true,
  };
}

/**
 * 查询 D1 中已启用的最早计划备份时间，结合每日维护清理时间计算下一次 Durable Object alarm 触发点
 */
export async function computeNextAlarmPlan(
  env: Env,
  opts: { lastMaintenanceMs: number; nowMs?: number }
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

  let nextAlarmMs = nextMaintenanceMs;
  let reason: "backup" | "maintenance" = "maintenance";

  if (nextBackupMs !== null) {
    const clampedBackupMs = Math.max(nextBackupMs, minAllowedMs);
    if (clampedBackupMs <= nextMaintenanceMs) {
      nextAlarmMs = clampedBackupMs;
      reason = "backup";
    }
  }

  return {
    nextAlarmMs,
    nextAlarmAt: formatTimex(nextAlarmMs)!,
    reason,
    nextBackupMs,
    nextBackupAt: formatTimex(nextBackupMs),
    nextMaintenanceMs,
    nextMaintenanceAt: formatTimex(nextMaintenanceMs)!,
  };
}
