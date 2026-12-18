-- 每次选择设计文件时由页面生成的编号。没有收到登记结果时重新上传沿用同一编号，同一款式只保存一份。
-- 已有文件没有编号，保持为空；空值之间不冲突，不需要补数据。
ALTER TABLE "OrderItemDesign" ADD COLUMN "clientUploadId" TEXT;

CREATE UNIQUE INDEX "OrderItemDesign_orderItemId_clientUploadId_key"
  ON "OrderItemDesign"("orderItemId", "clientUploadId");
