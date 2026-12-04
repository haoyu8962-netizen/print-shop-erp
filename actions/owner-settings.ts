'use server';

import { isDeepStrictEqual } from 'node:util';
import { requirePermission } from '@/lib/auth/permissions';
import { revalidatePaths } from '@/lib/admin/action-helpers';
import {
  SETTING_KEYS,
  SettingValidationError,
  normalizeSettingForCompare,
  parseSettingInput,
  updateSettings,
  type AllSettings,
} from '@/lib/settings';
import type { SettingsFormDraft, SettingsMutationResult } from './owner-settings.types';

export async function updateSettingsAction(
  _prev: SettingsMutationResult | null,
  formData: FormData,
): Promise<SettingsMutationResult> {
  const actor = await requirePermission('setting:manage');

  const fieldErrors: Record<string, string[]> = {};
  // 逐项解析：mapped type 在写入侧会把目标类型收敛成各项 value 类型的交集，
  // 这里用宽松容器收集、末尾一次断言（和 lib/settings/index.ts 的
  // getAllSettings 同样的取舍）。
  const values: Record<string, unknown> = {};
  const originals: Record<string, unknown> = {};
  const draft: SettingsFormDraft = { attempted: {}, originals: {} };

  for (const key of SETTING_KEYS) {
    const originalRaw = formData.get(`original.${key}`);
    if (typeof originalRaw === 'string') draft.originals[key] = originalRaw;
    let raw: FormDataEntryValue | null;
    if (key === 'management_notification_routing') {
      const factoryEnabled = formData.get(
        `${key}.factoryConfirmer.enabled`,
      );
      const ownerEnabled = formData.get(`${key}.owner.enabled`);
      if (
        typeof factoryEnabled !== 'string' ||
        typeof ownerEnabled !== 'string'
      ) {
        fieldErrors[key] = ['表单字段缺失，请刷新后重试'];
        continue;
      }
      if (
        !['true', 'false'].includes(factoryEnabled) ||
        !['true', 'false'].includes(ownerEnabled)
      ) {
        fieldErrors[key] = ['角色开关必须选择开启或关闭'];
        continue;
      }
      raw = JSON.stringify({
        factoryConfirmer: {
          enabled: factoryEnabled === 'true',
          channelIds: formData
            .getAll(`${key}.factoryConfirmer.channelIds`)
            .filter((value): value is string => typeof value === 'string'),
        },
        owner: {
          enabled: ownerEnabled === 'true',
          channelIds: formData
            .getAll(`${key}.owner.channelIds`)
            .filter((value): value is string => typeof value === 'string'),
        },
      });
    } else {
      raw = formData.get(key);
    }
    if (typeof raw !== 'string') {
      // 表单少字段只可能是前端被改过或请求被截断，不要当成「用户没填」
      // 而写入默认值——那会静默改掉一项业主没碰过的配置。
      fieldErrors[key] = ['表单字段缺失，请刷新后重试'];
      continue;
    }
    draft.attempted[key] = raw;
    const parsed = parseSettingInput(key, raw);
    if (!parsed.ok) {
      fieldErrors[key] = [parsed.message];
      continue;
    }
    const original = typeof originalRaw === 'string' && parseSettingInput(key, originalRaw);
    if (!original || !original.ok) {
      fieldErrors[key] = ['设置页面已更新，请刷新后重试'];
    } else if (!isDeepStrictEqual(normalizeSettingForCompare(key, original.value), normalizeSettingForCompare(key, parsed.value))) {
      values[key] = parsed.value;
      originals[key] = original.value;
    }
  }

  if (Object.keys(fieldErrors).length > 0) {
    return { status: 'invalid', fieldErrors, draft };
  }

  try {
    await updateSettings(values as Partial<AllSettings>, actor, originals as Partial<AllSettings>);
  } catch (err) {
    if (err instanceof SettingValidationError) {
      return { status: 'invalid', fieldErrors: { [err.key]: [err.message] }, draft };
    }
    throw err;
  }

  // 设置页自己要显示新值；/owner 是超期外协阈值的消费方，阈值改了看板
  // 必须跟着变。打印视图是每次请求现读的，不需要失效。
  revalidatePaths(['/owner/settings', '/owner', '/worker/tasks']);
  return { status: 'success', message: '设置已保存' };
}
