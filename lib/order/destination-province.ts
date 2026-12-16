import { ZTO_PROVINCE_OPTIONS } from '../price/external-order-charges';

/**
 * 从收货文字中识别计费省份。省名也会出现在姓名、道路、楼栋和单位名称里，
 * 因此先按标点和电话分开各段文字，再按可靠程度逐级判断；
 * 出现两个不同省份或只有省名样式的道路、单位时返回 null，由填单人确认。
 */

const OFFICIAL_SUFFIX = /^(?:省|市(?![场民])|(?:壮族|回族|维吾尔)?自治区)/;
/** 与省份同名、但位于其他省市的区、州、县。 */
const SAME_NAME_LOCALITY = /^(?:河北区|海南区|海南州|海南藏族|河南县|河南蒙古族)/;
const STREET = '路|街|大街|大道|巷|弄|胡同';
const BUILDING = '大厦|大楼|广场|花园|公寓|酒店|宾馆|饭店|商场|市场|大学|学院|医院|银行';
const ORGANIZATION = '公司|集团|商会|协会|工作室';
const PLACE_WORD = new RegExp(`${STREET}|${BUILDING}|${ORGANIZATION}`);
/** 省名后直接接道路或楼栋，如“北京东路”“广东国际大厦”“浙江工业大学”。 */
const NAMED_AFTER_PROVINCE = new RegExp(
  `^(?:[东西南北中大小新老一二三四五]{0,2}(?:${STREET})|(?:[东西南北中大新老]|国际|发展|农业|建设|工业|商业|理工|师范)?(?:${BUILDING}))|${ORGANIZATION}`,
);
const DIVISION = /^(\p{Script=Han}{1,12}?)(自治[州县旗]|市(?![场民])|地区|州|[区县盟旗])/u;
const ADDRESS_CHARACTER = /[省市区县州镇乡村路街巷弄号楼栋]/;
const LABEL = /^(?:收货地址|收件地址|详细地址|所在地区|收货人|收件人|联系人|姓名|地址|省份)/;
/** 江西、安徽、云南等省名的首字也是姓氏，三个字且没有行政区文字时按姓名处理。 */
const PERSON_NAME = /^[江安宁甘吉云海]\p{Script=Han}{2}$/u;

type Claim = 'official' | 'division' | 'bare' | 'name-only';

function provinceAt(text: string, index: number): string | null {
  return ZTO_PROVINCE_OPTIONS.find((province) => text.startsWith(province, index)) ?? null;
}

function hasDivision(province: string, rest: string): boolean {
  const [, prefix, unit] = rest.match(DIVISION) ?? [];
  if (!prefix || PLACE_WORD.test(prefix)) return false;
  if (unit === '区') return !/[校园小社厂景库片营]$/.test(prefix);
  if (unit === '州') return !/[九神]$/.test(prefix);
  if (unit === '盟' || unit === '旗') return province === '内蒙古';
  return true;
}

function provinceClaim(text: string, index: number, province: string): Claim | null {
  if (SAME_NAME_LOCALITY.test(text.slice(index))) return null;
  const rest = text.slice(index + province.length);
  const suffix = rest.match(OFFICIAL_SUFFIX)?.[0];
  if (suffix) {
    return NAMED_AFTER_PROVINCE.test(rest.slice(suffix.length)) ? null : 'official';
  }
  if (hasDivision(province, rest)) return 'division';
  if (!rest) return 'name-only';
  return NAMED_AFTER_PROVINCE.test(rest) ? null : 'bare';
}

/** 一段没有分隔的文字中，姓名后面紧接的省份，如“张三浙江省杭州市”。 */
function provincesAfterName(text: string): string[] {
  const found: string[] = [];
  for (let index = 1; index < text.length; index += 1) {
    if (ADDRESS_CHARACTER.test(text.slice(0, index))) break;
    const province = provinceAt(text, index);
    if (!province) continue;
    const claim = provinceClaim(text, index, province);
    // 省名前只有一个字时，省名多半是名字的一部分，如“张广东”。
    const separate = index >= 2 && provinceAt(text, index + province.length) === null;
    if (claim === 'official' || (claim === 'division' && separate)) found.push(province);
    index += province.length - 1;
  }
  return found;
}

/** 省名之后没有省、市、区县文字时，只采用第一段地址里的省份。 */
function provincesWithoutDivision(segments: readonly string[][]): string[] {
  const found: string[] = [];
  for (const [segmentIndex, words] of segments.entries()) {
    const nameBeforePhone = segmentIndex === 0 && words.length === 1
      && segments.slice(1).some((rest) => rest.length > 0);
    for (const word of words) {
      const province = provinceAt(word, 0);
      const claim = province ? provinceClaim(word, 0, province) : null;
      if (province && !PERSON_NAME.test(word)
        && (claim === 'bare' || (claim === 'name-only' && !nameBeforePhone))) {
        found.push(province);
      }
      if (ADDRESS_CHARACTER.test(word)) return found;
    }
  }
  return found;
}

/** segments 为电话前后的各段文字。 */
export function parseDestinationProvince(segments: readonly string[]): string | null {
  const words = segments.map((segment) =>
    segment
      .split(/[^\p{Script=Han}A-Za-z0-9]+/u)
      .map((word) => word.replace(LABEL, '').replace(/^中国/, ''))
      .filter(Boolean),
  );
  const leading = words.flat().flatMap((word) => {
    const province = provinceAt(word, 0);
    const claim = province ? provinceClaim(word, 0, province) : null;
    return province && (claim === 'official' || claim === 'division') ? [province] : [];
  });
  for (const provinces of [
    leading,
    words.flat().flatMap(provincesAfterName),
    provincesWithoutDivision(words),
  ]) {
    const distinct = new Set(provinces);
    if (distinct.size > 0) return distinct.size === 1 ? provinces[0] : null;
  }
  return null;
}

/** 以省名开头的地区文字不作为收货人姓名，“江西平”这类姓名除外。 */
export function startsWithProvinceName(word: string): boolean {
  return provinceAt(word, 0) !== null && !PERSON_NAME.test(word);
}
