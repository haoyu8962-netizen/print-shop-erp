// 往来单位主数据：客户 / 供应商
// 由 lib/auth/schemas.ts 按域拆出（2026-09-14）；对外仍通过 lib/auth/schemas.ts 统一导出。
import { z } from 'zod';
import { PartyType } from '../../../generated/prisma/enums';
import { productTextFieldOptional } from './shared';

const partyCodeField = z
  .string()
  .trim()
  .min(1, '请填写客户/供应商编码')
  .max(32, '编码过长（最多 32 个字符）')
  .regex(/^[A-Za-z0-9_-]+$/, '编码只能包含英文字母、数字、下划线、短横线');

const optionalPartyCodeField = z
  .preprocess(
    (value) => (value === null || value === undefined ? '' : value),
    z.union([z.literal(''), partyCodeField]),
  )
  .transform((value) => (value === '' ? null : value));

/** 客户/供应商名称上限；按名称筛选的入口（如经营分析的供应商全称）共用同一上限。 */
export const PARTY_NAME_MAX = 128;

const partyNameField = z
  .string()
  .trim()
  .min(1, '请填写客户/供应商名称')
  .max(PARTY_NAME_MAX, `名称过长（最多 ${PARTY_NAME_MAX} 个字符）`);

const CONTACT_NAME_MAX = 64;

const partySchemaFields = {
  type: z.nativeEnum(PartyType),
  name: partyNameField,
  shortName: productTextFieldOptional('简称', 64),
  // 长度上限在 checkPrimaryContactName 里按名称判断：早先留空联系人时名称会被写作联系人，原样保存要能通过。
  primaryContactName: productTextFieldOptional('默认联系人', 128),
  primaryContactPhone: productTextFieldOptional('默认联系电话', 32),
  primaryContactWechat: productTextFieldOptional('默认微信', 64),
  defaultReceiverName: productTextFieldOptional('默认收货人', 64),
  defaultReceiverPhone: productTextFieldOptional('默认收货电话', 32),
  defaultProvince: productTextFieldOptional('省份', 32),
  defaultCity: productTextFieldOptional('城市', 32),
  defaultDistrict: productTextFieldOptional('区县', 32),
  defaultAddressDetail: productTextFieldOptional('详细地址', 256),
} as const;

export function addressNeedsDetail(data: {
  defaultReceiverName?: string | null; defaultReceiverPhone?: string | null;
  defaultProvince?: string | null; defaultCity?: string | null; defaultDistrict?: string | null;
  defaultAddressDetail?: string | null;
}) {
  return !data.defaultAddressDetail?.trim() && [data.defaultReceiverName, data.defaultReceiverPhone,
    data.defaultProvince, data.defaultCity, data.defaultDistrict].some((value) => value?.trim());
}

const completeAddress = (data: Parameters<typeof addressNeedsDetail>[0]) => !addressNeedsDetail(data);
const addressIssue = { path: ['defaultAddressDetail'], message: '请补全详细地址，或清空全部收货资料' };

type ContactNameInput = {
  name: string;
  primaryContactName: string | null;
  primaryContactPhone: string | null;
  primaryContactWechat: string | null;
};

/** 联系人最多 64 字；留空且填了电话或微信时会用名称作联系人，名称超过 64 字就要求另填。 */
function checkPrimaryContactName(data: ContactNameInput, ctx: z.RefinementCtx) {
  const contact = data.primaryContactName;
  if (contact && contact.length > CONTACT_NAME_MAX && contact !== data.name) {
    ctx.addIssue({
      code: 'custom',
      path: ['primaryContactName'],
      message: `默认联系人过长（最多 ${CONTACT_NAME_MAX} 个字符）`,
    });
  }
  if (!contact && (data.primaryContactPhone || data.primaryContactWechat) && data.name.length > CONTACT_NAME_MAX) {
    ctx.addIssue({
      code: 'custom',
      path: ['primaryContactName'],
      message: `名称超过 ${CONTACT_NAME_MAX} 个字，不能作为联系人，请填写联系人`,
    });
  }
}

export const createPartySchema = z.object({
  ...partySchemaFields,
  code: optionalPartyCodeField,
}).refine(completeAddress, addressIssue).superRefine(checkPrimaryContactName);

export type CreatePartyInput = z.infer<typeof createPartySchema>;

export const updatePartySchema = z.object({
  ...partySchemaFields,
  code: partyCodeField,
}).refine(completeAddress, addressIssue).superRefine(checkPrimaryContactName);

export type UpdatePartyInput = z.infer<typeof updatePartySchema>;
