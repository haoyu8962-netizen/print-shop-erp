import type { Prisma } from '../../generated/prisma/client';
import { formatDateInputShanghai } from '../format/dates';

const ORDER_SEQ_NAMESPACE = 'print-shop-erp:order-seq';
// 与 DailyDocumentSequence 的数据库检查一致。
export const MAX_DAILY_SEQUENCE = 9_999;

export class OrderNumberError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OrderNumberError';
  }
}

export type OrderSeqTxClient = {
  $executeRaw: Prisma.TransactionClient['$executeRaw'];
  order: Pick<Prisma.TransactionClient['order'], 'findMany'>;
  dailyDocumentSequence: Pick<Prisma.TransactionClient['dailyDocumentSequence'], 'findUnique' | 'upsert'>;
};

async function initialSequence(tx: OrderSeqTxClient, prefix: string) {
  // 每天首次使用时兼容当天已开出的普通单、重做和取消单。三、四位混排要按数值取最大值。
  const existing = await tx.order.findMany({
    where: { orderNo: { startsWith: prefix } },
    select: { orderNo: true },
  });
  let value = 0;
  let width = 4;
  for (const { orderNo } of existing) {
    const serial = orderNo.slice(prefix.length);
    if (!/^\d{3,4}$/.test(serial) || Number(serial) === 0) {
      throw new OrderNumberError('当天已有工单编号格式异常，请联系管理员核对。');
    }
    if (Number(serial) > value) {
      value = Number(serial);
      width = serial.length;
    }
  }
  return { value, width };
}

async function currentSequence(tx: OrderSeqTxClient, key: string, prefix: string) {
  const previous = await tx.dailyDocumentSequence.findUnique({ where: { key }, select: { value: true } });
  if (!previous) return initialSequence(tx, prefix);
  const { value } = previous;
  if (value >= 999) return { value, width: 4 };

  // 新的一天从 0001 开始，保证同日文本排序。切换当天已有三位号时延续该格式至 999。
  // 旧进程也持有同一把日期锁。它占用了下一号时，按当天工单重新核对最大序号。
  const lastShort = prefix + String(value).padStart(3, '0');
  const nextShort = prefix + String(value + 1).padStart(3, '0');
  const legacy = await tx.order.findMany({
    where: { orderNo: { in: [lastShort, nextShort] } }, select: { orderNo: true },
  });
  if (legacy.some(row => row.orderNo === nextShort)) return initialSequence(tx, prefix);
  return { value, width: legacy.length ? 3 : 4 };
}

export async function nextOrderNumber(tx: OrderSeqTxClient, date: Date): Promise<string> {
  const businessDate = formatDateInputShanghai(date).replaceAll('-', '');
  if (!/^\d{8}$/.test(businessDate)) throw new OrderNumberError('工单日期格式异常，请联系管理员核对。');
  const prefix = `GD-${businessDate.slice(2)}-`;
  const key = `ORDER:${businessDate}`;

  // 保持原来的日期锁，初始化、递增和建单一起提交或回滚。
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${`${ORDER_SEQ_NAMESPACE}:${businessDate}`}))`;
  const sequence = await currentSequence(tx, key, prefix);
  const value = sequence.value + 1;
  if (value > MAX_DAILY_SEQUENCE) {
    throw new OrderNumberError(`今日工单号已用完（${MAX_DAILY_SEQUENCE} 个），请次日再开单。`);
  }
  await tx.dailyDocumentSequence.upsert({
    where: { key },
    create: { key, value },
    update: { value },
    select: { value: true },
  });
  if (value === 9_000 || value === MAX_DAILY_SEQUENCE) {
    console.warn('[order:daily-number-capacity]', { businessDate, value, capacity: MAX_DAILY_SEQUENCE });
  }
  return prefix + String(value).padStart(sequence.width, '0');
}
