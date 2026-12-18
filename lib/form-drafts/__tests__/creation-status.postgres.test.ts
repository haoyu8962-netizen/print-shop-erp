import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { createBomSchema } from '@/lib/auth/schemas';
import { db } from '@/lib/db';
import { bomCreationFacts } from '../creation-facts';
import { creationPayloadHash } from '../creation-request';
import { describeCreationDifferences } from '../creation-status';

const url = process.env.DATABASE_URL;
const isolated = Boolean(url && url === process.env.E2E_DATABASE_URL &&
  new URL(url).pathname.slice(1) === process.env.E2E_DATABASE_CONFIRM_DATABASE &&
  /(?:^|_)e2e_/.test(new URL(url).pathname));
const postgres = isolated ? describe : describe.skip;
vi.mock('server-only', () => ({}));

postgres('创建结果核对的差异文字', () => {
  it('用料清单换成同名分类和同名物料时，差异写出完整分类和物料编码', async () => {
    const tag = randomUUID().replaceAll('-', '').slice(0, 10);
    const parents = [`甲${tag}`, `乙${tag}`];
    const [first, second] = await Promise.all(['a', 'b'].map(async (side, index) => {
      await db.productCategoryNode.create({ data: { id: `f244_${side}_${tag}`, path: `product.f244${side}${tag}`, name: parents[index]!, legacyCategory: 'CUSTOM_FLAT_FOIL' } });
      const child = await db.productCategoryNode.create({ data: { id: `f244_${side}_${tag}_classic`, path: `product.f244${side}${tag}.classic`, name: '经典', legacyCategory: 'CUSTOM_FLAT_FOIL' } });
      const material = await db.material.create({ data: { id: `f244_${side}_${tag}_mat`, code: `F244-${side}-${tag}`, name: `同名辅料${tag}`, category: 'OTHER', unit: '件' } });
      return { categoryId: child.id, materialId: material.id, materialCode: material.code };
    }));
    const payload = (target: { categoryId: string; materialId: string }) => ({
      targetType: 'CATEGORY' as const, productId: '', categoryNodeId: target.categoryId, blankPaperMaterialId: '', blankSpecificationKey: '',
      name: '同名分类用料', version: '1', baseQuantity: '1000',
      rows: [{ rowId: randomUUID(), materialId: target.materialId, quantity: '2', remark: '' }],
    });
    const original = payload(first!);
    const previous = bomCreationFacts(createBomSchema.parse({ ...original, items: original.rows }));

    const changes = await describeCreationDifferences('bom-new', previous, creationPayloadHash(previous), payload(second!));

    expect(changes).toEqual([
      { label: '产品结构分类', before: `${parents[0]} / 经典`, after: `${parents[1]} / 经典` },
      { label: '物料行', before: `${first!.materialCode} · 同名辅料${tag}（件） × 2.0000`, after: `${second!.materialCode} · 同名辅料${tag}（件） × 2.0000` },
    ]);
  });
});
