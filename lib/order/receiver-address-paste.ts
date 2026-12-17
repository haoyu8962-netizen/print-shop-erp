import type { ClipboardEvent } from 'react';
import { normalizeZtoProvince } from '../price/external-order-charges';
import { namesOnlyProvince, parseDestinationProvince, startsWithProvinceName } from './destination-province';

const PHONE = /(?<!\d)(1[3-9](?:[-\s]?\d){9}|0\d{2,3}[-\s]?\d{7,8})(?!\d)/;

/**
 * Pasted receiver strings ("张三，138…，浙江省杭州市…[平台码]") are parsed once,
 * here, for every form that collects a delivery address. UI components only
 * render; they never re-implement the split.
 */
export type PastedReceiverFacts = {
  receiverName: string | null;
  receiverPhone: string | null;
  province: string | null;
};

export type ReceiverAddressDisplay = {
  address: string;
  platformCode: string | null;
  receiverName: string | null;
  receiverPhone: string | null;
};

type ParsedReceiverAddress = PastedReceiverFacts &
  Pick<ReceiverAddressDisplay, 'address' | 'platformCode'>;

export function parsePastedReceiverAddress(value: string): PastedReceiverFacts {
  const normalized = value
    .trim()
    .replace(/[\r\n\t,，|]+/g, ' ')
    .replace(/\s+/g, ' ');
  const phoneMatch = normalized.match(PHONE);
  const receiverPhone = phoneMatch?.[1]?.replace(/\s/g, '') ?? null;
  const province = parseDestinationProvince(
    phoneMatch ? normalized.split(phoneMatch[0]) : [normalized],
  );
  const explicitName = normalized.match(
    /(?:收货人|联系人|姓名)\s*[:：]?\s*([\p{Script=Han}A-Za-z·]{2,32}?)(?=\s|1[3-9]|0\d{2,3}|$)/u,
  )?.[1];
  const nameCandidates = normalized
    .replace(phoneMatch?.[0] ?? '', ' ')
    .replace(/(?:收货人|联系人|姓名|电话|手机|(?:收货|收件|详细)?地址)\s*[:：]?/g, ' ')
    .split(/\s+/)
    .map((candidate) => candidate.trim())
    .filter(
      (candidate) =>
        /^[\p{Script=Han}A-Za-z·]{2,32}$/u.test(candidate) &&
        !/[省市区县旗镇乡街道路巷号弄栋座单元室村组社区花园大厦]/u.test(candidate) &&
        !startsWithProvinceName(candidate),
    );
  const receiverName = (explicitName ?? nameCandidates[0] ?? null)?.slice(
    0,
    64,
  ) ?? null;
  return { receiverName, receiverPhone, province };
}

export function parseExternalReceiverDisplay(raw: string): ReceiverAddressDisplay {
  const text = raw.trim();
  if (!text) {
    return {
      address: '',
      platformCode: null,
      receiverName: null,
      receiverPhone: null,
    };
  }
  const phone =
    text.match(/1[3-9]\d{9}/)?.[0] ??
    text.match(/\d{3,4}-\d{7,8}/)?.[0] ??
    '';
  const platformCode =
    text.match(/\[[0-9A-Za-z-]{2,}\]|[@#][0-9A-Za-z-]{4,}#?/)?.[0] ??
    null;
  const withoutPhone = text.replace(phone, ' ');
  const parts = withoutPhone
    .split(/[,，;；\n\t]|\s{2,}/)
    .map((part) => part.trim())
    .filter(Boolean);
  const hasSeparator = /[,，;；\n\t]|\s{2,}/.test(withoutPhone);
  let inferredName = phone || hasSeparator ? (parts[0] ?? '') : '';
  inferredName = inferredName
    .replace(/\[[^\]]*\]/g, '')
    .replace(/[@#].*$/, '')
    .replace(/^(?:收货人|联系人|姓名)\s*[:：]?\s*/, '')
    .trim();
  if (
    inferredName.length > 10 ||
    /[省市区县旗镇乡街道路号栋楼层]/.test(inferredName)
  ) {
    inferredName = '';
  }
  const address = parts
    .slice(inferredName ? 1 : 0)
    .join(' ')
    .replace(platformCode ?? '', ' ')
    .replace(/^(?:地址)\s*[:：]?\s*/, '')
    .replace(/\s+/g, ' ')
    .trim();
  return {
    address,
    platformCode,
    receiverName: inferredName || null,
    receiverPhone: phone || null,
  };
}

/** Contact facts plus a display address; the shared paste field hands this to its parent. */
export function parseReceiverAddressInput(value: string): ParsedReceiverAddress {
  const facts = parsePastedReceiverAddress(value);
  const display = parseExternalReceiverDisplay(value);
  const displayName = display.receiverName === facts.province ? null : display.receiverName;
  return {
    // 没有电话时，逗号前的文字也可能是楼栋或门店，不作为收货人。
    receiverName: facts.receiverName ?? (facts.receiverPhone ? displayName : null),
    receiverPhone: facts.receiverPhone ?? display.receiverPhone,
    province: facts.province,
    address: display.address,
    platformCode: display.platformCode,
  };
}

const RECEIVER_NAME_LABEL = /收货人|联系人|姓名/;

type ReceiverFactSource = 'input' | 'paste';

/**
 * 所有收货地址表单共用一条规则：粘贴内容替换它识别到的字段；键入只填空字段，
 * 或更新仍等于上次识别结果（recognized）的字段。手工填写或更正过的内容不随地址文字变化。
 */
export function applyParsedReceiverFact(
  current: string | null | undefined,
  candidate: string | null | undefined,
  source: ReceiverFactSource,
  recognized?: string | null,
): string {
  const existing = current ?? '';
  if (!candidate) return existing;
  return source === 'paste' || !existing.trim() || existing === recognized ? candidate : existing;
}

type ReceiverFacts = PastedReceiverFacts & {
  /** 去掉省份前缀的详细地址，供分栏保存省市区的表单使用。 */
  addressDetail: string | null;
};

export type ReceiverAddressChange = {
  source: ReceiverFactSource;
  /** 整段地址文字的识别结果。 */
  parsed: ParsedReceiverAddress;
  /** 表单字段应保存的内容；current 为该字段现有内容。 */
  resolve: (fact: keyof ReceiverFacts, current: string | null | undefined) => string;
  /**
   * 计费省份应保存的内容。自动识别的省份始终跟随当前地址，地址不再写明省份时清空待确认，
   * 不沿用上一个地址的省份；手工选择的省份只在粘贴新的收货信息时替换。
   */
  resolveBillingProvince: (current: string | null | undefined) => string;
  recognition: ReceiverRecognition;
};

export type ReceiverRecognition = {
  text: string;
  /** 截至这段文字，各字段最近一次识别到的内容。 */
  facts: ReceiverFacts;
};

export function recognizeReceiver(text: string): ReceiverRecognition {
  return { text, facts: receiverFacts(text, parseReceiverAddressInput(text)) };
}

function receiverFacts(text: string, parsed: ParsedReceiverAddress): ReceiverFacts {
  const contact = confirmsReceiverName(text, parsed) ? parsed.receiverName : null;
  const rest = text.replace(PHONE, ' ').replace(parsed.platformCode ?? '', '');
  const provinceOnly = parsed.province !== null && namesOnlyProvince(rest, parsed.province, contact);
  return {
    receiverName: parsed.receiverName,
    receiverPhone: parsed.receiverPhone,
    province: parsed.province,
    addressDetail: provinceOnly ? null : stripProvincePrefix(parsed.address, parsed.province) || null,
  };
}

/**
 * 地址文字每次变化后的处理结果。pasted 为本次粘贴的原文，键入时为 null；
 * before 为修改前的地址文字和识别结果。
 */
export function receiverAddressChange(
  next: string,
  pasted: string | null,
  before: ReceiverRecognition,
): ReceiverAddressChange {
  const previous = before.facts;
  const parsed = parseReceiverAddressInput(next);
  const facts = receiverFacts(next, parsed);
  const supplied = pasted === null ? null : {
    ...suppliedReceiverFacts(pasted),
    addressDetail: facts.addressDetail,
  };
  // 从地址里删掉姓名后，剩下的楼栋名称不替换已经识别到的姓名。
  const keepsPrevious = (fact: keyof ReceiverFacts) =>
    fact === 'receiverName' && previous[fact] !== null && !confirmsReceiverName(next, facts);
  const latest = (fact: keyof ReceiverFacts) =>
    supplied?.[fact] ?? (keepsPrevious(fact) ? null : facts[fact]) ?? previous[fact];
  return {
    source: supplied ? 'paste' : 'input',
    parsed,
    resolve: (fact, current) => supplied?.[fact]
      ? applyParsedReceiverFact(current, supplied[fact], 'paste')
      : applyParsedReceiverFact(
          current, facts[fact], 'input', keepsPrevious(fact) ? null : previous[fact],
        ),
    resolveBillingProvince: (current) => {
      const existing = current ?? '';
      const follows = !existing.trim()
        || existing === parseReceiverAddressInput(before.text).province
        || Boolean(supplied?.province || supplied?.receiverPhone);
      return follows ? (parsed.province ?? '') : existing;
    },
    recognition: {
      text: next,
      facts: {
        receiverName: latest('receiverName'),
        receiverPhone: latest('receiverPhone'),
        province: latest('province'),
        addressDetail: latest('addressDetail'),
      },
    },
  };
}

type PartyReceiverDefaults = {
  name: string;
  phone: string;
  province: string;
  city: string;
  district: string;
  detail: string;
};

/**
 * 往来方默认收货地址的粘贴规则：粘贴内容写明省份和详细地址时，整组替换省市区与详细地址；
 * 只写省份而地址已有内容时，不改动已填地址，提示补充完整地址；其余按字段各自的规则更新。
 */
export function applyPartyReceiverChange(
  current: PartyReceiverDefaults,
  change: ReceiverAddressChange,
): { next: PartyReceiverDefaults; notice: string | null } {
  const pastedProvince = change.source === 'paste' ? change.parsed.province : null;
  const detailGiven = change.resolve('addressDetail', '') !== '';
  const contacts = {
    name: change.resolve('receiverName', current.name),
    phone: change.resolve('receiverPhone', current.phone),
  };
  const hasAddress = [current.city, current.district, current.detail].some((part) => part.trim());
  if (pastedProvince && !detailGiven && hasAddress && pastedProvince !== current.province) {
    return {
      next: { ...current, ...contacts },
      notice: `只识别到省份“${pastedProvince}”，没有改动已填的地址。请粘贴包含省、市和详细地址的完整地址。`,
    };
  }
  // 省份可能来自粘贴框里原有的文字，整组替换时以整段文字的省份为准。
  const replacing = pastedProvince !== null && detailGiven;
  return {
    next: {
      ...contacts,
      province: replacing ? pastedProvince : change.resolve('province', current.province),
      city: replacing ? '' : current.city,
      district: replacing ? '' : current.district,
      detail: change.resolve('addressDetail', current.detail),
    },
    notice: null,
  };
}

export type BillingProvinceCheck = { kind: 'missing' | 'conflict'; message: string };

/** 报价前核对计费省份；尚未填写地址或省份与地址一致时返回 null。 */
export function checkBillingProvince(
  address: string,
  billingProvince: string | null | undefined,
): BillingProvinceCheck | null {
  if (!address.trim()) return null;
  const recognized = parseReceiverAddressInput(address).province;
  const billing = billingProvince?.trim() ?? '';
  if (!billing) {
    return {
      kind: 'missing',
      message: recognized
        ? `地址中的省份是${recognized}，请补充省份后再核对费用。`
        : '没有从地址中识别到省份，请补充省份后再核对费用。',
    };
  }
  if (!recognized || recognized === (normalizeZtoProvince(billing) ?? billing)) return null;
  return {
    kind: 'conflict',
    message: `地址中的省份是${recognized}，与当前填写的${billing}不同，请核对后再报价。`,
  };
}

/** 地址中间的文字可能是楼栋或门店；有电话、有“收货人”标注或写在开头时才确认是姓名。 */
function confirmsReceiverName(text: string, facts: PastedReceiverFacts): boolean {
  if (!facts.receiverName) return false;
  return Boolean(facts.receiverPhone) || RECEIVER_NAME_LABEL.test(text)
    || text.trimStart().startsWith(facts.receiverName);
}

/** 粘贴原文自身带有的收件信息。单独粘贴的一段文字没有电话、省份或“收货人”标注，不能确定它是姓名。 */
function suppliedReceiverFacts(pasted: string): PastedReceiverFacts {
  const facts = parseReceiverAddressInput(pasted);
  const complete = Boolean(facts.receiverPhone || facts.province || RECEIVER_NAME_LABEL.test(pasted));
  return {
    receiverName: complete && confirmsReceiverName(pasted, facts) ? facts.receiverName : null,
    receiverPhone: facts.receiverPhone,
    province: facts.province,
  };
}

/**
 * Detail line for structured party addresses: drop the province the paste
 * already produced, but only when an administrative suffix confirms it is the
 * province (「广东大厦1号」keeps its building name; 「广东省…」is stripped).
 */
export function stripProvincePrefix(address: string, province: string | null): string {
  if (!province) return address.trim();
  return address
    .replace(new RegExp(`^${province}(?:省|市|壮族自治区|回族自治区|维吾尔自治区|自治区)`), '')
    .trim();
}

/**
 * The textarea value as it would read after the paste lands at the caret.
 * `textarea.value` is LF-normalized by the HTML spec, so clipboard CRLF/CR is
 * normalized too; otherwise an identical re-paste would compare unequal.
 */
export function pastedTextareaValue(event: ClipboardEvent<HTMLTextAreaElement>): string {
  const pasted = event.clipboardData.getData('text').replace(/\r\n?/g, '\n');
  const textarea = event.currentTarget;
  const start = textarea.selectionStart ?? textarea.value.length;
  const end = textarea.selectionEnd ?? start;
  return `${textarea.value.slice(0, start)}${pasted}${textarea.value.slice(end)}`;
}
