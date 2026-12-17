import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { MaterialCategory } from '@/generated/prisma/enums';
import { createBom, estimateMaterialUsageForOrderItems } from '@/lib/bom';
import { db } from '@/lib/db';
import { createMaterial, updateMaterial, type MaterialSummary } from '@/lib/material';

vi.mock('server-only', () => ({}));
const url = process.env.DATABASE_URL;
const isolated = Boolean(url && url === process.env.E2E_DATABASE_URL && new URL(url).pathname.slice(1) === process.env.E2E_DATABASE_CONFIRM_DATABASE && /(?:^|_)e2e_/.test(new URL(url).pathname));
const postgres = isolated ? describe : describe.skip;

async function paperWithBom(specification: string | null = '160g') {
  const paperType = `用料纸${randomUUID().slice(0, 8)}`;
  const paper = await createMaterial({ code: null, name: `160g${paperType}`, category: MaterialCategory.PAPER, specification, unit: '张', safetyStock: null, averageCost: null });
  const bom = await createBom({ targetType: 'BLANK', productId: null, categoryNodeId: null, blankPaperMaterialId: paper.id, blankSpecificationKey: 'mid',
    name: `${paperType}中号封用料`, version: 1, baseQuantity: 1000, items: [{ materialId: paper.id, quantity: '500', remark: null }] });
  return { paper, paperType, bom };
}

const details = (paper: MaterialSummary, change: { name?: string; specification?: string | null; category?: MaterialCategory }) => ({
  code: paper.code, name: paper.name, category: paper.category, specification: paper.specification, unit: paper.unit, safetyStock: null, averageCost: null, ...change,
});

async function estimate(paperType: string) {
  const result = await estimateMaterialUsageForOrderItems([{ id: 'item', sequence: 1, name: '中号封', quantity: 2000, productId: null, pricingRoute: 'STOCK_BLANK', paperType, paperWeightGsm: 160, specification: '中号封80×115mm' }]);
  return { bomId: result.items[0]!.bom?.id ?? null, issue: result.items[0]!.issue ?? null, quantities: result.totals.map((row) => row.quantity) };
}

postgres('空白封用料清单使用的纸张改规格', () => {
  it.each(['160g A4', '160g 787×1092mm', '160g 12cm', 'A3', 'A4 160g', '787×1092mm 160g'])('补填尺寸 %s 后仍按原用料清单估算，并且可以改回', async (specification) => {
    const { paper, paperType, bom } = await paperWithBom();
    const before = await estimate(paperType);
    expect(before).toEqual({ bomId: bom.id, issue: null, quantities: ['1000.0000'] });

    const sized = await updateMaterial(paper.id, details(paper, { specification }));
    expect(sized.specification).toBe(specification);
    expect(await estimate(paperType)).toEqual(before);

    expect((await updateMaterial(paper.id, details(paper, { specification: '160g' }))).specification).toBe('160g');
    expect(await estimate(paperType)).toEqual(before);
  });

  it('规格写入另一种纸张名称时拒绝保存，原用料清单继续可用', async () => {
    const { paper, paperType, bom } = await paperWithBom();
    await expect(updateMaterial(paper.id, details(paper, { specification: '160g 红色' }))).rejects.toThrow('规格只能填写克重和尺寸');
    expect((await db.material.findUniqueOrThrow({ where: { id: paper.id } })).specification).toBe('160g');
    expect((await estimate(paperType)).bomId).toBe(bom.id);
  });

  it('已经保存的异常规格可以改回，但不能改成另一种纸张', async () => {
    const { paper, paperType, bom } = await paperWithBom();
    const other = `别的纸${randomUUID().slice(0, 8)}`;
    await db.material.update({ where: { id: paper.id }, data: { specification: `160g ${other}` } });
    expect(await estimate(paperType)).toMatchObject({ bomId: null, quantities: [] });

    await expect(updateMaterial(paper.id, details(paper, { name: `160g${other}`, specification: '160g' }))).rejects.toThrow('用料');
    await expect(updateMaterial(paper.id, details(paper, { specification: '160g', category: MaterialCategory.OTHER }))).rejects.toThrow('用料');
    await updateMaterial(paper.id, details(paper, { specification: '160g A4' }));
    expect((await estimate(paperType)).bomId).toBe(bom.id);
  });

  it.each(['160g A4', 'A4 160g', '787×1092mm 160g'])('两种纸张可以登记相同尺寸 %s，并分别新建用料清单', async (specification) => {
    const first = await paperWithBom(specification);
    const second = await paperWithBom(specification);
    expect((await estimate(first.paperType)).bomId).toBe(first.bom.id);
    expect((await estimate(second.paperType)).bomId).toBe(second.bom.id);
  });
});
