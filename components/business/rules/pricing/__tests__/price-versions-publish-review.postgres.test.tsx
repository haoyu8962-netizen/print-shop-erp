import { renderToReadableStream } from 'react-dom/server';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn(), replace: vi.fn() }) }));
vi.mock('@/lib/auth/permissions', () => ({
  requirePermission: vi.fn().mockResolvedValue({ id: 'admin', role: 'ADMIN' }),
}));
vi.mock('@/actions/customer-price-books', () => ({
  cancelScheduledCustomerPriceBookAction: vi.fn(),
  createCustomerPriceBookDraftAction: vi.fn(),
  discardCustomerPriceBookDraftAction: vi.fn(),
  publishCustomerPriceBookDraftAction: vi.fn(),
  rescheduleCustomerPriceBookAction: vi.fn(),
  updateCustomerPriceRuleDraftAction: vi.fn(),
}));

import { db } from '@/lib/db';
import {
  cancelScheduledCustomerPriceBook,
  createCustomerPriceBookDraft,
  discardCustomerPriceBookDraft,
  publishCustomerPriceBookDraft,
  updateCustomerPriceRuleDraft,
} from '@/lib/price/customer-price-book-admin';
import { acquireLogisticsDraftSlot } from '@/lib/price/__tests__/logistics-draft-slot';
import PriceVersionsPage from '../PriceVersionsPage';

const url = process.env.DATABASE_URL;
const isolated = !!url && url === process.env.E2E_DATABASE_URL &&
  new URL(url).pathname.slice(1) === process.env.E2E_DATABASE_CONFIRM_DATABASE;
const postgresDescribe = isolated ? describe : describe.skip;
const RULE_CODE = 'ZTO_GUANGDONG';

/**
 * 打开发布页，并让第 heldIndex 次数据库事务等到其余读取完成、另一页保存新价之后才开始。
 * 读取次数不足时，新价在页面读取完成后保存。
 */
async function renderWhileAnotherPageSaves(
  searchParams: Record<string, string>,
  heldIndex: number,
  save: () => Promise<unknown>,
): Promise<string> {
  const original = db.$transaction.bind(db) as (...args: unknown[]) => Promise<unknown>;
  const others: Promise<unknown>[] = [];
  let calls = 0;
  let release!: () => void;
  const released = new Promise<void>((resolve) => { release = resolve; });
  let reportHeld!: () => void;
  const held = new Promise<void>((resolve) => { reportHeld = resolve; });
  const spy = vi.spyOn(db, '$transaction').mockImplementation(((...args: unknown[]) => {
    calls += 1;
    if (calls === heldIndex) {
      reportHeld();
      return released.then(() => original(...args));
    }
    const result = original(...args);
    others.push(result);
    return result;
  }) as never);
  try {
    const rendered = (async () => {
      const stream = await renderToReadableStream(
        await PriceVersionsPage({ searchParams: Promise.resolve(searchParams) }),
      );
      await stream.allReady;
      return (await new Response(stream).text()).replaceAll('<!-- -->', '');
    })();
    await Promise.race([held, rendered]);
    await Promise.all(others);
    spy.mockRestore();
    await save();
    release();
    return await rendered;
  } finally {
    spy.mockRestore();
    release();
  }
}

postgresDescribe.sequential('发布页读取期间另一页改价 · PostgreSQL', () => {
  let actor: Parameters<typeof discardCustomerPriceBookDraft>[1];
  let draftId: string;
  let releaseSlot: () => Promise<void>;

  async function setFirstWeightFee(amount: string) {
    const rule = await db.customerPriceRule.findFirstOrThrow({
      where: { priceBookId: draftId, code: RULE_CODE },
    });
    await updateCustomerPriceRuleDraft({
      priceBookId: draftId, ruleId: rule.id, expectedUpdatedAt: rule.updatedAt, name: rule.name,
      amount, isActive: true, includedUnits: rule.includedUnits!.toString(),
      incrementUnits: rule.incrementUnits!.toString(), incrementAmount: rule.incrementAmount!.toString(),
    }, actor);
  }

  beforeAll(async () => {
    releaseSlot = await acquireLogisticsDraftSlot(url!);
    actor = await db.user.findFirstOrThrow({
      where: { role: 'ADMIN' }, select: { id: true, role: true, username: true, displayName: true },
    });
  }, 60_000);
  beforeEach(async () => {
    draftId = (await createCustomerPriceBookDraft(
      { purpose: 'LOGISTICS', changeReason: '检查发布页读取' }, actor,
    )).id;
    await setFirstWeightFee('5.6');
  });
  afterEach(async () => {
    const book = await db.customerPriceBook.findUnique({ where: { id: draftId } });
    if (book?.isActive) {
      await cancelScheduledCustomerPriceBook(
        { priceBookId: book.id, expectedUpdatedAt: book.updatedAt, reason: '清理发布页测试' }, actor,
      );
    } else if (book) {
      await discardCustomerPriceBookDraft(
        { priceBookId: book.id, expectedDraftUpdatedAt: book.updatedAt }, actor,
      );
    }
  });
  afterAll(async () => {
    await releaseSlot();
    await db.$disconnect();
  });

  for (const section of [undefined, 'gaps']) {
    for (const heldIndex of [2, 3]) {
      it(`${section ? '缺口清单' : '价格版本'}第 ${heldIndex} 次读取延后时，只能发布页面展示的价格`, async () => {
        const html = await renderWhileAnotherPageSaves(
          { draft: draftId, ...(section ? { section } : {}) }, heldIndex, () => setFirstWeightFee('9.9'),
        );
        const shown = ['5.6', '9.9'].filter((amount) => html.includes(`首重 ¥ ${amount}0 /`));
        expect(shown).toHaveLength(1);
        const submittedAt = /name="expectedDraftUpdatedAt" value="([^"]+)"/.exec(html)?.[1];
        expect(submittedAt).toBeDefined();

        const result = await publishCustomerPriceBookDraft({
          priceBookId: draftId, expectedDraftUpdatedAt: new Date(submittedAt!),
          effectiveFrom: new Date('2090-02-10T01:00:00Z'), confirmedHighRisk: true,
        }, actor).then(() => 'published' as const, (error: Error) => error.message);
        const stored = await db.customerPriceRule.findFirstOrThrow({
          where: { priceBookId: draftId, code: RULE_CODE },
        });
        expect(stored.amount!.toString()).toBe('9.9');
        expect({ shown: shown[0], result }).toEqual(shown[0] === '9.9'
          ? { shown: '9.9', result: 'published' }
          : { shown: '5.6', result: '草稿已被其他管理员修改，请刷新后重试' });
      });
    }
  }
});
