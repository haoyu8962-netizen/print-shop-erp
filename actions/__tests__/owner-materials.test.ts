import { describe, it, expect, vi, beforeEach } from 'vitest';
import { Prisma } from '../../generated/prisma/client';
import { MaterialCategory } from '../../generated/prisma/enums';
import { UnauthorizedError } from '../../lib/auth/errors';

const {
  permissionsMock,
  materialMock,
  revalidatePathMock,
  redirectMock,
  MockMaterialInvariantError,
  MockMaterialNameConflictError,
  MockMaterialUnitChangeError,
} = vi.hoisted(() => ({
  permissionsMock: { requirePermission: vi.fn() },
  materialMock: {
    createMaterial: vi.fn(),
    updateMaterial: vi.fn(),
    setMaterialActive: vi.fn(),
    setPaperOutOfStock: vi.fn(),
    getMaterialSummary: vi.fn(),
  },
  revalidatePathMock: vi.fn(),
  redirectMock: vi.fn((path: string) => {
    throw new Error(`NEXT_REDIRECT:${path}`);
  }),
  MockMaterialInvariantError: class extends Error {
    constructor(message: string) {
      super(message);
      this.name = 'MaterialInvariantError';
    }
  },
  MockMaterialNameConflictError: class extends Error {},
  MockMaterialUnitChangeError: class extends Error {
    constructor(message: string) {
      super(message);
      this.name = 'MaterialUnitChangeError';
    }
  },
}));

vi.mock('@/lib/auth/permissions', () => ({
  requirePermission: permissionsMock.requirePermission,
}));
vi.mock('@/lib/material', () => ({
  createMaterial: materialMock.createMaterial,
  updateMaterial: materialMock.updateMaterial,
  setMaterialActive: materialMock.setMaterialActive,
  setPaperOutOfStock: materialMock.setPaperOutOfStock,
  getMaterialSummary: materialMock.getMaterialSummary,
  MaterialInvariantError: MockMaterialInvariantError,
  MaterialNameConflictError: MockMaterialNameConflictError,
  MaterialUnitChangeError: MockMaterialUnitChangeError,
}));
vi.mock('next/cache', () => ({ revalidatePath: revalidatePathMock }));
vi.mock('next/navigation', () => ({ redirect: redirectMock }));

import {
  createNonPaperMaterialAction,
  setPaperActiveAction,
  setPaperOutOfStockAction,
  setMaterialActiveAction,
  updatePaperAction,
  updateMaterialAction,
} from '../owner-materials';

const ownerActor = {
  id: 'actor-owner',
  username: 'admin',
  displayName: '管理员',
  role: 'ADMIN',
  workerType: null,
  machineType: null,
};

const validMaterial = {
  code: 'PAPER-A4',
  name: 'A4 白卡纸',
  category: 'PAPER',
  specification: '250g A4',
  unit: '张',
};

const validFoil = {
  code: 'FOIL-GOLD',
  name: '亮金',
  category: 'FOIL',
  specification: '640mm',
  unit: '卷',
};

const fd = (data: Record<string, string>) => {
  const form = new FormData();
  for (const [key, value] of Object.entries(data)) form.set(key, value);
  return form;
};

beforeEach(() => {
  permissionsMock.requirePermission.mockReset();
  materialMock.createMaterial.mockReset();
  materialMock.updateMaterial.mockReset();
  materialMock.setMaterialActive.mockReset();
  materialMock.setPaperOutOfStock.mockReset();
  materialMock.getMaterialSummary.mockReset();
  revalidatePathMock.mockReset();
  redirectMock.mockReset().mockImplementation((path: string) => {
    throw new Error(`NEXT_REDIRECT:${path}`);
  });
});

describe('createNonPaperMaterialAction', () => {
  it('passes null to the library when code is left for automatic generation', async () => {
    permissionsMock.requirePermission.mockResolvedValue(ownerActor);
    materialMock.createMaterial.mockResolvedValue({ id: 'mat1' });

    await expect(
      createNonPaperMaterialAction(null, fd({ ...validFoil, code: '' })),
    ).rejects.toThrow(/NEXT_REDIRECT/);

    expect(materialMock.createMaterial).toHaveBeenCalledWith(
      expect.objectContaining({ code: null }),
    );
  });

  it("first-line requirePermission('material:manage')", async () => {
    permissionsMock.requirePermission.mockImplementation(async () => {
      throw new UnauthorizedError('未登录');
    });
    await expect(
      createNonPaperMaterialAction(null, fd(validFoil)),
    ).rejects.toBeInstanceOf(UnauthorizedError);
    expect(permissionsMock.requirePermission).toHaveBeenCalledWith('material:manage');
    expect(materialMock.createMaterial).not.toHaveBeenCalled();
  });

  it('returns invalid on schema failure', async () => {
    permissionsMock.requirePermission.mockResolvedValue(ownerActor);
    const result = await createNonPaperMaterialAction(
      null,
      fd({ ...validFoil, name: '' }),
    );
    expect(result.status).toBe('invalid');
    expect(materialMock.createMaterial).not.toHaveBeenCalled();
  });

  it('passes only catalog fields to lib.createMaterial and returns to the material page', async () => {
    permissionsMock.requirePermission.mockResolvedValue(ownerActor);
    materialMock.createMaterial.mockResolvedValue({ id: 'foil-1' });

    await expect(
      createNonPaperMaterialAction(
        null,
        fd({ ...validFoil, safetyStock: '2.00', averageCost: '0.1200', currentStock: '999' }),
      ),
    ).rejects.toThrow(/NEXT_REDIRECT/);

    expect(materialMock.createMaterial).toHaveBeenCalledWith({
      code: 'FOIL-GOLD',
      name: '亮金',
      category: MaterialCategory.FOIL,
      specification: '640mm',
      unit: '卷',
    });
    expect(redirectMock).toHaveBeenCalledWith('/owner/materials/foil-1?created=1');
    expect(revalidatePathMock).toHaveBeenCalledWith('/owner/materials');
  });

  it('拒绝纸张分类，纸张在规则配置中心维护', async () => {
    permissionsMock.requirePermission.mockResolvedValue(ownerActor);

    const result = await createNonPaperMaterialAction(null, fd(validMaterial));

    expect(result).toEqual({
      status: 'invalid',
      fieldErrors: {
        category: ['纸张请在规则配置中心统一维护'],
      },
    });
    expect(materialMock.createMaterial).not.toHaveBeenCalled();
    expect(redirectMock).not.toHaveBeenCalled();
  });

  it('maps P2002 on material code to invalid.code field error', async () => {
    permissionsMock.requirePermission.mockResolvedValue(ownerActor);
    materialMock.createMaterial.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError('dup', {
        code: 'P2002',
        clientVersion: 'test',
        meta: { target: ['code'] },
      }),
    );
    const result = await createNonPaperMaterialAction(null, fd(validFoil));
    expect(result.status).toBe('invalid');
    if (result.status === 'invalid') {
      expect(result.fieldErrors.code).toContain('该物料编码已被占用');
    }
  });
});

describe('updateMaterialAction', () => {
  it('requires material:manage', async () => {
    permissionsMock.requirePermission.mockImplementation(async () => {
      throw new UnauthorizedError('未登录');
    });
    await expect(updateMaterialAction('mat1', null, fd(validMaterial))).rejects.toBeInstanceOf(
      UnauthorizedError,
    );
  });

  it('纸张专用更新不允许修改分类或跨类编辑', async () => {
    permissionsMock.requirePermission.mockResolvedValue(ownerActor);
    materialMock.getMaterialSummary.mockResolvedValue({
      id: 'paper-1',
      category: MaterialCategory.PAPER,
    });
    materialMock.updateMaterial.mockResolvedValue({ id: 'paper-1' });

    await updatePaperAction(
      'paper-1',
      null,
      fd({ ...validMaterial, category: MaterialCategory.OTHER }),
    );
    expect(materialMock.updateMaterial).toHaveBeenCalledWith(
      'paper-1',
      expect.objectContaining({ category: MaterialCategory.PAPER }),
    );

    materialMock.getMaterialSummary.mockResolvedValue({
      id: 'foil-1',
      category: MaterialCategory.FOIL,
    });
    const result = await updatePaperAction(
      'foil-1',
      null,
      fd(validMaterial),
    );
    expect(result.status).toBe('error');
    expect(materialMock.updateMaterial).toHaveBeenCalledTimes(1);
  });

  it('maps MaterialInvariantError to error status', async () => {
    permissionsMock.requirePermission.mockResolvedValue(ownerActor);
    materialMock.updateMaterial.mockRejectedValueOnce(
      new MockMaterialInvariantError('目标物料不存在'),
    );
    const result = await updateMaterialAction('mat1', null, fd(validMaterial));
    expect(result.status).toBe('error');
  });

  it('maps an immutable unit change to the unit field', async () => {
    permissionsMock.requirePermission.mockResolvedValue(ownerActor);
    materialMock.updateMaterial.mockRejectedValueOnce(
      new MockMaterialUnitChangeError('物料创建后不能修改单位；如需新单位，请新建物料'),
    );

    const result = await updateMaterialAction(
      'mat1',
      null,
      fd({ ...validMaterial, unit: '卷' }),
    );

    expect(result).toEqual({
      status: 'invalid',
      fieldErrors: {
        unit: ['物料创建后不能修改单位；如需新单位，请新建物料'],
      },
    });
  });

  it('启用纸张重名时在名称处提示，启用按钮按整体错误提示', async () => {
    permissionsMock.requirePermission.mockResolvedValue(ownerActor);
    const driverError = Object.assign(new Error('重复'), {
      code: 'P2002', meta: { driverAdapterError: { cause: { constraint: { fields: ['lower(btrim(name'] } } } },
    });
    const message = '已存在同名的启用纸张，请使用唯一名称或先停用旧记录';
    materialMock.updateMaterial.mockRejectedValueOnce(driverError);
    expect(await updateMaterialAction('mat1', null, fd(validMaterial))).toEqual({ status: 'invalid', fieldErrors: { name: [message] } });
    materialMock.updateMaterial.mockRejectedValueOnce(new MockMaterialNameConflictError('与其他纸张重名'));
    expect(await updateMaterialAction('mat1', null, fd(validMaterial))).toEqual({ status: 'invalid', fieldErrors: { name: ['与其他纸张重名'] } });
    materialMock.setMaterialActive.mockRejectedValueOnce(driverError);
    expect(await setMaterialActiveAction('mat1', true)).toEqual({ status: 'error', message });
  });

  it('forwards only catalog fields through basic edit', async () => {
    permissionsMock.requirePermission.mockResolvedValue(ownerActor);
    materialMock.updateMaterial.mockResolvedValue({ id: 'mat1' });
    await updateMaterialAction(
      'mat1',
      null,
      fd({ ...validMaterial, currentStock: '999', safetyStock: '2.00', averageCost: '0.1200', isActive: 'on' }),
    );
    expect(materialMock.updateMaterial).toHaveBeenCalledWith('mat1', {
      code: 'PAPER-A4',
      name: 'A4 白卡纸',
      category: MaterialCategory.PAPER,
      specification: '250g A4',
      unit: '张',
    });
  });

  it('revalidates the material pages, paper pages and order entry pickers on success', async () => {
    permissionsMock.requirePermission.mockResolvedValue(ownerActor);
    materialMock.updateMaterial.mockResolvedValue({ id: 'mat1' });
    const result = await updateMaterialAction('mat1', null, fd(validMaterial));
    expect(result.status).toBe('success');
    expect(revalidatePathMock.mock.calls.map(([path]) => path)).toEqual([
      '/owner/materials',
      '/owner/materials/mat1',
      '/owner/rules/papers',
      '/owner/rules/papers/mat1',
      '/workbench',
      '/orders/new',
    ]);
  });
});

describe('setMaterialActiveAction', () => {
  it('requires material:manage', async () => {
    permissionsMock.requirePermission.mockImplementation(async () => {
      throw new UnauthorizedError('未登录');
    });
    await expect(setMaterialActiveAction('mat1', false)).rejects.toBeInstanceOf(
      UnauthorizedError,
    );
  });

  it('纸张专用启停 action 拒绝非纸张 ID', async () => {
    permissionsMock.requirePermission.mockResolvedValue(ownerActor);
    materialMock.getMaterialSummary.mockResolvedValue({
      id: 'foil-1',
      category: MaterialCategory.FOIL,
    });

    const result = await setPaperActiveAction('foil-1', false);

    expect(result.status).toBe('error');
    expect(materialMock.setMaterialActive).not.toHaveBeenCalled();
  });

  it('maps invariant to error', async () => {
    permissionsMock.requirePermission.mockResolvedValue(ownerActor);
    materialMock.setMaterialActive.mockRejectedValueOnce(
      new MockMaterialInvariantError('目标物料不存在'),
    );
    const result = await setMaterialActiveAction('mat1', false);
    expect(result.status).toBe('error');
  });
});

describe('setPaperOutOfStockAction', () => {
  it('requires material:manage before touching the paper', async () => {
    permissionsMock.requirePermission.mockImplementation(async () => {
      throw new UnauthorizedError('未登录');
    });

    await expect(setPaperOutOfStockAction('paper-1', true)).rejects.toBeInstanceOf(
      UnauthorizedError,
    );
    expect(permissionsMock.requirePermission).toHaveBeenCalledWith('material:manage');
    expect(materialMock.setPaperOutOfStock).not.toHaveBeenCalled();
  });

  it('marks the paper out of stock and refreshes the pages that list papers', async () => {
    permissionsMock.requirePermission.mockResolvedValue(ownerActor);
    materialMock.setPaperOutOfStock.mockResolvedValue({ id: 'paper-1', outOfStock: true });

    const result = await setPaperOutOfStockAction('paper-1', true);

    expect(result).toEqual({ status: 'success', message: '纸张已标记为缺货' });
    expect(materialMock.setPaperOutOfStock).toHaveBeenCalledWith('paper-1', true);
    expect(revalidatePathMock).toHaveBeenCalledWith('/owner/rules/papers');
    expect(revalidatePathMock).toHaveBeenCalledWith('/owner/rules/papers/paper-1');
    expect(revalidatePathMock).toHaveBeenCalledWith('/workbench');
    expect(revalidatePathMock).toHaveBeenCalledWith('/orders/new');
  });

  it('restores supply', async () => {
    permissionsMock.requirePermission.mockResolvedValue(ownerActor);
    materialMock.setPaperOutOfStock.mockResolvedValue({ id: 'paper-1', outOfStock: false });

    const result = await setPaperOutOfStockAction('paper-1', false);

    expect(result).toEqual({ status: 'success', message: '纸张已恢复供应' });
    expect(materialMock.setPaperOutOfStock).toHaveBeenCalledWith('paper-1', false);
  });

  it('maps a rejected target to an error without refreshing pages', async () => {
    permissionsMock.requirePermission.mockResolvedValue(ownerActor);
    materialMock.setPaperOutOfStock.mockRejectedValueOnce(
      new MockMaterialInvariantError('目标纸张不存在或不属于纸张分类'),
    );

    const result = await setPaperOutOfStockAction('foil-1', true);

    expect(result).toEqual({ status: 'error', message: '目标纸张不存在或不属于纸张分类' });
    expect(revalidatePathMock).not.toHaveBeenCalled();
  });

  it('rethrows unknown errors', async () => {
    permissionsMock.requirePermission.mockResolvedValue(ownerActor);
    materialMock.setPaperOutOfStock.mockRejectedValueOnce(new Error('db down'));

    await expect(setPaperOutOfStockAction('paper-1', true)).rejects.toThrow('db down');
  });
});
