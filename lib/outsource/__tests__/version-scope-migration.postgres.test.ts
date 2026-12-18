import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Client } from 'pg';
import { expect, it } from 'vitest';

const url = process.env.DATABASE_URL;
const isolated = !!url && url === process.env.E2E_DATABASE_URL && new URL(url).pathname.slice(1) === process.env.E2E_DATABASE_CONFIRM_DATABASE && /_e2e_/.test(new URL(url).pathname);
const migration = readFileSync(path.join(process.cwd(), 'prisma/migrations/20261217002200_order_outsource_scope/migration.sql'), 'utf8');

it.skipIf(!isolated)('旧库升级只为履约中的工单补外协范围，并排除投产后才改为外协的工艺', async () => {
  const schema = `outsource_scope_${randomUUID().replaceAll('-', '')}`;
  const db = new Client({ connectionString: url });
  await db.connect();
  try {
    await db.query('BEGIN');
    await db.query(`CREATE SCHEMA "${schema}"`);
    // 临时 schema 只含本迁移读写的列，类型沿用正式表的枚举。
    await db.query(`SET LOCAL search_path TO "${schema}", public`);
    await db.query(`
      CREATE TABLE "${schema}"."Order" (id TEXT PRIMARY KEY, status "OrderStatus" NOT NULL, "workOrderVersion" INT NOT NULL DEFAULT 1, "settlementType" "OrderSettlementType" NOT NULL, "requiresOutsource" BOOLEAN NOT NULL, "completedAt" TIMESTAMP, "scheduledAt" TIMESTAMP);
      CREATE TABLE "${schema}"."OrderItem" (id TEXT PRIMARY KEY, "orderId" TEXT NOT NULL, quantity INT NOT NULL, crafts TEXT[] NOT NULL);
      CREATE TABLE "${schema}"."Craft" (id TEXT PRIMARY KEY, "isOutsource" BOOLEAN NOT NULL);
      CREATE TABLE "${schema}"."ProductionProgressStep" ("orderId" TEXT, "workOrderVersion" INT, "craftId" TEXT);
      CREATE TABLE "${schema}"."OutsourceOrder" (id TEXT PRIMARY KEY, "orderId" TEXT, status "OutsourceStatus" NOT NULL);
      CREATE TABLE "${schema}"."OutsourceOrderItemSnapshot" ("outsourceOrderId" TEXT, "orderItemId" TEXT, quantity INT);
      INSERT INTO "Craft" VALUES ('print', TRUE), ('flipped', TRUE), ('inhouse', FALSE);
      INSERT INTO "Order" (id, "settlementType", status, "workOrderVersion", "requiresOutsource", "completedAt", "scheduledAt") VALUES
        ('running', 'EXTERNAL_SALES', 'RELEASED', 1, TRUE, NULL, now()),
        ('has-step', 'EXTERNAL_SALES', 'RELEASED', 2, TRUE, NULL, now()),
        ('completed', 'EXTERNAL_SALES', 'PACKING', 1, TRUE, now(), now()),
        ('completed-partial', 'EXTERNAL_SALES', 'PACKING', 1, TRUE, now(), now()),
        ('no-outsource', 'EXTERNAL_SALES', 'FOILING', 3, FALSE, NULL, now()),
        ('held-before-release', 'EXTERNAL_SALES', 'ON_HOLD', 1, FALSE, NULL, NULL),
        ('confirmed', 'EXTERNAL_SALES', 'CONFIRMED', 1, FALSE, NULL, NULL),
        ('settled', 'EXTERNAL_SALES', 'SETTLED', 1, TRUE, now(), now());
      INSERT INTO "OrderItem" SELECT id || '-1', id, 1000, ARRAY['print'] FROM "Order";
      INSERT INTO "OrderItem" SELECT id || '-2', id, 1000, ARRAY['flipped', 'inhouse'] FROM "Order";
      INSERT INTO "ProductionProgressStep" VALUES ('has-step', 2, 'flipped'), ('running', 0, 'flipped');
      INSERT INTO "OutsourceOrder" SELECT 'out-' || id, id, 'RECEIVED' FROM "Order" WHERE "requiresOutsource";
      INSERT INTO "OutsourceOrder" VALUES ('cancelled', 'completed', 'CANCELLED');
      INSERT INTO "OutsourceOrderItemSnapshot" SELECT 'out-' || id, id || '-1', 1000 FROM "Order" WHERE "requiresOutsource";
      INSERT INTO "OutsourceOrderItemSnapshot" VALUES ('cancelled', 'completed-2', 1000), ('out-completed-partial', 'completed-partial-2', 999);
    `);
    await db.query(migration);
    const rows = await db.query('SELECT id, "outsourceCraftIds", "outsourceScopeVersion" FROM "Order"');
    expect(Object.fromEntries(rows.rows.map((row) => [row.id, [row.outsourceScopeVersion, row.outsourceCraftIds]]))).toEqual({
      running: [1, ['flipped', 'print']],
      'has-step': [2, ['print']],
      completed: [1, ['print']],
      'completed-partial': [1, ['print']],
      'no-outsource': [3, []],
      'held-before-release': [null, []],
      confirmed: [null, []],
      settled: [null, []],
    });
  } finally {
    await db.query('ROLLBACK');
    await db.end();
  }
});
