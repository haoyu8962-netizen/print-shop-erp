import { AgentMonthlyBillingError } from './errors';
import { isStrictYearMonth } from '../cron/schedule';

const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;

/** 时间所在的上海日历月。 */
export function agentBillPeriodOf(now: Date): string {
  return new Date(now.getTime() + SHANGHAI_OFFSET_MS)
    .toISOString()
    .slice(0, 7);
}

export function isAgentBillPeriod(value: string): boolean {
  return isStrictYearMonth(value);
}

export function assertAgentBillPeriod(value: string): void {
  if (!isAgentBillPeriod(value)) {
    throw new AgentMonthlyBillingError('账期必须是有效的 YYYY-MM');
  }
}

/** 账期对应的上海日历月是否已经结束；只有结束的月份才能生成账单。 */
export function isClosedAgentBillPeriod(
  period: string,
  now: Date = new Date(),
): boolean {
  return isAgentBillPeriod(period) && period < agentBillPeriodOf(now);
}

export function assertClosedAgentBillPeriod(
  period: string,
  now: Date = new Date(),
): void {
  assertAgentBillPeriod(period);
  if (!isClosedAgentBillPeriod(period, now)) {
    throw new AgentMonthlyBillingError('只能生成已结束的上海日历月账单');
  }
}

export function agentBillPeriodRange(period: string): {
  start: Date;
  end: Date;
} {
  assertAgentBillPeriod(period);
  const [yearText, monthText] = period.split('-');
  const year = Number(yearText);
  const monthIndex = Number(monthText) - 1;
  return {
    start: new Date(Date.UTC(year, monthIndex, 1) - SHANGHAI_OFFSET_MS),
    end: new Date(Date.UTC(year, monthIndex + 1, 1) - SHANGHAI_OFFSET_MS),
  };
}
