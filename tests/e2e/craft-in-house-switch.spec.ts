import { expect, test, type Page } from '@playwright/test';
import { prepareAssignedProduction } from './_assigned-production';
import { login, withDb } from './_helpers';

type Fixture = { craftId: string; craftName: string; orderId: string; workerId: string };

/** 已确认、尚未排单的纯彩印工单；工艺和师傅都是本用例独占的新数据。 */
function prepare(isOutsource: boolean): Fixture {
  return prepareAssignedProduction<Fixture>(`
    const suffix = facts.admin.id.slice(-18, -6);
    const worker = await facts.newWorker('彩印师傅' + suffix);
    const craft = await db.craft.create({ data: { name: '彩印转厂内' + suffix, code: 'E2E_' + suffix.toUpperCase(), isOutsource: ${isOutsource}, sortOrder: 60 } });
    const order = await db.order.create({ data: { orderNo: 'INHOUSE-' + suffix, customName: '转厂内验收' + suffix, submitterId: facts.sales.id, createdById: facts.admin.id, submitterRole: 'SALES', settlementType: 'EXTERNAL_SALES',
      status: 'CONFIRMED', pricingStatus: 'ADMIN_CONFIRMED', pricingConfirmedAt: new Date(), pricingConfirmedById: facts.admin.id, confirmedFee: '100', totalAmount: '100',
      items: { create: [{ name: '彩印款', sequence: 1, fig: 1, quantity: 1000, craft: 'PRINT', pricingRoute: 'COLOR_PRINT', productStructure: 'STANDARD_ENVELOPE', foilTechnique: 'NONE', hasLocalFoil: false, crafts: [craft.id], paperType: '铜版纸' }] } }, include: { items: true } });
    await db.orderPackagingGroup.create({ data: { orderId: order.id, sequence: 1, mode: 'UNPACKED', actualBagCount: 0, lines: { create: { orderItemId: order.items[0].id, unitsPerBag: 1 } } } });
    return { craftId: craft.id, craftName: craft.name, orderId: order.id, workerId: worker.id };
  `);
}

const readCraft = (id: string) => withDb(async db => (await db.query(
  `SELECT name, "isOutsource", "defaultWorkerType"::text AS worker, "defaultMachineType"::text AS machine, "inHouseMachineTypes"::text[] AS machines FROM "Craft" WHERE id=$1`, [id])).rows[0]);

async function publish(page: Page, data: Fixture) {
  await page.getByRole('combobox', { name: `${data.craftName} · 1000 个` }).selectOption(data.workerId);
  await page.getByRole('button', { name: '核对排单' }).click();
  await page.getByRole('button', { name: '发布排单', exact: true }).click();
  await expect(page.getByRole('status')).toContainText('已安排 1 张工单');
  expect(await withDb(async db => (await db.query('SELECT "workerId" FROM "ProductionJob" WHERE "orderId"=$1', [data.orderId])).rows))
    .toEqual([{ workerId: data.workerId }]);
}

test('外协工艺转为厂内生产必须选择生产机型，保存后新工单能安排师傅', async ({ page }) => {
  test.setTimeout(150_000);
  const data = prepare(true);
  await login(page, { from: `/owner/rules/crafts/${data.craftId}` });
  const outsource = page.getByRole('checkbox', { name: /^外协工艺/ });
  await outsource.uncheck();
  await page.getByLabel('排序', { exact: true }).fill('61');
  await page.getByRole('button', { name: '保存修改', exact: true }).click();

  await expect(page.getByRole('alert').filter({ hasText: '请选择生产机型' })).toBeVisible();
  expect(await readCraft(data.craftId)).toMatchObject({ isOutsource: true, worker: null, machines: [] });
  // 退回后已填内容保留，补选机型即可再次提交。
  await expect(outsource).not.toBeChecked();
  await expect(page.getByLabel('排序', { exact: true })).toHaveValue('61');
  await page.getByRole('checkbox', { name: '开机仔', exact: true }).check();
  await page.getByRole('button', { name: '保存修改', exact: true }).click();
  await expect.poll(() => readCraft(data.craftId)).toMatchObject({ isOutsource: false, worker: 'MACHINE', machine: 'HAND_PRESS', machines: ['HAND_PRESS'] });

  await page.goto(`/orders/production?ids=${data.orderId}`);
  await publish(page, data);
});

test('厂内工艺缺少生产机型时，排单页说明原因并能进入该工艺补选', async ({ page }) => {
  test.setTimeout(150_000);
  const data = prepare(false);
  await login(page, { from: `/orders/production?ids=${data.orderId}` });
  await expect(page.getByText(`工艺“${data.craftName}”还没有选择生产机型`)).toBeVisible();
  await expect(page.getByText('没有符合此工序的在职师傅')).toHaveCount(0);

  await page.getByRole('link', { name: '补选生产机型', exact: true }).click();
  await page.waitForURL(`**/owner/rules/crafts/${data.craftId}`);
  await page.getByRole('checkbox', { name: '风车机', exact: true }).check();
  await page.getByRole('button', { name: '保存修改', exact: true }).click();
  await expect.poll(() => readCraft(data.craftId)).toMatchObject({ worker: 'MACHINE', machines: ['WINDMILL'] });

  await page.goto(`/orders/production?ids=${data.orderId}`);
  const choice = page.getByRole('combobox', { name: `${data.craftName} · 1000 个` });
  await expect(choice).toBeVisible();
  await expect(page.getByText(`工艺“${data.craftName}”还没有选择生产机型`)).toHaveCount(0);
  await expect(choice.locator(`option[value="${data.workerId}"]`)).toHaveCount(0);

  await page.goto(`/owner/rules/crafts/${data.craftId}`);
  await page.getByRole('checkbox', { name: '开机仔', exact: true }).check();
  await page.getByRole('button', { name: '保存修改', exact: true }).click();
  await expect.poll(() => readCraft(data.craftId)).toMatchObject({ machine: 'WINDMILL', machines: ['HAND_PRESS', 'WINDMILL'] });
  await page.goto(`/orders/production?ids=${data.orderId}`);
  await publish(page, data);
});
