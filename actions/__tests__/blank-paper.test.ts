import { beforeEach, expect, it, vi } from 'vitest';
const mocks = vi.hoisted(() => ({
  require: vi.fn(),
  add: vi.fn(),
  matrix: vi.fn(),
  revalidate: vi.fn(),
}));
vi.mock('@/lib/auth/permissions', () => ({ requirePermission: mocks.require }));
vi.mock('next/cache', () => ({ revalidatePath: mocks.revalidate }));
vi.mock('@/lib/price/customer-price-book-admin', () => ({
  addBlankPaperDraft: mocks.add,
  updateBlankPriceMatrixDraft: mocks.matrix,
  CustomerPriceBookAdminError: class extends Error {},
}));
import { addBlankPaperAction, updateBlankPriceMatrixFormAction } from '../blank-paper';
const input = {
  priceBookId: 'draft',
  expectedUpdatedAt: '2026-09-13T00:00:00.000Z',
  paper: { mode: 'existing' as const, id: 'paper', label: '160g红卡' },
  specifications: [{ key: 'mid' as const, amount: '0.3251' }],
};
beforeEach(() => {
  vi.clearAllMocks();
  mocks.require.mockResolvedValue({ id: 'owner' });
  mocks.add.mockResolvedValue({ paperId: 'paper', priceBookId: 'draft' });
});
it('已有纸张只需要价格权限，不再需要产品权限', async () => {
  expect(await addBlankPaperAction(input)).toMatchObject({ status: 'success' });
  expect(mocks.require.mock.calls.map((call) => call[0])).toEqual([
    'dict:price:manage',
  ]);
  expect(mocks.add).toHaveBeenCalledWith(input, { id: 'owner' });
  expect(mocks.revalidate).toHaveBeenCalledWith('/workbench');
});
it('新增纸张仍额外要求物料权限，失败不写入', async () => {
  mocks.require.mockResolvedValueOnce({ id: 'owner' }).mockRejectedValueOnce(new Error('forbidden'));
  await expect(addBlankPaperAction({ ...input, paper: { mode: 'new', name: '红卡', weight: 180 } })).rejects.toThrow('forbidden');
  expect(mocks.add).not.toHaveBeenCalled();
  expect(mocks.require.mock.calls.map((call) => call[0])).toEqual(['dict:price:manage', 'material:manage']);
});
it('非法输入不写入', async () => {
  expect(
    await addBlankPaperAction({ ...input, specifications: [] }),
  ).toMatchObject({ status: 'error' });
  expect(mocks.add).not.toHaveBeenCalled();
});

it('异常输入类型返回业务文案', async () => {
  const result = await addBlankPaperAction({
    ...input,
    expectedUpdatedAt: 'invalid',
  });
  expect(result).toEqual({
    status: 'error',
    message: '填写内容有误，请检查后重试',
  });
  expect(mocks.add).not.toHaveBeenCalled();
});

it('矩阵区分未提交字段与明确清空', async () => {
  mocks.matrix.mockResolvedValue({ priceBookId: 'draft', ruleIds: ['rule'] });
  const form = new FormData(); form.set('mid', '');
  const result = await updateBlankPriceMatrixFormAction({ priceBookId: 'draft', expectedUpdatedAt: input.expectedUpdatedAt,
    cells: [{ inputName: 'mid', paperId: 'paper', paperLabel: '160g红卡', specificationKey: 'mid', shownAmount: '0.135' },
      { inputName: 'large', paperId: 'paper', paperLabel: '160g红卡', specificationKey: 'large', shownAmount: '0.2' }] }, null, form);
  expect(result.status).toBe('success');
  expect(mocks.matrix).toHaveBeenCalledWith({ priceBookId: 'draft', expectedUpdatedAt: input.expectedUpdatedAt,
    cells: [{ paperId: 'paper', paperLabel: '160g红卡', specificationKey: 'mid', amount: null }] }, { id: 'owner' });
});

/** 201 种纸张共 1206 格，其中第一种纸张已有单价；amounts 中的值为本次填写内容。 */
function fullMatrix(amounts: (index: number) => string | undefined) {
  const form = new FormData();
  const cells = Array.from({ length: 201 }, (_, paper) => (['mini', 'square', 'mid', 'large', 'west-mid', 'west-large'] as const)
    .map((specificationKey, column) => {
      const index = paper * 6 + column;
      const shownAmount = paper === 0 ? '0.135' : null;
      form.set(`cell-${index}`, amounts(index) ?? shownAmount ?? '');
      return { inputName: `cell-${index}`, paperId: `paper-${paper}`, paperLabel: `160g纸${paper}`, specificationKey, shownAmount };
    })).flat();
  return { form, context: { priceBookId: 'draft', expectedUpdatedAt: input.expectedUpdatedAt, cells } };
}

it('纸张超过 200 种时只提交改动和清空的格子', async () => {
  mocks.matrix.mockResolvedValue({ priceBookId: 'draft', ruleIds: ['rule'] });
  const { form, context } = fullMatrix((index) => ({ 1: '', 1205: ' 0.3251 ' })[index]);
  expect(await updateBlankPriceMatrixFormAction(context, null, form)).toMatchObject({ status: 'success' });
  expect(mocks.matrix.mock.calls[0]![0].cells).toEqual([
    { paperId: 'paper-0', paperLabel: '160g纸0', specificationKey: 'square', amount: null },
    { paperId: 'paper-200', paperLabel: '160g纸200', specificationKey: 'west-large', amount: '0.3251' },
  ]);
});

it('一次改动超过上限时单独说明数量，其他填写错误仍提示单价格式', async () => {
  const tooMany = fullMatrix(() => '0.5');
  expect(await updateBlankPriceMatrixFormAction(tooMany.context, null, tooMany.form)).toEqual({
    status: 'error', message: '本次改了 1206 个单价，一次最多保存 1200 个，请先恢复部分单价，分次保存' });
  const negative = fullMatrix((index) => (index === 6 ? '-1' : undefined));
  expect(await updateBlankPriceMatrixFormAction(negative.context, null, negative.form)).toEqual({
    status: 'error', message: '单价须为非负数字，最多四位小数，请检查后重试' });
  expect(mocks.matrix).not.toHaveBeenCalled();
});
