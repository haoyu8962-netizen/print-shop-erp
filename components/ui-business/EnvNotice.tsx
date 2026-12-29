import { cn } from '@/lib/utils';

export type EnvNoticeProps = {
  children: React.ReactNode;
  className?: string;
};

/** 环境 / mock / DEVELOPMENT 提示。中性灰底，不与业务预警同色。 */
export function EnvNotice({ children, className }: EnvNoticeProps) {
  return (
    <aside
      data-slot="env-notice"
      aria-label="环境提示"
      className={cn(
        'rounded-md bg-muted px-4 py-3 text-sm text-info-neutral-foreground',
        className,
      )}
    >
      {children}
    </aside>
  );
}
