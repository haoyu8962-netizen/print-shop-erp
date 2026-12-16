import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

import { db } from '@/lib/db';
import {
  cancelScheduledCustomerPriceBook,
  createCustomerPriceBookDraft,
  publishCustomerPriceBookDraft,
  rescheduleCustomerPriceBook,
  updateCustomerPriceRuleDraft,
} from '../customer-price-book-admin';
import { PRICE_RULE_SNAPSHOT_LOCK_KEY } from '../rule-snapshot-lock';
import { acquireLogisticsDraftSlot } from './logistics-draft-slot';

const url = process.env.DATABASE_URL;
const isolated = !!url && url === process.env.E2E_DATABASE_URL &&
  new URL(url).pathname.slice(1) === process.env.E2E_DATABASE_CONFIRM_DATABASE;
const postgresDescribe = isolated ? describe : describe.skip;

postgresDescribe.sequential('计划价目生效边界 · PostgreSQL', () => {
  let actor: Parameters<typeof cancelScheduledCustomerPriceBook>[1];
  let bookId: string;
  let predecessorId: string;
  let reader: Client;
  let releaseSlot: () => Promise<void>;

  const windows = () => db.customerPriceBook.findMany({
    where: { id: { in: [bookId, predecessorId] } },
    select: { id: true, isActive: true, effectiveFrom: true, effectiveTo: true },
    orderBy: { version: 'asc' },
  });
  const currentId = async () => {
    const now = new Date();
    return (await db.customerPriceBook.findFirstOrThrow({
      where: { purpose: 'LOGISTICS', settlementType: 'EXTERNAL_SALES', isActive: true,
        effectiveFrom: { lte: now }, OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }] },
      select: { id: true },
    })).id;
  };
  /** 把两版的衔接时间改到 ms 毫秒之后，返回新的衔接时间。 */
  async function moveBoundary(ms: number): Promise<Date> {
    const boundary = new Date(Date.now() + ms);
    await db.$transaction([
      db.customerPriceBook.update({ where: { id: bookId }, data: { isActive: false } }),
      db.customerPriceBook.update({ where: { id: predecessorId }, data: { effectiveTo: boundary } }),
      db.customerPriceBook.update({ where: { id: bookId }, data: { effectiveFrom: boundary, isActive: true } }),
    ]);
    return boundary;
  }
  /** 报价事务持有共享锁时发起请求，到达 boundary 后再放行。 */
  async function runAcross(boundary: Date, request: () => Promise<unknown>, atBoundary: () => Promise<void>) {
    await reader.query('BEGIN');
    await reader.query('SELECT pg_advisory_xact_lock_shared(hashtext($1))', [PRICE_RULE_SNAPSHOT_LOCK_KEY]);
    expect(Date.now()).toBeLessThan(boundary.getTime());
    const outcome = request().then(() => 'changed', (error: Error) => error.message);
    await expect.poll(async () => (await reader.query<{ waiting: boolean }>(
      `SELECT EXISTS (SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted AND mode = 'ExclusiveLock'
        AND objid = (hashtext($1)::bigint & 4294967295)::oid
        AND database = (SELECT oid FROM pg_database WHERE datname = current_database())) AS waiting`,
      [PRICE_RULE_SNAPSHOT_LOCK_KEY],
    )).rows[0]?.waiting, { timeout: 10_000 }).toBe(true);
    await expect.poll(() => Date.now() > boundary.getTime(), { timeout: 10_000 }).toBe(true);
    await atBoundary();
    await reader.query('COMMIT');
    return outcome;
  }
  const expectedUpdatedAt = async () =>
    (await db.customerPriceBook.findUniqueOrThrow({ where: { id: bookId } })).updatedAt;

  beforeAll(async () => { releaseSlot = await acquireLogisticsDraftSlot(url!); }, 60_000);
  beforeEach(async () => {
    actor = await db.user.findFirstOrThrow({
      where: { role: 'ADMIN' }, select: { id: true, role: true, username: true, displayName: true },
    });
    predecessorId = await currentId();
    bookId = (await createCustomerPriceBookDraft(
      { purpose: 'LOGISTICS', changeReason: '检查生效边界' }, actor,
    )).id;
    const rule = await db.customerPriceRule.findFirstOrThrow({
      where: { priceBookId: bookId, code: 'ZTO_GUANGDONG' },
    });
    await updateCustomerPriceRuleDraft({
      priceBookId: bookId, ruleId: rule.id, expectedUpdatedAt: rule.updatedAt, name: rule.name,
      amount: rule.amount!.plus('0.1').toString(), isActive: true, includedUnits: rule.includedUnits!.toString(),
      incrementUnits: rule.incrementUnits!.toString(), incrementAmount: rule.incrementAmount!.toString(),
    }, actor);
    await publishCustomerPriceBookDraft({
      priceBookId: bookId, expectedDraftUpdatedAt: await expectedUpdatedAt(),
      effectiveFrom: new Date('2090-03-10T01:00:00Z'), confirmedHighRisk: true,
    }, actor);
    reader = new Client({ connectionString: url });
    await reader.connect();
  });
  afterEach(async () => {
    await reader.end();
    await db.$transaction([
      db.customerPriceBook.update({ where: { id: bookId }, data: { isActive: false } }),
      db.customerPriceBook.update({ where: { id: predecessorId }, data: { effectiveTo: null } }),
    ]);
  });
  afterAll(async () => {
    await releaseSlot();
    await db.$disconnect();
  });

  it.each([
    ['取消', '只能取消尚未生效的计划版本', async () => cancelScheduledCustomerPriceBook(
      { priceBookId: bookId, expectedUpdatedAt: await expectedUpdatedAt(), reason: '检查取消边界' }, actor,
    )],
    ['改期', '只能调整尚未生效的计划版本', async () => rescheduleCustomerPriceBook(
      { priceBookId: bookId, expectedUpdatedAt: await expectedUpdatedAt(),
        effectiveFrom: new Date(Date.now() + 3_600_000), reason: '检查改期边界' }, actor,
    )],
  ])('%s请求等待报价期间新价已生效时，拒绝并保留在用版本', async (_label, message, request) => {
    const boundary = await moveBoundary(2_000);
    const before = await windows();
    const outcome = await runAcross(boundary, request, async () => {
      expect(await currentId()).toBe(bookId);
    });
    expect(outcome).toContain(message);
    expect(await windows()).toEqual(before);
    expect(await currentId()).toBe(bookId);
    expect(await db.businessAuditLog.count({
      where: { entityId: bookId, action: { in: ['CANCEL_SCHEDULED_VERSION', 'RESCHEDULE_VERSION'] } },
    })).toBe(0);
  });

  it('改期目标在等待期间已经过去时，拒绝并保留原计划', async () => {
    const before = await windows();
    const target = new Date(Date.now() + 2_000);
    const version = await expectedUpdatedAt();
    const outcome = await runAcross(target, () => rescheduleCustomerPriceBook(
      { priceBookId: bookId, expectedUpdatedAt: version, effectiveFrom: target, reason: '提前生效' }, actor,
    ), async () => undefined);
    expect(outcome).toContain('改期后的生效时间必须晚于当前时间');
    expect(await windows()).toEqual(before);
    expect(await currentId()).toBe(predecessorId);
  });

  it('生效前放行的取消和改期正常完成', async () => {
    const target = new Date('2090-04-10T01:00:00Z');
    await rescheduleCustomerPriceBook(
      { priceBookId: bookId, expectedUpdatedAt: await expectedUpdatedAt(), effectiveFrom: target, reason: '延后生效' }, actor,
    );
    expect((await windows()).map((book) => [book.id, book.isActive, book.effectiveTo])).toEqual([
      [predecessorId, true, target], [bookId, true, null],
    ]);
    await cancelScheduledCustomerPriceBook(
      { priceBookId: bookId, expectedUpdatedAt: await expectedUpdatedAt(), reason: '取消计划' }, actor,
    );
    expect((await windows()).map((book) => [book.id, book.isActive, book.effectiveTo])).toEqual([
      [predecessorId, true, null], [bookId, false, null],
    ]);
  });
});
