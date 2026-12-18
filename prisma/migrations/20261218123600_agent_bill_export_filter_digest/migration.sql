-- 月账单导出终态会擦除筛选原值。新增带密钥的筛选摘要，供同一请求在生成完成后重试时核对条件。
-- 旧记录保持为空，仍按保留的筛选值核对。
ALTER TABLE "AgentMonthlyBillExport" ADD COLUMN "filterDigest" TEXT;
