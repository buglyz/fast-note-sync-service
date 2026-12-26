/**
 * 墓碑闸门（复刻 internal/service/stale_guard.go）
 * 防止本地同步状态丢失后的旧数据重报将服务端已删除资源“复活”
 */

const STALE_REVIVE_TOLERANCE_MS = 5 * 60 * 1000;

export function isStaleRevive(mtime: number, ctime: number, deletedAt: number): boolean {
  if (deletedAt <= 0) return false;
  const fresh = (ts: number) => ts > 0 && ts >= deletedAt - STALE_REVIVE_TOLERANCE_MS;
  return !fresh(mtime) && !fresh(ctime);
}
