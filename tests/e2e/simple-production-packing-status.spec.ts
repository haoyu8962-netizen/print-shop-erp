import { expect, test } from '@playwright/test';
import { E2E_USERS, login, uniqueSuffix, withDb } from './_helpers';

/**
 * 单人生产的打包不需要师傅登记，完工后工单停在打包阶段、打包工序保持待处理。
 * 详情的「生产与业务资料」应写无需登记；旧扫码流程的同样数据仍显示真实报工状态。
 */
async function seedPackingOrder(simpleProduction: boolean) {
  const suffix = uniqueSuffix();
  const orderId = `e2e-packing-status-${simpleProduction ? 'simple' : 'legacy'}-${suffix}`;
  return withDb(async (db) => {
    const users = (await db.query<{ id: string; username: string }>(
      'SELECT id, username FROM "User" WHERE username = ANY($1::text[])',
      [[E2E_USERS.owner.username, E2E_USERS.sales.username]],
    )).rows;
    const owner = users.find((user) => user.username === E2E_USERS.owner.username)!.id;
    const sales = users.find((user) => user.username === E2E_USERS.sales.username)!.id;
    const itemId = `${orderId}-item`;
    await db.query('BEGIN');
    try {
      await db.query(
        `INSERT INTO "Order" (id, "orderNo", "submitterId", "submitterRole", "settlementType", "createdById",
           status, "simpleProduction", "completedAt", "isUrgent", "customName", "receiverName", "receiverPhone", "receiverAddress",
           "isSfCollect", "promisedDate", "packageRequirement", "totalAmount", "submittedAt", "createdAt", "updatedAt")
         VALUES ($1, $2, $4, 'SALES'::"Role", 'EXTERNAL_SALES'::"OrderSettlementType", $3,
           'PACKING'::"OrderStatus", $5, CASE WHEN $5 THEN now() AT TIME ZONE 'UTC' END, FALSE, '打包工序状态核对', '甲收货人', '13800138000',
           '佛山市南海区测试一路 1 号', FALSE, DATE '2026-12-30', '每袋 100 个', 0,
           now() AT TIME ZONE 'UTC', now() AT TIME ZONE 'UTC', now() AT TIME ZONE 'UTC')`,
        [orderId, `E2E-PACK-${suffix.toUpperCase()}`, owner, sales, simpleProduction],
      );
      await db.query(
        `INSERT INTO "OrderItem" (id, "orderId", sequence, fig, name, "pricingRoute", "productStructure", specification,
           "paperType", quantity, "foilColors", "frontFoilColors", "foilTechnique", "hasLocalFoil", "isDoubleSided", "isDoubleColor",
           crafts, "createdAt", "updatedAt")
         VALUES ($1, $2, 1, 1, '甲款', 'CUSTOM_SINGLE_FLAT_FOIL'::"OrderItemPricingRoute", 'STANDARD_ENVELOPE'::"OrderProductStructure",
           '9cm × 17cm', '珠光纸', 1000, ARRAY['哑金']::text[], ARRAY['哑金']::text[], 'FLAT'::"OrderFoilTechnique", FALSE, FALSE, FALSE,
           ARRAY[]::text[], now(), now())`,
        [itemId, orderId],
      );
      const operations = [
        { id: `${orderId}-full`, type: 'FULL', unit: 'PER_PIECE', status: 'COMPLETED' },
        { id: `${orderId}-packing`, type: 'PACKING', unit: 'PER_BAG', status: 'PENDING' },
      ];
      for (const operation of operations) {
        await db.query(
          `INSERT INTO "ProductionOperation" (id, "orderId", "workOrderVersion", "operationType", unit, status, "plannedQty", "createdAt", "updatedAt")
           VALUES ($1, $2, 1, $3::"PieceworkOperationType", $4::"PieceworkRateUnit", $5::"ProductionOperationStatus", 1000, now(), now())`,
          [operation.id, orderId, operation.type, operation.unit, operation.status],
        );
        await db.query(
          `INSERT INTO "ProductionOperationSource" (id, "operationId", "sourceType", "orderItemId", "sourceQty", "createdAt")
           VALUES ($1, $2, 'ORDER_ITEM', $3, 1000, now())`,
          [`${operation.id}-source`, operation.id, itemId],
        );
      }
      await db.query('COMMIT');
    } catch (error) {
      await db.query('ROLLBACK');
      throw error;
    }
    return orderId;
  });
}

test('单人生产完工后打包显示无需登记，旧扫码流程仍显示待报工', async ({ page }) => {
  const simpleOrderId = await seedPackingOrder(true);
  const legacyOrderId = await seedPackingOrder(false);
  await login(page);

  const operationsRow = page.locator('section[aria-label="生产概况与业务资料"] div').filter({ has: page.getByText('计件生产工序', { exact: true }) });
  // 每款「设计文件与工艺资料」里的生产工序须与概况一致。
  const itemOperationsRow = async (orderId: string) => {
    const disclosure = page.locator(`#detail-design-item-${orderId}-item`);
    await disclosure.locator('> summary').click();
    return disclosure.locator('dt:text-is("生产工序") + dd');
  };

  await page.goto(`/orders/${simpleOrderId}`);
  await expect(operationsRow.locator('dd')).toHaveText('专版烫金（已完工）；打包入袋（无需登记）');
  await expect(await itemOperationsRow(simpleOrderId)).toHaveText('专版烫金：已完工；打包入袋：无需登记');

  await page.goto(`/orders/${legacyOrderId}`);
  await expect(operationsRow.locator('dd')).toHaveText('专版烫金（已完工）；打包入袋（待报工）');
  await expect(await itemOperationsRow(legacyOrderId)).toHaveText('专版烫金：已完工；打包入袋：待报工');
});
