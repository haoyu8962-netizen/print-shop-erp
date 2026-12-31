import type { SupplementContext } from '@/lib/form-drafts/model';
import { supplementReturnHref } from '@/lib/form-drafts/return-context';
import { SupplementOwnership } from '@/components/business/form-drafts/FormDraftControls';
import { createCatalogPaperAction } from '@/actions/catalog-paper';
import { NewCatalogPaperForm } from './NewCatalogPaperForm';
import { randomUUID } from 'node:crypto';
import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import {
  createMaterialAction,
  createNonPaperMaterialAction,
  createMaterialTransactionAction,
  createPaperTransactionAction,
  setPaperActiveAction,
  updateMaterialAction,
  updatePaperAction,
} from '@/actions/owner-materials';
import {
  AdminListToolbar,
  AdminPagination,
  AdminTableCard,
} from '@/components/business/admin/AdminDataTable';
import {
  MaterialForm,
  type MaterialRouteBase,
} from '@/components/business/material/MaterialForm';
import { MaterialsTable } from '@/components/business/material/MaterialsTable';
import { StockTransactionForm } from '@/components/business/material/StockTransactionForm';
import { ToggleMaterialActiveButton } from '@/components/business/material/ToggleMaterialActiveButton';
import { TogglePaperOutOfStockButton } from '@/components/business/material/TogglePaperOutOfStockButton';import { buttonVariants } from '@/components/ui/button';
import { PageHeader, StatusBadge, TableEmptyState, TableScrollArea, ReceiptNotice, FormPageContainer } from '@/components/ui-business';
import { readReceipt } from '@/lib/admin/receipt';
import { ActiveStatusBadge } from '@/components/business/master-data/ActiveStatusBadge';
import { RuleCenterPageHeader } from '@/components/business/rules/RuleCenterPageHeader';
import { RulePaperWorkspace } from '@/components/business/rules/catalog/RulePaperWorkspace';
import { MaterialCategory } from '@/generated/prisma/enums';
import {
  firstSearchParam,
  parsePositiveInt,
  parseSortDirection,
  parseSortKey,
  type TableHrefParams,
} from '@/lib/admin/table';
import { requirePermission } from '@/lib/auth/permissions';
import { hasPermission } from '@/lib/auth/permissions-dict';
import { getSession } from '@/lib/auth/session';
import {
  getMaterialStockDetail,
  getMaterialSummary,
  listActiveBomsUsingMaterial,
  listMaterialsPage,
  MATERIAL_LIST_SORT_KEYS,
} from '@/lib/material';
import { listActiveWarehouseLocationOptions } from '@/lib/warehouse';
import { externalPriceBusinessText } from '@/lib/price/external-price-display';
import { BreadcrumbEntity } from '@/components/business/admin/breadcrumb-entity';

type MaterialListRouteBase = '/owner/materials' | '/owner/rules/papers';

export type MaterialCatalogListProps = {
  searchParams: Promise<{
    q?: string | string[];
    page?: string | string[];
    pageSize?: string | string[];
    sort?: string | string[];
    dir?: string | string[];
  }>;
  routeBase: MaterialListRouteBase;
  category?: MaterialCategory;
  excludeCategory?: MaterialCategory;
};

export type MaterialCatalogDetailProps = {
  params: Promise<{ id: string }>;
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
  routeBase: MaterialRouteBase;
  categoryScope?: MaterialCategory;
  redirectCategory?: MaterialCategory;
  redirectBase?: MaterialRouteBase;
};

function decimal(value: unknown): string {
  if (value === null || value === undefined) return '—';
  return String(value);
}

function decimalInput(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return String(value);
}

export async function getMaterialCatalogMetadata({
  params,
  titleScope = '纸张',
}: Pick<MaterialCatalogDetailProps, 'params'> & { titleScope?: string }) {
  const session = await getSession();
  if (!session || !hasPermission('material:manage', session.user.role)) {
    return { title: titleScope };
  }

  const { id } = await params;
  const material = await getMaterialSummary(id);
  return {
    title: material
      ? `编辑 ${
          externalPriceBusinessText(material.name) || `未命名${titleScope}`
        } · ${titleScope}`
      : `${titleScope}不存在`,
  };
}

export async function MaterialCatalogList({
  searchParams,
  routeBase,
  category,
  excludeCategory,
}: MaterialCatalogListProps) {
  const actor = await requirePermission('material:manage');
  const sp = await searchParams;
  const q = firstSearchParam(sp.q).trim();
  const page = parsePositiveInt(sp.page, { defaultValue: 1, min: 1 });
  const pageSize = parsePositiveInt(sp.pageSize, {
    defaultValue: 20,
    min: 5,
    max: 100,
  });
  const sort = parseSortKey(sp.sort, MATERIAL_LIST_SORT_KEYS, 'default');
  const direction = parseSortDirection(sp.dir);
  const materialPage = await listMaterialsPage({
    q,
    category,
    excludeCategory,
    page,
    pageSize,
    sort,
    direction,
  });
  const queryParams: TableHrefParams = {
    q: q || undefined,
    page: materialPage.page,
    pageSize,
    sort: sort === 'default' ? undefined : sort,
    dir: sort === 'default' ? undefined : direction,
  };
  const paperOnly = category === MaterialCategory.PAPER;

  return (
    <div className="space-y-6">
      {paperOnly ? (
        <RuleCenterPageHeader
          title="纸张"
          actions={
            <div className="flex flex-wrap gap-3">
              {hasPermission('dict:product:manage', actor.role) ? <Link href="/owner/rules/specifications" className={buttonVariants({ variant: 'outline' })}>规格目录</Link> : null}
              <Link href={`${routeBase}/new`} className={buttonVariants()}>新建纸张</Link>
            </div>
          }
        />
      ) : (
        <PageHeader
          title="物料"
          actions={
          <>
            <Link
              href="/owner/materials/count"
              className={buttonVariants({ variant: 'outline' })}
            >
              库存盘点
            </Link>
            <Link href={`${routeBase}/new`} className={buttonVariants()}>
              新建物料
            </Link>
          </>
          }
        />
      )}

      {paperOnly ? (
        <RulePaperWorkspace
          papers={materialPage.rows}
          routeBase={routeBase}
          query={q}
          hiddenSearchParams={{
            pageSize,
            sort: sort === 'default' ? undefined : sort,
            dir: sort === 'default' ? undefined : direction,
          }}
          pagination={{
            page: materialPage.page,
            pageCount: materialPage.pageCount,
            total: materialPage.total,
            pageSize: materialPage.pageSize,
            queryParams,
          }}
        />
      ) : (
        <>
          <AdminListToolbar
            action={routeBase}
            query={q}
            placeholder="搜索物料编码、名称、规格、单位、拼音"
            clearHref={routeBase}
            hiddenParams={{
              pageSize,
              sort: sort === 'default' ? undefined : sort,
              dir: sort === 'default' ? undefined : direction,
            }}
          />

          <AdminTableCard
            isEmpty={materialPage.rows.length === 0}
            emptyTitle="暂无物料"
            emptyDescription={
              q ? '没有匹配当前搜索条件的记录。' : undefined
            }
            footer={
              <AdminPagination
                basePath={routeBase}
                page={materialPage.page}
                pageCount={materialPage.pageCount}
                total={materialPage.total}
                queryParams={queryParams}
              />
            }
          >
            <MaterialsTable
              materials={materialPage.rows}
              editBase={routeBase}
              tableBase={routeBase}
              queryParams={queryParams}
              sort={sort}
              direction={direction}
            />
          </AdminTableCard>
        </>
      )}
    </div>
  );
}

export async function NewMaterialCatalogItem({
  routeBase,
  supplement,
  categoryScope,
  excludedCategories,
}: Pick<MaterialCatalogDetailProps, 'routeBase' | 'categoryScope'> & {
  excludedCategories?: readonly MaterialCategory[];
  supplement?: SupplementContext | null;
}) {
  const actor = await requirePermission('material:manage');
  if (supplement) await requirePermission(supplement.origin === 'purchase-new' ? 'purchase:manage' : 'bom:manage');
  const backHref = supplement ? supplementReturnHref(supplement) : routeBase;
  const paperOnly = categoryScope === MaterialCategory.PAPER;
  const excludesPaper = excludedCategories?.includes(MaterialCategory.PAPER);

  return (
    <FormPageContainer>
      <SupplementOwnership actorId={actor.id} context={supplement ?? null} />
      {paperOnly ? (
        <RuleCenterPageHeader
          title="新建纸张"
          effect="immediate"
          back={supplement ? { href: backHref, label: '返回原录入' } : undefined}
        />
      ) : (
        <PageHeader
          title="新建物料"
          back={supplement ? { href: backHref, label: '返回原录入' } : undefined}
        />
      )}

      <section className="rounded-xl border bg-card p-6 shadow-sm">
        {paperOnly ? <NewCatalogPaperForm action={createCatalogPaperAction} /> : <MaterialForm
          mode="create"
          supplement={supplement}
          action={
            excludesPaper ? createNonPaperMaterialAction : createMaterialAction
          }
          routeBase={routeBase}
          categoryScope={categoryScope}
          excludedCategories={excludedCategories}
        />}
      </section>
    </FormPageContainer>
  );
}

export async function EditMaterialCatalogItem({
  params,
  searchParams,
  routeBase,
  categoryScope,
  redirectCategory,
  redirectBase,
}: MaterialCatalogDetailProps) {
  await requirePermission('material:manage');
  const { id } = await params;
  const receipt = readReceipt(await searchParams);
  const summary = await getMaterialSummary(id);
  if (
    summary &&
    redirectCategory &&
    redirectBase &&
    summary.category === redirectCategory
  ) {
    redirect(`${redirectBase}/${id}`);
  }
  if (!summary || (categoryScope && summary.category !== categoryScope)) {
    notFound();
  }
  const [detail, locationOptions, activeBoms] = await Promise.all([
    getMaterialStockDetail(id),
    listActiveWarehouseLocationOptions(),
    listActiveBomsUsingMaterial(id),
  ]);
  if (!detail) notFound();
  const { material, locationStocks } = detail;

  const paperOnly = categoryScope === MaterialCategory.PAPER;
  const boundUpdate = (paperOnly ? updatePaperAction : updateMaterialAction).bind(
    null,
    id,
  );
  const boundTransaction = (
    paperOnly
      ? createPaperTransactionAction
      : createMaterialTransactionAction
  ).bind(null, id);
  const formInitial = {
    code: material.code,
    name: material.name,
    category: material.category,
    specification: material.specification,
    unit: material.unit,
    safetyStock: decimalInput(material.safetyStock),
    averageCost: decimalInput(material.averageCost),
  };

  return (
    <FormPageContainer>
      <BreadcrumbEntity label={externalPriceBusinessText(material.name)} />
      <ReceiptNotice receipt={receipt} noun={paperOnly ? '纸张' : '物料'} />
      {paperOnly ? (
        <RuleCenterPageHeader
          title={`编辑纸张：${
            externalPriceBusinessText(material.name) || '未命名纸张'
          }`}
          effect="immediate"
          status={
            <>
              <ActiveStatusBadge active={material.isActive} />
              {material.outOfStock ? (
                <StatusBadge tone="warning" dot>
                  缺货
                </StatusBadge>
              ) : null}
            </>
          }
          subtitle={`当前库存 ${decimal(material.currentStock)} ${material.unit}`}
        />
      ) : (
        <PageHeader
          title={`编辑物料：${
            externalPriceBusinessText(material.name) || '未命名物料'
          }`}
          status={<ActiveStatusBadge active={material.isActive} />}
          subtitle={`当前库存 ${decimal(material.currentStock)} ${material.unit}`}
        />
      )}

      <section className="rounded-xl border bg-card p-6 shadow-sm">
        <h2 className="mb-4 text-base font-semibold">基本信息</h2>
        <MaterialForm
          key={material.id}
          mode="edit"
          action={boundUpdate}
          initial={formInitial}
          routeBase={routeBase}
          categoryScope={categoryScope}
        />
      </section>

      {paperOnly ? <Link href="/owner/rules/customer-pricing?section=blank" className={buttonVariants({ variant: 'outline' })}>管理空白封单价</Link> : null}

      {paperOnly ? (
        <section className="rounded-xl border bg-card p-6 shadow-sm">
          <h2 className="mb-1 text-base font-semibold">供应状态</h2>
          <p className="mb-4 text-sm text-muted-foreground">
            {material.outOfStock
              ? '这种纸张已标记缺货，销售不能选用它建单。'
              : '这种纸张正常供应，销售可以选用它建单。'}
          </p>
          <TogglePaperOutOfStockButton
            paperId={material.id}
            outOfStock={material.outOfStock}
          />
        </section>
      ) : null}

      <section className="rounded-xl border bg-card p-6 shadow-sm">
        <h2 className="mb-4 text-base font-semibold">库存出入库</h2>
        <StockTransactionForm
          action={boundTransaction}
          initialIdempotencyKey={randomUUID()}
          unit={material.unit}
          locationOptions={locationOptions}
        />
      </section>

      <section className="rounded-xl border bg-card p-6 shadow-sm">
        <h2 className="mb-4 text-base font-semibold">库位库存</h2>
        <TableScrollArea label="物料库位库存">
          <table className="w-full text-sm">
            <thead>
              <tr className="border-b text-left text-muted-foreground">
                <th className="px-3 py-2">仓库</th>
                <th className="px-3 py-2">库位</th>
                <th className="px-3 py-2 text-right">库存</th>
              </tr>
            </thead>
            <tbody>
              {locationStocks.length === 0 ? (
                <TableEmptyState
                  colSpan={3}
                  title="暂无库位库存记录"
                />
              ) : (
                locationStocks.map((stock) => (
                  <tr key={stock.id} className="border-b last:border-0">
                    <td className="px-3 py-3"><div>{stock.warehouse.name}</div><div className="font-sans tabular-nums text-xs text-muted-foreground">{stock.warehouse.code}</div></td>
                    <td className="px-3 py-3"><div>{stock.location.name}</div><div className="font-sans tabular-nums text-xs text-muted-foreground">{stock.location.code}</div></td>
                    <td className="px-3 py-3 text-right font-sans tabular-nums text-xs">
                      {decimal(stock.currentStock)} {material.unit}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </TableScrollArea>
      </section>

      <ToggleMaterialActiveButton
        materialId={material.id}
        currentlyActive={material.isActive}
        activeBoms={activeBoms}
        action={paperOnly ? setPaperActiveAction : undefined}
      />
    </FormPageContainer>
  );
}
