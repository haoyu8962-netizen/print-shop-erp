import { afterAll, describe, expect, it, vi } from 'vitest';

vi.mock('server-only', () => ({}));

import { db } from '@/lib/db';
import { previewPieceworkPriceBookV1Publication as previewPieceworkPriceBookPublication } from '../piecework-price-book-admin';

const url = process.env.DATABASE_URL;
const isolated = !!url && url === process.env.E2E_DATABASE_URL &&
  new URL(url).pathname.slice(1) === process.env.E2E_DATABASE_CONFIRM_DATABASE;
const postgresDescribe = isolated ? describe : describe.skip;

const RETROACTIVE = '计件工价簿不能追溯发布';

postgresDescribe('工价发布预览按数据库时间检查生效时间 · PostgreSQL', () => {
  afterAll(() => db.$disconnect());

  it('昨天生效的新版预览不可发布，晚于在用版的明天生效不报此项，且预览不写库', async () => {
    const highest = await db.pieceworkPriceBook.findFirstOrThrow({ orderBy: { version: 'desc' } });
    const open = await db.pieceworkPriceBook.findFirst({
      where: { workerId: null, status: 'PUBLISHED', effectiveTo: null }, orderBy: { version: 'desc' },
    });
    const [{ now }] = await db.$queryRaw<Array<{ now: Date }>>`SELECT clock_timestamp() AS "now"`;
    const tomorrow = new Date(Math.max(now.getTime(), open?.effectiveFrom?.getTime() ?? 0) + 86_400_000);
    const manifest = (effectiveFrom: Date) => ({
      schemaVersion: 1 as const,
      priceBookVersion: highest.version + 1,
      effectiveFrom: effectiveFrom.toISOString(),
      sourceName: '预览检查',
      publishNote: '预览生效时间检查',
      rules: [
        { operationType: 'PARTIAL' as const, unit: 'PER_PASS' as const, amount: '0.0075' },
        { operationType: 'FULL' as const, unit: 'PER_PIECE' as const, amount: '0.0125' },
      ],
    });
    const count = await db.pieceworkPriceBook.count();

    const past = await previewPieceworkPriceBookPublication(
      manifest(new Date(now.getTime() - 86_400_000)), 'a'.repeat(64),
    );
    expect(past.readyToPublish).toBe(false);
    expect(past.issues).toContain(RETROACTIVE);

    const future = await previewPieceworkPriceBookPublication(manifest(tomorrow), 'a'.repeat(64));
    expect(future.issues).not.toContain(RETROACTIVE);
    expect(future.issues.some((issue) => issue.includes('新工价只能安排在其后'))).toBe(false);
    expect(await db.pieceworkPriceBook.count()).toBe(count);
  });
});
