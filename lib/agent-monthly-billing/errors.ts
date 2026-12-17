import { formatMoney } from '../dashboard/format';

export class AgentMonthlyBillingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AgentMonthlyBillingError';
  }
}

export class AgentMonthlyBillNotFoundError extends AgentMonthlyBillingError {
  constructor() {
    super('月度账单不存在');
    this.name = 'AgentMonthlyBillNotFoundError';
  }
}

/** 抵扣或补收已经保存，但计入后续草稿的步骤失败。 */
export class AgentMonthlyBillAllocationUnfinishedError extends AgentMonthlyBillingError {
  constructor(
    readonly creditId: string,
    kind: '抵扣' | '补收',
    options: { cause: unknown },
  ) {
    super(`${kind}已保存，无需重新录入；计入后续账单未完成，请重试计入`);
    this.name = 'AgentMonthlyBillAllocationUnfinishedError';
    this.cause = options.cause;
  }
}

export class AgentMonthlyBillFrozenError extends AgentMonthlyBillingError {
  constructor(message = '账单已确认，不可修改') {
    super(message);
    this.name = 'AgentMonthlyBillFrozenError';
  }
}

/** 草稿已按最新结算更新并保存，但与管理员核对过的内容不同，未确认。 */
export class AgentMonthlyBillReviewRequiredError extends AgentMonthlyBillingError {
  constructor(totalAmount: string) {
    super(`账单内容已更新，当前整单金额 ${formatMoney(totalAmount)}，请核对后再次确认`);
    this.name = 'AgentMonthlyBillReviewRequiredError';
  }
}

export class InvalidAgentMonthlyBillTransitionError extends AgentMonthlyBillingError {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidAgentMonthlyBillTransitionError';
  }
}
