import { randomUUID } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { orderCascadeLockKey } from '@/lib/order/locks';
import { confirmOutsourceAmount, createOutsourceOrder, markOutsourceReceived } from '@/lib/outsource';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/notification/dispatch', () => ({ dispatchNotification: vi.fn() }));

const url = process.env.DATABASE_URL;
const isolated = !!url && url === process.env.E2E_DATABASE_URL && new URL(url).pathname.slice(1) === process.env.E2E_DATABASE_CONFIRM_DATABASE && /_e2e_/.test(new URL(url).pathname);
const pg = isolated ? describe : describe.skip;
const prefix = `outqty_${randomUUID().replaceAll('-', '')}`;
const admin = { id: `${prefix}_admin`, role: 'ADMIN' as const, displayName: '外协管理员', username: `${prefix}_admin` };

async function twoStyleOrder() {
  return db.order.create({
    data: {
      orderNo: `OUTQTY-${randomUUID()}`, customName: '外协数量回归', submitterId: admin.id, createdById: admin.id, submitterRole: 'SALES', settlementType: 'EXTERNAL_SALES', status: 'RELEASED',
      items: { create: [['甲款', 500], ['乙款', 1000]].map(([name, quantity], index) => ({
        name: String(name), sequence: index + 1, quantity: Number(quantity), craft: 'PRINT' as const, crafts: [],
        pricingRoute: 'COLOR_PRINT' as const, productStructure: 'STANDARD_ENVELOPE' as const, foilTechnique: 'NONE' as const, hasLocalFoil: false,
      })) },
    },
    include: { items: { orderBy: { sequence: 'asc' } } },
  });
}

type Fixture = Awaited<ReturnType<typeof twoStyleOrder>>;

function inputFor(order: Fixture, quantities: readonly [number, number]) {
  return {
    idempotencyKey: randomUUID(), orderId: order.id, orderItemIds: order.items.map((item) => item.id),
    itemQuantities: order.items.map((item, index) => ({ orderItemId: item.id, quantity: quantities[index]! })),
    supplierName: '隔离测试外协厂', supplierContact: null, craftDescription: null, specialRequirement: null,
    totalQty: quantities[0] + quantities[1], expectedDate: null, amount: null, remark: null,
  };
}

async function setQuantities(order: Fixture, quantities: readonly [number, number]) {
  await db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${orderCascadeLockKey(order.id)}))`;
    for (const [index, item] of order.items.entries()) await tx.orderItem.update({ where: { id: item.id }, data: { quantity: quantities[index]! } });
  });
}

async function frozenQuantities(outsourceOrderId: string) {
  const rows = await db.outsourceOrderItemSnapshot.findMany({ where: { outsourceOrderId }, include: { orderItem: { select: { sequence: true } } } });
  return Object.fromEntries(rows.map((row) => [row.orderItem.sequence, row.quantity]));
}

pg.sequential('外协创建逐款数量核对 · PostgreSQL', { timeout: 30_000 }, () => {
  beforeAll(async () => {
    await db.user.create({ data: { ...admin, password: 'not-a-login-hash' } });
  });

  it('两款数量互换但合计不变时拒绝创建，并说明每款差异', async () => {
    const order = await twoStyleOrder();
    const stale = inputFor(order, [500, 1000]);
    await setQuantities(order, [1000, 500]);
    await expect(createOutsourceOrder(stale, admin)).rejects.toMatchObject({
      name: 'OutsourceQuantityChangedError',
      changes: [
        { orderItemId: order.items[0].id, sequence: 1, name: '甲款', expected: 500, current: 1000 },
        { orderItemId: order.items[1].id, sequence: 2, name: '乙款', expected: 1000, current: 500 },
      ],
    });
    expect(await db.outsourceOrder.count({ where: { orderId: order.id } })).toBe(0);

    const confirmed = await createOutsourceOrder({ ...inputFor(order, [1000, 500]), idempotencyKey: stale.idempotencyKey }, admin);
    expect(await frozenQuantities(confirmed.id)).toEqual({ 1: 1000, 2: 500 });
    await markOutsourceReceived(confirmed.id, { actualDate: null }, admin);
    expect(await frozenQuantities(confirmed.id)).toEqual({ 1: 1000, 2: 500 });
  });

  it('创建成功后数量再互换，原请求重试返回原外协单', async () => {
    const order = await twoStyleOrder();
    const input = inputFor(order, [500, 1000]);
    const created = await createOutsourceOrder(input, admin);
    await setQuantities(order, [1000, 500]);
    await expect(createOutsourceOrder(input, admin)).resolves.toEqual(created);
    await expect(createOutsourceOrder({ ...inputFor(order, [1000, 500]), idempotencyKey: input.idempotencyKey }, admin)).rejects.toThrow(/请求标识已被其他内容使用/);
    expect(await frozenQuantities(created.id)).toEqual({ 1: 500, 2: 1000 });
    expect(await db.outsourceOrder.count({ where: { orderId: order.id } })).toBe(1);
  });

  it.each([
    { created: null, confirmed: ['500.00'] },
    { created: '300.00', confirmed: ['500.00', '450.00'] },
  ])('创建时金额为 $created，之后改过应付金额，原请求重试仍返回原外协单', async ({ created, confirmed }) => {
    const order = await twoStyleOrder();
    const input = { ...inputFor(order, [500, 1000]), amount: created };
    const row = await createOutsourceOrder(input, admin);
    for (const amount of confirmed) {
      await confirmOutsourceAmount(row.id, { idempotencyKey: randomUUID(), amount, reason: '补录应付' }, admin);
    }
    await expect(createOutsourceOrder(input, admin)).resolves.toEqual(row);
    for (const amount of confirmed) {
      await expect(createOutsourceOrder({ ...input, amount }, admin)).rejects.toThrow(/请求标识已被其他内容使用/);
    }
    const other = created === null ? '300.00' : null;
    await expect(createOutsourceOrder({ ...input, amount: other }, admin)).rejects.toThrow(/请求标识已被其他内容使用/);
    expect(await db.outsourceOrder.count({ where: { orderId: order.id } })).toBe(1);
    const saved = await db.outsourceOrder.findUniqueOrThrow({ where: { id: row.id }, select: { amount: true } });
    expect(saved.amount?.toFixed(2)).toBe(confirmed.at(-1));
  });

  it('多个请求同时修改应付金额，每条变更记录的原金额都接着上一次的新金额', async () => {
    const order = await twoStyleOrder();
    const { id } = await createOutsourceOrder({ ...inputFor(order, [500, 1000]), amount: '300.00' }, admin);
    const amounts = ['410.00', '420.00', '430.00', '440.00'];
    await Promise.all(amounts.map((amount) => confirmOutsourceAmount(id, { idempotencyKey: randomUUID(), amount, reason: '同时修改' }, admin)));
    const changes = await db.outsourceAmountChange.findMany({ where: { outsourceOrderId: id, reason: '同时修改' } });
    const next = new Map(changes.map((change) => [change.previousAmount?.toFixed(2), change.newAmount.toFixed(2)]));
    const chain = ['300.00'];
    while (next.has(chain.at(-1))) {
      chain.push(next.get(chain.at(-1))!);
      next.delete(chain.at(-2));
    }
    expect(chain.slice(1).toSorted()).toEqual(amounts);
    const saved = await db.outsourceOrder.findUniqueOrThrow({ where: { id }, select: { amount: true } });
    expect(saved.amount?.toFixed(2)).toBe(chain.at(-1));
  });

  it('数量修改先取得工单锁时，等待中的创建按修改后的数量核对', async () => {
    const order = await twoStyleOrder();
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let locked!: () => void;
    const ready = new Promise<void>((resolve) => { locked = resolve; });
    const editing = db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${orderCascadeLockKey(order.id)}))`;
      await tx.orderItem.update({ where: { id: order.items[0].id }, data: { quantity: 1000 } });
      await tx.orderItem.update({ where: { id: order.items[1].id }, data: { quantity: 500 } });
      locked();
      await held;
    }, { timeout: 20_000 });
    await ready;
    const creating = createOutsourceOrder(inputFor(order, [500, 1000]), admin).then(() => 'created', (error: Error) => error.name);
    await vi.waitFor(async () => {
      const [waiting] = await db.$queryRaw<Array<{ count: number }>>`SELECT count(*)::int AS count FROM pg_locks WHERE locktype = 'advisory' AND NOT granted`;
      expect(waiting!.count).toBeGreaterThan(0);
    }, { timeout: 10_000 });
    release();
    await editing;
    expect(await creating).toBe('OutsourceQuantityChangedError');
    expect(await db.outsourceOrder.count({ where: { orderId: order.id } })).toBe(0);
  });
});
