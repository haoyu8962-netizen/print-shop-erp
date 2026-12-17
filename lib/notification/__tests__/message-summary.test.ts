import { describe, expect, it } from 'vitest';
import { notificationMessageSummary } from '../message-summary';

const summary = (messageContent: string, orderNo: string | null = null) =>
  notificationMessageSummary({ messageContent, orderNo });

describe('notificationMessageSummary', () => {
  it('去掉标记和工单链接，按行连接发送内容', () => {
    expect(summary('⚠️ **报工进度异常**\n工单号：GD-1\n# 烫金超出应做数量\n/orders#wo=GD-1', 'GD-1'))
      .toBe('⚠️ 报工进度异常 · 工单号：GD-1 · 烫金超出应做数量');
    expect(summary('> 物料：<font color="warning">珠光纸</font>\r\n\r\n[查看库存](https://erp.example.com/stock)\nhttps://erp.example.com/orders#wo=GD-1'))
      .toBe('物料：珠光纸 · 查看库存');
  });

  it('正文没有工单号时补上关联工单', () => {
    expect(summary('请尽快安排', 'GD-2')).toBe('工单 GD-2 · 请尽快安排');
    expect(summary('/orders#wo=GD-2', 'GD-2')).toBe('工单 GD-2');
    expect(summary('/orders?wo=GD-2', 'GD-2')).toBe('工单 GD-2');
    expect(summary('请尽快安排')).toBe('请尽快安排');
  });

  it('正文过长时截断，工单号仍然可见', () => {
    const long = `${'说明'.repeat(100)}工单号：GD-3`;
    const result = summary(long, 'GD-3');
    expect(result.startsWith('工单 GD-3 · 说明')).toBe(true);
    expect(result.endsWith('…')).toBe(true);
    expect(result.length).toBeLessThan(180);
  });
});
