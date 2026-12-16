import 'dotenv/config';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { Client } from 'pg';
import { PRICE_RULE_SNAPSHOT_LOCK_KEY } from '../../lib/price/rule-snapshot-lock';
import { postgresDatabaseIdentity } from '../lib/e2e-environment';

type Queryable = Pick<Client, 'query'>;

const RETIRE_SCHEDULER_MIGRATION = '20260822102000_retire_database_http_scheduler';
const ERP_CRON_JOBS = [
  'erp-daily-salary', 'erp-hourly-payroll', 'erp-cs-settle', 'erp-generate-bills',
  'erp-outsource-overdue', 'erp-cs-period-ending', 'erp-order-overdue', 'erp-order-export-cleanup',
];
const RESTORE_SCHEDULES_MIGRATION = '20260827102000_repair_external_pricing_v2_history';
const RULE_V2_BOOK_ID = 'cpb_external_processing_rule_v2';
const RULE_V2_PACKAGING_BOOK_ID = 'cpb_external_processing_rule_v2_packaging';
const RULE_V3_MIGRATION = '20260827103000_external_processing_rule_v3_conditions';
const FIVE_TIER_FRESH_MIGRATION = '20260829012500_external_processing_five_tier_fresh_install';
const FIVE_TIER_MIGRATION = '20260829013000_external_processing_five_tier';
const RULE_V3_BOOK_ID = 'cpb_external_processing_rule_v3';
const FIVE_TIER_BOOK_ID = 'cpb_external_processing_rule_v4_five_tier';
/** 该编号的预约由五档迁移自身的核对流程处理。 */
const AUDITED_SCHEDULE_ID = 'cpb_stock_local_foil_bef5f8d170b81d40ad1e338e';
const RULE_SERIES_CODE = 'EXTERNAL_SALES_PROCESSING_RULES';
const HELD_SERIES_CODE = 'EXTERNAL_SALES_PROCESSING_RULES_BEFORE_UPGRADE';
const AUDIT_SOURCE = 'scripts/maintenance/prepare-legacy-upgrade.ts';
const HOLD_REASON = '数据库升级前暂停的预约版本。升级更换了加工费规则结构，请按原调价内容在当前版本上重新预约。';

const isoText = (column: string) => `to_char(${column}, 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
/** 早期结构没有价目用途列，当时只有加工费价目。 */
const PROCESSING_FILTER = `"settlementType"::text = 'EXTERNAL_SALES'
  AND COALESCE(to_jsonb(book) ->> 'purpose', 'PROCESSING') = 'PROCESSING'`;

type RuleValues = {
  code: string; name: string; calculationType: string | null; amount: string | null;
  minQty: number | null; maxQty: number | null; condition: string | null;
};
type PriceChange = { code: string; name: string; before: RuleValues | null; after: RuleValues | null };
type Schedule = {
  id: string; code: string; version: number; name: string; isActive: boolean;
  effectiveFrom: string; effectiveTo: string | null; basedOnBookId: string | null; priceChanges: PriceChange[];
};
type CurrentBook = { id: string; version: number; effectiveTo: string | null };
type LaterVersion = { id: string; version: number; code: string };
type CronJob = { jobid: string; jobname: string | null; database: string; username: string };

async function appliedMigrations(client: Queryable) {
  const journal = await client.query<{ name: string; finished: boolean; rolledBack: boolean }>(
    `SELECT migration_name AS name, finished_at IS NOT NULL AS finished, rolled_back_at IS NOT NULL AS "rolledBack"
       FROM "_prisma_migrations" ORDER BY started_at`,
  );
  return {
    applied: new Set(journal.rows.filter((row) => row.finished && !row.rolledBack).map((row) => row.name)),
    unresolved: journal.rows.filter((row) => !row.finished && !row.rolledBack).map((row) => row.name),
  };
}

async function readRules(client: Queryable, bookId: string): Promise<Map<string, RuleValues>> {
  const rules = await client.query<RuleValues>(
    `SELECT lower(code::text) AS code, name, "calculationType"::text AS "calculationType", amount::text AS amount,
            "minQty", "maxQty", "triggerCondition"::text AS condition
       FROM "CustomerPriceRule" WHERE "priceBookId" = $1 AND "isActive" ORDER BY lower(code::text)`, [bookId],
  );
  return new Map(rules.rows.map((rule) => [rule.code, rule]));
}

/** 找到管理员发布的原始版本及其调价基础，列出需要重新录入的差异。最早的结构中备注是普通文本，没有来源记录。 */
async function readPriceChanges(client: Queryable, scheduleId: string) {
  const lineage = await client.query<{ originId: string; baseId: string | null }>(
    `WITH RECURSIVE origin AS (
       SELECT book.id, book.code, book.version, to_jsonb(book) -> 'notes' AS notes, 0 AS depth
         FROM "CustomerPriceBook" book WHERE book.id = $1
       UNION ALL
       SELECT parent.id, parent.code, parent.version, to_jsonb(parent) -> 'notes', origin.depth + 1 FROM origin
         JOIN "CustomerPriceBook" parent ON parent.id = origin.notes ->> 'supersedesPriceBookId'
        WHERE origin.notes #>> '{workflow,publishedBy}' = 'SYSTEM_MIGRATION' AND origin.depth < 10
     )
     SELECT origin.id AS "originId", COALESCE(
       (SELECT base.id FROM "CustomerPriceBook" base WHERE base.id = origin.notes #>> '{workflow,basedOn,id}'),
       (SELECT base.id FROM "CustomerPriceBook" base
         WHERE base.code = origin.code AND base.version < origin.version ORDER BY base.version DESC LIMIT 1)
     ) AS "baseId" FROM origin ORDER BY depth DESC LIMIT 1`, [scheduleId],
  );
  const { originId, baseId } = lineage.rows[0]!;
  const after = await readRules(client, originId);
  const before = baseId ? await readRules(client, baseId) : new Map<string, RuleValues>();
  const priceChanges = [...new Set([...before.keys(), ...after.keys()])].sort().flatMap((code): PriceChange[] => {
    const previous = before.get(code) ?? null;
    const next = after.get(code) ?? null;
    if (JSON.stringify(previous) === JSON.stringify(next)) return [];
    return [{ code, name: (next ?? previous)!.name, before: previous, after: next }];
  });
  return { basedOnBookId: baseId, priceChanges };
}

async function readSchedules(client: Queryable, condition: string): Promise<Schedule[]> {
  const books = await client.query<Omit<Schedule, 'basedOnBookId' | 'priceChanges'>>(
    `SELECT id, code::text AS code, version, name, "isActive", ${isoText('"effectiveFrom"')} AS "effectiveFrom",
            ${isoText('"effectiveTo"')} AS "effectiveTo"
       FROM "CustomerPriceBook" book WHERE ${PROCESSING_FILTER} AND ${condition}
      ORDER BY "effectiveFrom", version, id`,
  );
  const schedules: Schedule[] = [];
  for (const book of books.rows) schedules.push({ ...book, ...await readPriceChanges(client, book.id) });
  return schedules;
}

/**
 * 第二版加工费迁移停用的预约，会由后续的历史修复迁移重新启用并截断当前版本；判定条件与该迁移相同。
 * 该迁移会跳过与其他有效预约重叠的版本；准备时其他预约也会停用，因此这里不排除重叠的版本。
 */
const RESTORABLE_SCHEDULE = `NOT "isActive" AND to_jsonb(book) #>> '{notes,workflow,status}' IS DISTINCT FROM 'DRAFT'
  AND EXISTS (SELECT 1 FROM "CustomerPriceBook" marker WHERE marker.id = '${RULE_V2_BOOK_ID}'
    AND book."updatedAt" = marker."createdAt" AND book."effectiveFrom" > marker."effectiveFrom")`;

/** 系统后续版本使用紧接的版本号，列出同一价目系列中已占用这些版本号的预约和草稿。 */
async function readLaterVersions(client: Queryable, bookId: string): Promise<LaterVersion[]> {
  return (await client.query<LaterVersion>(
    `SELECT id, version, code::text AS code FROM "CustomerPriceBook" WHERE code = $1
        AND version > (SELECT version FROM "CustomerPriceBook" WHERE id = $2) ORDER BY version`, [RULE_SERIES_CODE, bookId],
  )).rows;
}

async function readPriceSchedules(client: Queryable, applied: ReadonlySet<string>) {
  const tables = await client.query<{ exists: boolean }>(
    `SELECT to_regclass('"CustomerPriceBook"') IS NOT NULL AND to_regclass('"CustomerPriceRule"') IS NOT NULL AS exists`,
  );
  if (!tables.rows[0]?.exists) {
    return { needsPreparation: false, replayFiveTier: false, current: [], schedules: [], laterVersions: [], heldSchedules: [] };
  }
  const now = `(CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::timestamp(3)`;
  const current = await client.query<CurrentBook>(
    `SELECT id, version, ${isoText('"effectiveTo"')} AS "effectiveTo" FROM "CustomerPriceBook" book
      WHERE ${PROCESSING_FILTER} AND "isActive" AND "effectiveFrom" <= ${now}
        AND ("effectiveTo" IS NULL OR "effectiveTo" > ${now}) ORDER BY id`,
  );
  const ruleV2Current = current.rows.length === 1 && [RULE_V2_BOOK_ID, RULE_V2_PACKAGING_BOOK_ID].includes(current.rows[0]!.id);
  const upcoming = ruleV2Current && !applied.has(RESTORE_SCHEDULES_MIGRATION) ? `("isActive" OR (${RESTORABLE_SCHEDULE}))` : '"isActive"';
  const schedules = await readSchedules(client, `${upcoming} AND "effectiveFrom" > ${now}`);
  const heldSchedules = await readSchedules(client, `NOT "isActive" AND (
    EXISTS (SELECT 1 FROM "BusinessAuditLog" audit WHERE audit."entityId" = book.id
      AND audit.action = 'CANCEL_SCHEDULED_VERSION' AND audit."requestMetadata" ->> 'source' = '${AUDIT_SOURCE}')
    OR (code = '${HELD_SERIES_CODE}' AND to_jsonb(book) #>> '{notes,workflow,status}' = 'DRAFT'))`);
  const hasTimeline = schedules.length > 0 || current.rows.some((book) => book.effectiveTo !== null);
  const report = { current: current.rows, schedules, heldSchedules };
  if (!applied.has(RULE_V3_MIGRATION)) {
    const laterVersions = ruleV2Current ? await readLaterVersions(client, current.rows[0]!.id) : [];
    return { needsPreparation: hasTimeline || laterVersions.length > 0, replayFiveTier: false, laterVersions, ...report };
  }
  const successors = await client.query<{ count: number }>(
    'SELECT count(*)::int AS count FROM "CustomerPriceBook" WHERE id = ANY($1::text[])', [[FIVE_TIER_BOOK_ID, AUDITED_SCHEDULE_ID]],
  );
  // 当前版本由管理员发布时，五档迁移会保留该版本，不需要准备。
  const fiveTierPending = !applied.has(FIVE_TIER_MIGRATION) && successors.rows[0]!.count === 0
    && current.rows.length === 1 && current.rows[0]!.id === RULE_V3_BOOK_ID;
  // 五档迁移只处理版本号为 3 的第三版；更早的草稿使版本号后移时，它会保留第三版，无需让出版本号或补做。
  const fiveTierPublishes = fiveTierPending && current.rows[0]!.version === 3;
  const laterVersions = fiveTierPublishes ? await readLaterVersions(client, RULE_V3_BOOK_ID) : [];
  const replayFiveTier = fiveTierPublishes && applied.has(FIVE_TIER_FRESH_MIGRATION);
  return {
    needsPreparation: fiveTierPending && (replayFiveTier || hasTimeline || laterVersions.length > 0),
    replayFiveTier, laterVersions, ...report,
  };
}

/** 列出停用定时调度的迁移会取消的任务；只有名称、数据库和接口都相符的才认定为本系统任务。 */
async function readScheduler(client: Queryable, applied: ReadonlySet<string>) {
  const erpJobs: CronJob[] = [];
  const otherJobs: CronJob[] = [];
  const catalog = await client.query<{ exists: boolean }>(`SELECT to_regclass('cron.job') IS NOT NULL AS exists`);
  if (applied.has(RETIRE_SCHEDULER_MIGRATION) || !catalog.rows[0]?.exists) return { erpJobs, otherJobs };
  const jobs = await client.query<CronJob & { owned: boolean }>(
    `SELECT jobid::text AS jobid, jobname, database, username,
            COALESCE(database = current_database() AND jobname = ANY($1::text[])
              AND command LIKE '%/api/cron/' || substr(jobname, 5) || '%', FALSE) AS owned
       FROM cron.job
      WHERE jobname = ANY($1::text[]) OR command LIKE '%app.cron_secret%' OR command LIKE '%/api/cron/%'
      ORDER BY jobid`, [ERP_CRON_JOBS],
  );
  for (const { owned, ...job } of jobs.rows) (owned ? erpJobs : otherJobs).push(job);
  return { erpJobs, otherJobs };
}

/** 使用将要执行迁移的同一连接只读核对，结果与迁移实际看到的内容一致。 */
export async function readLegacyUpgradeReport(client: Queryable) {
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  try {
    return await collectReport(client);
  } finally {
    await client.query('ROLLBACK');
  }
}

async function collectReport(client: Queryable) {
  const session = await client.query<{ database: string; timeZone: string; checkedAt: string }>(
    `SELECT current_database() AS database, current_setting('TimeZone') AS "timeZone",
            ${isoText("CURRENT_TIMESTAMP AT TIME ZONE 'UTC'")} AS "checkedAt"`,
  );
  const { applied, unresolved } = await appliedMigrations(client);
  const prices = await readPriceSchedules(client, applied);
  const scheduler = await readScheduler(client, applied);
  return {
    ...session.rows[0]!, unresolvedMigrations: unresolved, prices, scheduler,
    readyForMigrate: unresolved.length === 0 && !prices.needsPreparation && scheduler.otherJobs.length === 0,
  };
}

/** 引用价目的工单表由后续迁移陆续建立，尚未建立的表不会有引用。 */
async function assertSchedulesUnreferenced(client: Queryable, ids: string[]) {
  const references = [
    { table: 'OrderCustomerCharge', condition: `"priceBookId" = ANY($1::text[])
        OR "sourceRuleId" IN (SELECT id FROM "CustomerPriceRule" WHERE "priceBookId" = ANY($1::text[]))` },
    { table: 'OrderPriceVersionLock', condition: '"priceBookId" = ANY($1::text[])' },
  ];
  for (const { table, condition } of references) {
    const found = await client.query<{ exists: boolean }>('SELECT to_regclass($1) IS NOT NULL AS exists', [`"${table}"`]);
    if (!found.rows[0]!.exists) continue;
    const used = await client.query<{ count: number }>(`SELECT count(*)::int AS count FROM "${table}" WHERE ${condition}`, [ids]);
    if (used.rows[0]!.count > 0) throw new Error('预约版本已被工单引用，不能暂停，请先人工核对');
  }
}

async function writeAudit(client: Queryable, action: string, entityId: string, before: unknown, after: unknown) {
  await client.query(
    `INSERT INTO "BusinessAuditLog" (id, action, "entityType", "entityId", before, after, "requestMetadata", "createdAt")
     VALUES ($1, $2, 'CustomerPriceBook', $3, $4::jsonb, $5::jsonb, $6::jsonb, (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::timestamp(3))`,
    [randomUUID(), action, entityId, JSON.stringify(before), JSON.stringify(after),
      JSON.stringify({ source: AUDIT_SOURCE, reason: HOLD_REASON })],
  );
}

/** 停用预约并把当前版本的截止时间恢复为长期有效，形成各迁移都支持的单一时间线。 */
async function holdSchedules(client: Queryable, report: Awaited<ReturnType<typeof collectReport>>) {
  const { current, schedules, laterVersions } = report.prices;
  if (current.length !== 1) throw new Error('当前生效的加工费价目不是唯一一份，请先人工核对');
  const book = current[0]!;
  if (schedules.length > 0) await assertSchedulesUnreferenced(client, schedules.map((schedule) => schedule.id));
  const notesColumn = await client.query<{ structured: boolean }>(
    `SELECT format_type(atttypid, NULL) = 'jsonb' AS structured FROM pg_attribute
      WHERE attrelid = '"CustomerPriceBook"'::regclass AND attname = 'notes'`,
  );
  for (const schedule of schedules) {
    const control = {
      status: 'CANCELLED', changedBy: 'SYSTEM_MIGRATION', changedAt: report.checkedAt, reason: HOLD_REASON,
      previousEffectiveFrom: schedule.effectiveFrom, effectiveFrom: schedule.effectiveFrom,
    };
    // 更新时间改变后，历史修复迁移不会再把已停用的预约重新启用。
    await client.query(
      `UPDATE "CustomerPriceBook" SET "isActive" = FALSE, "updatedAt" = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::timestamp(3) WHERE id = $1`, [schedule.id],
    );
    // 备注仍是普通文本时保留原文，取消记录只写入审计。
    if (notesColumn.rows[0]!.structured) {
      await client.query(`UPDATE "CustomerPriceBook" SET notes = COALESCE(notes, '{}'::jsonb) || $2::jsonb WHERE id = $1`,
        [schedule.id, JSON.stringify({ scheduleControl: control, upgradeHold: { heldAt: report.checkedAt, predecessorId: book.id } })]);
    }
    await writeAudit(client, 'CANCEL_SCHEDULED_VERSION', schedule.id,
      { ...schedule, predecessor: book }, { isActive: false, predecessorEffectiveTo: null, control });
  }
  // 五档版本使用紧接的版本号；已有的预约或草稿移入单独的价目系列，版本号和内容不变。
  for (const version of laterVersions) {
    await client.query(
      `UPDATE "CustomerPriceBook" SET code = $2, "updatedAt" = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::timestamp(3) WHERE id = $1`, [version.id, HELD_SERIES_CODE],
    );
    await writeAudit(client, 'MOVE_VERSION_SERIES_FOR_UPGRADE', version.id, version, { ...version, code: HELD_SERIES_CODE });
  }
  if (book.effectiveTo !== null) {
    await client.query(
      `UPDATE "CustomerPriceBook" SET "effectiveTo" = NULL, "updatedAt" = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::timestamp(3) WHERE id = $1`, [book.id],
    );
    await writeAudit(client, 'EXTEND_VERSION_FOR_UPGRADE', book.id, book, { ...book, effectiveTo: null });
  }
}

export async function prepareLegacyUpgrade(options: { databaseUrl: string; confirmDatabase: string; writersStopped: boolean }) {
  const identity = postgresDatabaseIdentity(options.databaseUrl);
  if (!identity || identity.databaseName !== options.confirmDatabase || !options.writersStopped) {
    throw new Error('需要明确的目标库、一致的库名确认，并停止全部写入');
  }
  const client = new Client({ connectionString: options.databaseUrl });
  await client.connect();
  try {
    await client.query('BEGIN');
    let before: Awaited<ReturnType<typeof collectReport>>;
    try {
      await client.query(`SET LOCAL lock_timeout = '5s'`);
      await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [PRICE_RULE_SNAPSHOT_LOCK_KEY]);
      before = await collectReport(client);
      if (before.database !== options.confirmDatabase) throw new Error('实际连接的数据库与确认的库名不一致');
      if (before.unresolvedMigrations.length > 0) {
        throw new Error(`存在未处理的失败迁移：${before.unresolvedMigrations.join('、')}`);
      }
      if (before.prices.needsPreparation) await holdSchedules(client, before);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
    // 先前有预约时，空库兼容迁移没有生成五档版本；时间线整理后按原文件补做，原有核对条件全部保留。
    if (before.prices.replayFiveTier) {
      await client.query(readFileSync(`prisma/migrations/${FIVE_TIER_FRESH_MIGRATION}/migration.sql`, 'utf8'));
    }
    return { prepared: before.prices.needsPreparation, before, after: await readLegacyUpgradeReport(client) };
  } finally {
    await client.end();
  }
}

async function main() {
  const args = process.argv.slice(2);
  const databaseUrl = process.env.DATABASE_URL ?? '';
  if (args.length === 1 && args[0] === '--check') {
    if (!postgresDatabaseIdentity(databaseUrl)) throw new Error('DATABASE_URL 没有指向明确的数据库');
    const client = new Client({ connectionString: databaseUrl });
    await client.connect();
    try {
      const report = await readLegacyUpgradeReport(client);
      process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
      if (!report.readyForMigrate) process.exitCode = 1;
    } finally {
      await client.end();
    }
    return;
  }
  if (args.length !== 3 || args[0] !== '--confirm-database' || args[2] !== '--writers-stopped') {
    throw new Error('参数应为 --check，或 --confirm-database <目标库名> --writers-stopped');
  }
  const result = await prepareLegacyUpgrade({ databaseUrl, confirmDatabase: args[1]!, writersStopped: true });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  if (!result.after.readyForMigrate) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((error: unknown) => {
    console.error('旧库升级准备失败：', error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
