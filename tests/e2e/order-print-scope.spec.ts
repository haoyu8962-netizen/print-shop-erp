import { expect, test, type Page } from '@playwright/test';
import sharp from 'sharp';
import { E2E_PASSWORD, E2E_USERS, login, uniqueSuffix, withDb } from './_helpers';

/**
 * 两款局部烫金工单：甲款图 1、丙款图 3（删除过中间款，图号不连续），各 1,000 个，
 * 分给两位师傅；甲款分两票发货 300 与 700，丙款全部发第一票。
 * revised 为改版后的工单：另有丁款图 4，一项局部烫金覆盖三款并带各款新增数量，每款另有覆膜和模切各一项。
 */
async function seedScopedOrder({ revised = false } = {}) {
  const suffix = uniqueSuffix();
  const orderId = `e2e-print-scope-${suffix}`;
  const image = await sharp({ create: { width: 64, height: 64, channels: 3, background: 'white' } }).png().toBuffer();
  const imageUrl = `data:image/png;base64,${image.toString('base64')}`;
  return withDb(async (db) => {
    const users = (await db.query<{ id: string; username: string }>(
      'SELECT id, username FROM "User" WHERE username = ANY($1::text[])',
      [[E2E_USERS.owner.username, E2E_USERS.sales.username, E2E_USERS.workerHandPress.username, E2E_USERS.workerWindmill.username]],
    )).rows;
    const userId = (username: string) => users.find((user) => user.username === username)!.id;
    const owner = userId(E2E_USERS.owner.username);
    const sales = userId(E2E_USERS.sales.username);
    await db.query('BEGIN');
    try {
      await db.query(
        `INSERT INTO "Order" (id, "orderNo", "submitterId", "submitterRole", "settlementType", "createdById",
           status, "simpleProduction", "isUrgent", "customName", "receiverName", "receiverPhone", "receiverAddress",
           "isSfCollect", "promisedDate", "packageRequirement", "totalAmount", "submittedAt", "createdAt", "updatedAt")
         VALUES ($1, $2, $4, 'SALES'::"Role", 'EXTERNAL_SALES'::"OrderSettlementType", $3,
           'RELEASED'::"OrderStatus", TRUE, FALSE, '图号与分货打印核对', '甲收货人', '13800138000', '佛山市南海区测试一路 1 号',
           FALSE, DATE '2026-12-30', '每袋 100 个', 0, now() AT TIME ZONE 'UTC', now() AT TIME ZONE 'UTC', now() AT TIME ZONE 'UTC')`,
        [orderId, `E2E-SCOPE-${suffix.toUpperCase()}`, owner, sales],
      );
      const items = [
        { id: `${orderId}-a`, sequence: 1, fig: 1, name: '甲款', quantity: revised ? 1200 : 1000, worker: E2E_USERS.workerHandPress, workerName: '甲师傅' },
        { id: `${orderId}-c`, sequence: 2, fig: 3, name: '丙款', quantity: revised ? 1310 : 1000, worker: E2E_USERS.workerWindmill, workerName: '乙师傅' },
        ...(revised ? [{ id: `${orderId}-d`, sequence: 3, fig: 4, name: '丁款', quantity: 1000, worker: E2E_USERS.workerHandPress, workerName: '甲师傅' }] : []),
      ];
      if (revised) {
        await db.query('UPDATE "Order" SET "isUrgent" = TRUE, remark = $2 WHERE id = $1',
          [orderId, '正反面按最终设计图对版。\n出货前核对款号、数量和收货电话。']);
      }
      for (const item of items) {
        await db.query(
          `INSERT INTO "OrderItem" (id, "orderId", sequence, fig, name, "pricingRoute", "productStructure", specification,
             "paperType", quantity, "foilColors", "frontFoilColors", "foilTechnique", "hasLocalFoil", "isDoubleSided", "isDoubleColor",
             crafts, "createdAt", "updatedAt")
           VALUES ($1, $2, $3, $4, $5, 'CUSTOM_SINGLE_FLAT_FOIL'::"OrderItemPricingRoute", 'STANDARD_ENVELOPE'::"OrderProductStructure",
             '9cm × 17cm', '珠光纸', $6, ARRAY['哑金']::text[], ARRAY['哑金']::text[], 'FLAT'::"OrderFoilTechnique", TRUE, FALSE, FALSE,
             ARRAY[]::text[], now(), now())`,
          [item.id, orderId, item.sequence, item.fig, item.name, item.quantity],
        );
        await db.query(
          `INSERT INTO "OrderItemDesign" (id, "orderItemId", "fileType", "fileUrl", "fileName", "fileSize", "uploadedBy")
           VALUES ($1, $2, 'IMAGE'::"DesignFileType", $3, 'fixture.png', 200, $4)`,
          [`${item.id}-design`, item.id, imageUrl, owner],
        );
        await db.query(
          `INSERT INTO "OrderPackagingGroup" (id, "orderId", sequence, mode, "actualBagCount", "createdAt", "updatedAt")
           VALUES ($1, $2, $3, 'SINGLE_STYLE'::"OrderPackagingMode", 10, now(), now())`,
          [`${item.id}-pack`, orderId, item.sequence],
        );
        await db.query(
          `INSERT INTO "OrderPackagingGroupLine" (id, "orderId", "packagingGroupId", "orderItemId", "unitsPerBag")
           VALUES ($1, $2, $3, $4, 100)`,
          [`${item.id}-pack-line`, orderId, `${item.id}-pack`, item.id],
        );
        if (revised) continue;
        await db.query(
          `INSERT INTO "ProductionOperation" (id, "orderId", "workOrderVersion", "operationType", unit, status, "plannedQty", "createdAt", "updatedAt")
           VALUES ($1, $2, 1, 'PARTIAL'::"PieceworkOperationType", 'PER_PASS'::"PieceworkRateUnit", 'PENDING', 1000, now(), now())`,
          [`${item.id}-operation`, orderId],
        );
        await db.query(
          `INSERT INTO "ProductionOperationSource" (id, "operationId", "sourceType", "orderItemId", "sourceQty", "createdAt")
           VALUES ($1, $2, 'ORDER_ITEM', $3, 1000, now())`,
          [`${item.id}-operation-source`, `${item.id}-operation`, item.id],
        );
        await db.query(
          `INSERT INTO "ProductionJob" (id, "orderId", "workOrderVersion", "operationId", "workerId", "workerName", label, "sourceKey",
             "plannedQty", status, snapshot, "createdAt", "updatedAt")
           VALUES ($1, $2, 1, $7, $3, $4, '局部烫金', $5, 1000, 'PENDING', $6::jsonb, now(), now())`,
          [`${item.id}-job`, orderId, userId(item.worker.username), item.workerName, `PARTIAL:${item.id}`,
            JSON.stringify({ schemaVersion: 1, lane: 'PARTIAL', items: [{ id: item.id, name: item.name, quantity: 1000 }], totalQuantity: '1000' }),
            `${item.id}-operation`],
        );
      }
      if (revised) {
        const added = (item: typeof items[number]) => item.quantity - 1000;
        const jobs = [
          { label: '局部烫金', owned: items },
          ...['覆膜', '模切'].flatMap((label) => items.map((item) => ({ label, owned: [item] }))),
        ];
        for (const [index, { label, owned }] of jobs.entries()) {
          const planned = owned.reduce((sum, item) => sum + added(item), 0);
          await db.query(
            `INSERT INTO "ProductionOperation" (id, "orderId", "workOrderVersion", "operationType", unit, status, "plannedQty", "createdAt", "updatedAt")
             VALUES ($1, $2, 1, 'PARTIAL'::"PieceworkOperationType", 'PER_PASS'::"PieceworkRateUnit", 'PENDING', 1000, now(), now())`,
            [`${orderId}-job-${index}`, orderId],
          );
          await db.query(
            `INSERT INTO "ProductionJob" (id, "orderId", "workOrderVersion", "operationId", "workerId", "workerName", label, "sourceKey",
               "plannedQty", status, snapshot, "createdAt", "updatedAt")
             VALUES ($1, $2, 1, $1, $3, '欧阳师傅', $4, $1, $5, $6, $7::jsonb, now() + $8 * interval '1 second', now())`,
            [`${orderId}-job-${index}`, orderId, userId(E2E_USERS.workerHandPress.username), label, planned, planned ? 'PENDING' : 'CARRIED',
              JSON.stringify({
                schemaVersion: 1, items: owned.map(({ id, name, quantity }) => ({ id, name, quantity })),
                productionQuantities: Object.fromEntries(owned.map((item) => [item.id, String(added(item))])),
              }), index],
          );
        }
      }
      const shipments: Array<{ id: string; sequence: number; receiver: string; lines: Array<[string, number]> }> = [
        { id: `${orderId}-s1`, sequence: 1, receiver: '甲收货人', lines: revised ? items.map((item) => [item.id, 300]) : [[items[0]!.id, 300], [items[1]!.id, 1000]] },
        { id: `${orderId}-s2`, sequence: 2, receiver: '乙收货人', lines: revised ? items.map((item) => [item.id, item.quantity - 300]) : [[items[0]!.id, 700]] },
      ];
      for (const shipment of shipments) {
        await db.query(
          `INSERT INTO "OrderShipment" (id, "orderId", sequence, "receiverName", "receiverPhone", "receiverAddress",
             "expressCode", status, "createdAt", "updatedAt")
           VALUES ($1, $2, $3, $4, '13800138000', $5, 'SF', 'PLANNED'::"ShipmentStatus", now(), now())`,
          [shipment.id, orderId, shipment.sequence, shipment.receiver, `佛山市南海区测试路 ${shipment.sequence} 号`],
        );
        for (const [itemId, quantity] of shipment.lines) {
          await db.query(
            'INSERT INTO "OrderShipmentLine" (id, "shipmentId", "orderItemId", quantity) VALUES ($1, $2, $3, $4)',
            [`${shipment.id}-${itemId}`, shipment.id, itemId, quantity],
          );
        }
      }
      await db.query('COMMIT');
    } catch (error) {
      await db.query('ROLLBACK');
      throw error;
    }
    return orderId;
  });
}

async function openPrint(page: Page, orderId: string) {
  await login(page, { from: `/print/orders/${orderId}`, username: E2E_USERS.owner.username, password: E2E_PASSWORD });
  await page.goto(`/print/orders/${orderId}`);
  await expect(page.locator('html')).toHaveAttribute('data-print-pagination', 'ready');
  await expect(page.locator('html')).toHaveAttribute('data-print-ready', 'true');
}

test.describe('工单打印件的图号、负责款式与分货', () => {
  test.describe.configure({ timeout: 120_000 });

  test('单人生产的两项局部烫金在纸面注明各自负责的图号，PDF 可以生成', async ({ page }) => {
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    const orderId = await seedScopedOrder();
    await openPrint(page, orderId);
    const rows = page.locator('table.flow tbody tr');
    await expect(rows.filter({ hasText: '甲师傅' })).toContainText('图 1');
    await expect(rows.filter({ hasText: '乙师傅' })).toContainText('图 3');
    await expect(rows.filter({ hasText: '乙师傅' })).not.toContainText('图 1');
    await expect(page.locator('.work-order-document > .sheet')).toHaveCount(1);
    const pdf = await page.request.get(`/api/orders/${orderId}/pdf`);
    expect(pdf.status()).toBe(200);
    expect((await pdf.body()).subarray(0, 5).toString()).toBe('%PDF-');
    expect(errors).toEqual([]);
  });

  test('改版工单一项烫金覆盖三款、每款另有两道工艺时，逐款新增数量不使打印多出一页', async ({ page }) => {
    const orderId = await seedScopedOrder({ revised: true });
    await openPrint(page, orderId);
    const rows = page.locator('table.flow tbody tr');
    await expect(rows).toHaveCount(7);
    await expect(rows.first()).toContainText('生产师傅：欧阳师傅 · 本次新增 图 1：200；3：310 · 其余图号无新增');
    await expect(rows.first()).toContainText('510 个');
    await expect(rows.filter({ hasText: '沿用已产，无新增生产' })).toHaveCount(2);
    // 只印师傅姓名时是 2 页；各浏览器字高略有不同，可能更少，但不得更多。
    const sheets = await page.locator('.work-order-document > .sheet').count();
    expect(sheets).toBeLessThanOrEqual(2);
    await expect(page.locator('.ft span:last-child')).toHaveText(Array.from({ length: sheets }, (_, index) => `${index + 1} / ${sheets}`));
    const pdf = await page.request.get(`/api/orders/${orderId}/pdf`);
    expect(pdf.status()).toBe(200);
    expect((await pdf.body()).toString('latin1').match(/\/Type\s*\/Page\b/g)?.length).toBeLessThanOrEqual(2);
  });

  test('图号不连续时，款式表、图稿和工序使用与详情一致的已保存图号', async ({ page }) => {
    const orderId = await seedScopedOrder();
    const saved = await withDb(async (db) => (await db.query<{ name: string; fig: number }>(
      'SELECT name, fig FROM "OrderItem" WHERE "orderId" = $1 ORDER BY sequence', [orderId],
    )).rows);
    expect(saved).toEqual([{ name: '甲款', fig: 1 }, { name: '丙款', fig: 3 }]);
    await openPrint(page, orderId);
    await expect(page.locator('.items tbody tr').filter({ hasText: '丙款' }).locator('.badge')).toHaveText('3');
    await expect(page.locator('figure.thumb').filter({ hasText: '丙款' })).toHaveAttribute('data-fig', '3');
    await expect(page.locator('figure.thumb[data-fig="2"]')).toHaveCount(0);
    await expect(page.locator('table.flow tbody tr').filter({ hasText: '乙师傅' })).toContainText('图 3');
  });

  test('详情的分款打印提醒只按会印出的图片计数，不计 CDR 文件', async ({ page }) => {
    const orderId = await seedScopedOrder();
    const itemId = `${orderId}-a`;
    const addDesigns = (fileType: 'IMAGE' | 'CDR', count: number, from: number) => withDb(async (db) => {
      for (let index = from; index < from + count; index += 1) {
        await db.query(
          `INSERT INTO "OrderItemDesign" (id, "orderItemId", "fileType", "fileUrl", "fileName", "fileSize", "uploadedBy")
           SELECT $1, $2, $3::"DesignFileType", d."fileUrl", $4, 200, d."uploadedBy" FROM "OrderItemDesign" d WHERE d.id = $5`,
          [`${itemId}-${fileType.toLowerCase()}-${index}`, itemId, fileType, fileType === 'CDR' ? `fixture-${index}.cdr` : `fixture-${index}.png`, `${itemId}-design`],
        );
      }
    });
    await addDesigns('CDR', 10, 1);
    const counts = await withDb(async (db) => (await db.query<{ fileType: string; count: number }>(
      'SELECT "fileType"::text AS "fileType", count(*)::int AS count FROM "OrderItemDesign" WHERE "orderItemId" = $1 GROUP BY 1 ORDER BY 1',
      [itemId],
    )).rows);
    expect(counts).toEqual([{ fileType: 'CDR', count: 10 }, { fileType: 'IMAGE', count: 1 }]);
    await login(page, { from: `/orders/${orderId}`, username: E2E_USERS.owner.username, password: E2E_PASSWORD });
    await expect(page.getByRole('heading', { level: 1, name: '图号与分货打印核对', exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText(/有款式含 \d+ 张设计图/)).toHaveCount(0);
    await page.goto(`/print/orders/${orderId}`);
    await expect(page.locator('html')).toHaveAttribute('data-print-ready', 'true');
    await expect(page.locator('figure.thumb').filter({ hasText: '甲款' })).toHaveCount(1);
    // 同一款再补到 10 张图片，提醒按图片数量出现。
    await addDesigns('IMAGE', 9, 1);
    await page.goto(`/orders/${orderId}`);
    await expect(page.getByText('有款式含 10 张设计图，建议分款式打印以保证清晰度', { exact: true })).toBeVisible({ timeout: 30_000 });
  });

  test('多地址工单在各收货地址下印出每款分货数量', async ({ page }) => {
    const orderId = await seedScopedOrder();
    const lines = await withDb(async (db) => (await db.query<{ receiver: string; fig: number; quantity: number }>(
      `SELECT s."receiverName" AS receiver, i.fig, l.quantity FROM "OrderShipmentLine" l
         JOIN "OrderShipment" s ON s.id = l."shipmentId" JOIN "OrderItem" i ON i.id = l."orderItemId"
        WHERE s."orderId" = $1 ORDER BY s.sequence, i.sequence`, [orderId],
    )).rows);
    expect(lines).toEqual([
      { receiver: '甲收货人', fig: 1, quantity: 300 },
      { receiver: '甲收货人', fig: 3, quantity: 1000 },
      { receiver: '乙收货人', fig: 1, quantity: 700 },
    ]);
    await openPrint(page, orderId);
    const first = page.locator('.ship').filter({ hasText: '甲收货人' });
    const second = page.locator('.ship').filter({ hasText: '乙收货人' });
    await expect(first.locator('.ship-lines')).toHaveText('分货：图 1 · 300 个、图 3 · 1,000 个');
    await expect(second.locator('.ship-lines')).toHaveText('分货：图 1 · 700 个');
    await expect(page.locator('.work-order-document > .sheet')).toHaveCount(1);
    const pdf = await page.request.get(`/api/orders/${orderId}/pdf`);
    expect(pdf.status()).toBe(200);
  });
});
