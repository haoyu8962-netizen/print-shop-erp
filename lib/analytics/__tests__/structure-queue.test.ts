import { afterEach, expect, it, vi } from 'vitest';
import { AnalyticsCapacityError, createStructureQueue } from '../structure-queue';

vi.mock('server-only', () => ({}));
afterEach(() => { vi.useRealTimers(); });

it('三个连接时工艺与纸张共用两个名额，成功和异常都交给下一个请求', async () => {
  const schedule = createStructureQueue(3);
  const first = Promise.withResolvers<string>();
  const second = Promise.withResolvers<string>();
  const runs = vi.fn().mockResolvedValue('完成');
  const page = schedule(false, () => first.promise);
  const download = schedule(true, () => second.promise);
  const third = schedule(false, runs);
  const fourth = schedule(true, runs);
  await Promise.resolve();
  expect(runs).not.toHaveBeenCalled();
  first.reject(new Error('读取失败'));
  await expect(page).rejects.toThrow('读取失败');
  await expect(third).resolves.toBe('完成');
  await expect(fourth).resolves.toBe('完成');
  expect(runs.mock.calls.map(args => args[0])).toEqual([15_000, 30_000]);
  second.resolve('原下载');
  await expect(download).resolves.toBe('原下载');
});

it('最多同时生成三份 CSV，剩余连接仍可用于浏览', async () => {
  const schedule = createStructureQueue(25);
  const ready = Promise.withResolvers<void>();
  const work = vi.fn(() => ready.promise);
  const downloads = Array.from({ length: 4 }, () => schedule(true, work));
  await expect(schedule(false, async () => '已显示')).resolves.toBe('已显示');
  expect(work).toHaveBeenCalledTimes(3);
  ready.resolve();
  await Promise.all(downloads);
  expect(work).toHaveBeenCalledTimes(4);
});

it('等待超时或主动取消时移出队列，不再执行查询，等待时间计入下载限时', async () => {
  vi.useFakeTimers();
  const schedule = createStructureQueue(1);
  const ready = Promise.withResolvers<void>();
  const current = schedule(true, () => ready.promise);
  const never = vi.fn();
  const cancelled = new AbortController();
  const removed = schedule(true, never, cancelled.signal);
  cancelled.abort();
  await expect(removed).rejects.toBeInstanceOf(AnalyticsCapacityError);
  await expect(schedule(false, never, cancelled.signal)).rejects.toBeInstanceOf(AnalyticsCapacityError);
  const timedOut = expect(schedule(false, never)).rejects.toBeInstanceOf(AnalyticsCapacityError);
  const last = schedule(true, async timeout => timeout);
  await vi.advanceTimersByTimeAsync(25_000);
  await timedOut;
  ready.resolve();
  await current;
  await expect(last).resolves.toBe(25_000);
  expect(never).not.toHaveBeenCalled();
});

it('限制排队人数，下载等待超时释放队列，后续请求仍可执行', async () => {
  vi.useFakeTimers();
  const schedule = createStructureQueue(2);
  const ready = Promise.withResolvers<void>();
  const current = schedule(true, () => ready.promise);
  const never = vi.fn();
  const pending = Array.from({ length: 20 }, () => expect(schedule(true, never)).rejects.toBeInstanceOf(AnalyticsCapacityError));
  await expect(schedule(true, never)).rejects.toBeInstanceOf(AnalyticsCapacityError);
  await vi.advanceTimersByTimeAsync(40_001);
  await Promise.all(pending);
  ready.resolve();
  await current;
  await expect(schedule(true, async timeout => timeout)).resolves.toBe(30_000);
  expect(never).not.toHaveBeenCalled();
});
