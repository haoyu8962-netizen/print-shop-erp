-- 已核实计入后续登记的旧产量和工资只由该次登记保存，不能把该次登记改回未完成。
-- 与包含关系的写入共用工单锁，避免两者同时提交。
CREATE FUNCTION protect_included_history_registration() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = 'COMPLETED' AND NEW.status <> 'COMPLETED' THEN
    PERFORM pg_advisory_xact_lock(hashtext('print-shop-erp:order-cascade:' || OLD."orderId"));
    IF EXISTS (SELECT 1 FROM "ProductionFactReview" r JOIN "ProductionJob" j ON j.id = r."jobId"
      WHERE j."orderId" = OLD."orderId" AND r.status = 'RESOLVED'
        AND r.evidence->>'resolution' = 'INCLUDED_LATER' AND r.evidence->>'relatedJobId' = OLD.id) THEN
      RAISE EXCEPTION 'Completed production includes verified historical output';
    END IF;
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER "ProductionJob_included_history_guard" BEFORE UPDATE ON "ProductionJob"
  FOR EACH ROW EXECUTE FUNCTION protect_included_history_registration();
