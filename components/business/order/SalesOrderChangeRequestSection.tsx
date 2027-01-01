import type { OrderChangeCatalogProduct } from '@/lib/order/change-request-catalog-identity';
import type { OrderChangeRequestOptions } from '@/lib/order/change-request-options';
import { isSampleOrder } from '@/lib/order/purpose';
import type { SalesOrderDetail } from '@/lib/order/sales-detail-query';
import { OrderCancellationRequestForm } from './OrderCancellationRequestForm';
import { OrderChangeRequestForm } from './OrderChangeRequestForm';

export function SalesOrderChangeRequestSection({
  catalogProducts,
  foilColorNames,
  options,
  order,
}: {
  catalogProducts: OrderChangeCatalogProduct[];
  foilColorNames?: readonly string[];
  options: OrderChangeRequestOptions;
  order: SalesOrderDetail;
}) {
  // 申请有了结果后，刷新页面会重新建立表单并使用新的申请编号。
  const closedRequestId = order.changeRequests.find((request) => request.status !== 'PENDING')?.id ?? 'none';
  return (
    <section
      key={closedRequestId}
      id="change-request"
      className="scroll-mt-24 space-y-4 rounded-xl border bg-card p-4 shadow-sm sm:p-6"
    >
      <div>
        <h2 className="text-base font-semibold">申请修改工单</h2>
        {options.shipped ? (
          <p className="mt-1 text-xs text-muted-foreground">
            工单已有地址发货，按正常收费，不能取消或修改款式数量，只能申请修改交期。
          </p>
        ) : null}
      </div>
      <OrderChangeRequestForm
        dueDateOnly={!options.allowItemChanges}
        sampleOrder={isSampleOrder(order.purpose)}
        foilColorNames={foilColorNames}
        promisedDate={order.promisedDate?.slice(0, 10) ?? null}
        orderId={order.id}
        expectedRevision={order.revision}
        expectedWorkOrderVersion={order.workOrderVersion}
        catalogProducts={catalogProducts}
        items={order.items.map((item) => ({
          id: item.id,
          sequence: item.sequence,
          fig: item.fig,
          name: item.name,
          quantity: item.quantity,
          pack: item.pack,
          packagingEditable: item.packagingEditable,
          productId: item.productId,
          pricingRoute: item.pricingRoute,
          specification: item.specification,
          paperType: item.paperType,
          paperWeightGsm: item.paperWeightGsm,
          frontFoilColors: item.frontFoilColors,
          backFoilColors: item.backFoilColors,
          foilColors: item.foilColors,
          isDoubleSided: item.isDoubleSided,
        }))}
      />
      {options.canRequestCancellation ? (
        <div className="border-t pt-4">
          <h3 className="mb-2 text-sm font-semibold">申请取消</h3>
          <OrderCancellationRequestForm
            orderId={order.id}
            expectedRevision={order.revision}
            expectedWorkOrderVersion={order.workOrderVersion}
          />
        </div>
      ) : null}
    </section>
  );
}
