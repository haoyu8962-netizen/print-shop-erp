import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, expect, it, vi } from 'vitest';
import { PurchaseOrderStatus } from '@/generated/prisma/enums';

const mocks = vi.hoisted(() => ({ detail: vi.fn() }));
vi.mock('@/lib/auth/permissions', () => ({ requirePermission: vi.fn().mockResolvedValue({ id: 'admin-1' }) }));
vi.mock('@/lib/purchase', () => ({ getPurchaseOrderDetail: mocks.detail }));
vi.mock('@/lib/warehouse', () => ({ listActiveWarehouseLocationOptions: vi.fn().mockResolvedValue([]) }));
vi.mock('@/actions/owner-purchases', () => ({ createPurchaseReceiptAction: vi.fn() }));
vi.mock('@/components/business/purchase/CancelPurchaseOrderButton', () => ({ CancelPurchaseOrderButton: () => null }));
vi.mock('@/components/business/purchase/CancelPurchaseReceiptButton', () => ({ CancelPurchaseReceiptButton: () => null }));
vi.mock('@/components/business/purchase/PurchaseReceiptForm', () => ({ PurchaseReceiptForm: () => null }));
vi.mock('@/components/business/form-drafts/VerifiedDraftReceipt', () => ({ VerifiedDraftReceipt: () => null }));
vi.mock('@/components/business/admin/breadcrumb-entity', () => ({ BreadcrumbEntity: () => null }));
import Page from '@/app/(admin)/owner/purchases/[id]/page';

const order = {
  id: 'purchase-1', purchaseNo: 'CG-261230-001', supplierName: '晨光纸业', supplierCode: 'S001',
  status: PurchaseOrderStatus.RECEIVED, expectedDate: null as Date | null, remark: null as string | null, items: [], receipts: [],
};
async function render() {
  return renderToStaticMarkup(await Page({ params: Promise.resolve({ id: order.id }) }));
}
beforeEach(() => mocks.detail.mockResolvedValue(order));

it('没有预计到货日时写明未填写，空备注不占位', async () => {
  const html = await render();
  expect(html).toMatch(/预计到货日<\/dt><dd>未填写</);
  expect(html).not.toContain('采购备注');
});

it('已填写的预计到货日和备注照常显示', async () => {
  mocks.detail.mockResolvedValue({ ...order, expectedDate: new Date('2027-01-04T16:00:00Z'), remark: '分两车送' });
  const html = await render();
  expect(html).toMatch(/预计到货日<\/dt><dd>2027\/01\/05</);
  expect(html).toContain('分两车送');
});
