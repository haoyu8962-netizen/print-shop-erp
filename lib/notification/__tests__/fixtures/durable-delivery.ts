import { randomUUID } from 'node:crypto';
import type { NotificationEvent } from '../../events';
import { BackgroundJobAttemptStatus, BackgroundJobQueue, BackgroundJobStatus } from '@/generated/prisma/enums';
import { handleNotificationJob } from '@/lib/background-jobs/notification';
import { completeBackgroundJob, failBackgroundJob } from '@/lib/background-jobs/repository';
import { BACKGROUND_JOB_TYPES, type ClaimedBackgroundJob } from '@/lib/background-jobs/types';
import { db } from '@/lib/db';

/** 建一个启用的企业微信群；地址只用于区分目标，发送由套件内的假实现接管。 */
export async function createGroup(prefix: string, name: string) {
  const key = `${prefix}_${name}`;
  return db.notificationChannel.create({
    data: {
      channelKey: key,
      channelName: key,
      webhookUrl: `https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=${key}`,
      isActive: true,
    },
  });
}

/** 改写某事件的推送规则，返回恢复原状的函数。规则按事件唯一，各用例依次执行。 */
export async function replaceRule(eventType: NotificationEvent, channelIds: string[], messageTemplate: string) {
  const before = await db.notificationRule.findUnique({ where: { eventType } });
  const data = { channelIds, messageTemplate, isActive: true };
  await db.notificationRule.upsert({ where: { eventType }, create: { eventType, ...data }, update: data });
  return async () => {
    if (!before) {
      await db.notificationRule.delete({ where: { eventType } });
      return;
    }
    await db.notificationRule.update({
      where: { eventType },
      data: { channelIds: before.channelIds, messageTemplate: before.messageTemplate, isActive: before.isActive },
    });
  };
}

export async function createNotificationJob(event: NotificationEvent, payload: Record<string, string | number>, maxAttempts = 4) {
  return db.backgroundJob.create({
    data: {
      type: BACKGROUND_JOB_TYPES.NOTIFICATION,
      queue: BackgroundJobQueue.LIGHT,
      dedupeKey: `notification:${event}:${randomUUID()}`,
      payload: { event, payload },
      maxAttempts,
      // 推迟到很久以后，避免同库的其他进程领走本用例的任务。
      availableAt: new Date('2099-01-01T00:00:00Z'),
    },
  });
}

/** 只领取指定任务，其余字段与正式领取一致。 */
export async function claimJob(jobId: string): Promise<ClaimedBackgroundJob> {
  const workerId = `test:${randomUUID()}`;
  const claimedAt = new Date();
  const job = await db.backgroundJob.update({
    where: { id: jobId, status: { in: [BackgroundJobStatus.PENDING, BackgroundJobStatus.RUNNING] } },
    data: {
      status: BackgroundJobStatus.RUNNING,
      attempts: { increment: 1 },
      lockedBy: workerId,
      lockedAt: claimedAt,
      heartbeatAt: claimedAt,
    },
  });
  await db.backgroundJobAttempt.create({
    data: { jobId, attempt: job.attempts, workerId, status: BackgroundJobAttemptStatus.RUNNING },
  });
  return {
    id: job.id,
    type: job.type,
    queue: job.queue,
    dedupeKey: job.dedupeKey,
    payload: job.payload,
    attempts: job.attempts,
    maxAttempts: job.maxAttempts,
    workerId,
    claimedAt,
  };
}

/** 领取并执行一次，按正式流程写回任务结果。 */
export async function runJobOnce(jobId: string) {
  const job = await claimJob(jobId);
  try {
    await completeBackgroundJob(job, await handleNotificationJob(job));
  } catch (error) {
    await failBackgroundJob(job, error);
  }
  return db.backgroundJob.findUniqueOrThrow({ where: { id: jobId } });
}

export const deliveryLogs = (deliveryKey: string) =>
  db.notificationLog.findMany({ where: { deliveryKey }, orderBy: { createdAt: 'asc' } });

export async function deliveryLog(deliveryKey: string, channelId: string) {
  return db.notificationLog.findUniqueOrThrow({ where: { deliveryKey_channelId: { deliveryKey, channelId } } });
}
