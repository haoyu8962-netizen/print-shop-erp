import { randomUUID } from 'node:crypto';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { OrderItemPricingRoute, Role } from '@/generated/prisma/enums';
import { db } from '@/lib/db';
import { setPaperOutOfStock } from '@/lib/material';
import { OrderInvariantError, submitOrder } from '@/lib/order';
import { acquirePriceRuleSnapshotWriteLock } from '@/lib/price/rule-snapshot-lock';
import { quoteSampleOrder, SampleOrderError } from '../sample-order';
import { createPricedDraft, pricedOrderInput } from './fixtures/change-request-pricing';
import { createFixtureUser, disposableDatabase, type FixtureActor } from './fixtures/external-order';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/notification/dispatch', () => ({ dispatchNotification: vi.fn(), enqueueNotificationInTransaction: vi.fn() }));

const postgres = disposableDatabase ? describe : describe.skip;
const prefix = `proof_paper_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
/** 其他数据库测试不使用的纸张，避免并行运行时互相影响。 */
const PAPER = { paperType: '180g红卡', paperWeightGsm: 180 };

postgres.sequential('打样提交时核对纸张 · 真实数据库', { timeout: 60_000 }, () => {
  let sales: FixtureActor;
  let paperId: string;

  beforeAll(async () => {
    sales = await createFixtureUser(`${prefix}_sales`, Role.SALES, '打样纸张销售');
    paperId = (await db.material.findFirstOrThrow({ where: { category: 'PAPER', name: PAPER.paperType } })).id;
  });
  afterEach(async () => {
    await setPaperOutOfStock(paperId, false);
    await db.material.update({ where: { id: paperId }, data: { isActive: true } });
  });

  /** 第 1 款用空白封常用纸，第 2 款用待测纸张。 */
  async function draft(purpose: 'PROOF' | 'STANDARD', route: 'CUSTOM' | 'BLANK') {
    const orderId = await createPricedDraft(sales, { purpose, quantities: [500, 500], unitsPerBag: 10, packaging: 'EACH', customPaper: route === 'CUSTOM' ? PAPER : undefined });
    const items = await db.orderItem.findMany({ where: { orderId }, orderBy: { sequence: 'asc' } });
    if (route === 'BLANK') await db.orderItem.update({ where: { id: items[1]!.id }, data: PAPER });
    else await db.orderItem.update({ where: { id: items[0]!.id }, data: { paperType: '160g珠光艳闪', paperWeightGsm: 160 } });
    expect(items[1]!.pricingRoute).toBe(route === 'BLANK' ? OrderItemPricingRoute.STOCK_BLANK : OrderItemPricingRoute.CUSTOM_SINGLE_FLAT_FOIL);
    return orderId;
  }
  const submitError = (orderId: string) => submitOrder(orderId, sales, new Date(), 'expired').then(
    () => { throw new Error('不应提交成功'); }, (error: unknown) => error as Error);

  it.each(['CUSTOM', 'BLANK'] as const)('%s 款式的纸张缺货或停用时，打样与普通单给出同样的提示', async (route) => {
    const [proof, standard] = [await draft('PROOF', route), await draft('STANDARD', route)];
    for (const change of [{ outOfStock: true }, { outOfStock: false, isActive: false }]) {
      await db.material.update({ where: { id: paperId }, data: change });
      const error = await submitError(proof);
      expect(error).toBeInstanceOf(OrderInvariantError);
      expect(error.message).toBe('第 2 款纸张“180g红卡”已缺货或停用，请重新选择纸张后再提交');
      expect((await submitError(standard)).message).toBe(error.message);
    }
    expect((await db.order.findUniqueOrThrow({ where: { id: proof } })).status).toBe('DRAFT');
  });

  it.each(['CUSTOM', 'BLANK'] as const)('%s 款式的纸张缺货时，打样报价给出与提交相同的提示', async (route) => {
    const input = await pricedOrderInput({ purpose: 'PROOF', quantities: [500, 500], unitsPerBag: 10, packaging: 'EACH', customPaper: route === 'CUSTOM' ? PAPER : undefined });
    input.items = input.items.map((item, index) => ({ ...item, ...(index === 1 ? PAPER : { paperType: '160g珠光艳闪', paperWeightGsm: 160 }) }));
    await expect(quoteSampleOrder(input)).resolves.toMatchObject({ errors: [] });
    await setPaperOutOfStock(paperId, true);
    const error = await quoteSampleOrder(input).catch((reason: unknown) => reason);
    expect(error).toBeInstanceOf(SampleOrderError);
    expect((error as Error).message).toBe('第 2 款纸张“180g红卡”已缺货或停用，请重新选择纸张后再提交');
  });

  it.each(['PROOF', 'STANDARD'] as const)('标记缺货的事务先开始时，同时提交的 %s 工单等它完成后再核对纸张', async (purpose) => {
    // 空白封会因读取价目而取得共享锁，这里只用专版款式。
    const orderId = await createPricedDraft(sales, { purpose, quantities: [500], unitsPerBag: 10, packaging: 'EACH', customPaper: PAPER });
    let submitting!: Promise<Error>;
    let settled = false;
    await db.$transaction(async (tx) => {
      await acquirePriceRuleSnapshotWriteLock(tx);
      submitting = submitError(orderId).finally(() => { settled = true; });
      for (let waited = 0; waited < 100; waited += 1) {
        const [row] = await tx.$queryRaw<{ count: number }[]>`SELECT count(*)::int AS count FROM pg_locks AS waiting JOIN pg_locks AS held
          ON held.locktype = 'advisory' AND held.pid = pg_backend_pid() AND held.classid = waiting.classid AND held.objid = waiting.objid AND held.database = waiting.database
          WHERE waiting.locktype = 'advisory' AND NOT waiting.granted`;
        if (settled || row!.count > 0) break;
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
      // 提交已在等待共享锁；此时写入缺货，提交必须读到它。
      await tx.material.update({ where: { id: paperId }, data: { outOfStock: true } });
    }, { timeout: 15_000 });
    expect((await submitting).message).toBe('第 1 款纸张“180g红卡”已缺货或停用，请重新选择纸张后再提交');
    expect((await db.order.findUniqueOrThrow({ where: { id: orderId } })).status).toBe('DRAFT');
  });

  it('其他报价资料有变化时提示核对款式资料，不显示内部编号', async () => {
    const orderId = await draft('PROOF', 'CUSTOM');
    const item = await db.orderItem.findFirstOrThrow({ where: { orderId, sequence: 2 } });
    await db.orderItem.update({ where: { id: item.id }, data: { specification: '不存在的规格' } });
    const error = await submitError(orderId);
    expect(error).toBeInstanceOf(OrderInvariantError);
    expect(error.message).toBe('第 2 款的产品、规格或工艺资料不完整或已变化，请重新选择后再提交');
  });
});
