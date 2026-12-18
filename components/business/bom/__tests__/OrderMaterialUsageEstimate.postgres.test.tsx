import { randomUUID } from 'node:crypto';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { OrderMaterialUsageEstimate } from '@/components/business/bom/OrderMaterialUsageEstimate';
import { MaterialCategory } from '@/generated/prisma/enums';
import { createBom, estimateMaterialUsageForOrderItems } from '@/lib/bom';
import { createMaterial, setMaterialActive } from '@/lib/material';

vi.mock('server-only', () => ({}));
const url = process.env.DATABASE_URL;
const isolated = Boolean(url && url === process.env.E2E_DATABASE_URL && new URL(url).pathname.slice(1) === process.env.E2E_DATABASE_CONFIRM_DATABASE && /(?:^|_)e2e_/.test(new URL(url).pathname));
const postgres = isolated ? describe : describe.skip;

const material = (name: string, category: MaterialCategory = MaterialCategory.OTHER) =>
  createMaterial({ code: null, name, category, specification: category === MaterialCategory.PAPER ? '160g' : null, unit: '张', safetyStock: null, averageCost: null });

async function blankPaperWithBom(suffix: string, sharedId: string) {
  const paperType = `估算纸${suffix}`;
  const paper = await material(`160g${paperType}`, MaterialCategory.PAPER);
  const exclusive = await material(`专用辅料${suffix}`);
  await createBom({ targetType: 'BLANK', productId: null, categoryNodeId: null, blankPaperMaterialId: paper.id, blankSpecificationKey: 'mid',
    name: `${paperType}中号封用料`, version: 1, baseQuantity: 1000, items: [
      { materialId: sharedId, quantity: '500', remark: null },
      { materialId: exclusive.id, quantity: '10', remark: null },
    ] });
  return { paperType, exclusive };
}

const blankItem = (id: string, sequence: number, paperType: string) => ({
  id, sequence, name: `中号封${sequence}`, quantity: 2000, productId: null, pricingRoute: 'STOCK_BLANK' as const,
  paperType, paperWeightGsm: 160, specification: '中号封80×115mm',
});

const heading = (html: string) => /<h3[^>]*>(.*?)<\/h3>/.exec(html)?.[1] ?? null;

postgres('工单物料用量估算的汇总范围', () => {
  it('某款用料清单含停用物料时，汇总注明只含已估算款式，并写出未估算款数和原因', async () => {
    const suffix = randomUUID().slice(0, 8);
    const shared = await material(`共用辅料${suffix}`);
    const first = await blankPaperWithBom(`${suffix}甲`, shared.id);
    const second = await blankPaperWithBom(`${suffix}乙`, shared.id);
    const items = [blankItem('item-1', 1, first.paperType), blankItem('item-2', 2, second.paperType)];

    const complete = await estimateMaterialUsageForOrderItems(items);
    expect(complete.totals.find((row) => row.materialId === shared.id)?.quantity).toBe('2000.0000');
    const completeHtml = renderToStaticMarkup(<OrderMaterialUsageEstimate estimate={complete} />);
    expect(heading(completeHtml)).toBe('汇总');
    expect(completeHtml).not.toContain('未计入汇总');

    await setMaterialActive(second.exclusive.id, false);
    const partial = await estimateMaterialUsageForOrderItems(items);
    expect(partial.items.map((item) => [item.source, item.bom === null, item.issue ?? null])).toEqual([
      ['BLANK', false, null],
      ['BLANK', true, `用料清单包含已停用的物料“${second.exclusive.name}”`],
    ]);
    expect(partial.totals.find((row) => row.materialId === shared.id)?.quantity).toBe('1000.0000');

    const partialHtml = renderToStaticMarkup(<OrderMaterialUsageEstimate estimate={partial} />);
    expect(heading(partialHtml)).toBe('已估算款式汇总');
    expect(partialHtml).toContain('另有 1 款未估算，未计入汇总');
    expect(partialHtml).toContain(`#2 用料清单包含已停用的物料“${second.exclusive.name}”。`);
  });

  it('未配置用料清单的款式同样写明未计入汇总', async () => {
    const suffix = randomUUID().slice(0, 8);
    const shared = await material(`共用辅料${suffix}`);
    const first = await blankPaperWithBom(`${suffix}丙`, shared.id);
    const estimate = await estimateMaterialUsageForOrderItems([
      blankItem('item-1', 1, first.paperType),
      { id: 'item-2', sequence: 2, name: '定制封', quantity: 500, productId: null, pricingRoute: 'MANUAL_QUOTE' as const, paperType: null, paperWeightGsm: null, specification: null },
    ]);
    const html = renderToStaticMarkup(<OrderMaterialUsageEstimate estimate={estimate} />);
    expect(heading(html)).toBe('已估算款式汇总');
    expect(html).toContain('另有 1 款未估算，未计入汇总');
    expect(html).toContain('#2 尚未配置物料清单。');
  });
});
