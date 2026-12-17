import { createHash, randomBytes } from 'node:crypto';
import { PrismaPg } from '@prisma/adapter-pg';
import { Client } from 'pg';
import { describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '../../../generated/prisma/client';
import { databasePoolConfig } from '../../database-session';
import type { PieceworkPriceBookManifest } from '../piecework-price-book-admin';

const holder = vi.hoisted(() => ({ client: null as PrismaClient | null }));
vi.mock('@/lib/db', () => ({ get db() { return holder.client!; } }));
vi.mock('server-only', () => ({}));

import { createPieceworkDraft, publishSavedPieceworkDraft, savePieceworkDraft } from '../piecework-admin';
import { publishPieceworkPriceBook } from '../piecework-price-book-admin';
import { seedPieceworkPriceBookV1Placeholder } from '../piecework-price-book-seed';

const databaseUrl = process.env.DATABASE_URL;
const postgresDescribe = databaseUrl ? describe : describe.skip;
const tables = ['User', 'PieceworkPriceBook', 'PieceworkPriceRule', 'PieceworkCancellation', 'BusinessAuditLog'];
const actor = { id: 'packing-admin', username: 'packing-admin', displayName: '工价管理员', role: 'ADMIN' as const };

/** 统一工价全库共用一条版本链，因此复制所需表和已安装的触发器到独立 schema。 */
async function withPriceBookSchema(run: (client: PrismaClient) => Promise<void>) {
  const schema = `optional_packing_draft_${randomBytes(6).toString('hex')}`;
  const observer = new Client({ connectionString: databaseUrl });
  const pool = databasePoolConfig(databaseUrl!);
  const client = new PrismaClient({ adapter: new PrismaPg({
    ...pool, max: 2, options: `${pool.options} -c search_path=${schema},public`,
  }, { schema }) });
  await observer.connect();
  try {
    // Prisma 按配置的 schema 限定枚举类型，因此枚举、约束和触发器都按已安装的定义重建一份。
    const enums = await observer.query<{ name: string; labels: string }>(`SELECT t.typname AS name, string_agg(quote_literal(e.enumlabel), ',' ORDER BY e.enumsortorder) AS labels
      FROM pg_type t JOIN pg_enum e ON e.enumtypid = t.oid WHERE t.typnamespace = 'public'::regnamespace GROUP BY t.typname`);
    const columns = await observer.query<{ table: string; column: string; type: string; fallback: string | null }>(`SELECT c.relname AS table, a.attname AS column, format_type(a.atttypid, NULL) AS type, pg_get_expr(d.adbin, d.adrelid) AS fallback
      FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid JOIN pg_type t ON a.atttypid IN (t.oid, t.typarray) LEFT JOIN pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum
      WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY($1::text[]) AND a.attnum > 0 AND t.typtype = 'e'`, [tables]);
    const constraints = await observer.query<{ table: string; name: string; definition: string }>(`SELECT c.relname AS table, r.conname AS name, pg_get_constraintdef(r.oid) AS definition
      FROM pg_constraint r JOIN pg_class c ON c.oid = r.conrelid WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY($1::text[]) AND r.contype IN ('p', 'u', 'x', 'c')`, [tables]);
    const indexes = await observer.query<{ definition: string }>(`SELECT pg_get_indexdef(i.indexrelid) AS definition FROM pg_index i JOIN pg_class c ON c.oid = i.indrelid
      WHERE c.relnamespace = 'public'::regnamespace AND c.relname = ANY($1::text[]) AND i.indisunique AND NOT EXISTS (SELECT 1 FROM pg_constraint r WHERE r.conindid = i.indexrelid)`, [tables]);
    const triggers = await observer.query<{ definition: string }>(`SELECT pg_get_triggerdef(t.oid) AS definition FROM pg_trigger t
      JOIN pg_class c ON c.oid = t.tgrelid WHERE c.relnamespace = 'public'::regnamespace AND NOT t.tgisinternal AND c.relname = ANY($1::text[])`, [['PieceworkPriceBook', 'PieceworkPriceRule']]);
    expect(triggers.rows.length).toBeGreaterThanOrEqual(4);
    await observer.query(`CREATE SCHEMA "${schema}"; SET search_path TO "${schema}", public`);
    for (const { name, labels } of enums.rows) await observer.query(`CREATE TYPE "${schema}"."${name}" AS ENUM (${labels})`);
    for (const table of tables) await observer.query(`CREATE TABLE "${schema}"."${table}" (LIKE public."${table}" INCLUDING DEFAULTS)`);
    for (const { table, column, type, fallback } of columns.rows) {
      await observer.query(`ALTER TABLE "${table}" ALTER "${column}" DROP DEFAULT, ALTER "${column}" TYPE ${type} USING "${column}"::text::${type}`);
      if (fallback) await observer.query(`ALTER TABLE "${table}" ALTER "${column}" SET DEFAULT ${fallback}`);
    }
    for (const { table, name, definition } of constraints.rows) await observer.query(`ALTER TABLE "${table}" ADD CONSTRAINT "${name}" ${definition}`);
    for (const { definition } of [...indexes.rows, ...triggers.rows]) await observer.query(definition.replace(' ON public.', ` ON "${schema}".`));
    await client.user.create({ data: { ...actor, password: 'not-a-login-hash' } });
    holder.client = client;
    await run(client);
  } finally {
    holder.client = null;
    await client.$disconnect();
    await observer.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
    await observer.end();
  }
}

const combinations = [
  { name: '只填装盒', bag: '', box: '0.2500' },
  { name: '只填入袋', bag: '0.1100', box: '' },
  { name: '入袋和装盒都填', bag: '0.1100', box: '0.2500' },
  { name: '入袋和装盒都留空', bag: '', box: '' },
];
const packingOf = ({ bag, box }: { bag: string; box: string }) => [
  ...(bag ? [{ unit: 'PER_BAG', amount: bag }] : []), ...(box ? [{ unit: 'PER_BOX', amount: box }] : []),
];
async function storedPacking(client: PrismaClient, version: number) {
  const book = await client.pieceworkPriceBook.findUniqueOrThrow({ where: { version }, include: { rules: { orderBy: { unit: 'asc' } } } });
  return { status: book.status, ruleCount: book.rules.length,
    packing: book.rules.filter((rule) => rule.operationType === 'PACKING').map((rule) => ({ unit: rule.unit, amount: rule.amount?.toFixed(4) ?? null })) };
}
async function saveDraft(values: { bag: string; box: string }) {
  const draft = await createPieceworkDraft(actor);
  return savePieceworkDraft({ version: draft.version, updatedAt: draft.updatedAt, partial: '0.0070', partialSmall: '12', partialSetup: '5',
    full: '0.0100', fullSmall: '20', fullSetup: '10', bag: values.bag, box: values.box, effectiveFrom: '', sourceName: '包装选填回归', publishNote: '核对包装工价' }, actor);
}
function manifest(version: number, values: { bag: string; box: string }): PieceworkPriceBookManifest {
  return { schemaVersion: 1, priceBookVersion: version, effectiveFrom: null, sourceName: '命令发布回归', publishNote: '核对包装工价', rules: [
    { operationType: 'PARTIAL', unit: 'PER_PASS', amount: '0.0070', smallOrderAmount: '12', setupAmount: '5' },
    { operationType: 'FULL', unit: 'PER_PIECE', amount: '0.0100', smallOrderAmount: '20', setupAmount: '10' },
    ...(values.bag ? [{ operationType: 'PACKING' as const, unit: 'PER_BAG' as const, amount: values.bag }] : []),
    ...(values.box ? [{ operationType: 'PACKING' as const, unit: 'PER_BOX' as const, amount: values.box }] : []),
  ] };
}
function publishManifest(input: PieceworkPriceBookManifest, expectedDraftUpdatedAt: Date) {
  return publishPieceworkPriceBook({ manifest: input, actor, expectedDraftUpdatedAt, effectiveImmediately: true,
    sourceSha256: createHash('sha256').update(JSON.stringify(input)).digest('hex') });
}

postgresDescribe('统一工价的包装选填项 · PostgreSQL', () => {
  it.each(combinations)('$name：页面保存的草稿可以发布', async (values) => {
    await withPriceBookSchema(async (client) => {
      const saved = await saveDraft(values);
      const receipt = await publishSavedPieceworkDraft({ version: saved.version, updatedAt: saved.updatedAt }, actor);
      expect(receipt.outcome).toBe('PUBLISHED');
      expect(await storedPacking(client, 1)).toEqual({ status: 'PUBLISHED', ruleCount: 2 + packingOf(values).length, packing: packingOf(values) });
      expect(await client.businessAuditLog.count({ where: { action: 'PUBLISH_VERSION', entityId: receipt.bookId } })).toBe(1);
      expect((await publishSavedPieceworkDraft({ version: saved.version, updatedAt: saved.updatedAt }, actor)).outcome).toBe('ALREADY_PUBLISHED');
    });
  }, 60_000);

  it.each(combinations)('$name：命令可以发布首版占位草稿和后续版本', async (values) => {
    await withPriceBookSchema(async (client) => {
      const placeholder = await createPieceworkDraft(actor);
      await publishManifest(manifest(1, values), new Date(placeholder.updatedAt));
      expect(await storedPacking(client, 1)).toEqual({ status: 'PUBLISHED', ruleCount: 2 + packingOf(values).length, packing: packingOf(values) });
      const current = await client.pieceworkPriceBook.findUniqueOrThrow({ where: { version: 1 } });
      await publishManifest(manifest(2, values), current.updatedAt);
      expect(await storedPacking(client, 2)).toEqual({ status: 'PUBLISHED', ruleCount: 2 + packingOf(values).length, packing: packingOf(values) });
      expect((await client.pieceworkPriceBook.findUniqueOrThrow({ where: { version: 1 } })).effectiveTo).not.toBeNull();
    });
  }, 60_000);

  it.each(combinations)('$name：重新初始化保留已编辑的首版草稿，仍可发布', async (values) => {
    await withPriceBookSchema(async (client) => {
      const saved = await saveDraft(values);
      const before = await client.pieceworkPriceBook.findUniqueOrThrow({ where: { version: 1 }, include: { rules: { orderBy: { id: 'asc' } } } });
      expect(await seedPieceworkPriceBookV1Placeholder(client)).toMatchObject({ status: 'DRAFT', createdBook: false, createdRules: 0 });
      expect(await client.pieceworkPriceBook.findUniqueOrThrow({ where: { version: 1 }, include: { rules: { orderBy: { id: 'asc' } } } })).toEqual(before);
      expect((await publishSavedPieceworkDraft({ version: saved.version, updatedAt: saved.updatedAt }, actor)).outcome).toBe('PUBLISHED');
      expect((await storedPacking(client, 1)).packing).toEqual(packingOf(values));
    });
  }, 60_000);

  it('重新初始化补齐首版草稿缺少的烫金规则，不处理包装规则', async () => {
    await withPriceBookSchema(async (client) => {
      expect(await seedPieceworkPriceBookV1Placeholder(client)).toMatchObject({ status: 'DRAFT', createdBook: true, createdRules: 3 });
      await client.pieceworkPriceRule.deleteMany({ where: { operationType: { not: 'PARTIAL' } } });
      expect(await seedPieceworkPriceBookV1Placeholder(client)).toMatchObject({ createdBook: false, createdRules: 1 });
      const rules = await client.pieceworkPriceRule.findMany({ orderBy: { operationType: 'asc' }, select: { operationType: true, unit: true, amount: true } });
      expect(rules).toEqual([{ operationType: 'PARTIAL', unit: 'PER_PASS', amount: null }, { operationType: 'FULL', unit: 'PER_PIECE', amount: null }]);
    });
  }, 60_000);

  it('命令不会丢弃草稿中已填写的包装工价', async () => {
    await withPriceBookSchema(async (client) => {
      const saved = await saveDraft({ bag: '0.1100', box: '' });
      await expect(publishManifest(manifest(1, { bag: '', box: '0.2500' }), new Date(saved.updatedAt))).rejects.toThrow('草稿工价与发布规则不一致');
      expect(await storedPacking(client, 1)).toEqual({ status: 'DRAFT', ruleCount: 3, packing: [{ unit: 'PER_BAG', amount: '0.1100' }] });
    });
  }, 60_000);
});
