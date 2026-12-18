import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

import { db } from '@/lib/db';
import {
  createCustomerPriceBookDraft,
  discardCustomerPriceBookDraft,
  publishCustomerPriceBookDraft,
} from '@/lib/price/customer-price-book-admin';
import { installConfirmedBoxPackagingRules } from '../lib/box-packaging-install';

const url = process.env.DATABASE_URL;
const isolated = !!url && url === process.env.E2E_DATABASE_URL &&
  new URL(url).pathname.slice(1) === process.env.E2E_DATABASE_CONFIRM_DATABASE;
const postgresDescribe = isolated ? describe : describe.skip;

const scope = { purpose: 'PROCESSING', settlementType: 'EXTERNAL_SALES', isActive: true } as const;

postgresDescribe.sequential('装盒价格安装 · 已有计划版本 · PostgreSQL', () => {
  let actor: Parameters<typeof installConfirmedBoxPackagingRules>[0];
  let current: { id: string; version: number };
  const scheduledIds: string[] = [];

  /** 从在用版复制草稿，调整装盒加工费后按 effectiveFrom 排期发布。 */
  async function schedule(effectiveFrom: Date) {
    const draftId = (await createCustomerPriceBookDraft(
      { purpose: 'PROCESSING', changeReason: '检查装盒安装排期' }, actor,
    )).id;
    scheduledIds.unshift(draftId);
    // 草稿尚未发布，直接调整这一条规则即可构造出两版差异。
    await db.customerPriceRule.updateMany({
      where: { priceBookId: draftId, code: 'BOX_PACKING_LABOR' },
      data: { amount: '0.6' },
    });
    const { updatedAt } = await db.customerPriceBook.findUniqueOrThrow({ where: { id: draftId } });
    await publishCustomerPriceBookDraft({
      priceBookId: draftId, expectedDraftUpdatedAt: updatedAt, effectiveFrom, confirmedHighRisk: true,
    }, actor);
  }

  beforeEach(async () => {
    actor = await db.user.findFirstOrThrow({
      where: { role: 'ADMIN', isActive: true },
      select: { id: true, role: true, username: true, displayName: true },
    }).then((user) => ({ ...user, username: String(user.username) }));
    const now = new Date();
    current = await db.customerPriceBook.findFirstOrThrow({
      where: { ...scope, effectiveFrom: { lte: now }, OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }] },
      select: { id: true, version: true },
    });
  });

  afterEach(async () => {
    // 先停用后续版本，再恢复原在用版的开放区间，避免区间重叠。
    for (const id of scheduledIds.splice(0)) {
      const book = await db.customerPriceBook.update({ where: { id }, data: { isActive: false } });
      const status = (book.notes as { workflow?: { status?: string } } | null)?.workflow?.status;
      if (status === 'DRAFT') {
        await discardCustomerPriceBookDraft({ priceBookId: id, expectedDraftUpdatedAt: book.updatedAt }, actor);
      }
    }
    await db.customerPriceBook.update({ where: { id: current.id }, data: { effectiveTo: null } });
  });

  it('预约次日生效的新版后，预览和重复安装仍识别在用版已安装', async () => {
    await schedule(new Date(Date.now() + 86_400_000));

    await expect(installConfirmedBoxPackagingRules(actor, { apply: false })).resolves.toEqual({
      status: 'already-installed', version: current.version,
    });
    await expect(installConfirmedBoxPackagingRules(actor, { apply: true })).resolves.toEqual({
      status: 'already-installed', version: current.version,
    });
  });

  it('在用版缺装盒规则且已有计划版本时，预览列出计划版本，安装直接拒绝且不建草稿', async () => {
    // 安装装盒价格之前的那一版就是“在用版缺规则”；取它的区间中点作为当时，在用版的下一版即计划版本。
    const installed = await db.customerPriceBook.findUniqueOrThrow({ where: { id: current.id } });
    const before = await db.customerPriceBook.findFirstOrThrow({
      where: { ...scope, effectiveTo: installed.effectiveFrom },
      include: { rules: { where: { code: { startsWith: 'BOX_' }, isActive: true } } },
    });
    expect(before.rules).toEqual([]);
    const at = new Date((before.effectiveFrom.getTime() + installed.effectiveFrom.getTime()) / 2);
    const drafts = () => db.customerPriceBook.count({
      where: { purpose: 'PROCESSING', isActive: false, notes: { path: ['workflow', 'status'], equals: 'DRAFT' } },
    });
    const draftsBefore = await drafts();

    await expect(installConfirmedBoxPackagingRules(actor, { apply: false }, at)).resolves.toMatchObject({
      status: 'dry-run', currentVersion: before.version, scheduledVersion: installed.version,
    });
    await expect(installConfirmedBoxPackagingRules(actor, { apply: true }, at)).rejects.toThrow(
      `第 ${installed.version} 版`,
    );
    expect(await drafts()).toBe(draftsBefore);
  });
});
