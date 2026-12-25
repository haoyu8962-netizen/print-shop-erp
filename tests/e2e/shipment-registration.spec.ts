import { test, expect } from '@playwright/test';
import Decimal from 'decimal.js';
import sharp from 'sharp';
import { Client } from 'pg';
import { randomUUID } from 'node:crypto';
import type { Prisma } from '../../generated/prisma/client';
import { resolveExternalOrderChargesForFinalization } from '../../lib/price/order-charge-service';
import { login, readNotificationLogs, seedNotificationWireFixture, E2E_USERS } from './_helpers';

const PROCESSING_AMOUNT = '25.00';
const SHIPMENTS = [
  { sequence: 1, province: '广东', weightKg: '2.000', quantity: 600 },
  { sequence: 2, province: '湖南', weightKg: '3.000', quantity: 400 },
] as const;

/**
 * Playwright 的 CJS runner 不能加载生成的 Prisma client（见 _helpers.ts）。物流收费计算
 * 只读取价目簿与规则，这里用 pg 提供同形状的只读 client，直接调用发货时同一个
 * resolveExternalOrderChargesForFinalization，保证夹具的收费行与最后一票发货时的重算一致。
 */
function logisticsPriceBookReader(db: Client): Prisma.TransactionClient {
  return {
    $executeRaw: async () => 0,
    customerPriceBook: {
      findMany: async ({ where }: { where: { id?: string } }) => {
        const books = await db.query(
          'SELECT id, code::text AS code, name, version, "sourceName", "sourceSha256", notes FROM "CustomerPriceBook" WHERE id = $1',
          [where.id],
        );
        return Promise.all(books.rows.map(async (book) => {
          const rules = await db.query(
            `SELECT r.id, r.code::text AS code, r.amount::text AS amount, r."includedUnits"::text AS "includedUnits",
                    r."incrementUnits"::text AS "incrementUnits", r."incrementAmount"::text AS "incrementAmount",
                    r."minQty", r."maxQty", r."triggerCondition", r."sourceSheet", r."sourceRange", r."sourceName",
                    r."sourceSha256", r."blocksAutomaticQuote", c.id AS "categoryId", c.code::text AS "categoryCode"
               FROM "CustomerPriceRule" r JOIN "CustomerChargeCategory" c ON c.id = r."categoryId"
              WHERE r."priceBookId" = $1 AND r."isActive" AND c."isActive"
                AND c.code IN ('SHIPPING_FEE', 'PACKING_MATERIAL')
              ORDER BY c."sortOrder", r.code`,
            [book.id],
          );
          return { ...book, rules: rules.rows.map(({ categoryId, categoryCode, ...rule }) => ({ ...rule, category: { id: categoryId, code: categoryCode } })) };
        }));
      },
    },
  } as unknown as Prisma.TransactionClient;
}

/** 与建单一致的外部销售工单：专属销售提交、管理员核价、每个地址一行快递费和一行包装材料费。 */
async function seedExternalSalesPackingOrder(db: Client, id: string) {
  const owner = (await db.query('SELECT id, password FROM "User" WHERE username=$1', [E2E_USERS.owner.username])).rows[0];
  // 结算后的工单会进入该销售的月度账单；每次使用专属销售，不污染 e2e-sales / 对账用例。
  const salesId = `${id}-sales`;
  await db.query(`INSERT INTO "User" (id, username, password, role, "displayName", "isActive", "createdAt", "updatedAt")
    VALUES ($1, $2, $3, 'SALES', 'E2E 发货登记销售', TRUE, NOW(), NOW())`, [salesId, salesId, owner.password]);
  const book = (await db.query(`SELECT id FROM "CustomerPriceBook" WHERE purpose='LOGISTICS' AND "settlementType"='EXTERNAL_SALES'
    AND "isActive" AND "effectiveFrom" <= NOW() AND ("effectiveTo" IS NULL OR "effectiveTo" > NOW()) ORDER BY "effectiveFrom" DESC LIMIT 1`)).rows[0];
  expect(book, '隔离库应有生效的外部销售物流价目').toBeTruthy();
  const logistics = await resolveExternalOrderChargesForFinalization(logisticsPriceBookReader(db), {
    isSfCollect: false,
    shipments: SHIPMENTS.map((shipment) => ({
      shipmentKey: String(shipment.sequence), province: shipment.province, billableWeightKg: shipment.weightKg,
      itemQuantity: shipment.quantity, shippingFee: null, packingMaterialFee: null, overrideReason: null,
    })),
  }, book.id, new Date());
  expect(logistics.requiresAdminConfirmation).toBe(false);
  const receivable = new Decimal(PROCESSING_AMOUNT).plus(logistics.totalAmount).toFixed(2);
  await db.query('BEGIN');
  try {
    await db.query(`INSERT INTO "Order" (id,"orderNo","submitterId","submitterRole","createdById","settlementType",status,"pricingStatus","pricingConfirmedAt","pricingConfirmedById","processingAmount","confirmedFee","totalAmount","receiverAddress","receiverPhone","revision","editVersion","workOrderVersion","priceRevision","updatedAt")
      VALUES ($1,$1,$2,'SALES',$2,'EXTERNAL_SALES','PACKING','ADMIN_CONFIRMED',NOW(),$3,$4,$5,$5,'测试地址','13800138000',1,1,1,1,NOW())`,
    [id, salesId, owner.id, PROCESSING_AMOUNT, receivable]);
    await db.query(`INSERT INTO "OrderItem" (id,"orderId",sequence,name,"pricingRoute","productStructure","paperType","paperWeightGsm",quantity,crafts,"foilTechnique",subtotal,"updatedAt")
      VALUES ($1,$2,1,'发货登记测试款','STOCK_BLANK','STANDARD_ENVELOPE','珠光艳闪',160,1000,ARRAY[]::text[],'FLAT',$3,NOW())`, [`${id}-item`, id, PROCESSING_AMOUNT]);
    await db.query(`INSERT INTO "OrderPackagingGroup" (id,"orderId",sequence,mode,"actualBagCount","updatedAt")
      VALUES ($1,$2,1,'UNPACKED',0,NOW())`, [`${id}-group`, id]);
    await db.query(`INSERT INTO "OrderPackagingGroupLine" (id,"orderId","packagingGroupId","orderItemId","unitsPerBag")
      VALUES ($1,$2,$3,$4,1)`, [`${id}-member`, id, `${id}-group`, `${id}-item`]);
    for (const shipment of SHIPMENTS) {
      const shipmentId = `${id}-${shipment.sequence}`;
      await db.query(`INSERT INTO "OrderShipment" (id,"orderId",sequence,"receiverName","receiverPhone","receiverAddress","destinationProvince","weightKg","expressCode","updatedAt")
        VALUES ($1,$2,$3,$4,'13900139000','主票测试地址',$5,$6,'ZTO',NOW())`,
      [shipmentId, id, shipment.sequence, `收件人${shipment.sequence}`, shipment.province, shipment.weightKg]);
      await db.query('INSERT INTO "OrderShipmentLine" (id,"shipmentId","orderItemId",quantity) VALUES ($1,$2,$3,$4)', [`${shipmentId}-line`, shipmentId, `${id}-item`, shipment.quantity]);
    }
    for (const charge of logistics.charges) {
      await db.query(`INSERT INTO "OrderCustomerCharge" (id,"orderId","shipmentId","categoryId","priceBookId","sourceRuleId","businessKey",status,description,quantity,unit,"suggestedAmount",amount,"pricingSnapshot","createdById","updatedAt")
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,NOW())`, [
        `${id}-${charge.businessKey}`, id, `${id}-${charge.shipmentKey}`, charge.categoryId, charge.priceBookId, charge.sourceRuleId,
        charge.businessKey, charge.status, charge.description, charge.quantity, charge.unit, charge.suggestedAmount, charge.amount,
        JSON.stringify(charge.pricingSnapshot), salesId,
      ]);
    }
    await db.query('COMMIT');
  } catch (error) {
    await db.query('ROLLBACK');
    throw error;
  }
  return { receivable, salesId };
}

test('登记其他物流公司后，打印件印出登记的公司名称', async ({ page }) => {
  test.skip(process.env.E2E_APPEND_ONLY_DATABASE_ISOLATED !== '1', 'Requires an isolated database');
  test.setTimeout(150_000);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  const db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  const id = `ship-e2e-${randomUUID()}`;
  try {
    await seedExternalSalesPackingOrder(db, id);
    await login(page, { username: 'e2e-owner', password: 'e2e-test-password-1234', from: `/orders/${id}` });
    const first = page.locator('#detail-delivery-records').locator('li').filter({ has: page.getByRole('textbox', { name: '运单号', exact: true }) }).nth(0);
    await first.getByRole('textbox', { name: '运单号', exact: true }).fill('DB-PRINT-1');
    await first.getByRole('combobox', { name: '物流公司', exact: true }).selectOption('OTHER');
    await first.getByRole('textbox', { name: '物流公司名称', exact: true }).fill('德邦快递');
    await first.getByRole('button', { name: '保存物流资料', exact: true }).click();
    // 保存后页面刷新会换成新的表单，成功提示随旧表单消失；等刷新后的工单动态，不依赖该提示。
    await expect(page.getByRole('region', { name: '操作事件', exact: true }).getByText('保存地址 1 物流资料', { exact: true })).toBeVisible({ timeout: 30_000 });
    await expect(first.getByRole('button', { name: '保存物流资料', exact: true })).toBeEnabled();
    await expect(first.getByRole('textbox', { name: '物流公司名称', exact: true })).toHaveValue('德邦快递');
    expect((await db.query('SELECT "carrierCode","carrierName","trackingNo" FROM "OrderShipment" WHERE id=$1', [`${id}-1`])).rows[0]).toEqual({ carrierCode: 'OTHER', carrierName: '德邦快递', trackingNo: 'DB-PRINT-1' });

    await page.goto(`/print/orders/${id}`);
    await expect(page.locator('html')).toHaveAttribute('data-print-pagination', 'ready');
    const receivers = page.locator('.ship .who');
    await expect(receivers).toHaveCount(SHIPMENTS.length);
    await expect(receivers.first()).toContainText('德邦快递');
    await expect(page.locator('body')).not.toContainText('OTHER');
    // PDF 由同一打印页生成。
    const pdf = await page.request.get(`/api/orders/${id}/pdf`);
    expect(pdf.status()).toBe(200);
    expect((await pdf.body()).subarray(0, 5).toString()).toBe('%PDF-');
    expect(errors).toEqual([]);
  } finally { await db.end(); }
});

test('逐地址登记、面单历史与最后一票应收确认', async ({ page }) => {
  test.skip(process.env.E2E_APPEND_ONLY_DATABASE_ISOLATED !== '1', 'Requires an isolated database');
  test.setTimeout(120_000);
  const db = new Client({ connectionString: process.env.DATABASE_URL });
  await db.connect();
  const id = `ship-e2e-${randomUUID()}`;
  try {
    const { receivable } = await seedExternalSalesPackingOrder(db, id);
    const { channelId } = await seedNotificationWireFixture();
    await login(page, { username: 'e2e-owner', password: 'e2e-test-password-1234' });
    await page.goto(`/orders/${id}`);
    const delivery = page.locator('#detail-delivery-records');
    await expect(delivery).toHaveAttribute('open', '');
    const secondDraft = delivery.locator('li').filter({ has: page.getByRole('textbox', { name: '运单号', exact: true }) }).nth(1);
    await secondDraft.getByRole('textbox', { name: '运单号', exact: true }).fill('SF-UNSAVED-2');
    const first = delivery.locator('li').filter({ has: page.getByRole('textbox', { name: '运单号', exact: true }) }).nth(0);
    await first.getByRole('textbox', { name: '运单号', exact: true }).fill('ZTO-TEST-1');
    await first.getByRole('combobox', { name: '物流公司', exact: true }).selectOption('ZTO');
    await first.getByLabel('面单照片', { exact: false }).setInputFiles({ name: 'label.png', mimeType: 'image/png', buffer: await sharp({ create: { width: 32, height: 32, channels: 3, background: 'white' } }).png().toBuffer() });
    await expect(first.getByRole('link', { name: '查看面单照片' })).toBeVisible();
    await first.getByRole('button', { name: '保存物流资料', exact: true }).click();
    await expect.poll(async () => (await db.query('SELECT "registrationVersion" FROM "OrderShipment" WHERE id=$1', [`${id}-1`])).rows[0].registrationVersion).toBe(1);
    await expect(first.getByRole('button', { name: '确认该地址已发货', exact: true })).toBeEnabled();
    await expect(first.getByRole('status').filter({ hasText: '物流资料已保存' })).toBeInViewport();
    await expect(secondDraft.getByRole('textbox', { name: '运单号', exact: true })).toHaveValue('SF-UNSAVED-2');
    await first.getByRole('button', { name: '确认该地址已发货', exact: true }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: '确认发货', exact: true }).click();
    await expect.poll(async () => (await db.query('SELECT status FROM "OrderShipment" WHERE id=$1', [`${id}-1`])).rows[0].status).toBe('SHIPPED');
    expect((await db.query('SELECT status,"settledFee" FROM "Order" WHERE id=$1', [id])).rows[0]).toEqual({ status: 'PACKING', settledFee: null });
    await expect(first.getByRole('button', { name: '确认该地址已发货', exact: true })).toHaveCount(0);
    await expect(first.getByRole('status').filter({ hasText: '该地址已发货' })).toBeInViewport();
    const second = delivery.locator('li').filter({ has: page.getByRole('textbox', { name: '运单号', exact: true }) }).nth(1);
    await second.getByRole('textbox', { name: '运单号', exact: true }).fill('SF-TEST-2');
    await second.getByRole('combobox', { name: '物流公司', exact: true }).selectOption('SF');
    await second.getByRole('button', { name: '确认该地址已发货', exact: true }).click();
    await page.getByRole('alertdialog').getByRole('button', { name: '确认发货', exact: true }).click();
    await expect.poll(async () => (await db.query('SELECT status FROM "Order" WHERE id=$1', [id])).rows[0].status).toBe('SETTLED');
    // 最后登记的是地址二，发货通知仍写首个地址的运单号，与工单主运单号一致。
    const shippedMessages = async () => (await readNotificationLogs({ eventType: 'ORDER_SHIPPED', channelId }))
      .filter((log) => log.relatedOrderId === id).map((log) => log.messageContent);
    await expect.poll(async () => (await shippedMessages()).length, { timeout: 15_000 }).toBe(1);
    expect((await shippedMessages())[0]).toContain('ZTO-TEST-1');
    expect((await db.query('SELECT "trackingNo" FROM "Order" WHERE id=$1', [id])).rows[0].trackingNo).toBe('ZTO-TEST-1');
    // 应收 = 加工费 + 价目簿按每个地址省份、计费重量与件数算出的快递费和包装材料费。
    const order = (await db.query('SELECT "settledFee","settledAt","trackingNo" FROM "Order" WHERE id=$1', [id])).rows[0];
    expect(order.trackingNo).toBe('ZTO-TEST-1');
    expect(order.settledFee).toBe(receivable); expect(order.settledAt).not.toBeNull();
    const finalized = await db.query(`SELECT count(*)::int AS n FROM "OrderCustomerCharge" WHERE "orderId"=$1 AND status IN ('FINAL','WAIVED') AND "finalizedAt" IS NOT NULL`, [id]);
    expect(finalized.rows[0].n).toBe(SHIPMENTS.length * 2);
    await expect(page.getByText('已结算', { exact: true }).first()).toBeVisible();
    await expect(second.getByRole('status').filter({ hasText: '全部地址已发货，费用已确认' })).toBeVisible();
    await expect(page.getByRole('link', { name: '前往结算', exact: true })).toHaveCount(0);
    await expect(page.getByText(/发货（.*）/)).toHaveCount(0);
    await expect(page.getByText('当前工单状态不支持发货', { exact: true })).toHaveCount(0);
    const labels = await db.query('SELECT id FROM "OrderShipmentLabel" WHERE "shipmentId"=$1', [`${id}-1`]);
    expect(labels.rowCount).toBe(1);
    const url = `/api/orders/${id}/shipments/${id}-1/labels/${labels.rows[0].id}`;
    expect((await page.request.get(url)).status()).toBe(200);
    await test.step('已结算工单重做沿用主票收件信息，不包装时双方日志均为零袋', async () => {
      await page.getByText('发起重做工单', { exact: true }).click();
      await page.getByLabel('详细原因', { exact: true }).fill('运输受潮');
      await page.getByRole('checkbox', { name: /选择重做款式 1/ }).check();
      await page.getByRole('spinbutton', { name: /重做数量/ }).fill('120');
      await page.getByRole('button', { name: '创建重做单（1 款）' }).click();
      await page.getByRole('alertdialog').getByRole('button', { name: '创建重做单', exact: true }).click();
      await expect.poll(async () => (await db.query('SELECT id FROM "Order" WHERE "sourceOrderId"=$1', [id])).rowCount).toBe(1);
      const child = (await db.query(`SELECT id,"receiverName","receiverPhone","receiverAddress","expressCode","trackingNo","billingMode","confirmedFee",status,"completedAt"
        FROM "Order" WHERE "sourceOrderId"=$1`, [id])).rows[0];
      await expect(page).toHaveURL(`/orders/${child.id}`);
      const contact = { receiverName: '收件人1', receiverPhone: '13900139000', receiverAddress: '主票测试地址', expressCode: 'ZTO', trackingNo: null };
      expect(child).toMatchObject({ ...contact, billingMode: 'NO_CHARGE', confirmedFee: '0.00' });
      const shipments = await db.query(`SELECT "receiverName","receiverPhone","receiverAddress","expressCode","trackingNo",status
        FROM "OrderShipment" WHERE "orderId"=$1`, [child.id]);
      expect(shipments.rows).toEqual([{ ...contact, status: 'PLANNED' }]);
      const logs = await db.query(`SELECT "orderId","changedFields" FROM "OrderLog" WHERE "orderId" IN ($1,$2) AND action='CREATE_REWORK'`, [id, child.id]);
      expect(logs.rows.map(row => row.orderId).sort()).toEqual([id, child.id].sort());
      for (const log of logs.rows) {
        expect(log.changedFields.packagingFactSources.after[0].members).toEqual([
          { sourceOrderItemId: `${id}-item`, unitsPerBag: 1, bagCount: 0 },
        ]);
      }
      expect(child.status).toBe('COMPLETED');
      expect(child.completedAt).not.toBeNull();
      await delivery.getByRole('textbox', { name: '运单号', exact: true }).fill('ZTO-REWORK');
      await delivery.getByRole('combobox', { name: '物流公司', exact: true }).selectOption('ZTO');
      await delivery.getByRole('button', { name: '确认该地址已发货', exact: true }).click();
      await page.getByRole('alertdialog').getByRole('button', { name: '确认发货', exact: true }).click();
      await expect.poll(async () => (await db.query('SELECT status,"settledFee","trackingNo" FROM "Order" WHERE id=$1', [child.id])).rows[0])
        .toEqual({ status: 'SETTLED', settledFee: '0.00', trackingNo: 'ZTO-REWORK' });
      expect((await db.query('SELECT "settledFee","settledAt","trackingNo" FROM "Order" WHERE id=$1', [id])).rows[0]).toEqual(order);
    });
    await page.context().clearCookies();
    await login(page, { username: 'e2e-sales', password: 'e2e-test-password-1234' });
    expect((await page.request.get(url)).status()).toBe(404);
  } finally { await db.end(); }
});
