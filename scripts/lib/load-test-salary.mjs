/**
 * 压测工资数据。工资日、任务完工时间和计件明细都由同一批次的起始日推算；
 * 重跑沿用首次写入的起始日，不随运行日期移动。
 * @typedef {{ query: (sql: string, values?: unknown[]) => Promise<{ rows: any[] }> }} Queryable
 */

/**
 * 第 1 天的工资日期。已有批次取库中日期，新批次让最后一天为当日。
 * @param {Queryable} db
 * @param {{ idPrefix: string, days: number }} input
 * @returns {Promise<string>}
 */
export async function resolveSalaryStartDate(db, input) {
  const result = await db.query(
    `SELECT COALESCE(min(date), CURRENT_DATE - ($2::int - 1))::text AS "startDate",
       (max(date) - min(date) + 1)::int AS days
     FROM "DailyWorkerSalary" WHERE id LIKE $1 || 'salary-001-___'`,
    [input.idPrefix, input.days],
  );
  const { startDate, days } = result.rows[0];
  if (days !== null && days !== input.days) {
    throw new Error(
      `该批次已有 ${days} 天工资，与本次的 ${input.days} 天不同。请把 --salary-days 改为 ${days}，或换用新的 --run-id`,
    );
  }
  return startDate;
}

/**
 * @param {Queryable} db
 * @param {{ idPrefix: string, workerIds: string[], days: number, startDate: string, runId: string }} input
 */
export async function upsertDailySalaries(db, input) {
  await db.query(
    `INSERT INTO "DailyWorkerSalary" (
       id, "workerId", date, "machineType", "baseSalary", "totalPieceworkAmount",
       "adjustmentAmount", "actualSalary", "taskCount", "orderCount",
       "calculationDetail", "salaryRuleSnapshot", "isPaid", "paidAt", "createdAt"
     )
     SELECT
       $1 || 'salary-' || lpad(worker.ordinality::text, 3, '0') || '-' || lpad(day::text, 3, '0'),
       worker.id, $5::date + (day - 1), 'HAND_PRESS'::"MachineType",
       100.00, (120 + (worker.ordinality + day) % 80)::numeric(10,2),
       CASE WHEN day % 31 = 0 THEN 10.00 ELSE 0.00 END,
       (120 + (worker.ordinality + day) % 80 + CASE WHEN day % 31 = 0 THEN 10 ELSE 0 END)::numeric(10,2),
       1, 1, jsonb_build_array(jsonb_build_object('source','load-test','day',day)),
       jsonb_build_object('source','load-test','runId',$4::text,'dailyBase',100,'pieceRate',0.01),
       day <= 30,
       CASE WHEN day <= 30 THEN CURRENT_TIMESTAMP - make_interval(days => CURRENT_DATE - ($5::date + ($3::int - 1)) + 30 - day) END,
       CURRENT_TIMESTAMP - make_interval(days => CURRENT_DATE - ($5::date + (day - 1)))
     FROM unnest($2::text[]) WITH ORDINALITY AS worker(id, ordinality)
     CROSS JOIN generate_series(1, $3::int) AS day
     ON CONFLICT (id) DO UPDATE SET
       "baseSalary" = EXCLUDED."baseSalary",
       "totalPieceworkAmount" = EXCLUDED."totalPieceworkAmount",
       "actualSalary" = EXCLUDED."actualSalary",
       "calculationDetail" = EXCLUDED."calculationDetail",
       "salaryRuleSnapshot" = EXCLUDED."salaryRuleSnapshot"`,
    [input.idPrefix, input.workerIds, input.days, input.runId, input.startDate],
  );
}

/**
 * @param {Queryable} db
 * @param {{ idPrefix: string, workerIds: string[], days: number, startDate: string, runId: string }} input
 */
export async function mapSalaryTasks(db, input) {
  await db.query(
    `WITH salary_grid AS (
       SELECT worker.id AS worker_id, worker.ordinality AS worker_no, day,
         ((worker.ordinality - 1) * $3::int + day) AS k
       FROM unnest($2::text[]) WITH ORDINALITY AS worker(id, ordinality)
       CROSS JOIN generate_series(1, $3::int) AS day
     ), mapped AS (
       SELECT *, ((k - 1) / 3 + 1)::int AS order_no, ((k - 1) % 3 + 1)::int AS style
       FROM salary_grid
     )
     UPDATE "ProductionTask" task SET
       "workerId" = mapped.worker_id, "workerType" = 'MACHINE', "machineType" = 'HAND_PRESS',
       status = 'COMPLETED', "completedQty" = 1000 + (mapped.order_no % 20) * 100,
       "defectQty" = mapped.order_no % 3, "pieceworkAmount" = 120 + (mapped.worker_no + mapped.day) % 80,
       "salaryRuleSnapshot" = jsonb_build_object('source','load-test','runId',$4::text),
       "startedAt" = ($5::date + (mapped.day - 1))::timestamp - interval '2 hours',
       "completedAt" = ($5::date + (mapped.day - 1))::timestamp + interval '12 hours',
       "updatedAt" = CURRENT_TIMESTAMP
     FROM mapped
     WHERE task.id = $1 || 'task-' || lpad(mapped.order_no::text, 6, '0') || '-' || mapped.style || '-1'`,
    [input.idPrefix, input.workerIds, input.days, input.runId, input.startDate],
  );
}

/**
 * @param {Queryable} db
 * @param {{ idPrefix: string, orderNoPrefix: string, craft: { id: string, name: string }, workerIds: string[], days: number, startDate: string, runId: string }} input
 */
export async function upsertDailySalaryItems(db, input) {
  await db.query(
    `WITH salary_grid AS (
       SELECT worker.id AS worker_id, worker.ordinality AS worker_no, day,
         ((worker.ordinality - 1) * $5::int + day) AS k
       FROM unnest($4::text[]) WITH ORDINALITY AS worker(id, ordinality)
       CROSS JOIN generate_series(1, $5::int) AS day
     ), mapped AS (
       SELECT *, ((k - 1) / 3 + 1)::int AS order_no, ((k - 1) % 3 + 1)::int AS style
       FROM salary_grid
     )
     INSERT INTO "DailyWorkerSalaryItem" (
       id, "dailySalaryId", "productionTaskId", "orderId", "orderNo", "orderItemId",
       "orderItemName", "craftId", "craftName", "machineType", "completedQty",
       "defectQty", "reworkQty", "boardCount", "pressCount", "pieceworkAmount",
       "salaryRuleSnapshot", "completedAt", "createdAt"
     )
     SELECT
       $1 || 'salary-item-' || lpad(worker_no::text, 3, '0') || '-' || lpad(day::text, 3, '0'),
       $1 || 'salary-' || lpad(worker_no::text, 3, '0') || '-' || lpad(day::text, 3, '0'),
       $1 || 'task-' || lpad(order_no::text, 6, '0') || '-' || style || '-1',
       $1 || 'order-' || lpad(order_no::text, 6, '0'), $2 || lpad(order_no::text, 6, '0'),
       $1 || 'item-' || lpad(order_no::text, 6, '0') || '-' || style,
       '红包款式 ' || style, $3, $6, 'HAND_PRESS'::"MachineType",
       1000 + (order_no % 20) * 100, order_no % 3, 0, 2 + order_no % 5, 1 + order_no % 3,
       (120 + (worker_no + day) % 80)::numeric(10,2),
       jsonb_build_object('source','load-test','runId',$7::text),
       ($8::date + (day - 1))::timestamp + interval '12 hours', CURRENT_TIMESTAMP
     FROM mapped
     ON CONFLICT (id) DO UPDATE SET
       "pieceworkAmount" = EXCLUDED."pieceworkAmount",
       "salaryRuleSnapshot" = EXCLUDED."salaryRuleSnapshot",
       "completedAt" = EXCLUDED."completedAt"`,
    [
      input.idPrefix,
      input.orderNoPrefix,
      input.craft.id,
      input.workerIds,
      input.days,
      input.craft.name,
      input.runId,
      input.startDate,
    ],
  );
}

/**
 * 明细或任务的完工日（上海时间）与工资日不同的笔数。
 * @param {Queryable} db
 * @param {{ idPrefix: string }} input
 * @returns {Promise<number>}
 */
export async function countSalaryDateMismatches(db, input) {
  const result = await db.query(
    `SELECT count(*)::int AS count
     FROM "DailyWorkerSalaryItem" item
     JOIN "DailyWorkerSalary" salary ON salary.id = item."dailySalaryId"
     JOIN "ProductionTask" task ON task.id = item."productionTaskId"
     WHERE item.id LIKE $1 || 'salary-item-%' AND (
       (item."completedAt" + interval '8 hours')::date <> salary.date
       OR (task."completedAt" + interval '8 hours')::date IS DISTINCT FROM salary.date
     )`,
    [input.idPrefix],
  );
  return result.rows[0].count;
}
