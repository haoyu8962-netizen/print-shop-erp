'use client';

import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Checkbox } from '@/components/ui/checkbox';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { DisabledReason, useRecoverableActionState, toStatusError, reloginLink } from '@/components/ui-business';
import { updateSettingsAction } from '@/actions/owner-settings';
import type { SettingsMutationResult } from '@/actions/owner-settings.types';
import {
  SETTING_KEYS,
  SETTING_METADATA,
  type SettingKey,
} from '@/lib/settings/metadata';
import {
  notificationChannelSelectionIssueMessage,
  type NotificationChannelSelectionIssue,
} from '@/lib/notification/channel-selection';
import { NativeSelect } from '@/components/ui/native-select';

type Props = {
  // 由 Server Component 读好当前值传进来（页面层不直连 Prisma 之外的东西，
  // 这里只负责渲染）。key → 输入框里该显示的字符串。
  initialValues: Record<SettingKey, string>;
  notificationChannels?: readonly {
    id: string;
    channelKey: string;
    channelName: string;
    isActive: boolean;
    selectionIssue: NotificationChannelSelectionIssue | null;
  }[];
};

/** 只有开、关两种值的设置放在最后，分两列排。 */
const SWITCH_KEYS = SETTING_KEYS.filter((key) => SETTING_METADATA[key].field.kind === 'boolean');

export function SettingsForm({
  initialValues,
  notificationChannels = [],
}: Props) {
  // 表单直接提交到 Server Action，服务端返回校验结果及本次填写的内容。
  const [state, formAction, pending] = useRecoverableActionState<
    SettingsMutationResult,
    FormData
  >(updateSettingsAction, toStatusError);
  // 控件以上次校验未通过时填写的内容为初值；之后提交失败也沿用，避免控件重建后丢失修改。
  const [draft, setDraft] = useState<Extract<SettingsMutationResult, { status: 'invalid' }>['draft']>();
  const [seenState, setSeenState] = useState(state);
  if (state !== seenState) {
    setSeenState(state);
    if (state?.status !== 'error') setDraft(state?.status === 'invalid' ? state.draft : undefined);
  }
  const renderField = (key: SettingKey) => {
    const value = draft?.attempted[key] ?? initialValues[key];
    return <SettingField
      key={`${key}:${value}`}
      settingKey={key}
      defaultValue={value}
      errors={fieldErrors(state, key)}
      notificationChannels={notificationChannels}
    />;
  };

  return (
    <form action={formAction} onReset={(event) => { if (state?.status !== 'success') event.preventDefault(); }} aria-busy={pending}>
      {SETTING_KEYS.map((key) => <input key={key} type="hidden" name={`original.${key}`} value={draft ? draft.originals[key] ?? '' : initialValues[key]} />)}
      <fieldset disabled={pending} className="min-w-0 space-y-6 border-0 p-0">
        <div className="space-y-5 rounded-xl border bg-card p-6 shadow-sm">
          {SETTING_KEYS.filter((key) => !SWITCH_KEYS.includes(key)).map(renderField)}
          <div className="grid gap-x-8 gap-y-5 border-t pt-5 sm:grid-cols-2">
            {SWITCH_KEYS.map(renderField)}
          </div>
        </div>

        {state?.status === 'error' ? (
          <p role="alert" className="text-sm text-destructive">
            {state.message}{reloginLink(state.message)}
          </p>
        ) : null}

        {state?.status === 'success' ? (
          <p role="status" className="text-sm text-success-foreground">
            {state.message ?? '设置已保存'}
          </p>
        ) : null}

        <Button type="submit" disabled={pending}>
          {pending ? '正在保存…' : '保存设置'}
        </Button>
      </fieldset>
    </form>
  );
}

function SettingField({
  settingKey,
  defaultValue,
  errors,
  notificationChannels,
}: {
  settingKey: SettingKey;
  defaultValue: string;
  errors: string[];
  notificationChannels: NonNullable<Props['notificationChannels']>;
}) {
  const definition = SETTING_METADATA[settingKey];
  const { field } = definition;
  const hasError = errors.length > 0;
  const errorId = `${settingKey}-error`;
  const helpId = `${settingKey}-help`;

  if (field.kind === 'management-notification-routing') {
    return (
      <ManagementNotificationRoutingField
        settingKey={settingKey}
        defaultValue={defaultValue}
        channels={notificationChannels}
        helpId={helpId}
        errorId={errorId}
        hasError={hasError}
        errors={errors}
      />
    );
  }

  return (
    <div className="grid gap-1.5">
      <Label htmlFor={settingKey} className="text-sm font-medium">
        {definition.label}
      </Label>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        {field.kind === 'boolean' ? (
          <NativeSelect
            className="w-auto"
            id={settingKey}
            name={settingKey}
            defaultValue={defaultValue}
            aria-invalid={hasError}
            aria-describedby={[hasError ? errorId : '', definition.help ? helpId : ''].filter(Boolean).join(' ') || undefined}
          >
            <option value="true">开启</option>
            <option value="false">关闭</option>
          </NativeSelect>
        ) : field.kind === 'int' ? (
          <Input
            id={settingKey}
            name={settingKey}
            defaultValue={defaultValue}
            aria-invalid={hasError}
            // 仅关联实际存在的说明，出错时先读错误。
            aria-describedby={[hasError ? errorId : '', definition.help ? helpId : ''].filter(Boolean).join(' ') || undefined}
            type="number"
            inputMode="numeric"
            min={field.min}
            max={field.max}
            step={1}
            className="max-w-32"
          />
        ) : (
          <Input
            id={settingKey}
            name={settingKey}
            defaultValue={defaultValue}
            aria-invalid={hasError}
            aria-describedby={[hasError ? errorId : '', definition.help ? helpId : ''].filter(Boolean).join(' ') || undefined}
            type="text"
            maxLength={field.maxLength}
            className="max-w-md"
          />
        )}
        {field.kind === 'int' ? (
          <span className="text-sm text-muted-foreground">{field.unit}</span>
        ) : null}
        {definition.help ? <p id={helpId} className="text-xs text-muted-foreground">
          {definition.help}
        </p> : null}
      </div>
      {hasError ? (
        // 逐字段错误不标 role="alert"：靠 aria-describedby 与控件关联，
        // 聚焦时读屏器自然读出来，不抢播报。与 EditOrderForm 一致。
        <p id={errorId} className="text-xs text-destructive">
          {errors[0]}
        </p>
      ) : null}
    </div>
  );
}

type RoutingValue = {
  factoryConfirmer: { enabled: boolean; channelIds: string[] };
  owner: { enabled: boolean; channelIds: string[] };
};

const EMPTY_ROUTING: RoutingValue = {
  factoryConfirmer: { enabled: false, channelIds: [] },
  owner: { enabled: false, channelIds: [] },
};

function parseRoutingValue(raw: string): RoutingValue {
  try {
    const value = JSON.parse(raw) as Partial<RoutingValue>;
    if (
      typeof value.factoryConfirmer?.enabled !== 'boolean' ||
      !Array.isArray(value.factoryConfirmer.channelIds) ||
      typeof value.owner?.enabled !== 'boolean' ||
      !Array.isArray(value.owner.channelIds)
    ) {
      return EMPTY_ROUTING;
    }
    return {
      factoryConfirmer: {
        enabled: value.factoryConfirmer.enabled,
        channelIds: value.factoryConfirmer.channelIds.filter(
          (id): id is string => typeof id === 'string',
        ),
      },
      owner: {
        enabled: value.owner.enabled,
        channelIds: value.owner.channelIds.filter(
          (id): id is string => typeof id === 'string',
        ),
      },
    };
  } catch {
    return EMPTY_ROUTING;
  }
}

function ManagementNotificationRoutingField({
  settingKey,
  defaultValue,
  channels,
  helpId,
  errorId,
  hasError,
  errors,
}: {
  settingKey: SettingKey;
  defaultValue: string;
  channels: NonNullable<Props['notificationChannels']>;
  helpId: string;
  errorId: string;
  hasError: boolean;
  errors: string[];
}) {
  const definition = SETTING_METADATA[settingKey];
  const routing = parseRoutingValue(defaultValue);
  const roles = [
    {
      key: 'factoryConfirmer' as const,
      label: '工厂确认人',
      events: '新单提交、变更/取消申请',
    },
    {
      key: 'owner' as const,
      label: '老板',
      events: '报工进度异常、生产停滞、待确认积压',
    },
  ];

  const selectableChannels = (role: keyof RoutingValue) => channels.filter(
    (channel) => channel.selectionIssue !== 'LEGACY_TRANSPORT' || routing[role].channelIds.includes(channel.id),
  );
  // 两个角色都没有可选的群时，原因和处理办法只写一次。
  const noChannels = roles.every((role) => selectableChannels(role.key).length === 0);

  return (
    <div className="grid gap-3 border-t pt-5">
      <div className="text-sm font-medium">{definition.label}</div>
      {definition.help ? <p id={helpId} className="text-xs text-muted-foreground">
        {definition.help}
      </p> : null}
      <div
        className="grid gap-x-8 gap-y-5 lg:grid-cols-2"
        aria-invalid={hasError}
        aria-describedby={[hasError ? errorId : '', definition.help ? helpId : ''].filter(Boolean).join(' ') || undefined}
      >
        {roles.map((role) => {
          const current = routing[role.key];
          const selected = new Set(current.channelIds);
          const visibleChannels = selectableChannels(role.key);
          const prefix = `${settingKey}.${role.key}`;
          return (
            <section
              key={role.key}
              className="space-y-3"
              aria-label={`${role.label}通知路由`}
            >
              <div>
                <div className="text-sm font-medium">{role.label}</div>
                <p className="text-xs text-muted-foreground">
                  固定事件：{role.events}
                </p>
              </div>
              <div className="flex items-center gap-2">
                <Label htmlFor={`${prefix}.enabled`}>
                  角色开关
                </Label>
                <NativeSelect
                  className="w-auto"
                  id={`${prefix}.enabled`}
                  name={`${prefix}.enabled`}
                  defaultValue={String(current.enabled)}
                >
                  <option value="true">开启</option>
                  <option value="false">关闭</option>
                </NativeSelect>
              </div>
              {visibleChannels.length === 0 ? (
                noChannels ? null : <NoChannelsNote />
              ) : (
                <div
                  className="space-y-1"
                  role="group"
                  aria-label={`${role.label}接收群`}
                >
                  {visibleChannels.map((channel) => {
                    const isSelected = selected.has(channel.id);
                    const disabled =
                      channel.selectionIssue !== null && !isSelected;
                    const issueMessage = channel.selectionIssue
                      ? notificationChannelSelectionIssueMessage(
                          channel.selectionIssue,
                        )
                      : null;
                    const option = (
                      <label
                        className="flex min-h-11 cursor-pointer items-start gap-1 rounded-md pr-2 text-sm has-[[data-disabled]]:cursor-not-allowed has-[[data-disabled]]:text-muted-foreground"
                      >
                        <Checkbox
                          name={`${prefix}.channelIds`}
                          value={channel.id}
                          defaultChecked={isSelected}
                          disabled={disabled}
                          aria-label={`${role.label}：${channel.channelName}`}
                        />
                        <span className="admin-wrap-anywhere min-w-0 py-3">
                          {channel.channelName}
                          <span className="ml-1 font-mono text-xs text-muted-foreground">
                            {channel.channelKey}
                          </span>
                          {issueMessage ? (
                            <span className="ml-1 text-destructive">
                              （{issueMessage}
                              {isSelected ? '，请取消勾选或修复' : ''}）
                            </span>
                          ) : null}
                        </span>
                      </label>
                    );
                    return disabled ? (
                      <DisabledReason
                        key={channel.id}
                        cause="prerequisite"
                        reason={`${issueMessage ?? '该通知目标当前不可用'}，不可新绑`}
                        fixHref={`/owner/notifications/channels/${channel.id}`}
                        fixLabel="查看通知目标"
                        className="[&_[data-slot=disabled-reason-copy]]:text-xs"
                      >
                        {option}
                      </DisabledReason>
                    ) : (
                      <div key={channel.id}>{option}</div>
                    );
                  })}
                </div>
              )}
            </section>
          );
        })}
      </div>
      {noChannels ? <NoChannelsNote /> : null}
      {hasError ? (
        <p id={errorId} className="text-xs text-destructive">
          {errors[0]}
        </p>
      ) : null}
    </div>
  );
}

function NoChannelsNote() {
  return (
    <p className="text-xs text-muted-foreground">
      暂无企业微信群，请先到“推送配置”新建并验证群。
    </p>
  );
}

function fieldErrors(
  state: SettingsMutationResult | null,
  name: string,
): string[] {
  if (!state || state.status !== 'invalid') return [];
  return state.fieldErrors[name] ?? [];
}
