import type { ReporterOperationDetail } from '@/lib/production/operation-portal';
import type { OperationQuantityUnit } from '@/lib/production/operation-label';
import { DesignImageGallery } from '@/components/business/order/DesignImageGallery';
import { HighlightedRemark } from '@/components/business/order/HighlightedRemark';
import { signDesignReadUrl } from '@/lib/oss/read-url';
import { formatFoilColors } from '@/lib/order/foil-colors';
import { orderItemFigure } from '@/lib/order/item-figure';
import { workerItemPaperLabel, workerItemSpecificationLabel } from '@/lib/production/worker-item-facts';
import { WorkerFactList } from './WorkerFactList';

export function WorkerOperationSources({ sources, packageUnit }: { sources: ReporterOperationDetail['sources']; packageUnit: OperationQuantityUnit }) {
  return (
    <section className="min-w-0">
      <h2 className="font-semibold">设计与生产要求</h2>
      <div className="divide-y">
        {sources.map((source, index) => {
          if (source.item) return (
            <article key={source.item.id} className="space-y-3 py-3">
              <h3 className="worker-wrap-anywhere min-w-0 font-medium">
                #{orderItemFigure(source.item)} {source.item.name}
              </h3>
              <WorkerFactList rows={[
                { label: '规格', value: workerItemSpecificationLabel(source.item) ?? '未填' },
                { label: '纸张', value: workerItemPaperLabel(source.item) ?? '未填' },
                { label: '款式数量', value: `${source.item.quantity} 个` },
                { label: '正面', value: formatFoilColors(source.item.frontFoilColors) },
                source.item.backFoilColors.length ? { label: '反面', value: formatFoilColors(source.item.backFoilColors) } : null,
              ]} />
              {source.item.remark ? (
                <HighlightedRemark>{source.item.remark}</HighlightedRemark>
              ) : null}
              <DesignImageGallery
                images={source.item.designs.map((design) => ({
                  ...design,
                  fileUrl: signDesignReadUrl(design.fileUrl),
                  previewUrl: signDesignReadUrl(design.fileUrl, process.env, { gallery: true }),
                }))}
              />
            </article>
          );
          if (source.packagingGroup) return (
            <article key={source.packagingGroup.id} className="space-y-2 py-3 text-sm">
              <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-1">
                <h3 className="worker-wrap-anywhere min-w-0 font-medium">
                  包装组 #{source.packagingGroup.sequence}{source.packagingGroup.name ? ` ${source.packagingGroup.name}` : ''}
                </h3>
                <p className="tabular-nums">计划 {source.packagingGroup.actualBagCount} {packageUnit}</p>
              </div>
              <ul className="space-y-1">
                {source.packagingGroup.lines.map((line) => (
                  <li key={line.orderItem.sequence} className="flex items-baseline justify-between gap-4">
                    <span className="worker-wrap-anywhere min-w-0">#{orderItemFigure(line.orderItem)} {line.orderItem.name}</span>
                    <span className="shrink-0 tabular-nums">每{packageUnit} {line.unitsPerBag} 个</span>
                  </li>
                ))}
              </ul>
            </article>
          );
          return (
            <p key={index} className="py-3 text-sm text-muted-foreground">
              来源记录不完整
            </p>
          );
        })}
      </div>
    </section>
  );
}
