import { describe, expect, it } from 'vitest';
import { unknownNotificationRetryUnavailableReason } from '../unknown-retry-availability';

describe('unknownNotificationRetryUnavailableReason', () => {
  it('allows resend for a durable delivery of a current event', () => {
    expect(
      unknownNotificationRetryUnavailableReason({
        deliveryKey: 'notification:ORDER_SUBMITTED:o-1',
        eventType: 'ORDER_SUBMITTED',
        hasDestinationFingerprint: true,
      }),
    ).toBeNull();
  });

  it('blocks resend when there is no durable background job', () => {
    expect(
      unknownNotificationRetryUnavailableReason({
        deliveryKey: null,
        eventType: 'ORDER_SUBMITTED',
        hasDestinationFingerprint: true,
      }),
    ).toBe('该消息缺少重发记录，无法自动重发');
  });

  it('没有保存原群信息的历史消息不能重发', () => {
    expect(
      unknownNotificationRetryUnavailableReason({
        deliveryKey: 'notification:ORDER_SUBMITTED:o-1',
        eventType: 'ORDER_SUBMITTED',
        hasDestinationFingerprint: false,
      }),
    ).toBe('该历史消息没有保存原群信息，只能确认已送达或忽略');
  });

  it.each(['CS_PERIOD_ENDING', 'CS_PERIOD_SETTLED'])(
    'blocks resend for the retired event %s',
    (eventType) => {
      expect(
        unknownNotificationRetryUnavailableReason({
          deliveryKey: `notification:${eventType}:p-1`,
          eventType,
          hasDestinationFingerprint: true,
        }),
      ).toBe('该通知事件已停用，只能确认已送达或忽略');
    },
  );
});
