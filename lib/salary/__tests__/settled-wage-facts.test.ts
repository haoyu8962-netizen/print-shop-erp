import { describe, expect, it } from 'vitest';
import { frozenWageFacts, settledWageFacts } from '../settled-wage-facts';

const firstDay = new Date('2026-11-14T00:00:00Z');
const nextDay = new Date('2026-11-15T00:00:00Z');
const completedAt = new Date('2026-11-15T08:00:00Z');
const wage = { id: 'wage', workDate: firstDay, snapshot: {} as unknown, job: { workDate: firstDay as Date | null, completedQty: '500' as string | null, completedAt: completedAt as Date | null } };
const reregistered = { workDate: nextDay, completedQty: '1000', completedAt };

describe('已结算提成的生产登记', () => {
  it('锁定时保存的登记不随任务变化', () => {
    const snapshot = { productionWages: [{ id: 'wage', amount: '85', ...frozenWageFacts(wage) }] };
    expect(settledWageFacts(snapshot, { ...wage, job: reregistered })).toEqual({ corrected: false, completedQty: '500', completedAt });
  });
  it('早期结算没有保存登记：更正过的提成不显示后来的数量', () => {
    const legacy = { productionWages: [{ id: 'wage', amount: '0' }] };
    const corrected = { ...wage, snapshot: { correction: { notActuallyProduced: true } } };
    for (const job of [reregistered, wage.job]) expect(settledWageFacts(legacy, { ...corrected, job })).toEqual({ corrected: true, completedQty: null, completedAt: null });
  });
  it('早期结算没有保存登记：只采用同一天的登记', () => {
    for (const snapshot of [null, {}, { productionWages: [{ id: 'other' }] }]) {
      expect(settledWageFacts(snapshot, wage)).toEqual({ corrected: false, completedQty: '500', completedAt });
      expect(settledWageFacts(snapshot, { ...wage, job: reregistered })).toEqual({ corrected: false, completedQty: null, completedAt: null });
    }
  });
});
