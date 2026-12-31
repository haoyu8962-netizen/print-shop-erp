// 物料目录：纸张、烫金纸等建单用到的物料资料。对外通过 lib/auth/schemas.ts 统一导出。
import { z } from 'zod';
import { MAX_MATERIAL_NAME_LENGTH } from '@/lib/order/limits';
import { MaterialCategory } from '../../../generated/prisma/enums';
import { productTextFieldOptional } from './shared';

const materialCodeField = z
  .string()
  .trim()
  .min(1, '请填写物料编码')
  .max(32, '物料编码过长（最多 32 个字符）')
  .regex(/^[A-Za-z0-9_-]+$/, '物料编码只能包含英文字母、数字、下划线、短横线');

const optionalMaterialCodeField = z
  .preprocess(
    (value) => (value === null || value === undefined ? '' : value),
    z.union([z.literal(''), materialCodeField]),
  )
  .transform((value) => (value === '' ? null : value));

const materialNameField = z
  .string()
  .trim()
  .min(1, '请填写物料名称')
  .max(MAX_MATERIAL_NAME_LENGTH, `物料名称过长（最多 ${MAX_MATERIAL_NAME_LENGTH} 个字符）`);

const materialUnitField = z
  .string()
  .trim()
  .min(1, '请填写单位')
  .max(16, '单位过长（最多 16 个字符）');

const materialSchemaFields = {
  name: materialNameField,
  category: z.nativeEnum(MaterialCategory, {
    error: '请选择有效的物料分类',
  }),
  specification: productTextFieldOptional('规格', 64),
  unit: materialUnitField,
} as const;

export const createMaterialSchema = z.object({
  ...materialSchemaFields,
  code: optionalMaterialCodeField,
});

export const updateMaterialSchema = z.object({
  ...materialSchemaFields,
  code: materialCodeField,
});
