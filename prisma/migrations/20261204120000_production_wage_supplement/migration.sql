-- 业主 2026-12-04 规则 4：日结已锁定后补登的协作提成另记待补发。
-- 只新增表与触发器；不改已有表、不回填数据、不重定义已有函数。
CREATE TABLE "ProductionWageSupplement" (
    "id" TEXT NOT NULL,
    "jobId" TEXT NOT NULL,
    "workerId" TEXT NOT NULL,
    "workDate" DATE NOT NULL,
    "settlementId" TEXT NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'DUE',
    "previousAmount" DECIMAL(14,2) NOT NULL,
    "targetAmount" DECIMAL(14,2) NOT NULL,
    "commissionAmount" DECIMAL(14,2) NOT NULL,
    "expectedAmount" DECIMAL(14,2),
    "evidence" JSONB NOT NULL,
    "reason" TEXT NOT NULL,
    "requestKey" TEXT NOT NULL,
    "revision" INTEGER NOT NULL DEFAULT 0,
    "createdById" TEXT NOT NULL,
    "resolvedById" TEXT,
    "resolvedAt" TIMESTAMPTZ(3),
    "resolutionReason" TEXT,
    "createdAt" TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ProductionWageSupplement_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "ProductionWageSupplement_status_check" CHECK ("status" IN ('DUE', 'DISMISSED')),
    CONSTRAINT "ProductionWageSupplement_amounts_check" CHECK (
      "commissionAmount" > 0 AND "previousAmount" >= 0
      AND "targetAmount" = "previousAmount" + "commissionAmount"
      -- 请假冻结日补真实登记时保底才生效（规则 2），应补可以大于本笔提成，不设上限。
      AND ("expectedAmount" IS NULL OR "expectedAmount" >= 0)
    )
);

CREATE UNIQUE INDEX "ProductionWageSupplement_requestKey_key" ON "ProductionWageSupplement"("requestKey");
CREATE INDEX "ProductionWageSupplement_workerId_workDate_status_idx" ON "ProductionWageSupplement"("workerId", "workDate", "status");
CREATE INDEX "ProductionWageSupplement_jobId_workerId_idx" ON "ProductionWageSupplement"("jobId", "workerId");
CREATE INDEX "ProductionWageSupplement_status_workDate_idx" ON "ProductionWageSupplement"("status", "workDate");

ALTER TABLE "ProductionWageSupplement" ADD CONSTRAINT "ProductionWageSupplement_jobId_fkey" FOREIGN KEY ("jobId") REFERENCES "ProductionJob"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ProductionWageSupplement" ADD CONSTRAINT "ProductionWageSupplement_workerId_fkey" FOREIGN KEY ("workerId") REFERENCES "User"("id") ON DELETE RESTRICT ON UPDATE CASCADE;
ALTER TABLE "ProductionWageSupplement" ADD CONSTRAINT "ProductionWageSupplement_settlementId_fkey" FOREIGN KEY ("settlementId") REFERENCES "PieceworkSettlement"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- Append-only; same day/settlement lock keys as protect_production_wage (lib/salary/piecework-lock.ts).
CREATE FUNCTION protect_production_wage_supplement() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE j "ProductionJob"; s "PieceworkSettlement"; w "ProductionWage";
BEGIN
  IF TG_OP = 'DELETE' THEN RAISE EXCEPTION 'Wage supplements are append-only'; END IF;
  PERFORM pg_advisory_xact_lock(hashtext('print-shop-erp:piecework-reporting-day:' || NEW."workDate"::text));
  PERFORM pg_advisory_xact_lock(hashtext('print-shop-erp:piecework-settlement:' || NEW."workerId" || ':' || NEW."workDate"::text));
  IF TG_OP = 'INSERT' THEN
    IF NEW.status <> 'DUE' OR NEW.revision <> 0 OR NEW."resolvedById" IS NOT NULL OR NEW."resolvedAt" IS NOT NULL OR NEW."resolutionReason" IS NOT NULL THEN
      RAISE EXCEPTION 'New wage supplements must be due and unresolved';
    END IF;
    SELECT * INTO j FROM "ProductionJob" WHERE id = NEW."jobId";
    IF j.status <> 'COMPLETED' OR j."workDate" IS DISTINCT FROM NEW."workDate" THEN
      RAISE EXCEPTION 'Wage supplements require completed production on the same work date';
    END IF;
    SELECT * INTO s FROM "PieceworkSettlement" WHERE "reporterId" = NEW."workerId" AND "workDate" = NEW."workDate";
    IF s.id IS NULL OR s.id <> NEW."settlementId" THEN RAISE EXCEPTION 'Wage supplements require the settled work day'; END IF;
    SELECT * INTO w FROM "ProductionWage" WHERE "jobId" = NEW."jobId" AND "workerId" = NEW."workerId" AND "workDate" = NEW."workDate";
    IF w.id IS NOT NULL AND w."settlementId" IS NULL THEN RAISE EXCEPTION 'Unsettled wages must be adjusted directly'; END IF;
    RETURN NEW;
  END IF;
  IF NOT (OLD.status = 'DUE' AND NEW.status = 'DISMISSED' AND NEW.revision = OLD.revision + 1
    AND NEW."resolvedById" IS NOT NULL AND NEW."resolvedAt" IS NOT NULL AND NEW."resolutionReason" IS NOT NULL
    AND NEW.id = OLD.id AND NEW."jobId" = OLD."jobId" AND NEW."workerId" = OLD."workerId" AND NEW."workDate" = OLD."workDate"
    AND NEW."settlementId" = OLD."settlementId" AND NEW."previousAmount" = OLD."previousAmount" AND NEW."targetAmount" = OLD."targetAmount"
    AND NEW."commissionAmount" = OLD."commissionAmount" AND NEW."expectedAmount" IS NOT DISTINCT FROM OLD."expectedAmount"
    AND NEW.evidence = OLD.evidence AND NEW.reason = OLD.reason AND NEW."requestKey" = OLD."requestKey"
    AND NEW."createdById" = OLD."createdById" AND NEW."createdAt" = OLD."createdAt") THEN
    RAISE EXCEPTION 'Wage supplements can only be closed once with evidence';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "ProductionWageSupplement_protect" BEFORE INSERT OR UPDATE OR DELETE ON "ProductionWageSupplement"
  FOR EACH ROW EXECUTE FUNCTION protect_production_wage_supplement();

-- check_production_job_target only sees ProductionWage; a collaborator with only a supplement must also pin the registration.
CREATE FUNCTION protect_job_with_wage_supplement() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = 'COMPLETED' AND NEW.status <> 'COMPLETED'
    AND EXISTS (SELECT 1 FROM "ProductionWageSupplement" WHERE "jobId" = OLD.id) THEN
    RAISE EXCEPTION 'Completed production with settled-day wage supplements is immutable';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "ProductionJob_wage_supplement_guard" BEFORE UPDATE ON "ProductionJob"
  FOR EACH ROW EXECUTE FUNCTION protect_job_with_wage_supplement();
