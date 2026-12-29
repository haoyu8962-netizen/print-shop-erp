import Form from 'next/form';
import Link from 'next/link';
import { Search } from 'lucide-react';
import { AdminPagination } from '@/components/business/admin/AdminDataTable';
import { Button, buttonVariants } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { EmptyState, FilterClearLink, LinkPendingHint, MetaList, StatusBadge } from '@/components/ui-business';
import {
  buildTableHref,
  type TableHrefParams,
} from '@/lib/admin/table';
import { externalPriceBusinessText } from '@/lib/price/external-price-display';
import type {
  ProductActiveStatusFilter,
  ProductListRow,
} from '@/lib/product';
import { cn } from '@/lib/utils';

type RuleSpecWorkspaceProps = {
  products: ProductListRow[];
  routeBase: string;
  query: string;
  status: ProductActiveStatusFilter;
  hiddenSearchParams: TableHrefParams;
  pagination: {
    page: number;
    pageCount: number;
    total: number;
    pageSize: number;
    queryParams: TableHrefParams;
  };
};

const SPEC_FILTER_FORM_ID = 'rule-spec-filters';

function displayText(value: string | null, fallback: string): string {
  return externalPriceBusinessText(value ?? '') || fallback;
}

export function RuleSpecWorkspace({
  products,
  routeBase,
  query,
  status,
  hiddenSearchParams,
  pagination,
}: RuleSpecWorkspaceProps) {
  const clearHref = buildTableHref(routeBase, {}, hiddenSearchParams);
  const clearSearch = (
    <FilterClearLink
      href={clearHref}
      formId={SPEC_FILTER_FORM_ID}
      className={cn(buttonVariants({ variant: 'outline' }), 'min-h-11')}
    />
  );

  return (
    <div className="space-y-4">
      {/* next/form 软导航不重建非受控字段：key 取已应用查询，提交 / 清除 / 后退时按 URL 重建。 */}
      <Form
        id={SPEC_FILTER_FORM_ID}
        key={JSON.stringify([query, status, hiddenSearchParams])}
        action={routeBase}
        role="search"
        aria-label="搜索规格主数据"
        className="flex min-w-0 flex-col gap-2"
      >
        {Object.entries(hiddenSearchParams).map(([name, value]) =>
          value === null || value === undefined || value === '' ? null : (
            <input key={name} type="hidden" name={name} value={String(value)} />
          ),
        )}
        <div className="flex min-w-0 flex-col gap-2 sm:flex-row">
          <div className="relative min-w-0 flex-1">
            <Search
              aria-hidden="true"
              className="pointer-events-none absolute top-1/2 left-3 size-4 -translate-y-1/2 text-muted-foreground"
            />
            <Input
              name="q"
              defaultValue={query}
              maxLength={120}
              className="min-h-11 pl-9"
              placeholder="搜索产品编码、名称、规格或纸张"
            />
          </div>
          <div className="flex flex-wrap gap-2">
            {/* 页头「新建」是页面唯一主按钮，搜索降为 outline（ui-规范 §8.2）。 */}
            <Button type="submit" variant="outline" className="min-h-11">
              搜索
            </Button>
            {query ? clearSearch : null}
          </div>
        </div>

        <div
          role="group"
          aria-label="产品建单可选状态筛选"
          className="flex w-fit max-w-full flex-wrap gap-1"
        >
          {(
            [
              ['all', '全部'],
              ['active', '建单可选'],
              ['inactive', '停止新单选用'],
            ] as const
          ).map(([value, label]) => (
            <Link
              key={value}
              href={buildTableHref(routeBase, pagination.queryParams, {
                status: value,
                page: null,
              })}
              prefetch={false}
              scroll={false}
              aria-current={status === value ? 'page' : undefined}
              className={cn(
                buttonVariants({
                  variant: status === value ? 'selected' : 'ghost',
                  size: 'sm',
                }),
                'relative',
              )}
            >
              {label}
              <LinkPendingHint />
            </Link>
          ))}
        </div>
      </Form>

      <section
        aria-label="规格主数据"
        className="min-w-0 rounded-xl border bg-card shadow-sm"
      >
        {products.length > 0 ? (
          <ul aria-label="规格主数据列表" className="divide-y">
            {products.map((product) => {
              const name = displayText(product.name, '未命名产品');
              const code = displayText(product.code, '未设置编码');
              const category = displayText(
                product.categoryNode.name,
                '未命名产品结构',
              );
              const specification = displayText(
                product.specification,
                '未标注规格',
              );
              const paperType = displayText(product.paperType, '未标注纸张');

              return (
                <li
                  key={product.id}
                  className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3"
                >
                  <div className="min-w-0 flex-1 basis-56">
                    <h2 className="admin-wrap-anywhere text-sm font-semibold">
                      {name}
                    </h2>
                    <MetaList className="admin-wrap-anywhere mt-0.5 text-xs text-muted-foreground">
                      <span className="font-mono">{code}</span>
                      {category}
                    </MetaList>
                  </div>

                  <dl className="grid min-w-0 flex-1 basis-56 grid-cols-2 gap-4 text-sm">
                    <div className="min-w-0">
                      <dt className="text-xs text-muted-foreground">规格</dt>
                      <dd className="admin-wrap-anywhere">{specification}</dd>
                    </div>
                    <div className="min-w-0">
                      <dt className="text-xs text-muted-foreground">纸张</dt>
                      <dd className="admin-wrap-anywhere">{paperType}</dd>
                    </div>
                  </dl>

                  <div className="flex items-center gap-3 sm:w-32 sm:justify-end">
                    <StatusBadge
                      tone={product.isActive ? 'success' : 'neutral'}
                      dot={product.isActive}
                    >
                      {product.isActive ? '建单可选' : '停止新单选用'}
                    </StatusBadge>
                    <Link
                      href={`${routeBase}/${product.id}`}
                      prefetch={false}
                      aria-label={`编辑产品资料：${name}`}
                      className={buttonVariants({ variant: 'outline' })}
                    >
                      编辑
                    </Link>
                  </div>
                </li>
              );
            })}
          </ul>
        ) : (
          <EmptyState
            className="border-0 bg-transparent"
            kind={query ? 'no-result' : 'no-data'}
            noun="产品资料"
            onClear={query ? clearSearch : undefined}
            onCreate={
              query ? undefined : (
                <Link
                  href={`${routeBase}/new`}
                  className={cn(buttonVariants(), 'min-h-11')}
                >
                  新建产品
                </Link>
              )
            }
          />
        )}

        <div className="border-t px-4 py-3">
          <AdminPagination
            basePath={routeBase}
            page={pagination.page}
            pageCount={pagination.pageCount}
            total={pagination.total}
            queryParams={pagination.queryParams}
          />
        </div>
      </section>
    </div>
  );
}
