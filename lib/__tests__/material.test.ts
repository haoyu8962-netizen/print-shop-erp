import { describe, it, expect, vi, beforeEach } from 'vitest';
import { MaterialCategory } from '../../generated/prisma/enums';

const { dbMock, txMock } = vi.hoisted(() => {
  const tx = {
    $queryRaw: vi.fn(),
    $executeRaw: vi.fn(),
    material: { create: vi.fn(), findUnique: vi.fn(), update: vi.fn(), findMany: vi.fn() },
    product: { count: vi.fn(), findMany: vi.fn() },
    customerPriceRule: { findMany: vi.fn() },
    orderItem: { findMany: vi.fn() },
  };
  return {
    txMock: tx,
    dbMock: {
      businessCodeSequence: {
        upsert: vi.fn(),
      },
      material: {
        count: vi.fn(),
        findMany: vi.fn(),
        findUnique: vi.fn(),
        create: vi.fn(),
        update: vi.fn(),
      },
      $transaction: vi.fn((cb: (txArg: typeof tx) => unknown) => cb(tx)),
    },
  };
});

vi.mock('@/lib/db', () => ({ db: dbMock }));

import {
  createMaterial,
  getMaterialSummary,
  listActivePaperOrderOptions,
  listMaterialsPage,
  MaterialInvariantError,
  MaterialUnitChangeError,
  setMaterialActive,
  setPaperOutOfStock,
  updateMaterial,
} from '../material';
import { RETIRED_PAPER_MESSAGE } from '../rules/paper-availability';

beforeEach(() => {
  txMock.product.count.mockReset().mockResolvedValue(0);
  txMock.material.findMany.mockReset().mockResolvedValue([]);
  txMock.product.findMany.mockReset().mockResolvedValue([]);
  txMock.customerPriceRule.findMany.mockReset().mockResolvedValue([]);
  txMock.orderItem.findMany.mockReset().mockResolvedValue([]);
  dbMock.businessCodeSequence.upsert.mockReset();
  for (const fn of Object.values(dbMock.material)) fn.mockReset();
  dbMock.$transaction.mockReset().mockImplementation((cb) => cb(txMock));
  txMock.$queryRaw.mockReset().mockResolvedValue([]);
  txMock.$executeRaw.mockReset().mockResolvedValue(undefined);
  txMock.material.create.mockReset();
  txMock.material.findUnique.mockReset();
  txMock.material.update.mockReset();
});

const makeMaterial = (over = {}) => ({
  id: 'mat1',
  code: 'PAPER-A4',
  name: 'A4 白卡纸',
  category: MaterialCategory.PAPER,
  specification: '250g A4',
  unit: '张',
  searchPinyin: null,
  searchPinyinInitials: null,
  outOfStock: false,
  isActive: true,
  createdAt: new Date('2026-06-28T00:00:00Z'),
  updatedAt: new Date('2026-06-28T00:00:00Z'),
  ...over,
});

describe('listMaterialsPage', () => {
  it('uses count, skip, take, and database ordering instead of loading all rows', async () => {
    dbMock.material.count.mockResolvedValue(3);
    dbMock.material.findMany.mockResolvedValue([
      makeMaterial({ id: 'b', code: 'B' }),
    ]);

    const page = await listMaterialsPage({
      page: 2,
      pageSize: 1,
      sort: 'code',
      direction: 'asc',
    });

    expect(page.rows.map((row) => row.id)).toEqual(['b']);
    expect(page.total).toBe(3);
    expect(page.page).toBe(2);
    expect(page.pageCount).toBe(3);
    expect(dbMock.material.count).toHaveBeenCalledWith({ where: undefined });
    expect(dbMock.material.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        skip: 1,
        take: 1,
        orderBy: [{ code: 'asc' }, { id: 'asc' }],
      }),
    );
  });

  it('applies the search filter to both count and bounded row queries', async () => {
    dbMock.material.count.mockResolvedValue(3);
    dbMock.material.findMany.mockResolvedValue([
      makeMaterial({ id: 'exact', name: '白卡纸' }),
      makeMaterial({ id: 'prefix', name: '白卡纸 250g' }),
    ]);

    const page = await listMaterialsPage({
      q: '白卡纸',
      page: 1,
      pageSize: 2,
      sort: 'default',
      direction: 'asc',
    });

    expect(page.rows.map((row) => row.id)).toEqual(['exact', 'prefix']);
    expect(page.total).toBe(3);
    const expectedWhere = expect.objectContaining({ OR: expect.any(Array) });
    expect(dbMock.material.count).toHaveBeenCalledWith({ where: expectedWhere });
    expect(dbMock.material.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: expectedWhere,
        skip: 0,
        take: 2,
      }),
    );
  });

  it('applies an exact material category scope to count and row queries', async () => {
    dbMock.material.count.mockResolvedValue(1);
    dbMock.material.findMany.mockResolvedValue([makeMaterial()]);

    await listMaterialsPage({
      category: MaterialCategory.PAPER,
      page: 1,
      pageSize: 20,
      sort: 'default',
      direction: 'asc',
    });

    expect(dbMock.material.count).toHaveBeenCalledWith({
      where: { category: MaterialCategory.PAPER },
    });
    expect(dbMock.material.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { category: MaterialCategory.PAPER },
      }),
    );
  });

  it('可从通用物料列表同时排除纸张主数据', async () => {
    dbMock.material.count.mockResolvedValue(1);
    dbMock.material.findMany.mockResolvedValue([
      makeMaterial({ category: MaterialCategory.FOIL }),
    ]);

    await listMaterialsPage({
      excludeCategory: MaterialCategory.PAPER,
      page: 1,
      pageSize: 20,
      sort: 'default',
      direction: 'asc',
    });

    const expectedWhere = {
      category: { not: MaterialCategory.PAPER },
    };
    expect(dbMock.material.count).toHaveBeenCalledWith({
      where: expectedWhere,
    });
    expect(dbMock.material.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: expectedWhere }),
    );
  });
});

describe('listActivePaperOrderOptions', () => {
  it('returns only active paper fields in stable display order', async () => {
    dbMock.material.findMany.mockResolvedValue([]);

    await listActivePaperOrderOptions();

    expect(dbMock.material.findMany).toHaveBeenCalledWith({
      where: { category: MaterialCategory.PAPER, isActive: true },
      select: {
        id: true,
        code: true,
        name: true,
        specification: true,
        unit: true,
      },
      orderBy: [{ name: 'asc' }, { specification: 'asc' }, { id: 'asc' }],
    });
  });
});

describe('createMaterial', () => {
  it('generates a material code when the operator leaves it blank', async () => {
    dbMock.businessCodeSequence.upsert.mockResolvedValueOnce({ value: 23 });
    txMock.material.create.mockResolvedValue(makeMaterial({ code: 'MAT-000023' }));

    await createMaterial({
      code: null,
      name: 'A4 白卡纸',
      category: MaterialCategory.PAPER,
      specification: null,
      unit: '张',
    });

    expect(txMock.material.create.mock.calls[0][0].data.code).toBe('MAT-000023');
  });

  it('forces isActive=true and writes only catalog fields', async () => {
    txMock.material.create.mockResolvedValue(makeMaterial());
    await createMaterial({
      code: 'PAPER-A4',
      name: 'A4 白卡纸',
      category: MaterialCategory.PAPER,
      specification: '250g A4',
      unit: '张',
    });
    const data = txMock.material.create.mock.calls[0][0].data;
    expect(data).toEqual({
      code: 'PAPER-A4',
      name: 'A4 白卡纸',
      category: MaterialCategory.PAPER,
      specification: '250g A4',
      unit: '张',
      isActive: true,
    });
  });

  it.each([MaterialCategory.PAPER, MaterialCategory.FOIL])(
    'takes the price snapshot write lock before creating %s catalog facts',
    async (category) => {
      txMock.material.create.mockResolvedValue(makeMaterial({ category }));

      await createMaterial({
        code: 'CATALOG-FACT',
        name: '建单目录事实',
        category,
        specification: null,
        unit: '张',
      });

      expect(txMock.$executeRaw).toHaveBeenCalledTimes(1);
      expect(txMock.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
        txMock.material.create.mock.invocationCallOrder[0],
      );
    },
  );
});

describe('updateMaterial', () => {
  it('已关联建单产品的纸张不能改写身份，避免销售选择和历史规则失联', async () => {
    const material = makeMaterial({ unit: '张' });
    txMock.material.findUnique.mockResolvedValue(material);
    txMock.product.count.mockResolvedValue(1);
    await expect(updateMaterial('mat1', { code: material.code, name: '改名', category: MaterialCategory.PAPER,
      specification: material.specification, unit: '张',
    })).rejects.toThrow('纸张已用于历史产品');
    expect(txMock.material.update).not.toHaveBeenCalled();
  });

  it.each([
    ['改成含斜线的名称', makeMaterial({ name: '160g甲纸' }), MaterialCategory.PAPER, false],
    ['把含斜线的其他物料改为纸张', makeMaterial({ name: '160g甲/乙纸', category: MaterialCategory.OTHER }), MaterialCategory.PAPER, false],
    ['原有含斜线名称不变', makeMaterial({ name: '160g甲/乙纸' }), MaterialCategory.PAPER, true],
    ['非纸张物料', makeMaterial({ name: '油墨', category: MaterialCategory.OTHER }), MaterialCategory.OTHER, true],
  ])('%s：按纸张名称规则处理', async (_label, material, category, allowed) => {
    txMock.material.findUnique.mockResolvedValue(material);
    txMock.material.update.mockResolvedValue(material);
    const result = updateMaterial('mat1', { code: material.code, name: '160g甲/乙纸', category,
      specification: material.specification, unit: '张' });
    if (allowed) await expect(result).resolves.toBeDefined();
    else await expect(result).rejects.toThrow('纸张名称不能包含斜线或竖线');
    expect(txMock.material.update).toHaveBeenCalledTimes(allowed ? 1 : 0);
  });

  it('throws when target missing', async () => {
    txMock.material.findUnique.mockResolvedValue(null);
    await expect(
      updateMaterial('missing', {
        code: 'PAPER-A4',
        name: 'A4 白卡纸',
        category: MaterialCategory.PAPER,
        specification: null,
        unit: '张',
      }),
    ).rejects.toBeInstanceOf(MaterialInvariantError);
    expect(txMock.material.update).not.toHaveBeenCalled();
  });

  it('allows same-unit metadata edits without writing unit or active state', async () => {
    txMock.material.findUnique.mockResolvedValue(makeMaterial({ unit: '张' }));
    txMock.material.update.mockResolvedValue(makeMaterial({ name: '改名' }));

    await updateMaterial('mat1', {
      code: 'PAPER-A4',
      name: '改名',
      category: MaterialCategory.PAPER,
      specification: null,
      unit: '张',
    });
    const data = txMock.material.update.mock.calls[0][0].data as Record<
      string,
      unknown
    >;
    expect('unit' in data).toBe(false);
    expect('isActive' in data).toBe(false);
  });

  it('rejects a unit change', async () => {
    txMock.material.findUnique.mockResolvedValue(makeMaterial({ unit: 'kg' }));
    await expect(
      updateMaterial('mat1', {
        code: 'INK-1',
        name: '专色油墨',
        category: MaterialCategory.OTHER,
        specification: null,
        unit: '卷',
      }),
    ).rejects.toMatchObject({
      name: MaterialUnitChangeError.name,
      message: expect.stringContaining('请新建物料'),
    });
    expect(txMock.material.update).not.toHaveBeenCalled();
  });

  it('holds the price snapshot write lock across read and update', async () => {
    txMock.material.findUnique.mockResolvedValue(makeMaterial({ unit: '张' }));
    txMock.material.update.mockResolvedValue(makeMaterial({ name: '改名' }));

    await updateMaterial('mat1', {
      code: 'PAPER-A4',
      name: '改名',
      category: MaterialCategory.PAPER,
      specification: null,
      unit: '张',
    });

    expect(txMock.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
      txMock.material.findUnique.mock.invocationCallOrder[0],
    );
    expect(txMock.material.findUnique.mock.invocationCallOrder[0]).toBeLessThan(
      txMock.material.update.mock.invocationCallOrder[0],
    );
  });
});

describe('setMaterialActive', () => {
  it('no-ops when already matching', async () => {
    const material = makeMaterial({ isActive: true });
    txMock.material.findUnique.mockResolvedValue(material);
    const result = await setMaterialActive('mat1', true);
    expect(result).toBe(material);
    expect(txMock.material.update).not.toHaveBeenCalled();
    expect(txMock.$executeRaw).toHaveBeenCalledTimes(1);
  });

  it('flips isActive when different', async () => {
    txMock.material.findUnique.mockResolvedValue(makeMaterial({ isActive: true }));
    txMock.material.update.mockResolvedValue(makeMaterial({ isActive: false }));
    await setMaterialActive('mat1', false);
    expect(txMock.material.update.mock.calls[0][0].data).toEqual({ isActive: false });
    expect(txMock.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
      txMock.material.findUnique.mock.invocationCallOrder[0],
    );
    expect(txMock.material.findUnique.mock.invocationCallOrder[0]).toBeLessThan(
      txMock.material.update.mock.invocationCallOrder[0],
    );
  });
});

describe('setPaperOutOfStock', () => {
  it('marks a paper out of stock under the price rule write lock', async () => {
    txMock.material.findUnique.mockResolvedValue(makeMaterial({ outOfStock: false }));
    txMock.material.update.mockResolvedValue(makeMaterial({ outOfStock: true }));

    const result = await setPaperOutOfStock('mat1', true);

    expect(result.outOfStock).toBe(true);
    expect(txMock.material.update.mock.calls[0][0]).toMatchObject({
      where: { id: 'mat1' },
      data: { outOfStock: true },
    });
    expect(txMock.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(
      txMock.material.findUnique.mock.invocationCallOrder[0],
    );
  });

  it('restores supply', async () => {
    txMock.material.findUnique.mockResolvedValue(makeMaterial({ outOfStock: true }));
    txMock.material.update.mockResolvedValue(makeMaterial({ outOfStock: false }));

    await setPaperOutOfStock('mat1', false);

    expect(txMock.material.update.mock.calls[0][0].data).toEqual({ outOfStock: false });
  });

  it('no-ops when the flag already matches', async () => {
    const material = makeMaterial({ outOfStock: true });
    txMock.material.findUnique.mockResolvedValue(material);

    await expect(setPaperOutOfStock('mat1', true)).resolves.toBe(material);
    expect(txMock.material.update).not.toHaveBeenCalled();
  });

  it('rejects a missing material', async () => {
    txMock.material.findUnique.mockResolvedValue(null);

    await expect(setPaperOutOfStock('missing', true)).rejects.toBeInstanceOf(
      MaterialInvariantError,
    );
    expect(txMock.material.update).not.toHaveBeenCalled();
  });

  it('rejects a material that is not paper', async () => {
    txMock.material.findUnique.mockResolvedValue(
      makeMaterial({ category: MaterialCategory.FOIL }),
    );

    await expect(setPaperOutOfStock('mat1', true)).rejects.toThrow(
      '目标纸张不存在或不属于纸张分类',
    );
    expect(txMock.material.update).not.toHaveBeenCalled();
  });
});

describe('getMaterialSummary', () => {
  it('returns null when absent', async () => {
    dbMock.material.findUnique.mockResolvedValue(null);
    await expect(getMaterialSummary('missing')).resolves.toBeNull();
  });
});

describe('paper identity guard entry points', () => {
  const data = {
    code: 'PAPER-IDENTITY', name: '160g红卡', category: MaterialCategory.PAPER,
    specification: null, unit: '张',
  };
  it('checks duplicates under the existing write lock before creating', async () => {
    txMock.material.findMany.mockResolvedValue([makeMaterial({ name: '红卡', specification: '160g', isActive: false })]);
    await expect(createMaterial(data)).rejects.toBeInstanceOf(MaterialInvariantError);
    expect(txMock.material.create).not.toHaveBeenCalled();
    expect(txMock.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(txMock.material.findMany.mock.invocationCallOrder[0]);
  });
  it('rejects a rename referenced only by product text under the same lock', async () => {
    txMock.material.findUnique.mockResolvedValue(makeMaterial(data));
    txMock.product.findMany.mockResolvedValue([{ paperType: '160g红卡', weight: 160 }]);
    await expect(updateMaterial('mat1', { ...data, name: '160g新纸' })).rejects.toBeInstanceOf(MaterialInvariantError);
    expect(txMock.material.update).not.toHaveBeenCalled();
    expect(txMock.$executeRaw.mock.invocationCallOrder[0]).toBeLessThan(txMock.product.findMany.mock.invocationCallOrder[0]);
  });
  it('keeps FK protection when another material carries the same identity', async () => {
    txMock.material.findUnique.mockResolvedValue(makeMaterial(data));
    txMock.material.findMany.mockResolvedValue([makeMaterial({ ...data, id: 'duplicate' })]);
    txMock.product.count.mockResolvedValue(1);
    await expect(updateMaterial('mat1', { ...data, name: '160g新纸' })).rejects.toThrow('纸张已用于历史产品');
    expect(txMock.material.update).not.toHaveBeenCalled();
  });
  it('saving a duplicate paper without identity changes remains possible', async () => {
    txMock.material.findUnique.mockResolvedValue(makeMaterial(data));
    txMock.material.findMany.mockResolvedValue([makeMaterial({ ...data, id: 'duplicate' })]);
    await updateMaterial('mat1', data);
    expect(txMock.material.findMany).not.toHaveBeenCalled();
    expect(txMock.material.update).toHaveBeenCalledOnce();
  });
  it.each([
    { name: '120g红卡', specification: null },
    { name: '红卡', specification: '120g A4' },
  ])('停用克重的纸张不能新建，也不能由其他克重改成：%j', async (retired) => {
    await expect(createMaterial({ ...data, ...retired })).rejects.toThrow(RETIRED_PAPER_MESSAGE);
    txMock.material.findUnique.mockResolvedValue(makeMaterial(data));
    await expect(updateMaterial('mat1', { ...data, ...retired })).rejects.toThrow(RETIRED_PAPER_MESSAGE);
    txMock.material.findUnique.mockResolvedValue(makeMaterial({ ...data, ...retired, category: MaterialCategory.OTHER }));
    await expect(updateMaterial('mat1', { ...data, ...retired })).rejects.toThrow(RETIRED_PAPER_MESSAGE);
    expect(txMock.material.create).not.toHaveBeenCalled();
    expect(txMock.material.update).not.toHaveBeenCalled();
  });
  it('已有的停用克重纸张可以维护其他资料，不能改成另一种停用克重纸张', async () => {
    const historical = { ...data, name: '120g红卡', specification: '120g' };
    txMock.material.findUnique.mockResolvedValue(makeMaterial(historical));
    await updateMaterial('mat1', { ...historical, specification: '120g A4' });
    expect(txMock.material.update).toHaveBeenCalledOnce();
    await expect(updateMaterial('mat1', { ...historical, name: '120g蓝卡' })).rejects.toThrow(RETIRED_PAPER_MESSAGE);
    expect(txMock.material.update).toHaveBeenCalledOnce();
  });
  it('其他分类的物料不受纸张克重限制', async () => {
    await createMaterial({ ...data, name: '120g胶水', category: MaterialCategory.OTHER });
    expect(txMock.material.create).toHaveBeenCalledOnce();
  });
  it('unweighted acceptance paper creation retains existing behavior', async () => {
    await createMaterial({ ...data, name: '验收纸张20260920' });
    expect(txMock.material.findMany).not.toHaveBeenCalled();
    expect(txMock.material.create).toHaveBeenCalledOnce();
  });
});
