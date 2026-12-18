/** 运行中的任务超过这段时间没有续期，健康检查按停滞告警。 */
export const JOB_STALE_AFTER_MS = 6 * 60_000;

// 定时续期最长两分钟一次，漏掉一次仍在健康检查阈值以内。
const JOB_LEASE_RENEWAL_MAX_INTERVAL_MS = JOB_STALE_AFTER_MS / 3;

/** 续期间隔取租期的三分之一，租期再长也不超过上限，避免正常任务被报为停滞。 */
export function jobLeaseRenewalIntervalMs(leaseMs: number): number {
  return Math.min(
    JOB_LEASE_RENEWAL_MAX_INTERVAL_MS,
    Math.max(1_000, Math.floor(leaseMs / 3)),
  );
}
