import { randomUUID } from 'node:crypto';
import { Client } from 'pg';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import type { PartyType } from '@/generated/prisma/enums';
import { db } from '@/lib/db';
import { setPartyActive, updateParty } from '@/lib/party';
import { createPurchaseOrder } from '@/lib/purchase';

vi.mock('server-only', () => ({}));

const url = process.env.DATABASE_URL;
const isolated = Boolean(
  url &&
    url === process.env.E2E_DATABASE_URL &&
    new URL(url).pathname.slice(1) === process.env.E2E_DATABASE_CONFIRM_DATABASE &&
    /(?:^|_)e2e_/.test(new URL(url).pathname),
);
const postgres = isolated ? describe : describe.skip;
const prefix = `pst_${randomUUID().replaceAll('-', '')}`;
const actor = { id: `${prefix}_admin`, role: 'ADMIN' as const, username: `${prefix}_admin`, displayName: '供应商类型测试' };

type Outcome = { status: 'fulfilled' } | { status: 'rejected'; reason: unknown };

function settle(promise: Promise<unknown>) {
  const state: { outcome: Outcome | null } = { outcome: null };
  const done = promise.then(
    () => { state.outcome = { status: 'fulfilled' }; },
    (reason: unknown) => { state.outcome = { status: 'rejected', reason }; },
  );
  return { state, done };
}

async function fixture() {
  const id = randomUUID().replaceAll('-', '');
  const supplier = await db.party.create({ data: { code: `S${id}`, type: 'SUPPLIER', name: '并发供应商' } });
  const material = await db.material.create({ data: { code: `M${id}`, name: '并发采购物料', unit: '件', category: 'OTHER' } });
  return { supplier, material };
}
type Fixture = Awaited<ReturnType<typeof fixture>>;

const purchase = (f: Fixture) => createPurchaseOrder({
  supplierPartyId: f.supplier.id, materialId: f.material.id, quantity: '5', unitCost: null, expectedDate: null, remark: null,
});
const changeType = (f: Fixture, type: PartyType = 'CUSTOMER') => updateParty(f.supplier.id, {
  type, code: f.supplier.code, name: f.supplier.name, shortName: null,
  primaryContactName: null, primaryContactPhone: null, primaryContactWechat: null,
  defaultReceiverName: null, defaultReceiverPhone: null, defaultProvince: null,
  defaultCity: null, defaultDistrict: null, defaultAddressDetail: null,
}, actor);

/** 用独立连接锁住一行，让先到的事务停在写入之前，再放入另一事务，最后一起放行。 */
async function interleave(
  gateSql: string,
  gateId: string,
  first: () => Promise<unknown>,
  second: () => Promise<unknown>,
): Promise<[Outcome, Outcome]> {
  const gate = new Client({ connectionString: url });
  const observer = new Client({ connectionString: url });
  await gate.connect();
  await observer.connect();
  const pending: Array<ReturnType<typeof settle>> = [];
  const waiting = async () => {
    const result = await observer.query<{ count: number }>(
      `WITH RECURSIVE blocked AS (
         SELECT pid FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))
         UNION
         SELECT activity.pid FROM pg_stat_activity activity JOIN blocked ON blocked.pid = ANY(pg_blocking_pids(activity.pid))
       ) SELECT count(*)::int AS count FROM blocked`,
      [(gate as unknown as { processID: number }).processID],
    );
    return result.rows[0]!.count;
  };
  try {
    await gate.query('BEGIN');
    await gate.query(gateSql, [gateId]);
    const a = settle(first());
    pending.push(a);
    await expect.poll(waiting, { timeout: 4_000 }).toBe(1);
    const b = settle(second());
    pending.push(b);
    // 第二个事务或者已经结束，或者正在等待前一个事务持有的行。
    await expect.poll(async () => b.state.outcome !== null || (await waiting()) === 2, { timeout: 4_000 }).toBe(true);
    await gate.query('COMMIT');
    await Promise.all([a.done, b.done]);
    return [a.state.outcome!, b.state.outcome!];
  } finally {
    await gate.query('ROLLBACK');
    await Promise.all(pending.map(({ done }) => done));
    await gate.end();
    await observer.end();
  }
}

const LOCK_MATERIAL = 'SELECT id FROM "Material" WHERE id = $1 FOR UPDATE';
const SHARE_PARTY = 'SELECT id FROM "Party" WHERE id = $1 FOR SHARE';

async function finalState(f: Fixture) {
  const party = await db.party.findUniqueOrThrow({
    where: { id: f.supplier.id },
    select: { type: true, isActive: true, _count: { select: { purchaseOrders: true } } },
  });
  return { type: party.type, isActive: party.isActive, purchases: party._count.purchaseOrders };
}

postgres.sequential('首张采购单与供应商资料修改同时提交', () => {
  beforeAll(async () => {
    await db.user.create({ data: { id: actor.id, username: actor.username, password: 'not-a-login-hash', displayName: actor.displayName, role: 'ADMIN' } });
  });

  it('采购单先读到供应商时，随后改为纯客户被拒绝', async () => {
    const f = await fixture();
    const [created, changed] = await interleave(LOCK_MATERIAL, f.material.id, () => purchase(f), () => changeType(f));
    expect(await finalState(f)).toEqual({ type: 'SUPPLIER', isActive: true, purchases: 1 });
    expect(created.status).toBe('fulfilled');
    expect(changed).toMatchObject({ status: 'rejected', reason: { name: 'PartyInvariantError', message: expect.stringContaining('已有采购单关联') } });
  });

  it('改类型先开始、采购单先提交时，改类型按最新采购单重新判断', async () => {
    const f = await fixture();
    const [changed, created] = await interleave(SHARE_PARTY, f.supplier.id, () => changeType(f), () => purchase(f));
    expect(await finalState(f)).toEqual({ type: 'SUPPLIER', isActive: true, purchases: 1 });
    expect(created.status).toBe('fulfilled');
    expect(changed).toMatchObject({ status: 'rejected', reason: { name: 'PartyInvariantError' } });
  });

  it('采购单先读到供应商时，停用等待采购单保存后再生效', async () => {
    const f = await fixture();
    const [created, disabled] = await interleave(LOCK_MATERIAL, f.material.id, () => purchase(f), () => setPartyActive(f.supplier.id, false));
    expect([created.status, disabled.status]).toEqual(['fulfilled', 'fulfilled']);
    const [order, party] = await Promise.all([
      db.purchaseOrder.findFirstOrThrow({ where: { supplierPartyId: f.supplier.id } }),
      db.party.findUniqueOrThrow({ where: { id: f.supplier.id } }),
    ]);
    expect(party.isActive).toBe(false);
    expect(party.updatedAt.getTime()).toBeGreaterThanOrEqual(order.createdAt.getTime());
  });

  it('类型或停用已先保存时采购单被拒绝，改为客户/供应商不受影响', async () => {
    const customer = await fixture();
    await changeType(customer);
    await expect(purchase(customer)).rejects.toThrow('客户不能作为采购供应商');

    const inactive = await fixture();
    await setPartyActive(inactive.supplier.id, false);
    await expect(purchase(inactive)).rejects.toThrow('供应商已停用');

    const both = await fixture();
    const [created, changed] = await interleave(LOCK_MATERIAL, both.material.id, () => purchase(both), () => changeType(both, 'BOTH'));
    expect([created.status, changed.status]).toEqual(['fulfilled', 'fulfilled']);
    expect(await finalState(both)).toEqual({ type: 'BOTH', isActive: true, purchases: 1 });
  });
});
