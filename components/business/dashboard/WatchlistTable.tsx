import { cn } from '@/lib/utils';
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from '@/components/ui/table';

// Generic watchlist table for the owner dashboard. Each Slice B list
// (待发货 / 超期外协 / 交期预警 / 超计划报工) has its own column shape and
// row data, but the chrome — title + description + empty fallback +
// header / body — is the same. The selected tab already shows the title,
// so the heading here is for screen readers only.
//
// columns: header label + cell renderer keyed off the row. Cell return
// type is React.ReactNode so callers can mix Badge / formatted dates /
// plain text freely.

export type WatchlistColumn<T> = {
  header: string;
  cell: (row: T) => React.ReactNode;
  className?: string; // applied to TableCell only (TableHead inherits)
  align?: 'left' | 'right' | 'center';
};

export type WatchlistTableProps<T> = {
  title: string;
  description?: string;
  columns: readonly WatchlistColumn<T>[];
  rows: readonly T[];
  emptyText: string;
  rowKey: (row: T) => string;
};

export function WatchlistTable<T>({
  title,
  description,
  columns,
  rows,
  emptyText,
  rowKey,
}: WatchlistTableProps<T>) {
  return (
    <section
      id="dashboard-watchlist"
      data-slot="dashboard-watchlist"
      className="scroll-mt-24 rounded-xl border bg-card shadow-sm"
    >
      <h2 className="sr-only">{title}</h2>
      {description ? (
        <p className="border-b px-4 py-3 text-sm text-muted-foreground">{description}</p>
      ) : null}
      {rows.length === 0 ? (
        <div className="px-4 py-3 text-sm text-muted-foreground">
          {emptyText}
        </div>
      ) : (
        <Table label={title} className="min-w-[36rem]">
          <TableHeader>
            <TableRow>
              {columns.map((c, i) => (
                <TableHead
                  key={i}
                  className={cn(
                    c.align === 'right' && 'text-right',
                    c.align === 'center' && 'text-center',
                  )}
                >
                  {c.header}
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>
            {rows.map((r) => (
              <TableRow key={rowKey(r)}>
                {columns.map((c, i) => (
                  <TableCell
                    key={i}
                    className={cn(
                      c.align === 'right' && 'text-right',
                      c.align === 'center' && 'text-center',
                      c.className,
                    )}
                  >
                    {c.cell(r)}
                  </TableCell>
                ))}
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
    </section>
  );
}
