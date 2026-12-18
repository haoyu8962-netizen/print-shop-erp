import { describe, expect, it } from 'vitest';
import { assertReadPages, rolePaths, summarizeHttpSamples } from '../load-test-read.mjs';

const samples = (fast: number, slow: number, slowMs: number) =>
  Array.from({ length: fast + slow }, (_, index) => ({
    url: '/orders', role: 'SALES', status: 200, bytes: 10, error: null,
    durationMs: index < fast ? 100 : slowMs,
  }));

describe('读取压测的响应时间上限', () => {
  const limits = { durationSeconds: 60, p95LimitMs: 2_000, p99LimitMs: 4_000 };

  it('少量请求超过 p99 上限时不通过', () => {
    const result = summarizeHttpSamples(samples(96, 4, 9_000), limits);
    expect(result.latencyMs).toMatchObject({ p95: 100, p99: 9_000 });
    expect(result.thresholds).toEqual({ p95LimitMs: 2_000, p99LimitMs: 4_000, passed: false });
  });

  it('p99 恰好等于上限时通过', () => {
    expect(summarizeHttpSamples(samples(96, 4, 4_000), limits).thresholds.passed).toBe(true);
  });

  it('p95 超过上限或出现失败请求时不通过', () => {
    expect(summarizeHttpSamples(samples(90, 10, 3_000), limits).thresholds.passed).toBe(false);
    const failed = samples(100, 0, 0);
    failed[0]!.status = 404;
    expect(summarizeHttpSamples(failed, limits).thresholds.passed).toBe(false);
  });

  it('只规定 p95 的场景不受 p99 影响', () => {
    const result = summarizeHttpSamples(samples(96, 4, 9_000), { durationSeconds: null, p95LimitMs: 2_000 });
    expect(result.thresholds).toEqual({ p95LimitMs: 2_000, passed: true });
  });
});

describe('读取压测的计时前页面核对', () => {
  const target = (role: string, paths = rolePaths(role)) =>
    ({ role, urls: paths.map((path) => new URL(path, 'http://127.0.0.1:3000')) });

  it('用每个会话自己的身份打开它的全部页面', async () => {
    const visited: string[] = [];
    await assertReadPages([target('ADMIN'), target('WORKER'), target('WORKER')], async (index, url) => {
      visited.push(`${index} ${url.pathname}`);
      return { status: 200, error: null };
    });
    expect(visited).toEqual(['0 /owner', '0 /orders', '1 /worker/tasks', '2 /worker/tasks']);
  });

  it('不存在、跳转登录或内容不对的页面都会阻止压测，并一次列全', async () => {
    const answers: Record<string, { status: number; error: string | null }> = {
      '/worker': { status: 404, error: null },
      '/orders': { status: 307, error: null },
      '/owner': { status: 200, error: 'unexpected content type: application/json' },
    };
    await expect(assertReadPages(
      [target('ADMIN'), target('WORKER', ['/worker']), target('WORKER', ['/worker'])],
      async (_index, url) => answers[url.pathname]!,
    )).rejects.toThrow(
      'ADMIN /owner: unexpected content type: application/json; ADMIN /orders: HTTP 307; WORKER /worker: HTTP 404',
    );
  });

  it('凭据指定的页面优先于角色默认页面，且只接受本站路径', () => {
    expect(rolePaths('WORKER', ['/worker/salary'])).toEqual(['/worker/salary']);
    expect(() => rolePaths('WORKER', ['//example.com/worker'])).toThrow();
    expect(() => rolePaths('UNKNOWN')).toThrow();
  });
});
