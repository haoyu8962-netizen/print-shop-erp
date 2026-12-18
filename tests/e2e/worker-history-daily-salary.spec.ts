import { expect, test, type Browser } from '@playwright/test';
import { prepareScanProduction } from './_assigned-production';
import { E2E_PASSWORD, login, withDb } from './_helpers';

type Legacy = { workerId: string; salaryId: string; taskId: string; orderNo: string; currentOrderId: string; currentOrderNo: string };

/** 现任打包工与开机师傅各有一天只含旧生产任务的历史日薪；开机师傅另有一笔仍在新流程中的工单也记在这天。 */
function prepareLegacyDailySalaries(): { packer: Legacy; machine: Legacy } {
  return prepareScanProduction(`
    const craft = await db.craft.findUniqueOrThrow({ where: { code: 'FLAT_FOIL_PARTIAL' } });
    const style = [{ foilColors: ['亚金'], quantity: 1000, mode: 'SINGLE_STYLE', unitsPerPackage: 1 }];
    const prepare = async (worker, day) => {
      const legacy = await facts.confirmedOrder([['亚金']]);
      await db.order.update({ where: { id: legacy.id }, data: { status: 'COMPLETED' } });
      const item = legacy.items[0];
      const task = await db.productionTask.create({ data: { orderItemId: item.id, craftId: craft.id, workerId: worker.id, workerType: 'MACHINE', machineType: 'HAND_PRESS', status: 'COMPLETED',
        plannedQty: 1000, completedQty: 1000, pieceworkAmount: '35', completedAt: new Date(day + 'T10:00:00+08:00') } });
      const current = await facts.releasedScanOrder(style);
      const currentItem = await db.orderItem.findFirstOrThrow({ where: { orderId: current.orderId } });
      const currentTask = await db.productionTask.create({ data: { orderItemId: currentItem.id, craftId: craft.id, workerId: worker.id, workerType: 'MACHINE', machineType: 'HAND_PRESS', status: 'COMPLETED',
        plannedQty: 1000, completedQty: 1000, pieceworkAmount: '35', completedAt: new Date(day + 'T11:00:00+08:00') } });
      const row = (t, orderId, orderNo, itemId, at) => ({ productionTaskId: t.id, orderId, orderNo, orderItemId: itemId, orderItemName: '验收款1', craftId: craft.id, craftName: craft.name, machineType: 'HAND_PRESS',
        completedQty: 1000, defectQty: 0, reworkQty: 0, boardCount: 1, pressCount: 1000, pieceworkAmount: '35', salaryRuleSnapshot: {}, completedAt: new Date(day + at) });
      const salary = await db.dailyWorkerSalary.create({ data: { workerId: worker.id, date: new Date(day + 'T00:00:00Z'), machineType: 'HAND_PRESS', baseSalary: '50', totalPieceworkAmount: '70', actualSalary: '70',
        taskCount: 2, orderCount: 2, salaryRuleSnapshot: {}, items: { create: [row(task, legacy.id, legacy.orderNo, item.id, 'T10:00:00+08:00'), row(currentTask, current.orderId, current.orderNo, currentItem.id, 'T11:00:00+08:00')] } } });
      return { workerId: worker.id, salaryId: salary.id, taskId: task.id, orderNo: legacy.orderNo, currentOrderId: current.orderId, currentOrderNo: current.orderNo };
    };
    const packer = await facts.newPacker('改做打包的师傅');
    const machine = await facts.newWorker('开机师傅');
    return { packer: await prepare(packer, '2026-08-21'), machine: await prepare(machine, '2026-08-22') };`);
}

async function signIn(browser: Browser, workerId: string, from: string) {
  await withDb(db => db.query(`UPDATE "User" SET password = (SELECT password FROM "User" WHERE username = 'e2e-worker-hand') WHERE id = $1`, [workerId]));
  const context = await browser.newContext();
  const page = await context.newPage();
  const errors: string[] = [];
  page.on('pageerror', error => errors.push(error.message));
  await login(page, { username: workerId, password: E2E_PASSWORD, from });
  return { context, page, errors };
}

test('从历史日薪的旧任务返回时，打包工和开机师傅都回到历史日薪档案', async ({ browser }) => {
  test.setTimeout(180_000);
  const data = prepareLegacyDailySalaries();
  for (const worker of [data.packer, data.machine]) {
    const { context, page, errors } = await signIn(browser, worker.workerId, `/worker/salary/${worker.salaryId}`);
    await page.getByRole('link', { name: '查看任务 / 提出计件异议' }).first().click();
    await page.waitForURL(new RegExp(`/worker/tasks/${worker.taskId}$`));
    await expect(page.getByText('历史任务')).toBeVisible();
    await page.getByRole('link', { name: '返回历史日薪档案' }).click();
    await page.waitForURL(/\/worker\/salary\?view=history[^/]*$/);
    await expect(page.getByRole('navigation', { name: '历史工资类型' }).getByRole('link', { name: '历史日薪' })).toHaveAttribute('aria-current', 'page');
    expect(errors).toEqual([]);
    await context.close();
  }
});
