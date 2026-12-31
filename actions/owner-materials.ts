'use server';

import { redirect } from 'next/navigation';
import { appendReceipt } from '@/lib/admin/receipt';
import { MaterialCategory } from '../generated/prisma/enums';
import {
  getFormString,
  getFormStringOr,
  invalidFromIssues,
  mapInvariantError,
  mapPrismaUniqueViolation,
  revalidatePaths,
  type UniqueViolationMapping,
} from '@/lib/admin/action-helpers';
import { requirePermission } from '@/lib/auth/permissions';
import { createMaterialSchema, updateMaterialSchema } from '@/lib/auth/schemas';
import {
  createMaterial,
  getMaterialSummary,
  MaterialInvariantError,
  MaterialNameConflictError,
  MaterialUnitChangeError,
  setMaterialActive,
  setPaperOutOfStock,
  updateMaterial,
} from '@/lib/material';
import { ACTIVE_PAPER_NAME_UNIQUE_TARGETS } from '@/lib/material-paper-identity';
import type { MaterialMutationResult } from './owner-materials.types';
import { RULE_CENTER_HREFS } from '@/lib/navigation/rule-center';

const MATERIAL_CODE_UNIQUE_SYNONYMS: readonly string[] = [
  'code',
  'Material_code_key',
];
const MATERIAL_UNIQUE_VIOLATIONS: readonly UniqueViolationMapping[] = [
  {
    field: 'code',
    targets: MATERIAL_CODE_UNIQUE_SYNONYMS,
    message: '该物料编码已被占用',
  },
  {
    field: 'name',
    targets: ACTIVE_PAPER_NAME_UNIQUE_TARGETS,
    message: '已存在同名的启用纸张，请使用唯一名称或先停用旧记录',
  },
];

function mapUniqueViolation(err: unknown): ReturnType<typeof mapPrismaUniqueViolation> {
  if (err instanceof MaterialNameConflictError) {
    return { status: 'invalid', fieldErrors: { name: [err.message] } };
  }
  return mapPrismaUniqueViolation(err, MATERIAL_UNIQUE_VIOLATIONS);
}

function normalizeMaterialFormInput(
  formData: FormData,
  fixedCategory?: MaterialCategory,
) {
  return {
    code: getFormString(formData, 'code'),
    name: getFormString(formData, 'name'),
    category: fixedCategory ?? getFormString(formData, 'category'),
    specification: getFormStringOr(formData, 'specification', ''),
    unit: getFormString(formData, 'unit'),
  };
}

/** 物料页只新建纸张以外的物料；纸张在规则配置中心新建。 */
export async function createNonPaperMaterialAction(
  _prev: MaterialMutationResult | null,
  formData: FormData,
): Promise<MaterialMutationResult> {
  await requirePermission('material:manage');

  const parsed = createMaterialSchema.safeParse(
    normalizeMaterialFormInput(formData),
  );
  if (!parsed.success) {
    return invalidFromIssues(parsed.error.issues);
  }
  if (parsed.data.category === MaterialCategory.PAPER) {
    return {
      status: 'invalid',
      fieldErrors: {
        category: ['纸张请在规则配置中心统一维护'],
      },
    };
  }

  let createdId: string;
  try {
    const created = await createMaterial(parsed.data);
    createdId = created.id;
  } catch (err) {
    const unique = mapUniqueViolation(err);
    if (unique) return unique;
    const invariant = mapInvariantError(err, MaterialInvariantError);
    if (invariant) return invariant;
    throw err;
  }

  revalidateMaterialPaths(createdId);
  redirect(appendReceipt(`/owner/materials/${createdId}`, { created: '1' }));
}

// 签名适配层：权限闸口在 updateMaterialWithScope 的 requirePermission。
export async function updateMaterialAction(
  id: string,
  _prev: MaterialMutationResult | null,
  formData: FormData,
): Promise<MaterialMutationResult> {
  return updateMaterialWithScope(id, formData);
}

// 签名适配层：权限闸口在 updateMaterialWithScope 的 requirePermission。
export async function updatePaperAction(
  id: string,
  _prev: MaterialMutationResult | null,
  formData: FormData,
): Promise<MaterialMutationResult> {
  return updateMaterialWithScope(id, formData, MaterialCategory.PAPER);
}

async function updateMaterialWithScope(
  id: string,
  formData: FormData,
  fixedCategory?: MaterialCategory,
): Promise<MaterialMutationResult> {
  await requirePermission('material:manage');

  if (fixedCategory) {
    const existing = await getMaterialSummary(id);
    if (!existing || existing.category !== fixedCategory) {
      return { status: 'error', message: '目标纸张不存在或不属于纸张分类' };
    }
  }

  const parsed = updateMaterialSchema.safeParse(
    normalizeMaterialFormInput(formData, fixedCategory),
  );
  if (!parsed.success) {
    return invalidFromIssues(parsed.error.issues);
  }

  try {
    await updateMaterial(id, parsed.data);
  } catch (err) {
    const unique = mapUniqueViolation(err);
    if (unique) return unique;
    if (err instanceof MaterialUnitChangeError) {
      return {
        status: 'invalid',
        fieldErrors: { unit: [err.message] },
      };
    }
    const invariant = mapInvariantError(err, MaterialInvariantError);
    if (invariant) return invariant;
    throw err;
  }

  revalidateMaterialPaths(id);
  return { status: 'success' };
}

export async function setMaterialActiveAction(
  id: string,
  isActive: boolean,
): Promise<MaterialMutationResult> {
  await requirePermission('material:manage');
  return applyMaterialActive(id, isActive);
}

/** 启用和停用按钮没有输入框，重名也按整体错误返回。 */
async function applyMaterialActive(id: string, isActive: boolean): Promise<MaterialMutationResult> {
  try {
    await setMaterialActive(id, isActive);
  } catch (err) {
    const invariant = mapInvariantError(err, MaterialInvariantError);
    if (invariant) return invariant;
    const unique = mapUniqueViolation(err);
    if (unique) return { status: 'error', message: Object.values(unique.fieldErrors).flat().join('；') };
    throw err;
  }

  revalidateMaterialPaths(id);
  return { status: 'success' };
}

export async function setPaperActiveAction(
  id: string,
  isActive: boolean,
): Promise<MaterialMutationResult> {
  await requirePermission('material:manage');
  const existing = await getMaterialSummary(id);
  if (!existing || existing.category !== MaterialCategory.PAPER) {
    return { status: 'error', message: '目标纸张不存在或不属于纸张分类' };
  }
  return applyMaterialActive(id, isActive);
}

/** 纸张缺货开关。`outOfStock` 由页面按当前状态绑定，表单本身没有输入项。 */
export async function setPaperOutOfStockAction(
  id: string,
  outOfStock: boolean,
): Promise<MaterialMutationResult> {
  await requirePermission('material:manage');
  try {
    await setPaperOutOfStock(id, outOfStock);
  } catch (err) {
    const invariant = mapInvariantError(err, MaterialInvariantError);
    if (invariant) return invariant;
    throw err;
  }

  revalidateMaterialPaths(id);
  return {
    status: 'success',
    message: outOfStock ? '纸张已标记为缺货' : '纸张已恢复供应',
  };
}

/** 物料资料会出现在物料页、纸张页、销售工作台和建单页。 */
function revalidateMaterialPaths(id: string) {
  revalidatePaths([
    '/owner/materials',
    `/owner/materials/${id}`,
    RULE_CENTER_HREFS.papers,
    `${RULE_CENTER_HREFS.papers}/${id}`,
    '/workbench',
    '/orders/new',
  ]);
}
