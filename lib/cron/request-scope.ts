/** 仅无请求体或空对象使用调度默认值。null 表示请求无效，undefined 表示省略参数。 */
export async function readCronScope(request: Request, key: 'period' | 'date'): Promise<string | null | undefined> {
  const text = await request.text();
  if (text === '') return undefined;
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    return null;
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const keys = Object.keys(body);
  if (!keys.length) return undefined;
  if (keys.length !== 1 || keys[0] !== key) return null;
  const value = (body as Record<string, unknown>)[key];
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}
