/** 报价单没有给价的彩印档位：从这一档起转人工核价，不能填写金额。 */
export const COLOR_MANUAL_QUOTE_TIER = {
  productCode: 'EXT-COLOR-ICE-WHITE-160-MID',
  quantity: 2_000,
} as const;

/** 纸箱费末档上限；超过后按这个数量分段累计，不能调整。 */
export const CARTON_SEGMENT_QUANTITY = 5_000;
