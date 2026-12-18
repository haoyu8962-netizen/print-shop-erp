import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { Client } from 'pg';
import { expect, it } from 'vitest';

const url = process.env.DATABASE_URL;
const disposableDatabase = Boolean(url && /(?:^|_)(?:e2e|test|ci)(?:_|$)/.test(new URL(url).pathname.slice(1)));
const migration = readFileSync(path.join(process.cwd(), 'prisma/migrations/20261217094500_order_item_design_client_upload_id/migration.sql'), 'utf8');

it.skipIf(!disposableDatabase)('旧库升级后已有的同款式多个文件原样保留，新登记按款式和编号只保存一份', async () => {
  const schema = `design_upload_${randomUUID().replaceAll('-', '')}`;
  const db = new Client({ connectionString: url });
  await db.connect();
  try {
    await db.query('BEGIN');
    await db.query(`CREATE SCHEMA "${schema}"`);
    await db.query(`SET LOCAL search_path TO "${schema}", public`);
    await db.query(`
      CREATE TABLE "${schema}"."OrderItemDesign" (id TEXT PRIMARY KEY, "orderItemId" TEXT NOT NULL, "fileName" TEXT NOT NULL);
      INSERT INTO "OrderItemDesign" VALUES ('old-1', 'item-1', '正面.png'), ('old-2', 'item-1', '正面.png'), ('old-3', 'item-2', '背面.png');
    `);
    await db.query(migration);
    const rows = await db.query('SELECT id, "clientUploadId" FROM "OrderItemDesign" ORDER BY id');
    expect(rows.rows).toEqual(['old-1', 'old-2', 'old-3'].map((id) => ({ id, clientUploadId: null })));

    // 旧代码不写编号，仍可继续登记。
    await db.query(`INSERT INTO "OrderItemDesign" (id, "orderItemId", "fileName") VALUES ('old-code', 'item-1', '正面.png')`);
    await db.query(`INSERT INTO "OrderItemDesign" VALUES ('new-1', 'item-1', '正面.png', 'upload-1'), ('new-2', 'item-2', '正面.png', 'upload-1')`);
    await expect(db.query(`INSERT INTO "OrderItemDesign" VALUES ('new-3', 'item-1', '正面.png', 'upload-1')`))
      .rejects.toMatchObject({ code: '23505', constraint: 'OrderItemDesign_orderItemId_clientUploadId_key' });
  } finally {
    await db.query('ROLLBACK');
    await db.end();
  }
});
