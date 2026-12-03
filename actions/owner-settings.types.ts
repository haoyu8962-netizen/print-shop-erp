import type { MutationResult } from '@/lib/admin/action-helpers';
import type { SettingKey } from '@/lib/settings/metadata';

// 'use server' 模块只能导出 async 函数，返回类型必须放这里（CLAUDE.md §15.3）。
export type SettingsFormDraft = {
  attempted: Partial<Record<SettingKey, string>>;
  originals: Partial<Record<SettingKey, string>>;
};

export type SettingsMutationResult =
  | Exclude<MutationResult, { status: 'invalid' }>
  | (Extract<MutationResult, { status: 'invalid' }> & { draft: SettingsFormDraft });
