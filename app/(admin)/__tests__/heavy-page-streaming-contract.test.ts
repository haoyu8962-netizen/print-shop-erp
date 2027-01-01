import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const root = process.cwd();

function source(relativePath: string): string {
  return readFileSync(join(root, relativePath), 'utf8');
}

describe('heavy admin page streaming boundaries', () => {
  it('authenticates before the orders shell and isolates filter, export, and list reads', () => {
    const page = source('app/(admin)/orders/page.tsx');
    const content = source(
      'app/(admin)/orders/_components/OrdersListContent.tsx',
    );

    expect(page.indexOf('await requireSession()')).toBeLessThan(
      page.indexOf('<PageHeader'),
    );
    expect(page.indexOf('<PageHeader')).toBeLessThan(page.indexOf('<Suspense'));
    expect(page.indexOf('<PageHeader')).toBeLessThan(
      page.indexOf('<ErrorBoundary'),
    );
    expect(page).not.toContain('listOrdersPage(');
    // 业主 2026-09-24：只剩管理员工作台与外部销售列表；其他角色直接 404。
    expect(content).not.toContain('listOrdersPage(');
    expect(content).toContain('notFound();');
    expect(content.match(/getOrderListFilterOptions\(actor\)/g)).toHaveLength(1);
    expect(content.match(/listRecentOrderExports\(user\.id\)/g)).toHaveLength(1);
    expect(content.match(/<ErrorBoundary/g)).toHaveLength(2);
    expect(content.match(/<Suspense/g)).toHaveLength(2);
    expect(content).not.toMatch(/\bcatch\s*\(/);
  });

  it('shows the slow loading hint after eight seconds', () => {
    const skeleton = source('components/ui-business/ContentSkeleton.tsx');

    expect(skeleton).toContain('const SLOW_HINT_MS = 8_000');
  });
});
