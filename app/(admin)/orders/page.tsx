import { Suspense } from 'react';
import Link from 'next/link';
import { Role } from '../../../generated/prisma/enums';
import { buttonVariants } from '@/components/ui/button';
import { getSession, requireSession } from '@/lib/auth/session';
import type { OrderListSearchParams } from '@/lib/order/list-query';
import { redirect } from 'next/navigation';
import { ActionNotice, ErrorBoundary, PageHeader } from '@/components/ui-business';
import { linkedOrderNo, ORDER_LINK_QUERY_KEY } from '@/lib/order/order-link';
import { findLinkedOrderId } from '@/lib/order/order-link-target';
import { OrdersListContent } from './_components/OrdersListContent';
import {
  AdminOrdersWorkspaceSkeleton,
  SalesOrdersListContentSkeleton,
} from './_components/OrdersListContentSkeleton';

// 业主 2026-10-01：外部销售侧统一叫「我的工单」（侧栏、面包屑、H1、<title> 同源，§8.3）。
export async function generateMetadata() {
  const session = await getSession();
  return { title: session?.user.role === Role.SALES ? '我的工单' : '工单列表' };
}

type PageProps = {
  searchParams: Promise<OrderListSearchParams>;
};

export default async function OrdersListPage({ searchParams }: PageProps) {
  const { user } = await requireSession();
  const canCreate = user.role === Role.SALES || user.role === Role.ADMIN;
  // 通知里的工单地址带工单号，找到可查看的工单就直接进入详情。
  const orderNo = linkedOrderNo((await searchParams)[ORDER_LINK_QUERY_KEY]);
  const linkedOrderId = orderNo ? await findLinkedOrderId({ id: user.id, role: user.role }, orderNo) : null;
  if (linkedOrderId) redirect(`/orders/${encodeURIComponent(linkedOrderId)}`);
  return (
    <div className="space-y-6">
      {orderNo ? (
        <ActionNotice
          tone="error"
          title={`无法打开工单 ${orderNo}`}
          description="工单不存在或当前账号无权查看，请在下方列表中查找，或联系管理员确认。"
        />
      ) : null}
      {user.role !== Role.ADMIN ? (
        <PageHeader
          title={user.role === Role.SALES ? '我的工单' : '工单列表'}
          actions={
            canCreate ? (
              <Link href="/orders/new" className={buttonVariants()}>
                新建工单
              </Link>
            ) : null
          }
        />
      ) : null}
      <ErrorBoundary
        scope="section"
        title="工单页面数据暂时无法加载"
        description="请重试加载工单数据。"
      >
        <Suspense
          fallback={
            user.role === Role.ADMIN ? (
              <AdminOrdersWorkspaceSkeleton />
            ) : (
              <SalesOrdersListContentSkeleton />
            )
          }
        >
          <OrdersListContent
            searchParams={searchParams}
            user={{ id: user.id, role: user.role }}
          />
        </Suspense>
      </ErrorBoundary>
    </div>
  );
}
