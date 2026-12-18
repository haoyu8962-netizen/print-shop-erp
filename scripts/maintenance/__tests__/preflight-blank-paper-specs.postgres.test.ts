import { Client } from 'pg';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readBlankPaperPreflight } from '../preflight-blank-paper-specs';

const url = process.env.DATABASE_URL;
const isolated = !!url && url === process.env.E2E_DATABASE_URL &&
  new URL(url).pathname.slice(1) === process.env.E2E_DATABASE_CONFIRM_DATABASE;
const postgresDescribe = isolated ? describe : describe.skip;

/**
 * 预检只读这几张表。会话临时表优先于同名正式表，用它们准备一组独立数据，
 * 版本起止时间与迁移定义一致，为不带时区的 UTC 时间。
 */
async function prepareTables(client: Client) {
  await client.query(`
    CREATE TEMP TABLE "Material" (id text, name text, specification text, category text);
    CREATE TEMP TABLE "Product" (id text, category text, "categoryNodeId" text, specification text,
      "paperType" text, "paperMaterialId" text, weight int, "isActive" boolean);
    CREATE TEMP TABLE "ProductCategoryNode" (id text, path text, "legacyCategory" text, "isActive" boolean);
    CREATE TEMP TABLE "CustomerPriceBook" (id text, "isActive" boolean, purpose text, "settlementType" text,
      "effectiveFrom" TIMESTAMP(3), "effectiveTo" TIMESTAMP(3));
    CREATE TEMP TABLE "CustomerPriceRule" (id text, "priceBookId" text, "productId" text,
      "triggerCondition" jsonb, "isActive" boolean, "exclusiveGroup" text);
    INSERT INTO "Material" VALUES ('paper', '红卡', '160g', 'PAPER');
    INSERT INTO "CustomerPriceBook" VALUES
      ('current', true, 'PROCESSING', 'EXTERNAL_SALES',
        (now() AT TIME ZONE 'UTC') - interval '1 day', (now() AT TIME ZONE 'UTC') + interval '2 hours'),
      ('next', true, 'PROCESSING', 'EXTERNAL_SALES', (now() AT TIME ZONE 'UTC') + interval '2 hours', NULL);
    INSERT INTO "CustomerPriceRule" VALUES
      ('current-rule', 'current', NULL,
        '{"pricingRoutes":["STOCK_BLANK"],"paperTypes":["160g红卡"],"specifications":["中号封"]}', true, 'STOCK_BASE'),
      ('next-rule', 'next', NULL,
        '{"pricingRoutes":["STOCK_BLANK"],"paperTypes":["160g红卡"],"specifications":["大号封"]}', true, 'STOCK_BASE');
  `);
}

postgresDescribe('空白封纸张规格预检 · 数据库会话时区', () => {
  let client: Client;
  beforeEach(async () => {
    client = new Client({ connectionString: url });
    await client.connect();
    await prepareTables(client);
  });
  afterEach(() => client.end());

  it.each(['UTC', 'Asia/Shanghai'])('会话时区为 %s 时只按当前生效版本列出缺产品的规则', async (zone) => {
    await client.query(`SET TIME ZONE '${zone}'`);
    const report = await readBlankPaperPreflight(client);
    expect(report.noEnabledProductWithTextRules.flatMap((row) => row.ruleIds)).toEqual(['current-rule']);
  });
});
