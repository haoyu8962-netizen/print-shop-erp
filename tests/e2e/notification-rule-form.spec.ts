import { randomUUID } from 'node:crypto';
import type { Client } from 'pg';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { assertActivatedE2eDatabase } from '../../scripts/lib/e2e-environment';
import { smartBotIdDigest } from '../../lib/notification/smart-bot-identity';
import { ADMIN_PASSWORD, ADMIN_USERNAME, login, uniqueSuffix, withDb } from './_helpers';

// 通知规则按事件唯一：每个用例先写入自己的规则，结束后恢复原状。
const EVENT = 'OUTSOURCE_OVERDUE';
const TEMPLATE = '外协超期 {supplierName}';
const RULE_URL = `/owner/notifications/rules/${EVENT}`;

type SavedRule = { channelIds: string[]; messageTemplate: string; isActive: boolean };
let original: SavedRule;

async function readRule(): Promise<SavedRule> {
  return withDb(async (db) => {
    const result = await db.query<SavedRule>(
      'SELECT "channelIds", "messageTemplate", "isActive" FROM "NotificationRule" WHERE "eventType" = $1', [EVENT]);
    return result.rows[0]!;
  });
}

async function writeRule(rule: SavedRule) {
  await withDb((db) => db.query(
    `UPDATE "NotificationRule" SET "channelIds" = $2, "messageTemplate" = $3, "isActive" = $4,
            "updatedAt" = GREATEST(now() AT TIME ZONE 'UTC', "updatedAt" + interval '1 millisecond')
      WHERE "eventType" = $1`,
    [EVENT, rule.channelIds, rule.messageTemplate, rule.isActive]));
}

/** 已绑定企业微信群的通知目标；传 legacy 时为旧版目标。 */
async function createGroup(name: string, legacy = false) {
  const id = `group-${randomUUID()}`;
  const key = `e2e_${id.replaceAll('-', '_')}`;
  await withDb((db) => legacy
    ? db.query(
      `INSERT INTO "NotificationChannel" (id, "channelKey", "channelName", transport, "webhookUrl", "isActive", "updatedAt")
       VALUES ($1, $2, $3, 'WECOM_GROUP_WEBHOOK', $4, true, NOW())`,
      [id, key, name, `https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=${key}`])
    : db.query(
      `INSERT INTO "NotificationChannel" (id, "channelKey", "channelName", transport, "isActive", "updatedAt",
              "smartBotBotDigest", "smartBotTargetId", "smartBotChatType", "smartBotBoundAt")
       VALUES ($1, $2, $3, 'WECOM_SMART_BOT', true, NOW(), $4, $5, 'GROUP', NOW())`,
      [id, key, name, smartBotIdDigest(process.env.WECOM_SMART_BOT_ID!), `fake-${id}`]));
  return { id, key };
}

async function openRule(page: Page) {
  await page.goto(RULE_URL);
  await expect(page.getByRole('heading', { name: '编辑事件规则', exact: true })).toBeVisible();
  // 复选框的名称由页面脚本关联；关联完成说明页面已可操作。
  await expect(enabled(page)).toHaveAttribute('aria-labelledby', /.+/);
}

const enabled = (page: Page): Locator => page.getByRole('checkbox', { name: '启用此规则' });
const template = (page: Page): Locator => page.getByRole('textbox', { name: '消息模板（Markdown）' });
const save = (page: Page) => page.getByRole('button', { name: '保存修改', exact: true }).click();
const formError = (page: Page): Locator => page.locator('form').getByRole('alert');

async function expectSaved(page: Page) {
  await expect(page).toHaveURL(/\/owner\/notifications($|\?)/);
  await expect(page.getByText('通知规则已保存', { exact: true })).toBeVisible();
}

async function waitForBlockedSaves(gate: Client, gatePid: number, count: number) {
  await expect.poll(() => withDb(async (db) => {
    const blocked = await db.query<{ count: number }>(
      `WITH RECURSIVE waiting AS (
         SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))
         UNION
         SELECT activity.pid FROM pg_stat_activity activity JOIN waiting ON waiting.pid = ANY(pg_blocking_pids(activity.pid))
       ) SELECT count(*)::int AS count FROM waiting`, [gatePid]);
    return blocked.rows[0]!.count;
  }), { timeout: 20_000 }).toBe(count);
  // 确认占用连接仍然有效，等待不是因为它已经断开。
  await gate.query('SELECT 1');
}

test.beforeAll(async () => {
  assertActivatedE2eDatabase();
  original = await readRule();
});

test.afterEach(async () => {
  await writeRule(original);
});

test('两人同时保存同一条规则：先停用的生效，后保存的被提示刷新', async ({ page, browser }) => {
  test.setTimeout(120_000);
  const group = await createGroup(`旧版外协群 ${uniqueSuffix()}`, true);
  await writeRule({ channelIds: [group.id], messageTemplate: TEMPLATE, isActive: true });

  await login(page, { from: RULE_URL, username: ADMIN_USERNAME, password: ADMIN_PASSWORD });
  await openRule(page);
  const context = await browser.newContext({ storageState: await page.context().storageState() });
  try {
    const other = await context.newPage();
    await openRule(other);
    await enabled(page).setChecked(false);
    await template(other).fill('同时改写的模板');

    await withDb(async (gate) => {
      const pid = (await gate.query<{ pid: number }>('SELECT pg_backend_pid() AS pid')).rows[0]!.pid;
      await gate.query('BEGIN');
      await gate.query('SELECT id FROM "NotificationChannel" WHERE id = $1 FOR UPDATE', [group.id]);
      await save(page);
      await waitForBlockedSaves(gate, pid, 1);
      await save(other);
      await waitForBlockedSaves(gate, pid, 2);
      await gate.query('COMMIT');
    });

    await expectSaved(page);
    await expect(formError(other)).toContainText('这条规则刚被其他人修改过，本次没有保存。请刷新页面');
    expect(await readRule()).toEqual({ channelIds: [group.id], messageTemplate: TEMPLATE, isActive: false });

    // 按提示刷新后看到停用状态，再改模板可以保存，且不会重新启用。
    await other.reload();
    await expect(enabled(other)).toHaveAttribute('aria-labelledby', /.+/);
    await expect(enabled(other)).not.toBeChecked();
    await expect(template(other)).toHaveValue(TEMPLATE);
    await template(other).fill('刷新后的模板');
    await save(other);
    await expectSaved(other);
    expect(await readRule()).toEqual({ channelIds: [group.id], messageTemplate: '刷新后的模板', isActive: false });
  } finally {
    await context.close();
  }
});

test('两个群同名时按群标识区分，只绑定选中的一个', async ({ page }) => {
  const name = `排产群 ${uniqueSuffix()}`;
  const first = await createGroup(name);
  const second = await createGroup(name);
  await writeRule({ channelIds: [], messageTemplate: TEMPLATE, isActive: false });

  await login(page, { from: RULE_URL, username: ADMIN_USERNAME, password: ADMIN_PASSWORD });
  await openRule(page);
  const options = page.getByRole('group', { name: '推送到群（多选）' });
  await expect(options.getByRole('checkbox', { name })).toHaveCount(2);
  for (const { key } of [first, second]) {
    await expect(options.locator('label', { hasText: key })).toHaveText(new RegExp(`${name}.*${key}`));
    await expect(options.getByRole('checkbox', { name: `${name} ${key}` })).toHaveCount(1);
  }
  await options.getByRole('checkbox', { name: `${name} ${second.key}` }).setChecked(true);
  await save(page);
  await expectSaved(page);
  expect((await readRule()).channelIds).toEqual([second.id]);
});

test('模板过长没有保存时保留停用和取消的群，缩短后按页面显示保存', async ({ page }) => {
  const suffix = uniqueSuffix();
  const kept = await createGroup(`保留群 ${suffix}`);
  const removed = await createGroup(`取消群 ${suffix}`);
  await writeRule({ channelIds: [kept.id, removed.id], messageTemplate: TEMPLATE, isActive: true });

  await login(page, { from: RULE_URL, username: ADMIN_USERNAME, password: ADMIN_PASSWORD });
  await openRule(page);
  const keptGroup = page.getByRole('checkbox', { name: `保留群 ${suffix}` });
  const removedGroup = page.getByRole('checkbox', { name: `取消群 ${suffix}` });
  await enabled(page).setChecked(false);
  await removedGroup.setChecked(false);
  const tooLong = '库'.repeat(1450);
  await template(page).fill(tooLong);
  await save(page);

  await expect(template(page)).toHaveAccessibleDescription(/模板过长/);
  // 页面状态不符时继续执行，最后的数据库断言才能说明实际保存成什么。
  await expect.soft(template(page)).toHaveValue(tooLong);
  await expect.soft(enabled(page)).not.toBeChecked();
  await expect.soft(keptGroup).toBeChecked();
  await expect.soft(removedGroup).not.toBeChecked();
  expect(await readRule()).toEqual({ channelIds: [kept.id, removed.id], messageTemplate: TEMPLATE, isActive: true });

  await template(page).fill('缩短后的模板');
  await save(page);
  await expectSaved(page);
  expect(await readRule()).toEqual({ channelIds: [kept.id], messageTemplate: '缩短后的模板', isActive: false });
});
