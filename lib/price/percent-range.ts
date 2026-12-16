function signedPercent(value: string): string {
  return `${value.startsWith('-') || value === '0' ? '' : '+'}${value}%`;
}

/** 涨跌幅范围的展示文字；上下限相同时只显示一个数。 */
export function percentRangeLabel(min: string, max: string): string {
  return min === max ? signedPercent(min) : `${signedPercent(min)} 〜 ${signedPercent(max)}`;
}
