import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { Role } from '@/generated/prisma/enums';
import { db } from '@/lib/db';
import { createOrderChangeRequest, reviewOrderChangeRequest, withdrawOrderChangeRequest } from '../change-request';
import { createSubmittedOrder, readPricedOrder } from './fixtures/change-request-pricing';
import { createFixtureUser, disposableDatabase, type FixtureActor } from './fixtures/external-order';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/notification/dispatch', () => ({ dispatchNotification: vi.fn(), enqueueNotificationInTransaction: vi.fn() }));

const postgres = disposableDatabase ? describe : describe.skip;
const prefix = `change_resubmit_${randomUUID().replaceAll('-', '').slice(0, 12)}`;

postgres.sequential('申请没有收到结果后从原页再次提交 · 真实数据库', { timeout: 60_000 }, () => {
  let admin: FixtureActor;
  let sales: FixtureActor;
  let otherSales: FixtureActor;

  beforeAll(async () => {
    admin = await createFixtureUser(`${prefix}_admin`, Role.ADMIN, '重复申请管理员');
    sales = await createFixtureUser(`${prefix}_sales`, Role.SALES, '重复申请销售');
    otherSales = await createFixtureUser(`${prefix}_other`, Role.SALES, '其他销售');
  });

  const newOrder = (actor = sales) => createSubmittedOrder(actor, { quantities: [1000], unitsPerBag: 10, packaging: 'SINGLE_STYLE' });
  const command = async (orderId: string, type: 'MODIFY' | 'CANCEL', idempotencyKey: string) => {
    const order = await readPricedOrder(orderId);
    const versions = { orderId, idempotencyKey, expectedRevision: order.revision, expectedWorkOrderVersion: order.workOrderVersion, reason: '客户要求' };
    return type === 'CANCEL' ? { ...versions, type, items: [] }
      : { ...versions, type, modifyKind: 'QTY' as const, items: [{ operation: 'UPDATE' as const, itemId: order.items[0]!.id, quantity: 2000 }] };
  };
  const statuses = async (orderId: string) => (await db.orderChangeRequest.findMany({ where: { orderId }, orderBy: { createdAt: 'asc' } })).map((row) => row.status);

  it.each(['MODIFY', 'CANCEL'] as const)('%s 申请被驳回后，原页再次提交不生成新申请，重新填写可以再次申请', async (type) => {
    const orderId = await newOrder();
    const first = await command(orderId, type, randomUUID());
    const request = await createOrderChangeRequest(first, sales);
    await expect(createOrderChangeRequest(first, sales)).rejects.toThrow('该申请已经提交，请等待管理员处理');
    await reviewOrderChangeRequest({ requestId: request.id, decision: 'DENY', reviewRemark: '纸张已裁切', pendingChargeResolutions: [] }, admin);

    await expect(createOrderChangeRequest({ ...first, reason: '改了说明再提交' }, sales)).rejects.toThrow('已被驳回（纸张已裁切）');
    expect(await statuses(orderId)).toEqual(['DENIED']);

    await createOrderChangeRequest(await command(orderId, type, randomUUID()), sales);
    expect(await statuses(orderId)).toEqual(['DENIED', 'PENDING']);
  });

  it('申请撤回后，原页再次提交不生成新申请', async () => {
    const orderId = await newOrder();
    const first = await command(orderId, 'MODIFY', randomUUID());
    const request = await createOrderChangeRequest(first, sales);
    await withdrawOrderChangeRequest({ requestId: request.id }, sales);
    await expect(createOrderChangeRequest(first, sales)).rejects.toThrow('并已撤回');
    expect(await statuses(orderId)).toEqual(['WITHDRAWN']);
  });

  it('同一标识同时提交两次，只生成一条申请', async () => {
    const orderId = await newOrder();
    const first = await command(orderId, 'MODIFY', randomUUID());
    const results = await Promise.allSettled([createOrderChangeRequest(first, sales), createOrderChangeRequest(first, sales)]);
    expect(results.filter((row) => row.status === 'fulfilled')).toHaveLength(1);
    expect(await statuses(orderId)).toEqual(['PENDING']);
  });

  it('工单改由其他销售负责后，原销售再次提交不能看到驳回原因', async () => {
    const orderId = await newOrder();
    const first = await command(orderId, 'MODIFY', randomUUID());
    const request = await createOrderChangeRequest(first, sales);
    await reviewOrderChangeRequest({ requestId: request.id, decision: 'DENY', reviewRemark: '内部原因', pendingChargeResolutions: [] }, admin);
    await db.order.update({ where: { id: orderId }, data: { submitterId: otherSales.id } });
    await expect(createOrderChangeRequest(first, sales)).rejects.toThrow('只能修改自己提交的工单');
  });

  it('不同工单同时使用同一标识时，只保存一条，另一方提示标识失效', async () => {
    const id = randomUUID();
    const commands = [await command(await newOrder(), 'MODIFY', id), await command(await newOrder(otherSales), 'MODIFY', id)] as const;
    const results = await Promise.allSettled([createOrderChangeRequest(commands[0], sales), createOrderChangeRequest(commands[1], otherSales)]);
    const failed = results.filter((row) => row.status === 'rejected');
    expect(failed).toHaveLength(1);
    expect(failed[0]!.reason.message).toBe('申请标识已失效，请刷新页面后重新填写');
  });

  it('使用其他销售的申请标识时拒绝，不透露原申请内容', async () => {
    const first = await command(await newOrder(), 'MODIFY', randomUUID());
    await createOrderChangeRequest(first, sales);
    const otherOrder = await newOrder(otherSales);
    const reused = await command(otherOrder, 'MODIFY', first.idempotencyKey);
    await expect(createOrderChangeRequest(reused, otherSales)).rejects.toThrow('申请标识已失效，请刷新页面后重新填写');
    expect(await statuses(otherOrder)).toEqual([]);
  });
});
