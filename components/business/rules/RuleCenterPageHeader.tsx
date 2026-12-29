import { PageHeader, type PageHeaderProps } from '@/components/ui-business';
import { ScopedPageHeader } from '@/components/business/form/FormPendingScope';
import { cn } from '@/lib/utils';
import type { RuleCenterEffect } from '@/lib/navigation/rule-center';

export type RuleCenterPageHeaderProps = {
  title: string;
  titleId?: string;
  subtitle?: React.ReactNode;
  scope?: string;
  /**
   * 计价口径与相邻分区不同（如「元 / 单」整单总价）时用 primary 文字提醒，
   * 不用红色（红色只表示危险 / 失败，ui-规范 §8.2）。
   */
  scopeEmphasis?: boolean;
  effect?: RuleCenterEffect;
  back?: PageHeaderProps['back'];
  status?: PageHeaderProps['status'];
  actions?: React.ReactNode;
  className?: string;
  /** 在 FormPendingScope 内使用时，表单提交中锁住返回入口。 */
  lockBackWhilePending?: boolean;
};

/**
 * 规则中心页头：PageHeader 的薄封装，把计价单位写在标题旁
 * （ui-规范 §8.3：所有页面标题经 PageHeader）。
 */
export function RuleCenterPageHeader({
  title,
  titleId,
  subtitle,
  scope,
  scopeEmphasis = false,
  back,
  status,
  actions,
  className,
  lockBackWhilePending = false,
}: RuleCenterPageHeaderProps) {
  const Header = lockBackWhilePending ? ScopedPageHeader : PageHeader;
  return (
    <Header
      title={title}
      titleId={titleId}
      subtitle={subtitle}
      back={back}
      status={
        scope ? (
          <>
            <span
              data-emphasis={scopeEmphasis ? 'primary' : undefined}
              className={cn(
                'text-sm',
                scopeEmphasis ? 'font-medium text-primary' : 'text-muted-foreground',
              )}
            >
              {scope}
            </span>
            {status}
          </>
        ) : (
          status
        )
      }
      actions={actions}
      className={className}
    />
  );
}
