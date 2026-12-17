import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  countSalaryDateMismatches, mapSalaryTasks, resolveSalaryStartDate, upsertDailySalaries, upsertDailySalaryItems,
} from '../load-test-salary.mjs';

const url = process.env.DATABASE_URL;
const isolated = Boolean(url && url === process.env.E2E_DATABASE_URL && new URL(url).pathname.slice(1) === process.env.E2E_DATABASE_CONFIRM_DATABASE && /(?:^|_)e2e_/.test(new URL(url).pathname));
const postgres = isolated ? describe : describe.skip;
const DAYS = 6;

postgres('压测工资数据的批次日期', () => {
  let client: Client;
  let idPrefix: string;
  let runId: string;

  beforeEach(async () => {
    runId = `t${randomUUID().slice(0, 8)}`;
    idPrefix = `lt-${runId}-`;
    client = new Client({ connectionString: url });
    await client.connect();
    await client.query('BEGIN');
    await insertTasks();
  });
  // 全部写入都在同一事务内撤销，不留给其他套件。
  afterEach(async () => { await client.query('ROLLBACK'); await client.end(); });

  /** 1 名师傅 6 天的工资对应 2 张工单、每单 3 款的任务。 */
  async function insertTasks() {
    await client.query(`INSERT INTO "User" (id, username, password, role, "workerType", "machineType", "displayName", "updatedAt")
      VALUES ($1 || 'worker', $1 || 'worker', 'not-a-login-hash', 'WORKER', 'MACHINE', 'HAND_PRESS', '压测师傅', now()),
             ($1 || 'sales', $1 || 'sales', 'not-a-login-hash', 'SALES', NULL, NULL, '压测销售', now())`, [idPrefix]);
    await client.query(`INSERT INTO "Craft" (id, name, code, "updatedAt") VALUES ($1 || 'craft', $1 || 'craft', $1 || 'craft', now())`, [idPrefix]);
    await client.query(`INSERT INTO "Order" (id, "orderNo", "submitterId", "submitterRole", "createdById", "settlementType", "updatedAt")
      SELECT $1 || 'order-00000' || n, $1 || n, $1 || 'sales', 'SALES', $1 || 'sales', 'EXTERNAL_SALES', now() FROM generate_series(1, 2) n`, [idPrefix]);
    await client.query(`INSERT INTO "OrderItem" (id, "orderId", sequence, name, quantity, "pricingRoute", "productStructure", "foilTechnique", "updatedAt")
      SELECT $1 || 'item-00000' || n || '-' || style, $1 || 'order-00000' || n, style, '红包款式', 1000, 'MANUAL_QUOTE', 'STANDARD_ENVELOPE', 'FLAT', now()
      FROM generate_series(1, 2) n CROSS JOIN generate_series(1, 3) style`, [idPrefix]);
    await client.query(`INSERT INTO "ProductionTask" (id, "orderItemId", "craftId", "plannedQty", "updatedAt")
      SELECT $1 || 'task-00000' || n || '-' || style || '-1', $1 || 'item-00000' || n || '-' || style, $1 || 'craft', 1000, now()
      FROM generate_series(1, 2) n CROSS JOIN generate_series(1, 3) style`, [idPrefix]);
  }

  /** 按指定时区写入一次。UTC-12 与 UTC+14 的日期始终不同，用来代表隔日重跑。 */
  async function seed(timeZone: string) {
    await client.query(`SELECT set_config('TimeZone', $1, true)`, [timeZone]);
    const startDate = await resolveSalaryStartDate(client, { idPrefix, days: DAYS });
    const input = { idPrefix, runId, startDate, days: DAYS, workerIds: [`${idPrefix}worker`], orderNoPrefix: idPrefix, craft: { id: `${idPrefix}craft`, name: '局部烫金' } };
    await upsertDailySalaries(client, input);
    await mapSalaryTasks(client, input);
    await upsertDailySalaryItems(client, input);
  }

  async function dates() {
    const result = await client.query(`SELECT salary.date::text AS salary, item."completedAt"::date::text AS item,
        task."completedAt"::date::text AS task, (task."startedAt" + interval '8 hours')::date::text AS started
      FROM "DailyWorkerSalaryItem" item JOIN "DailyWorkerSalary" salary ON salary.id = item."dailySalaryId"
      JOIN "ProductionTask" task ON task.id = item."productionTaskId" WHERE item.id LIKE $1 || '%' ORDER BY salary.date`, [idPrefix]);
    return result.rows as { salary: string; item: string; task: string; started: string }[];
  }

  const FIRST_DAY = 'Etc/GMT+12';
  const LATER_DAY = 'Etc/GMT-14';

  it('首次写入以当日为最后一天，逐日连续', async () => {
    await seed(FIRST_DAY);
    const today = (await client.query('SELECT CURRENT_DATE::text AS today')).rows[0].today;
    const rows = await dates();
    expect(rows).toHaveLength(DAYS);
    expect(rows.at(-1)!.salary).toBe(today);
    expect(new Set(rows.map((row) => row.salary)).size).toBe(DAYS);
  });

  it('隔日重跑同一批次，工资日、任务和明细的完工日仍然一致', async () => {
    await seed(FIRST_DAY);
    const first = await dates();
    await seed(LATER_DAY);
    const second = await dates();
    for (const row of second) expect(row).toEqual({ salary: row.salary, item: row.salary, task: row.salary, started: row.salary });
    expect(second).toEqual(first);
    expect(await countSalaryDateMismatches(client, { idPrefix })).toBe(0);
  });

  it('核对能发现明细或任务与工资日不同，重跑后恢复一致', async () => {
    await seed(FIRST_DAY);
    await client.query(`UPDATE "DailyWorkerSalaryItem" SET "completedAt" = "completedAt" + interval '1 day' WHERE id = $1 || 'salary-item-001-001'`, [idPrefix]);
    await client.query(`UPDATE "ProductionTask" SET "completedAt" = "completedAt" + interval '1 day' WHERE id = $1 || 'task-000002-3-1'`, [idPrefix]);
    expect(await countSalaryDateMismatches(client, { idPrefix })).toBe(2);
    await seed(LATER_DAY);
    expect(await countSalaryDateMismatches(client, { idPrefix })).toBe(0);
  });

  it('同一批次改用不同的工资天数时拒绝', async () => {
    await seed(FIRST_DAY);
    await expect(resolveSalaryStartDate(client, { idPrefix, days: DAYS + 1 })).rejects.toThrow(`该批次已有 ${DAYS} 天工资`);
  });
});
