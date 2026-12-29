import type { ReactNode } from 'react';
import { cn } from '@/lib/utils';

/** 师傅端的字段对照：名称一列、内容一列。没有值的字段由调用方传 null 省略。 */
export function WorkerFactList({ rows, className }: {
  rows: ReadonlyArray<{ label: string; value: ReactNode } | null>;
  className?: string;
}) {
  return (
    <dl className={cn('grid min-w-0 grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1.5 text-sm', className)}>
      {rows.map((row) => row && (
        <div key={row.label} className="contents">
          <dt className="text-muted-foreground">{row.label}</dt>
          <dd className="worker-wrap-anywhere min-w-0 tabular-nums">{row.value}</dd>
        </div>
      ))}
    </dl>
  );
}
