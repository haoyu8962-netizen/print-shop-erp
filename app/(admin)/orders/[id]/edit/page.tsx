import { getOrderProductionReadiness } from '@/lib/order/production-readiness-query';
import { ProductionReadinessWarning } from '@/components/business/order/ProductionReadinessWarning';
import { getLegacyProductionFactsRepair } from '@/lib/order/legacy-production-facts-presentation';
import { LegacyProductionFactsRepairForm } from '@/components/business/order/LegacyProductionFactsRepairForm';
import { OrderOperationResult } from '@/components/business/order/OrderOperationResult';
import { OrderItemRemarkForm } from '@/components/business/order/OrderItemRemarkForm';
import { SalesOrderEditor } from '@/components/business/order/SalesOrderEditor';
import { AddOrderShipmentForm } from '@/components/business/order/AddOrderShipmentForm';
import { OrderCommercialDetailsManager } from '@/components/business/order/OrderCommercialDetailsManager';
import { CommercialFeesAfterSubmitNotice } from '@/components/business/order/CommercialFeesAfterSubmitNotice';
import { Disclosure, DisclosureSummary } from '@/components/ui/disclosure';
import { ChevronDown } from 'lucide-react';
import { AdminOrderEditor } from '@/components/business/order/AdminOrderEditor';
import { orderItemFigureLabels } from '@/lib/order/item-figure';
import { deriveLegacyOrderItemFoilFacts } from '@/lib/order/pricing-route';
import { signDesignReadUrl } from '@/lib/oss/read-url';
import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import { getSession, requireSession } from '@/lib/auth/session';
import { getOrderDetail } from '@/lib/order';
import { getOrderTitleRef } from '@/lib/page-title/refs';
import { orderEditTitle } from '@/lib/page-title/titles';
import {
  canRequestOrderModification,
  editableFieldsetForStatus,
} from '@/lib/order/editable-fields';
import { listExternalCreateOrderFoilOptions } from '@/lib/material';
import { getOrderExternalSalesAssociation } from '@/lib/order/external-sales-association';
import { listActiveOrderChangeCatalogProducts } from '@/lib/order/change-request-catalog-query';
import { AdminOrderFeeEditor } from '@/components/business/order/AdminOrderFeeEditor';
import { canEditAllOrderFees } from '@/lib/order/admin-fee-policy';
import { isFreightOnlyPricingPending } from '@/lib/order/fulfillment-pricing-policy';
import { adminOrderFeeEntries } from '@/lib/order/admin-fee-entries';
import { hasLogisticsChargeRows } from '@/lib/order/settlement';
import { isSampleOrder } from '@/lib/order/purpose';
import { hasShippedShipment } from '@/lib/order/change-request-shipment-guard';
import {
  OrderSavedConfiguration,
  OrderSavedPackaging,
  OrderSavedItemDetails,
} from '@/components/business/order/OrderSavedConfiguration';
import { OrderPricingReviewForm } from '@/components/business/order/OrderPricingReviewForm';
import { FulfillmentPricingReviewForm } from '@/components/business/order/FulfillmentPricingReviewForm';
import { BreadcrumbEntity } from '@/components/business/admin/breadcrumb-entity';
import { ActionNotice } from '@/components/ui-business';
import { Card, CardContent } from '@/components/ui/card';
import { buttonVariants } from '@/components/ui/button';
import {
  OrderStatus,
  OrderPricingStatus,
  OrderSettlementType,
  Role,
} from '@/generated/prisma/enums';
import { formatDateInputShanghai } from '@/lib/format/dates';

type PageProps = { params: Promise<{ id: string }> };
export async function generateMetadata({ params }: PageProps) {
  const { id } = await params;
  const session = await getSession();
  if (!session) return { title: '编辑工单' };
  const ref = await getOrderTitleRef(id, session.user.id, session.user.role);
  return { title: orderEditTitle(ref?.orderNo ?? null) };
}

export default async function EditOrderPage({ params }: PageProps) {
  const { user } = await requireSession();
  if (user.role !== Role.ADMIN && user.role !== Role.SALES) notFound();
  const { id } = await params;
  if (user.role === Role.SALES) return <SalesOrderEditor id={id} user={user} />;
  const order = await getOrderDetail(id, { id: user.id, role: user.role });
  if (!order) notFound();
  const fieldset = editableFieldsetForStatus(order.status);
  if (fieldset === 'NONE') redirect(`/orders/${id}`);
  const pending = order.changeRequests.find(
    (request) => request.status === 'PENDING',
  );
  const canModify = canRequestOrderModification(user, order, Boolean(pending));
  const [products, externalSalesAssociation, foilColors] = await Promise.all([
    canModify && order.items.length > 0
      ? listActiveOrderChangeCatalogProducts()
      : Promise.resolve([]),
    getOrderExternalSalesAssociation(order.id, user),
    // The admin editor needs swatches and typed catalog color names.
    listExternalCreateOrderFoilOptions(),
  ]);
  const external =
    'settlementType' in order &&
    order.settlementType === OrderSettlementType.EXTERNAL_SALES;
  // 与详情共用：打样只开放整单核价，寄样只核对物流费用，普通单才维护版费与附加费用。
  const feeEntries = adminOrderFeeEntries({
    status: order.status,
    purpose: order.purpose,
    settlementType: 'settlementType' in order ? String(order.settlementType) : null,
    pricingStatus: 'pricingStatus' in order ? String(order.pricingStatus) : null,
    priceRevision: 'priceRevision' in order ? Number(order.priceRevision) : null,
    hasLogisticsRows: hasLogisticsChargeRows(order.customerCharges),
  });
  const pricingPending = feeEntries.pricingPending;
  const canPrice = user.role === Role.ADMIN && !pending && feeEntries.pricingReview;
  const canCorrectFreight =
    user.role === Role.ADMIN &&
    !pending &&
    feeEntries.fulfillmentReview &&
    order.settledAt === null;
  const showSavedPricingReadiness = 'pricingStatus' in order && order.pricingStatus === OrderPricingStatus.ADMIN_CONFIRMED && (order.status === OrderStatus.SUBMITTED || order.status === OrderStatus.PENDING_FACTORY);
  const readiness = showSavedPricingReadiness ? await getOrderProductionReadiness(order.id) : undefined;
  return <><ProductionReadinessWarning readiness={readiness} saved /><AdministratorOrderEdit {...{order, external, pending, pricingPending, canPrice,
    canCorrectFreight, id, canModify, products, foilColors, fieldset, externalSalesAssociation,
    commercialDetails: feeEntries.commercialDetails, commercialDetailsAfterSubmit: feeEntries.commercialDetailsAfterSubmit,
    billsLogistics: feeEntries.billsLogistics}} /></>;

}

function PendingModificationNoticeSection({ pending, id }: { pending: NonNullable<Awaited<ReturnType<typeof getOrderDetail>>>['changeRequests'][number]; id: string; }
) {
  return (
    <ActionNotice
      tone="info"
      title="修改申请待处理"
      description={pending.reason}
      action={
        <Link href={`/orders/${id}`} className={buttonVariants({ variant: 'outline' })}>
          查看并处理申请
        </Link>
      }
    />
  );
}

type RenderEditorFeesOptions = {
  order: NonNullable<Awaited<ReturnType<typeof getOrderDetail>>>;
  external: boolean;
  pending:
    | NonNullable<Awaited<ReturnType<typeof getOrderDetail>>>['changeRequests'][number]
    | undefined;
  pricingPending: boolean;
  canPrice: boolean;
  canCorrectFreight: boolean;
  commercialDetails: boolean;
  commercialDetailsAfterSubmit: boolean;
  billsLogistics: boolean;
};

function EditorFeesSection({
  order,
  pending,
  pricingPending,
  canPrice,
  canCorrectFreight,
  commercialDetails,
  commercialDetailsAfterSubmit,
}: RenderEditorFeesOptions) {
  return (
    <>
      <OrderSavedConfiguration order={order} canEditDesigns={false} feesOnly />
      {commercialDetails && !pending && 'priceRevision' in order ? (
        <Disclosure className="rounded-xl border bg-card">
          <DisclosureSummary className="justify-between gap-3 px-4 py-4 sm:px-6">
            <h2 className="text-base font-semibold">版费与其他费用</h2>
            <ChevronDown aria-hidden="true" className="size-4 shrink-0 transition-transform group-open:rotate-180 motion-reduce:transition-none" />
          </DisclosureSummary>
          <div className="px-4 pb-5 pt-2 sm:px-6 sm:pb-6">
            <OrderCommercialDetailsManager
              embedded
              orderId={order.id}
              priceRevision={Number(order.priceRevision)}
              allowPlateDetailMaintenance={!pricingPending}
              manualCharges={order.customerCharges
                .filter((charge) =>
                  ['SAMPLE_FEE', 'OTHER_PACKAGING_FEE', 'APPROVED_ADJUSTMENT'].includes(
                    String(charge.category.code),
                  ),
                )
                .map((charge) => ({
                  id: charge.id,
                  status: String(charge.status),
                  description: charge.description,
                  amount: String(charge.amount),
                  overrideReason: charge.overrideReason,
                  approvalReference: charge.approvalReference,
                  category: {
                    code: String(charge.category.code),
                    name: charge.category.name,
                  },
                  finalizedBy: charge.finalizedBy,
                  finalizedAt: charge.finalizedAt,
                }))}
              items={order.items.map((item) => ({
                id: item.id,
                sequence: item.sequence,
                fig: item.fig,
                name: item.name,
                independentPlateEligible:
                  item.pricingRoute !== 'COLOR_PRINT' &&
                  deriveLegacyOrderItemFoilFacts(item).foilColors.length > 0,
                plateDetails:
                  'plateDetails' in item
                    ? item.plateDetails.map((detail) => ({
                        id: detail.id,
                        sequence: detail.sequence,
                        name: detail.name,
                        plateGroupId: detail.plateGroupId,
                        specification: detail.specification,
                        quantity: detail.quantity,
                        unitPrice: String(detail.unitPrice),
                        amount: String(detail.amount),
                        remark: detail.remark,
                        isActive: detail.isActive,
                      }))
                    : [],
              }))}
            />
          </div>
        </Disclosure>
      ) : commercialDetailsAfterSubmit && !pending ? <CommercialFeesAfterSubmitNotice /> : null}
      {canPrice ? (
        <Disclosure className="rounded-xl border bg-card">
          <DisclosureSummary className="px-4 py-3">{order.purpose === 'PROOF' ? '整单核价' : '核对自动报价与待核费用'}</DisclosureSummary>
          <div className="border-t p-4">

            <OrderPricingReviewForm
              key={`${order.revision}:${order.editVersion}`}
              orderId={order.id}
            />
          </div>
        </Disclosure>
      ) : null}
      {canCorrectFreight && pricingPending && 'settlementType' in order && canEditAllOrderFees(order) && !isFreightOnlyPricingPending(order.pricingRevisions) ? (
        <>
          <ActionNotice tone="info" title="新增地址或修改内容后费用待核对，核对前不能发货或结算。" />
          <AdminOrderFeeEditor key={`${order.revision}:${order.editVersion}`} orderId={order.id} />
        </>
      ) : canCorrectFreight ? (
        <Card>
          <CardContent className="pt-4">
            <FulfillmentPricingReviewForm
              key={`${order.revision}:${order.editVersion}`}
              orderId={order.id}
              currentValue={order.isSfCollect}
              isPricingPending={pricingPending}
              shipments={order.shipments.map((shipment) => ({
                id: shipment.id,
                sequence: shipment.sequence,
                destinationProvince: shipment.destinationProvince,
                weightKg: shipment.weightKg?.toString() ?? null,
              }))}
            />
          </CardContent>
        </Card>
      ) : null}
    </>
  );
}

function AdministratorOrderEdit({order, external, pending, pricingPending, canPrice,
  canCorrectFreight, commercialDetails, commercialDetailsAfterSubmit, billsLogistics, id, canModify, products, foilColors, fieldset, externalSalesAssociation}:
  RenderEditorFeesOptions & {
    id: string; canModify: boolean;
    products: Awaited<ReturnType<typeof listActiveOrderChangeCatalogProducts>>;
    foilColors: Awaited<ReturnType<typeof listExternalCreateOrderFoilOptions>>;
    fieldset: Exclude<ReturnType<typeof editableFieldsetForStatus>, 'NONE'>;
    externalSalesAssociation: Awaited<ReturnType<typeof getOrderExternalSalesAssociation>>;
  }) {
    const repairFacts = getLegacyProductionFactsRepair(order);
    const canRepairProductionFacts = repairFacts !== null;
    const productionLocked = [
      OrderStatus.RELEASED,
      OrderStatus.FOILING,
      OrderStatus.PACKING,
      OrderStatus.IN_PRODUCTION,
      OrderStatus.SCHEDULING,
      OrderStatus.ON_HOLD,
    ].some((status) => status === order.status) ||
      // 已有地址发货：款式与数量锁定，只能改交期（服务端同样拒绝）。
      hasShippedShipment(order.shipments);
    return (
      <>
        <BreadcrumbEntity label={order.customName} />
        {/* 结果层只按工单挂载：资料补齐后补录表单移除，保存结果仍要看得到。 */}
        <OrderOperationResult key={`repair-result-${order.id}`}>{canRepairProductionFacts && repairFacts ? <LegacyProductionFactsRepairForm canRepair={canRepairProductionFacts} key={`repair-${order.revision}`} facts={repairFacts} /> : null}</OrderOperationResult>
        {/* 编辑器随编辑版本重建，费用区的核价、收费和物流费用结果由外层按工单保留。 */}
        {/* 传入价格版本：之后添加地址等改动让总额变化时，旧的收费或核价结果随之收起。 */}
        <OrderOperationResult key={`editor-result-${order.id}`} priceRevision={'priceRevision' in order ? Number(order.priceRevision) : null}>
        <AdminOrderEditor
          key={`${order.id}:${order.editVersion}`}
          orderId={order.id}
          orderNo={order.orderNo}
          status={order.status}
          revision={order.revision}
          workOrderVersion={order.workOrderVersion}
          canModify={canModify}
          canEditDesigns={order.status === OrderStatus.DRAFT && !pending}
          productionLocked={productionLocked}
          sampleOrder={isSampleOrder(order.purpose)}
          products={products}
          foilColors={foilColors.map((color) => color.name)}
          items={order.items.map((item) => ({
            id: item.id,
            sequence: item.sequence,
            fig: item.fig,
            name: item.name,
            quantity: item.quantity,
            pack: item.pack,
            productId: item.productId,
            pricingRoute: item.pricingRoute,
            specification: item.specification,
            paperType: item.paperType,
            paperWeightGsm: item.paperWeightGsm,
            ...deriveLegacyOrderItemFoilFacts(item),
            subtotal: 'subtotal' in item ? String(item.subtotal) : null,
            details: (
              <OrderSavedItemDetails
                key={item.id}
                order={order}
                item={item}
                includeDesigns={false}
              />
            ),
            packagingEditable:
              order.packagingGroups
                .flatMap((group) => group.lines)
                .filter((line) => line.orderItem.id === item.id).length === 1,
            designs: item.designs.map((design) => ({
              id: design.id,
              fileName: design.fileName,
              fileType: design.fileType,
              fileSize: String(design.fileSize),
              fileUrl:
                design.fileType === 'IMAGE'
                  ? signDesignReadUrl(design.fileUrl)
                  : '',
            })),
          }))}
          form={{
            orderId: order.id,
            expectedEditVersion: order.editVersion,
            fieldset,
            externalSalesAssociation,
            shipments: order.shipments.map((row) => ({
              id: row.id,
              sequence: row.sequence,
              status: row.status,
              receiverName: row.receiverName,
              receiverPhone: row.receiverPhone,
              receiverAddress: row.receiverAddress,
              expressCode: row.expressCode,
              destinationProvince: row.destinationProvince,
            })),
            packagingDetails: <OrderSavedPackaging key="packaging" order={order} />,
            isExternalSales: external,
            isSfCollect: order.isSfCollect,
            billsFreight: billsLogistics,
            blocked: Boolean(pending),
            initial: {
              customName: order.customName,
              receiverName: order.receiverName,
              receiverPhone: order.receiverPhone,
              receiverAddress: order.receiverAddress,
              expressCode: order.expressCode,
              packageRequirement: order.packageRequirement,
              remark: order.remark,
              promisedDate:
                formatDateInputShanghai(order.promisedDate, '') || null,
              isUrgent: order.isUrgent,
            },
          }}
          pendingNotice={
            pending ? (
              <PendingModificationNoticeSection key="pending" {...{
                pending: pending, id: id,
              }} />
            ) : null
          }
          itemRemarks={!pending ? (
            <section key="item-remarks" aria-label="款式备注" className="space-y-4">
              {order.items.map((item) => (
                <OrderItemRemarkForm key={`${item.id}:${order.editVersion}`} orderId={order.id}
                  itemId={item.id} figure={orderItemFigureLabels(order.items).get(item.id)!} version={order.editVersion} initial={item.remark} />
              ))}
            </section>
          ) : null}
          deliveries={
            !pending && order.shipments.length < 10 &&
            !order.shipments.some((row) => row.status === 'SHIPPED') &&
            'priceRevision' in order ? (
              <AddOrderShipmentForm
                key="add-shipment"
                orderId={order.id}
                expectedRevision={order.revision}
                expectedEditVersion={order.editVersion}
                expectedWorkOrderVersion={order.workOrderVersion}
                expectedPriceRevision={Number(order.priceRevision)}
                allowManualPricing={billsLogistics && order.billingMode !== 'NO_CHARGE' && order.status !== OrderStatus.DRAFT}
                nextSequence={Math.max(0, ...order.shipments.map((row) => row.sequence)) + 1}
                sources={order.shipments
                  .filter((row) => !row.trackingNo && row.weightKg === null && row.registrationVersion === 0)
                  .map((row) => ({
                    id: row.id,
                    sequence: row.sequence,
                    receiverAddress: row.receiverAddress,
                    lines: row.lines.filter((line) => line.quantity > 0).map((line) => ({
                      orderItemId: line.orderItem.id,
                      sequence: line.orderItem.sequence,
                      fig: line.orderItem.fig,
                      name: line.orderItem.name,
                      specification: line.orderItem.specification,
                      quantity: line.quantity,
                    })),
                  }))}
              />
            ) : null
          }
          fees=<EditorFeesSection key="fees" {...{
              order, external, pending, pricingPending,
              canPrice, canCorrectFreight, commercialDetails, commercialDetailsAfterSubmit, billsLogistics,
            }} />
        />
        </OrderOperationResult>
      </>
    );

}
