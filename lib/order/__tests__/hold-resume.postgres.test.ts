import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { holdFactoryOrder, resumeFactoryOrder } from '@/lib/order/admin-workflow';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/notification/dispatch', () => ({ dispatchNotification: vi.fn() }));

const url = process.env.DATABASE_URL;
const isolated = !!url && url === process.env.E2E_DATABASE_URL && new URL(url).pathname.slice(1) === process.env.E2E_DATABASE_CONFIRM_DATABASE && /_e2e_/.test(new URL(url).pathname);
const pg = isolated ? describe : describe.skip;
const prefix = `holdresume_${randomUUID().replaceAll('-', '')}`;
const admin = { id: `${prefix}_admin`, role: 'ADMIN' as const };

async function releasedOrder() {
  return db.order.create({
    data: {
      orderNo: `HOLD-${randomUUID()}`, customName: '暂停恢复回归', submitterId: admin.id, createdById: admin.id, submitterRole: 'SALES', settlementType: 'EXTERNAL_SALES', status: 'RELEASED',
      requiresOutsource: true,
      items: { create: [{
        name: '甲款', sequence: 1, quantity: 500, craft: 'PRINT', crafts: [],
        pricingRoute: 'COLOR_PRINT', productStructure: 'STANDARD_ENVELOPE', foilTechnique: 'NONE', hasLocalFoil: false,
      }] },
    },
  });
}

async function hold(orderId: string, reasonCode: 'PAPER_OUT' | 'DESIGN_ERROR', reasonNote: string) {
  await holdFactoryOrder({ orderId, reasonCode, reasonNote, affectedFigs: [], idempotencyKey: randomUUID() }, admin);
  return db.orderWorkflowDecision.findFirstOrThrow({ where: { orderId, action: 'HOLD' }, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] });
}

function resumeInput(orderId: string, holdDecisionId: string, resolution: string) {
  return { orderId, holdDecisionId, recoveryEvidence: { resolution }, note: resolution, idempotencyKey: randomUUID() };
}

async function state(orderId: string) {
  const order = await db.order.findUniqueOrThrow({ where: { id: orderId }, select: { status: true, revision: true } });
  const resumes = await db.orderWorkflowDecision.count({ where: { orderId, action: 'RESUME' } });
  const logs = await db.orderLog.count({ where: { orderId, action: 'FACTORY_RESUMED' } });
  return { ...order, resumes, logs };
}

pg.sequential('恢复生产核对对应的暂停记录 · PostgreSQL', { timeout: 30_000 }, () => {
  beforeAll(async () => {
    await db.user.create({ data: { id: admin.id, role: 'ADMIN', username: admin.id, displayName: '暂停管理员', password: 'not-a-login-hash' } });
  });

  it('恢复后因新原因再次暂停，上一次的处理说明不能解除新暂停', async () => {
    const order = await releasedOrder();
    const paper = await hold(order.id, 'PAPER_OUT', '缺纸');
    const stale = resumeInput(order.id, paper.id, '纸张已经到厂');
    await resumeFactoryOrder(resumeInput(order.id, paper.id, '已换用库存纸张'), admin);
    const design = await hold(order.id, 'DESIGN_ERROR', '设计图有误');
    const before = await state(order.id);

    await expect(resumeFactoryOrder(stale, admin)).rejects.toMatchObject({ code: 'HOLD_CHANGED' });
    expect(before).toMatchObject({ status: 'ON_HOLD', resumes: 1, logs: 1 });
    expect(await state(order.id)).toEqual(before);

    await resumeFactoryOrder({ ...stale, holdDecisionId: design.id, recoveryEvidence: { resolution: '已更换正确设计图' }, note: null }, admin);
    expect(await state(order.id)).toMatchObject({ status: 'RELEASED', resumes: 2, logs: 2 });
  });

  it('已成功的恢复请求重试返回原结果，不影响之后的新暂停', async () => {
    const order = await releasedOrder();
    const paper = await hold(order.id, 'PAPER_OUT', '缺纸');
    const input = resumeInput(order.id, paper.id, '纸张已经到厂');
    await expect(resumeFactoryOrder(input, admin)).resolves.toMatchObject({ status: 'RELEASED', idempotentReplay: false });
    await hold(order.id, 'DESIGN_ERROR', '设计图有误');
    const before = await state(order.id);
    await expect(resumeFactoryOrder(input, admin)).resolves.toMatchObject({ status: 'RELEASED', idempotentReplay: true });
    expect(await state(order.id)).toEqual(before);
    expect(before.status).toBe('ON_HOLD');
  });

  it('其他工单的暂停记录不能用于恢复', async () => {
    const order = await releasedOrder();
    await hold(order.id, 'PAPER_OUT', '缺纸');
    const other = await releasedOrder();
    const otherHold = await hold(other.id, 'PAPER_OUT', '缺纸');
    await expect(resumeFactoryOrder(resumeInput(order.id, otherHold.id, '纸张已经到厂'), admin)).rejects.toMatchObject({ code: 'HOLD_CHANGED' });
    expect(await state(order.id)).toMatchObject({ status: 'ON_HOLD', resumes: 0 });
  });
});
