import { randomUUID } from 'node:crypto';
import bcrypt from 'bcryptjs';
import { E2E_PASSWORD } from './global-setup';
import { withLedgerDb } from './release-ledger-fixtures';

/** Only the actor is seeded. Every master-data mutation under test uses its UI. */
export async function seedMasterDataAdmin() {
  const suffix = randomUUID().slice(0, 8);
  const username = `e2e-master-${suffix}`;
  const password = await bcrypt.hash(E2E_PASSWORD, 10);
  await withLedgerDb((db) => db.query(
    `INSERT INTO "User" (id,username,password,role,"displayName","updatedAt")
     VALUES ($1::text,$1::text::citext,$2,'ADMIN',$3,NOW())`,
    [username, password, `主数据验收${suffix}`],
  ));
  return { username, suffix };
}

/** 入职日期为空的包装工，用于验证只改电话不会补填入职日期。 */
export async function seedWorkerWithoutEmploymentStart() {
  const suffix = randomUUID().slice(0, 8);
  const username = `e2e-nostart-${suffix}`;
  const password = await bcrypt.hash(E2E_PASSWORD, 10);
  const id = await withLedgerDb(async (db) => (await db.query<{ id: string }>(
    `INSERT INTO "User" (id,username,password,role,"workerType","employmentType","displayName","updatedAt")
     VALUES ($1::text,$1::text::citext,$2,'WORKER','PACKER','FULL_TIME',$3,NOW()) RETURNING id`,
    [username, password, `无入职日${suffix}`],
  )).rows[0]!.id);
  return { id, username, suffix };
}

export async function readEmploymentStart(id: string) {
  return withLedgerDb(async (db) => (await db.query<{ start: string | null; phone: string | null }>(
    `SELECT "employmentStartDate"::text AS start, phone FROM "User" WHERE id=$1`, [id],
  )).rows[0]);
}

const MASTER_READS = {
  account: 'SELECT id,username,"displayName",phone,role,"workerType","isActive","createdAt" FROM "User" WHERE id=$1',
  category: 'SELECT id,path,name,"legacyCategory","sortOrder","isActive","createdAt" FROM "ProductCategoryNode" WHERE id=$1',
  craft: 'SELECT id,code,name,"isOutsource","sortOrder","isActive","createdAt" FROM "Craft" WHERE id=$1',
  paper: 'SELECT id,code,name,category,specification,unit,"outOfStock","isActive","createdAt" FROM "Material" WHERE id=$1',
  product: 'SELECT id,code,name,category,"categoryNodeId",specification,"paperType","isActive","createdAt" FROM "Product" WHERE id=$1',
} as const;

export async function readMasterRow(kind: keyof typeof MASTER_READS, id: string) {
  return withLedgerDb(async (db) => (await db.query<Record<string, unknown>>(MASTER_READS[kind], [id])).rows[0]);
}

export async function readProductStatusAudits(productId: string) {
  return withLedgerDb(async (db) => (await db.query(
    `SELECT action,"actorUsername",before,after,"requestMetadata" FROM "BusinessAuditLog"
     WHERE "entityType"='Product' AND "entityId"=$1 AND action IN ('PRODUCT_ACTIVATE','PRODUCT_DEACTIVATE')
     ORDER BY "createdAt",id`, [productId],
  )).rows);
}
