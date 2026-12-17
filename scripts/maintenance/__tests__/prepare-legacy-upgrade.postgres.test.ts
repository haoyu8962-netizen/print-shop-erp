import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { prepareLegacyUpgrade, readLegacyUpgradeReport } from '../prepare-legacy-upgrade';
import { canCreateLegacyDatabase, deployMigrations, deployMigrationsBefore, LegacyDatabases, resolveRolledBack, withClient } from './legacy-database';

const databaseDescribe = canCreateLegacyDatabase ? describe : describe.skip;
const CURRENT_LEGACY_BOOK = 'cpb_external_sales_processing_202608_v1';
const FINAL_BOOK = 'cpb_external_processing_print_sentinel_v1';

/** 以当前加工费价目为基础，依次接续若干个全部按个单价加 0.01 元的预约版本。 */
async function seedSchedules(databaseUrl: string, hours: number[], currentBookId = CURRENT_LEGACY_BOOK, idPrefix = 'scheduled'): Promise<void> {
  await withClient(databaseUrl, async (client) => {
    await client.query('BEGIN');
    let previousId = currentBookId;
    for (const [index, hour] of hours.entries()) {
      const id = `${idPrefix}-${index + 1}`;
      await client.query(
        `INSERT INTO "CustomerPriceBook" SELECT (jsonb_populate_record(book, jsonb_build_object(
           'id', $1::text, 'version', book.version + 1, 'isActive', false, 'effectiveTo', null,
           'effectiveFrom', (CURRENT_TIMESTAMP AT TIME ZONE 'UTC')::timestamp(3) + make_interval(hours => $3),
           'notes', book.notes || jsonb_build_object('workflow', jsonb_build_object(
             'status', 'PUBLISHED', 'basedOn', jsonb_build_object('id', book.id)))
         ))).* FROM "CustomerPriceBook" book WHERE id = $2`, [id, previousId, hour],
      );
      await client.query(
        `INSERT INTO "CustomerPriceRule" SELECT (jsonb_populate_record(rule, jsonb_build_object(
           'id', $1 || '-' || rule.id, 'priceBookId', $1,
           'amount', CASE WHEN rule."calculationType" = 'PER_PIECE' THEN rule.amount + 0.01 ELSE rule.amount END
         ))).* FROM "CustomerPriceRule" rule WHERE "priceBookId" = $2`, [id, previousId],
      );
      await client.query('UPDATE "CustomerPriceBook" previous SET "effectiveTo" = next."effectiveFrom" FROM "CustomerPriceBook" next WHERE previous.id = $1 AND next.id = $2', [previousId, id]);
      await client.query('UPDATE "CustomerPriceBook" SET "isActive" = TRUE WHERE id = $1', [id]);
      previousId = id;
    }
    await client.query('COMMIT');
  });
}

async function readScheduleEvidence(databaseUrl: string) {
  return withClient(databaseUrl, async (client) => (await client.query(
    `SELECT book.id, book."effectiveFrom"::text, book."effectiveTo"::text,
            (SELECT jsonb_agg(jsonb_build_array(rule.id, rule.code, rule.amount, rule."minQty", rule."maxQty", rule."isActive") ORDER BY rule.id)
               FROM "CustomerPriceRule" rule WHERE rule."priceBookId" = book.id) AS rules
       FROM "CustomerPriceBook" book WHERE book.id LIKE 'scheduled-%' ORDER BY book.id`,
  )).rows);
}

async function expectUpgraded(databaseUrl: string): Promise<void> {
  await withClient(databaseUrl, async (client) => {
    const active = await client.query(
      `SELECT book.id, book."effectiveTo", (SELECT count(*)::int FROM "CustomerPriceRule" rule WHERE rule."priceBookId" = book.id) AS rules
         FROM "CustomerPriceBook" book
        WHERE book.purpose = 'PROCESSING' AND book."isActive"
          AND (book."effectiveTo" IS NULL OR book."effectiveTo" > (CURRENT_TIMESTAMP AT TIME ZONE 'UTC'))`,
    );
    expect(active.rows).toEqual([{ id: FINAL_BOOK, effectiveTo: null, rules: 145 }]);
    const fiveTier = await client.query(
      `SELECT count(*)::int AS count FROM "CustomerPriceRule" WHERE "priceBookId" = $1 AND "exclusiveGroup" = 'CUSTOM_BASE' AND "minQty" = 40001`, [FINAL_BOOK],
    );
    expect(fiveTier.rows[0].count).toBe(5);
  });
}

databaseDescribe('规则中心以前的旧库升级', () => {
  const databases = new LegacyDatabases();
  beforeAll(() => databases.prepareTemplate('20260826170000'), 120_000);
  afterAll(() => databases.dropAll(), 120_000);

  const prepare = (target: { databaseUrl: string; databaseName: string }) => prepareLegacyUpgrade({
    databaseUrl: target.databaseUrl, confirmDatabase: target.databaseName, writersStopped: true,
  });

  it.each([
    { timeZone: 'UTC', hours: [2] }, { timeZone: 'UTC', hours: [12] }, { timeZone: 'UTC', hours: [2, 12] },
    { timeZone: 'Asia/Shanghai', hours: [2] }, { timeZone: 'Asia/Shanghai', hours: [12] }, { timeZone: 'Asia/Shanghai', hours: [2, 12] },
  ])('$timeZone 会话、$hours 小时后的预约：准备后完成全部迁移，原预约内容保留', async ({ timeZone, hours }) => {
    const target = await databases.clone(timeZone);
    await seedSchedules(target.databaseUrl, hours);
    const evidence = await readScheduleEvidence(target.databaseUrl);

    const check = await withClient(target.databaseUrl, readLegacyUpgradeReport);
    expect(check).toMatchObject({ timeZone, readyForMigrate: false });
    expect(check.prices.schedules.map((schedule) => schedule.id)).toEqual(evidence.map((book) => book.id));

    const result = await prepare(target);
    expect(result.prepared).toBe(true);
    expect(result.after).toMatchObject({ readyForMigrate: true, prices: { schedules: [], current: [{ id: CURRENT_LEGACY_BOOK, effectiveTo: null }] } });
    expect(await deployMigrations(target.databaseUrl)).toBeNull();

    await expectUpgraded(target.databaseUrl);
    expect(await readScheduleEvidence(target.databaseUrl)).toEqual(evidence);
    const after = await withClient(target.databaseUrl, readLegacyUpgradeReport);
    expect(after).toMatchObject({ readyForMigrate: true });
    expect(after.prices.heldSchedules).toHaveLength(hours.length);
    for (const held of after.prices.heldSchedules) {
      expect(held.priceChanges.length).toBeGreaterThan(0);
      for (const change of held.priceChanges) {
        expect(change.after).toMatchObject({ code: change.before!.code, calculationType: 'PER_PIECE' });
        expect(Math.round((Number(change.after!.amount) - Number(change.before!.amount)) * 10_000)).toBe(100);
      }
    }
    const audits = await withClient(target.databaseUrl, (client) => client.query(
      `SELECT "entityId" FROM "BusinessAuditLog" WHERE action = 'CANCEL_SCHEDULED_VERSION' ORDER BY "entityId"`,
    ));
    expect(audits.rows.map((row) => row.entityId)).toEqual(evidence.map((book) => book.id));
  }, 180_000);

  it.each([
    { timeZone: 'UTC', hours: 2, failed: '20260826171000_rule_center_release_utc_boundary' },
    { timeZone: 'UTC', hours: 12, failed: '20260826171000_rule_center_release_utc_boundary' },
    { timeZone: 'Asia/Shanghai', hours: 2, failed: '20260826173000_rule_center_open_interval_utc_boundary' },
    { timeZone: 'Asia/Shanghai', hours: 12, failed: '20260829013000_external_processing_five_tier' },
  ])('$timeZone 会话、$hours 小时后的预约：已中断在 $failed 时可以继续升级', async ({ timeZone, hours, failed }) => {
    const target = await databases.clone(timeZone);
    await seedSchedules(target.databaseUrl, [hours]);
    const evidence = await readScheduleEvidence(target.databaseUrl);
    expect(await deployMigrations(target.databaseUrl)).toBe(failed);

    await expect(prepare(target)).rejects.toThrow(failed);
    await resolveRolledBack(target.databaseUrl, failed);
    const result = await prepare(target);
    expect(result.after.readyForMigrate).toBe(true);
    expect(await deployMigrations(target.databaseUrl)).toBeNull();

    await expectUpgraded(target.databaseUrl);
    expect((await readScheduleEvidence(target.databaseUrl)).map((book) => book.rules)).toEqual(evidence.map((book) => book.rules));
    const held = (await withClient(target.databaseUrl, readLegacyUpgradeReport)).prices.heldSchedules;
    expect(held.length).toBeGreaterThan(0);
    for (const schedule of held) {
      expect(schedule.basedOnBookId).toBe(CURRENT_LEGACY_BOOK);
      expect(schedule.priceChanges.every((change) => change.after?.calculationType === 'PER_PIECE')).toBe(true);
    }
  }, 180_000);

  it('当前版本有截止时间而没有后续预约时，同样恢复为长期有效后完成升级', async () => {
    const target = await databases.clone('UTC');
    await withClient(target.databaseUrl, (client) => client.query(
      `UPDATE "CustomerPriceBook" SET "effectiveTo" = (CURRENT_TIMESTAMP AT TIME ZONE 'UTC') + INTERVAL '30 days' WHERE id = $1`, [CURRENT_LEGACY_BOOK],
    ));
    expect((await prepare(target)).after.readyForMigrate).toBe(true);
    expect(await deployMigrations(target.databaseUrl)).toBeNull();
    await expectUpgraded(target.databaseUrl);
  }, 180_000);

  it('没有预约时不写入，重复准备也不再改动', async () => {
    const target = await databases.clone('Asia/Shanghai');
    expect(await prepare(target)).toMatchObject({ prepared: false, after: { readyForMigrate: true } });
    await seedSchedules(target.databaseUrl, [12]);
    await prepare(target);
    const snapshot = () => withClient(target.databaseUrl, async (client) => (await client.query(
      'SELECT to_jsonb(book) AS book FROM "CustomerPriceBook" book ORDER BY id')).rows);
    const first = await snapshot();
    expect((await prepare(target)).prepared).toBe(false);
    expect(await snapshot()).toEqual(first);
  }, 120_000);

  it('库名不符、未停止写入或预约已被收费引用时不改动数据', async () => {
    const target = await databases.clone('UTC');
    await seedSchedules(target.databaseUrl, [12]);
    await expect(prepareLegacyUpgrade({ databaseUrl: target.databaseUrl, confirmDatabase: 'erp_e2e_other', writersStopped: true })).rejects.toThrow('库名');
    await expect(prepareLegacyUpgrade({ databaseUrl: target.databaseUrl, confirmDatabase: target.databaseName, writersStopped: false })).rejects.toThrow('停止');
    await withClient(target.databaseUrl, async (client) => {
      await client.query(`SET session_replication_role = 'replica'`);
      await client.query(
        `INSERT INTO "OrderCustomerCharge" ("id", "orderId", "categoryId", "sourceRuleId", "businessKey", "description", "amount", "createdById", "updatedAt")
         SELECT 'charge', 'order', rule."categoryId", rule.id, 'charge', '加工费', 1, 'user', now()
           FROM "CustomerPriceRule" rule WHERE rule."priceBookId" = 'scheduled-1' LIMIT 1`,
      );
    });
    await expect(prepare(target)).rejects.toThrow('已被工单引用');
    expect((await withClient(target.databaseUrl, readLegacyUpgradeReport)).prices.schedules).toHaveLength(1);
  }, 120_000);
});

const prepareTarget = (target: { databaseUrl: string; databaseName: string }) => prepareLegacyUpgrade({
  databaseUrl: target.databaseUrl, confirmDatabase: target.databaseName, writersStopped: true,
});

databaseDescribe('第二版加工费规则已停用管理员预约、尚未恢复的旧库', () => {
  const databases = new LegacyDatabases();
  beforeAll(() => databases.prepareTemplate('20260826184000'), 120_000);
  afterAll(() => databases.dropAll(), 120_000);

  const readStructuredBookId = (databaseUrl: string) => withClient(databaseUrl, async (client) => (await client.query<{ id: string }>(
    `SELECT id FROM "CustomerPriceBook" WHERE purpose = 'PROCESSING' AND "isActive" AND "effectiveTo" IS NULL`,
  )).rows[0]!.id);

  it.each([
    { timeZone: 'UTC', stopBefore: '20260826185000', hours: [72], current: 'cpb_external_processing_rule_v2' },
    { timeZone: 'Asia/Shanghai', stopBefore: '20260826185000', hours: [72], current: 'cpb_external_processing_rule_v2' },
    { timeZone: 'UTC', stopBefore: '20260827102000', hours: [48, 72], current: 'cpb_external_processing_rule_v2_packaging' },
    { timeZone: 'Asia/Shanghai', stopBefore: '20260827102000', hours: [48, 72], current: 'cpb_external_processing_rule_v2_packaging' },
  ])('$timeZone 会话、停在 $stopBefore 之前、$hours 小时后的预约：检查列出将被恢复的预约，准备后完成升级', async ({ timeZone, stopBefore, hours, current }) => {
    const seeded = async () => {
      const target = await databases.clone(timeZone);
      const baseId = await readStructuredBookId(target.databaseUrl);
      await seedSchedules(target.databaseUrl, hours, baseId);
      await deployMigrationsBefore(target.databaseUrl, stopBefore);
      return { target, baseId };
    };
    expect(await deployMigrations((await seeded()).target.databaseUrl)).toBe('20260829013000_external_processing_five_tier');

    const { target, baseId } = await seeded();
    const evidence = await readScheduleEvidence(target.databaseUrl);
    const check = await withClient(target.databaseUrl, readLegacyUpgradeReport);
    expect(check).toMatchObject({ readyForMigrate: false, prices: { needsPreparation: true, current: [{ id: current, effectiveTo: null }] } });
    expect(check.prices.schedules).toMatchObject(evidence.map((book) => ({ id: book.id, isActive: false })));

    const result = await prepareTarget(target);
    expect(result).toMatchObject({ prepared: true, after: { readyForMigrate: true, prices: { schedules: [] } } });
    expect((await prepareTarget(target)).prepared).toBe(false);
    expect(await deployMigrations(target.databaseUrl)).toBeNull();

    await expectUpgraded(target.databaseUrl);
    expect(await readScheduleEvidence(target.databaseUrl)).toEqual(evidence);
    const held = (await withClient(target.databaseUrl, readLegacyUpgradeReport)).prices.heldSchedules;
    expect(held.map((schedule) => schedule.id)).toEqual(evidence.map((book) => book.id));
    expect(held[0]!.basedOnBookId).toBe(baseId);
    expect(held.every((schedule) => schedule.priceChanges.length > 0)).toBe(true);
    const audits = await withClient(target.databaseUrl, (client) => client.query(
      `SELECT "entityId", before -> 'isActive' AS active FROM "BusinessAuditLog" WHERE action = 'CANCEL_SCHEDULED_VERSION' ORDER BY "entityId"`,
    ));
    expect(audits.rows).toEqual(evidence.map((book) => ({ entityId: book.id, active: false })));
  }, 180_000);

  it('同时有已停用的旧预约和基于第二版的新预约时，一次准备全部保留，并完成五档升级', async () => {
    const target = await databases.clone('Asia/Shanghai');
    await seedSchedules(target.databaseUrl, [72], await readStructuredBookId(target.databaseUrl));
    await deployMigrationsBefore(target.databaseUrl, '20260826185000');
    await seedSchedules(target.databaseUrl, [48], 'cpb_external_processing_rule_v2', 'scheduled-v2');
    const evidence = await readScheduleEvidence(target.databaseUrl);

    const result = await prepareTarget(target);
    expect(result.before.prices.schedules).toMatchObject([{ id: 'scheduled-v2-1', isActive: true }, { id: 'scheduled-1', isActive: false }]);
    expect(result.before.prices.laterVersions.map((version) => version.id)).toEqual(['scheduled-v2-1']);
    expect(result.after.readyForMigrate).toBe(true);
    expect(await deployMigrations(target.databaseUrl)).toBeNull();
    await expectUpgraded(target.databaseUrl);
    expect(await readScheduleEvidence(target.databaseUrl)).toEqual(evidence);
    expect((await withClient(target.databaseUrl, readLegacyUpgradeReport)).prices.heldSchedules.map((schedule) => schedule.id)).toEqual(['scheduled-v2-1', 'scheduled-1']);
  }, 180_000);

  it('只有基于第二版的调价草稿时，准备后完成五档升级并保留草稿', async () => {
    const target = await databases.clone('UTC');
    await deployMigrationsBefore(target.databaseUrl, '20260826185000');
    await seedSchedules(target.databaseUrl, [48], 'cpb_external_processing_rule_v2');
    await withClient(target.databaseUrl, (client) => client.query(`
      UPDATE "CustomerPriceBook" SET "isActive" = FALSE, notes = jsonb_set(notes, '{workflow,status}', '"DRAFT"') WHERE id = 'scheduled-1';
      UPDATE "CustomerPriceBook" SET "effectiveTo" = NULL WHERE id = 'cpb_external_processing_rule_v2'`));
    const evidence = await readScheduleEvidence(target.databaseUrl);
    expect((await prepareTarget(target)).after).toMatchObject({ readyForMigrate: true, prices: { heldSchedules: [{ id: 'scheduled-1' }] } });
    expect(await deployMigrations(target.databaseUrl)).toBeNull();
    await expectUpgraded(target.databaseUrl);
    expect(await readScheduleEvidence(target.databaseUrl)).toEqual(evidence);
  }, 180_000);

  it.each(['草稿', '预约'])('基于第二版的%s已使第三版的版本号后移时，五档迁移保留第三版，升级可以完成', async (kind) => {
    const target = await databases.clone('UTC');
    await deployMigrationsBefore(target.databaseUrl, '20260826185000');
    await seedSchedules(target.databaseUrl, [48], 'cpb_external_processing_rule_v2');
    if (kind === '草稿') await withClient(target.databaseUrl, (client) => client.query(`
      UPDATE "CustomerPriceBook" SET "isActive" = FALSE, notes = jsonb_set(notes, '{workflow,status}', '"DRAFT"') WHERE id = 'scheduled-1';
      UPDATE "CustomerPriceBook" SET "effectiveTo" = NULL WHERE id = 'cpb_external_processing_rule_v2'`));
    await deployMigrationsBefore(target.databaseUrl, '20260829013000');
    const evidence = await readScheduleEvidence(target.databaseUrl);
    expect(await prepareTarget(target)).toMatchObject({ prepared: kind === '预约', after: { readyForMigrate: true } });
    expect(await deployMigrations(target.databaseUrl)).toBeNull();
    expect((await withClient(target.databaseUrl, readLegacyUpgradeReport)).prices.current).toEqual([{ id: 'cpb_external_processing_rule_v3', version: 4, effectiveTo: null }]);
    expect(await readScheduleEvidence(target.databaseUrl)).toEqual(evidence);
  }, 180_000);
});

databaseDescribe.each(['20260807185100', '20260808100000'])('只执行到 %s 之前、尚无工单收费表的旧库', (stopBefore) => {
  const databases = new LegacyDatabases();
  beforeAll(() => databases.prepareTemplate(stopBefore), 120_000);
  afterAll(() => databases.dropAll(), 120_000);

  it.each(['UTC', 'Asia/Shanghai'])('%s 会话：带预约时可以准备并完成全部迁移，原预约内容保留', async (timeZone) => {
    const target = await databases.clone(timeZone);
    await seedSchedules(target.databaseUrl, [72]);
    const evidence = await readScheduleEvidence(target.databaseUrl);
    expect((await withClient(target.databaseUrl, readLegacyUpgradeReport)).readyForMigrate).toBe(false);

    const result = await prepareTarget(target);
    expect(result).toMatchObject({ prepared: true, after: { readyForMigrate: true, prices: { schedules: [], heldSchedules: [{ id: 'scheduled-1' }] } } });
    expect(await deployMigrations(target.databaseUrl)).toBeNull();

    await expectUpgraded(target.databaseUrl);
    expect(await readScheduleEvidence(target.databaseUrl)).toEqual(evidence);
    const held = (await withClient(target.databaseUrl, readLegacyUpgradeReport)).prices.heldSchedules;
    expect(held).toMatchObject([{ id: 'scheduled-1', basedOnBookId: CURRENT_LEGACY_BOOK }]);
    expect(held[0]!.priceChanges.length).toBeGreaterThan(0);
  }, 180_000);
});

databaseDescribe('五档价格升级前已有管理员预约', () => {
  const databases = new LegacyDatabases();
  beforeAll(() => databases.prepareTemplate('20260829012500'), 120_000);
  afterAll(() => databases.dropAll(), 120_000);

  it.each(['UTC', 'Asia/Shanghai'])('%s 会话：直接升级中止，准备后连续完成空库兼容与五档迁移', async (timeZone) => {
    const seeded = async () => {
      const target = await databases.clone(timeZone);
      await seedSchedules(target.databaseUrl, [12], 'cpb_external_processing_rule_v3');
      return target;
    };
    expect(await deployMigrations((await seeded()).databaseUrl)).toBe('20260829013000_external_processing_five_tier');

    const target = await seeded();
    const evidence = await readScheduleEvidence(target.databaseUrl);
    const result = await prepareLegacyUpgrade({ databaseUrl: target.databaseUrl, confirmDatabase: target.databaseName, writersStopped: true });
    expect(result.after.readyForMigrate).toBe(true);
    expect(await deployMigrations(target.databaseUrl)).toBeNull();
    await expectUpgraded(target.databaseUrl);
    expect(await readScheduleEvidence(target.databaseUrl)).toEqual(evidence);
  }, 180_000);

  it('只有调价草稿时同样直接升级中止，准备后完成迁移并保留草稿内容', async () => {
    const seeded = async () => {
      const target = await databases.clone('UTC');
      await seedSchedules(target.databaseUrl, [12], 'cpb_external_processing_rule_v3');
      await withClient(target.databaseUrl, (client) => client.query(`
        UPDATE "CustomerPriceBook" SET "isActive" = FALSE, notes = jsonb_set(notes, '{workflow,status}', '"DRAFT"') WHERE id = 'scheduled-1';
        UPDATE "CustomerPriceBook" SET "effectiveTo" = NULL WHERE id = 'cpb_external_processing_rule_v3'`));
      return target;
    };
    expect(await deployMigrations((await seeded()).databaseUrl)).toBe('20260829013000_external_processing_five_tier');

    const target = await seeded();
    const evidence = await readScheduleEvidence(target.databaseUrl);
    const result = await prepareLegacyUpgrade({ databaseUrl: target.databaseUrl, confirmDatabase: target.databaseName, writersStopped: true });
    expect(result.before.prices.laterVersions.map((version) => version.id)).toEqual(['scheduled-1']);
    expect(result.after.prices.heldSchedules.map((version) => version.id)).toEqual(['scheduled-1']);
    expect(result.after.readyForMigrate).toBe(true);
    expect(await deployMigrations(target.databaseUrl)).toBeNull();
    await expectUpgraded(target.databaseUrl);
    expect(await readScheduleEvidence(target.databaseUrl)).toEqual(evidence);
  }, 180_000);

  it('管理员发布的版本已经生效时不需要准备，升级后继续使用该版本', async () => {
    const target = await databases.clone('UTC');
    await seedSchedules(target.databaseUrl, [12], 'cpb_external_processing_rule_v3');
    await withClient(target.databaseUrl, (client) => client.query(`
      UPDATE "CustomerPriceBook" SET "effectiveTo" = "effectiveFrom" + INTERVAL '1 millisecond' WHERE id = 'cpb_external_processing_rule_v3';
      UPDATE "CustomerPriceBook" scheduled SET "effectiveFrom" = previous."effectiveTo"
        FROM "CustomerPriceBook" previous WHERE scheduled.id = 'scheduled-1' AND previous.id = 'cpb_external_processing_rule_v3'`));
    expect((await withClient(target.databaseUrl, readLegacyUpgradeReport)).readyForMigrate).toBe(true);
    expect(await deployMigrations(target.databaseUrl)).toBeNull();
    const after = await withClient(target.databaseUrl, readLegacyUpgradeReport);
    expect(after.prices.current).toEqual([{ id: 'scheduled-1', version: 4, effectiveTo: null }]);
  }, 180_000);
});
