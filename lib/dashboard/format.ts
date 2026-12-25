import Decimal from 'decimal.js';

// 面向用户的业务金额统一用这里的格式：`¥ ` 前缀、千分位、两位小数，
// 例如 `1234567.89` → `¥ 1,234,567.89`。需要更多小数位的字段
// （如 OrderItem.unitPrice Decimal(10, 4)）使用各自的格式函数。
export function formatMoney(value: Decimal.Value): string {
  // 负号放在 `¥` 之前，与 formatMoneyDelta / formatRate 同一口径；
  // 先舍入再判断正负，避免 -0.001 显示成 `-¥ 0.00`。
  const rounded = new Decimal(new Decimal(value).toFixed(2));
  const sign = rounded.isNegative() && !rounded.isZero() ? '-' : '';
  return `${sign}¥ ${formatMoneyPlain(rounded.abs())}`;
}

// 同上但不带 `¥ ` 前缀——给 NotificationRule.messageTemplate 用，
// 模板自己决定要不要加货币符号（seed.ts 默认 template 已写
// `金额：¥{totalAmount}`，再加前缀会双 ¥¥）。
// 千分位直接加在十进制文本上：数量乘单价、多行合计可能超出 number 按分精确表示的范围。
export function formatMoneyPlain(value: Decimal.Value): string {
  return new Decimal(value).toFixed(2).replace(/\B(?=(\d{3})+\.)/g, ',');
}

// 差额展示：正数带 `+`，负数带 `-`，零不带符号；符号在 `¥` 之前，
// 例如 `+¥ 12.00` / `-¥ 12.00` / `¥ 0.00`。用于变更审批、收付款预览的前后差。
export function formatMoneyDelta(value: Decimal.Value): string {
  // 与 formatMoney 一致：先舍入再判断正负，不足一分的差额按零展示。
  const d = new Decimal(new Decimal(value).toFixed(2));
  if (d.isZero()) return formatMoney(0);
  return `${d.isNegative() ? '-' : '+'}${formatMoney(d.abs())}`;
}
