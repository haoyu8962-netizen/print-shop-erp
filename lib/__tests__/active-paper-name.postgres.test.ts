import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { MaterialCategory } from '@/generated/prisma/enums';
import { mapPrismaUniqueViolation } from '@/lib/admin/action-helpers';
import { db } from '@/lib/db';
import { createMaterial, MaterialNameConflictError, setMaterialActive, updateMaterial } from '@/lib/material';
import { ACTIVE_PAPER_NAME_UNIQUE_TARGETS } from '@/lib/material-paper-identity';

vi.mock('server-only', () => ({}));
const url = process.env.DATABASE_URL;
const isolated = Boolean(url && url === process.env.E2E_DATABASE_URL && new URL(url).pathname.slice(1) === process.env.E2E_DATABASE_CONFIRM_DATABASE && /(?:^|_)e2e_/.test(new URL(url).pathname));
const postgres = isolated ? describe : describe.skip;

type MaterialInput = Parameters<typeof createMaterial>[0];
const paper = (name: string, specification: string, change: Partial<MaterialInput> = {}): MaterialInput => ({
  code: null, name, category: MaterialCategory.PAPER, specification, unit: '张', safetyStock: null, averageCost: null, ...change,
});
const uniqueName = () => `同名纸a${randomUUID().slice(0, 8)}`;

postgres('启用纸张名称唯一', () => {
  it('新建、改名、改分类和启用都在写入前发现重名，并指明已有纸张', async () => {
    const name = uniqueName();
    const first = await createMaterial(paper(name, '160g'));
    const message = `已存在同名的启用纸张（编码 ${first.code}，规格 160g）`;

    await expect(createMaterial(paper(` ${name.toUpperCase()} `, '180g'))).rejects.toThrow(message);
    const other = await createMaterial(paper(uniqueName(), '200g'));
    await expect(updateMaterial(other.id, { ...paper(name, '200g'), code: other.code })).rejects.toThrow(message);
    const bag = await createMaterial(paper(name, '180g', { category: MaterialCategory.BAG }));
    await expect(updateMaterial(bag.id, { ...paper(name, '180g'), code: bag.code })).rejects.toThrow(MaterialNameConflictError);

    await setMaterialActive(first.id, false);
    const replacement = await createMaterial(paper(name, '180g'));
    await expect(setMaterialActive(first.id, true)).rejects.toThrow(`编码 ${replacement.code}，规格 180g`);
    await setMaterialActive(replacement.id, false);
    expect((await setMaterialActive(first.id, true)).isActive).toBe(true);
  });

  it('两人同时新建同名纸张时只有一条成功，另一条提示重名', async () => {
    const name = uniqueName();
    const results = await Promise.allSettled([createMaterial(paper(name, '160g')), createMaterial(paper(name, '180g'))]);
    const rejected = results.filter((result) => result.status === 'rejected');
    expect(rejected).toHaveLength(1);
    expect(rejected[0]!.reason).toBeInstanceOf(MaterialNameConflictError);
    expect(await db.material.count({ where: { name } })).toBe(1);
  });

  it('绕过写入前检查的重名由数据库拒绝，并能识别为名称冲突', async () => {
    const name = uniqueName();
    await createMaterial(paper(name, '160g'));
    const error: unknown = await db.material.create({ data: { ...paper(name, '180g'), code: `RAW-${randomUUID()}` } }).catch((reason: unknown) => reason);
    expect(mapPrismaUniqueViolation(error, [{ field: 'name', targets: ACTIVE_PAPER_NAME_UNIQUE_TARGETS, message: '重名' }]))
      .toEqual({ status: 'invalid', fieldErrors: { name: ['重名'] } });
  });
});
