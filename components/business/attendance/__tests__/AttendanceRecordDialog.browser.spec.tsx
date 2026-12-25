import { flushSync } from 'react-dom';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import '@/app/globals.css';
import { WorkerType } from '@/generated/prisma/enums';

const mocks = vi.hoisted(() => ({ record: vi.fn() }));
vi.mock('@/actions/foreman-attendance', () => ({ recordAttendanceAction: mocks.record }));
import { AttendanceRecordDialog } from '../AttendanceRecordDialog';

let host: HTMLElement; let root: Root;
beforeEach(() => { vi.resetAllMocks(); host = document.createElement('main'); document.body.append(host); root = createRoot(host); });
afterEach(() => { flushSync(() => root.unmount()); host.remove(); });

const date = '2026-09-10';
function renderFor(workerId: string, workerName: string, existing: { normalHours: string; remark: string }) {
  // 与考勤页同形：同一月份、同一日期位置，只换员工（next/form 软导航后的复用场景）。
  flushSync(() => root.render(
    <AttendanceRecordDialog
      workerId={workerId}
      workerName={workerName}
      workerType={WorkerType.PACKER}
      date={date}
      existing={{ ...existing, otHours: '0', workUnits: '1', leaveUnits: '0', leaveType: null }}
    />,
  ));
}

it('同月切换员工后，面板初值来自新员工，保存用新员工的 workerId 与数值', async () => {
  mocks.record.mockResolvedValue({ status: 'success' });
  renderFor('worker-a', '员工甲', { normalHours: '8', remark: '甲的备注' });
  const remark = page.getByRole('textbox', { name: '备注', exact: true });
  const normal = page.getByRole('spinbutton', { name: '正常工时', exact: true });
  await expect.element(remark).toHaveValue('甲的备注');
  // 在 A 的面板里改了但没保存。
  await remark.fill('甲未保存的改动');
  await normal.fill('3');

  renderFor('worker-b', '员工乙', { normalHours: '6.5', remark: '乙的备注' });
  await expect.element(page.getByText(`员工乙 · ${date.replaceAll("-", "/")}`)).toBeVisible();
  await expect.element(remark).toHaveValue('乙的备注');
  await expect.element(normal).toHaveValue(6.5);

  await page.getByRole('button', { name: '保存', exact: true }).click();
  await vi.waitFor(() => expect(mocks.record).toHaveBeenCalledTimes(1));
  expect(mocks.record.mock.calls[0]![1]).toMatchObject({
    workerId: 'worker-b',
    date,
    normalHours: '6.5',
    remark: '乙的备注',
  });
});

function renderWithQuickFill() {
  flushSync(() => root.render(
    <AttendanceRecordDialog
      workerId="worker-a"
      workerName="员工甲"
      workerType={WorkerType.PACKER}
      date={date}
      existing={{ normalHours: '0', otHours: '0', remark: null, workUnits: '0', leaveUnits: '1', leaveType: '请假' }}
      quickFill={{ normalHours: 8, otStartHour: '17:30' }}
    />,
  ));
}

it('保存等待期间所有录入入口都不可用，收到回执时面板与已提交内容一致', async () => {
  let finish: (value: { status: 'success' }) => void = () => {};
  mocks.record.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
  renderWithQuickFill();
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await expect.element(page.getByRole('button', { name: '正在保存…' })).toBeDisabled();
  await expect.element(page.getByRole('button', { name: /快速填/ })).toBeDisabled();
  await expect.element(page.getByRole('combobox', { name: '实际上班', exact: true })).toBeDisabled();
  await expect.element(page.getByRole('combobox', { name: '请假', exact: true })).toBeDisabled();
  await expect.element(page.getByRole('spinbutton', { name: '正常工时', exact: true })).toBeDisabled();
  await expect.element(page.getByRole('textbox', { name: '备注', exact: true })).toBeDisabled();
  finish({ status: 'success' });
  await expect.element(page.getByRole('status')).toHaveTextContent(`已保存 ${date.replaceAll('-', '/')} 的考勤`);
  expect(mocks.record.mock.calls[0]![1]).toMatchObject({ workUnits: '0', leaveUnits: '1' });
});

it('请假改成 0 天后清空请假类型，重新选择请假时不带回', async () => {
  mocks.record.mockResolvedValue({ status: 'success' });
  renderWithQuickFill();
  const leave = page.getByRole('combobox', { name: '请假', exact: true });
  const leaveType = page.getByRole('textbox', { name: '请假类型', exact: true });
  await expect.element(leaveType).toHaveValue('请假');
  await leave.selectOptions('0.5');
  await expect.element(leaveType).toHaveValue('请假');
  await leave.selectOptions('0');
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await vi.waitFor(() => expect(mocks.record).toHaveBeenCalledTimes(1));
  expect(mocks.record.mock.calls[0]![1]).toMatchObject({ leaveUnits: '0', leaveType: null });
  await expect.element(leave).toBeEnabled();
  await leave.selectOptions('0.5');
  await expect.element(leaveType).toHaveValue('');
});

it('保存成功后继续修改，旧的已保存提示随即消失', async () => {
  mocks.record.mockResolvedValue({ status: 'success' });
  renderWithQuickFill();
  await page.getByRole('button', { name: '保存', exact: true }).click();
  await expect.element(page.getByRole('status')).toBeVisible();
  await page.getByRole('button', { name: /快速填/ }).click();
  await expect.element(page.getByRole('status')).not.toBeInTheDocument();
});
