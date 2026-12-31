import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from 'pg';
import { describe, expect, it } from 'vitest';

import { renderTemplate } from '../render';

// 只在显式给出 DATABASE_URL 时运行；事务内临时表遮住应用表，结束即回滚。
const databaseUrl = process.env.DATABASE_URL;
const postgresDescribe = databaseUrl ? describe : describe.skip;
const migration = readFileSync(
  join(
    process.cwd(),
    'prisma/migrations/20261218132447_daily_salary_template_work_date/migration.sql',
  ),
  'utf8',
);
const LEGACY_DEFAULT = '**今日师傅日薪结算完成**\n师傅数：{workerCount}\n总金额：¥{totalAmount}';
const CUSTOM = '**今日工资**\n师傅数：{workerCount}';

postgresDescribe('师傅日薪汇总默认模板升级 · PostgreSQL', () => {
  it('旧默认原文改为写明工作日期，管理员自定义模板与开关通道不动', async () => {
    const client = new Client({ connectionString: databaseUrl });
    await client.connect();
    try {
      await client.query('BEGIN');
      await client.query("SET LOCAL statement_timeout TO '10s'");
      await client.query(`
        CREATE TEMP TABLE "NotificationRule" (
          "id" TEXT PRIMARY KEY,
          "eventType" TEXT NOT NULL,
          "messageTemplate" TEXT NOT NULL,
          "isActive" BOOLEAN NOT NULL,
          "channelIds" TEXT[] NOT NULL,
          "updatedAt" TIMESTAMPTZ NOT NULL
        ) ON COMMIT DROP
      `);
      const stamp = new Date('2026-12-01T00:00:00Z');
      for (const [id, eventType, template] of [
        ['legacy', 'DAILY_WORKER_SALARY', LEGACY_DEFAULT],
        ['custom', 'DAILY_WORKER_SALARY', CUSTOM],
        ['other', 'OUTSOURCE_OVERDUE', LEGACY_DEFAULT],
      ]) {
        await client.query(
          `INSERT INTO "NotificationRule" VALUES ($1, $2, $3, true, ARRAY['c1'], $4)`,
          [id, eventType, template, stamp],
        );
      }

      await client.query(migration);

      const { rows } = await client.query<{
        id: string;
        messageTemplate: string;
        isActive: boolean;
        channelIds: string[];
        updatedAt: Date;
      }>(`SELECT * FROM "NotificationRule" ORDER BY "id"`);
      const byId = Object.fromEntries(rows.map((row) => [row.id, row]));

      const upgraded = renderTemplate(byId.legacy.messageTemplate, {
        date: '2026-11-23',
        workerCount: 1,
        totalAmount: '100.00',
      });
      expect(upgraded).toBe(
        '**师傅日薪结算完成**\n工作日期：2026-11-23\n师傅数：1\n总金额：¥100.00',
      );
      expect(byId.legacy.isActive).toBe(true);
      expect(byId.legacy.channelIds).toEqual(['c1']);
      expect(byId.legacy.updatedAt.getTime()).not.toBe(stamp.getTime());

      expect(byId.custom.messageTemplate).toBe(CUSTOM);
      expect(byId.custom.updatedAt.getTime()).toBe(stamp.getTime());
      expect(byId.other.messageTemplate).toBe(LEGACY_DEFAULT);
    } finally {
      await client.query('ROLLBACK');
      await client.end();
    }
  });
});
