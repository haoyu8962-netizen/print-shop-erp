import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import type { InventoryCountMutationResult } from '@/actions/owner-inventory.types';
import type { InventoryCountMaterialRow } from '@/lib/inventory-count';
import { InventoryCountClient } from '../InventoryCountClient';
import '@/app/globals.css';

// 上限调小到 1 个库位，用两行就能走到超过上限的状态。
vi.mock('@/lib/inventory-count-entries', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/inventory-count-entries')>()),
  INVENTORY_COUNT_SUBMIT_LIMIT: 1,
}));

let host: HTMLDivElement;
let root: Root;
let stocks: Record<string, string>;

const material = (id: string, name: string): InventoryCountMaterialRow => ({
  id, code: id.toUpperCase(), name, specification: null, category: 'OTHER', unit: '个', isActive: true, currentStock: stocks[id]!, safetyStock: null,
  locations: [{ id: `stock-${id}`, locationId: 'l1', locationName: '一号库位', locationCode: 'L1', warehouseName: '仓库', warehouseCode: 'W1', currentStock: stocks[id]! }],
});
const allRows = () => [material('m1', '甲物料'), material('m2', '乙物料')];
const submittedItems = () => JSON.parse(host.querySelector<HTMLInputElement>('input[name="items"]')!.value) as unknown;

beforeEach(() => {
  stocks = { m1: '10', m2: '10' };
  vi.spyOn(window, 'fetch').mockImplementation(async (input) => {
    const query = new URL(String(input), window.location.origin).searchParams.get('q');
    const materials = allRows().filter((row) => !query || row.code === query);
    return new Response(JSON.stringify({ materials }), { headers: { 'Content-Type': 'application/json' } });
  });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => { flushSync(() => root.unmount()); host.remove(); vi.restoreAllMocks(); });

async function search(query: string) {
  await page.getByRole('textbox', { name: '搜索盘点物料' }).fill(query);
  await page.getByRole('button', { name: '搜索', exact: true }).click();
}

async function post() {
  await page.getByRole('button', { name: '核对并提交盘点过账（1 条）', exact: true }).click();
  await page.getByRole('textbox', { name: '盘点过账原因' }).fill('分批盘点');
  await page.getByRole('button', { name: '确认过账', exact: true }).click();
}

it('超过单次上限时先说明分批办法，缩小搜索后可以提交并提示其余未提交的录入', async () => {
  flushSync(() => root.render(<InventoryCountClient action={vi.fn()} initialIdempotencyKey="test" initialRows={allRows()} />));
  await page.getByRole('textbox', { name: '甲物料 实盘数' }).fill('9');
  await page.getByRole('textbox', { name: '乙物料 实盘数' }).fill('21');

  await expect.element(page.getByRole('button', { name: '核对并提交盘点过账（2 条）' })).toBeDisabled();
  await expect.element(page.getByText('单次最多提交 1 个库位，当前已填写 2 个。')).toBeVisible();

  await search('M2');
  await expect.element(page.getByRole('button', { name: '核对并提交盘点过账（1 条）' })).toBeEnabled();
  await expect.element(page.getByText('其他搜索结果中还有 1 个已填写的库位未提交：甲物料（M1）')).toBeVisible();
  await page.getByRole('button', { name: '核对并提交盘点过账（1 条）' }).click();
  await expect.element(page.getByRole('alertdialog').getByText('其他搜索结果中已填写的 1 个库位不在本次提交范围内')).toBeVisible();
});

it('提交结束后只作废本次提交的行，其他录入保留首次展示的账面数', async () => {
  const action = vi.fn(async (): Promise<InventoryCountMutationResult> => ({ status: 'success', message: '乙物料账面数已变动，未过账', staleKeys: ['m2:l1'] }));
  flushSync(() => root.render(<InventoryCountClient action={action} initialIdempotencyKey="test" initialRows={allRows()} />));
  await page.getByRole('textbox', { name: '甲物料 实盘数' }).fill('9');
  await search('M2');
  await expect.element(page.getByRole('textbox', { name: '甲物料 实盘数' })).not.toBeInTheDocument();
  await page.getByRole('textbox', { name: '乙物料 实盘数' }).fill('21');

  stocks = { m1: '7', m2: '15' };
  await post();
  await expect.element(page.getByText('盘点已部分过账')).toBeVisible();
  await expect.element(page.getByRole('cell', { name: '15 个', exact: true })).toBeVisible();
  await expect.element(page.getByRole('textbox', { name: '乙物料 实盘数' })).toHaveValue('');
  await expect.element(page.getByText('账面数已变动，未过账，请重数')).toBeVisible();

  await search('');
  await expect.element(page.getByRole('textbox', { name: '甲物料 实盘数' })).toHaveValue('9');
  await expect.element(page.getByText('当前账面 7')).toBeVisible();
  expect(submittedItems()).toEqual([{ materialId: 'm1', locationId: 'l1', bookQuantity: '10', countedQuantity: '9.00' }]);
});
