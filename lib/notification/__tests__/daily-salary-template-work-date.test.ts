import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

import { renderTemplate } from '../render';

const seed = readFileSync(join(process.cwd(), 'prisma/seed.ts'), 'utf8');

function seededDailySalaryTemplate(): string {
  const match = seed.match(
    /eventType: 'DAILY_WORKER_SALARY',\s*messageTemplate:\s*'([^']*)'/u,
  );
  if (!match) throw new Error('seed 中找不到师傅日薪汇总的默认模板');
  return match[1].replaceAll('\\n', '\n');
}

// 日结默认结算前一天，也可补算更早的工作日；默认消息必须写明是哪一天的工资。
describe('师傅日薪汇总默认模板', () => {
  it('补算历史工作日时消息写明工作日期，不称作今日', () => {
    const content = renderTemplate(seededDailySalaryTemplate(), {
      date: '2026-11-23',
      workerCount: 1,
      totalAmount: '100.00',
    });

    expect(content).toContain('2026-11-23');
    expect(content).not.toContain('今日');
    expect(content).toContain('师傅数：1');
    expect(content).toContain('总金额：¥100.00');
  });
});
