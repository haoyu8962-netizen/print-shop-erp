import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { foilColorIdentity } from '@/lib/order/foil-color-identity';
import { foilColorLabel } from '@/lib/order/foil-colors';
import { assignedProduction, isolatedDatabase } from '@/lib/production/__tests__/fixtures/assigned-production';
import { reportProductionOperation } from '@/lib/production/operation-reporting';
import { createPersonalPieceworkDraft, publishPersonalPieceworkDraft, savePersonalPieceworkDraft } from '../personal-piecework-admin';

vi.mock('server-only', () => ({}));
vi.mock('@/lib/notification/dispatch', () => ({ dispatchNotification: vi.fn() }));

const pg = isolatedDatabase ? describe : describe.skip;
const facts = assignedProduction('foil_color_report');
type Colors = { front: string[]; back: string[] };

async function ratedWorker(machineType: 'HAND_PRESS' | 'WINDMILL') {
  const id = `foil-color-${randomUUID()}`;
  await db.user.create({ data: { id, username: id, password: 'not-a-login-hash', displayName: '烫金师傅', role: 'WORKER', workerType: 'MACHINE', machineType } });
  const draft = await createPersonalPieceworkDraft(id, facts.admin);
  const full = machineType === 'WINDMILL';
  const saved = await savePersonalPieceworkDraft({ workerId: id, version: draft.version, updatedAt: draft.updatedAt, effectiveFrom: '', useUnifiedRates: false, publishNote: '颜色别名回归', bag: '', box: '',
    partial: full ? '' : '0.007', full: full ? '0.01' : '', ...(full ? { fullSmall: '20', fullSetup: '10' } : { partialSmall: '12', partialSetup: '5' }) }, facts.admin);
  await publishPersonalPieceworkDraft({ workerId: id, version: saved.version, updatedAt: saved.updatedAt }, facts.admin);
  return { id, role: 'WORKER' as const };
}
/** 扫码报工的历史工单：工序已下发，没有安排到人的生产任务。 */
async function scanOperation(type: 'PARTIAL' | 'FULL', quantity: number, styles: Colors[]) {
  const template = await db.craft.findUniqueOrThrow({ where: { code: 'FLAT_FOIL_PARTIAL' } });
  const order = await db.order.create({ data: { orderNo: `foil-color-${randomUUID()}`, customName: '扫码报工验收', submitterId: facts.admin.id, createdById: facts.admin.id, submitterRole: 'SALES', settlementType: 'EXTERNAL_SALES',
    status: 'SCHEDULING', pricingStatus: 'ADMIN_CONFIRMED', pricingConfirmedAt: new Date(), pricingConfirmedById: facts.admin.id,
    items: { create: styles.map(({ front, back }, index) => ({ name: `款${index + 1}`, sequence: index + 1, quantity, craft: type, pricingRoute: 'CUSTOM_SINGLE_FLAT_FOIL' as const,
      productStructure: 'STANDARD_ENVELOPE' as const, foilTechnique: 'FLAT' as const, frontFoilColors: front, backFoilColors: back, crafts: [template.id], paperType: '珠光纸' })) } }, include: { items: true } });
  const sourceQty = (item: (typeof order.items)[number]) => item.quantity * (type === 'FULL' ? 1 : item.frontFoilColors.length + item.backFoilColors.length);
  return db.productionOperation.create({ data: { orderId: order.id, operationType: type, unit: type === 'FULL' ? 'PER_PIECE' : 'PER_PASS', plannedQty: order.items.reduce((sum, item) => sum + sourceQty(item), 0),
    sources: { create: order.items.map((item) => ({ sourceType: 'ORDER_ITEM' as const, orderItemId: item.id, sourceQty: sourceQty(item) })) } } });
}
async function reportedWage(worker: { id: string; role: 'WORKER' }, operationId: string, completedQty: number) {
  await reportProductionOperation({ operationId, completedQty, defectQty: 0, reworkQty: 0, idempotencyKey: randomUUID() }, worker);
  const operation = await db.productionOperation.findUniqueOrThrow({ where: { id: operationId }, include: { reports: true } });
  return { amounts: operation.reports.map((report) => report.amount.toFixed(2)), review: operation.payrollReviewRequired };
}

pg.sequential('扫码报工按颜色别名计薪 · isolated PostgreSQL', { timeout: 60_000 }, () => {
  let full: { id: string; role: 'WORKER' };
  beforeAll(async () => { await facts.createAccounts(); full = await ratedWorker('WINDMILL'); });

  it.each([
    { name: '两面同写哑金', front: ['哑金'], back: ['哑金'], quantity: 800, amount: '20.00' },
    { name: '哑金与亚金是同一色', front: ['哑金'], back: ['亚金'], quantity: 800, amount: '20.00' },
    { name: '哑金与亮银是两色', front: ['哑金'], back: ['亮银'], quantity: 800, amount: '40.00' },
    { name: '显示名称与目录名称是同一色', front: ['红金', '银色'], back: ['红色', '银金'], quantity: 800, amount: '40.00' },
    { name: '名称前后有全角空格', front: ['哑金　'], back: [' 亚金'], quantity: 800, amount: '20.00' },
    { name: '大单按一色计件和装版', front: ['哑金'], back: ['亚金'], quantity: 2000, amount: '30.00' },
  ])('专版：$name', async ({ front, back, quantity, amount }) => {
    const operation = await scanOperation('FULL', quantity, [{ front, back }]);
    expect(await reportedWage(full, operation.id, quantity)).toEqual({ amounts: [amount], review: false });
  });

  it('专版：合并款式按相同颜色数计薪', async () => {
    const operation = await scanOperation('FULL', 400, [{ front: ['哑金'], back: ['亚金'] }, { front: ['红色'], back: [] }]);
    expect(await reportedWage(full, operation.id, 800)).toEqual({ amounts: ['20.00'], review: false });
  });

  it('局部：正反面同一颜色仍按两次过版计薪', async () => {
    const partial = await ratedWorker('HAND_PRESS');
    const operation = await scanOperation('PARTIAL', 800, [{ front: ['哑金'], back: ['亚金'] }]);
    expect(await reportedWage(partial, operation.id, 800)).toEqual({ amounts: ['24.00'], review: false });
  });

  it('数据库与应用对全部颜色名称得到相同结果', async () => {
    const catalog = ['浅色', '红色', '黑色', '银色', '蓝色', '透明色', '绿色'];
    const names = [...catalog, ...catalog.map(foilColorLabel), '哑金', '亚金', '亮银', '自定义色', '', ' \t\n\v\f\r哑金 　﻿', ' 红金 ', '__proto__'];
    const client = new Client({ connectionString: process.env.DATABASE_URL });
    await client.connect();
    try {
      const rows = await client.query<{ identity: string }>('SELECT foil_color_identity(name) AS identity FROM unnest($1::text[]) WITH ORDINALITY AS input(name, position) ORDER BY position', [names]);
      expect(rows.rows.map((row) => row.identity)).toEqual(names.map(foilColorIdentity));
    } finally { await client.end(); }
  });
});
