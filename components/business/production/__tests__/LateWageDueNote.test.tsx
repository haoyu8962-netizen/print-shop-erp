import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { LateWageDueNote } from '../LateWageDueNote';

const html = (evidence: unknown) => renderToStaticMarkup(<LateWageDueNote evidence={evidence} />);

// 原日工资已结算后补登记的三类计算口径，都须说明本笔提成与应补金额。
describe('LateWageDueNote', () => {
  it('explains the daily-minimum offset', () => {
    const out = html({ calculation: 'DAILY_MINIMUM_INCREMENT', lateCommissionAmount: '60.00', expectedAmount: '20.00' });
    expect(out).toContain('本笔提成 ¥ 60.00');
    expect(out).toContain('抵扣原日保底后，本笔应补 ¥ 20.00');
  });

  // 业主 2026-12-04 规则 2：全天请假日冻结时未发保底，补真实登记后保底才生效。
  it('explains the full-day-leave floor increment', () => {
    const out = html({ calculation: 'FULL_DAY_LEAVE_FLOOR_INCREMENT', lateCommissionAmount: '30.00', expectedAmount: '100.00', floorBefore: false, floorAfter: true });
    expect(out).toContain('本笔提成 ¥ 30.00');
    expect(out).toContain('全天请假');
    expect(out).toContain('本笔应补 ¥ 100.00');
  });

  it('explains a day without daily minimum', () => {
    const out = html({ calculation: 'NO_DAILY_MINIMUM', lateCommissionAmount: '45.00', expectedAmount: '45.00', paidAmount: '0' });
    expect(out).toContain('本笔提成 ¥ 45.00');
    expect(out).toContain('不适用日薪保底');
    expect(out).toContain('本笔应补 ¥ 45.00');
  });

  it('shows unknown amounts as pending review, never as zero', () => {
    for (const calculation of ['DAILY_MINIMUM_INCREMENT', 'FULL_DAY_LEAVE_FLOOR_INCREMENT', 'NO_DAILY_MINIMUM']) {
      const out = html({ calculation, lateCommissionAmount: null, expectedAmount: null });
      expect(out).toContain('本笔提成 待核定');
      expect(out).toContain('本笔应补 待核定');
      expect(out).not.toContain('¥ 0.00');
    }
  });

  it('still asks to verify and close a zero-yuan obligation', () => {
    for (const calculation of ['DAILY_MINIMUM_INCREMENT', 'FULL_DAY_LEAVE_FLOOR_INCREMENT', 'NO_DAILY_MINIMUM']) {
      expect(html({ calculation, lateCommissionAmount: '10.00', expectedAmount: '0.00' })).toContain('补发为 0 元时仍须核对后关闭义务');
    }
  });

  it('renders nothing for evidence without a known calculation', () => {
    expect(html(undefined)).toBe('');
    expect(html({ calculation: 'SOMETHING_ELSE' })).toBe('');
  });
});
