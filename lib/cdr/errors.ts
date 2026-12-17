export class CdrBundleError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CdrBundleError';
  }
}

export class CdrBundleOutOfScopeError extends CdrBundleError {
  constructor(orderNos: readonly string[]) {
    const shown = orderNos.slice(0, 10).join('、');
    super(`以下工单已不在待生产范围：${shown}${orderNos.length > 10 ? ` 等 ${orderNos.length} 单` : ''}。请刷新工单后重新选择；确需下载时，在管理工作台的“全部已提交工单”中选择`);
    this.name = 'CdrBundleOutOfScopeError';
  }
}

export class CdrBundleStaleError extends CdrBundleError {
  constructor() {
    super('CDR 文件已更新，请刷新工单后重新生成');
    this.name = 'CdrBundleStaleError';
  }
}
