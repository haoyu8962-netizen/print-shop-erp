import { createCatalogPaperAction } from '@/actions/catalog-paper';
import { NewCatalogPaperForm } from './NewCatalogPaperForm';
import Link from 'next/link';
import { notFound, redirect } from 'next/navigation';
import {
  createNonPaperMaterialAction,
  setPaperActiveAction,
  updateMaterialAction,
  updatePaperAction,
} from '@/actions/owner-materials';
import {
  AdminListToolbar,
  AdminPagination,
  AdminTableCard,
} from '@/components/business/admin/AdminDataTable';
import { MaterialForm } from '@/components/business/material/MaterialForm';
import { MaterialsTable } from '@/components/business/material/MaterialsTable';
import { ToggleMaterialActiveButton } from '@/components/business/material/ToggleMaterialActiveButton';
import { TogglePaperOutOfStockButton } from '@/components/business/material/TogglePaperOutOfStockButton';
import { buttonVariants } from '@/components/ui/button';
import { PageHeader, StatusBadge, ReceiptNotice, FormPageContainer } from '@/components/ui-business';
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
  getMaterialSummary,
  listMaterialsPage,
  MATERIAL_LIST_SORT_KEYS,
} from '@/lib/material';
import { externalPriceBusinessText } from '@/lib/price/external-price-display';
import { BreadcrumbEntity } from '@/components/business/admin/breadcrumb-entity';

type MaterialRouteBase = '/owner/materials' | '/owner/rules/papers';

export type MaterialCatalogListProps = {
  searchParams: Promise<{
    q?: string | string[];
    page?: string | string[];
    pageSize?: string | string[];
    sort?: string | string[];
    dir?: string | string[];
  }>;
  routeBase: MaterialRouteBase;
  category?: MaterialCategory;
  excludeCategory?: MaterialCategory;
};

export type MaterialCatalogDetailProps = {
  params: Promise<{ id: string }>;
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
  categoryScope?: MaterialCategory;
  redirectCategory?: MaterialCategory;
  redirectBase?: MaterialRouteBase;
};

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
            <Link href={`${routeBase}/new`} className={buttonVariants()}>
              新建物料
            </Link>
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
  categoryScope,
  excludedCategories,
}: Pick<MaterialCatalogDetailProps, 'categoryScope'> & {
  excludedCategories?: readonly MaterialCategory[];
}) {
  await requirePermission('material:manage');
  const paperOnly = categoryScope === MaterialCategory.PAPER;

  return (
    <FormPageContainer>
      {paperOnly ? (
        <RuleCenterPageHeader title="新建纸张" effect="immediate" />
      ) : (
        <PageHeader title="新建物料" />
      )}

      <section className="rounded-xl border bg-card p-6 shadow-sm">
        {paperOnly ? <NewCatalogPaperForm action={createCatalogPaperAction} /> : <MaterialForm
          mode="create"
          action={createNonPaperMaterialAction}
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
  categoryScope,
  redirectCategory,
  redirectBase,
}: MaterialCatalogDetailProps) {
  await requirePermission('material:manage');
  const { id } = await params;
  const receipt = readReceipt(await searchParams);
  const material = await getMaterialSummary(id);
  if (
    material &&
    redirectCategory &&
    redirectBase &&
    material.category === redirectCategory
  ) {
    redirect(`${redirectBase}/${id}`);
  }
  if (!material || (categoryScope && material.category !== categoryScope)) {
    notFound();
  }

  const paperOnly = categoryScope === MaterialCategory.PAPER;
  const boundUpdate = (paperOnly ? updatePaperAction : updateMaterialAction).bind(
    null,
    id,
  );
  const formInitial = {
    code: material.code,
    name: material.name,
    category: material.category,
    specification: material.specification,
    unit: material.unit,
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
        />
      ) : (
        <PageHeader
          title={`编辑物料：${
            externalPriceBusinessText(material.name) || '未命名物料'
          }`}
          status={<ActiveStatusBadge active={material.isActive} />}
        />
      )}

      <section className="rounded-xl border bg-card p-6 shadow-sm">
        <h2 className="mb-4 text-base font-semibold">基本信息</h2>
        <MaterialForm
          key={material.id}
          mode="edit"
          action={boundUpdate}
          initial={formInitial}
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

      <ToggleMaterialActiveButton
        materialId={material.id}
        currentlyActive={material.isActive}
        action={paperOnly ? setPaperActiveAction : undefined}
      />
    </FormPageContainer>
  );
}
