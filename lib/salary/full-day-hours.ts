type TimeRange = { start: string; end: string };

const minutesOf = (time: string): number => {
  const [hours, minutes] = time.split(':').map(Number);
  return hours! * 60 + minutes!;
};

/** 标准工时段折合的全天正常工时：先合计分钟，再按考勤保存的两位小数换算。 */
export function fullDayNormalHours(rule: { morning: TimeRange; afternoon: TimeRange }): number {
  const minutes = [rule.morning, rule.afternoon].reduce((total, { start, end }) => total + minutesOf(end) - minutesOf(start), 0);
  return Math.round((minutes * 100) / 60) / 100;
}
