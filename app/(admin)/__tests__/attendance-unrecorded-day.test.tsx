import { renderToStaticMarkup } from 'react-dom/server';
import { expect, it, vi } from 'vitest';
import { WorkerType } from '@/generated/prisma/enums';

vi.mock('@/lib/auth/permissions', () => ({ requirePermission: vi.fn().mockResolvedValue({ id: 'admin-1' }) }));
vi.mock('@/lib/salary/rules', () => ({ getActiveWorkHours: vi.fn().mockResolvedValue(null) }));
vi.mock('@/lib/attendance', async () => ({
  parseShanghaiMonth: () => ({ start: new Date('2026-12-01T00:00:00Z'), end: new Date('2026-12-04T00:00:00Z') }),
  listActiveAttendanceEmployees: vi.fn().mockResolvedValue([{ id: 'worker-1', displayName: '师傅甲', workerType: WorkerType.MACHINE }]),
  listMonthlyAttendance: vi.fn().mockResolvedValue([
    { date: new Date('2026-12-01T16:00:00Z'), workUnits: '1', leaveUnits: '0', normalHours: '0', otHours: '0', leaveType: null, remark: null },
  ]),
}));
vi.mock('@/components/business/attendance/AttendanceRecordDialog', () => ({ AttendanceRecordDialog: () => null }));
import Page from '@/app/(admin)/foreman/attendance/page';

it('漏录的日期用可见文字标出，已录的日期不标', async () => {
  const html = renderToStaticMarkup(await Page({ searchParams: Promise.resolve({ month: '2026-12' }) }));
  expect(html.match(/>未录</g)).toHaveLength(2);
  expect(html).not.toMatch(/class="[^"]*sr-only[^"]*">未录</);
  expect(html).toContain('上班 1 天');
});
