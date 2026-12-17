import { describe, expect, it } from 'vitest';
import { formatFoilColors, foilColorLabel, foilColorFromLabel, foilColorSearchValues, foilColorChoiceLabel, hasSameFoilColors } from '../foil-colors';

describe('formatFoilColors', () => {
  it('joins multiple colors with a CJK list separator', () => {
    expect(formatFoilColors(['哑金', '红金', '古铜金'])).toBe(
      '哑金、红金、古铜金',
    );
  });

  it('uses the requested empty fallback', () => {
    expect(formatFoilColors([], '-')).toBe('-');
    expect(formatFoilColors(undefined)).toBe('—');
  });
});


it('uses foil labels while preserving saved identifiers, custom colors and order', () => {
  const saved = ['浅色', '红色', '黑色', '银色', '蓝色', '透明色', '绿色', '哑金', '亚金', '品牌色'];
  expect(formatFoilColors(saved)).toBe('浅金、红金、黑金、银金、蓝金、透明金、绿金、哑金、亚金、品牌色');
  expect(saved[1]).toBe('红色');
  expect(foilColorLabel('红金')).toBe('红金');
  expect(foilColorSearchValues(['红金'])).toEqual(['红金', '红色']);
  expect(foilColorSearchValues(['品牌色'])).toEqual(['品牌色']);
});

it('maps display names back to catalog names', () => {
  expect(foilColorFromLabel('黑金')).toBe('黑色');
  expect(foilColorFromLabel('品牌金')).toBe('品牌金');
  expect(foilColorFromLabel('红色')).toBe('红色');
});

it('同时选了红色和红金时，红色保留存储名以便区分', () => {
  expect(foilColorChoiceLabel('红色')).toBe('红金');
  expect(foilColorChoiceLabel('红色', ['红色', '蓝色'])).toBe('红金');
  expect(foilColorChoiceLabel('红色', ['红色', '红金'])).toBe('红色');
  expect(foilColorChoiceLabel('红金', ['红色', '红金'])).toBe('红金');
});

it('含标点的色名作为一个完整名称显示', () => {
  for (const color of ['红色,蓝色', '红,金渐变', '红色、黑色渐变', '金，银']) {
    expect(foilColorChoiceLabel(color)).toBe(color);
  }
});

it('颜色按集合比较，顺序和重复值不算修改，标点不参与分隔', () => {
  expect(hasSameFoilColors(['金色', '银色'], ['银色', '金色', '银色'])).toBe(true);
  expect(hasSameFoilColors([], [])).toBe(true);
  expect(hasSameFoilColors(['红,金渐变'], ['红', '金渐变'])).toBe(false);
  expect(hasSameFoilColors(['哑金'], ['亚金'])).toBe(false);
  expect(hasSameFoilColors(['金色'], ['金色', '银色'])).toBe(false);
});
