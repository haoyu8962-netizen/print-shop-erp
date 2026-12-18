-- 草稿提交时才生成第一条报价。从未提交的草稿可以直接取消，此时仍没有报价，价格版本保持为零；
-- 提交之后的任何状态仍要求价格版本不小于 1。
ALTER TABLE "Order" DROP CONSTRAINT "Order_priceRevision_check";
ALTER TABLE "Order" ADD CONSTRAINT "Order_priceRevision_check" CHECK (
  "priceRevision" >= 1
  OR (
    "priceRevision" = 0
    AND "quotedPricingRevisionId" IS NULL
    AND (
      "status" = 'DRAFT'::"OrderStatus"
      OR ("status" = 'CANCELLED'::"OrderStatus" AND "submittedAt" IS NULL)
    )
    AND (
      "settlementType" = 'EXTERNAL_SALES'::"OrderSettlementType"
      OR "purpose" = ANY (ARRAY['SAMPLE_SHIPMENT'::"OrderPurpose", 'PROOF'::"OrderPurpose"])
    )
  )
);
