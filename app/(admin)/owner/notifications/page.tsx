import Link from 'next/link';
import { buttonVariants } from '@/components/ui/button';
import { AdminPagination } from '@/components/business/admin/AdminDataTable';
import { requirePermission } from '@/lib/auth/permissions';
import {
  countRecentFailures,
  countUnresolvedNotifications,
  listLogs,
  listNotificationConfiguration,
  listUnresolvedNotificationLogs,
} from '@/lib/notification/admin';
import { isMockMode } from '@/lib/notification';
import {
  notificationDeliveryMessage,
  notificationEventLabel,
} from '@/lib/notification/event-labels';
import { notificationMessageSummary } from '@/lib/notification/message-summary';
import { CloseUndeliveredNotificationAction } from '@/components/business/notification/CloseUndeliveredNotificationAction';
import { DeleteChannelButton } from '@/components/business/notification/DeleteChannelButton';
import { TestChannelButton } from '@/components/business/notification/TestChannelButton';
import { NotificationResolutionReceipt } from '@/components/business/notification/NotificationResolutionReceipt';
import { LegacyNotificationChannels } from '@/components/business/notification/LegacyNotificationChannels';
import { ActiveStatusBadge } from '@/components/business/master-data/ActiveStatusBadge';
import { UnknownNotificationActions } from '@/components/business/notification/UnknownNotificationActions';
import { ActionNotice, EnvNotice, ErrorState, PageHeader, StatusBadge, TableEmptyState, TableScrollArea, ReceiptNotice } from '@/components/ui-business';
import { readReceipt } from '@/lib/admin/receipt';
import { paginationWindow, parsePositiveInt } from '@/lib/admin/table';
import { formatDateTimeShanghai } from '@/lib/format/dates';
import type {
  BackgroundJobStatus,
  NotificationStatus,
  SmartBotConnectionStatus,
} from '@/generated/prisma/enums';
import {
  BACKGROUND_JOB_STATUS_REGISTRY,
  NOTIFICATION_STATUS_REGISTRY,
  SMART_BOT_BINDING_REGISTRY,
  SMART_BOT_CONNECTION_REGISTRY,
  type StatusDefinition,
} from '@/lib/ui/status-registry';
import { managementNotificationRoleForEvent } from '@/lib/notification/events';
import { unknownNotificationRetryUnavailableReason } from '@/lib/notification/unknown-retry-availability';
import {
  getBackgroundJobHealth,
  summarizeSmartBotConnection,
} from '@/lib/background-jobs/health';

export const metadata = { title: '推送配置' };

const UNKNOWN_PAGE_SIZE = 25;

// 推送配置 / 规则 / 日志统一在一个 landing 页：3 块独立分区。子路径
// 走表单：/channels/new、/channels/[id]、/rules/[event]。
//
// SPEC §8 + DECISIONS 2026-04-27 mock-mode：dev/test 默认开启不真发；
// landing 顶部展示 mock-mode 状态条让 owner 一眼分清&ldquo;真发&rdquo; vs &ldquo;测试&rdquo;。
export default async function OwnerNotificationsPage({
  searchParams,
}: {
  searchParams?: Promise<Record<string, string | string[] | undefined>>;
}) {
  await requirePermission('notification:config');
  const query = (await searchParams) ?? {};
  const receipt = readReceipt(query);
  // 处理完一页的最后一条后网址仍是旧页码，先按总数校正再取这一页。
  const unresolvedCount = await countUnresolvedNotifications();
  const unresolvedPage = paginationWindow(
    unresolvedCount,
    parsePositiveInt(query.unknownPage, { defaultValue: 1 }),
    UNKNOWN_PAGE_SIZE,
  );

  const [
    notificationConfiguration,
    logs,
    recentFailures,
    unresolvedLogs,
    backgroundHealth,
  ] = await Promise.all([
    listNotificationConfiguration(),
    listLogs({ limit: 20 }),
    countRecentFailures(24),
    listUnresolvedNotificationLogs({
      limit: unresolvedPage.take,
      skip: unresolvedPage.skip,
    }),
    getBackgroundJobHealth().catch(() => null),
  ]);
  const { channels, rules } = notificationConfiguration;
  const mock = isMockMode();
  const smartBotConnection = backgroundHealth
    ? summarizeSmartBotConnection(backgroundHealth, {
        expectedVersion: process.env.APP_VERSION ?? 'dev',
      })
    : { status: null, lastSeenAt: null };

  return (
    <div className="space-y-8">
      <ReceiptNotice
        receipt={receipt}
        messages={{
          created: (value) => ({
            title: value === 'rule' ? '通知规则已创建' : '通知目标已创建',
          }),
          updated: (value) => ({
            title: value === 'rule' ? '通知规则已保存' : '通知目标已保存',
          }),
        }}
      />
      <PageHeader
        title="推送配置"
      />

      {mock ? (
        <div data-slot="notifications-mock-banner">
          <EnvNotice>
            当前为测试模式，通知不会发送到企业微信。
          </EnvNotice>
        </div>
      ) : null}

      <SmartBotConnectionPanel
        status={smartBotConnection.status}
        lastSeenAt={smartBotConnection.lastSeenAt}
      />

      {recentFailures > 0 ? (
        <div data-slot="notifications-owner-alert">
          <ActionNotice
            tone="error"
            title={`过去 24 小时内有 ${recentFailures} 条推送失败、结果不明或重试已耗尽。`}
            description="请处理下方“待人工处理”，并核对“最近推送日志”。"
          />
        </div>
      ) : null}

      {/* ─── 通知目标 ─── */}
      <NotificationChannelsSection channels={channels.filter((c) => c.transport === 'WECOM_SMART_BOT')} />
      <LegacyNotificationChannels
        channels={channels.filter((c) => c.transport === 'WECOM_GROUP_WEBHOOK').map((c) => ({
          id: c.id,
          channelName: c.channelName,
          isActive: c.isActive,
          referencingConfigurationCount: c.referencingConfigurationCount,
        }))}
      />

      {/* ─── 事件规则（跟随 NOTIFICATION_EVENTS，当前 15 条） ─── */}
      <NotificationRulesSection rules={rules} />

      {/* UNKNOWN 与 RETRYING + DEAD 都不能只混在最近 20 条中：
          新日志会把它们挤走，而它们都是 owner 的持久化待办。 */}
      <section className="space-y-3">
        <div className="flex items-baseline justify-between gap-3">
          <h2 className="text-base font-semibold">待人工处理</h2>
          <span className="text-xs text-muted-foreground">
            共 {unresolvedCount} 条 · 第 {unresolvedPage.page}/{unresolvedPage.pageCount} 页
          </span>
        </div>
        <NotificationResolutionReceipt>
        {unresolvedLogs.length === 0 ? (
          <TableEmptyState
            variant="compact"
            title="没有待人工处理的消息"
          />
        ) : (
          <TableScrollArea label="待人工处理的推送" className="rounded-xl border bg-card shadow-sm">
            <table className="w-full text-sm">
              <thead className="border-b bg-muted/40 text-xs text-muted-foreground">
                <tr>
                  <th className="px-3 py-2 text-left">最后尝试</th>
                  <th className="px-3 py-2 text-left">事件</th>
                  <th className="px-3 py-2 text-left">消息</th>
                  <th className="px-3 py-2 text-left">群</th>
                  <th className="px-3 py-2 text-center">投递状态</th>
                  <th className="px-3 py-2 text-center">重发状态</th>
                  <th className="px-3 py-2 text-left">原因</th>
                  <th className="px-3 py-2 text-right">人工处置</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {unresolvedLogs.map((log) => (
                  <tr key={log.id}>
                    <td className="px-3 py-2 font-mono text-xs">
                      {formatDateTimeShanghai(log.lastAttemptAt)}
                    </td>
                    <td className="px-3 py-2 text-xs">
                      {notificationEventLabel(log.eventType)}
                    </td>
                    <MessageSummaryCell log={log} />
                    <td className="px-3 py-2 text-xs">
                      {log.channelName ?? '已删除'}
                    </td>
                    <td className="px-3 py-2 text-center">
                      <NotificationStatusBadge
                        status={log.status}
                      />
                    </td>
                    <td className="px-3 py-2 text-center">
                      <BackgroundJobStatusBadge
                        status={log.backgroundJobStatus}
                        hasDurableJob={log.deliveryKey !== null}
                      />
                    </td>
                    <td className="px-3 py-2 text-xs text-muted-foreground">
                      {notificationDeliveryMessage(log.errorMessage) ??
                        '未获得可信的送达确认'}
                    </td>
                    <td className="px-3 py-2 text-right">
                      {log.status === 'UNKNOWN' ? (
                        <UnknownNotificationActions
                          logId={log.id}
                          stateVersion={log.deliveryStateVersion}
                          message={notificationMessageSummary(log)}
                          groupName={log.channelName}
                          retryUnavailableReason={unknownNotificationRetryUnavailableReason(log)}
                        />
                      ) : (
                        <div className="flex flex-wrap items-start justify-end gap-1.5">
                          <Link
                            href="/owner/background-jobs"
                            className={buttonVariants({
                              variant: 'outline',
                              size: 'sm',
                            })}
                          >
                            查看失败记录
                          </Link>
                          <CloseUndeliveredNotificationAction
                            logId={log.id}
                            stateVersion={log.deliveryStateVersion}
                            message={notificationMessageSummary(log)}
                            groupName={log.channelName}
                          />
                        </div>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableScrollArea>
        )}
        {unresolvedCount > UNKNOWN_PAGE_SIZE ? (
          <AdminPagination
            basePath="/owner/notifications"
            pageParam="unknownPage"
            page={unresolvedPage.page}
            pageCount={unresolvedPage.pageCount}
            total={unresolvedCount}
            pageSize={UNKNOWN_PAGE_SIZE}
            queryParams={{}}
          />
        ) : null}
        </NotificationResolutionReceipt>
      </section>

      {/* ─── 最近推送日志 ─── */}
      <section className="space-y-3">
        <h2 className="text-base font-semibold">最近推送日志</h2>
        {logs.length === 0 ? (
          <TableEmptyState
            variant="compact"
            title="尚无推送日志"
          />
        ) : (
          <TableScrollArea label="最近推送日志" className="rounded-xl border bg-card shadow-sm">
            <table className="w-full min-w-160 text-sm">
              <thead className="border-b bg-muted/40 text-xs text-muted-foreground">
                <tr>
                  <th className="px-3 py-2 text-left">时间</th>
                  <th className="px-3 py-2 text-left">事件</th>
                  <th className="px-3 py-2 text-left">消息</th>
                  <th className="px-3 py-2 text-left">群</th>
                  <th className="px-3 py-2 text-center">投递状态</th>
                  <th className="px-3 py-2 text-center">重发状态</th>
                  <th className="px-3 py-2 text-left">结果</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {logs.map((l) => (
                  <tr key={l.id}>
                    <td className="px-3 py-2 font-mono text-xs">
                      {formatDateTimeShanghai(l.lastAttemptAt)}
                    </td>
                    <td className="px-3 py-2 text-xs">
                      {notificationEventLabel(l.eventType)}
                    </td>
                    <MessageSummaryCell log={l} />
                    <td className="px-3 py-2 text-xs">
                      {l.channelName ?? <span className="text-muted-foreground">已删除</span>}
                    </td>
                    <td className="px-3 py-2 text-center">
                      <NotificationStatusBadge
                        status={l.status}
                      />
                    </td>
                    <td className="px-3 py-2 text-center">
                      <BackgroundJobStatusBadge
                        status={l.backgroundJobStatus}
                        hasDurableJob={l.deliveryKey !== null}
                      />
                    </td>
                    <td className="px-3 py-2 text-xs text-muted-foreground">
                      {notificationDeliveryMessage(l.errorMessage) ??
                        (l.status === 'SUCCESS' ? '—' : '推送失败')}
                      {l.retryCount > 0 ? ` · 重试 ${l.retryCount} 次` : ''}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </TableScrollArea>
        )}
      </section>
    </div>
  );
}

function NotificationChannelsSection({ channels }: {
  channels: Awaited<ReturnType<typeof listNotificationConfiguration>>['channels'];
}) {
  return (
    <section className="space-y-3">
      <div className="flex items-baseline justify-between">
        <h2 className="text-base font-semibold">企业微信通知目标</h2>
        <Link
          href="/owner/notifications/channels/new"
          className={buttonVariants({ size: 'sm' })}
        >
          新建通知目标
        </Link>
      </div>
      {channels.length === 0 ? (
        <TableEmptyState
          variant="compact"
          title="尚未配置企业微信通知目标"
          action={
            <Link
              href="/owner/notifications/channels/new"
              className={buttonVariants({ size: 'sm' })}
            >
              新建通知目标
            </Link>
          }
        />
      ) : (
        <TableScrollArea label="企业微信通知目标列表" className="rounded-xl border bg-card shadow-sm">
          <table className="w-full text-sm">
            <thead className="border-b bg-muted/40 text-xs text-muted-foreground">
              <tr>
                <th className="px-3 py-2 text-left">通知目标</th>
                <th className="px-3 py-2 text-left">目的地</th>
                <th className="px-3 py-2 text-center">状态</th>
                <th className="px-3 py-2 text-center">配置引用</th>
                <th className="px-3 py-2 text-right">操作</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {channels.map((c) => {
                const smartBotUnbound =
                  !c.smartBotTargetId || !c.smartBotBoundAt;
                const smartBotIdentityMismatch =
                  !smartBotUnbound &&
                  !c.smartBotBotMatchesConfigured;
                const testDisabled =
                  smartBotUnbound || smartBotIdentityMismatch || !c.isActive;

                return (
                  <tr key={c.id}>
                    <td className="px-3 py-2">{c.channelName}</td>
                    <td className="px-3 py-2 font-mono text-xs text-muted-foreground">
                      {c.smartBotTargetId
                        ? `群聊 ••••${c.smartBotTargetId.slice(-4)}`
                        : '待绑定群聊'}
                    </td>
                    <td className="px-3 py-2 text-center">
                      {smartBotUnbound ? (
                        <RegistryBadge definition={SMART_BOT_BINDING_REGISTRY.UNBOUND} />
                      ) : smartBotIdentityMismatch ? (
                        <RegistryBadge definition={SMART_BOT_BINDING_REGISTRY.BOT_CHANGED} />
                      ) : (
                        <ActiveStatusBadge active={c.isActive} />
                      )}
                    </td>
                    <td className="px-3 py-2 text-center font-mono text-xs">
                      {c.referencingConfigurationCount}
                    </td>
                    <td className="px-3 py-2 text-right">
                      <div className="flex items-start justify-end gap-2">
                        <TestChannelButton
                          channelId={c.id}
                          disabled={testDisabled}
                          disabledReason={
                            smartBotUnbound
                              ? '智能机器人尚未绑定企业微信群'
                              : smartBotIdentityMismatch
                                ? '当前机器人与该群绑定时不一致'
                                : '该通知目标已停用，请先启用'
                          }
                          disabledFixLabel={
                            smartBotUnbound
                              ? '去绑定企业微信群'
                              : smartBotIdentityMismatch
                                ? '查看处理方式'
                                : undefined
                          }
                        />
                        <Link
                          href={`/owner/notifications/channels/${c.id}`}
                          className={buttonVariants({
                            size: 'sm',
                            variant: 'outline',
                          })}
                        >
                          编辑
                        </Link>
                        <DeleteChannelButton
                          channelId={c.id}
                          channelName={c.channelName}
                          disabled={c.referencingConfigurationCount > 0}
                          disabledReason={`被 ${c.referencingConfigurationCount} 项通知配置引用，先在规则或系统设置里移除`}
                        />
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </TableScrollArea>
      )}
    </section>
  );
}

function NotificationRulesSection({ rules }: {
  rules: Awaited<ReturnType<typeof listNotificationConfiguration>>['rules'];
}) {
  return (
    <section id="notification-rules" className="space-y-3">
      <h2 className="text-base font-semibold">事件规则</h2>
      {rules.length === 0 ? (
        <ErrorState
          blocking
          title="默认通知规则尚未初始化"
          description="请联系运维人员完成初始化，然后刷新本页。"
        />
      ) : (
        <TableScrollArea label="通知事件规则" className="rounded-xl border bg-card shadow-sm">
          <table className="w-full min-w-160 text-sm">
            <thead className="border-b bg-muted/40 text-xs text-muted-foreground">
              <tr>
                <th className="px-3 py-2 text-left">事件</th>
                <th className="px-3 py-2 text-left">模板（前 60 字）</th>
                <th className="px-3 py-2 text-center">状态</th>
                <th className="px-3 py-2 text-center">路由</th>
                <th className="px-3 py-2 text-right">操作</th>
              </tr>
            </thead>
            <tbody className="divide-y">
              {rules.map((r) => (
                <tr key={r.eventType}>
                  <td className="px-3 py-2 text-xs">
                    {notificationEventLabel(r.eventType)}
                  </td>
                  <td className="px-3 py-2 text-xs text-muted-foreground">
                    {firstLine(r.messageTemplate)}
                  </td>
                  <td className="px-3 py-2 text-center">
                    <ActiveStatusBadge active={r.isActive} />
                  </td>
                  <td className="px-3 py-2 text-center text-xs">
                    {notificationRouteLabel(r.eventType, r.channelIds.length)}
                  </td>
                  <td className="px-3 py-2 text-right">
                    <Link
                      href={`/owner/notifications/rules/${r.eventType}`}
                      className={buttonVariants({
                        size: 'sm',
                        variant: 'outline',
                      })}
                    >
                      编辑
                    </Link>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </TableScrollArea>
      )}
    </section>
  );
}

function SmartBotConnectionPanel({
  status,
  lastSeenAt,
}: {
  status: SmartBotConnectionStatus | null;
  lastSeenAt: Date | null;
}) {
  const presentation = smartBotConnectionPresentation(status);
  return (
    <div
      data-slot="notifications-smart-bot-connection"
      className={`rounded-md border bg-card px-3 py-2 text-sm ${presentation.danger ? 'border-destructive/40' : ''}`}
    >
      <div className="flex flex-wrap items-center gap-2">
        <strong>智能机器人长连接</strong>
        <RegistryBadge definition={SMART_BOT_CONNECTION_REGISTRY[status ?? 'UNKNOWN']} />
        <span className="text-xs text-muted-foreground">
          {lastSeenAt
            ? `最近心跳 ${formatDateTimeShanghai(lastSeenAt)}`
            : '暂无心跳记录'}
        </span>
      </div>
      {presentation.description ? <p className={presentation.danger ? 'mt-1 text-destructive' : 'mt-1 text-muted-foreground'}>
        {presentation.description}
      </p> : null}
    </div>
  );
}

function smartBotConnectionPresentation(
  status: SmartBotConnectionStatus | null,
): {
  description: string;
  danger: boolean;
} {
  switch (status) {
    case 'CONNECTED':
      return {
        description: '',
        danger: false,
      };
    case 'CONNECTING':
      return {
        description: '后台处理进程正在连接企业微信，请稍后刷新查看。',
        danger: false,
      };
    case 'DISCONNECTED':
      return {
        description: '企业微信连接暂时中断，后台处理进程会自动重连；网页仍可正常使用。',
        danger: false,
      };
    case 'AUTH_FAILED':
      return {
        description: '请立即轮换或核对机器人凭据，更新受限环境中的凭据，并重启后台处理进程。',
        danger: true,
      };
    case 'CONNECTION_CONFLICT':
      return {
        description: '同一机器人被另一条长连接占用。请确认只运行一个后台处理进程，并排查其他连接者。',
        danger: true,
      };
    case 'NOT_CONFIGURED':
      return {
        description: '后台处理进程尚未获得完整的机器人凭据，当前不能绑定或真实推送。',
        danger: true,
      };
    default:
      return {
        description: '未读到后台处理进程的连接心跳，请检查后台处理进程是否运行及版本是否一致。',
        danger: true,
      };
  }
}

/** 群里实际看到的内容，用来逐条对照同一时间、同一事件的消息。 */
function MessageSummaryCell({ log }: { log: { messageContent: string; orderNo: string | null } }) {
  return (
    <td className="min-w-48 max-w-xs px-3 py-2 text-xs admin-wrap-anywhere">
      {notificationMessageSummary(log)}
    </td>
  );
}

function RegistryBadge({ definition }: { definition: StatusDefinition }) {
  return (
    <StatusBadge tone={definition.tone} dot={definition.dot}>
      {definition.label}
    </StatusBadge>
  );
}

function NotificationStatusBadge({
  status,
}: {
  status: NotificationStatus;
}) {
  return <RegistryBadge definition={NOTIFICATION_STATUS_REGISTRY[status]} />;
}

function BackgroundJobStatusBadge({
  status,
  hasDurableJob,
}: {
  status: BackgroundJobStatus | null;
  hasDurableJob: boolean;
}) {
  if (!hasDurableJob) {
    return <StatusBadge tone="neutral">不可重发</StatusBadge>;
  }
  if (!status) {
    return <StatusBadge tone="danger">记录缺失</StatusBadge>;
  }
  const definition = BACKGROUND_JOB_STATUS_REGISTRY[status];
  return (
    <StatusBadge tone={definition.tone} dot={definition.dot}>
      {definition.label}
    </StatusBadge>
  );
}

function firstLine(s: string): string {
  const line = s.split('\n')[0] ?? '';
  return line.length > 60 ? `${line.slice(0, 60)}…` : line;
}

function notificationRouteLabel(eventType: string, legacyCount: number): string {
  const role = managementNotificationRoleForEvent(eventType);
  if (role === 'factoryConfirmer') return '工厂确认人';
  if (role === 'owner') return '老板';
  return `${legacyCount} 个群`;
}
