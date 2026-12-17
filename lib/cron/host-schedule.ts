export type HostCronTask = {
  endpoint: string;
  schedule: string;
  name: string;
  timing: string;
};

/**
 * 应用主机的定时任务清单，供运维页展示。调度时间以 `deploy/crontab.example` 为准，
 * cron-deployment-config.test.ts 核对本清单、部署计划、命令允许的任务与接口目录逐项一致。
 */
export const HOST_CRON_TASKS: readonly HostCronTask[] = [
  { endpoint: 'daily-salary', schedule: '30 0 * * *', name: '师傅日薪结算', timing: '每日 00:30' },
  { endpoint: 'outsource-overdue', schedule: '10 8 * * *', name: '外协超期推送', timing: '每日 08:10' },
  { endpoint: 'order-overdue', schedule: '20 8 * * *', name: '承诺交期逾期推送', timing: '每日 08:20' },
  { endpoint: 'pending-factory-backlog', schedule: '30 8 * * *', name: '待工厂确认积压推送', timing: '每日 08:30' },
  { endpoint: 'production-alerts', schedule: '*/10 * * * *', name: '报工超前与下发未认领扫描', timing: '每 10 分钟' },
  { endpoint: 'order-export-cleanup', schedule: '15 2 * * *', name: '工单导出过期产物与筛选隐私清理', timing: '每日 02:15' },
  { endpoint: 'generate-bills', schedule: '40 0 1 * *', name: '销售应收账单生成', timing: '每月 1 号 00:40' },
];

export function hostCronCommand(endpoint: string): string {
  return `/usr/local/sbin/print-shop-erp-cron ${endpoint}`;
}
