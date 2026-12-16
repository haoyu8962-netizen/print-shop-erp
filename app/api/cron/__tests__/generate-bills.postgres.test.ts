import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { db } from '@/lib/db';
import { disposableDatabase } from '@/lib/order/__tests__/fixtures/external-order';
import { POST } from '../generate-bills/route';

vi.mock('server-only', () => ({}));

const postgres = disposableDatabase ? describe : describe.skip;
const SECRET = 'generate-bills-route-test';

const post = (period: string) => POST(new Request('http://localhost/api/cron/generate-bills', {
  method: 'POST',
  headers: { authorization: `Bearer ${SECRET}` },
  body: JSON.stringify({ period }),
}));
const jobs = (period: string) => db.backgroundJob.findMany({
  where: { type: 'CRON_GENERATE_BILLS', dedupeKey: `cron:CRON_GENERATE_BILLS:${period}` },
  select: { status: true, payload: true },
});
const clearJobs = () => db.backgroundJob.deleteMany({
  where: { type: 'CRON_GENERATE_BILLS', payload: { path: ['period'], string_starts_with: '1999-' } },
});

postgres('月账单补跑入口只接受已结束的账期 · PostgreSQL', () => {
  beforeAll(clearJobs);
  afterEach(async () => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    await clearJobs();
  });
  afterAll(() => db.$disconnect());

  it.each(['durable', 'inline'])('%s 模式：当月和未来月份返回 400，不留下任务', async (mode) => {
    vi.stubEnv('CRON_SECRET', SECRET);
    vi.stubEnv('BACKGROUND_JOBS_MODE', mode);
    // 上海时间 1999-06-30 23:59，6 月还没有结束。
    vi.useFakeTimers({ now: new Date('1999-06-30T15:59:00.000Z'), toFake: ['Date'] });
    for (const period of ['1999-06', '1999-07', '2000-01']) {
      const response = await post(period);
      expect([response.status, await response.json()]).toEqual([400, { error: `period is not closed: ${period}` }]);
      expect(await jobs(period)).toEqual([]);
    }
  });

  it('上海时间进入下个月后，同一账期可以入队', async () => {
    vi.stubEnv('CRON_SECRET', SECRET);
    vi.stubEnv('BACKGROUND_JOBS_MODE', 'durable');
    vi.useFakeTimers({ now: new Date('1999-06-30T16:00:00.000Z'), toFake: ['Date'] });
    const response = await post('1999-06');
    expect([response.status, await response.json()]).toEqual([202, expect.objectContaining({ status: 'queued', period: '1999-06', created: true })]);
    expect(await jobs('1999-06')).toEqual([{ status: 'PENDING', payload: { period: '1999-06' } }]);
  });
});
