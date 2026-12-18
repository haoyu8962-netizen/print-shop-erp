/**
 * 安装 2026-09-13 用户确认的装盒价目（红卡空盒、触感空盒、装盒加工费）到当前生效的
 * 加工费价目簿：复用或新建草稿 → prepareConfirmedBoxPackagingDraft → 正式发布流程。
 * 已发布历史不可变；三条规则都已在当前版生效时直接返回 already-installed。
 *
 * 被两处调用：部署数据步骤 scripts/install-box-packaging-rules.ts（按账号 ID 指定管理员）
 * 与 E2E 隔离库准备 scripts/prepare-e2e-box-packaging.ts（按种子管理员用户名）。
 * 本模块顶层引入 Prisma，调用方若需先切换到隔离库，必须在激活后再动态 import。
 */
import type { AuditActor } from '../../lib/audit-log';
import { db } from '../../lib/db';
import { BOX_PRICE_RULES } from '../../lib/price/box-packaging-rules';
import {
  createCustomerPriceBookDraft,
  prepareConfirmedBoxPackagingDraft,
  publishCustomerPriceBookDraft,
} from '../../lib/price/customer-price-book-admin';

export const BOX_PACKAGING_PUBLISH_NOTE =
  '2026-09-13 用户确认：红卡空盒1.3元、触感空盒1.8元，装盒加工费0.5元/盒';

export type BoxPackagingInstallReceipt =
  | { status: 'already-installed'; version: number }
  | { status: 'dry-run'; currentVersion: number; scheduledVersion: number | null; rules: string[] }
  | { status: 'published'; id: string; version: number };

const PROCESSING_SCOPE = {
  purpose: 'PROCESSING',
  settlementType: 'EXTERNAL_SALES',
  isActive: true,
} as const;

export async function installConfirmedBoxPackagingRules(
  actor: AuditActor,
  options: { apply: boolean },
  now: Date = new Date(),
): Promise<BoxPackagingInstallReceipt> {
  // 预约了下一版时，在用版已有截止时间，要按生效区间取当时的版本。
  const current = await db.customerPriceBook.findFirst({
    where: {
      ...PROCESSING_SCOPE,
      effectiveFrom: { lte: now },
      OR: [{ effectiveTo: null }, { effectiveTo: { gt: now } }],
    },
    include: { rules: true },
  });
  if (!current) throw new Error('当前没有生效的加工费价目版本，无法安装装盒价格');
  if (
    BOX_PRICE_RULES.every((box) =>
      current.rules.some((rule) => rule.code === box.code && rule.isActive),
    )
  ) {
    return { status: 'already-installed', version: current.version };
  }
  const scheduled = await db.customerPriceBook.findFirst({
    where: { ...PROCESSING_SCOPE, effectiveFrom: { gt: now } },
    select: { version: true },
    orderBy: { effectiveFrom: 'asc' },
  });
  if (!options.apply) {
    return {
      status: 'dry-run',
      currentVersion: current.version,
      scheduledVersion: scheduled?.version ?? null,
      rules: BOX_PRICE_RULES.map((rule) => rule.code),
    };
  }
  if (scheduled) {
    throw new Error(
      `加工费第 ${scheduled.version} 版已安排在后续生效，新增装盒价格会与它重叠；请先取消该计划版本，或等它生效后再安装`,
    );
  }
  const draft =
    (await db.customerPriceBook.findFirst({
      where: {
        purpose: 'PROCESSING',
        settlementType: 'EXTERNAL_SALES',
        isActive: false,
        notes: { path: ['workflow', 'status'], equals: 'DRAFT' },
      },
    })) ??
    (await createCustomerPriceBookDraft(
      { purpose: 'PROCESSING', changeReason: '新增用户确认的空盒和装盒加工费' },
      actor,
    ));
  const fresh = await db.customerPriceBook.findUniqueOrThrow({ where: { id: draft.id } });
  const prepared = await prepareConfirmedBoxPackagingDraft(
    { priceBookId: draft.id, expectedDraftUpdatedAt: fresh.updatedAt },
    actor,
  );
  const published = await publishCustomerPriceBookDraft(
    {
      priceBookId: prepared.id,
      expectedDraftUpdatedAt: prepared.updatedAt,
      confirmedHighRisk: true,
      publishNote: BOX_PACKAGING_PUBLISH_NOTE,
    },
    actor,
  );
  return { status: 'published', id: published.id, version: published.version };
}
