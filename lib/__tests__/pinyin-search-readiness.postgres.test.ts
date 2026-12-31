import type { Client } from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  canCreateLegacyDatabase,
  deployMigrations,
  LegacyDatabases,
  withClient,
} from '../../scripts/maintenance/__tests__/legacy-database';

const MIGRATION = '20261218000200_pinyin_generated_column_readiness';
const databaseDescribe = canCreateLegacyDatabase ? describe : describe.skip;

// 测试机没有拼音扩展包。在一次性数据库里登记扩展名，并用同名函数按相同格式返回少量汉字的拼音。
const INSTALL_EXTENSION_STAND_IN = `
  SET allow_system_table_mods = on;
  INSERT INTO pg_extension (oid, extname, extowner, extnamespace, extrelocatable, extversion)
  SELECT 4000000000, 'pg_pinyin', 10, 'public'::regnamespace, false, 'test';
  RESET allow_system_table_mods;
  CREATE FUNCTION public.pinyin_char_romanize(input text) RETURNS text
  LANGUAGE sql IMMUTABLE STRICT AS $fn$
    SELECT replace(replace(replace(replace(input,
      '铜', '|tong| '), '版', '|ban| '), '纸', '|zhi| '), '红', '|hong| ')
  $fn$;
`;

const SEED_OLD_ROWS = `
  INSERT INTO "Material" (id, code, name, category, unit, "updatedAt")
    VALUES ('m1', 'PIN-M1', '铜版红纸', 'PAPER', '张', now()), ('m2', 'PIN-M2', '红纸', 'PAPER', '张', now());
  INSERT INTO "Party" (id, code, type, name, "updatedAt")
    VALUES ('p1', 'PIN-P1', 'SUPPLIER', '红纸', now());
`;

async function readiness(client: Client) {
  const { rows } = await client.query(
    'SELECT surface_key, ready_for_search, blockers FROM app_ops.search_index_readiness ORDER BY surface_key',
  );
  return Object.fromEntries(
    rows.map((row) => [row.surface_key, { ready: row.ready_for_search, blockers: row.blockers }]),
  );
}

async function generatedColumns(client: Client): Promise<string[]> {
  const { rows } = await client.query(`
    SELECT table_name || '.' || column_name AS name FROM information_schema.columns
    WHERE table_schema = 'public' AND column_name LIKE 'searchPinyin%' AND is_generated = 'ALWAYS'
    ORDER BY 1`);
  return rows.map((row) => row.name);
}

const ALL_COLUMNS = ['Material', 'Order', 'Party', 'Product'].flatMap((table) => [
  `${table}.searchPinyin`,
  `${table}.searchPinyinInitials`,
]);

databaseDescribe('后装拼音扩展 · PostgreSQL', () => {
  const databases = new LegacyDatabases();

  beforeAll(async () => {
    await databases.prepareTemplate(MIGRATION);
  }, 300_000);
  afterAll(async () => {
    await databases.dropAll();
  }, 60_000);

  async function searchMaterials(databaseUrl: string, q: string): Promise<string[]> {
    vi.resetModules();
    vi.stubEnv('DATABASE_URL', databaseUrl);
    vi.stubGlobal('__prisma', undefined);
    const { listMaterialsPage } = await import('../material');
    const { db } = await import('../db');
    try {
      const result = await listMaterialsPage({ q, page: 1, pageSize: 50, sort: 'default', direction: 'asc' });
      return result.rows.map((row) => row.name).sort();
    } finally {
      await db.$disconnect();
      vi.unstubAllEnvs();
      vi.unstubAllGlobals();
    }
  }

  it('升级前已后装扩展：升级后旧资料能按全拼、简拼和中文查到', async () => {
    const { databaseUrl } = await databases.clone('UTC');
    await withClient(databaseUrl, async (client) => {
      await client.query(SEED_OLD_ROWS);
      await client.query(INSTALL_EXTENSION_STAND_IN);
      expect(await generatedColumns(client)).toEqual([]);
    });
    expect(await searchMaterials(databaseUrl, '铜版红')).toEqual(['铜版红纸']);
    expect(await searchMaterials(databaseUrl, 'tongbanhong')).toEqual([]);

    expect(await deployMigrations(databaseUrl)).toBeNull();

    await withClient(databaseUrl, async (client) => {
      expect(await generatedColumns(client)).toEqual(ALL_COLUMNS);
      for (const surface of Object.values(await readiness(client))) {
        expect(surface).toEqual({ ready: true, blockers: [] });
      }
      const party = await client.query(
        `SELECT name FROM "Party" WHERE "searchPinyin" LIKE '%hongzhi%' AND "searchPinyinInitials" LIKE '%hz%'`,
      );
      expect(party.rows).toEqual([{ name: '红纸' }]);
      await client.query(`UPDATE "Material" SET name = '红版纸' WHERE id = 'm2'`);
    });
    expect(await searchMaterials(databaseUrl, 'tongbanhong')).toEqual(['铜版红纸']);
    expect(await searchMaterials(databaseUrl, 'tbhz')).toEqual(['铜版红纸']);
    expect(await searchMaterials(databaseUrl, '铜版红')).toEqual(['铜版红纸']);
    expect(await searchMaterials(databaseUrl, 'hongbanzhi')).toEqual(['红版纸']);
  }, 300_000);

  it('升级后才装扩展：搜索列转换前预检不通过，执行转换后通过，重复执行不改动', async () => {
    const { databaseUrl } = await databases.clone('UTC');
    expect(await deployMigrations(databaseUrl)).toBeNull();
    await withClient(databaseUrl, async (client) => {
      await client.query(SEED_OLD_ROWS);
      const withoutExtension = await client.query(
        'SELECT app_ops.ensure_pinyin_search_columns() AS converted',
      ).catch((error: Error) => error);
      await client.query(INSTALL_EXTENSION_STAND_IN);

      const before = await readiness(client);
      expect(before['material-search-v1']).toEqual({
        ready: false,
        blockers: [
          'pinyin_column_not_generated:Material.searchPinyin',
          'pinyin_column_not_generated:Material.searchPinyinInitials',
        ],
      });
      expect(before['product-search-v1']!.ready).toBe(false);
      expect(before['order-search-v1']!.ready).toBe(false);
      // 没有扩展时说明原因并保持原样，不让普通列被误认为已转换。
      expect(withoutExtension).toMatchObject({
        message: expect.stringContaining('pg_pinyin'),
      });

      const convert = 'SELECT app_ops.ensure_pinyin_search_columns() AS converted';
      expect((await client.query(convert)).rows[0].converted).toEqual([
        'Order', 'Product', 'Material', 'Party',
      ]);
      expect(await generatedColumns(client)).toEqual(ALL_COLUMNS);
      for (const surface of Object.values(await readiness(client))) {
        expect(surface).toEqual({ ready: true, blockers: [] });
      }
      const indexes = await client.query(
        `SELECT indexname FROM pg_indexes WHERE indexname LIKE '%searchPinyin%' ORDER BY 1`,
      );
      expect(indexes.rows.map((row) => row.indexname)).toEqual(
        ALL_COLUMNS.map((name) => `${name.replace('.', '_')}_trgm_idx`).sort(),
      );
      expect((await client.query(convert)).rows[0].converted).toEqual([]);

      // 只要有一列恢复成普通列，预检仍能发现。
      await client.query(`ALTER TABLE "Material" ALTER COLUMN "searchPinyinInitials" DROP EXPRESSION`);
      expect((await readiness(client))['material-search-v1']).toEqual({
        ready: false,
        blockers: ['pinyin_column_not_generated:Material.searchPinyinInitials'],
      });
      expect((await client.query(convert)).rows[0].converted).toEqual(['Material']);
    });
    expect(await searchMaterials(databaseUrl, 'tbhz')).toEqual(['铜版红纸']);
  }, 300_000);

  it('没有扩展时升级照常完成，中文搜索可用，预检提示缺少扩展', async () => {
    const { databaseUrl } = await databases.clone('UTC');
    await withClient(databaseUrl, (client) => client.query(SEED_OLD_ROWS));
    expect(await deployMigrations(databaseUrl)).toBeNull();
    await withClient(databaseUrl, async (client) => {
      const material = (await readiness(client))['material-search-v1']!;
      expect(material.ready).toBe(false);
      expect(material.blockers).toContain('required_extension_not_installed:pg_pinyin');
      expect(await generatedColumns(client)).toEqual([]);
    });
    expect(await searchMaterials(databaseUrl, '铜版红')).toEqual(['铜版红纸']);
  }, 300_000);
});
