import { describe, expect, it } from 'vitest';
import { blankPaperPricingIssues, blankPriceIdentity, blankPriceIdentityFromCondition, blankPriceTriggerCondition } from '../blank-price-identity';
import { BLANK_SPECIFICATIONS } from '../blank-paper';

describe('blank price identity', () => {
  it.each(BLANK_SPECIFICATIONS)('规则、规格目录和选择键同源：$key', (spec) => {
    const identity = blankPriceIdentity({ paperType: ' 红 卡 ', paperWeightGsm: 180, specification: spec.specification });
    expect(identity).toMatchObject({ paperType: '红卡', paperWeightGsm: 180, specificationKey: spec.key, specification: spec.label });
    expect(blankPriceIdentityFromCondition(blankPriceTriggerCondition(identity!))).toEqual(identity);
    expect(blankPriceIdentity({ paperType: '180克红卡', specification: spec.label })).toEqual(identity);
  });
  it('拒绝没有克重、互相矛盾、非标准及多值身份', () => {
    for (const input of [
      { paperType: '红卡', specification: '中号封' },
      { paperType: '180g红卡', paperWeightGsm: 160, specification: '中号封' },
      { paperType: '180g红卡', specification: '自定义' },
      { paperType: '180g红卡/珠光', specification: '中号封' },
    ]) expect(blankPriceIdentity(input)).toBeNull();
  });
  it('逐张说明不能录价的原因，普通纸张不受影响', () => {
    const papers = [
      { id: 'normal', name: '160g红卡', specification: '160g' },
      { id: 'slash', name: '160g云纹A/B', specification: '160g' },
      { id: 'full-width', name: '160g冰白／珠光', specification: '160g' },
      { id: 'incomplete', name: '触感纸', specification: null },
      { id: 'heavy', name: '2500g纸板', specification: '2500g' },
      { id: 'first', name: '纸×', specification: '200g' },
      { id: 'second', name: '200g纸X', specification: null },
    ];
    const issues = blankPaperPricingIssues(papers);
    expect(Object.fromEntries(issues)).toEqual({
      normal: null,
      slash: '纸张名称含斜线或竖线，不能单独定价',
      'full-width': '纸张名称含斜线或竖线，不能单独定价',
      incomplete: '纸张名称或克重不完整',
      heavy: '纸张克重超过 2000g，不能定价',
      first: '同名同克重纸张重复',
      second: '同名同克重纸张重复',
    });
    for (const paper of papers) {
      if (issues.get(paper.id) !== null) continue;
      expect(blankPriceIdentity({ paperType: paper.name, specification: '中号封' })).not.toBeNull();
    }
  });
  it('不从重复或额外身份条件猜选第一条', () => {
    const condition = { schemaVersion: 1, target: 'ITEM', pricingRoutes: ['STOCK_BLANK'], paperTypes: ['180g红卡'], specifications: ['中号封'] };
    expect(blankPriceIdentityFromCondition({ ...condition, paperTypes: ['180g红卡', '180g红卡'] })).toBeNull();
    expect(blankPriceIdentityFromCondition({ ...condition, pricingRoutes: ['STOCK_BLANK', 'CUSTOM_FOIL'] })).toBeNull();
    expect(blankPriceIdentityFromCondition({ ...condition, specifications: ['中号封', '大号封'] })).toBeNull();
  });
});
