import { randomUUID } from 'node:crypto';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { disposableDatabase } from '@/lib/order/__tests__/fixtures/external-order';

const session = vi.hoisted(() => ({ user: { id: '', role: 'WORKER' as const, displayName: '师傅' } }));
const forms = vi.hoisted(() => ({ operation: vi.fn() }));
vi.mock('server-only', () => ({}));
vi.mock('@/lib/auth/session', () => ({ getSession: async () => session, requireSession: async () => session }));
vi.mock('@/lib/auth/permissions', () => ({ requirePermission: async () => session.user }));
vi.mock('next/navigation', () => ({
  notFound: () => { throw new Error('NOT_FOUND'); },
  redirect: (url: string) => { throw new Error(`REDIRECT:${url}`); },
  useRouter: () => ({}), usePathname: () => '/', useSearchParams: () => new URLSearchParams(),
}));
vi.mock('@/components/business/order/DesignImageGallery', () => ({ DesignImageGallery: () => null }));
vi.mock('@/components/business/production/OperationReportForm', () => ({
  OperationReportForm: (props: { context: string[][] }) => { forms.operation(props.context); return null; },
  ProgressReportForm: () => null,
}));
vi.mock('@/lib/salary/piecework-rate-selection', () => ({
  resolveReporterPieceworkRate: async () => ({
    key: 'rate', source: 'UNIFORM', book: { version: 1 }, rule: { amount: '0.0100', smallOrderAmount: null, setupAmount: null },
  }),
}));

const postgres = disposableDatabase ? describe : describe.skip;
const prefix = `worker_facts_${randomUUID().replaceAll('-', '').slice(0, 12)}`;

function text(html: string) {
  return html.replace(/<svg[\s\S]*?<\/svg>/g, '').replace(/<!--.*?-->/g, '').replace(/<[^>]+>/g, '|').replace(/\|+/g, '|');
}

/** 建单时删除过第 2 款的工单：图号 1、3。第一款沿用目录规格，第二款改尺寸。 */
async function createFixtureOrder(customSize: { width: number; height: number } | null) {
  const shared = { crafts: [], pricingRoute: 'CUSTOM_SINGLE_FLAT_FOIL' as const, productStructure: 'STANDARD_ENVELOPE' as const,
    foilTechnique: 'FLAT' as const, hasLocalFoil: false, frontFoilColors: ['亚金'], foilColors: ['亚金'], paperWeightGsm: 160 };
  const order = await db.order.create({
    data: {
      orderNo: `FACTS-${randomUUID()}`, customName: '款式资料核对', submitterId: session.user.id, createdById: session.user.id,
      submitterRole: 'SALES', settlementType: 'EXTERNAL_SALES', status: 'FOILING', simpleProduction: false,
      items: { create: [
        { ...shared, sequence: 1, fig: 1, name: '福字', quantity: 1000, specification: '大号封 90×165mm', actualWidthMm: 90, actualHeightMm: 165, paperType: '珠光艳闪' },
        { ...shared, sequence: 2, fig: 3, name: '喜字', quantity: 2000, specification: '大号封 90×165mm', customSizeRequested: true,
          actualWidthMm: customSize?.width ?? null, actualHeightMm: customSize?.height ?? null, paperType: '160g珠光暗红' },
      ] },
    },
    include: { items: { orderBy: { sequence: 'asc' } } },
  });
  const [first, second] = order.items;
  const craftCode = `${prefix}_${randomUUID().slice(0, 8)}`;
  const craft = await db.craft.create({ data: { code: craftCode, name: craftCode, defaultWorkerType: 'MACHINE', inHouseMachineTypes: ['WINDMILL'] } });
  const operation = await db.productionOperation.create({ data: {
    orderId: order.id, operationType: 'FULL', unit: 'PER_PIECE', plannedQty: 3000,
    sources: { create: [first!, second!].map((item) => ({ sourceType: 'ORDER_ITEM' as const, orderItemId: item.id, sourceQty: item.quantity })) },
  } });
  const progress = await db.productionProgressStep.create({ data: {
    orderId: order.id, orderItemId: second!.id, craftId: craft.id, craftCode: craft.code, craftName: craft.name, plannedQty: 2000,
  } });
  return { orderId: order.id, operationId: operation.id, progressId: progress.id };
}

async function renderOrder(id: string) {
  const { default: Page } = await import('../worker/orders/[id]/page');
  return text(renderToStaticMarkup(await Page({ params: Promise.resolve({ id }) })));
}

async function renderTask(id: string) {
  const { default: Page } = await import('../worker/tasks/[id]/page');
  return text(renderToStaticMarkup(await Page({ params: Promise.resolve({ id }), searchParams: Promise.resolve({ reportBatch: '0' }) })));
}

postgres.sequential('师傅端款式资料与打印单一致 · 真实数据库', { timeout: 60_000 }, () => {
  beforeAll(async () => {
    session.user.id = `${prefix}_worker`;
    await db.user.create({ data: { id: session.user.id, username: session.user.id, displayName: '师傅', password: 'not-a-login-hash',
      role: 'WORKER', workerType: 'MACHINE', machineType: 'WINDMILL' } });
  });

  it('工单页、报工页和进度页显示改尺寸的实际宽高、现行纸张名称', async () => {
    const fixture = await createFixtureOrder({ width: 88, height: 170 });
    const size = '改尺寸 88×170 毫米，原规格 大号封 90×165mm';
    const pages = [await renderOrder(fixture.orderId), await renderTask(fixture.operationId), await renderTask(fixture.progressId)];
    for (const page of pages) {
      expect(page).toContain(`|规格|${size}|`);
      expect(page).toContain('|纸张|160g暗红珠光纸|');
    }
    for (const page of pages.slice(0, 2)) {
      expect(page).toContain('|规格|大号封 90×165mm|');
      expect(page).toContain('|纸张|艳红珠光纸 160g|');
    }
    expect(forms.operation).toHaveBeenCalledWith(expect.arrayContaining([['喜字', size, '亚金']]));
  });

  it('工单页、报工页和进度页的款号与打印单图号一致', async () => {
    const fixture = await createFixtureOrder({ width: 88, height: 170 });
    const pages = [await renderOrder(fixture.orderId), await renderTask(fixture.operationId), await renderTask(fixture.progressId)];
    for (const page of pages) {
      expect(page).toContain('#3 喜字');
      expect(page).not.toContain('#2');
    }
    for (const page of pages.slice(0, 2)) expect(page).toContain('#1 福字');
    const { listProductionProgressForReporter } = await import('@/lib/production/operation-portal');
    await expect(listProductionProgressForReporter(session.user, [fixture.progressId])).resolves.toMatchObject([{ orderItemFigure: 3, orderItemName: '喜字' }]);
  });

  it('改尺寸但没有宽高时提示待核定', async () => {
    const fixture = await createFixtureOrder(null);
    for (const page of [await renderOrder(fixture.orderId), await renderTask(fixture.operationId), await renderTask(fixture.progressId)]) {
      expect(page).toContain('|规格|改尺寸待核定，原规格 大号封 90×165mm|');
    }
  });

  it('任务列表的款式说明使用相同的尺寸', async () => {
    const fixture = await createFixtureOrder({ width: 88, height: 170 });
    const { listProductionOperationsForReporter } = await import('@/lib/production/operation-portal');
    const [operation] = await listProductionOperationsForReporter(session.user, [fixture.operationId]);
    expect(operation!.sourceLabels).toHaveLength(2);
    expect(operation!.sourceLabels).toEqual(expect.arrayContaining([
      '福字（大号封 90×165mm）', '喜字（改尺寸 88×170 毫米，原规格 大号封 90×165mm）',
    ]));
  });
});
