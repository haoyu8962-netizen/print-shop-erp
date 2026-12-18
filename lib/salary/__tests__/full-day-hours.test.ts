import { describe, expect, it } from 'vitest';
import { recordAttendanceSchema } from '@/lib/auth/schemas';
import { fullDayNormalHours } from '../full-day-hours';

describe('fullDayNormalHours', () => {
  it.each([
    ['08:00', '12:00', '13:30', '17:30', 8],
    ['08:10', '12:00', '13:30', '17:30', 7.83],
    ['08:00', '12:00', '13:20', '17:30', 8.17],
    // 上下午分别取两位小数再相加会得到 7.66。
    ['08:10', '12:00', '13:40', '17:30', 7.67],
    ['00:00', '12:00', '12:00', '23:59', 23.98],
  ])('%s–%s、%s–%s 合计 %d 小时', (morningStart, morningEnd, afternoonStart, afternoonEnd, hours) => {
    expect(fullDayNormalHours({ morning: { start: morningStart, end: morningEnd }, afternoon: { start: afternoonStart, end: afternoonEnd } })).toBe(hours);
  });

  it('任意一分钟的全天时长都能通过考勤校验', () => {
    for (let minute = 1; minute < 60; minute += 1) {
      const normalHours = String(fullDayNormalHours({ morning: { start: '08:00', end: '12:00' }, afternoon: { start: '13:00', end: `17:${String(minute).padStart(2, '0')}` } }));
      expect(recordAttendanceSchema.safeParse({ workerId: 'worker-1', date: '2026-08-30', normalHours, otHours: '0' }).success, normalHours).toBe(true);
    }
  });
});
