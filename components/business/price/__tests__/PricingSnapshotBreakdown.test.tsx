import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  parsePricingSnapshotComponents,
  parsePricingSnapshotSummary,
  PricingSnapshotBreakdown,
} from '../PricingSnapshotBreakdown';

describe('PricingSnapshotBreakdown', () => {
  it('fails closed for malformed snapshot envelopes and component rows', () => {
    expect(parsePricingSnapshotComponents(null)).toEqual([]);
    expect(parsePricingSnapshotComponents([])).toEqual([]);
    expect(parsePricingSnapshotComponents({ components: 'not-an-array' })).toEqual(
      [],
    );

    expect(
      parsePricingSnapshotComponents({
        components: [
          null,
          { name: '缺少金额' },
          { name: '非法金额', amount: 'Infinity' },
          { name: '有效项', amount: '12.30' },
        ],
      }),
    ).toHaveLength(1);

    const html = renderToStaticMarkup(
      <PricingSnapshotBreakdown pricingSnapshot={{ secretRule: '不应显示' }} />,
    );
    expect(html).toBe('');
  });

  it('renders the legacy component fields with formatted money and semantics', () => {
    const html = renderToStaticMarkup(
      <PricingSnapshotBreakdown
        pricingSnapshot={{
          components: [
            {
              source: 'BASE',
              sourceId: 'tier-001',
              name: '基础价',
              adjustmentType: 'PER_PIECE',
              rate: '0.1288',
              units: '1000',
              amount: '128.80',
            },
          ],
        }}
      />,
    );

    expect(html).toContain('<section');
    expect(html).toContain('<h4');
    expect(html).toContain('<ol');
    expect(html).toContain('<dl');
    expect(html).toContain('已保存价格明细（1）');
    expect(html).toContain('基础价格');
    expect(html).toContain('按个');
    expect(html).toContain('¥ 0.1288');
    expect(html).toContain('× 1000个');
    expect(html).toContain('¥ 128.80');
    expect(html).not.toContain('tier-001');
    expect(html).toContain('min-w-0');
    expect(html).toContain('admin-wrap-anywhere');
  });

  it('distinguishes system suggestion from the actual manually adjusted charge', () => {
    const snapshot = {
      suggestedSubtotal: '128.80',
      actual: {
        subtotal: '120.00',
        overrideReason: '与客户确认后的协议价',
      },
      components: [
        {
          source: 'BASE',
          name: '报价单基础价',
          adjustmentType: 'PER_PIECE',
          rate: '0.1288',
          units: '1000',
          amount: '128.80',
        },
      ],
    };

    expect(parsePricingSnapshotSummary(snapshot)).toEqual({
      suggestedSubtotal: '128.8',
      actualSubtotal: '120',
      overrideReason: '与客户确认后的协议价',
    });

    const html = renderToStaticMarkup(
      <PricingSnapshotBreakdown pricingSnapshot={snapshot} />,
    );
    expect(html).toContain('自动计价小计');
    expect(html).toContain('¥ 128.80');
    expect(html).toContain('已保存价格小计');
    expect(html).toContain('¥ 120.00');
    expect(html).toContain('与客户确认后的协议价');
    expect(html).toContain('收费以“已保存价格小计”为准');
  });

  it('hides imported coordinates from historical names while retaining provenance', () => {
    const snapshot = {
      components: [
        {
          source: 'BASE',
          name: '空封现货基础价（A4:C4）',
          amount: '100.00',
          sourceSheet: '烫金',
          sourceRange: 'A4:C4',
        },
      ],
    };
    const parsed = parsePricingSnapshotComponents(snapshot);
    const html = renderToStaticMarkup(
      <PricingSnapshotBreakdown pricingSnapshot={snapshot} />,
    );

    expect(parsed[0]).toMatchObject({
      name: '空封现货基础价',
      sourceSheet: '烫金',
      sourceRange: 'A4:C4',
    });
    expect(html).toContain('空封现货基础价');
    expect(html).not.toContain('A4:C4');
  });

  it('keeps provenance in the parser but renders only business-facing fields', () => {
    const longName =
      '这是一条不含空格的超长中文收费项目名称用于验证小屏幕不会产生水平裁切';
    const parsed = parsePricingSnapshotComponents({
      components: [
        {
          source: 'ADJUSTMENT',
          name: longName,
          adjustmentType: 'FIXED_AMOUNT',
          rate: '20',
          units: '1',
          amount: 20,
          categoryName: '特殊工艺',
          categoryCode: 'SPECIAL-LONG-CATEGORY-CODE',
          ruleCode: 'RULE-LONG-CJK-001',
          sourceSheet: '长昆线下报价表不含空格的超长工作表名',
          sourceRange: 'A1024:Z2048',
        },
      ],
    });

    expect(parsed[0]).toMatchObject({
      categoryName: '特殊工艺',
      categoryCode: 'SPECIAL-LONG-CATEGORY-CODE',
      ruleCode: 'RULE-LONG-CJK-001',
      sourceRange: 'A1024:Z2048',
    });

    const html = renderToStaticMarkup(
      <PricingSnapshotBreakdown pricingSnapshot={{ components: parsed }} />,
    );
    expect(html).toContain(longName);
    expect(html).toContain('特殊工艺');
    expect(html).not.toContain('SPECIAL-LONG-CATEGORY-CODE');
    expect(html).not.toContain('RULE-LONG-CJK-001');
    expect(html).not.toContain('A1024:Z2048');
    expect(html).not.toContain('报价表来源');
    expect(html).not.toContain('规则编号');
    expect(html).not.toContain('来源编号');
    expect(html).toContain('grid-cols-1');
    expect(html).not.toContain('[object Object]');
    expect(html).not.toContain('NaN');
  });

  it('does not expose an unknown calculation token', () => {
    const html = renderToStaticMarkup(
      <PricingSnapshotBreakdown
        pricingSnapshot={{
          components: [
            {
              source: 'ADJUSTMENT',
              name: '历史收费项',
              adjustmentType: 'RAW_CALCULATION_TYPE',
              rate: '1.5',
              units: '2',
              amount: '3',
            },
          ],
        }}
      />,
    );

    expect(html).toContain('其他计价方式');
    expect(html).not.toContain('RAW_CALCULATION_TYPE');
  });
});

// 第 2 版快照（自动报价）：款式写 lines，包装组写 line。数据取自 193.30 元普通外销单。
const quoteLine = (overrides: Record<string, unknown>) => ({
  layer: 'ITEM', itemKey: '1', groupKey: null, status: 'QUOTED', includedInKnownTotal: true, errors: [], ...overrides,
});
const ITEM_SNAPSHOT_V2 = {
  schemaVersion: 2,
  engineVersion: 'CREATE_ORDER_PURE_V1',
  status: 'QUOTED',
  lines: [
    quoteLine({ code: 'PARTIAL_BLANK', label: '空白封', amount: '130.00',
      basis: { quantity: 1000, paperType: '珠光艳闪', unitPrice: '0.1300', specification: '大号封', paperWeightGsm: 160 } }),
    quoteLine({ code: 'PARTIAL_MACHINE', label: '机烫费', amount: '40.00',
      basis: { quantity: 1000, passCount: 1, calculation: 'PER_PIECE_PER_PASS' } }),
  ],
  suggestedSubtotal: '170.00',
  actual: { subtotal: '170.00', unitPrice: '0.1300', fixedFee: '40.00', overrideReason: null, provisional: false },
};
const PACKAGING_SNAPSHOT_V2 = {
  schemaVersion: 2,
  engineVersion: 'CREATE_ORDER_PURE_V1',
  status: 'QUOTED',
  bagCount: 100,
  line: quoteLine({ layer: 'PACKAGING_GROUP', itemKey: null, groupKey: '1', code: 'BAGGING', label: '常规入袋', amount: '10.00',
    basis: { mode: 'SINGLE_STYLE', rate: '0.1000', bagCount: 100, itemKeys: '1' } }),
  actual: { subtotal: '10.00', unitPrice: '0.1000', overrideReason: null, provisional: false },
};

describe('PricingSnapshotBreakdown 自动报价快照', () => {
  it('款式快照按 lines 列出加工分项，只有单价×数量等于金额时才写计算式', () => {
    expect(parsePricingSnapshotComponents(ITEM_SNAPSHOT_V2)).toEqual([
      expect.objectContaining({ source: 'BASE', name: '空白封', amount: '130', rate: '0.13', units: '1000', unitLabel: '个', ruleCode: 'PARTIAL_BLANK' }),
      expect.objectContaining({ source: 'ADJUSTMENT', name: '机烫费', amount: '40', rate: null, units: null, ruleCode: 'PARTIAL_MACHINE' }),
    ]);
    const html = renderToStaticMarkup(<PricingSnapshotBreakdown pricingSnapshot={ITEM_SNAPSHOT_V2} title="收费项目明细" />);
    expect(html).toContain('收费项目明细（2）');
    expect(html).toContain('空白封');
    expect(html).toContain('机烫费');
    expect(html).toContain('¥ 130.00');
    expect(html).toContain('¥ 40.00');
    expect(html).toContain('× 1000个');
    expect(html).toContain('自动计价小计');
    expect(html).not.toContain('PARTIAL_MACHINE');
    expect(html).not.toContain('NaN');
  });

  it('包装快照按 line 列出包装分项，按袋或盒写数量', () => {
    expect(parsePricingSnapshotComponents(PACKAGING_SNAPSHOT_V2)).toEqual([
      expect.objectContaining({ source: 'PACKAGING', name: '常规入袋', amount: '10', rate: '0.1', units: '100', unitLabel: '袋' }),
    ]);
    const html = renderToStaticMarkup(<PricingSnapshotBreakdown pricingSnapshot={PACKAGING_SNAPSHOT_V2} title="包装计价明细" />);
    expect(html).toContain('包装计价明细（1）');
    expect(html).toContain('常规入袋');
    expect(html).toContain('包装费');
    expect(html).toContain('× 100袋');
    expect(html).toContain('已保存价格小计');

    const boxed = { ...PACKAGING_SNAPSHOT_V2, line: { ...PACKAGING_SNAPSHOT_V2.line, code: 'BOX_PACKAGING', label: '红卡盒', amount: '32.20',
      basis: { mode: 'SINGLE_STYLE', rate: '2.3000', bagCount: 14, boxType: 'RED_CARD', emptyBoxRate: '1.8000', packingRate: '0.5000' } } };
    expect(parsePricingSnapshotComponents(boxed)).toEqual([expect.objectContaining({ amount: '32.2', units: '14', unitLabel: '盒' })]);
  });

  it('不列待定、未计入或格式不对的行，旧 components 格式优先', () => {
    expect(parsePricingSnapshotComponents({ schemaVersion: 2, lines: [
      quoteLine({ code: 'FULL_SETUP', label: '待定', amount: null, status: 'PENDING_AMOUNT', basis: {} }),
      quoteLine({ code: 'BAGGING', label: '人工款式', amount: '5.00', status: 'EXCLUDED_MANUAL', includedInKnownTotal: false, basis: {} }),
      null,
      quoteLine({ code: 'X', label: '金额非法', amount: 'Infinity', basis: {} }),
      quoteLine({ code: 'X', label: '依据缺失', amount: '1.00', basis: 'bad' }),
    ] })).toEqual([expect.objectContaining({ name: '依据缺失', rate: null, units: null })]);
    expect(parsePricingSnapshotComponents({ schemaVersion: 2, line: 'bad' })).toEqual([]);
    expect(parsePricingSnapshotComponents({ schemaVersion: 3, lines: ITEM_SNAPSHOT_V2.lines })).toEqual([]);
    expect(parsePricingSnapshotComponents({ ...ITEM_SNAPSHOT_V2, components: [{ name: '旧分项', amount: '1.00' }] }))
      .toEqual([expect.objectContaining({ name: '旧分项' })]);
  });
});
