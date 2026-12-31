import Form from 'next/form';
import Link from 'next/link';
import { Search } from 'lucide-react';
import { AdminPagination } from '@/components/business/admin/AdminDataTable';
import { Button, buttonVariants } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { EmptyState, FilterClearLink, MetaList, StatusBadge } from '@/components/ui-business';
import type { TableHrefParams } from '@/lib/admin/table';
import type { MaterialSummary } from '@/lib/material';
import { externalPriceBusinessText } from '@/lib/price/external-price-display';
import { cn } from '@/lib/utils';

type RulePaperWorkspaceProps = {
  papers: MaterialSummary[];
  routeBase: string;
  query: string;
  hiddenSearchParams: TableHrefParams;
  pagination: {
    page: number;
    pageCount: number;
    total: number;
    pageSize: number;
    queryParams: TableHrefParams;
  };
};

const PAPER_FILTER_FORM_ID = 'rule-paper-filters';

function displayText(value: string | null, fallback: string): string {
  return externalPriceBusinessText(value ?? '') || fallback;
}

function decimal(value: unknown): string {
  if (value === null || value === undefined) return '未设置';
  return String(value);
}

export function RulePaperWorkspace({
  papers,
  routeBase,
  query,
  hiddenSearchParams,
  pagination,
}: RulePaperWorkspaceProps) {
  const clearSearch = (
    <FilterClearLink
      href={routeBase}
      formId={PAPER_FILTER_FORM_ID}
      className={cn(buttonVariants({ variant: 'outline' }), 'min-h-11')}
    />
  );

  return (
    <div className="space-y-4">
      {/* next/form 软导航不重建非受控字段：key 取已应用查询，提交 / 清除 / 后退时按 URL 重建。 */}
      <Form
        id={PAPER_FILTER_FORM_ID}
        key={JSON.stringify([query, hiddenSearchParams])}
        action={routeBase}
        role="search"
        aria-label="搜索纸张主数据"
        className="flex min-w-0 flex-col gap-2 sm:flex-row"
      >
        {Object.entries(hiddenSearchParams).map(([name, value]) =>
          value === null || value === undefined || value === '' ? null : (
            <input key={name} type="hidden" name={name} value={String(value)} />
          ),
        )}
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
            placeholder="搜索纸张编码、名称、规格、单位或拼音"
          />
        </div>
        <div className="flex flex-wrap gap-2">
          {/* 页头「新建纸张」是页面唯一主按钮，搜索降为 outline（ui-规范 §8.2）。 */}
          <Button type="submit" variant="outline" className="min-h-11">
            搜索
          </Button>
          {query ? clearSearch : null}
        </div>
      </Form>

      <section
        aria-label="纸张主数据"
        className="min-w-0 rounded-xl border bg-card shadow-sm"
      >
        {papers.length > 0 ? (
          <ul aria-label="纸张主数据列表" className="divide-y">
            {papers.map((paper) => {
              const name = displayText(paper.name, '未命名纸张');

              return (
                <li
                  key={paper.id}
                  className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3"
                >
                  <div className="min-w-0 flex-1 basis-56">
                    <h2 className="admin-wrap-anywhere text-sm font-semibold">
                      {name}
                    </h2>
                    <MetaList className="admin-wrap-anywhere mt-0.5 text-xs text-muted-foreground">
                      <span className="font-mono">{paper.code}</span>
                      {paper.specification
                        ? displayText(paper.specification, '未标注规格')
                        : null}
                    </MetaList>
                  </div>

                  <dl className="grid min-w-0 flex-1 basis-56 grid-cols-2 gap-4 text-sm">
                    <div className="min-w-0">
                      <dt className="text-xs text-muted-foreground">当前库存</dt>
                      <dd className="admin-wrap-anywhere tabular-nums">
                        {`${decimal(paper.currentStock)} ${paper.unit}`}
                      </dd>
                    </div>
                    <div className="min-w-0">
                      <dt className="text-xs text-muted-foreground">安全库存</dt>
                      <dd className="admin-wrap-anywhere tabular-nums">
                        {paper.safetyStock === null
                          ? '未设置'
                          : `${decimal(paper.safetyStock)} ${paper.unit}`}
                      </dd>
                    </div>
                  </dl>

                  <div className="flex flex-wrap items-center gap-3 sm:min-w-32 sm:justify-end">
                    {paper.outOfStock ? (
                      <StatusBadge tone="warning" dot>
                        缺货
                      </StatusBadge>
                    ) : null}
                    <StatusBadge
                      tone={paper.isActive ? 'success' : 'neutral'}
                      dot={paper.isActive}
                    >
                      {paper.isActive ? '启用' : '停用'}
                    </StatusBadge>
                    <Link
                      href={`${routeBase}/${paper.id}`}
                      prefetch={false}
                      aria-label={`编辑纸张：${name}`}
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
            noun="纸张"
            onClear={query ? clearSearch : undefined}
            onCreate={
              query ? undefined : (
                <Link
                  href={`${routeBase}/new`}
                  className={cn(buttonVariants(), 'min-h-11')}
                >
                  新建纸张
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
