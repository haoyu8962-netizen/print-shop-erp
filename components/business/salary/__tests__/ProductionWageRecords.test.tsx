import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { SettledProductionWages } from '../ProductionWageRecords';

vi.mock('@/lib/db', () => ({ db: {} }));

const day = new Date('2026-11-27T00:00:00Z');
const wage = {
  id: 'wage-a', workerId: 'helper', amount: '12.00', workDate: day,
  corrected: false, completedQty: '100',
  job: { workerId: 'owner', label: '局部烫金', workOrderVersion: 1, orderId: 'order-a', order: { orderNo: 'GD-001', workOrderVersion: 1 } },
  entries: [{ id: 'entry-1', createdAt: day, amount: '12.00' }],
};

describe('结算提成凭据', () => {
  it('协作者可展开本人的凭据并核对工单号、生产日和提成变动', () => {
    const page = renderToStaticMarkup(<SettledProductionWages wages={[wage]} />);
    for (const text of ['<summary', 'GD-001', '2026', '提成变动', '12.00']) expect(page).toContain(text);
    expect(page).not.toContain('/worker/orders/');
  });

  it('显示结算时的数量，更正过的登记标明没有实际生产', () => {
    expect(renderToStaticMarkup(<SettledProductionWages wages={[wage]} />)).toContain('工序完工数量 100 个');
    const corrected = renderToStaticMarkup(<SettledProductionWages wages={[{ ...wage, corrected: true, completedQty: null }]} />);
    expect(corrected).toContain('该日登记已更正，没有实际生产');
    expect(corrected).not.toContain('工序完工数量');
  });

  it('当前工序负责人和管理员保留可访问的工单链接', () => {
    expect(renderToStaticMarkup(<SettledProductionWages wages={[{ ...wage, workerId: 'owner' }]} />)).toContain('/worker/orders/order-a');
    expect(renderToStaticMarkup(<SettledProductionWages wages={[wage]} admin />)).toContain('/orders/order-a');
  });
});
