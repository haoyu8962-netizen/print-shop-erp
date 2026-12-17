import { randomUUID } from 'node:crypto';
import type { Page, Route } from '@playwright/test';
import { withDb } from './_helpers';

const DESIGN_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aMioAAAAASUVORK5CYII=';

type UploadCall = { orderItemId: string; fileName: string; objectKey?: string; mimeType?: string; clientUploadId?: string };

function readUploadCall(body: string | null): UploadCall | null {
  if (!body?.startsWith('[{')) return null;
  const [call] = JSON.parse(body) as [Partial<UploadCall>];
  return call.orderItemId && call.fileName && (call.objectKey || call.mimeType) ? call as UploadCall : null;
}

/** 按 Next 操作响应的格式代答，不触发页面刷新。 */
export function fulfillAction(route: Route, result: unknown) {
  return route.fulfill({
    status: 200,
    contentType: 'text/x-component',
    body: `0:{"a":"$@1"}\n1:${JSON.stringify(result)}\n`,
  });
}

/**
 * 隔离环境没有对象存储。建单页和工作台的签名、传输和登记由这里代答，登记时把设计图写入数据库，
 * 建单、提交和报价仍由真实服务处理。available 设为 false 时上传按未配置对象存储的真实结果失败；
 * loseNextResult 设为 true 时下一次登记照常写库，但页面收不到结果。
 */
export async function serveDesignUploads(page: Page) {
  const uploads = { available: true, loseNextResult: false, recorded: [] as string[] };
  await page.route('https://design-upload.test/**', (route) => route.fulfill({
    status: 200,
    headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*', 'Access-Control-Allow-Methods': 'PUT' },
  }));
  await page.route((url) => ['/orders/new', '/workbench'].includes(url.pathname), async (route) => {
    const request = route.request();
    const call = request.method() === 'POST' && uploads.available ? readUploadCall(request.postData()) : null;
    if (!call) return route.fallback();
    if (!call.objectKey) {
      return fulfillAction(route, {
        status: 'ok', objectKey: `design/${call.orderItemId}/${randomUUID()}.png`,
        putUrl: 'https://design-upload.test/design.png',
      });
    }
    // 与正式登记一致：同一款式同一编号只保存一份。
    await withDb((db) => db.query(
      `INSERT INTO "OrderItemDesign" (id,"orderItemId","fileType","fileUrl","fileName","fileSize","uploadedBy","clientUploadId")
       SELECT $1,i.id,'IMAGE',$2,$3,68,o."createdById",$5 FROM "OrderItem" i JOIN "Order" o ON o.id=i."orderId" WHERE i.id=$4
       ON CONFLICT ("orderItemId","clientUploadId") DO NOTHING`,
      [randomUUID(), DESIGN_DATA_URL, call.fileName, call.orderItemId, call.clientUploadId ?? null],
    ));
    uploads.recorded.push(call.fileName);
    if (uploads.loseNextResult) {
      uploads.loseNextResult = false;
      return route.abort('connectionreset');
    }
    return fulfillAction(route, { ok: true });
  });
  return uploads;
}
