import { randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { readLegacyUpgradeReport } from '../prepare-legacy-upgrade';
import { canCreateLegacyDatabase, LegacyDatabases, withClient } from './legacy-database';

const databaseDescribe = canCreateLegacyDatabase ? describe : describe.skip;
const RETIRE_MIGRATION = '20260822102000_retire_database_http_scheduler';

/** 取出启用指南中含指定内容的完整 SQL 语句，直接执行文档原文。 */
function runbookStatement(pattern: RegExp): string {
  const runbook = readFileSync('docs/pigsty-production-activation-runbook.md', 'utf8');
  const statements = [...runbook.matchAll(/```sql\n([\s\S]*?)```/gu)]
    .flatMap((block) => block[1]!.split(/(?<=;)\n/u)).map((statement) => statement.trim());
  const matches = statements.filter((statement) => pattern.test(statement));
  expect(matches).toHaveLength(1);
  return matches[0]!;
}

/** 模拟 pg_cron 的任务目录：普通账号只能看到自己建立的任务。 */
async function createCronCatalog(client: Client, databaseName: string, otherOwner: string): Promise<void> {
  await client.query(`
    CREATE SCHEMA cron;
    CREATE TABLE cron.job (
      jobid bigint PRIMARY KEY, schedule text NOT NULL DEFAULT '0 1 * * *', command text NOT NULL,
      nodename text NOT NULL DEFAULT 'localhost', nodeport integer NOT NULL DEFAULT 5432,
      database text NOT NULL, username text NOT NULL, active boolean NOT NULL DEFAULT true, jobname text
    );
    ALTER TABLE cron.job ENABLE ROW LEVEL SECURITY;
    CREATE POLICY cron_job_policy ON cron.job USING (username = current_user);
    CREATE FUNCTION cron.unschedule(target bigint) RETURNS boolean LANGUAGE sql AS
      'DELETE FROM cron.job WHERE jobid = target RETURNING true';
    GRANT USAGE ON SCHEMA cron TO PUBLIC;
    GRANT SELECT, DELETE ON cron.job TO PUBLIC;
  `);
  const call = (path: string) => `SELECT net.http_post(url := current_setting('app.erp_base_url', true) || '${path}')`;
  const jobs: Array<[number, string | null, string, string, string]> = [
    [1, 'erp-daily-salary', call('/api/cron/daily-salary'), databaseName, 'postgres'],
    [2, 'erp-order-overdue', call('/api/cron/order-overdue'), databaseName, 'postgres'],
    [3, 'warehouse-nightly', `SELECT net.http_post(url := 'https://warehouse.internal/api/cron/refresh')`, databaseName, otherOwner],
    [4, 'erp-daily-salary', call('/api/cron/daily-salary'), 'erp_staging', otherOwner],
    [5, 'erp-warehouse-sync', 'SELECT warehouse.sync()', databaseName, otherOwner],
    [6, 'vacuum-nightly', 'VACUUM', databaseName, otherOwner],
    [7, null, call('/api/cron/daily-salary'), databaseName, otherOwner],
  ];
  for (const [jobid, jobname, command, database, username] of jobs) {
    await client.query('INSERT INTO cron.job (jobid, jobname, command, database, username) VALUES ($1, $2, $3, $4, $5)', [jobid, jobname, command, database, username]);
  }
}

const remainingJobs = async (client: Client) =>
  (await client.query<{ jobid: string }>('SELECT jobid FROM cron.job ORDER BY jobid')).rows.map((row) => Number(row.jobid));

databaseDescribe('停用数据库定时调度', () => {
  const databases = new LegacyDatabases();
  const otherOwner = `legacy_cron_other_${randomBytes(6).toString('hex')}`;
  const migrationOwner = `legacy_cron_erp_${randomBytes(6).toString('hex')}`;
  beforeAll(async () => {
    await databases.prepareTemplate(RETIRE_MIGRATION);
    await withClient(process.env.DATABASE_URL!, (client) => client.query(`CREATE ROLE ${otherOwner}; CREATE ROLE ${migrationOwner}`));
  }, 120_000);
  afterAll(async () => {
    await databases.dropAll();
    await withClient(process.env.DATABASE_URL!, (client) => client.query(`DROP ROLE IF EXISTS ${otherOwner}; DROP ROLE IF EXISTS ${migrationOwner}`));
  }, 120_000);

  async function withCatalog(run: (client: Client) => Promise<void>): Promise<void> {
    const { databaseUrl, databaseName } = await databases.clone('UTC');
    await withClient(databaseUrl, async (client) => {
      await createCronCatalog(client, databaseName, otherOwner);
      await run(client);
    });
  }

  it('按启用指南清理时只取消本库的 ERP 任务', () => withCatalog(async (client) => {
    await client.query(runbookStatement(/SELECT cron\.unschedule\(/u));
    expect(await remainingJobs(client)).toEqual([3, 4, 5, 6, 7]);
    const verification = await client.query(runbookStatement(/remaining_erp_jobs/u));
    expect(verification.rows).toEqual([{ remaining_erp_jobs: 0 }]);
  }), 120_000);

  it('指南的核对清单与历史迁移实际会取消的任务一致，并标出归属', () => withCatalog(async (client) => {
    const review = await client.query<{ jobid: string; owned_by_erp: boolean }>(runbookStatement(/owned_by_erp/u));
    expect(review.rows.map((row) => [Number(row.jobid), row.owned_by_erp])).toEqual([[1, true], [2, true], [3, false], [4, false], [7, false]]);

    await client.query(readFileSync(`prisma/migrations/${RETIRE_MIGRATION}/migration.sql`, 'utf8'));
    expect(await remainingJobs(client)).toEqual([5, 6]);
  }), 120_000);

  it('升级前检查发现其他应用的任务时阻止升级，改用看不到这些任务的账号后可继续且任务保留', () => withCatalog(async (client) => {
    const blocked = await readLegacyUpgradeReport(client);
    expect(blocked.readyForMigrate).toBe(false);
    expect(blocked.scheduler.erpJobs.map((job) => job.jobid)).toEqual(['1', '2']);
    expect(blocked.scheduler.otherJobs.map((job) => [job.jobid, job.jobname, job.username])).toEqual([
      ['3', 'warehouse-nightly', otherOwner], ['4', 'erp-daily-salary', otherOwner], ['7', null, otherOwner],
    ]);
    expect(JSON.stringify(blocked)).not.toContain('net.http_post');

    await client.query(runbookStatement(/SELECT cron\.unschedule\(/u));
    await client.query(`GRANT SELECT ON ALL TABLES IN SCHEMA public TO ${migrationOwner}; SET ROLE ${migrationOwner}`);
    expect(await readLegacyUpgradeReport(client)).toMatchObject({ readyForMigrate: true, scheduler: { erpJobs: [], otherJobs: [] } });
    const migration = readFileSync(`prisma/migrations/${RETIRE_MIGRATION}/migration.sql`, 'utf8');
    await client.query(/DO \$migration\$[\s\S]*?\$migration\$;/u.exec(migration)![0]);
    await client.query('RESET ROLE');
    expect(await remainingJobs(client)).toEqual([3, 4, 5, 6, 7]);
  }), 120_000);
});
