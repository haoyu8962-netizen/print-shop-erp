import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const interleave = vi.hoisted(() => ({ afterFirstRead: null as (() => Promise<void>) | null }));
vi.mock('server-only', () => ({}));
// 第一次读取完成后立即写入，重现“读取尚未结束时另一位管理员新增价格”。
vi.mock('../customer-price-book-workspace', async (load) => {
  const actual = await load<typeof import('../customer-price-book-workspace')>();
  return {
    ...actual,
    getCustomerPriceRuleGroupWorkspacePage: async (
      ...args: Parameters<typeof actual.getCustomerPriceRuleGroupWorkspacePage>
    ) => {
      const result = await actual.getCustomerPriceRuleGroupWorkspacePage(...args);
      const write = interleave.afterFirstRead;
      interleave.afterFirstRead = null;
      await write?.();
      return result;
    },
  };
});

import { db } from '@/lib/db';
import { BLANK_SPECIFICATIONS } from '../blank-paper';
import { blankPriceIdentity, blankPriceTriggerCondition } from '../blank-price-identity';
import {
  addBlankPaperDraft,
  createCustomerPriceBookDraft,
  discardCustomerPriceBookDraft,
} from '../customer-price-book-admin';
import { getCustomerPriceSectionWorkspace } from '../customer-price-section-workspace';

const url = process.env.DATABASE_URL;
const isolated = !!url && url === process.env.E2E_DATABASE_URL &&
  new URL(url).pathname.slice(1) === process.env.E2E_DATABASE_CONFIRM_DATABASE;
const postgresDescribe = isolated ? describe : describe.skip;

postgresDescribe('调价分区读取 · PostgreSQL', () => {
  const marker = `读取${randomUUID().slice(0, 8)}`;
  let actor: Parameters<typeof addBlankPaperDraft>[1];
  let draftId: string;

  const draft = () => db.customerPriceBook.findUniqueOrThrow({ where: { id: draftId } });
  const blankRuleIds = async () => (await db.customerPriceRule.findMany({
    where: { priceBookId: draftId, exclusiveGroup: 'STOCK_BASE' }, select: { id: true },
  })).map(({ id }) => id).sort();

  beforeEach(async () => {
    actor = await db.user.findFirstOrThrow({
      where: { role: 'ADMIN' }, select: { id: true, role: true, username: true, displayName: true },
    });
    draftId = (await createCustomerPriceBookDraft({ purpose: 'PROCESSING', changeReason: '检查分区读取' }, actor)).id;
    const { id: categoryId } = await db.customerChargeCategory.findFirstOrThrow({ where: { code: 'BASE_PROCESSING' } });
    // 20 种排在末尾的纸张共 120 条单价，使收费项超过 100 组。
    await db.customerPriceRule.createMany({ data: Array.from({ length: 20 }, (_, paper) =>
      BLANK_SPECIFICATIONS.map(({ key, label }) => {
        const identity = blankPriceIdentity({ paperType: `${marker}${paper}`, paperWeightGsm: 900, specification: label })!;
        return { priceBookId: draftId, categoryId, code: `${marker}-${paper}-${key}`, name: `${identity.paperLabel} ${label}`,
          kind: 'BASE' as const, calculationType: 'PER_PIECE' as const, amount: '0.5', minQty: 1, exclusiveGroup: 'STOCK_BASE',
          triggerCondition: blankPriceTriggerCondition(identity) };
      })).flat() });
  });
  afterEach(async () => {
    interleave.afterFirstRead = null;
    await discardCustomerPriceBookDraft({ priceBookId: draftId, expectedDraftUpdatedAt: (await draft()).updatedAt }, actor);
    await db.material.deleteMany({ where: { category: 'PAPER', name: { contains: marker } } });
  });
  afterAll(() => db.$disconnect());

  it('读取期间新增排在前面的单价时，不重复也不遗漏，版本时间与内容一致', async () => {
    const before = { ids: await blankRuleIds(), updatedAt: (await draft()).updatedAt.toISOString() };
    expect(before.ids.length).toBeGreaterThan(100);
    interleave.afterFirstRead = async () => {
      await addBlankPaperDraft({
        priceBookId: draftId, expectedUpdatedAt: before.updatedAt,
        paper: { mode: 'new', name: marker, weight: 100 },
        specifications: BLANK_SPECIFICATIONS.map(({ key }) => ({ key, amount: '0.2' })),
      }, actor);
    };

    const workspace = await getCustomerPriceSectionWorkspace('blank');
    expect(interleave.afterFirstRead).toBeNull();
    expect(workspace.sources[0]!.draft).toMatchObject({ id: draftId, updatedAt: before.updatedAt });
    const ids = workspace.rules.map(({ id }) => id);
    expect({ rows: ids.length, distinct: new Set(ids).size }).toEqual({ rows: before.ids.length, distinct: before.ids.length });
    expect(ids.sort()).toEqual(before.ids);

    const refreshed = await getCustomerPriceSectionWorkspace('blank');
    expect(refreshed.rules.map(({ id }) => id).sort()).toEqual(await blankRuleIds());
    expect(refreshed.rules).toHaveLength(before.ids.length + BLANK_SPECIFICATIONS.length);
    expect(refreshed.sources[0]!.draft!.updatedAt).not.toBe(before.updatedAt);
  });
});
