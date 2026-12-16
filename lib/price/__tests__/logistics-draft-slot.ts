import { Client } from 'pg';

/**
 * 每种用途只能有一份草稿或计划版本。会创建物流费草稿的数据库测试文件先取得这把锁，
 * 避免并行执行时互相占用。返回的函数用于释放。
 */
export async function acquireLogisticsDraftSlot(connectionString: string): Promise<() => Promise<void>> {
  const client = new Client({ connectionString });
  await client.connect();
  await client.query("SELECT pg_advisory_lock(hashtext('print-shop-erp:test:logistics-draft'))");
  return () => client.end();
}
