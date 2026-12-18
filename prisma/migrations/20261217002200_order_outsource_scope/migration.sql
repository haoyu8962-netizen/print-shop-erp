-- 按生产版本固定外协工艺范围，之后修改工艺字典不再影响已投产的版本。
ALTER TABLE "Order"
  ADD COLUMN "outsourceCraftIds" TEXT[] NOT NULL DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "outsourceScopeVersion" INTEGER;

-- 只为仍在履约中的工单补当前版本的范围；未投产、已发货、已结算和已取消的工单不写入。
-- requiresOutsource 为 false 表示投产时没有外协工艺，范围为空。
-- requiresOutsource 为 true 时取字典当前的外协工艺，再按已有记录排除投产时属于厂内的工艺：
--   1. 当前版本已有该工艺的进度步骤；
--   2. 工单已完工，但该工艺的某个款式没有足额回货。完工时外协数量已经核对通过，
--      所以这类工艺是完工之后才改为外协的。
UPDATE "Order" AS o
SET
  "outsourceScopeVersion" = o."workOrderVersion",
  "outsourceCraftIds" = CASE WHEN o."requiresOutsource" THEN ARRAY(
    SELECT craft.id
    FROM "Craft" AS craft
    WHERE craft."isOutsource"
      AND EXISTS (
        SELECT 1 FROM "OrderItem" AS item
        WHERE item."orderId" = o.id AND craft.id = ANY (item.crafts)
      )
      AND NOT EXISTS (
        SELECT 1 FROM "ProductionProgressStep" AS step
        WHERE step."orderId" = o.id
          AND step."workOrderVersion" = o."workOrderVersion"
          AND step."craftId" = craft.id
      )
      AND (
        o."completedAt" IS NULL
        OR NOT EXISTS (
          SELECT 1 FROM "OrderItem" AS item
          WHERE item."orderId" = o.id
            AND craft.id = ANY (item.crafts)
            AND item.quantity > COALESCE((
              SELECT max(line.quantity)
              FROM "OutsourceOrderItemSnapshot" AS line
              JOIN "OutsourceOrder" AS outsource ON outsource.id = line."outsourceOrderId"
              WHERE line."orderItemId" = item.id
                AND outsource."orderId" = o.id
                AND outsource.status = 'RECEIVED'
            ), 0)
        )
      )
    ORDER BY craft.id
  ) ELSE ARRAY[]::TEXT[] END
WHERE o.status IN ('SCHEDULING', 'IN_PRODUCTION', 'COMPLETED', 'RELEASED', 'FOILING', 'PACKING')
   OR (o.status = 'ON_HOLD' AND o."scheduledAt" IS NOT NULL);
