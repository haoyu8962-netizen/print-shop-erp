import { expect, test, type Page } from '@playwright/test';
import { E2E_PASSWORD, E2E_USERS, login, withDb } from './_helpers';
import { resetPriceDrafts } from './_price-drafts';
import { expectA11yGate, expectViewportGate } from '../visual/ui-gates';

const EDIT_ROUTE = '/owner/rules/customer-pricing?section=ship&purpose=logistics';
const HIGH_RISK = '我已逐条核对高风险变更，确认按当前新规则发布';
const CONFLICT = '草稿已被其他管理员修改，请刷新后重试';

async function saveDraftPrice(page: Page, label: RegExp, amount: string) {
  await page.goto(EDIT_ROUTE);
  const price = page.getByRole('spinbutton', { name: label }).first();
  const save = page.getByRole('button', { name: '保存调价草稿', exact: true });
  // 页面可交互之前填写的内容不会启用保存按钮，清空后重新填写。
  await expect(async () => {
    await price.fill('');
    await price.fill(amount);
    await expect(save).toBeEnabled({ timeout: 1_000 });
  }).toPass();
  await save.click();
  await expect(page.getByText('调价草稿已保存。', { exact: true })).toBeVisible();
}

const publishForm = (page: Page) => page.getByRole('form', { name: '发布价目草稿' });

async function fillPublishForm(page: Page, effectiveFrom: string, note: string) {
  const form = publishForm(page);
  await form.getByRole('checkbox', { name: HIGH_RISK }).check();
  await form.getByText('预约生效或补充发布说明（可选）', { exact: true }).click();
  await form.getByLabel('预约生效时间（上海时间）').fill(effectiveFrom);
  await form.getByLabel('补充发布说明（可选）').fill(note);
}

async function expectUnconfirmed(page: Page) {
  const form = publishForm(page);
  await expect(form.getByRole('checkbox', { name: HIGH_RISK })).not.toBeChecked();
  await expect(form.getByLabel('预约生效时间（上海时间）')).toHaveValue('');
  await expect(form.getByLabel('补充发布说明（可选）')).toHaveValue('');
  await expect(form.getByRole('button', { name: '确认并立即发布', exact: true })).toBeDisabled();
}

async function storedBook(id: string) {
  return withDb(async (client) => {
    const { rows } = await client.query<{
      isActive: boolean; scheduled: boolean; publishNote: string | null; bagFee: string | null;
    }>(`SELECT book."isActive", book."isActive" AND book."effectiveFrom" > now() AT TIME ZONE 'UTC' AS scheduled,
          book.notes->'workflow'->>'publishNote' AS "publishNote",
          (SELECT trim_scale(rule.amount)::text FROM "CustomerPriceRule" rule
            WHERE rule."priceBookId" = book.id AND rule.code = 'PACKAGING_SINGLE_STYLE_PER_BAG') AS "bagFee"
        FROM "CustomerPriceBook" book WHERE book.id = $1`, [id]);
    return rows[0];
  });
}

test.describe('价目草稿发布前的确认', () => {
  let errors: string[];

  test.beforeEach(({ page }) => {
    test.setTimeout(180_000);
    errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
  });
  test.afterEach(async () => {
    await resetPriceDrafts(false);
    expect(errors).toEqual([]);
  });

  test('切换到另一份草稿后，高风险确认、预约时间和说明都要重新填写', async ({ page }) => {
    const drafts = await resetPriceDrafts(true);
    await login(page, { from: EDIT_ROUTE, username: E2E_USERS.owner!.username, password: E2E_PASSWORD });
    await saveDraftPrice(page, /^单款入袋/, '0.2');
    await saveDraftPrice(page, /首重费用/, '6.6');

    await page.goto(`/owner/rules/price-versions?draft=${drafts.PROCESSING}`);
    await fillPublishForm(page, '2090-02-10T09:00', '加工费按新价执行');
    await expect(publishForm(page).getByRole('button', { name: '确认预约发布', exact: true })).toBeEnabled();

    await page.getByRole('navigation', { name: '价格用途' }).getByRole('link', { name: /^物流费/ }).click();
    await expect(page.getByRole('heading', { name: '物流费调价草稿', exact: true })).toBeVisible();
    await expectUnconfirmed(page);

    await fillPublishForm(page, '2090-03-10T09:00', '物流费按新价执行');
    await publishForm(page).getByRole('button', { name: '确认预约发布', exact: true }).click();
    await expect.poll(async () => (await storedBook(drafts.LOGISTICS))?.scheduled).toBe(true);
    expect((await storedBook(drafts.LOGISTICS))?.publishNote).toBe('物流费按新价执行');
    expect((await storedBook(drafts.PROCESSING))?.isActive).toBe(false);
  });

  test('首重上调、续重下调时，涨跌区间同时反映两项', async ({ page }) => {
    const drafts = await resetPriceDrafts(true);
    const zoneFees = () => withDb(async (client) => (await client.query<{ first: string; increment: string }>(
      `SELECT trim_scale(amount)::text AS first, trim_scale("incrementAmount")::text AS increment
        FROM "CustomerPriceRule" WHERE "priceBookId" = $1 AND code = 'ZTO_GUANGDONG'`, [drafts.LOGISTICS],
    )).rows[0]);
    expect(await zoneFees()).toEqual({ first: '2.8', increment: '1.5' });
    await login(page, { from: EDIT_ROUTE, username: E2E_USERS.owner!.username, password: E2E_PASSWORD });
    await page.goto(EDIT_ROUTE);
    const row = page.getByRole('row').filter({ hasText: '广东' });
    const firstFee = row.getByRole('spinbutton', { name: /首重费用/ });
    const incrementFee = row.getByRole('spinbutton', { name: /续重费用/ });
    const save = page.getByRole('button', { name: '保存调价草稿', exact: true });
    await expect(async () => {
      await firstFee.fill('');
      await firstFee.fill('3.5');
      await expect(save).toBeEnabled({ timeout: 1_000 });
    }).toPass();
    await incrementFee.fill('1.2');
    await save.click();
    await expect(page.getByText('调价草稿已保存。', { exact: true })).toBeVisible();
    expect(await zoneFees()).toEqual({ first: '3.5', increment: '1.2' });

    await page.goto(`/owner/rules/price-versions?draft=${drafts.LOGISTICS}`);
    await expect(page.getByRole('table', { name: '草稿价格变更明细' })).toContainText('多个金额涨跌不同');
    await expect(page.getByText('-20% 〜 +25%', { exact: true })).toBeVisible();
  });

  test('上一版改期生效后发起新的调价，草稿不显示上一版的改期原因', async ({ page }) => {
    const drafts = await resetPriceDrafts(true);
    const source = await withDb(async (client) => (await client.query<{ id: string }>(
      `SELECT notes #>> '{workflow,basedOn,id}' AS id FROM "CustomerPriceBook" WHERE id = $1`, [drafts.LOGISTICS],
    )).rows[0]!.id);
    const history = page.getByRole('region', { name: '物流费', exact: true });
    const versionsRoute = '/owner/rules/price-versions?purpose=logistics';
    await login(page, { from: EDIT_ROUTE, username: E2E_USERS.owner!.username, password: E2E_PASSWORD });
    await saveDraftPrice(page, /首重费用/, '6.6');
    try {
      await page.goto(`/owner/rules/price-versions?draft=${drafts.LOGISTICS}`);
      await fillPublishForm(page, '2090-03-10T09:00', '物流费按新价执行');
      await publishForm(page).getByRole('button', { name: '确认预约发布', exact: true }).click();
      await expect.poll(async () => (await storedBook(drafts.LOGISTICS))?.scheduled).toBe(true);

      await page.goto(versionsRoute);
      const confirm = page.getByRole('alertdialog');
      await expect(async () => {
        if (await confirm.isVisible()) await page.keyboard.press('Escape');
        // 页面可交互之前填写的时间不会被采用，清空后重新填写。
        await history.getByLabel('新生效时间（上海时间）').fill('');
        await history.getByLabel('新生效时间（上海时间）').fill('2090-04-10T09:00');
        await history.getByRole('button', { name: '调整生效时间', exact: true }).click();
        await expect(confirm).toContainText('2090/04/10 09:00', { timeout: 1_000 });
      }).toPass();
      await confirm.getByRole('textbox', { name: /改期原因/ }).fill('等待快递公司确认');
      await confirm.getByRole('button', { name: '确认改期', exact: true }).click();
      await expect(history.getByText('最近改期原因', { exact: true })).toBeVisible();
      await expect(history.getByText(/等待快递公司确认/)).toBeVisible();

      // 相当于等到预约时间到达，这一版成为在用价格。
      await withDb(async (client) => {
        await client.query(`WITH boundary AS (SELECT (now() AT TIME ZONE 'UTC')::timestamp(3) - interval '1 second' AS at),
            closed AS (UPDATE "CustomerPriceBook" SET "isActive" = false WHERE id = $1)
          UPDATE "CustomerPriceBook" SET "effectiveTo" = boundary.at FROM boundary WHERE id = $2`, [drafts.LOGISTICS, source]);
        await client.query(`UPDATE "CustomerPriceBook" SET "isActive" = true,
            "effectiveFrom" = (SELECT "effectiveTo" FROM "CustomerPriceBook" WHERE id = $2) WHERE id = $1`, [drafts.LOGISTICS, source]);
      });
      await page.goto(versionsRoute);
      await expect(history.getByText(/等待快递公司确认/)).toHaveCount(1);
      await history.getByRole('textbox', { name: /调价原因/ }).fill('下一次调价');
      await history.getByRole('button', { name: '开始调价', exact: true }).click();
      const nextDrafts = () => withDb(async (client) => (await client.query<{ control: unknown }>(
        `SELECT notes->'scheduleControl' AS control FROM "CustomerPriceBook"
          WHERE notes #>> '{workflow,basedOn,id}' = $1 AND notes #>> '{workflow,status}' = 'DRAFT'`, [drafts.LOGISTICS],
      )).rows);
      await expect.poll(async () => (await nextDrafts()).length).toBe(1);

      await page.goto(versionsRoute);
      const draftEntry = history.getByRole('listitem').filter({ hasText: '下一次调价' });
      await expect(draftEntry.getByRole('link', { name: '准备发布', exact: true })).toBeVisible();
      await expect(draftEntry.getByText('最近改期原因', { exact: true })).toHaveCount(0);
      await expect(history.getByText(/等待快递公司确认/)).toHaveCount(1);
      expect(await nextDrafts()).toEqual([{ control: null }]);
    } finally {
      await withDb(async (client) => {
        await client.query(`UPDATE "CustomerPriceBook" SET "isActive" = false WHERE id = $1`, [drafts.LOGISTICS]);
        await client.query(`UPDATE "CustomerPriceBook" SET "effectiveTo" = NULL WHERE id = $1`, [source]);
      });
    }
  });

  test('取消和改期计划的原因至少两个字，提交被拒后重新打开仍保留原因', async ({ page }) => {
    const drafts = await resetPriceDrafts(true);
    const history = page.getByRole('region', { name: '物流费', exact: true });
    const confirm = page.getByRole('alertdialog');
    await login(page, { from: EDIT_ROUTE, username: E2E_USERS.owner!.username, password: E2E_PASSWORD });
    await saveDraftPrice(page, /首重费用/, '6.6');
    await page.goto(`/owner/rules/price-versions?draft=${drafts.LOGISTICS}`);
    await fillPublishForm(page, '2090-03-10T09:00', '物流费按新价执行');
    await publishForm(page).getByRole('button', { name: '确认预约发布', exact: true }).click();
    await expect.poll(async () => (await storedBook(drafts.LOGISTICS))?.scheduled).toBe(true);
    await page.goto('/owner/rules/price-versions?purpose=logistics');

    // 改期：单字原因不能确认；时间不合法被拒后，重新打开仍是原来的原因。
    const openReschedule = async (time: string) => {
      await expect(async () => {
        if (await confirm.isVisible()) await page.keyboard.press('Escape');
        await history.getByLabel('新生效时间（上海时间）').fill('');
        await history.getByLabel('新生效时间（上海时间）').fill(time);
        await history.getByRole('button', { name: '调整生效时间', exact: true }).click();
        await expect(confirm).toContainText(time.replaceAll('-', '/').replace('T', ' '), { timeout: 1_000 });
      }).toPass();
    };
    await openReschedule('2020-01-10T09:00');
    const rescheduleReason = confirm.getByRole('textbox', { name: /改期原因/ });
    await rescheduleReason.fill('缓');
    await expect(confirm.getByRole('button', { name: '确认改期', exact: true })).toBeDisabled();
    await rescheduleReason.fill('等待快递公司确认');
    await confirm.getByRole('button', { name: '确认改期', exact: true }).click();
    await expect(history.getByRole('alert')).toBeVisible();
    await history.getByRole('button', { name: '调整生效时间', exact: true }).click();
    await expect(rescheduleReason).toHaveValue('等待快递公司确认');
    await confirm.getByRole('button', { name: '保持原时间', exact: true }).click();
    await expect(confirm).toBeHidden();
    await history.getByRole('button', { name: '调整生效时间', exact: true }).click();
    await expect(rescheduleReason).toHaveValue('');
    await page.keyboard.press('Escape');
    await expect(confirm).toBeHidden();

    // 改期成功后原因清空，下次改期重新填写。
    await openReschedule('2090-04-10T09:00');
    await rescheduleReason.fill('等待快递公司确认');
    await confirm.getByRole('button', { name: '确认改期', exact: true }).click();
    await expect(history.getByText(/等待快递公司确认/)).toBeVisible();
    await history.getByRole('button', { name: '调整生效时间', exact: true }).click();
    await expect(rescheduleReason).toHaveValue('');
    await page.keyboard.press('Escape');
    await expect(confirm).toBeHidden();

    // 取消：单字原因不能确认；他人先改过计划被拒后，重新打开仍是原来的原因。
    await history.getByRole('button', { name: '取消计划', exact: true }).click();
    const cancelReason = confirm.getByRole('textbox', { name: /取消原因/ });
    await cancelReason.fill('缓');
    await expect(confirm.getByRole('button', { name: '取消计划', exact: true })).toBeDisabled();
    await cancelReason.fill('价格复核未完成');
    await withDb((client) => client.query(
      `UPDATE "CustomerPriceBook" SET "updatedAt" = "updatedAt" + interval '1 second' WHERE id = $1`, [drafts.LOGISTICS]));
    await confirm.getByRole('button', { name: '取消计划', exact: true }).click();
    await expect(history.getByRole('alert')).toBeVisible();
    expect((await storedBook(drafts.LOGISTICS))?.scheduled).toBe(true);
    await history.getByRole('button', { name: '取消计划', exact: true }).click();
    await expect(cancelReason).toHaveValue('价格复核未完成');
  });

  test('入袋和物流两份草稿的审阅变更分别打开各自草稿的修改明细', async ({ page }) => {
    const drafts = await resetPriceDrafts(true);
    const bagRoute = '/owner/rules/customer-pricing?section=ship';
    await login(page, { from: bagRoute, username: E2E_USERS.owner!.username, password: E2E_PASSWORD });
    await page.goto(bagRoute);
    const single = page.getByRole('spinbutton', { name: /^单款入袋/ });
    const save = page.getByRole('button', { name: '保存调价草稿', exact: true });
    await expect(async () => {
      await single.fill('');
      await single.fill('0.15');
      await expect(save).toBeEnabled({ timeout: 1_000 });
    }).toPass();
    await save.click();
    await expect(page.getByText('调价草稿已保存。', { exact: true })).toBeVisible();

    const review = (label: string) => page
      .getByRole('region', { name: `${label}调价草稿状态` })
      .getByRole('link', { name: '审阅变更', exact: true });
    await expect(review('物流费')).toHaveAttribute('href', new RegExp(`draft=${drafts.LOGISTICS}`));
    await review('入袋费').click();
    await expect(page).toHaveURL(new RegExp(`/owner/rules/price-versions\\?draft=${drafts.PROCESSING}#price-draft-changes$`));
    const changes = page.getByRole('region', { name: '本次修改' });
    await expect(changes).toBeVisible();
    await expect(changes.getByRole('table', { name: '草稿价格变更明细' })).toContainText('0.15');
  });

  test('单款和混装入袋费可以保存四位小数，重新打开后保持不变', async ({ page }) => {
    const drafts = await resetPriceDrafts(true);
    const bagRoute = '/owner/rules/customer-pricing?section=ship';
    await login(page, { from: bagRoute, username: E2E_USERS.owner!.username, password: E2E_PASSWORD });
    await page.goto(bagRoute);
    const single = page.getByRole('spinbutton', { name: /^单款入袋/ });
    const mixed = page.getByRole('spinbutton', { name: /^混装/ });
    const save = page.getByRole('button', { name: '保存调价草稿', exact: true });
    await expect(async () => {
      await single.fill('');
      await single.fill('0.12');
      await expect(save).toBeEnabled({ timeout: 1_000 });
    }).toPass();
    await mixed.fill('0.1234');
    await save.click();
    await expect(page.getByText('调价草稿已保存。', { exact: true })).toBeVisible();
    const stored = await withDb(async (client) => (await client.query<{ code: string; amount: string }>(
      `SELECT code, trim_scale(amount)::text AS amount FROM "CustomerPriceRule"
        WHERE "priceBookId" = $1 AND code IN ('PACKAGING_SINGLE_STYLE_PER_BAG', 'PACKAGING_MIXED_STYLE_PER_BAG')
        ORDER BY code DESC`, [drafts.PROCESSING],
    )).rows);
    expect(stored).toEqual([
      { code: 'PACKAGING_SINGLE_STYLE_PER_BAG', amount: '0.12' },
      { code: 'PACKAGING_MIXED_STYLE_PER_BAG', amount: '0.1234' },
    ]);
    await page.goto(bagRoute);
    await expect(single).toHaveValue('0.12');
    await expect(mixed).toHaveValue('0.1234');
  });

  test('空盒价和装盒加工费合计超过单价上限时不能保存，调低后可以保存和发布', async ({ page }) => {
    const drafts = await resetPriceDrafts(true);
    const route = '/owner/rules/customer-pricing?section=ship';
    const boxFees = () => withDb(async (client) => (await client.query<{ code: string; amount: string }>(
      `SELECT code, trim_scale(amount)::text AS amount FROM "CustomerPriceRule"
        WHERE "priceBookId" = $1 AND code LIKE 'BOX_%' ORDER BY code`, [drafts.PROCESSING],
    )).rows);
    const before = await boxFees();
    await login(page, { from: route, username: E2E_USERS.owner!.username, password: E2E_PASSWORD });
    await page.goto(route);
    const redCard = page.getByRole('spinbutton', { name: /^红卡盒子 230g 空盒/ });
    const labor = page.getByRole('spinbutton', { name: /^红包装盒加工费/ });
    const save = page.getByRole('button', { name: '保存调价草稿', exact: true });
    await expect(async () => {
      await redCard.fill('');
      await redCard.fill('999999.5');
      await expect(save).toBeEnabled({ timeout: 1_000 });
    }).toPass();
    await labor.fill('0.5');
    await save.click();
    await expect(page.getByRole('alert').getByText(
      '红卡盒子 230g 空盒 999999.5 元加上红包装盒加工费 0.5 元，超过每盒单价上限 999999.9999 元，请调低其中一项', { exact: true },
    )).toBeVisible();
    expect(await boxFees()).toEqual(before);
    await expect(redCard).toHaveValue('999999.5');
    await expect(labor).toHaveValue('0.5');

    await redCard.fill('999999.4999');
    await save.click();
    await expect(page.getByText('调价草稿已保存。', { exact: true })).toBeVisible();
    expect(await boxFees()).toEqual(before.map((fee) => ({
      ...fee,
      amount: { BOX_RED_CARD_EMPTY: '999999.4999', BOX_PACKING_LABOR: '0.5' }[fee.code] ?? fee.amount,
    })));
    await page.goto(`/owner/rules/price-versions?draft=${drafts.PROCESSING}`);
    await expect(publishForm(page).getByRole('checkbox', { name: HIGH_RISK })).toBeVisible();
  });

  test('固定的人工核价档和纸箱末档上限只读，相邻档位可以调整并保存', async ({ page }, testInfo) => {
    const checkLayout = async (name: string) => {
      for (const [width, height] of [[375, 667], [1280, 800]] as const) {
        await page.setViewportSize({ width, height });
        for (const theme of ['light', 'dark'] as const) {
          await page.evaluate((value) => {
            document.documentElement.dataset.theme = value;
            document.documentElement.classList.toggle('dark', value === 'dark');
          }, theme);
          await expect.poll(() => page.evaluate(() => document.getAnimations().length)).toBe(0);
          await expectViewportGate(page, {
            ...testInfo, project: { ...testInfo.project, use: { ...testInfo.project.use, viewport: { width, height } } },
          });
          await expectA11yGate(page);
          await page.screenshot({ path: testInfo.outputPath(`${name}-${width}-${theme}.png`), fullPage: true });
        }
      }
    };
    const drafts = await resetPriceDrafts(true);
    const printRoute = '/owner/rules/customer-pricing?section=print';
    const shipRoute = '/owner/rules/customer-pricing?section=ship';
    const save = page.getByRole('button', { name: '保存调价草稿', exact: true });
    const input = (name: RegExp) => page.getByRole('spinbutton', { name });
    const fillWhenReady = async (name: RegExp, value: string) => {
      await expect(async () => {
        await input(name).fill('');
        await input(name).fill(value);
        await expect(save).toBeEnabled({ timeout: 1_000 });
      }).toPass();
    };
    await login(page, { from: printRoute, username: E2E_USERS.owner!.username, password: E2E_PASSWORD });

    await page.goto(printRoute);
    await expect(input(/^冰白160g 中号1千档整单总价/)).toBeVisible();
    await expect(input(/^冰白160g 中号2千档整单总价/)).toHaveCount(0);
    await expect(page.getByText('人工核价', { exact: true })).toBeVisible();
    await fillWhenReady(/^冰白160g 中号1千档整单总价/, '325.5');
    await input(/^冰白160g 大号2千档整单总价/).fill('511');
    await save.click();
    await expect(page.getByText('调价草稿已保存。', { exact: true })).toBeVisible();
    expect(await withDb(async (client) => (await client.query<{ code: string; amount: string | null }>(
      `SELECT code, trim_scale(amount)::text AS amount FROM "CustomerPriceRule" WHERE "priceBookId" = $1 AND code IN (
        'BASE_COLOR-ICE-WHITE-160-MID_Q1000', 'BASE_COLOR-ICE-WHITE-160-MID_Q2000', 'BASE_COLOR-ICE-WHITE-160-LARGE_Q2000'
      ) ORDER BY code`, [drafts.PROCESSING],
    )).rows)).toEqual([
      { code: 'BASE_COLOR-ICE-WHITE-160-LARGE_Q2000', amount: '511' },
      { code: 'BASE_COLOR-ICE-WHITE-160-MID_Q1000', amount: '325.5' },
      { code: 'BASE_COLOR-ICE-WHITE-160-MID_Q2000', amount: null },
    ]);
    await checkLayout('print');

    await page.goto(shipRoute);
    await expect(input(/^第4档上界/)).toBeVisible();
    await expect(input(/^第5档上界/)).toHaveCount(0);
    await expect(input(/^第5档纸箱费用/)).toBeVisible();
    await fillWhenReady(/^第4档上界/, '3500');
    await input(/^第5档纸箱费用/).fill('8.5');
    await save.click();
    await expect(page.getByText('调价草稿已保存。', { exact: true })).toBeVisible();
    expect(await withDb(async (client) => (await client.query<{ minQty: number; maxQty: number; amount: string }>(
      `SELECT "minQty", "maxQty", trim_scale(amount)::text AS amount FROM "CustomerPriceRule"
        WHERE "priceBookId" = $1 AND "exclusiveGroup" = 'CARTON_ORDER_QUANTITY_TIER'
        ORDER BY "minQty" DESC LIMIT 2`, [drafts.LOGISTICS],
    )).rows)).toEqual([
      { minQty: 3501, maxQty: 5000, amount: '8.5' },
      { minQty: 2001, maxQty: 3500, amount: '7' },
    ]);
    // 上限没有变，只标出改过的费用。
    const lastTier = page.getByRole('row').filter({ hasText: '3,501 ~ 5,000' });
    await expect(lastTier.getByText('5000', { exact: true })).toBeVisible();
    await expect(lastTier.getByText('第5档上界，当前值：', { exact: true })).toHaveCount(1);
    await expect(input(/^第5档纸箱费用（有未发布改动）/)).toHaveValue('8.5');
    await checkLayout('ship');
  });

  const PRECISE_AMOUNTS: {
    title: string;
    section: string;
    fields: { name: RegExp; code: string; column?: 'incrementAmount'; value: string }[];
  }[] = [
    {
      title: '装盒费、纸箱费和快递费',
      section: 'ship',
      fields: [
        { name: /^红卡盒子 230g 空盒/, code: 'BOX_RED_CARD_EMPTY', value: '1.3012' },
        { name: /^触感盒子 250g 空盒/, code: 'BOX_TACTILE_EMPTY', value: '1.8012' },
        { name: /^红包装盒加工费/, code: 'BOX_PACKING_LABOR', value: '0.5012' },
        { name: /^第2档纸箱费用/, code: 'CARTON_Q501_1000', value: '3.05' },
        { name: /^A档首重费用/, code: 'ZTO_GUANGDONG', value: '2.85' },
        { name: /^A档续重费用/, code: 'ZTO_GUANGDONG', column: 'incrementAmount', value: '1.5512' },
      ],
    },
    {
      title: '专版加价和调版费',
      section: 'adds',
      fields: [
        { name: /^莱尼纹 150g元\/个/, code: 'CUSTOM_PAPER_LINEN_150', value: '0.0312' },
        { name: /^双色元\/个/, code: 'CUSTOM_DOUBLE_COLOR', value: '0.0912' },
        { name: /^调版费元/, code: 'CUSTOM_RELIEF_OR_RAISED_SETUP', value: '90.05' },
      ],
    },
    {
      title: '彩印整单总价和烫金套餐价',
      section: 'print',
      fields: [
        { name: /^铜版200g 大号100档整单总价/, code: 'BASE_COLOR-COATED-200-LARGE_Q100', value: '130.05' },
        { name: /^单色烫金1千档含版费套餐价/, code: 'COLOR_SINGLE_FRONT_FOIL_Q1000', value: '200.0512' },
      ],
    },
    {
      title: '机烫费率和固定费',
      section: 'machine',
      fields: [
        { name: /^费率/, code: 'STOCK_LOCAL_FOIL_GTE_1000_PER_PASS', value: '0.0412' },
        { name: /^固定费/, code: 'STOCK_LOCAL_FOIL_LT_1000_PER_PASS', value: '40.05' },
      ],
    },
  ];
  for (const { title, section, fields } of PRECISE_AMOUNTS) {
    test(`${title}可以保存到四位小数，重新打开后保持不变`, async ({ page }) => {
      const drafts = await resetPriceDrafts(true);
      const route = `/owner/rules/customer-pricing?section=${section}`;
      await login(page, { from: route, username: E2E_USERS.owner!.username, password: E2E_PASSWORD });
      await page.goto(route);
      const input = (name: RegExp) => page.getByRole('spinbutton', { name });
      const save = page.getByRole('button', { name: '保存调价草稿', exact: true });
      const [first, ...rest] = fields;
      await expect(async () => {
        await input(first!.name).fill('');
        await input(first!.name).fill(first!.value);
        await expect(save).toBeEnabled({ timeout: 1_000 });
      }).toPass();
      for (const field of rest) await input(field.name).fill(field.value);
      await save.click();
      await expect(page.getByText('调价草稿已保存。', { exact: true })).toBeVisible();
      const stored = await withDb(async (client) => (await client.query<{
        code: string; amount: string | null; incrementAmount: string | null;
      }>(`SELECT code, trim_scale(amount)::text AS amount, trim_scale("incrementAmount")::text AS "incrementAmount"
          FROM "CustomerPriceRule" WHERE "priceBookId" = ANY($1)`, [[drafts.PROCESSING, drafts.LOGISTICS]],
      )).rows);
      for (const field of fields) {
        expect(stored.filter((rule) => rule.code === field.code)
          .map((rule) => rule[field.column ?? 'amount']), field.code).toEqual([field.value]);
      }
      await page.goto(route);
      for (const field of fields) {
        await expect(input(field.name)).toHaveValue(field.value);
        // 价格被截短会让管理员读错金额。
        expect(await input(field.name).evaluate((element) => element.scrollWidth - element.clientWidth), field.code)
          .toBeLessThanOrEqual(0);
      }
    });
  }

  test('其他页面改价后，旧页面不能发布，刷新后要重新核对新价格', async ({ page, context }) => {
    const drafts = await resetPriceDrafts(true);
    await login(page, { from: EDIT_ROUTE, username: E2E_USERS.owner!.username, password: E2E_PASSWORD });
    await saveDraftPrice(page, /^单款入袋/, '0.2');
    await page.goto(`/owner/rules/price-versions?draft=${drafts.PROCESSING}`);
    const changes = page.getByRole('table', { name: '草稿价格变更明细' });
    await expect(changes).toContainText('¥ 0.20 / 袋');
    await fillPublishForm(page, '2090-02-10T09:00', '入袋按 0.2 元执行');

    const other = await context.newPage();
    other.on('pageerror', (error) => errors.push(error.message));
    await saveDraftPrice(other, /^单款入袋/, '0.3');

    await publishForm(page).getByRole('button', { name: '确认预约发布', exact: true }).click();
    await expect(page.getByText(CONFLICT, { exact: true })).toBeVisible();
    expect(await storedBook(drafts.PROCESSING)).toMatchObject({ isActive: false, bagFee: '0.3' });
    await expect(publishForm(page).getByLabel('补充发布说明（可选）')).toHaveValue('入袋按 0.2 元执行');

    await page.getByRole('button', { name: '刷新最新内容', exact: true }).click();
    await expect(changes).toContainText('¥ 0.30 / 袋');
    await expectUnconfirmed(page);
    await expect(page.getByText(CONFLICT, { exact: true })).toHaveCount(0);

    await fillPublishForm(page, '2090-02-10T09:00', '入袋按 0.3 元执行');
    await publishForm(page).getByRole('button', { name: '确认预约发布', exact: true }).click();
    await expect.poll(() => storedBook(drafts.PROCESSING)).toEqual({
      isActive: true, scheduled: true, publishNote: '入袋按 0.3 元执行', bagFee: '0.3',
    });
  });
});
