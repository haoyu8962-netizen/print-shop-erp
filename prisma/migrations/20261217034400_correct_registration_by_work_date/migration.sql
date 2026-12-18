-- 同一任务可以在更正后隔日重新登记。已结算检查只针对本次登记日期的工资；
-- 更早日期已冲回为零的工资即使已结算，也不再阻止更正。任何日期仍有未冲回或待核定的金额时继续拒绝。
CREATE OR REPLACE FUNCTION check_production_job_target() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE target_order text; target_version integer; target_lane text;
BEGIN
  IF NEW."operationId" IS NOT NULL THEN
    SELECT "orderId", "workOrderVersion", "operationType"::text INTO target_order, target_version, target_lane FROM "ProductionOperation" WHERE id=NEW."operationId";
    IF target_lane = 'PACKING' THEN RAISE EXCEPTION 'Packing does not belong to production completion'; END IF;
  ELSE
    SELECT "orderId", "workOrderVersion" INTO target_order, target_version FROM "ProductionProgressStep" WHERE id=NEW."progressStepId";
  END IF;
  IF target_order IS DISTINCT FROM NEW."orderId" OR target_version IS DISTINCT FROM NEW."workOrderVersion" THEN RAISE EXCEPTION 'Production target mismatch'; END IF;
  IF TG_OP = 'UPDATE' AND OLD.status IN ('COMPLETED','CARRIED') AND NEW IS DISTINCT FROM OLD THEN
    IF NOT (OLD.status='COMPLETED' AND NEW.status='PENDING' AND NEW.revision=OLD.revision+1
      AND NEW."completedQty" IS NULL AND NEW."completedAt" IS NULL AND NEW."workDate" IS NULL
      AND NEW."workerId"=OLD."workerId" AND NEW."plannedQty"=OLD."plannedQty"
      AND NEW."orderId"=OLD."orderId" AND NEW."workOrderVersion"=OLD."workOrderVersion"
      AND NEW."operationId" IS NOT DISTINCT FROM OLD."operationId" AND NEW."progressStepId" IS NOT DISTINCT FROM OLD."progressStepId"
      AND EXISTS (SELECT 1 FROM "OrderLog" WHERE "orderId"=OLD."orderId" AND action='PRODUCTION_ERROR_CORRECTED'
        AND "changedFields"->>'jobId'=OLD.id AND ("changedFields"->>'correctionRevision')::integer=NEW.revision)
      AND NOT EXISTS (SELECT 1 FROM "ProductionWage" WHERE "jobId"=OLD.id
        AND (amount IS NULL OR amount<>0 OR ("settlementId" IS NOT NULL AND "workDate"=OLD."workDate"))))
    THEN RAISE EXCEPTION 'Completed production is immutable without an unsettled error correction'; END IF;
  END IF;
  RETURN NEW;
END $$;
