import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { isolatedDatabaseUrl } from './fixtures/postgres-interleave';

const { hook } = vi.hoisted(() => ({ hook: { afterMaterialRead: null as null | (() => Promise<unknown>) } }));

vi.mock('server-only', () => ({}));
// 读完物料总库存后、读库位库存前，执行一次由用例指定的写入。
vi.mock('@/lib/db', async (importOriginal) => {
  const { db } = await importOriginal<typeof import('@/lib/db')>();
  return { db: db.$extends({ query: { material: { async findUnique({ args, query }) {
    const result = await query(args);
    const write = hook.afterMaterialRead;
    hook.afterMaterialRead = null;
    await write?.();
    return result;
  } } } }) };
});

import { db } from '@/lib/db';
import { createMaterialTransaction, getMaterialStockDetail } from '@/lib/material';

const postgres = isolatedDatabaseUrl() ? describe : describe.skip;

postgres('物料详情的总库存与库位明细', () => {
  it('两次查询之间有入库提交时仍取自同一时刻，再次读取后两处都更新', async () => {
    const id = randomUUID().replaceAll('-', '');
    const user = await db.user.create({ data: { username: `msd_${id}`, password: 'not-a-login-hash', displayName: '详情库存测试', role: 'ADMIN' } });
    const warehouse = await db.warehouse.create({ data: { code: `MSD${id}`, name: '详情仓' } });
    const location = await db.warehouseLocation.create({ data: { warehouseId: warehouse.id, code: 'A', name: '甲' } });
    const material = await db.material.create({ data: { code: `MSD${id}`, name: '详情物料', unit: '张', category: 'OTHER' } });
    const stockIn = (quantity: string) => createMaterialTransaction({
      idempotencyKey: randomUUID(), materialId: material.id, locationId: location.id, direction: 'IN', quantity,
      reasonType: 'RETURN', unitCost: null, remark: null, operatorId: user.id,
    });
    await stockIn('4');
    const read = async () => {
      const detail = await getMaterialStockDetail(material.id);
      return { total: detail!.material.currentStock.toFixed(2), locations: detail!.locationStocks.map((row) => row.currentStock.toFixed(2)) };
    };

    hook.afterMaterialRead = () => stockIn('1');
    expect(await read()).toEqual({ total: '4.00', locations: ['4.00'] });
    expect(hook.afterMaterialRead).toBeNull();
    expect(await read()).toEqual({ total: '5.00', locations: ['5.00'] });
  });

  it('物料不存在时返回空', async () => {
    expect(await getMaterialStockDetail(`missing-${randomUUID()}`)).toBeNull();
  });
});
