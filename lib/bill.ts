import Decimal from 'decimal.js';
import { randomUUID } from 'node:crypto';
import {
  BillStatus,
  OrderCostCategory,
  Role,
} from '../generated/prisma/enums';
import { db } from './db';
import type { ExecutionFence } from './execution-fence';
import { parseShanghaiMonthInstantRange } from './attendance';
import { orderCascadeLockKey } from './order/locks';
import { generateAgentMonthlyBillsForPeriod } from './agent-monthly-billing/generation';

// 月账单生成入口、旧账单归档读取与工单成本补录。
//
// 月账单只写 AgentMonthlyBill；定时任务与持久任务通过 `generateBillsForPeriod`
// 调用。旧 Bill / BillItem / BillPayment 三张表只读。

export class BillError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BillError';
  }
}

function costRequestLockKey(key: string): string {
  return `print-shop-erp:cost-request:${key}`;
}

const DECIMAL_12_2_MAX = new Decimal('9999999999.99');
const DECIMAL_12_3_MAX = new Decimal('999999999.999');
const DECIMAL_12_4_MAX = new Decimal('99999999.9999');

function parseFinanceDecimal(value: Decimal.Value, label: string): Decimal {
  try {
    const parsed = new Decimal(value);
    if (!parsed.isFinite()) throw new Error('non-finite');
    return parsed;
  } catch {
    throw new BillError(`${label}格式不合法`);
  }
}

function assertStoredDecimal(
  value: Decimal,
  options: {
    label: string;
    decimalPlaces: number;
    max: Decimal;
    nonNegative?: boolean;
  },
): void {
  if (options.nonNegative && value.lt(0)) {
    throw new BillError(`${options.label}必须是非负数`);
  }
  if (value.decimalPlaces() > options.decimalPlaces) {
    throw new BillError(
      `${options.label}小数最多 ${options.decimalPlaces} 位，不能静默舍入`,
    );
  }
  if (value.abs().gt(options.max)) {
    throw new BillError(
      `${options.label}超过可保存上限 ${options.max.toFixed(options.decimalPlaces)}`,
    );
  }
}

function normalizeOptionalText(value: string | null | undefined): string | null {
  return value?.trim() || null;
}

function optionalDecimalEquals(
  stored: Decimal.Value | null,
  requested: Decimal | null,
): boolean {
  if (stored === null || requested === null) {
    return stored === null && requested === null;
  }
  return new Decimal(stored).eq(requested);
}

// ─────────────────────────────────────────────────────────────────────
// 生成：定时任务入口，写入代理商月账单
// ─────────────────────────────────────────────────────────────────────

export type BillGenerationResult = {
  period: string;
  generated: Array<{
    billId: string;
    salesUserId: string;
    totalAmount: string;
    orderCount: number;
    isNew: boolean; // upsert: 首次生成 vs 已存在只补 items
    sequence: number;
    isSupplemental: boolean;
  }>;
  errors: Array<{ salesUserId: string; message: string }>;
};

// Bill groups commit independently. If a later group hits an infrastructure
// or programming failure, retain the committed prefix for counts-only
// observability and rethrow so the durable job retries instead of reporting a
// false success.
export class BillGenerationUnexpectedError extends Error {
  readonly partialResult: BillGenerationResult;

  constructor(
    message: string,
    partialResult: BillGenerationResult,
    cause: unknown,
  ) {
    super(message, { cause });
    this.name = 'BillGenerationUnexpectedError';
    this.partialResult = partialResult;
  }
}

// 生成指定账期的代理商月账单。返回值沿用旧字段名，定时任务据此汇总。
export async function generateBillsForPeriod(
  period: string,
  _actor: { id: string; role: Role },
  fence?: ExecutionFence,
): Promise<BillGenerationResult> {
  const result = await generateAgentMonthlyBillsForPeriod(period, _actor, {
    fence,
  });
  return {
    period: result.period,
    generated: result.generated.map((bill) => ({
      billId: bill.billId,
      salesUserId: bill.agentUserId,
      totalAmount: bill.totalAmount,
      orderCount: bill.orderCount,
      isNew: bill.created,
      sequence: 1,
      isSupplemental: false,
    })),
    errors: result.errors.map(({ agentUserId, message }) => ({ salesUserId: agentUserId, message })),
  };
}

// ─────────────────────────────────────────────────────────────────────
// Reads
// ─────────────────────────────────────────────────────────────────────

export async function listBills(filter: {
  salesUserId?: string;
  period?: string;
  status?: BillStatus;
} = {}) {
  if (filter.period !== undefined) {
    parseShanghaiMonthInstantRange(filter.period);
  }
  return db.bill.findMany({
    where: {
      ...(filter.salesUserId ? { salesUserId: filter.salesUserId } : {}),
      ...(filter.period ? { period: filter.period } : {}),
      ...(filter.status ? { status: filter.status } : {}),
    },
    orderBy: [
      { period: 'desc' },
      { salesUserId: 'asc' },
      { sequence: 'asc' },
    ],
    select: {
      id: true,
      salesUserId: true,
      period: true,
      sequence: true,
      openingAmount: true,
      totalAmount: true,
      paidAmount: true,
      status: true,
      issuedAt: true,
      paidAt: true,
      salesUser: { select: { displayName: true, role: true } },
    },
  });
}

/**
 * Full finance-of-record view. Callers must enforce `bill:view:all` before
 * invoking this read because it intentionally includes internal production,
 * outsource, rework and manual-cost evidence.
 */
export async function getAdminBillDetail(id: string) {
  return db.bill.findUnique({
    where: { id },
    select: {
      id: true,
      salesUserId: true,
      period: true,
      sequence: true,
      openingAmount: true,
      totalAmount: true,
      paidAmount: true,
      status: true,
      issuedAt: true,
      paidAt: true,
      remark: true,
      createdAt: true,
      updatedAt: true,
      salesUser: {
        select: {
          id: true,
          displayName: true,
          role: true,
        },
      },
      payments: {
        orderBy: [{ paidAt: 'asc' }, { createdAt: 'asc' }],
        include: {
          recordedBy: { select: { displayName: true } },
        },
      },
      items: {
        orderBy: { createdAt: 'asc' },
        select: {
          id: true,
          orderId: true,
          orderAmount: true,
          order: {
            select: {
              id: true,
              orderNo: true,
              customName: true,
              settlementType: true,
              processingAmount: true,
              finishedAt: true,
              status: true,
              shipments: {
                orderBy: { sequence: 'asc' },
                select: { sequence: true, weightKg: true },
              },
              customerCharges: {
                orderBy: { createdAt: 'asc' },
                select: {
                  amount: true,
                  status: true,
                  category: { select: { code: true, name: true } },
                  shipment: { select: { sequence: true } },
                },
              },
              costEntries: {
                orderBy: { createdAt: 'asc' },
                include: {
                  createdBy: { select: { displayName: true } },
                },
              },
              items: {
                select: {
                  tasks: {
                    where: { status: 'COMPLETED' },
                    select: { pieceworkAmount: true },
                  },
                },
              },
              productionJobs: { select: { wages: { select: { amount: true } } } },
              productionOperations: {
                select: {
                  reports: {
                    orderBy: [{ reportedAt: 'asc' }, { id: 'asc' }],
                    select: { amount: true },
                  },
                },
              },
              outsourceOrders: {
                where: { status: { not: 'CANCELLED' } },
                select: { amount: true },
              },
              reworkOrders: {
                select: {
                  id: true,
                  orderNo: true,
                  items: {
                    select: {
                      tasks: {
                        where: { status: 'COMPLETED' },
                        select: { pieceworkAmount: true },
                      },
                    },
                  },
                  productionJobs: { select: { wages: { select: { amount: true } } } },
                  productionOperations: {
                    select: {
                      reports: {
                        orderBy: [{ reportedAt: 'asc' }, { id: 'asc' }],
                        select: { amount: true },
                      },
                    },
                  },
                  outsourceOrders: {
                    where: { status: { not: 'CANCELLED' } },
                    select: { amount: true },
                  },
                  costEntries: {
                    orderBy: { createdAt: 'asc' },
                    select: {
                      id: true,
                      category: true,
                      description: true,
                      quantity: true,
                      unit: true,
                      unitPrice: true,
                      amount: true,
                      remark: true,
                      createdAt: true,
                      createdBy: { select: { displayName: true } },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
  });
}

export async function addOrderCostEntry(
  input: {
    idempotencyKey?: string;
    orderId: string;
    category: OrderCostCategory;
    description: string;
    quantity?: string | null;
    unit?: string | null;
    unitPrice?: string | null;
    amount: string;
    remark?: string | null;
  },
  actor: { id: string; role: Role },
) {
  if (actor.role !== Role.ADMIN) {
    throw new BillError('只有管理员可以补录成本');
  }
  const amount = parseFinanceDecimal(input.amount, '成本金额');
  assertStoredDecimal(amount, {
    label: '成本金额',
    decimalPlaces: 2,
    max: DECIMAL_12_2_MAX,
  });
  if (amount.isZero()) {
    throw new BillError('成本金额不能为 0');
  }
  if (
    input.category === OrderCostCategory.PIECEWORK ||
    input.category === OrderCostCategory.OUTSOURCE
  ) {
    throw new BillError('计件和外协成本由生产流水自动汇总，不能手工重复录入');
  }
  if (input.category !== OrderCostCategory.ADJUSTMENT && amount.isNegative()) {
    throw new BillError('普通成本必须大于 0；负数冲正请使用成本调整');
  }

  const quantityText = normalizeOptionalText(input.quantity);
  const unitPriceText = normalizeOptionalText(input.unitPrice);
  const quantity = quantityText
    ? parseFinanceDecimal(quantityText, '成本数量')
    : null;
  const unitPrice = unitPriceText
    ? parseFinanceDecimal(unitPriceText, '成本单价')
    : null;
  if (quantity) {
    assertStoredDecimal(quantity, {
      label: '成本数量',
      decimalPlaces: 3,
      max: DECIMAL_12_3_MAX,
      nonNegative: true,
    });
  }
  if (unitPrice) {
    assertStoredDecimal(unitPrice, {
      label: '成本单价',
      decimalPlaces: 4,
      max: DECIMAL_12_4_MAX,
      nonNegative: true,
    });
  }
  if (quantity && unitPrice && !quantity.times(unitPrice).toDecimalPlaces(2).eq(amount)) {
    throw new BillError('成本金额必须等于数量 × 单价（按两位小数四舍五入）');
  }

  const idempotencyKey = input.idempotencyKey?.trim() || randomUUID();
  const description = input.description.trim();
  const unit = normalizeOptionalText(input.unit);
  const remark = normalizeOptionalText(input.remark);
  return db.$transaction(async (tx) => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${costRequestLockKey(
      idempotencyKey,
    )}))`;
    // Keep cost writes in the same per-order critical section as fulfillment
    // flag changes. The request lock must stay first so retries of one request
    // serialize before they join the shared order lock.
    await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${orderCascadeLockKey(
      input.orderId,
    )}))`;
    const order = await tx.order.findUnique({
      where: { id: input.orderId },
      select: { id: true, isSfCollect: true },
    });
    if (!order) throw new BillError('工单不存在');

    const replay = await tx.orderCostEntry.findUnique({
      where: { idempotencyKey },
      select: {
        id: true,
        orderId: true,
        amount: true,
        category: true,
        description: true,
        quantity: true,
        unit: true,
        unitPrice: true,
        remark: true,
        createdById: true,
      },
    });
    if (replay) {
      if (
        replay.orderId !== input.orderId ||
        replay.createdById !== actor.id ||
        replay.category !== input.category ||
        !new Decimal(replay.amount as Decimal.Value).eq(amount) ||
        replay.description !== description ||
        !optionalDecimalEquals(
          replay.quantity as Decimal.Value | null,
          quantity,
        ) ||
        replay.unit !== unit ||
        !optionalDecimalEquals(
          replay.unitPrice as Decimal.Value | null,
          unitPrice,
        ) ||
        replay.remark !== remark
      ) {
        throw new BillError('成本请求标识已被其他记录使用，请刷新后重试');
      }
      return replay;
    }
    if (
      order.isSfCollect &&
      input.category === OrderCostCategory.SHIPPING
    ) {
      throw new BillError('顺丰到付工单由内部自行预约，不能录入物流费');
    }

    return tx.orderCostEntry.create({
      data: {
        idempotencyKey,
        orderId: input.orderId,
        category: input.category,
        description,
        quantity: quantity?.toFixed(3) ?? null,
        unit,
        unitPrice: unitPrice?.toFixed(4) ?? null,
        amount: amount.toFixed(2),
        remark,
        createdById: actor.id,
      },
    });
  });
}
