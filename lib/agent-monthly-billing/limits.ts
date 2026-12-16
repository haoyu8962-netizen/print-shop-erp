import Decimal from 'decimal.js';

/** 月账单、工单明细与调整的金额列均为 DECIMAL(12,2)。 */
export const BILL_AMOUNT_MAX = new Decimal('9999999999.99');
