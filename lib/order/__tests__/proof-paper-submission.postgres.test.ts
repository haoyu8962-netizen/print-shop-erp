import { randomUUID } from 'node:crypto';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { OrderItemPricingRoute, Role } from '@/generated/prisma/enums';
import { db } from '@/lib/db';
import { setPaperOutOfStock } from '@/lib/material';
import { OrderInvariantError, submitOrder } from '@/lib/order';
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

  it('其他报价资料有变化时提示核对款式资料，不显示内部编号', async () => {
    const orderId = await draft('PROOF', 'CUSTOM');
    const item = await db.orderItem.findFirstOrThrow({ where: { orderId, sequence: 2 } });
    await db.orderItem.update({ where: { id: item.id }, data: { specification: '不存在的规格' } });
    const error = await submitError(orderId);
    expect(error).toBeInstanceOf(OrderInvariantError);
    expect(error.message).toBe('第 2 款的产品、规格或工艺资料不完整或已变化，请重新选择后再提交');
  });
});
