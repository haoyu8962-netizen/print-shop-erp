import { useState, type ComponentProps } from 'react';
import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { commands, page, userEvent } from 'vitest/browser';
import { SidebarInset, SidebarProvider } from '@/components/ui/sidebar';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useOrderEditorAuxiliary } from '@/components/business/order/use-order-editor-auxiliary';
import { waitForStableLayout } from '@/tests/browser/wait-for-layout';
import '@/app/globals.css';
const mocks = vi.hoisted(() => ({
  preview: vi.fn(),
  save: vi.fn(),
  push: vi.fn(),
  refresh: vi.fn(),
  feeSave: vi.fn(),
}));
vi.mock('@/actions/admin-order-edit', () => ({
  previewAdminOrderEditAction: mocks.preview,
  saveAdminOrderEditAction: mocks.save,
}));
vi.mock('@/actions/order', () => ({
  updateOrderAction: vi.fn(),
  previewOrderChangeRequestPricingAction: vi.fn(),
  reviewOrderChangeRequestAction: vi.fn(),
}));
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: mocks.push, refresh: mocks.refresh }),
  usePathname: () => '/orders/order-1/edit',
}));
vi.mock('@/actions/account', () => ({ signOutAction: vi.fn() }));
vi.mock('@/components/business/order/DesignUploadPanel', () => ({
  DesignUploadPanel: ({ canEdit }: { canEdit: boolean }) => (
    <div>
      <p>设计图与 CDR 生产文件</p>
      <Button type="button" disabled={!canEdit}>上传设计文件</Button>
    </div>
  ),
}));
import { AdminOrderEditor } from '../AdminOrderEditor';
import { AdminHeader } from '@/components/business/admin/AdminHeader';
let host: HTMLDivElement;
let root: Root;
const item = {
  id: 'item-1',
  sequence: 1,
  fig: 1,
  name: '迎春红包',
  quantity: 1000,
  pack: 10,
  productId: null,
  pricingRoute: 'STOCK_BLANK' as const,
  specification: '大号封',
  paperType: '珠光艳闪',
  paperWeightGsm: 160,
  frontFoilColors: ['亚金'],
  backFoilColors: [],
  subtotal: '180.00',
  packagingEditable: true,
  designs: [],
};
function AuxiliaryFeeFixture({ initialAmount = '0.00' }: { initialAmount?: string }) {
  const [amount, setAmount] = useState(initialAmount);
  const [savedAmount, setSavedAmount] = useState('0.00');
  const [pending, setPending] = useState(false);
  const coordination = useOrderEditorAuxiliary({ dirty: amount !== savedAmount, pending });
  return (
    <fieldset disabled={coordination.blocked || pending}>
      <Input aria-label="测试费用金额" value={amount} onChange={(event) => setAmount(event.target.value)} />
      <Button type="button" onClick={() => setAmount(savedAmount)}>还原费用输入</Button>
      <Button type="button" onClick={async () => {
        setPending(true);
        try {
          await mocks.feeSave();
          setSavedAmount(amount);
        } finally {
          setPending(false);
        }
      }}>保存测试费用</Button>
    </fieldset>
  );
}
function mount(
  overrides: Partial<ComponentProps<typeof AdminOrderEditor>> = {},
  withShell = false,
) {
  const editor = (
      <AdminOrderEditor
        orderId="order-1"
        orderNo="GD-260908-001"
        status="SUBMITTED"
        revision={1}
        workOrderVersion={1}
        items={[item]}
        products={[]}
        canModify
        productionLocked={false}
        canEditDesigns={false}
        fees={<p>当前金额 ¥180.00</p>}
        form={{
          orderId: 'order-1',
          expectedEditVersion: 4,
          fieldset: 'FULL',
          isExternalSales: true,
          initial: {
            customName: '迎春红包',
            packageRequirement: '',
            remark: '',
            promisedDate: '2026-10-01',
            isUrgent: true,
            receiverAddress: '',
            expressCode: '',
          },
          shipments: [
            {
              id: 'shipment-1',
              sequence: 1,
              status: 'PLANNED',
              receiverName: '张三',
              receiverPhone: '13800138000',
              receiverAddress: '广东省佛山市测试路',
              expressCode: null,
              destinationProvince: '广东',
            },
          ],
          externalSalesAssociation: {
            current: {
              id: 'sales-1',
              displayName: '外部销售张先生',
              username: 'zhang',
            },
            options: [
              {
                id: 'sales-1',
                displayName: '外部销售张先生',
                username: 'zhang',
              },
              { id: 'sales-2', displayName: '外部销售张先生', username: 'zhang-new' },
            ],
            blockedReason: null,
          },
        }}
        {...overrides}
      />
  );
  if (withShell) host.className = 'admin-viewport bg-background text-foreground';
  flushSync(() => root.render(withShell ? (
    <SidebarProvider>
      <SidebarInset id="admin-main">
        <AdminHeader {...{
          displayName: '编辑核验管理员',
          roleLabel: '管理员',
          environmentLabel: 'development',
          quickLinks: [],
        }} />
        <div className="admin-safe-inline admin-safe-bottom min-w-0 flex-1 py-4 sm:py-6">
          {editor}
        </div>
      </SidebarInset>
    </SidebarProvider>
  ) : editor));
}
beforeEach(() => {
  vi.resetAllMocks();
  mocks.preview.mockResolvedValue({
    status: 'preview',
    preview: {
      oldTotal: '180.00',
      newTotal: '340.00',
      quoteToken: 'quote-1',
      priceRevision: 2,
      complete: true,
      changesRevision: true,
      workOrderVersionAfter: 1,
      reprintsPaper: false,
      blockers: [],
    },
  });
  mocks.save.mockResolvedValue({ status: 'saved' });
  mocks.feeSave.mockResolvedValue(undefined);
  document.documentElement.lang = 'zh-CN';
  host = document.createElement('div');
  host.className = 'admin-viewport bg-background p-4 text-foreground';
  host.dataset.testid = 'admin-edit-fixture';
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  flushSync(() => root.unmount());
  host.remove();
  document.documentElement.classList.remove('dark');
  delete document.documentElement.dataset.theme;
  document.documentElement.style.colorScheme = '';
  localStorage.removeItem('erp-theme');
  window.scrollTo(0, 0);
});
describe('administrator edit design', () => {
  it('shows the same work-order version as detail and print, not the concurrency revision', async () => {
    mount({ revision: 7, workOrderVersion: 3 });
    await page.getByText('工单信息', { exact: true }).click();
    await expect.element(page.getByText('GD-260908-001', { exact: true })).toBeVisible();
    await expect.element(page.getByText('第 3 版', { exact: true })).toBeVisible();
    expect(host.textContent).not.toContain('第 7 版');
  });

  for (const [width, height] of [
    [320, 568],
    [375, 667],
    [390, 844],
    [393, 852],
    [430, 932],
    [768, 1024],
    [1024, 768],
    [1280, 800],
    [1920, 1080],
  ]) {
    for (const theme of ['light', 'dark'])
      it(`${width}×${height} ${theme}: usable controls and no overflow`, async () => {
        await page.viewport(width, height);
        document.documentElement.classList.toggle('dark', theme === 'dark');
        mount({ foilColors: ['亚金', '红色'], items: [{ ...item, frontFoilColors: ['哑金', '亚金'] }] });
        await expect
          .element(page.getByRole('heading', { name: '编辑工单', exact: true }))
          .toBeVisible();
        if (width < 640) {
          const header = host.querySelector<HTMLElement>('[data-slot="page-header"]')!;
          const heading = header.querySelector('h1')!;
          const save = page.getByRole('button', { name: '保存修改…', exact: true }).element();
          // No overflow alone cannot detect a title squeezed into a narrow column.
          expect(heading.getBoundingClientRect().height).toBeLessThanOrEqual(
            parseFloat(getComputedStyle(heading).lineHeight) + 1,
          );
          expect(save.getBoundingClientRect().top).toBeGreaterThanOrEqual(
            header.getBoundingClientRect().bottom,
          );
        }
        expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(width);
        for (const element of host.querySelectorAll<HTMLElement>(
          'button, input:not([type="hidden"]):not([aria-hidden="true"]), select, textarea',
        )) {
          const rect = element.getBoundingClientRect();
          if (!rect.width || !rect.height) continue;
          expect(rect.left).toBeGreaterThanOrEqual(0);
          expect(rect.right).toBeLessThanOrEqual(width);
          expect(rect.height).toBeGreaterThanOrEqual(44);
        }
        expect(
          await commands.checkShellAccessibility(
            '[data-testid="admin-edit-fixture"]',
          ),
        ).toEqual([]);
      });
  }
  // 版本与重印按预览返回的结果显示；暂停单由服务端按暂停前的阶段计算。
  it.each([
    ['DRAFT', 1, false], ['SUBMITTED', 1, false], ['PENDING_FACTORY', 1, false], ['CONFIRMED', 2, false],
    ['RELEASED', 2, true], ['FOILING', 2, true], ['PACKING', 2, true], ['ON_HOLD', 2, true], ['ON_HOLD', 1, false],
  ] as const)(
    '%s with preview version v%i displays the paper version change the save creates', async (status, after, reprints) => {
      mocks.preview.mockResolvedValue({
        status: 'preview',
        preview: { oldTotal: '180.00', newTotal: '340.00', quoteToken: 'quote-1', priceRevision: 2, complete: true,
          changesRevision: true, workOrderVersionAfter: after, reprintsPaper: reprints, blockers: [] },
      });
      mount({ status });
      await page.getByRole('spinbutton', { name: '数量（个）', exact: true }).fill('2000');
      await page.getByRole('button', { name: '保存修改…', exact: true }).click();
      const review = page.getByRole('alertdialog', { name: '保存工单修改', exact: true });
      await expect.element(review).toBeVisible();
      if (after > 1) {
        await expect.element(review).toHaveTextContent('工单版本 v1 → v2');
        await expect.element(review).not.toHaveTextContent('保留当前纸质工单版本');
      } else {
        await expect.element(review).toHaveTextContent('保留当前纸质工单版本');
        await expect.element(review).not.toHaveTextContent('v1 → v2');
      }
      if (reprints) await expect.element(review).toHaveTextContent('原纸质工单作废，保存后需打印新版工单。');
      else await expect.element(review).not.toHaveTextContent('原纸质工单作废');
      if (status === 'ON_HOLD' && after > 1) await expect.element(review).toHaveTextContent('工单仍保持暂停，恢复生产后按新版执行。');
    },
  );

  it('previews changed quantities and packaging together, then confirms the server quote', async () => {
    mount();
    await page
      .getByRole('spinbutton', { name: '数量（个）', exact: true })
      .fill('2000');
    await page
      .getByRole('spinbutton', { name: '包装（个/包）', exact: true })
      .fill('20');
    await page.getByRole('button', { name: '保存修改…', exact: true }).click();
    await expect.element(page.getByRole('alertdialog')).toBeVisible();
    expect(mocks.preview.mock.calls[0][0]).toMatchObject({
      items: [
        { operation: 'UPDATE', itemId: 'item-1', quantity: 2000, pack: 20 },
      ],
      fields: { expectedEditVersion: '4' },
    });
    expect(mocks.preview.mock.calls[0][0].fields.isUrgent).toBeUndefined();
    await page.getByRole('button', { name: '保存修改', exact: true }).click();
    await expect.poll(() => mocks.save.mock.calls.length).toBe(1);
    expect(mocks.save.mock.calls[0][0]).toMatchObject({
      expectedQuoteToken: 'quote-1',
      expectedPriceRevision: 2,
    });
    await expect.poll(() => mocks.push.mock.calls).toEqual([['/orders/order-1?updated=1']]);
  });
  it('tracks urgent changes, preserves metadata on errors, and restores undo state', async () => {
    mount();
    await page.getByRole('checkbox', { name: '标记为急单' }).click();
    await expect
      .element(page.getByText('已改 1 处', { exact: true }))
      .toBeVisible();
    mocks.preview.mockResolvedValueOnce({
      status: 'error',
      message: '工单已被其他人修改，请刷新页面后再编辑',
    });
    await page.getByRole('button', { name: '保存修改…', exact: true }).click();
    await expect
      .element(page.getByText('工单已被其他人修改，请刷新页面后再编辑'))
      .toBeVisible();
    expect(mocks.preview.mock.calls[0][0].fields.isUrgent).toBe('false');
    await page.getByRole('checkbox', { name: '标记为急单' }).click();
    await expect
      .element(page.getByRole('button', { name: '保存修改…', exact: true }))
      .toBeDisabled();
  });
  it('requires a fresh quote after entering pending freight', async () => {
    await page.viewport(375, 667);
    const charge = {
      businessKey: 'SHIPMENT:1:SHIPPING_FEE',
      categoryCode: 'SHIPPING_FEE',
      shipmentId: 'shipment-1',
      shipmentSequence: 1,
      destinationProvince: '广东',
      projectedQuantity: 2000,
      description: '物流费待核',
      errors: [],
      previousAmount: null,
      previousReason: null,
      suggestedAmount: null,
      amount: null,
      reason: null,
    };
    mocks.preview.mockResolvedValueOnce({
      status: 'preview',
      preview: {
        oldTotal: '180.00',
        newTotal: null,
        quoteToken: 'pending',
        priceRevision: 2,
        complete: false,
        changesRevision: true,
        blockers: [],
        pendingCharges: [charge],
      },
    });
    mount();
    await page
      .getByRole('spinbutton', { name: '数量（个）', exact: true })
      .fill('2000');
    await page.getByRole('button', { name: '保存修改…', exact: true }).click();
    await page.getByRole('textbox', { name: '第 1 票运费金额' }).fill('30.00');
    // Pending charges are resolved inline; the confirmation layer stays closed until the quote is complete.
    await expect.element(page.getByRole('region', { name: '核价结果', exact: true })).toBeVisible();
    expect(document.documentElement.scrollWidth).toBeLessThanOrEqual(375);
    const section = document.querySelector('[aria-label="核价结果"]')!;
    expect(section.scrollWidth).toBeLessThanOrEqual(section.clientWidth);
    for (const control of section.querySelectorAll('button, input, textarea')) {
      expect(control.getBoundingClientRect().height).toBeGreaterThanOrEqual(44);
    }
    await page
      .getByRole('textbox', { name: '第 1 票运费依据' })
      .fill('物流商报价单');
    await expect.element(page.getByRole('alertdialog')).not.toBeInTheDocument();
    mocks.preview.mockResolvedValueOnce({
      status: 'preview',
      preview: {
        oldTotal: '180.00',
        newTotal: '370.00',
        quoteToken: 'resolved',
        priceRevision: 2,
        complete: true,
        changesRevision: true,
        blockers: [],
        pendingCharges: [
          { ...charge, amount: '30.00', reason: '物流商报价单' },
        ],
      },
    });
    await page.getByRole('button', { name: '补齐运费并重新核价' }).click();
    await expect
      .element(page.getByRole('button', { name: '保存修改', exact: true }))
      .toBeEnabled();
    await page.getByRole('button', { name: '保存修改', exact: true }).click();
    await expect.poll(() => mocks.save.mock.calls.length).toBe(1);
    expect(mocks.save.mock.calls[0][0]).toMatchObject({
      expectedQuoteToken: 'resolved',
      pendingChargeResolutions: [
        {
          amount: '30.00',
          reason: '物流商报价单',
          expectedProjectedQuantity: 2000,
        },
      ],
    });
  });
  it('改尺寸款改数量后，填写单价并重新核价才能保存', async () => {
    await page.viewport(375, 667);
    const pendingItem = { itemId: item.id, label: '#1 迎春红包', previousQuantity: 1000, quantity: 2000, previousUnitPrice: '0.5000', previousFixedFee: '0.00',
      previousSubtotal: '500.00', previousReason: '客户协议价', unitPrice: null, fixedFee: null, reason: null };
    const preview = { oldTotal: '500.00', newTotal: null, quoteToken: 'pending', priceRevision: 2, complete: false, changesRevision: true,
      blockers: ['请填写改尺寸款的单价和依据并重新预览'], pendingCharges: [], pendingItemPrices: [pendingItem] };
    mocks.preview.mockResolvedValueOnce({ status: 'preview', preview });
    mount();
    await page.getByRole('spinbutton', { name: '数量（个）', exact: true }).fill('2000');
    await page.getByRole('button', { name: '保存修改…', exact: true }).click();
    await page.getByRole('textbox', { name: '#1 迎春红包单价', exact: true }).fill('0.45');
    await page.getByRole('textbox', { name: '#1 迎春红包固定费用', exact: true }).fill('0');
    const section = document.querySelector('[aria-label="核价结果"]')!;
    expect(section.scrollWidth).toBeLessThanOrEqual(section.clientWidth);
    await expect.element(page.getByRole('button', { name: '补齐单价并重新核价' })).toBeDisabled();
    await page.getByRole('textbox', { name: '#1 迎春红包依据', exact: true }).fill('重新议价');
    mocks.preview.mockResolvedValueOnce({ status: 'preview', preview: { ...preview, newTotal: '900.00', quoteToken: 'resolved', complete: true, blockers: [],
      pendingItemPrices: [{ ...pendingItem, unitPrice: '0.45', fixedFee: '0', reason: '重新议价' }] } });
    await page.getByRole('button', { name: '补齐单价并重新核价' }).click();
    await page.getByRole('button', { name: '保存修改', exact: true }).click();
    await expect.poll(() => mocks.save.mock.calls.length).toBe(1);
    expect(mocks.save.mock.calls[0][0]).toMatchObject({ expectedQuoteToken: 'resolved',
      itemPriceResolutions: [{ itemId: item.id, expectedQuantity: 2000, unitPrice: '0.45', fixedFee: '0', reason: '重新议价' }] });
  });
  it('retains a different specification using the same product', async () => {
    mount({
      status: 'DRAFT',
      items: [
        { ...item, productId: 'product-1', specification: '大号封90×165' },
      ],
      products: [
        {
          id: 'product-1',
          category: 'BLANK_STOCK',
          specification: '大号封90×165 / 中号封80×115',
          paperType: '160g珠光艳闪',
          weight: 160,
          isActive: true,
        },
      ],
    });
    await page
      .getByRole('textbox', { name: '第 1 款名称', exact: true })
      .fill('中号红包');
    await page
      .getByRole('combobox', { name: '规格', exact: true })
      .selectOptions(
        page
          .getByRole('combobox', { name: '规格', exact: true })
          .getByRole('option', { name: '中号封80×115', exact: true }),
      );
    await page.getByRole('button', { name: '保存修改…', exact: true }).click();
    await expect.poll(() => mocks.preview.mock.calls.length).toBe(1);
    expect(mocks.preview.mock.calls[0][0].items).toEqual([
      expect.objectContaining({
        operation: 'UPDATE',
        itemId: 'item-1',
        targetBlankIdentity: { paperType: '珠光艳闪', paperWeightGsm: 160, specification: '中号封80×115' },
        name: '中号红包',
      }),
    ]);
  });
  for (const productId of [null, 'legacy-blank']) {
    it(`sends blank identity with source product ${productId}`, async () => {
      mount({
        status: 'DRAFT',
        items: [{ ...item, productId, specification: '大号封90×165' }],
        products: [{ id: null, source: 'BLANK_PRICE', selectionKey: 'blank:paper:mid',
          category: 'BLANK_STOCK', specification: '中号封80×115', paperType: '160g珠光艳闪', weight: 160, isActive: true }],
      });
      const select = page.getByRole('combobox', { name: '规格', exact: true });
      await select.selectOptions(select.getByRole('option', { name: '中号封80×115', exact: true }));
      await page.getByRole('button', { name: '保存修改…', exact: true }).click();
      await expect.poll(() => mocks.preview.mock.calls.length).toBe(1);
      const change = mocks.preview.mock.calls[0][0].items[0];
      expect(change).toMatchObject({ operation: 'UPDATE', targetBlankIdentity: {
        paperType: '珠光艳闪', paperWeightGsm: 160, specification: '中号封80×115',
      } });
      expect(change).not.toHaveProperty('targetProductId');
      expect(change).not.toHaveProperty('specification');
    });
  }
  it('asks before discarding a changed draft', async () => {
    mount();
    await page
      .getByRole('spinbutton', { name: '数量（个）', exact: true })
      .fill('2000');
    await page.getByRole('button', { name: '放弃', exact: true }).click();
    await expect.element(page.getByRole('alertdialog')).toBeVisible();
    expect(mocks.push).not.toHaveBeenCalled();
    await page.getByRole('button', { name: '继续编辑', exact: true }).click();
    await expect
      .element(
        page.getByRole('spinbutton', { name: '数量（个）', exact: true }),
      )
      .toHaveValue(2000);
  });

  it('restores every changed field in a style and returns the draft to clean', async () => {
    mount();
    await page.getByRole('textbox', { name: '第 1 款名称', exact: true }).fill('新款名称');
    await page.getByRole('spinbutton', { name: '数量（个）', exact: true }).fill('2000');
    await page.getByRole('spinbutton', { name: '包装（个/包）', exact: true }).fill('20');
    await page.getByRole('button', { name: '还原第 1 款', exact: true }).click();
    await expect.element(page.getByRole('textbox', { name: '第 1 款名称', exact: true })).toHaveValue('迎春红包');
    await expect.element(page.getByRole('spinbutton', { name: '数量（个）', exact: true })).toHaveValue(1000);
    await expect.element(page.getByRole('spinbutton', { name: '包装（个/包）', exact: true })).toHaveValue(10);
    await expect.element(page.getByText('未修改', { exact: true })).toBeVisible();
    await expect.element(page.getByRole('button', { name: '保存修改…', exact: true })).toBeDisabled();
    expect(mocks.preview).not.toHaveBeenCalled();
    expect(mocks.save).not.toHaveBeenCalled();
  });

  describe('待补运费与当前内容保持一致', () => {
    const editable = { status: 'DRAFT' as const };
    async function openPendingFreight() {
      mocks.preview.mockResolvedValueOnce({
        status: 'preview',
        preview: {
          oldTotal: '180.00', newTotal: null, quoteToken: 'pending', priceRevision: 2,
          complete: false, changesRevision: true, blockers: [],
          pendingCharges: [{
            businessKey: 'SHIPMENT:1:SHIPPING_FEE', categoryCode: 'SHIPPING_FEE', shipmentId: 'shipment-1',
            shipmentSequence: 1, destinationProvince: '广东', projectedQuantity: 2000,
            description: '物流费待核', errors: [], previousAmount: null, previousReason: null, suggestedAmount: null, amount: null, reason: null,
          }],
        },
      });
      await page.getByRole('button', { name: '保存修改…', exact: true }).click();
      await page.getByRole('textbox', { name: '第 1 票运费金额' }).fill('30.00');
      await page.getByRole('textbox', { name: '第 1 票运费依据' }).fill('物流商报价单');
    }
    const pricing = () => page.getByRole('region', { name: '核价结果', exact: true });

    it('还原款式后撤销待补运费，再次核价时重新填写', async () => {
      mount(editable);
      await page.getByRole('spinbutton', { name: '数量（个）', exact: true }).fill('2000');
      await openPendingFreight();
      await page.getByRole('button', { name: '还原第 1 款', exact: true }).click();
      await expect.element(pricing()).not.toBeInTheDocument();
      await page.getByRole('textbox', { name: '第 1 款名称', exact: true }).fill('调整后的名称');
      mocks.preview.mockClear();
      await openPendingFreight();
      expect(mocks.preview.mock.calls[0][0].items).toEqual([{ operation: 'UPDATE', itemId: 'item-1', name: '调整后的名称' }]);
      expect(mocks.preview.mock.calls[0][0].pendingChargeResolutions).toBeUndefined();
    });

    it('重新核价和保存前发现工单内容已变化时，要求重新核对', async () => {
      mount();
      await page.getByRole('spinbutton', { name: '数量（个）', exact: true }).fill('2000');
      await openPendingFreight();
      mount({ revision: 2 });
      await page.getByRole('button', { name: '补齐运费并重新核价', exact: true }).click();
      await expect.element(page.getByText('工单内容已变化，请点击「保存修改…」重新核对。')).toBeVisible();
      await expect.element(pricing()).not.toBeInTheDocument();
      expect(mocks.preview).toHaveBeenCalledTimes(1);

      await page.getByRole('button', { name: '保存修改…', exact: true }).click();
      await expect.element(page.getByRole('alertdialog')).toBeVisible();
      expect(mocks.preview.mock.calls[1][0]).toMatchObject({ expectedRevision: 2 });
      mount({ revision: 3 });
      await page.getByRole('button', { name: '保存修改', exact: true }).click();
      await expect.element(page.getByText('工单内容已变化，请点击「保存修改…」重新核对。')).toBeVisible();
      await expect.element(page.getByRole('alertdialog')).not.toBeInTheDocument();
      expect(mocks.save).not.toHaveBeenCalled();
      await expect.element(page.getByRole('spinbutton', { name: '数量（个）', exact: true })).toHaveValue(2000);
    });
  });

  it('discards the previous quote when returning to edit and saves only the new preview', async () => {
    mount();
    const quantity = page.getByRole('spinbutton', { name: '数量（个）', exact: true });
    await quantity.fill('2000');
    await page.getByRole('button', { name: '保存修改…', exact: true }).click();
    await expect.element(page.getByRole('alertdialog', { name: '保存工单修改' })).toBeVisible();
    await page.getByRole('button', { name: '再改改', exact: true }).click();
    await quantity.fill('3000');
    mocks.preview.mockResolvedValueOnce({
      status: 'preview',
      preview: {
        oldTotal: '180.00',
        newTotal: '510.00',
        quoteToken: 'quote-for-3000',
        priceRevision: 3,
        complete: true,
        changesRevision: true,
        blockers: [],
      },
    });
    await page.getByRole('button', { name: '保存修改…', exact: true }).click();
    await expect.element(page.getByText('¥ 510.00', { exact: true })).toBeVisible();
    expect(mocks.preview.mock.calls[0][0].items).toEqual([
      { operation: 'UPDATE', itemId: 'item-1', quantity: 2000 },
    ]);
    expect(mocks.preview.mock.calls[1][0].items).toEqual([
      { operation: 'UPDATE', itemId: 'item-1', quantity: 3000 },
    ]);
    expect(mocks.preview.mock.calls[1][0].requestId).not.toBe(mocks.preview.mock.calls[0][0].requestId);
    expect(mocks.save).not.toHaveBeenCalled();
    await page.getByRole('button', { name: '保存修改', exact: true }).click();
    await expect.poll(() => mocks.save.mock.calls.length).toBe(1);
    expect(mocks.save.mock.calls[0][0]).toMatchObject({
      items: [{ operation: 'UPDATE', itemId: 'item-1', quantity: 3000 }],
      expectedQuoteToken: 'quote-for-3000',
      expectedPriceRevision: 3,
    });
  });

  it('preserves edits after a save conflict and requires another preview before retrying', async () => {
    mount();
    const quantity = page.getByRole('spinbutton', { name: '数量（个）', exact: true });
    await quantity.fill('2000');
    await page.getByRole('button', { name: '保存修改…', exact: true }).click();
    mocks.save.mockResolvedValueOnce({ status: 'error', message: '费用规则已更新，请重新预览' });
    await page.getByRole('button', { name: '保存修改', exact: true }).click();
    await expect.element(page.getByText('费用规则已更新，请重新预览')).toBeVisible();
    await expect.element(page.getByRole('alertdialog')).not.toBeInTheDocument();
    await expect.element(quantity).toHaveValue(2000);
    expect(mocks.push).not.toHaveBeenCalled();
    expect(mocks.refresh).not.toHaveBeenCalled();
    await page.getByRole('button', { name: '保存修改…', exact: true }).click();
    await expect.poll(() => mocks.preview.mock.calls.length).toBe(2);
    expect(mocks.save).toHaveBeenCalledTimes(1);
    await expect.element(page.getByRole('button', { name: '保存修改', exact: true })).toBeEnabled();
  });

  it('保存没有收到结果时保留补填的运费和依据，再次核对沿用同一请求编号', async () => {
    const charge = { businessKey: 'SHIPMENT:1:SHIPPING_FEE', categoryCode: 'SHIPPING_FEE', shipmentId: 'shipment-1', shipmentSequence: 1, destinationProvince: '广东',
      projectedQuantity: 2000, description: '物流费待核', errors: [], previousAmount: '38.88', previousReason: '客户协议价', suggestedAmount: '19.30', amount: null, reason: null };
    const quote = { oldTotal: '180.00', newTotal: null, quoteToken: 'pending', priceRevision: 2, complete: false, changesRevision: true, blockers: [], pendingCharges: [charge] };
    mocks.preview.mockImplementation(async (input: { pendingChargeResolutions?: { amount: string; reason: string }[] }) => {
      const [filled] = input.pendingChargeResolutions ?? [];
      return { status: 'preview', preview: filled
        ? { ...quote, newTotal: '415.54', quoteToken: 'resolved', complete: true, pendingCharges: [{ ...charge, amount: filled.amount, reason: filled.reason }] }
        : quote };
    });
    mount();
    const quantity = page.getByRole('spinbutton', { name: '数量（个）', exact: true });
    await quantity.fill('2000');
    await page.getByRole('button', { name: '保存修改…', exact: true }).click();
    await page.getByRole('textbox', { name: '第 1 票运费金额' }).fill('45.67');
    await page.getByRole('textbox', { name: '第 1 票运费依据' }).fill('物流商报价单');
    await page.getByRole('button', { name: '补齐运费并重新核价' }).click();
    mocks.save.mockRejectedValueOnce(new Error('An unexpected response was received from the server.'));
    await page.getByRole('button', { name: '保存修改', exact: true }).click();
    await expect.element(page.getByText('保存结果未确认', { exact: false })).toBeVisible();
    await expect.element(quantity).toHaveValue(2000);

    await page.getByRole('button', { name: '保存修改…', exact: true }).click();
    await expect.element(page.getByRole('textbox', { name: '第 1 票运费金额' })).toHaveValue('45.67');
    await expect.element(page.getByRole('textbox', { name: '第 1 票运费依据' })).toHaveValue('物流商报价单');
    await page.getByRole('button', { name: '补齐运费并重新核价' }).click();
    mocks.save.mockResolvedValueOnce({ status: 'error', message: '费用规则已更新，请重新预览' });
    await page.getByRole('button', { name: '保存修改', exact: true }).click();
    await expect.element(page.getByText('费用规则已更新，请重新预览')).toBeVisible();
    expect(mocks.save).toHaveBeenCalledTimes(2);
    const [first, second] = mocks.save.mock.calls.map(([input]) => input);
    expect(second).toEqual(first);
    expect(second.pendingChargeResolutions).toMatchObject([{ amount: '45.67', reason: '物流商报价单' }]);

    // 提交过的编号不用于改过的收费内容；金额只是写法不同时继续沿用。
    await page.getByRole('button', { name: '保存修改…', exact: true }).click();
    await page.getByRole('textbox', { name: '第 1 票运费金额' }).fill('045.67');
    await page.getByRole('button', { name: '补齐运费并重新核价' }).click();
    await expect.element(page.getByRole('button', { name: '保存修改', exact: true })).toBeVisible();
    expect(mocks.preview.mock.lastCall![0]).toMatchObject({ requestId: first.requestId, pendingChargeResolutions: first.pendingChargeResolutions });
    await page.getByRole('button', { name: '再改改' }).click();
    await page.getByRole('button', { name: '保存修改…', exact: true }).click();
    await page.getByRole('textbox', { name: '第 1 票运费金额' }).fill('46.00');
    await page.getByRole('button', { name: '补齐运费并重新核价' }).click();
    await expect.element(page.getByRole('button', { name: '保存修改', exact: true })).toBeVisible();
    const repriced = mocks.preview.mock.lastCall![0];
    expect(repriced.requestId).not.toBe(first.requestId);
    await page.getByRole('button', { name: '再改改' }).click();

    // 写法不同而提交的数量相同，改动后又改回，都视为没有变化。
    await quantity.fill('3000');
    await quantity.fill('02000');
    await page.getByRole('button', { name: '保存修改…', exact: true }).click();
    await expect.element(page.getByRole('textbox', { name: '第 1 票运费金额' })).toHaveValue('46.00');
    expect(mocks.preview.mock.lastCall![0].requestId).toBe(repriced.requestId);

    // 表单内容变化但没有触发变化事件时，不沿用。
    document.querySelector<HTMLInputElement>('#admin-order-edit-form [name="customName"]')!.value = '改名红包';
    await page.getByRole('button', { name: '保存修改…', exact: true }).click();
    await expect.element(page.getByRole('textbox', { name: '第 1 票运费金额' })).toHaveValue('');
    const renamed = mocks.preview.mock.lastCall![0].requestId;
    expect(renamed).not.toBe(repriced.requestId);

    // 其他内容核对失败后再改回，也不恢复先前补填的运费。
    await page.getByRole('textbox', { name: '第 1 票运费金额' }).fill('50.00');
    await quantity.fill('3000');
    mocks.preview.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    await page.getByRole('button', { name: '保存修改…', exact: true }).click();
    await expect.element(page.getByText('预览未完成', { exact: false })).toBeVisible();
    await quantity.fill('2000');
    await page.getByRole('button', { name: '保存修改…', exact: true }).click();
    await expect.element(page.getByRole('textbox', { name: '第 1 票运费金额' })).toHaveValue('');
    expect(mocks.preview.mock.lastCall![0].requestId).not.toBe(renamed);
  });

  it('shows an incomplete server quote and prevents confirmation without losing the draft', async () => {
    mocks.preview.mockResolvedValueOnce({
      status: 'preview',
      preview: {
        oldTotal: '180.00',
        newTotal: null,
        quoteToken: 'incomplete',
        priceRevision: 2,
        complete: false,
        changesRevision: true,
        blockers: ['未匹配到有效加工价，请维护规则后重新预览'],
      },
    });
    mount();
    await page.getByRole('spinbutton', { name: '数量（个）', exact: true }).fill('2000');
    await page.getByRole('button', { name: '保存修改…', exact: true }).click();
    await expect.element(page.getByText('未匹配到有效加工价，请维护规则后重新预览')).toBeVisible();
    await expect.element(page.getByRole('alertdialog')).not.toBeInTheDocument();
    await expect.element(page.getByRole('button', { name: '保存修改…', exact: true })).toBeEnabled();
    await expect.element(page.getByRole('spinbutton', { name: '数量（个）', exact: true })).toHaveValue(2000);
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it('uses material catalog choices for each foil side and previews distinct selected colors', async () => {
    mount({ foilColors: ['亚金', '红色', '蓝色'] });
    const front = page.getByRole('group', { name: '第 1 款正面烫金', exact: true });
    const back = page.getByRole('group', { name: '第 1 款反面烫金', exact: true });
    await expect.element(front.getByRole('button', { name: '亚金', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect.element(back.getByRole('button', { name: '不烫', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await front.getByRole('button', { name: '红金', exact: true }).click();
    await front.getByRole('button', { name: '更多颜色', exact: true }).click();
    await front.getByRole('button', { name: '蓝金', exact: true }).click();
    await front.getByRole('button', { name: '蓝金', exact: true }).click();
    await back.getByRole('button', { name: '更多颜色', exact: true }).click();
    await back.getByRole('button', { name: '蓝金', exact: true }).click();
    await expect.element(back.getByRole('button', { name: '不烫', exact: true })).toHaveAttribute('aria-pressed', 'false');
    await back.getByRole('button', { name: '不烫', exact: true }).click();
    await expect.element(back.getByRole('button', { name: '蓝金', exact: true })).toHaveAttribute('aria-pressed', 'false');
    await page.getByRole('button', { name: '保存修改…', exact: true }).click();
    await expect.poll(() => mocks.preview.mock.calls.length).toBe(1);
    expect(mocks.preview.mock.calls[0][0].items).toEqual([
      {
        operation: 'UPDATE', itemId: 'item-1',
        frontFoilColors: ['亚金', '红色'], backFoilColors: [],
      },
    ]);
  });

  it('does not offer another alias for a saved color and keeps name-only updates color-free', async () => {
    mount({ foilColors: ['亚金', '红色'], items: [{ ...item, frontFoilColors: ['哑金'] }] });
    const front = page.getByRole('group', { name: '第 1 款正面烫金', exact: true });
    await expect.element(front.getByRole('button', { name: '哑金', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect.element(front.getByRole('button', { name: '亚金', exact: true })).not.toBeInTheDocument();
    await page.getByRole('textbox', { name: '第 1 款名称', exact: true }).fill('更正款名');
    await page.getByRole('button', { name: '保存修改…', exact: true }).click();
    await expect.poll(() => mocks.preview.mock.calls.length).toBe(1);
    expect(mocks.preview.mock.calls[0][0].items).toEqual([
      { operation: 'UPDATE', itemId: 'item-1', name: '更正款名' },
    ]);
  });

  it('preserves historical aliases until one is explicitly removed with the keyboard', async () => {
    mount({ foilColors: ['亚金', '红色'], items: [{ ...item, frontFoilColors: ['哑金', '亚金'] }] });
    const front = page.getByRole('group', { name: '第 1 款正面烫金', exact: true });
    const old = front.getByRole('button', { name: '哑金', exact: true });
    await expect.element(old).toHaveAttribute('aria-pressed', 'true');
    await expect.element(front.getByRole('button', { name: '亚金', exact: true })).toHaveAttribute('aria-pressed', 'true');
    (old.element() as HTMLButtonElement).focus();
    await userEvent.keyboard('{Enter}');
    await expect.element(old).not.toBeInTheDocument();
    await expect.element(front.getByRole('button', { name: '亚金', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await page.getByRole('button', { name: '保存修改…', exact: true }).click();
    await expect.poll(() => mocks.preview.mock.calls.length).toBe(1);
    expect(mocks.preview.mock.calls[0][0].items[0]).toMatchObject({ frontFoilColors: ['亚金'], backFoilColors: [] });
  });

  it('disambiguates saved aliases whose display labels collide and removes only the chosen spelling', async () => {
    mount({ foilColors: ['红色', '红金', '亚金'], items: [{ ...item, frontFoilColors: ['红色', '红金'] }] });
    const front = page.getByRole('group', { name: '第 1 款正面烫金', exact: true });
    await expect.element(front.getByRole('button', { name: '红色', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await expect.element(front.getByRole('button', { name: '红金', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await front.getByRole('button', { name: '红色', exact: true }).click();
    await page.getByRole('button', { name: '保存修改…', exact: true }).click();
    await expect.poll(() => mocks.preview.mock.calls.length).toBe(1);
    expect(mocks.preview.mock.calls[0][0].items[0]).toMatchObject({ frontFoilColors: ['红金'], backFoilColors: [] });
  });

  it('含逗号的色名按一个颜色显示，增加颜色时保留完整名称', async () => {
    mount({ foilColors: ['红,金渐变', '亚金'], items: [{ ...item, frontFoilColors: ['红,金渐变'] }] });
    const front = page.getByRole('group', { name: '第 1 款正面烫金', exact: true });
    await expect.element(front.getByRole('button', { name: '红,金渐变', exact: true })).toHaveAttribute('aria-pressed', 'true');
    await front.getByRole('button', { name: '亚金', exact: true }).click();
    await page.getByRole('button', { name: '保存修改…', exact: true }).click();
    await expect.poll(() => mocks.preview.mock.calls.length).toBe(1);
    expect(mocks.preview.mock.calls[0][0].items).toEqual([
      { operation: 'UPDATE', itemId: 'item-1', frontFoilColors: ['红,金渐变', '亚金'], backFoilColors: [] },
    ]);
  });

  it('keeps recorded foil visible when it is absent from the current catalog and does not rewrite it', async () => {
    mount({
      foilColors: ['亚金', '红色'],
      items: [{ ...item, frontFoilColors: ['历史金色'] }],
    });
    const recorded = page.getByRole('group', { name: '第 1 款正面烫金', exact: true }).getByRole('button', { name: '历史金色', exact: true });
    await expect.element(recorded).toHaveAttribute('aria-pressed', 'true');
    await page.getByRole('spinbutton', { name: '数量（个）', exact: true }).fill('2000');
    await page.getByRole('button', { name: '保存修改…', exact: true }).click();
    await expect.poll(() => mocks.preview.mock.calls.length).toBe(1);
    expect(mocks.preview.mock.calls[0][0].items).toEqual([
      { operation: 'UPDATE', itemId: 'item-1', quantity: 2000 },
    ]);
  });

  it('prevents selecting a fourth foil color on one side until an existing selection is removed', async () => {
    mount({
      foilColors: ['亚金', '红色', '蓝色', '黑色'],
      items: [{ ...item, frontFoilColors: ['亚金', '红色', '蓝色'] }],
    });
    const front = page.getByRole('group', { name: '第 1 款正面烫金', exact: true });
    await front.getByRole('button', { name: '更多颜色', exact: true }).click();
    await expect.element(front.getByRole('button', { name: '黑金', exact: true })).toBeDisabled();
    await front.getByRole('button', { name: '红金', exact: true }).click();
    await expect.element(front.getByRole('button', { name: '黑金', exact: true })).toBeEnabled();
    await front.getByRole('button', { name: '黑金', exact: true }).click();
    await page.getByRole('button', { name: '保存修改…', exact: true }).click();
    await expect.poll(() => mocks.preview.mock.calls.length).toBe(1);
    expect(mocks.preview.mock.calls[0][0].items[0].frontFoilColors).toEqual([
      '亚金', '蓝色', '黑色',
    ]);
  });

  it('keeps compact foil controls large enough to tap on a phone', async () => {
    await page.viewport(393, 852);
    mount({ foilColors: ['亚金', '红色', '蓝色'] });
    for (const side of ['正面', '反面']) {
      const group = page.getByRole('group', { name: `第 1 款${side}烫金`, exact: true });
      await expect.element(group.getByRole('button', { name: '更多颜色', exact: true })).toBeVisible();
      for (const control of group.element().querySelectorAll('button')) {
        const rect = control.getBoundingClientRect();
        expect(rect.width, control.textContent ?? '').toBeGreaterThanOrEqual(44);
        expect(rect.height, control.textContent ?? '').toBeGreaterThanOrEqual(44);
      }
    }
  });

  it('keeps file viewing available but prevents independent file or fee writes while the draft is dirty', async () => {
    mount({ canEditDesigns: true, fees: <Button type="button">核定人工费用</Button> });
    await page.getByRole('button', { name: '设计图 0', exact: true }).click();
    await expect.element(page.getByRole('button', { name: '上传设计文件', exact: true })).toBeEnabled();
    await page.getByRole('dialog').getByRole('button', { name: '关闭', exact: true }).click();
    await page.getByRole('spinbutton', { name: '数量（个）', exact: true }).fill('2000');
    await expect.element(page.getByRole('button', { name: '核定人工费用', exact: true })).toBeDisabled();
    await page.getByRole('button', { name: '设计图 0', exact: true }).click();
    await expect.element(page.getByRole('button', { name: '上传设计文件', exact: true })).toBeDisabled();
    await page.getByRole('dialog').getByRole('button', { name: '关闭', exact: true }).click();
    await page.getByRole('button', { name: '还原第 1 款', exact: true }).click();
    await expect.element(page.getByRole('button', { name: '核定人工费用', exact: true })).toBeEnabled();
    await page.getByRole('button', { name: 'CDR 0', exact: true }).click();
    await expect.element(page.getByRole('button', { name: '上传设计文件', exact: true })).toBeEnabled();
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it('allows renaming a manual-quote style without offering unsupported production edits', async () => {
    mount({
      status: 'DRAFT',
      foilColors: ['亚金', '红色'],
      items: [{ ...item, pricingRoute: 'MANUAL_QUOTE' }],
    });
    await expect.element(page.getByRole('textbox', { name: '第 1 款名称', exact: true })).toBeEnabled();
    await expect.element(page.getByRole('spinbutton', { name: '数量（个）', exact: true })).toBeDisabled();
    await expect.element(page.getByRole('spinbutton', { name: '包装（个/包）', exact: true })).toBeDisabled();
    await expect.element(page.getByRole('combobox', { name: '规格', exact: true })).toBeDisabled();
    const foil = page.getByRole('group', { name: '第 1 款正面烫金', exact: true });
    await expect.element(foil.getByRole('button', { name: '红金', exact: true })).toBeDisabled();
    await page.getByRole('textbox', { name: '第 1 款名称', exact: true }).fill('人工核价旧款');
    await page.getByRole('button', { name: '保存修改…', exact: true }).click();
    await expect.poll(() => mocks.preview.mock.calls.length).toBe(1);
    expect(mocks.preview.mock.calls[0][0].items).toEqual([
      { operation: 'UPDATE', itemId: 'item-1', name: '人工核价旧款' },
    ]);
  });

  it('allows changing existing foil on a color-print style while preserving at least one color', async () => {
    mount({
      foilColors: ['亚金', '红色'],
      items: [{ ...item, pricingRoute: 'COLOR_PRINT' }],
    });
    const front = page.getByRole('group', { name: '第 1 款正面烫金', exact: true });
    await expect.element(front.getByRole('button', { name: '亚金', exact: true })).toBeDisabled();
    await expect.element(front.getByRole('button', { name: '红金', exact: true })).toBeEnabled();
    await front.getByRole('button', { name: '红金', exact: true }).click();
    await front.getByRole('button', { name: '亚金', exact: true }).click();
    await expect.element(front.getByRole('button', { name: '红金', exact: true })).toBeDisabled();
    await expect.element(front.getByRole('button', { name: '不烫', exact: true })).not.toBeInTheDocument();
    await page.getByRole('button', { name: '保存修改…', exact: true }).click();
    await expect.poll(() => mocks.preview.mock.calls.length).toBe(1);
    expect(mocks.preview.mock.calls[0][0].items).toEqual([
      { operation: 'UPDATE', itemId: 'item-1', frontFoilColors: ['红色'], backFoilColors: [] },
    ]);
  });

  it('keeps pure color-print foil disabled while allowing supported quantity changes', async () => {
    mount({
      foilColors: ['亚金', '红色'],
      items: [{ ...item, pricingRoute: 'COLOR_PRINT', frontFoilColors: [], backFoilColors: [] }],
    });
    for (const side of ['正面', '反面']) {
      const group = page.getByRole('group', { name: `第 1 款${side}烫金`, exact: true });
      await expect.element(group.getByRole('button', { name: '亚金', exact: true })).toBeDisabled();
      await expect.element(group.getByRole('button', { name: '不烫', exact: true })).toHaveAttribute('aria-pressed', 'true');
    }
    await page.getByRole('spinbutton', { name: '数量（个）', exact: true }).fill('2000');
    await page.getByRole('button', { name: '保存修改…', exact: true }).click();
    await expect.poll(() => mocks.preview.mock.calls.length).toBe(1);
    expect(mocks.preview.mock.calls[0][0].items).toEqual([
      { operation: 'UPDATE', itemId: 'item-1', quantity: 2000 },
    ]);
  });

  it('纯专版烫金仍能修改正面颜色，反面颜色不可选', async () => {
    mount({ foilColors: ['亚金', '红色'], items: [{ ...item, pricingRoute: 'CUSTOM_SINGLE_FLAT_FOIL' }] });
    const back = page.getByRole('group', { name: '第 1 款反面烫金', exact: true });
    await expect.element(back.getByRole('button', { name: '不烫', exact: true })).toBeDisabled();
    expect(back.getByRole('button', { name: '亚金', exact: true }).elements()).toHaveLength(0);
    const front = page.getByRole('group', { name: '第 1 款正面烫金', exact: true });
    await front.getByRole('button', { name: '红金', exact: true }).click();
    await page.getByRole('button', { name: '保存修改…', exact: true }).click();
    await expect.poll(() => mocks.preview.mock.calls.length).toBe(1);
    expect(mocks.preview.mock.calls[0][0].items[0]).toMatchObject({ frontFoilColors: ['亚金', '红色'], backFoilColors: [] });
  });

  it('历史纯专版已存反面烫金时只能清除反面，不能再新增', async () => {
    mount({ foilColors: ['亚金', '红色'], items: [{ ...item, pricingRoute: 'CUSTOM_SINGLE_FLAT_FOIL', backFoilColors: ['亚金'] }] });
    const back = page.getByRole('group', { name: '第 1 款反面烫金', exact: true });
    await expect.element(back.getByRole('button', { name: '亚金', exact: true })).toBeEnabled();
    expect(back.getByRole('button', { name: '红金', exact: true }).elements()).toHaveLength(0);
    await back.getByRole('button', { name: '不烫', exact: true }).click();
    await expect.element(back.getByRole('button', { name: '不烫', exact: true })).toBeDisabled();
    await page.getByRole('button', { name: '保存修改…', exact: true }).click();
    await expect.poll(() => mocks.preview.mock.calls.length).toBe(1);
    expect(mocks.preview.mock.calls[0][0].items[0]).toMatchObject({ frontFoilColors: ['亚金'], backFoilColors: [] });
  });

  for (const status of ['DRAFT', 'SUBMITTED', 'CONFIRMED'] as const) {
    it(`${status}：不提供增加款式的入口，说明改为新建工单`, async () => {
      mount({ status });
      await expect.element(page.getByRole('link', { name: '新建完整工单', exact: true })).toHaveAttribute('href', '/orders/new');
      await expect.element(page.getByRole('button', { name: /添加款式/ })).not.toBeInTheDocument();
      await expect.element(page.getByRole('spinbutton', { name: '数量（个）', exact: true })).toBeEnabled();
      expect(mocks.preview).not.toHaveBeenCalled();
    });
  }

  it('protects unsaved fee input from main edits, file writes, and the return action until it is restored', async () => {
    mount({ canEditDesigns: true, fees: <AuxiliaryFeeFixture /> });
    await page.getByRole('textbox', { name: '测试费用金额', exact: true }).fill('30.00');
    await expect.element(page.getByText('费用有未保存修改', { exact: true })).toBeVisible();
    await expect.element(page.getByRole('spinbutton', { name: '数量（个）', exact: true })).toBeDisabled();
    await expect.element(page.getByRole('textbox', { name: '工单名称' })).toBeDisabled();
    await page.getByRole('button', { name: '设计图 0', exact: true }).click();
    await expect.element(page.getByRole('button', { name: '上传设计文件', exact: true })).toBeDisabled();
    await page.getByRole('dialog').getByRole('button', { name: '关闭', exact: true }).click();
    await page.getByRole('button', { name: '返回工单详情', exact: true }).click();
    await expect.element(page.getByRole('alertdialog', { name: '放弃未保存修改并离开', exact: true })).toBeVisible();
    expect(mocks.push).not.toHaveBeenCalled();
    await page.getByRole('button', { name: '继续编辑', exact: true }).click();
    await expect.element(page.getByRole('textbox', { name: '测试费用金额', exact: true })).toHaveValue('30.00');
    await page.getByRole('button', { name: '还原费用输入', exact: true }).click();
    await expect.element(page.getByRole('spinbutton', { name: '数量（个）', exact: true })).toBeEnabled();
    await expect.element(page.getByText('未修改', { exact: true })).toBeVisible();
    expect(mocks.feeSave).not.toHaveBeenCalled();
    expect(mocks.save).not.toHaveBeenCalled();
  });

  it('captures a complete metadata baseline after initially dirty auxiliary fees are restored', async () => {
    mount({ fees: <AuxiliaryFeeFixture initialAmount="30.00" /> });
    await expect.element(page.getByRole('textbox', { name: '工单名称' })).toBeDisabled();
    await page.getByRole('button', { name: '还原费用输入', exact: true }).click();
    await page.getByRole('textbox', { name: '工单名称' }).fill('只改了工单名称');
    await expect.element(page.getByText('已改 1 处', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: '保存修改…', exact: true }).click();
    await expect.poll(() => mocks.preview.mock.calls.length).toBe(1);
    expect(mocks.preview.mock.calls[0][0]).toMatchObject({
      items: [],
      fields: { customName: '只改了工单名称', expectedEditVersion: '4' },
    });
    expect(Object.keys(mocks.preview.mock.calls[0][0].fields).sort()).toEqual(['customName', 'expectedEditVersion']);
  });

  it('blocks main edits and leaving while an auxiliary fee save is pending, then restores the main baseline', async () => {
    let finishFeeSave: (() => void) | undefined;
    mocks.feeSave.mockImplementationOnce(() => new Promise<void>((resolve) => { finishFeeSave = resolve; }));
    mount({ fees: <AuxiliaryFeeFixture /> });
    await page.getByRole('textbox', { name: '测试费用金额', exact: true }).fill('30.00');
    try {
      await page.getByRole('button', { name: '保存测试费用', exact: true }).click();
      await expect.element(page.getByText('正在处理费用…', { exact: true })).toBeVisible();
      await expect.element(page.getByRole('button', { name: '返回工单详情', exact: true })).toBeDisabled();
      await expect.element(page.getByRole('textbox', { name: '工单名称' })).toBeDisabled();
      await expect.element(page.getByText('存在待审批申请', { exact: true })).not.toBeInTheDocument();
    } finally {
      finishFeeSave?.();
    }
    await expect.element(page.getByRole('textbox', { name: '工单名称' })).toBeEnabled();
    await page.getByRole('textbox', { name: '工单名称' }).fill('费用完成后改名');
    await expect.element(page.getByText('已改 1 处', { exact: true })).toBeVisible();
    expect(mocks.push).not.toHaveBeenCalled();
  });

  it('locks duplicate previews without reporting a nonexistent pending approval', async () => {
    let finishPreview: (() => void) | undefined;
    mocks.preview.mockImplementationOnce(() => new Promise((resolve) => {
      finishPreview = () => resolve({ status: 'error', message: '预览请求已结束' });
    }));
    mount();
    await page.getByRole('spinbutton', { name: '数量（个）', exact: true }).fill('2000');
    try {
      await page.getByRole('button', { name: '保存修改…', exact: true }).click();
      await expect.element(page.getByRole('button', { name: '正在处理…', exact: true })).toBeDisabled();
      await expect.element(page.getByRole('spinbutton', { name: '数量（个）', exact: true })).toBeDisabled();
      await expect.element(page.getByText('存在待审批申请', { exact: true })).not.toBeInTheDocument();
      expect(mocks.preview).toHaveBeenCalledTimes(1);
    } finally {
      finishPreview?.();
    }
    await expect.element(page.getByText('预览请求已结束', { exact: true })).toBeVisible();
    await expect.element(page.getByRole('spinbutton', { name: '数量（个）', exact: true })).toHaveValue(2000);
    await expect.element(page.getByRole('button', { name: '保存修改…', exact: true })).toBeEnabled();
  });

  it('keeps the review open and prevents duplicate confirmation while saving', async () => {
    let finishSave: (() => void) | undefined;
    mocks.save.mockImplementationOnce(() => new Promise((resolve) => {
      finishSave = () => resolve({ status: 'error', message: '本次保存未完成，请重新核对' });
    }));
    mount();
    await page.getByRole('spinbutton', { name: '数量（个）', exact: true }).fill('2000');
    await page.getByRole('button', { name: '保存修改…', exact: true }).click();
    const review = page.getByRole('alertdialog', { name: '保存工单修改', exact: true });
    try {
      await page.getByRole('button', { name: '保存修改', exact: true }).click();
      await expect.element(page.getByRole('button', { name: '保存修改', exact: true })).toBeDisabled();
      await userEvent.keyboard('{Escape}');
      await expect.element(review).toBeVisible();
      expect(mocks.save).toHaveBeenCalledTimes(1);
    } finally {
      finishSave?.();
    }
    await expect.element(page.getByText('本次保存未完成，请重新核对', { exact: true })).toBeVisible();
    await expect.element(page.getByRole('spinbutton', { name: '数量（个）', exact: true })).toHaveValue(2000);
    expect(mocks.push).not.toHaveBeenCalled();
  });

  for (const [width, height] of [[393, 852], [1440, 1000]]) {
    it(`${width}×${height}: saving opens the shared confirmation layer and Escape retains the draft`, async () => {
      await page.viewport(width, height);
      mount();
      await page.getByRole('spinbutton', { name: '数量（个）', exact: true }).fill('2000');
      const save = page.getByRole('button', { name: '保存修改…', exact: true });
      await save.click();
      const dialog = page.getByRole('alertdialog', { name: '保存工单修改', exact: true });
      await expect.element(dialog).toBeVisible();
      await waitForStableLayout();
      const rect = dialog.element().getBoundingClientRect();
      expect(rect.top).toBeGreaterThanOrEqual(0);
      expect(rect.bottom).toBeLessThanOrEqual(height);
      expect(rect.left).toBeGreaterThanOrEqual(0);
      expect(rect.right).toBeLessThanOrEqual(width);
      expect(dialog.element().scrollWidth).toBeLessThanOrEqual(dialog.element().clientWidth);
      expect(await commands.checkShellAccessibility('[role="alertdialog"]')).toEqual([]);
      await userEvent.keyboard('{Escape}');
      await expect.element(dialog).not.toBeInTheDocument();
      await expect.element(page.getByRole('spinbutton', { name: '数量（个）', exact: true })).toHaveValue(2000);
      await expect.element(save).toHaveFocus();
      expect(mocks.save).not.toHaveBeenCalled();
    });

    it(`${width}×${height}: scrolling the editor preserves visible, clickable shell controls`, async () => {
      await page.viewport(width, height);
      mount({}, true);
      await expect.element(page.getByRole('heading', { name: '编辑工单', exact: true })).toBeVisible();
      const shellHeader = host.querySelector<HTMLElement>('[data-slot="admin-header"]')!;
      const editorHeader = host.querySelector<HTMLElement>('#admin-main header:not([data-slot="admin-header"])')!;
      window.scrollTo(0, 400);
      await expect.poll(() => window.scrollY).toBeGreaterThan(100);
      expect(getComputedStyle(editorHeader).position).toBe('static');
      expect(editorHeader.getBoundingClientRect().top).toBeLessThan(shellHeader.getBoundingClientRect().bottom);
      // Safe-area or enlarged text can change the shared header's actual height.
      shellHeader.style.minHeight = '88px';
      await expect.poll(() => shellHeader.getBoundingClientRect().height).toBeGreaterThanOrEqual(88);
      expect(getComputedStyle(editorHeader).position).toBe('static');
      expect(editorHeader.getBoundingClientRect().top).toBeLessThan(shellHeader.getBoundingClientRect().bottom);
      const account = page.getByRole('button', { name: '用户菜单：编辑核验管理员', exact: true });
      const accountRect = account.element().getBoundingClientRect();
      const hit = document.elementFromPoint(accountRect.left + accountRect.width / 2, accountRect.top + accountRect.height / 2);
      expect(account.element().contains(hit)).toBe(true);
      await account.click();
      await expect.element(page.getByRole('menuitem', { name: '修改密码', exact: true })).toBeVisible();
      await userEvent.keyboard('{Escape}');
    });
  }
});


it('shows account reassignment consequences only when the actual account changes', async () => {
  mount();
  await page.getByRole('spinbutton', { name: '数量（个）', exact: true }).fill('1100');
  await page.getByRole('button', { name: '保存修改…', exact: true }).click();
  const review = page.getByRole('alertdialog', { name: '保存工单修改', exact: true });
  await expect.element(review).toBeVisible();
  await expect.element(review).not.toHaveTextContent('原账号将无法查看此工单');
  await page.getByRole('button', { name: '再改改', exact: true }).click();
  await page.getByText('工单信息', { exact: true }).click();
  await page.getByRole('combobox', { name: '关联外部销售' }).selectOptions('sales-2');
  expect(host.textContent).not.toContain('原账号将无法查看此工单');
  await page.getByRole('button', { name: '保存修改…', exact: true }).click();
  await expect.element(review).toHaveTextContent('原账号将无法查看此工单');
  const dialog = document.querySelector('[role="alertdialog"]')!;
  expect(dialog.textContent?.match(/原账号将无法查看此工单/g)).toHaveLength(1);
  expect(dialog.textContent).toContain('zhang-new');
  expect(mocks.preview.mock.lastCall?.[0].fields.externalSalesUserId).toBe('sales-2');
  expect(mocks.save).not.toHaveBeenCalled();
  await page.getByRole('button', { name: '再改改', exact: true }).click();
  expect(mocks.save).not.toHaveBeenCalled();
});
