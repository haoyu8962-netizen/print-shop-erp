import { beforeEach, describe, expect, it, vi } from 'vitest';
import { OrderQuotedFeeCompleteness, OrderStatus, Role } from '../../../generated/prisma/enums';

const findFirst = vi.hoisted(() => vi.fn());
vi.mock('../../db', () => ({ db: { order: { findFirst } } }));

import { readOrderSubmissionResult } from '../submission-result';

const sales = { id: 'sales-1', role: Role.SALES };

describe('核对原工单的提交结果', () => {
  beforeEach(() => findFirst.mockReset());

  it.each([
    [OrderStatus.DRAFT, { state: 'draft' }],
    [OrderStatus.REJECTED, { state: 'rejected' }],
    [OrderStatus.CANCELLED, { state: 'cancelled' }],
    [OrderStatus.PENDING_FACTORY, { state: 'submitted', readyForProduction: false, quotedFeeCompleteness: 'COMPLETE' }],
    [OrderStatus.CONFIRMED, { state: 'submitted', readyForProduction: true, quotedFeeCompleteness: 'COMPLETE' }],
    [OrderStatus.SHIPPED, { state: 'submitted', readyForProduction: true, quotedFeeCompleteness: 'COMPLETE' }],
  ])('%s', async (status, expected) => {
    findFirst.mockResolvedValue({ status, quotedFeeCompleteness: OrderQuotedFeeCompleteness.COMPLETE });
    expect(await readOrderSubmissionResult('order-1', sales)).toEqual(expected);
  });

  it('销售只能核对自己的工单，管理员不受限制', async () => {
    findFirst.mockResolvedValue(null);
    expect(await readOrderSubmissionResult('order-1', sales)).toEqual({ state: 'missing' });
    expect(findFirst.mock.calls[0][0].where).toEqual({ id: 'order-1', submitterId: 'sales-1' });
    await readOrderSubmissionResult('order-1', { id: 'admin-1', role: Role.ADMIN });
    expect(findFirst.mock.calls[1][0].where).toEqual({ id: 'order-1' });
  });
});
