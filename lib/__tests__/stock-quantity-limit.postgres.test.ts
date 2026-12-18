import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { InventoryCountInvariantError, InventoryCountStaleSnapshotError, postInventoryCount } from '@/lib/inventory-count-posting';
import { createMaterialTransaction, MaterialInvariantError } from '@/lib/material';
import { createPurchaseOrder, createPurchaseReceipt, PurchaseInvariantError } from '@/lib/purchase';
import { createStockTransfer } from '@/lib/stock-transfer';
import { holdSuiteLock, isolatedDatabaseUrl, SUITE_LOCK_WAIT_MS } from './fixtures/postgres-interleave';

vi.mock('server-only', () => ({}));

const url = isolatedDatabaseUrl();
const postgres = url ? describe : describe.skip;
const actor = { id: `sql_${randomUUID().replaceAll('-', '')}` };
const now = new Date('2031-03-07T04:00:00.000Z');
const MAX = '9999999999.99';

/** 新物料和甲、乙两个库位，按给定数量建立库位库存。 */
async function fixture(a: string, b: string | null = null) {
  const id = randomUUID().replaceAll('-', '');
  const warehouse = await db.warehouse.create({ data: { code: `QL${id}`, name: '上限仓' } });
  const location = (code: string, name: string) => db.warehouseLocation.create({ data: { warehouseId: warehouse.id, code, name } });
  const [first, second] = [await location('A', '甲'), await location('B', '乙')];
  const material = await db.material.create({ data: { code: `QL${id}`, name: '上限物料', unit: '个', category: 'OTHER' } });
  for (const [locationId, currentStock] of [[first.id, a], [second.id, b]] as const) {
    if (currentStock === null) continue;
    await db.materialLocationStock.create({ data: { materialId: material.id, warehouseId: warehouse.id, locationId, currentStock } });
  }
  return { materialId: material.id, code: material.code, a: first.id, b: second.id };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

async function stock(f: Fixture) {
  const [material, rows, movements] = await Promise.all([
    db.material.findUniqueOrThrow({ where: { id: f.materialId } }),
    db.materialLocationStock.findMany({ where: { materialId: f.materialId } }),
    db.materialTransaction.count({ where: { materialId: f.materialId } }),
  ]);
  const at = (locationId: string) => rows.find((row) => row.locationId === locationId)?.currentStock.toFixed(2) ?? null;
  return { total: material.currentStock.toFixed(2), a: at(f.a), b: at(f.b), movements };
}

const stockIn = (f: Fixture, locationId: string, quantity: string) => createMaterialTransaction({
  idempotencyKey: randomUUID(), materialId: f.materialId, locationId, direction: 'IN', quantity,
  reasonType: 'RETURN', unitCost: null, remark: null, operatorId: actor.id,
});

const count = (f: Fixture, rows: ReadonlyArray<readonly [locationId: string, book: string, counted: string]>) => postInventoryCount({
  idempotencyKey: randomUUID(), remark: '核对上限',
  items: rows.map(([locationId, bookQuantity, countedQuantity]) => ({ materialId: f.materialId, locationId, bookQuantity, countedQuantity })),
}, actor, now);

async function caught(run: Promise<unknown>): Promise<Error> {
  return run.then(() => { throw new Error('应当被拒绝'); }, (error: Error) => error);
}

postgres.sequential('库存合计达到可保存上限', () => {
  let releaseSuiteLock: (() => Promise<void>) | undefined;
  beforeAll(async () => {
    releaseSuiteLock = await holdSuiteLock(url!);
    await db.user.create({ data: { id: actor.id, username: actor.id, password: 'not-a-login-hash', displayName: '库存上限测试', role: 'ADMIN' } });
  }, SUITE_LOCK_WAIT_MS);
  afterAll(() => releaseSuiteLock?.());

  it('同一库位累计超限的手工入库返回业务提示，库存和流水不变', async () => {
    const f = await fixture('1');
    const error = await caught(stockIn(f, f.a, MAX));
    expect(error).toBeInstanceOf(MaterialInvariantError);
    expect(error.message).toBe('入库后该物料库存合计为 10000000000.99，超过可保存的上限 9999999999.99，本次未入库。请核对数量后重试');
    expect(await stock(f)).toEqual({ total: '1.00', a: '1.00', b: null, movements: 0 });
  });

  it('两个库位各自未超限但合计超限时同样拒绝，刚好达到上限可以保存', async () => {
    const f = await fixture('6000000000', '1');
    expect(await caught(stockIn(f, f.b, '4000000000'))).toBeInstanceOf(MaterialInvariantError);
    expect(await stock(f)).toEqual({ total: '6000000001.00', a: '6000000000.00', b: '1.00', movements: 0 });
    await stockIn(f, f.b, '3999999998.99');
    expect(await stock(f)).toEqual({ total: MAX, a: '6000000000.00', b: '3999999999.99', movements: 1 });
  });

  it('合计已达上限时仍可在库位之间调拨', async () => {
    const f = await fixture('6000000000', '3999999999.99');
    await createStockTransfer({
      idempotencyKey: randomUUID(), materialId: f.materialId, sourceLocationId: f.a, destinationLocationId: f.b,
      quantity: '6000000000', remark: null,
    }, actor, now);
    expect(await stock(f)).toEqual({ total: MAX, a: '0.00', b: MAX, movements: 2 });
  });

  it('采购收货累计超限时返回业务提示，不留下收货单，采购单仍待收货', async () => {
    const f = await fixture('1');
    const supplier = await db.party.create({ data: { code: f.code, type: 'SUPPLIER', name: '上限供应商' } });
    const order = await createPurchaseOrder({
      supplierPartyId: supplier.id, materialId: f.materialId, quantity: MAX, unitCost: null, expectedDate: null, remark: null,
    }, now);
    const receive = (quantity: string) => createPurchaseReceipt(order.id, {
      idempotencyKey: randomUUID(), purchaseOrderItemId: order.items[0]!.id, locationId: f.a, quantity, unitCost: null, remark: null,
    }, actor, now);
    const error = await caught(receive(MAX));
    expect(error).toBeInstanceOf(PurchaseInvariantError);
    expect(error.message).toContain('超过可保存的上限');
    expect(await stock(f)).toEqual({ total: '1.00', a: '1.00', b: null, movements: 0 });
    expect(await db.purchaseOrder.findUniqueOrThrow({ where: { id: order.id }, select: { status: true, receipts: true } }))
      .toEqual({ status: 'ORDERED', receipts: [] });
    expect((await receive('9999999998.99')).status).toBe('PARTIALLY_RECEIVED');
    expect((await stock(f)).total).toBe(MAX);
  });

  it('盘点合计超限时指明物料且整单不过账，未盘点库位的库存也计入合计', async () => {
    const f = await fixture('6000000000', '1');
    const error = await caught(count(f, [[f.b, '1', '4000000000']]));
    expect(error).toBeInstanceOf(InventoryCountInvariantError);
    expect(error.message).toBe(`盘点后库存合计超过可保存的上限 9999999999.99：上限物料（${f.code}）合计 10000000000.00。本次未过账，请核对实盘数后重新提交`);
    expect(await stock(f)).toEqual({ total: '6000000001.00', a: '6000000000.00', b: '1.00', movements: 0 });
    expect(await db.inventoryCountItem.count({ where: { materialId: f.materialId } })).toBe(0);
  });

  it('盘点按全部可过账行的最终合计判断，一减一增后刚好达到上限可以过账', async () => {
    const f = await fixture('6000000000', '1');
    await count(f, [[f.b, '1', MAX], [f.a, '6000000000', '0']]);
    expect(await stock(f)).toEqual({ total: MAX, a: '0.00', b: MAX, movements: 2 });
  });

  it('减少的那一行因账面变动不能过账、余下的行会超限时，提示重新盘点变动的库位', async () => {
    const f = await fixture('6000000000', '1');
    const error = await caught(count(f, [[f.a, '5000000000', '0'], [f.b, '1', '9000000000']]));
    expect(error).toBeInstanceOf(InventoryCountStaleSnapshotError);
    expect((error as InventoryCountStaleSnapshotError).staleKeys).toEqual([`${f.materialId}:${f.a}`]);
    expect(await stock(f)).toEqual({ total: '6000000001.00', a: '6000000000.00', b: '1.00', movements: 0 });
  });
});
