import { ZTO_PROVINCE_OPTIONS } from '../price/external-order-charges';
import { localityAtStart, PREFECTURE_CITIES, type ProvinceCity } from './province-cities';

/**
 * 从收货文字中识别计费省份。省名也会出现在姓名、店名、道路、楼栋和单位名称里，
 * 因此先找出写着地址的一段文字，只采用地址里写明的省份。
 * 出现两个不同省份、省份与城市不符，或分不清是店名还是地址时返回 null，由填单人确认。
 */

/** 作为行政区的“市”，不含超市、市场、门市部、市民中心。 */
const CITY = '(?<!超)市(?!场|部|民(?:中心|广场|服务|公园|卡))';
const OFFICIAL_SUFFIX = new RegExp(`^(?:省|${CITY}|(?:壮族|回族|维吾尔)?自治区)`);
/** 与省份同名、但位于其他省市的区、州、县。 */
const SAME_NAME_LOCALITY = /^(?:河北区|海南区|海南州|海南藏族|河南县|河南蒙古族)/;
const STREET = '路|街(?!口)|大街|大道|巷|弄|胡同';
const BUILDING = '大厦|大楼|广场|花园|公寓|酒店|宾馆|饭店|商场|市场|大学|学院|医院|银行';
const PLACE_WORD = new RegExp(`${STREET}|${BUILDING}|公司|集团|商会|协会|工作室`);
/** 地名后直接接道路或楼栋，如“北京东路”“广东道1号”“广东国际大厦”“浙江工业大学”。 */
const NAMED_AFTER_PLACE = new RegExp(
  `^(?:[东西南北中大小新老一二三四五]{0,2}(?:${STREET}|道(?=\\d|$))|(?:[东西南北中大新老]|国际|发展|农业|建设|工业|商业|理工|师范)?(?:${BUILDING}))`,
);
/** 单位和店铺名称；“驻马店”等地名除外。 */
const UNIT_NAME = /公司|集团|商会|协会|老乡会|同乡会|联合会|工作室|经营部|门市部|超市|餐厅|小吃|酒楼|茶楼|中心|(?:厂|馆|(?<!驻马|瓦房|高碑)店)(?=$|\d)/;
const DIVISION = new RegExp(`^(\\p{Script=Han}{1,12}?)(自治[州县旗]|${CITY}|地区|州|[区县盟旗])`, 'u');
const CITY_SUFFIX = new RegExp(`^(?:${CITY}|地区|盟|州|\\p{Script=Han}{1,12}自治州)`, 'u');
const STREET_LEVEL = /[路街巷弄号栋]|(?<![酒茶])楼|大道|胡同/;
const ADDRESS_CHARACTER = new RegExp(
  `[省区县州镇]|${CITY}|(?<!老)乡|村(?![夫姑])|${STREET_LEVEL.source}`,
);
const NAME_LABEL = /^(?:收货人|收件人|联系人|姓名)/;
const LABEL = /^(?:收货地址|收件地址|详细地址|所在地区|收货人|收件人|联系人|姓名|地址|省份|联系电话|手机号码|手机号|手机|电话|寄件|收件)/;
/** 江西、安徽、云南等省名的首字也是姓氏，三个字且没有行政区文字时按姓名处理。 */
const PERSON_NAME = /^[江安宁甘吉云海]\p{Script=Han}{2}$/u;
/** 路、楼、区也是姓氏，如“路先生”；“路北区”这类地名除外。 */
const SURNAME_LIKE_PLACE = /^[路楼区]\p{Script=Han}{1,2}(?<![区县镇乡村路街])$/u;

/**
 * 省名后面的文字说明它有多可靠：locality 接着本省城市或直辖市区县，official 带“省”“市”“自治区”，
 * division 接着其他市、区、县；plain 接着别的文字，alone 只有省名。
 */
type Claim = 'locality' | 'official' | 'division' | 'plain' | 'alone';
type Found = { province: string; word: string };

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

/** 城市名后面接“市”等后缀或区县才确定是地名；“南京西路”“兰州拉面”“西安区”不算。 */
function isCityBefore(rest: string, city: ProvinceCity): boolean {
  if (CITY_SUFFIX.test(rest)) return true;
  return !/^[区县旗镇乡村]/.test(rest) && !NAMED_AFTER_PLACE.test(rest)
    && hasDivision(city.province, rest);
}

/** 省名之后先出现外省城市，如“广东老张乌鲁木齐市”，这里的省名不是地址。 */
function leadsToOtherProvince(province: string, place: string): boolean {
  return PREFECTURE_CITIES.some((city) => {
    const index = city.province === province ? -1 : place.indexOf(city.name);
    return index >= 0 && !ADDRESS_CHARACTER.test(place.slice(0, index))
      && isCityBefore(place.slice(index + city.name.length), city);
  });
}

function provinceClaim(text: string, index: number, province: string): Claim | null {
  if (SAME_NAME_LOCALITY.test(text.slice(index))) return null;
  const rest = text.slice(index + province.length);
  const suffix = rest.match(OFFICIAL_SUFFIX)?.[0] ?? '';
  const place = rest.slice(suffix.length);
  const locality = localityAtStart(province, place);
  if (locality && !NAMED_AFTER_PLACE.test(place.slice(locality.length))) return 'locality';
  if (leadsToOtherProvince(province, place)) return null;
  if (suffix) return 'official';
  if (hasDivision(province, place)) return 'division';
  if (!place) return 'alone';
  const unit = place.match(UNIT_NAME);
  const namesUnit = unit && !ADDRESS_CHARACTER.test(place.slice(0, unit.index));
  return namesUnit || NAMED_AFTER_PLACE.test(place) ? null : 'plain';
}

function leadingClaim(word: string): { province: string; claim: Claim } | null {
  const province = provinceAt(word, 0);
  const claim = province ? provinceClaim(word, 0, province) : null;
  return province && claim ? { province, claim } : null;
}

const isWritten = (claim: Claim) => claim !== 'plain' && claim !== 'alone';
const isStreetLevel = (word: string) => STREET_LEVEL.test(word) && !SURNAME_LIKE_PLACE.test(word);
/** 省名以外是否有行政区文字；“贵州”的“州”不算。 */
const hasDivisionText = (word: string) => !SURNAME_LIKE_PLACE.test(word)
  && ADDRESS_CHARACTER.test(word.slice(provinceAt(word, 0)?.length ?? 0));
/** 有行政区或道路门牌文字的一段；只写到区县的单位名称可能是收货人，不算。 */
const isAddress = (word: string) =>
  hasDivisionText(word) && (isStreetLevel(word) || !UNIT_NAME.test(word));
const startsWithCity = (word: string) => PREFECTURE_CITIES.some(({ name }) => word.startsWith(name));
const startsWithPlace = (word: string) => leadingClaim(word) !== null || startsWithCity(word);
/** 可以作为收货人的姓名或店名；“2单元”“丽景花园”这类门牌补充不算。 */
const isContactName = (word: string) => PERSON_NAME.test(word)
  || (/^[\p{Script=Han}A-Za-z]{2,32}$/u.test(word) && !/[座单元室层幢花园厦苑]/.test(word)
    && !isAddress(word) && !startsWithPlace(word));

/** 词首写明的省份。 */
function leadingProvinces(words: readonly string[]): Found[] {
  return words.flatMap((word) => {
    const found = leadingClaim(word);
    return found && isWritten(found.claim) ? [{ province: found.province, word }] : [];
  });
}

/** 一段没有分隔的文字中，姓名后面紧接的省份，如“张三浙江省杭州市”。 */
function provincesAfterName(words: readonly string[]): Found[] {
  return words.flatMap((word) => {
    const found: Found[] = [];
    for (let index = 1; index < word.length; index += 1) {
      // 首字可能是“路”“区”这类姓氏。
      if (ADDRESS_CHARACTER.test(word.slice(1, index))) break;
      const province = provinceAt(word, index);
      if (!province) continue;
      const claim = provinceClaim(word, index, province);
      // 省名前只有一个字，或后面又是省名时，省名多半是名字的一部分，如“张广东”；
      // 前面是城市时是偶然连成的文字，如“七台河南山区”。
      const next = index + province.length;
      const separate = index >= 2 && !startsWithCity(word)
        && (provinceAt(word, next) === null || SAME_NAME_LOCALITY.test(word.slice(next)));
      if (claim === 'official' || (claim && isWritten(claim) && separate)) found.push({ province, word });
      index += province.length - 1;
    }
    return found;
  });
}

/**
 * 写法不完整的省份，如“广东 深圳市”“浙江苍南 龙港镇”“上海南京西路1号”，只看到第一段地址为止。
 * 单独成词的“浙江苍南”也可能是“广东老张”这样的收货人，另有收货人时才采用。
 */
function looseProvinces(words: readonly string[], isContact: (word: string) => boolean): Found[] {
  const found: Found[] = [];
  for (const word of words) {
    const leading = leadingClaim(word);
    const wholeRegion = leading && (leading.claim === 'alone'
      || localityAtStart(leading.province, word.slice(leading.province.length))?.length
        === word.length - leading.province.length);
    if (leading && !PERSON_NAME.test(word) && (isAddress(word) || wholeRegion || !isContact(word))) {
      found.push({ province: leading.province, word });
    }
    if (isAddress(word)) break;
  }
  return found;
}

/** 地址里另有外省城市。省份写在带门牌的地址里时，没有门牌的文字不影响它。 */
function contradicts(found: Found, words: readonly string[]): boolean {
  return words.some((word) => {
    if (word === found.word || (isStreetLevel(found.word) && !isStreetLevel(word))) return false;
    if (provinceAt(word, 0) && !SAME_NAME_LOCALITY.test(word)) return false;
    if (localityAtStart(found.province, word)) return false;
    const city = PREFECTURE_CITIES.find(({ name }) => word.startsWith(name));
    if (!city || city.province === found.province) return false;
    return isCityBefore(word.slice(city.name.length), city);
  });
}

/**
 * 写着地址的各段文字：依次找道路门牌、行政区、带行政区的单位和地名。
 * 电话前后都只有地名时取后一段，前一段按收货人处理。
 */
function addressSegments(segments: readonly string[][]): readonly string[][] {
  for (const test of [isStreetLevel, isAddress, hasDivisionText]) {
    const matched = segments.filter((words) => words.some(test));
    if (matched.length > 0) return matched;
  }
  const places = segments.filter((words) => words.some(startsWithPlace));
  return places.length > 0 ? places.slice(-1) : segments;
}

/** 去掉“收货人”“地址”等标注；标注为收货人的文字不参与识别。 */
function splitWords(segment: string): { words: string[]; labelledContact: boolean } {
  let named = false;
  let labelledContact = false;
  const words = segment.split(/[^\p{Script=Han}A-Za-z0-9]+/u).flatMap((raw) => {
    const word = raw.replace(LABEL, '').replace(/^中国/, '');
    const contact = named || NAME_LABEL.test(raw);
    named = NAME_LABEL.test(raw) && !word;
    if (!word || (contact && !isAddress(word))) {
      labelledContact ||= Boolean(word);
      return [];
    }
    return [word];
  });
  return { words, labelledContact };
}

/** segments 为电话前后的各段文字，没有电话时只有一段。 */
export function parseDestinationProvince(segments: readonly string[]): string | null {
  const parts = segments.map(splitWords);
  const all = parts.map(({ words }) => words);
  const main = addressSegments(all);
  const words = main.flat();
  const addresses = words.filter(isAddress);
  const places = addresses.length > 0 ? addresses : words;

  // 与地址写在一起的单位名称可能是地址的一部分，不能当作另有收货人。
  const hasContact = (except: string) => parts.some((part) => part.labelledContact
    || part.words.some((word) => word !== except && isContactName(word)
      && !(main.includes(part.words) && UNIT_NAME.test(word))));
  const beforePhone = addresses.length === 0 && main[0] === all[0]
    && all.slice(1).some((rest) => rest.length > 0);
  const isContact = (word: string) => beforePhone || (segments.length > 1 && !hasContact(word));

  // 电话写在省市和街道之间时，省份在另一段；只采用带“省”“市”的正式写法，“福建沙县小吃”这类店名不算。
  const others = all.filter((part) => !main.includes(part)).flat().filter((word) =>
    isAddress(word) && OFFICIAL_SUFFIX.test(word.slice(provinceAt(word, 0)?.length ?? 0)));
  const found = [
    leadingProvinces(places),
    provincesAfterName(places),
    looseProvinces(words, isContact),
    leadingProvinces(others),
  ].find((items) => items.length > 0) ?? [];
  const agreed = new Set(found.map(({ province }) => province)).size === 1;
  return agreed && !found.some((item) => contradicts(item, places)) ? found[0]!.province : null;
}

/**
 * 除标注、标点和收货人以外只写了省份，如“浙江”“地址：浙江省”“王五 浙江省”。
 * text 不含电话和平台码；contact 为已确认的收货人。
 */
export function namesOnlyProvince(text: string, province: string, contact: string | null): boolean {
  const provinceAtEnd = new RegExp(
    `^(\\p{Script=Han}*?)(?:中国)?(?:${province}(?:省|市|(?:壮族|回族|维吾尔)?自治区)?)+$`, 'u',
  );
  return splitWords(text).words.every((word) => {
    const before = word.match(provinceAtEnd)?.[1];
    if (before === undefined) return word === contact;
    return !before || before === contact || isContactName(before);
  });
}

/** 以省名开头的地区文字不作为收货人姓名，“江西平”这类姓名除外。 */
export function startsWithProvinceName(word: string): boolean {
  return provinceAt(word, 0) !== null && !PERSON_NAME.test(word);
}
