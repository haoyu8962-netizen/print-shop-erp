import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { isolatedDatabase } from '@/lib/production/__tests__/fixtures/assigned-production';
import { getWorkerOrderDetail, listWorkerOrders } from '../worker-portal';

vi.mock('server-only', () => ({}));

const pg = isolatedDatabase ? describe : describe.skip;
const prefix = `worker_cancelled_${randomUUID().replaceAll('-', '')}`;
const admin = `${prefix}_admin`;
const sales = `${prefix}_sales`;
let machine: { id: string; role: 'WORKER' };
let packer: { id: string; role: 'WORKER' };

async function account(id: string, data: { role: 'ADMIN' | 'SALES' | 'WORKER'; workerType?: 'MACHINE' | 'PACKER'; machineType?: 'HAND_PRESS' }) {
  await db.user.create({ data: { id, username: id, password: 'not-a-login-hash', displayName: '取消工序验收', ...data } });
}

/** 非单负责人工单：局部烫金、打包和一条共享进度，按传入状态写入当前版本。 */
async function order(status: { partial: 'CANCELLED' | 'COMPLETED'; packing: 'CANCELLED' | 'COMPLETED'; progress: 'CANCELLED' | 'COMPLETED' }) {
  const craft = await db.craft.findUniqueOrThrow({ where: { code: 'FLAT_FOIL_PARTIAL' } });
  const created = await db.order.create({ data: { orderNo: `${prefix}-${randomUUID()}`, customName: '取消工序验收', submitterId: sales, createdById: admin, submitterRole: 'SALES', settlementType: 'EXTERNAL_SALES',
    status: 'CONFIRMED',
    items: { create: { name: '验收款', sequence: 1, fig: 1, quantity: 1000, craft: 'PARTIAL', pricingRoute: 'CUSTOM_SINGLE_FLAT_FOIL', productStructure: 'STANDARD_ENVELOPE', foilTechnique: 'FLAT', frontFoilColors: ['亚金'], crafts: [craft.id], paperType: '珠光纸' } } },
  include: { items: true } });
  await db.productionOperation.create({ data: { orderId: created.id, operationType: 'PARTIAL', unit: 'PER_PASS', plannedQty: 1000, status: status.partial } });
  await db.productionOperation.create({ data: { orderId: created.id, operationType: 'PACKING', unit: 'PER_BAG', plannedQty: 1000, status: status.packing } });
  await db.productionProgressStep.create({ data: { orderId: created.id, orderItemId: created.items[0].id, craftId: craft.id, craftCode: craft.code, craftName: craft.name, plannedQty: 1000, status: status.progress } });
  return created;
}

async function card(worker: { id: string; role: 'WORKER' }, orderNo: string) {
  const { rows, total } = await listWorkerOrders(worker, { q: orderNo });
  return { total, steps: rows.map(row => `${row.completedOperationCount}/${row.operationCount}`) };
}

pg.sequential('师傅工单列表与详情使用同一有效工序条件 · isolated PostgreSQL', { timeout: 60_000 }, () => {
  beforeAll(async () => {
    await account(admin, { role: 'ADMIN' });
    await account(sales, { role: 'SALES' });
    machine = { id: `${prefix}_machine`, role: 'WORKER' };
    packer = { id: `${prefix}_packer`, role: 'WORKER' };
    await account(machine.id, { role: 'WORKER', workerType: 'MACHINE', machineType: 'HAND_PRESS' });
    await account(packer.id, { role: 'WORKER', workerType: 'PACKER' });
  });

  it('当前版本工序全部取消后，两个岗位的列表都不再列出该工单，详情同样不可见', async () => {
    const cancelled = await order({ partial: 'CANCELLED', packing: 'CANCELLED', progress: 'CANCELLED' });
    for (const worker of [machine, packer]) {
      expect(await card(worker, cancelled.orderNo)).toEqual({ total: 0, steps: [] });
      expect(await getWorkerOrderDetail(cancelled.id, worker)).toBeNull();
    }
  });

  it('只剩已完成的工序时仍列出工单，步数不计已取消的工序，详情可以打开', async () => {
    const partlyDone = await order({ partial: 'COMPLETED', packing: 'CANCELLED', progress: 'CANCELLED' });
    expect(await card(machine, partlyDone.orderNo)).toEqual({ total: 1, steps: ['1/1'] });
    expect((await getWorkerOrderDetail(partlyDone.id, machine))?.id).toBe(partlyDone.id);
    expect(await card(packer, partlyDone.orderNo)).toEqual({ total: 0, steps: [] });
    expect(await getWorkerOrderDetail(partlyDone.id, packer)).toBeNull();
  });

  it('打包工序已取消但共享进度已完成时，打包师傅仍能看到并打开工单', async () => {
    const shared = await order({ partial: 'CANCELLED', packing: 'CANCELLED', progress: 'COMPLETED' });
    for (const worker of [machine, packer]) {
      expect(await card(worker, shared.orderNo)).toEqual({ total: 1, steps: ['1/1'] });
      expect((await getWorkerOrderDetail(shared.id, worker))?.id).toBe(shared.id);
    }
  });
});
