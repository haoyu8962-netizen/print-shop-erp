const LOCK_PREFIX = 'order-draft:';

/** 标记本标签页正在填写的草稿；标签页关闭或离开建单页后由浏览器自动释放。 */
export function holdOrderDraft(id: string): () => void {
  const waiting = new AbortController();
  const released = new Promise<void>((resolve) => waiting.signal.addEventListener('abort', () => resolve()));
  void navigator.locks?.request(LOCK_PREFIX + id, { signal: waiting.signal }, () => released)
    .catch(() => { /* 排队期间离开页面，不再需要标记。 */ });
  return () => waiting.abort();
}

/** 其他标签页正在填写的草稿编号。浏览器不支持时返回空，仍由保存前核对防止覆盖。 */
export async function heldOrderDrafts(): Promise<ReadonlySet<string>> {
  try {
    const { held = [] } = await navigator.locks.query();
    return new Set(held.flatMap(({ name }) => (name?.startsWith(LOCK_PREFIX) ? [name.slice(LOCK_PREFIX.length)] : [])));
  } catch {
    return new Set();
  }
}
