import { randomUUID } from 'node:crypto';
import { expect, vi } from 'vitest';
import { postgres } from '@/tests/regression/isolated-postgres';

vi.mock('server-only', () => ({}));

postgres('先覆盖尚未成功提醒的工单，排除已取消单和当天新写入的记录', async () => {
  const { db } = await import('@/lib/db');
  const { scanOverdueOrdersInTx, overdueReminderCounts } = await import('../overdue-scan');
  const rollback = new Error('撤销验证数据');
  await expect(db.$transaction(async tx => {
    const uid = randomUUID();
    await tx.user.create({ data: {
      id: uid, username: uid, displayName: '测试销售', role: 'SALES', password: 'not-a-login-hash',
    } });
    const ids = Array.from({ length: 6 }, (_, index) => uid + index);
    await tx.order.createMany({ data: ids.map((id, index) => ({
      id, orderNo: id, customName: '交期验证', status: index === 5 ? 'CANCELLED' as const : 'DRAFT' as const,
      settlementType: 'EXTERNAL_SALES' as const, submitterRole: 'SALES' as const,
      createdById: uid, submitterId: uid, promisedDate: new Date('2001-01-01T00:00:00Z'),
    })) });
    const channel = await tx.notificationChannel.create({ data: {
      channelKey: uid, channelName: '提醒验证', transport: 'WECOM_SMART_BOT', isActive: false,
    } });
    const today = new Date('2001-01-05T02:00:00Z');
    const tomorrow = new Date('2001-01-06T02:00:00Z');
    const initial = await scanOverdueOrdersInTx(tx, today, 3);
    expect(initial.remainingCount).toBe(2);
    const second = await scanOverdueOrdersInTx(tx, tomorrow, 3);
    expect(new Set([...initial.rows, ...second.rows].map(row => row.id)).size).toBe(5);

    const log = { channelId: channel.id, eventType: 'ORDER_OVERDUE', status: 'SUCCESS' as const, messageContent: '提醒验证' };
    await tx.notificationLog.createMany({ data: [
      { ...log, relatedOrderId: ids[0], sentAt: new Date('2001-01-03T01:00:00Z') },
      { ...log, relatedOrderId: ids[0], sentAt: new Date('2001-01-04T02:00:00Z') },
      { ...log, relatedOrderId: ids[1], sentAt: new Date('2001-01-04T01:00:00Z') },
      { ...log, relatedOrderId: ids[2], sentAt: new Date('2001-01-04T03:00:00Z') },
      { ...log, relatedOrderId: ids[3], status: 'FAILED' },
      { ...log, relatedOrderId: ids[4], sentAt: new Date('2001-01-04T16:00:00Z') },
    ] });
    const scan = await scanOverdueOrdersInTx(tx, today, 3);
    expect(await overdueReminderCounts(tx, today)).toEqual({ due: 5, neverSent: 2, missedThreeDays: 2 });
    expect(await overdueReminderCounts(tx, tomorrow)).toEqual({ due: 5, neverSent: 1, missedThreeDays: 1 });
    expect(scan.rows.map(row => row.id)).toEqual([ids[3], ids[4], ids[1]]);
    expect(scan.remainingCount).toBe(2);
    expect((await scanOverdueOrdersInTx(tx, tomorrow, 3)).rows.map(row => row.id)).toEqual([ids[3], ids[1], ids[0]]);
    throw rollback;
  }, { isolationLevel: 'RepeatableRead' })).rejects.toBe(rollback);
});

postgres.each([[4, 3], [230, 200], [400, 200], [615, 200]])(
  '待提醒 %i 张时每天最多 %i 张，同一天重试名单稳定，跨日覆盖所有待提醒工单',
  async (total, cap) => {
    const { db } = await import('@/lib/db');
    const { scanOverdueOrdersInTx } = await import('../overdue-scan');
    const rollback = new Error('撤销验证数据');
    await expect(db.$transaction(async tx => {
      const uid = randomUUID();
      await tx.user.create({ data: {
        id: uid, username: uid, displayName: '交期核对', role: 'SALES', password: 'not-a-login-hash',
      } });
      const ids = Array.from({ length: total }, (_, index) => `${uid}-${index}`);
      const order = {
        customName: '交期验证', status: 'DRAFT' as const, settlementType: 'EXTERNAL_SALES' as const,
        submitterRole: 'SALES' as const, createdById: uid, submitterId: uid, promisedDate: new Date('2001-01-01T00:00:00Z'),
      };
      await tx.order.createMany({ data: ids.map(id => ({ ...order, id, orderNo: id })) });
      async function verify(extra: number) {
        const covered = new Set<string>();
        for (let day = 0; day < Math.ceil(total / cap); day++) {
          const now = new Date(Date.UTC(2001, 0, 5 + day));
          const result = await scanOverdueOrdersInTx(tx, now, cap);
          expect(result.remainingCount).toBe(total + extra - cap);
          expect(new Set(result.rows.map(row => row.id)).size).toBe(cap);
          expect(await scanOverdueOrdersInTx(tx, now, cap)).toEqual(result);
          for (const row of result.rows) covered.add(row.id);
        }
        expect(covered).toEqual(new Set(ids));
      }
      await verify(0);
      const sent = await tx.order.create({ data: { ...order, orderNo: uid } });
      const channel = await tx.notificationChannel.create({ data: {
        channelKey: uid, channelName: '提醒验证', transport: 'WECOM_SMART_BOT', isActive: false,
      } });
      const log = { channelId: channel.id, eventType: 'ORDER_OVERDUE', messageContent: '提醒验证' };
      await tx.notificationLog.createMany({ data: [
        { ...log, relatedOrderId: sent.id, status: 'SUCCESS', sentAt: new Date('2001-01-03T02:00:00Z') },
        ...ids.slice(0, cap).map(id => ({ ...log, relatedOrderId: id, status: 'FAILED' as const })),
      ] });
      await verify(1);
      // 第一张始终没有成功记录。余下同一时间提醒过的工单只共享每天剩余的名额。
      await tx.notificationLog.createMany({ data: ids.slice(1).map(id => ({
        ...log, relatedOrderId: id, status: 'SUCCESS' as const, sentAt: new Date('2001-01-03T02:00:00Z'),
      })) });
      const covered = new Set<string>();
      for (let day = 0; day < Math.ceil(total / (cap - 1)); day++) {
        const result = await scanOverdueOrdersInTx(tx, new Date(Date.UTC(2001, 0, 5 + day)), cap);
        expect(result.rows[0].id).toBe(ids[0]);
        for (const row of result.rows) covered.add(row.id);
      }
      expect(covered).toEqual(new Set([...ids, sent.id]));
      throw rollback;
    }, { isolationLevel: 'RepeatableRead' })).rejects.toBe(rollback);
  },
);
