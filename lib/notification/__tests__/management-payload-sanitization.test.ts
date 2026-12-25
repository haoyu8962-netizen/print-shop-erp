import { describe, expect, it } from 'vitest';
import { sanitizeNotificationPayload } from '../events';
import { orderSubmittedSummary } from '../order-submitted-summary';

describe('management notification payload sanitization', () => {
  it('reduces a legacy new-order payload to order number, safe summary and order link', () => {
    const result = sanitizeNotificationPayload('ORDER_SUBMITTED', {
      orderId: 'order-1',
      orderNo: 'GD 260902/001',
      submitterName: '张三',
      customerRef: '秘密客户',
      totalAmount: '9999.00',
      urgentMark: '🚨 急单',
      summary: '客户和金额都不应持久化',
      deepLink: '/wrong-link',
    });

    expect(result).toEqual({
      orderId: 'order-1',
      orderNo: 'GD 260902/001',
      summary: '工单已提交，请打开工单查看当前进度',
      deepLink: '/orders?wo=GD%20260902%2F001',
    });
  });

  it.each([
    ['order', 'PACKING', '新工单已提交，待发货'],
    ['order', 'RELEASED', '新工单已提交，已进入履约'],
    ['order', 'CONFIRMED', '新工单已提交，待安排生产'],
    ['order', 'PENDING_FACTORY', '新工单已提交，待处理资料或费用'],
    ['order', 'SUBMITTED', '新工单已提交，待处理资料或费用'],
    ['rework', 'PACKING', '重做工单已提交，待发货'],
    ['rework', 'COMPLETED', '重做工单已提交，待发货'],
    ['rework', 'RELEASED', '重做工单已提交，已下发生产'],
    ['rework', 'SCHEDULING', '重做工单已提交，已下发生产'],
    ['rework', 'CONFIRMED', '重做工单已提交，待安排生产'],
    ['rework', 'SUBMITTED', '重做工单已提交，待处理资料或费用'],
    ['order', 'CANCELLED', '工单已提交，请打开工单查看当前进度'],
  ] as const)('%s 提交后为 %s 时，入队与投递两次清理后摘要仍为「%s」', (kind, status, expected) => {
    const queued = sanitizeNotificationPayload('ORDER_SUBMITTED', {
      orderId: 'order-1',
      orderNo: 'GD-1',
      submitterName: '张三',
      urgentMark: '',
      summary: orderSubmittedSummary(kind, status),
    });

    expect(sanitizeNotificationPayload('ORDER_SUBMITTED', queued).summary).toBe(expected);
  });

  it.each([undefined, '新工单已提交，待工厂确认'])(
    '升级前入队的载荷（摘要 %s）没有可信状态，改用中性提示',
    (summary) => {
      expect(sanitizeNotificationPayload('ORDER_SUBMITTED', {
        orderId: 'order-1',
        orderNo: 'GD-1',
        submitterName: '张三',
        urgentMark: '',
        summary,
      }).summary).toBe('工单已提交，请打开工单查看当前进度');
    },
  );

  it.each([
    'ORDER_CHANGE_REQUESTED',
    'PRODUCTION_PROGRESS_ANOMALY',
    'PRODUCTION_STAGNANT',
    'PENDING_FACTORY_BACKLOG',
  ] as const)('drops extra fields before persisting %s', (event) => {
    const result = sanitizeNotificationPayload(event, {
      orderId: 'order-1',
      orderNo: 'GD-260902-001',
      summary: '只保留业务摘要',
      deepLink: '/wrong-link',
      totalAmount: '9999.00',
      customerPhone: '13800000000',
    } as never) as unknown as Record<string, unknown>;

    expect(Object.keys(result).sort()).toEqual([
      'deepLink',
      'orderId',
      'orderNo',
      'summary',
    ]);
    expect(result.deepLink).toBe('/orders?wo=GD-260902-001');
    expect(result).not.toHaveProperty('totalAmount');
    expect(result).not.toHaveProperty('customerPhone');
  });
});
