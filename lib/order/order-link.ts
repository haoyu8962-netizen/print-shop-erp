// 按工单号定位工单的站内地址。工单号放在查询参数里，未登录时会随登录返回地址一起保留；
// 旧通知、账单里的 `/orders#wo=` 地址仍由列表页和登录页兼容。

export const ORDER_LINK_QUERY_KEY = 'wo';
const MAX_ORDER_NO_LENGTH = 128;

/** 通知等外部消息使用的工单地址。 */
export function orderLinkPath(orderNo: string): string {
  return `/orders?${ORDER_LINK_QUERY_KEY}=${encodeURIComponent(orderNo)}`;
}

/** 从地址参数中取出要打开的工单号；没有或不合法时返回 null。 */
export function linkedOrderNo(value: string | string[] | null | undefined): string | null {
  const raw = (Array.isArray(value) ? value[0] : value)?.trim() ?? '';
  return raw && raw.length <= MAX_ORDER_NO_LENGTH ? raw : null;
}

/**
 * 登录前打开旧的 `/orders#wo=` 地址时，服务端只收到 `/orders`。登录页把片段里的
 * 工单号并入返回地址，登录后同样进入该工单。
 */
export function returnPathWithLegacyOrderHash(from: string, hash: string): string {
  if (from !== '/orders' || !hash) return from;
  const orderNo = linkedOrderNo(new URLSearchParams(hash.replace(/^#/, '')).get(ORDER_LINK_QUERY_KEY));
  return orderNo ? orderLinkPath(orderNo) : from;
}
