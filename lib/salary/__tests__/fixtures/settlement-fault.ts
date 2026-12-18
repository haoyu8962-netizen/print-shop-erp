import { randomUUID } from 'node:crypto';

/**
 * 在隔离库中模拟数据库故障：指定师傅中有 allowed 人完成日结后，其余人的日结写入都会报错。
 * 返回恢复函数，用例结束前必须调用。
 */
export async function failSettlementsAfter(run: (sql: string) => Promise<unknown>, workerIds: string[], allowed: number): Promise<() => Promise<void>> {
  const name = `settlement_fault_${randomUUID().replaceAll('-', '')}`;
  const ids = workerIds.map(id => `'${id}'`).join(',');
  await run(`CREATE FUNCTION "${name}"() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN
    IF NEW."reporterId" IN (${ids}) AND (SELECT count(*) FROM "PieceworkSettlement" WHERE "reporterId" IN (${ids})) >= ${allowed} THEN RAISE EXCEPTION 'settlement fault injection'; END IF;
    RETURN NEW; END $$`);
  await run(`CREATE TRIGGER "${name}" BEFORE INSERT ON "PieceworkSettlement" FOR EACH ROW EXECUTE FUNCTION "${name}"()`);
  return async () => {
    await run(`DROP TRIGGER IF EXISTS "${name}" ON "PieceworkSettlement"`);
    await run(`DROP FUNCTION IF EXISTS "${name}"()`);
  };
}
