import { Client } from 'pg';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

import type { Prisma } from '@/generated/prisma/client';
import { db } from '@/lib/db';
import {
  cancelScheduledCustomerPriceBook,
  createCustomerPriceBookDraft,
  listCustomerPriceBookVersionsAndDrafts,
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

  it('改期版本生效后复制出的新版本，草稿和发布后都不显示上一版的改期记录', async () => {
    await rescheduleCustomerPriceBook({
      priceBookId: bookId, expectedUpdatedAt: await expectedUpdatedAt(),
      effectiveFrom: new Date('2090-04-10T01:00:00Z'), reason: '等待快递公司确认',
    }, actor);
    // 用生效之后的时刻操作，不改动其他用例正在使用的当前价格。
    const now = new Date('2090-04-10T02:00:00Z');
    const schedule = async (id: string) => {
      const book = (await listCustomerPriceBookVersionsAndDrafts(now)).find((version) => version.id === id);
      return [book?.status, book?.scheduleChangeReason, book?.scheduleChangedAt];
    };
    const source = await db.customerPriceBook.findUniqueOrThrow({ where: { id: bookId } });
    const next = await createCustomerPriceBookDraft({ purpose: 'LOGISTICS', changeReason: '下一次调价' }, actor, now);
    try {
      expect(await schedule(next.id)).toEqual(['DRAFT', null, null]);
      const rule = await db.customerPriceRule.findFirstOrThrow({ where: { priceBookId: next.id, code: 'ZTO_GUANGDONG' } });
      await updateCustomerPriceRuleDraft({
        priceBookId: next.id, ruleId: rule.id, expectedUpdatedAt: rule.updatedAt, name: rule.name,
        amount: rule.amount!.plus('0.1').toString(), isActive: true, includedUnits: rule.includedUnits!.toString(),
        incrementUnits: rule.incrementUnits!.toString(), incrementAmount: rule.incrementAmount!.toString(),
      }, actor);
      const draft = await db.customerPriceBook.findUniqueOrThrow({ where: { id: next.id } });
      await publishCustomerPriceBookDraft({
        priceBookId: next.id, expectedDraftUpdatedAt: draft.updatedAt,
        effectiveFrom: new Date('2090-05-10T01:00:00Z'), confirmedHighRisk: true,
      }, actor, now);
      expect(await schedule(next.id)).toEqual(['SCHEDULED', null, null]);

      const published = await db.customerPriceBook.findUniqueOrThrow({ where: { id: next.id } });
      const sourceNotes = source.notes as Record<string, unknown>;
      const { scheduleControl } = sourceNotes;
      expect(scheduleControl).toMatchObject({ status: 'RESCHEDULED', reason: '等待快递公司确认' });
      // 计价依据照旧带入新版本，来源版本自己的改期记录不变。
      const pricingBasis = (notes: unknown) => Object.entries(notes as Record<string, unknown>)
        .filter(([key]) => !['workflow', 'ruleSetSha256'].includes(key)).sort(([a], [b]) => a.localeCompare(b));
      expect(pricingBasis(published.notes)).toEqual(
        pricingBasis(source.notes).filter(([key]) => key !== 'scheduleControl'),
      );
      expect((await db.customerPriceBook.findUniqueOrThrow({ where: { id: bookId } })).notes).toEqual(sourceNotes);
      expect((await schedule(bookId)).slice(1)).toEqual(
        ['等待快递公司确认', (scheduleControl as { changedAt: string }).changedAt],
      );

      // 旧数据里已经带着上一版改期记录的版本，也只显示自己的改期记录。
      await db.customerPriceBook.update({
        where: { id: next.id },
        data: { notes: { ...(published.notes as Prisma.JsonObject), scheduleControl } as Prisma.InputJsonObject },
      });
      expect(await schedule(next.id)).toEqual(['SCHEDULED', null, null]);
      const inherited = await db.customerPriceBook.findUniqueOrThrow({ where: { id: next.id } });
      await rescheduleCustomerPriceBook({
        priceBookId: next.id, expectedUpdatedAt: inherited.updatedAt,
        effectiveFrom: new Date('2090-06-10T01:00:00Z'), reason: '本版自己的改期',
      }, actor, now);
      expect((await schedule(next.id)).slice(0, 2)).toEqual(['SCHEDULED', '本版自己的改期']);
    } finally {
      await db.$transaction([
        db.customerPriceRule.deleteMany({ where: { priceBookId: next.id } }),
        db.customerPriceBook.delete({ where: { id: next.id } }),
      ]);
    }
  });
});
