import { OrderStatus } from '../../generated/prisma/enums';

// 新单通知的摘要只取自本表：按单据类型和提交后的状态选择固定句子，
// 不携带客户、提交人或金额。
const SUMMARIES = {
  order: {
    packing: '新工单已提交，待发货',
    released: '新工单已提交，已进入履约',
    confirmed: '新工单已提交，待安排生产',
    pending: '新工单已提交，待处理资料或费用',
  },
  rework: {
    packing: '重做工单已提交，待发货',
    released: '重做工单已提交，已下发生产',
    confirmed: '重做工单已提交，待安排生产',
    pending: '重做工单已提交，待处理资料或费用',
  },
} as const;

// 载荷没有可信状态时使用，只说明已提交，引导收件人打开工单查看进度。
const NEUTRAL_SUMMARY = '工单已提交，请打开工单查看当前进度';

const TRUSTED_SUMMARIES: ReadonlySet<string> = new Set(
  Object.values(SUMMARIES).flatMap((group) => Object.values(group)),
);

export function orderSubmittedSummary(
  kind: keyof typeof SUMMARIES,
  status: string,
): string {
  const group = SUMMARIES[kind];
  switch (status) {
    case OrderStatus.COMPLETED:
    case OrderStatus.PACKING:
      return group.packing;
    // 重做单生成工序后写入 SCHEDULING，含义与 RELEASED 相同。
    case OrderStatus.SCHEDULING:
    case OrderStatus.RELEASED:
      return group.released;
    case OrderStatus.CONFIRMED:
      return group.confirmed;
    case OrderStatus.SUBMITTED:
    case OrderStatus.PENDING_FACTORY:
      return group.pending;
    default:
      return NEUTRAL_SUMMARY;
  }
}

/** 表内句子原样保留，其他内容（含升级前入队的旧载荷）换成中性提示。 */
export function trustedOrderSubmittedSummary(summary: unknown): string {
  return typeof summary === 'string' && TRUSTED_SUMMARIES.has(summary)
    ? summary
    : NEUTRAL_SUMMARY;
}
