import { randomUUID } from 'node:crypto';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { OrderStatus, Role } from '@/generated/prisma/enums';
import { db } from '@/lib/db';
import { parseOrderListQuery } from '../list-query';
import { listSalesOrdersPage, sanitizeSalesOrderListQuery } from '../sales-list-query';
import { createExternalDraft, createFixtureUser, disposableDatabase, submitWithLatestQuote, type FixtureActor } from './fixtures/external-order';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/notification/dispatch', () => ({ dispatchNotification: vi.fn(), enqueueNotificationInTransaction: vi.fn() }));

const postgres = disposableDatabase ? describe : describe.skip;
const prefix = `sales_list_order_${randomUUID().replaceAll('-', '').slice(0, 12)}`;

// 三张已提交的工单，最早一张暂停；建单走真实入口，单独放宽时限。
postgres.sequential('销售工单列表排序与分页 · 真实数据库', { timeout: 60_000 }, () => {
  let sales: FixtureActor;
  let submittedStatus: OrderStatus;
  const ids: string[] = [];

  beforeAll(async () => {
    sales = await createFixtureUser(`${prefix}_sales`, Role.SALES, '列表排序销售');
    for (const day of [2, 3, 4]) {
      const id = await createExternalDraft(sales, { quantity: 1000, unitsPerBag: 10 });
      await submitWithLatestQuote(id, sales);
      await db.order.update({ where: { id }, data: { createdAt: new Date(`2026-05-0${day}T02:00:00Z`) } });
      ids.push(id);
    }
    submittedStatus = (await db.order.findUniqueOrThrow({ where: { id: ids[0]! } })).status;
    const needsAction = await listSalesOrdersPage(sales, query(1));
    expect(needsAction.rows.every((row) => !row.needsAction)).toBe(true);
  });

  afterEach(() => vi.restoreAllMocks());

  const [oldest, middle, newest] = [0, 1, 2].map((index) => () => ids[index]!);
  const query = (page: number) => sanitizeSalesOrderListQuery(parseOrderListQuery({ page: String(page), pageSize: '2' }).query);
  const hold = (status: OrderStatus) => db.order.update({ where: { id: oldest() }, data: { status } });

  it('默认列表按建单时间从新到旧分页，暂停的旧工单不抢到第一页', async () => {
    await hold(OrderStatus.ON_HOLD);
    const first = await listSalesOrdersPage(sales, query(1));
    const second = await listSalesOrdersPage(sales, query(2));
    expect(first.total).toBe(3);
    expect(first.rows.map((row) => row.id)).toEqual([newest(), middle()]);
    expect(second.rows.map((row) => row.id)).toEqual([oldest()]);
    expect(second.rows[0]!.needsAction).toBe(true);
  });

  it('读取列表期间暂停的工单恢复，本页仍显示满页且不缺工单', async () => {
    await hold(OrderStatus.ON_HOLD);
    const findMany = db.order.findMany.bind(db.order);
    let resumed: Promise<unknown> | undefined;
    vi.spyOn(db.order, 'findMany').mockImplementation((async (args: Parameters<typeof findMany>[0]) => {
      // 数量都已读完、开始取本页工单时，另一个操作恢复了暂停的工单。
      resumed ??= hold(submittedStatus);
      await resumed;
      return findMany(args);
    }) as unknown as typeof db.order.findMany);

    const pages = [await listSalesOrdersPage(sales, query(1))];
    vi.restoreAllMocks();
    pages.push(await listSalesOrdersPage(sales, query(2)));

    expect(pages[0]!.total).toBe(3);
    expect(pages[0]!.rows).toHaveLength(2);
    expect(new Set(pages.flatMap((page) => page.rows.map((row) => row.id)))).toEqual(new Set(ids));
  });
});
