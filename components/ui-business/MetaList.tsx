import { Children, Fragment } from 'react';
import { cn } from '@/lib/utils';

export type MetaListProps = {
  children: React.ReactNode;
  className?: string;
};

/**
 * 一行里的几项次要信息（款数、数量、交期……）：靠间距分开，不用「·」「|」拼接。
 * 每项各自换行；空值自动跳过，调用方直接写 `{value ? … : null}`。
 * 项与项之间保留一个空格文本，读屏和复制时不会粘成一串。
 */
export function MetaList({ children, className }: MetaListProps) {
  const items = Children.toArray(children);
  if (items.length === 0) return null;
  return (
    <span data-slot="meta-list" className={cn('inline-flex min-w-0 flex-wrap gap-x-3 gap-y-0.5', className)}>
      {items.map((item, index) => (
        <Fragment key={index}>
          {index > 0 ? ' ' : null}
          <span className="min-w-0">{item}</span>
        </Fragment>
      ))}
    </span>
  );
}
