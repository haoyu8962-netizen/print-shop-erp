import Link from 'next/link';
import type { OrderMaterialUsageEstimate as Estimate } from '@/lib/bom';
import { externalPriceBusinessText } from '@/lib/price/external-price-display';
import { ActionNotice, TableScrollArea } from '@/components/ui-business';
import { formatDecimalQuantity } from '@/lib/format/quantity';

function sourceLabel(source: Estimate['items'][number]['source']): string {
  if (source === 'BLANK') return '纸张规格物料清单';
  if (source === 'PRODUCT') return '产品物料清单';
  if (source === 'CATEGORY') return '分类物料清单';
  return '未匹配';
}

export function OrderMaterialUsageEstimate({
  estimate,
  canManageBom = false,
  headingLevel = 2,
}: {
  estimate: Estimate;
  canManageBom?: boolean;
  headingLevel?: 2 | 3;
}) {
  const Heading = headingLevel === 3 ? 'h3' : 'h2';
  // 没有可用物料清单的款式（未匹配、停用物料、资料问题）都不计入汇总。
  const unestimated = estimate.items.filter((item) => !item.bom);
  return (
    <section className="rounded-xl border bg-card p-6 shadow-sm space-y-4">
      <Heading className="text-base font-semibold">物料用量估算</Heading>

      {canManageBom && estimate.items.some((item) => !item.bom) ? (
        <Link href="/owner/boms" className="inline-flex min-h-11 items-center text-sm text-primary underline underline-offset-4">
          维护用料清单
        </Link>
      ) : null}

      {estimate.items.length === 0 ? (
        <p className="text-sm text-muted-foreground">
          暂无款式用量记录。
        </p>
      ) : (
        <div className="space-y-4">
          <TableScrollArea label="工单物料用量估算">
            <table className="w-full text-sm">
              <thead>
                <tr className="border-b text-left text-muted-foreground">
                  <th className="px-3 py-2">款式</th>
                  <th className="px-3 py-2">来源</th>
                  <th className="px-3 py-2">物料清单</th>
                  <th className="px-3 py-2">物料</th>
                </tr>
              </thead>
              <tbody>
                {estimate.items.map((item) => (
                  <tr key={item.orderItemId} className="border-b last:border-0">
                    <td className="px-3 py-3 align-top">
                      #{item.sequence} {externalPriceBusinessText(item.itemName)}
                      <div className="font-sans tabular-nums text-xs text-muted-foreground">
                        数量 {item.quantity.toLocaleString('zh-CN')}
                      </div>
                    </td>
                    <td className="px-3 py-3 align-top">{sourceLabel(item.source)}</td>
                    <td className="px-3 py-3 align-top">
                      {item.bom ? (
                        <>
                          {externalPriceBusinessText(item.bom.name)}
                          <div className="font-sans tabular-nums text-xs text-muted-foreground">
                            v{item.bom.version} / 基准 {item.bom.baseQuantity.toLocaleString('zh-CN')}
                          </div>
                        </>
                      ) : (
                        <span className={item.issue ? 'text-destructive' : 'text-muted-foreground'}>
                          {item.issue ?? '尚未配置物料清单'}
                        </span>
                      )}
                    </td>
                    <td className="px-3 py-3 align-top">
                      {item.materials.length === 0 ? (
                        <span className="text-muted-foreground">{item.issue ? '未估算' : '暂无物料'}</span>
                      ) : (
                        <ul className="space-y-1">
                          {item.materials.map((material) => (
                            <li key={material.materialId}>
                              <span className="text-muted-foreground">{material.code}</span> {externalPriceBusinessText(material.name)}
                              <span className="ml-2 whitespace-nowrap font-sans tabular-nums text-xs">
                                {formatDecimalQuantity(material.quantity)} {material.unit}
                              </span>
                            </li>
                          ))}
                        </ul>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableScrollArea>

          {estimate.totals.length > 0 ? (
            <div>
              <h3 className="mb-2 text-sm font-medium">
                {unestimated.length > 0 ? '已估算款式汇总' : '汇总'}
              </h3>
              {unestimated.length > 0 ? (
                <ActionNotice
                  tone="warning"
                  className="mb-3"
                  title={`另有 ${unestimated.length} 款未估算，未计入汇总`}
                  description={`${unestimated
                    .map((item) => `#${item.sequence} ${item.issue ?? '尚未配置物料清单'}`)
                    .join('；')}。按上表原因处理后，汇总才包含全部款式。`}
                />
              ) : null}
              <div className="grid gap-x-8 md:grid-cols-2">
                {estimate.totals.map((material) => (
                  <div
                    key={material.materialId}
                    className="flex items-center justify-between gap-3 border-b py-2 text-sm"
                  >
                    <span>
                      <span className="text-muted-foreground">{material.code}</span> {externalPriceBusinessText(material.name)}
                    </span>
                    <span className="whitespace-nowrap font-sans tabular-nums text-xs">
                      {formatDecimalQuantity(material.quantity)} {material.unit}
                    </span>
                  </div>
                ))}
              </div>
            </div>
          ) : null}
        </div>
      )}
    </section>
  );
}
