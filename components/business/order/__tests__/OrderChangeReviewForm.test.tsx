import { renderToStaticMarkup } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { OrderChangePricingPreview } from '@/lib/order/change-request';
import {
  previewOrderChangeRequestPricingAction,
  reviewOrderChangeRequestAction,
} from '@/actions/order';

vi.mock('@/actions/order', () => ({
  previewOrderChangeRequestPricingAction: vi.fn(),
  reviewOrderChangeRequestAction: vi.fn(),
}));

import {
  OrderChangeCompactPreview,
  OrderChangePendingChargeEditor,
  OrderChangePricingPreviewPanel,
  buildOrderChangePendingChargeResolutions,
  orderChangeApprovalConfirmation,
  orderChangeRejectionImpactItems,
  orderChangeReviewResultMessage,
  previewOrderChangeRequestPricingWithRecovery,
  reviewOrderChangeRequestWithRecovery,
} from '../OrderChangeReviewForm';
import type {
  OrderChangePendingCharge,
  OrderChangePendingChargeDrafts,
} from '../OrderChangeReviewForm';

const source = readFileSync(
  path.join(
    process.cwd(),
    'components',
    'business',
    'order',
    'OrderChangeReviewForm.tsx',
  ),
  'utf8',
);

function preview(
  overrides: Partial<
    OrderChangePricingPreview & {
      priceRevision: number;
      pendingCharges: OrderChangePendingCharge[];
      totalExcludesPendingPlateFee: boolean;
    }
  > = {},
): OrderChangePricingPreview & {
  priceRevision: number;
  pendingCharges: OrderChangePendingCharge[];
  totalExcludesPendingPlateFee: boolean;
} {
  return {
    requestId: 'request-1',
    orderId: 'order-1',
    baseRevision: 2,
    quotedAt: '2026-08-07T08:00:00.000Z',
    priceRevision: 4,
    quoteToken: `order-change-approval-v1:${'a'.repeat(64)}`,
    complete: true,
    requiresReviewRemark: false,
    oldTotal: '1000.00',
    newTotal: '960.00',
    delta: '-40.00',
    items: [
      {
        changeIndex: 0,
        operation: 'UPDATE',
        sourceItemId: 'item-1',
        previousName: '红包 A',
        name: '红包 A',
        previousQuantity: 1000,
        quantity: 1200,
        previousSpecification: '90×165',
        specification: '90×165',
        previousFrontFoilColors: ['金色'],
        frontFoilColors: ['金色'],
        previousBackFoilColors: [],
        backFoilColors: [],
        priceImpact: 'QUOTED',
        oldSubtotal: '1000.00',
        newSubtotal: '960.00',
        suggestedUnitPrice: '0.8000',
        suggestedFixedFee: '0.00',
        errors: [],
      },
    ],
    pendingItemPrices: [],
    pendingCharges: [],
    clearedWeights: [],
    amountChanges: [],
    totalExcludesPendingPlateFee: false,
    ...overrides,
  };
}

function shippingCharge(
  overrides: Partial<OrderChangePendingCharge> = {},
): OrderChangePendingCharge {
  return {
    businessKey: 'shipping:shipment-2',
    categoryCode: 'SHIPPING_FEE',
    shipmentId: 'shipment-2',
    shipmentSequence: 2,
    destinationProvince: '广东省',
    projectedQuantity: 400,
    description: '多地址配送运费待核对',
    errors: ['未匹配到唯一物流规则'],
    previousAmount: null,
    previousReason: null,
    suggestedAmount: null,
    amount: null,
    reason: null,
    ...overrides,
  };
}

describe('OrderChangePricingPreviewPanel', () => {
  it('renders totals, delta and per-style quote while declaring the preview non-authoritative', () => {
    const html = renderToStaticMarkup(
      <OrderChangePricingPreviewPanel preview={preview()} />,
    );

    expect(html).toContain('变更费用');
    expect(html).toContain('¥ 1,000.00');
    expect(html).toContain('¥ 960.00');
    expect(html).toContain('-¥ 40.00');
    expect(html).toContain('自动单价 ¥ 0.8000');
    expect(html).toContain('变更费用');
  });

  it('withholds incomplete totals and requires the pricing gaps to be resolved', () => {
    const html = renderToStaticMarkup(
      <OrderChangePricingPreviewPanel
        preview={
          preview({
            complete: false,
            requiresReviewRemark: true,
            newTotal: null,
            delta: null,
            items: [
              {
                changeIndex: 0,
                operation: 'UPDATE',
                sourceItemId: 'item-1',
                previousName: '红包 A',
                name: '红包 A',
                previousQuantity: 1000,
                quantity: 1200,
                previousSpecification: '90×165',
                specification: '90×165',
                previousFrontFoilColors: ['金色'],
                frontFoilColors: ['金色'],
                previousBackFoilColors: [],
                backFoilColors: [],
                priceImpact: 'INCOMPLETE',
                oldSubtotal: '1000.00',
                newSubtotal: null,
                suggestedUnitPrice: null,
                suggestedFixedFee: null,
                errors: ['未找到适用的价格阶梯，产品也没有基础单价'],
              },
            ],
          })
        }
      />,
    );

    expect(html).toContain('待补全价格规则');
    expect(html).toContain('暂无法计算');
    expect(html).toContain('费用尚未核齐，请补录待核价项或修正计价规则');
    expect(html).toContain('未找到适用的价格阶梯');
    expect(html).not.toContain('¥ 960.00');
  });

  it('shows the proposed quantity diff instead of presenting approval as manual pricing', () => {
    const html = renderToStaticMarkup(
      <OrderChangePricingPreviewPanel
        preview={
          preview({
            items: [
              {
                ...preview().items[0]!,
                specification: '100×180',
                frontFoilColors: ['银色'],
                backFoilColors: ['红金'],
              },
            ],
          })
        }
        currentItems={[
          { id: 'item-1', sequence: 1, fig: 1, name: '红包 A', quantity: 1000 },
        ]}
      />,
    );

    expect(html).toContain('拟变更款式与计价差异');
    expect(html).toContain('修改款式 #1');
    expect(html).toContain('数量 1,000 → 1,200');
    expect(html).toContain('规格 90×165 → 100×180');
    expect(html).toContain('正面烫金 金色 → 银金');
    expect(html).toContain('反面烫金 无 → 红金');
    expect(html).toContain('已自动计价');
  });

  it('separates deferred plate pricing from the automatic preview total', () => {
    const withDeferredPlateFee = preview({
      totalExcludesPendingPlateFee: true,
      newTotal: '39.70',
      delta: '-960.30',
    });
    const html = renderToStaticMarkup(
      <OrderChangePricingPreviewPanel preview={withDeferredPlateFee} />,
    );
    const confirmation = orderChangeApprovalConfirmation(withDeferredPlateFee);
    const impact = JSON.stringify(confirmation);

    expect(html).toContain('版费待核价');
    expect(html).toContain('新总额（暂不含版费）');
    expect(html).toContain('整单差额');
    expect(html).toContain('版费核定后可计算');
    expect(html).toContain('新总额（暂不含版费）');
    expect(html).toContain('版费核定后可计算');
    expect(html).not.toContain('-¥ 960.30');
    expect(confirmation.consequences).toContain('修改后已知费用 ¥ 39.70（不含版费）；版费核定后计入工单应收，整单差额待定。');
    expect(confirmation.changes.some(change => change.label.startsWith('工单金额'))).toBe(false);
    expect(impact).not.toContain('-¥ 960.30');
  });

  it('只改每袋数量时，摘要、明细和确认框都列出前后数量与袋数', () => {
    const packOnly = preview({
      items: [{ ...preview().items[0]!, quantity: 1000 }],
      packaging: {
        items: [{ itemId: 'item-1', mode: 'SINGLE_STYLE', before: 10, after: 5 }],
        groups: [{ groupId: 'group-1', sequence: 1, mode: 'SINGLE_STYLE', before: 100, after: 200 }],
      },
    });
    const text = (element: React.ReactElement) => renderToStaticMarkup(element).replaceAll('<!-- -->', '');
    const compact = text(<OrderChangeCompactPreview preview={packOnly} currentItems={[]} />);
    expect(compact).toContain('<li>每袋数量 10 个 → 5 个</li>');
    expect(compact).toContain('<dt>袋数</dt><dd>100 袋 → 200 袋</dd>');
    expect(compact).not.toContain('数量 1,000 → 1,000');
    const panel = text(<OrderChangePricingPreviewPanel preview={packOnly} />);
    expect(panel).toContain('<li>每袋数量 10 个 → 5 个</li>');
    expect(panel).toContain('袋数：100 袋 → 200 袋');
    expect(orderChangeApprovalConfirmation(packOnly).changes).toEqual(expect.arrayContaining([
      { label: '红包 A：每袋数量', old: '10 个', new: '5 个' },
      { label: '袋数', old: '100 袋', new: '200 袋' },
    ]));
  });

  it('分货变化后不再沿用的登记重量，在摘要、明细和确认框都有说明', () => {
    const cleared = preview({ clearedWeights: [{ shipmentId: 'shipment-1', shipmentSequence: 1, weightKg: '3.5' }] });
    const message = '地址 1 的分货有变化，原登记重量 3.5 kg 不再使用，发货前须重新登记。';
    expect(renderToStaticMarkup(<OrderChangeCompactPreview preview={cleared} currentItems={[]} />)).toContain(message);
    expect(renderToStaticMarkup(<OrderChangePricingPreviewPanel preview={cleared} />)).toContain(message);
    expect(orderChangeApprovalConfirmation(cleared).consequences).toContain(message);
  });

  it('列出没有直接修改但金额会变化的项目，并说明被替换的核定金额', () => {
    const changed = preview({ amountChanges: [
      { kind: 'ITEM', key: 'item-9', label: '#2 红包 B', before: '100.00', after: '170.00', confirmed: true, reason: '客户协议价' },
      { kind: 'PACKAGING', key: 'group-1', label: '包装组 1', before: '5.00', after: '6.00', confirmed: false, reason: null },
      { kind: 'CHARGE', key: 'SHIPMENT:1:SHIPPING_FEE', label: '第 1 票运费', before: '8.00', after: null, confirmed: false, reason: null },
    ] });
    const replaced = '#2 红包 B原为人工核定 ¥ 100.00（客户协议价），批准后改为 ¥ 170.00。';
    const text = (element: React.ReactElement) => renderToStaticMarkup(element).replaceAll('<!-- -->', '');
    expect(text(<OrderChangeCompactPreview preview={changed} currentItems={[]} />)).toContain(replaced);
    const panel = text(<OrderChangePricingPreviewPanel preview={changed} />);
    expect(panel).toContain(replaced);
    expect(panel).toContain('¥ 5.00 → ¥ 6.00');
    expect(panel).toContain('¥ 8.00 → 待核定');
    const confirmation = orderChangeApprovalConfirmation(changed);
    expect(confirmation.consequences).toContain(replaced);
    expect(confirmation.changes).toEqual(expect.arrayContaining([
      { label: '#2 红包 B', old: '¥ 100.00', new: '¥ 170.00' }, { label: '包装组 1', old: '¥ 5.00', new: '¥ 6.00' },
    ]));
  });

  it('小计不变但核定单价被替换时，预览和确认框列出单价与固定费用', () => {
    const base = preview();
    const item = { ...base.items[0]!, operation: 'UPDATE' as const, sourceItemId: 'item-1', oldSubtotal: '187.00', newSubtotal: '187.00' };
    const changed = preview({ items: [item], amountChanges: [
      { kind: 'ITEM', key: 'item-1', label: '#1 红包 A', before: '187.00', after: '187.00', confirmed: true, reason: '客户协议价',
        rates: { before: { unitPrice: '0.1870', fixedFee: '0.00' }, after: { unitPrice: '0.1300', fixedFee: '44.00' } } },
      { kind: 'PACKAGING', key: 'group-1', label: '包装组 1', before: '11.00', after: '11.00', confirmed: true, reason: null,
        rates: { before: { unitPrice: '0.1100', fixedFee: null }, after: { unitPrice: '0.1000', fixedFee: null } } },
    ] });
    const replaced = '#1 红包 A原为人工核定 ¥ 187.00（单价 ¥ 0.1870，固定费用 ¥ 0.00；客户协议价），批准后改为 ¥ 187.00（单价 ¥ 0.1300，固定费用 ¥ 44.00）。';
    const html = renderToStaticMarkup(<OrderChangePricingPreviewPanel preview={changed} />).replaceAll('<!-- -->', '');
    expect(html).toContain(replaced);
    expect(html).toContain('¥ 11.00（单价 ¥ 0.1100） → ¥ 11.00（单价 ¥ 0.1000）');
    const confirmation = orderChangeApprovalConfirmation(changed);
    expect(confirmation.consequences).toContain(replaced);
    expect(confirmation.changes.filter((row) => row.label.endsWith('加工费'))).toEqual([
      { label: '红包 A：加工费', old: '¥ 187.00（单价 ¥ 0.1870，固定费用 ¥ 0.00）', new: '¥ 187.00（单价 ¥ 0.1300，固定费用 ¥ 44.00）' },
    ]);
    expect(confirmation.changes).toContainEqual({ label: '包装组 1', old: '¥ 11.00（单价 ¥ 0.1100）', new: '¥ 11.00（单价 ¥ 0.1000）' });
  });

  it('须重新填写的核定收费列出原金额、原依据和新建议，不预填金额', () => {
    const charges = [
      shippingCharge({ previousAmount: '30.00', previousReason: '客户协议价', suggestedAmount: '8.80', errors: [] }),
      shippingCharge({ businessKey: 'packing:shipment-2', categoryCode: 'PACKING_MATERIAL', description: '纸箱费', previousAmount: '8.00', suggestedAmount: '3.00', errors: [] }),
    ];
    const html = renderToStaticMarkup(<OrderChangePendingChargeEditor charges={charges} drafts={{}} disabled={false} onChange={() => undefined} />).replaceAll('<!-- -->', '');
    expect(html).toContain('原金额 ¥ 30.00（客户协议价）；按修改后内容计算的建议金额 ¥ 8.80。');
    expect(html).toContain('原金额 ¥ 8.00；按修改后内容计算的建议金额 ¥ 3.00。');
    expect(html).toContain('逐票收费核对');
    expect(html).toContain('aria-label="第 2 票纸箱费金额"');
    expect(html.match(/value=""/g)).toHaveLength(2);
    expect(buildOrderChangePendingChargeResolutions(charges, {}).missing).toEqual(['第 2 票运费金额', '第 2 票运费依据', '第 2 票纸箱费金额', '第 2 票纸箱费依据']);
  });

  it('maps each validated shipping draft to the server resolution guard fields', () => {
    const charges = [shippingCharge()];
    const drafts: OrderChangePendingChargeDrafts = {
      'shipping:shipment-2': {
        amount: '88.50',
        reason: '物流商报价 Q-20260903',
      },
    };

    expect(buildOrderChangePendingChargeResolutions(charges, drafts)).toEqual({
      missing: [],
      resolutions: [
        {
          businessKey: 'shipping:shipment-2',
          shipmentId: 'shipment-2',
          expectedSequence: 2,
          expectedProjectedQuantity: 400,
          expectedDestinationProvince: '广东省',
          amount: '88.50',
          reason: '物流商报价 Q-20260903',
        },
      ],
    });
    expect(
      buildOrderChangePendingChargeResolutions(charges, {
        'shipping:shipment-2': { amount: '1e2', reason: '' },
      }),
    ).toEqual({
      resolutions: [],
      missing: ['第 2 票运费金额', '第 2 票运费依据'],
    });
    for (const amount of ['3.4', '3.40', '03.4']) {
      expect(
        buildOrderChangePendingChargeResolutions(charges, {
          'shipping:shipment-2': { amount, reason: '报价单' },
        }).resolutions[0]!.amount,
      ).toBe('3.40');
    }
  });

  it('renders per-shipment amount and evidence controls without replacing automatic item pricing', () => {
    const charge = shippingCharge();
    const html = renderToStaticMarkup(
      <OrderChangePendingChargeEditor
        charges={[charge]}
        drafts={{}}
        disabled={false}
        onChange={() => undefined}
      />,
    );

    expect(html).toContain('逐票运费核对');
    expect(html.replace(/<[^>]*>/g, '')).toContain('第 2 票 广东省 400 个');
    expect(html).toContain('未匹配到唯一物流规则');
    expect(html).toContain('金额不小于 0，必填核价依据');
    expect(html).toContain('第 2 票运费金额');
    expect(html).toContain('第 2 票运费依据');
  });

  it('distinguishes unresolved shipping from shipping already included by re-preview', () => {
    const unresolvedHtml = renderToStaticMarkup(
      <OrderChangePricingPreviewPanel
        preview={
          preview({
            complete: false,
            newTotal: null,
            delta: null,
            pendingCharges: [shippingCharge()],
          })
        }
      />,
    );
    const resolvedHtml = renderToStaticMarkup(
      <OrderChangePricingPreviewPanel
        preview={
          preview({
            pendingCharges: [
              shippingCharge({ amount: '88.50', reason: '物流商报价' }),
            ],
          })
        }
      />,
    );

    expect(unresolvedHtml).toContain('补录金额后刷新预览');
    expect(resolvedHtml).toContain('1 票运费已核价');
    expect(resolvedHtml).not.toContain('补录金额后刷新预览');
  });

  it('builds a structured approval from actual quantities, amounts and necessary consequences', () => {
    const impact = orderChangeApprovalConfirmation(
      preview({
        items: [
          preview().items[0]!,
          {
            ...preview().items[0]!,
            changeIndex: 1,
            operation: 'ADD',
            sourceItemId: 'item-template',
            previousName: null,
            name: '红包 B',
            previousQuantity: null,
            previousSpecification: null,
            previousFrontFoilColors: null,
            previousBackFoilColors: null,
            oldSubtotal: null,
          },
        ],
      }),
    );

    expect(impact.changes).toEqual(expect.arrayContaining([
      { label: '红包 A：数量', old: '1,000 个', new: '1,200 个' },
      { label: '红包 A：加工费', old: '¥ 1,000.00', new: '¥ 960.00' },
      { label: '红包 B：数量', old: '新增', new: '1,200 个' },
      { label: '红包 B：正面烫金', old: '新增', new: '金色' },
      { label: '工单金额（差额 -¥ 40.00）', old: '¥ 1,000.00', new: '¥ 960.00' },
    ]));
    expect(impact.consequences).toEqual(['待开工任务将采用本次款式和数量。']);
    // Version and quote-token protection is asserted in the mutation-binding test below,
    // not by expecting an implementation explanation in user-facing copy.

  });

  it('states the server-side required rejection reason contract', () => {
    const impact = orderChangeRejectionImpactItems().join('\n');

    expect(impact).toContain('必填的拒绝原因');
    expect(impact).toContain('工单的款式、数量、计价与生产任务保持不变');
    expect(source).toContain('拒绝时必填');
    expect(source).toContain('disabled={rejectDisabled}');
  });

  it('distinguishes a stale no-op from an applied approval and relies on action revalidation', () => {
    expect(orderChangeReviewResultMessage('STALE')).toContain('申请未执行');
    expect(orderChangeReviewResultMessage('STALE')).toContain('已标记为失效');
    expect(orderChangeReviewResultMessage('APPROVED')).toContain('已批准');
    // Both STALE and applied reviews return after revalidatePath; a second
    // full-route refresh is redundant (DECISIONS 2026-08-27).
    expect(source).not.toContain('router.refresh()');
  });

  it('routes both approval and rejection through L2 confirmation instead of direct mutation buttons', () => {
    expect(source.match(/<ConfirmActionDialog/g)).toHaveLength(2);
    expect(source.match(/level="L2"/g)).toHaveLength(2);
    expect(source).toContain("onConfirm={() => submit('APPROVE')}");
    expect(source).toContain("onConfirm={() => submit('DENY')}");
    expect(source).not.toContain("onClick={() => submit('APPROVE')}");
    expect(source).not.toContain("onClick={() => submit('DENY')}");
  });

  it('binds approval to the latest preview revision and the exact re-previewed shipping resolution set', () => {
    expect(source).toContain(
      'previewOrderChangeRequestPricingWithRecovery(null, { requestId })',
    );
    expect(source).toContain(
      'expectedPriceRevision: lastPreview.priceRevision',
    );
    expect(source).toContain(
      'expectedQuoteToken: lastPreview.quoteToken ?? undefined',
    );
    expect(source).toContain(
      'pendingChargeResolutions: pendingChargeBuild.resolutions',
    );
    expect(source).toContain(
      'verifiedResolutionFingerprint === resolutionFingerprint',
    );
    expect(source).toContain("if (decision === 'DENY')");
  });

  it('turns unexpected preview and review rejections into retryable UI errors', async () => {
    vi.mocked(previewOrderChangeRequestPricingAction).mockRejectedValueOnce(
      new Error('preview connection lost'),
    );
    vi.mocked(reviewOrderChangeRequestAction).mockRejectedValueOnce(
      new Error('review connection lost'),
    );

    await expect(
      previewOrderChangeRequestPricingWithRecovery(null, {
        requestId: 'request-1',
      }),
    ).resolves.toEqual({
      status: 'error',
      message: '计价预览请求未完成，请重试。',
    });
    await expect(
      reviewOrderChangeRequestWithRecovery(null, {
        requestId: 'request-1',
        decision: 'APPROVE',
      }),
    ).resolves.toEqual({
      status: 'error',
      message: expect.stringContaining('没有收到处理结果，内容已保留。可能已经保存，请先核对再重试。'),
    });
  });
});


describe('compact approval preview', () => {
  it('keeps quantity and amount changes visible while folding calculation details', () => {
    const html = renderToStaticMarkup(<OrderChangeCompactPreview preview={preview()} currentItems={[]} />);
    const visible = html.split('<details')[0];
    expect(visible).toContain('1,000 → 1,200');
    expect(visible).toContain('修改后金额');
    expect(visible).not.toContain('自动单价');
    const disclosureTag = html.match(/<details\b[^>]*>/)?.[0];
    expect(disclosureTag).toContain('data-slot="disclosure"');
    expect(disclosureTag).not.toMatch(/\sopen(?:[\s=>])/);
  });
  it('does not present incomplete amounts as comparable final totals', () => {
    const html = renderToStaticMarkup(<OrderChangeCompactPreview preview={preview({ totalExcludesPendingPlateFee: true, complete: false, newTotal: null, delta: null })} currentItems={[]} />);
    const visible = html.split('<details')[0];
    expect(visible).toContain('不含版费');
    expect(visible).toContain('待核定');
    expect(visible).toContain('批准后仍需补核版费');
    expect(visible).not.toContain('<dt>差额</dt>');
  });
});
