import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { mapStockWriteConflict } from '@/lib/admin/action-helpers';
import { db } from '@/lib/db';
import { postInventoryCount } from '@/lib/inventory-count-posting';
import { createMaterialTransaction } from '@/lib/material';
import { cancelPurchaseReceipt, createPurchaseOrder, createPurchaseReceipt } from '@/lib/purchase';
import { createStockTransfer } from '@/lib/stock-transfer';
import { createWarehouse, createWarehouseLocation } from '@/lib/warehouse';
import {
  holdSuiteLock, interleave, isolatedDatabaseUrl, SUITE_LOCK_WAIT_MS,
} from './fixtures/postgres-interleave';

vi.mock('server-only', () => ({}));

const url = isolatedDatabaseUrl();
const postgres = url ? describe : describe.skip;
const actor = { id: `slo_${randomUUID().replaceAll('-', '')}` };
// 允许引用该物料的记录写入，但不允许更新物料库存：两个事务都会停在同一步。
const SHARE_MATERIAL = 'SELECT id FROM "Material" WHERE id = $1 FOR SHARE';

async function fixture() {
  const id = randomUUID().replaceAll('-', '');
  const warehouse = await createWarehouse({ code: `W${id}`, name: '并发仓' }, actor.id);
  const a = await createWarehouseLocation({ warehouseId: warehouse.id, code: 'A', name: '甲' }, actor.id);
  const b = await createWarehouseLocation({ warehouseId: warehouse.id, code: 'B', name: '乙' }, actor.id);
  const material = await db.material.create({ data: { code: `M${id}`, name: '并发物料', unit: '件', category: 'OTHER' } });
  const supplier = await db.party.create({ data: { code: `S${id}`, type: 'SUPPLIER', name: '并发供应商' } });
  const f = { a, b, material, supplier };
  await manual(f, 'IN', '10')();
  return f;
}
type Fixture = { a: { id: string }; b: { id: string }; material: { id: string }; supplier: { id: string } };
type Write = () => Promise<unknown>;

const manual = (f: Fixture, direction: 'IN' | 'OUT', quantity: string): Write => {
  const idempotencyKey = randomUUID();
  return () => createMaterialTransaction({
    idempotencyKey, materialId: f.material.id, locationId: f.a.id, direction, quantity,
    reasonType: 'OTHER', unitCost: null, remark: '并发出入库', operatorId: actor.id,
  });
};

/** 新采购单的一次收货，每单 3 件，收到甲库位。 */
async function receipt(f: Fixture): Promise<Write> {
  const order = await createPurchaseOrder({
    supplierPartyId: f.supplier.id, materialId: f.material.id, quantity: '3', unitCost: null, expectedDate: null, remark: null,
  });
  const idempotencyKey = randomUUID();
  return () => createPurchaseReceipt(order.id, {
    idempotencyKey, purchaseOrderItemId: order.items[0]!.id, locationId: f.a.id, quantity: '3', unitCost: null, remark: null,
  }, actor);
}

const transfer = async (f: Fixture): Promise<Write> => {
  const idempotencyKey = randomUUID();
  return () => createStockTransfer({
    idempotencyKey, materialId: f.material.id, sourceLocationId: f.a.id, destinationLocationId: f.b.id, quantity: '1', remark: null,
  }, actor);
};

/** 先收 3 件，再取消这张收货单。 */
async function cancellation(f: Fixture): Promise<Write> {
  const received = await (await receipt(f))() as Awaited<ReturnType<typeof createPurchaseReceipt>>;
  return () => cancelPurchaseReceipt(received.receipts[0]!.id, actor, '并发取消');
}

/** 盘点乙库位，账面 0 件，实盘 2 件。 */
const count = async (f: Fixture): Promise<Write> => {
  const idempotencyKey = randomUUID();
  return () => postInventoryCount({
    idempotencyKey, remark: '并发盘点', items: [{ materialId: f.material.id, locationId: f.b.id, bookQuantity: '0', countedQuantity: '2' }],
  }, actor);
};

const withdrawal = async (f: Fixture) => manual(f, 'OUT', '1');

async function stock(f: Fixture) {
  const [material, rows, ledger] = await Promise.all([
    db.material.findUniqueOrThrow({ where: { id: f.material.id } }),
    db.materialLocationStock.findMany({ where: { materialId: f.material.id } }),
    db.materialTransaction.findMany({ where: { materialId: f.material.id } }),
  ]);
  const at = (locationId: string) => Number(rows.find((row) => row.locationId === locationId)?.currentStock ?? 0);
  const fromLedger = ledger.reduce((sum, row) => sum + Number(row.quantity) * (row.direction === 'IN' ? 1 : -1), 0);
  return { a: at(f.a.id), b: at(f.b.id), total: Number(material.currentStock), fromLedger };
}

// 上海 2026-08-23 23:59:59.950 开始的操作，写入在午夜后完成时，单据与流水都应算在 8 月 23 日。
const BEFORE_MIDNIGHT = new Date('2026-08-23T15:59:59.950Z');
const AFTER_MIDNIGHT = new Date('2026-08-23T16:00:00.020Z');

const movements = (where: { purchaseReceiptItemId?: string; stockTransferId?: string }) => db.materialTransaction.findMany({
  where, orderBy: { createdAt: 'asc' }, select: { direction: true, reasonType: true, occurredAt: true },
});

/** 库存日汇总里 2026 年 8 月的行；夹具当天的初始入库不在其中。 */
async function augustSummary(f: Fixture) {
  return db.$queryRaw<{ date: string; totalIn: string; totalOut: string }[]>`
    SELECT shanghai_date::text AS date, total_in::text AS "totalIn", total_out::text AS "totalOut"
      FROM material_inventory_daily_summary
     WHERE material_id = ${f.material.id} AND shanghai_date BETWEEN '2026-08-01' AND '2026-08-31'
     ORDER BY shanghai_date`;
}

postgres.sequential('同一物料的库存单据同时保存', () => {
  let releaseSuiteLock: (() => Promise<void>) | undefined;
  beforeAll(async () => {
    releaseSuiteLock = await holdSuiteLock(url!);
    await db.user.create({ data: { id: actor.id, username: actor.id, password: 'not-a-login-hash', displayName: '库存并发测试', role: 'ADMIN' } });
  }, SUITE_LOCK_WAIT_MS);
  afterAll(() => releaseSuiteLock?.());

  it.each([
    { name: '两次采购收货', first: receipt, second: receipt, a: 16, b: 0 },
    { name: '两次调拨', first: transfer, second: transfer, a: 8, b: 2 },
    { name: '采购收货与调拨', first: receipt, second: transfer, a: 12, b: 1 },
    { name: '调拨与采购收货', first: transfer, second: receipt, a: 12, b: 1 },
    { name: '取消收货与采购收货', first: cancellation, second: receipt, a: 13, b: 0 },
    { name: '调拨与取消收货', first: transfer, second: cancellation, a: 9, b: 1 },
    { name: '盘点与采购收货', first: count, second: receipt, a: 13, b: 2 },
    { name: '采购收货与盘点', first: receipt, second: count, a: 13, b: 2 },
    { name: '领料与调拨', first: withdrawal, second: transfer, a: 8, b: 1 },
    { name: '采购收货与领料', first: receipt, second: withdrawal, a: 12, b: 0 },
  ].map((row) => [row.name, row] as const))('%s都能保存，库存与流水一致', async (_name, { first, second, a, b }) => {
    const f = await fixture();
    const [writeFirst, writeSecond] = [await first(f), await second(f)];
    const outcomes = await interleave(url!, SHARE_MATERIAL, f.material.id, writeFirst, writeSecond);
    expect(outcomes).toEqual([{ status: 'fulfilled' }, { status: 'fulfilled' }]);
    expect(await stock(f)).toEqual({ a, b, total: a + b, fromLedger: a + b });
  });

  it.each(['原始 SQL', '模型更新'] as const)('%s 遇到互相等锁时，返回可再次提交的提示', async (kind) => {
    const f = await fixture();
    const g = await fixture();
    const update = (tx: Parameters<Parameters<typeof db.$transaction>[0]>[0], id: string) => kind === '原始 SQL'
      ? tx.$queryRaw`SELECT id FROM "Material" WHERE id = ${id} FOR UPDATE`
      : tx.material.update({ where: { id }, data: { safetyStock: '1' }, select: { id: true } });
    // 两个事务都拿到各自的第一行后，再交叉请求对方的行。
    let ready = 0;
    let open!: () => void;
    const bothHeld = new Promise<void>((resolve) => { open = resolve; });
    const cross = (own: string, other: string) => db.$transaction(async (tx) => {
      await update(tx, own);
      ready += 1;
      if (ready === 2) open();
      await bothHeld;
      await update(tx, other);
    });
    const results = await Promise.allSettled([
      cross(f.material.id, g.material.id), cross(g.material.id, f.material.id),
    ]);
    const rejected = results.filter((result) => result.status === 'rejected');
    expect(rejected).toHaveLength(1);
    expect(mapStockWriteConflict(rejected[0]!.reason)).toEqual({
      status: 'error', message: '其他单据正在更新同一物料的库存，本次没有保存，请再次提交',
    });
    expect(mapStockWriteConflict(new Error('其他错误'))).toBeNull();
  });

  it('其他单据只是引用该物料时，收货不需要等待', async () => {
    const f = await fixture();
    const write = await receipt(f);
    const other = new Client({ connectionString: url! });
    await other.connect();
    try {
      await other.query('BEGIN');
      // 用料清单、采购单等记录写入外键时持有的就是这种锁。
      await other.query('SELECT id FROM "Material" WHERE id = $1 FOR KEY SHARE', [f.material.id]);
      await write();
      expect((await stock(f)).a).toBe(13);
    } finally {
      await other.query('ROLLBACK');
      await other.end();
    }
  });

  it('收货在午夜前开始时，入库单和入库流水都记在同一业务日；取消收货的扣回流水与取消时间一致', async () => {
    const f = await fixture();
    const order = await createPurchaseOrder({
      supplierPartyId: f.supplier.id, materialId: f.material.id, quantity: '4', unitCost: null, expectedDate: null, remark: null,
    }, BEFORE_MIDNIGHT);
    const detail = await createPurchaseReceipt(order.id, {
      idempotencyKey: randomUUID(), purchaseOrderItemId: order.items[0]!.id, locationId: f.a.id, quantity: '4', unitCost: null, remark: null,
    }, actor, BEFORE_MIDNIGHT);
    const receipt = detail.receipts[0]!;
    expect(receipt.receivedAt.toISOString()).toBe(BEFORE_MIDNIGHT.toISOString());
    expect(await movements({ purchaseReceiptItemId: receipt.items[0]!.id })).toEqual([
      { direction: 'IN', reasonType: 'PURCHASE_RECEIPT', occurredAt: BEFORE_MIDNIGHT },
    ]);
    expect(await augustSummary(f)).toEqual([{ date: '2026-08-23', totalIn: '4.00', totalOut: '0' }]);

    const cancelled = await cancelPurchaseReceipt(receipt.id, actor, '业务日核对', AFTER_MIDNIGHT);
    expect(cancelled.receipts[0]!.cancelledAt?.toISOString()).toBe(AFTER_MIDNIGHT.toISOString());
    expect((await movements({ purchaseReceiptItemId: receipt.items[0]!.id })).map((row) => row.occurredAt))
      .toEqual([BEFORE_MIDNIGHT, AFTER_MIDNIGHT]);
    expect(await augustSummary(f)).toEqual([
      { date: '2026-08-23', totalIn: '4.00', totalOut: '0' },
      { date: '2026-08-24', totalIn: '0', totalOut: '4.00' },
    ]);
  });

  it('调拨在午夜前开始时，调拨单和出入两条流水都记在同一业务日', async () => {
    const f = await fixture();
    const transfer = await createStockTransfer({
      idempotencyKey: randomUUID(), materialId: f.material.id, sourceLocationId: f.a.id, destinationLocationId: f.b.id, quantity: '3', remark: null,
    }, actor, BEFORE_MIDNIGHT);
    expect(transfer.occurredAt.toISOString()).toBe(BEFORE_MIDNIGHT.toISOString());
    expect(await movements({ stockTransferId: transfer.id })).toEqual([
      { direction: 'OUT', reasonType: 'TRANSFER_OUT', occurredAt: BEFORE_MIDNIGHT },
      { direction: 'IN', reasonType: 'TRANSFER_IN', occurredAt: BEFORE_MIDNIGHT },
    ]);
    expect(await augustSummary(f)).toEqual([{ date: '2026-08-23', totalIn: '3.00', totalOut: '3.00' }]);
    expect(await stock(f)).toMatchObject({ a: 7, b: 3, total: 10, fromLedger: 10 });
  });
});
