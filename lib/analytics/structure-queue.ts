import 'server-only';
import { databasePoolConfig } from '@/lib/database-session';

export class AnalyticsCapacityError extends Error {}

type Waiter = { download: boolean; start: () => void };

/** 大范围分析先在进程内等待。池中有多个连接时至少给其他业务留一个。 */
export function createStructureQueue(poolSize: number) {
  const limit = Math.max(1, poolSize - 1);
  const waiting = new Set<Waiter>();
  let running = 0;
  let downloads = 0;

  function advance() {
    for (const job of waiting) {
      if (running >= limit) break;
      // 即使数据库连接充足，也要限制同时生成的 CSV 缓冲区数量。
      if (job.download && downloads >= 3) continue;
      running++;
      if (job.download) downloads++;
      job.start();
    }
  }

  return async function schedule<T>(
    download: boolean, run: (timeout: number) => Promise<T>, signal?: AbortSignal,
  ): Promise<T> {
    if (signal?.aborted || waiting.size >= 20) throw new AnalyticsCapacityError();
    const entered = Date.now();
    const maxWait = download ? 40_000 : 15_000;
    await new Promise<void>((resolve, reject) => {
      const job = { download, start: () => { remove(); resolve(); } };
      function remove() {
        clearTimeout(timer);
        waiting.delete(job);
        signal?.removeEventListener('abort', cancel);
      }
      function cancel() {
        remove();
        reject(new AnalyticsCapacityError());
      }
      const timer = setTimeout(cancel, maxWait);
      signal?.addEventListener('abort', cancel, { once: true });
      waiting.add(job);
      advance();
    });
    try {
      const waited = Date.now() - entered;
      if (signal?.aborted || waited >= maxWait) throw new AnalyticsCapacityError();
      // 下载等待响应头上限 60 秒，另留 5 秒借连接和 5 秒处理请求。
      return await run(download ? Math.min(30_000, 50_000 - waited) : 15_000);
    } finally {
      running--;
      if (download) downloads--;
      advance();
    }
  };
}

let queue: ReturnType<typeof createStructureQueue> | undefined;
export function structureQueue() {
  if (!queue) {
    const url = process.env.DATABASE_URL;
    if (!url) throw new Error('DATABASE_URL is not set');
    queue = createStructureQueue(databasePoolConfig(url).max!);
  }
  return queue;
}
