import { describe, it, expect } from 'vitest';
import {
  formatDateInputShanghai,
  formatDateTimeLocalShanghai,
  formatDateShanghai,
  formatDateTimeShanghai,
  formatLocalDateTime,
  formatYmd,
} from '../dates';

// UTC 2026-07-08 20:30 = 上海 2026-07-09 04:30 —— 跨日样本，
// 锁定"按上海时区而非服务器本地/UTC"的口径。
const CROSS_DAY = new Date('2026-07-08T20:30:00Z');

describe('formatDateShanghai', () => {
  it('YYYY/MM/DD，按 Asia/Shanghai 日界', () => {
    expect(formatDateShanghai(CROSS_DAY)).toBe('2026/07/09');
  });

  it('null/undefined → 默认占位符 —，可自定义', () => {
    expect(formatDateShanghai(null)).toBe('—');
    expect(formatDateShanghai(undefined)).toBe('—');
    expect(formatDateShanghai(null, '-')).toBe('-');
  });
});

describe('formatDateTimeShanghai', () => {
  it('YYYY/MM/DD HH:mm 24 小时制，按 Asia/Shanghai', () => {
    expect(formatDateTimeShanghai(CROSS_DAY)).toBe('2026/07/09 04:30');
  });

  it('null → 占位符', () => {
    expect(formatDateTimeShanghai(null)).toBe('—');
  });
});

describe('formatDateInputShanghai', () => {
  it('returns the Shanghai calendar date for an HTML date input', () => {
    expect(formatDateInputShanghai(CROSS_DAY)).toBe('2026-07-09');
    expect(formatDateInputShanghai(null)).toBe('');
  });

  it('keeps the calendar day of a UTC-midnight @db.Date value', () => {
    // Prisma @db.Date 与 promisedDate 都存日历日的 UTC 零点；上海为同日 08:00，
    // 所以替换 toISOString().slice(0, 10) 后键值与显示都不变。
    expect(formatDateInputShanghai(new Date('2026-07-09T00:00:00Z'))).toBe('2026-07-09');
    expect(formatDateShanghai(new Date('2026-07-09T00:00:00Z'))).toBe('2026/07/09');
  });
});

describe('formatDateTimeLocalShanghai', () => {
  it('formats the Shanghai wall clock for datetime-local inputs', () => {
    expect(formatDateTimeLocalShanghai(CROSS_DAY)).toBe('2026-07-09T04:30');
  });

  it('keeps midnight as hour 00 instead of rolling to 24', () => {
    expect(
      formatDateTimeLocalShanghai(new Date('2026-07-08T16:00:00.000Z')),
    ).toBe('2026-07-09T00:00');
  });
});

describe('formatYmd / formatLocalDateTime', () => {
  it('横线日期转斜杠，空值用占位符，其它形状原样返回', () => {
    expect(formatYmd('2026-07-09')).toBe('2026/07/09');
    expect(formatYmd('', '今天')).toBe('今天');
    expect(formatYmd(null)).toBe('—');
    expect(formatYmd('2026-07')).toBe('2026-07');
  });

  it('datetime-local 值按界面口径展示，不做时区换算', () => {
    expect(formatLocalDateTime('2026-07-09T04:30')).toBe('2026/07/09 04:30');
    expect(formatLocalDateTime('')).toBe('');
  });
});
