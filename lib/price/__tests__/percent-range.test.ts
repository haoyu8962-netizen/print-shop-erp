import { expect, it } from 'vitest';
import { percentRangeLabel } from '../percent-range';

it.each([
  ['10', '10', '+10%'],
  ['-50', '10', '-50% 〜 +10%'],
  ['-50', '-50', '-50%'],
  ['0', '0.1', '0% 〜 +0.1%'],
])('%s 到 %s 显示为 %s', (min, max, label) => {
  expect(percentRangeLabel(min, max)).toBe(label);
});
