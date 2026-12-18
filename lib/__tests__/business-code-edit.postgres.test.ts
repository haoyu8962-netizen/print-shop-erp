import { randomUUID } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { MaterialCategory, PartyType } from '@/generated/prisma/enums';
import { db } from '@/lib/db';
import { createMaterial, updateMaterial } from '@/lib/material';
import { createParty, updateParty } from '@/lib/party';
import { createProduct, updateProduct } from '@/lib/product';

vi.mock('server-only', () => ({}));
const url = process.env.DATABASE_URL;
const isolated = Boolean(url && url === process.env.E2E_DATABASE_URL && new URL(url).pathname.slice(1) === process.env.E2E_DATABASE_CONFIRM_DATABASE && /(?:^|_)e2e_/.test(new URL(url).pathname));
const postgres = isolated ? describe : describe.skip;

const suffix = () => randomUUID().slice(0, 8);

/** 读当前计数，返回下一个自动编码，供编辑时手动占用。 */
async function upcomingCode(key: 'PARTY' | 'MATERIAL' | 'PRODUCT', prefix: string): Promise<string> {
  const row = await db.businessCodeSequence.findUnique({ where: { key }, select: { value: true } });
  return `${prefix}-${String((row?.value ?? 0) + 1).padStart(6, '0')}`;
}

const partyInput = <Code extends string | null>(code: Code, name: string) => ({
  type: PartyType.SUPPLIER, code, name, shortName: null,
  primaryContactName: null, primaryContactPhone: null, primaryContactWechat: null,
  defaultReceiverName: null, defaultReceiverPhone: null, defaultProvince: null,
  defaultCity: null, defaultDistrict: null, defaultAddressDetail: null,
});

postgres('编辑时手动填写下一个自动编码', () => {
  it('往来单位改成下一个自动编码后，留空编码新建仍能保存且编码不重复', async () => {
    const party = await createParty(partyInput(`手编-${suffix()}`, `编码供应商${suffix()}`));
    const admin = await db.user.findFirstOrThrow({ where: { role: 'ADMIN' }, select: { id: true, username: true, displayName: true } });
    const taken = await upcomingCode('PARTY', 'PTY');
    await updateParty(party.id, partyInput(taken, party.name), { ...admin, role: 'ADMIN' });

    const next = await createParty(partyInput(null, `编码供应商${suffix()}`));
    expect(next.code).not.toBe(taken);
    expect(next.code > taken).toBe(true);
  });

  it('物料改成下一个自动编码后，留空编码新建仍能保存且编码不重复', async () => {
    const base = { category: MaterialCategory.BAG, specification: null, unit: '个', safetyStock: null, averageCost: null };
    const material = await createMaterial({ ...base, code: `手编-${suffix()}`, name: `编码袋子${suffix()}` });
    const taken = await upcomingCode('MATERIAL', 'MAT');
    await updateMaterial(material.id, { ...base, code: taken, name: material.name });

    const next = await createMaterial({ ...base, code: null, name: `编码袋子${suffix()}` });
    expect(next.code).not.toBe(taken);
    expect(next.code > taken).toBe(true);
  });

  it('产品改成下一个自动编码后，留空编码新建仍能保存，清空编码仍可保存', async () => {
    const base = { categoryNodeId: 'cat_custom_flat_foil', specification: null, paperType: null };
    const product = await createProduct({ ...base, code: `手编-${suffix()}`, name: `编码产品${suffix()}`, baseUnitPrice: null });
    const taken = await upcomingCode('PRODUCT', 'PRD');
    await updateProduct(product.id, { ...base, code: taken, name: product.name });

    const next = await createProduct({ ...base, code: null, name: `编码产品${suffix()}`, baseUnitPrice: null });
    expect(next.code).not.toBe(taken);
    expect(next.code! > taken).toBe(true);

    const cleared = await updateProduct(product.id, { ...base, code: null, name: product.name });
    expect(cleared.code).toBeNull();
  });
});
