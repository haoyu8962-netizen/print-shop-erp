import { z } from 'zod';
import { isOrderSubmissionId, sanitizeOrderItemDraft } from '@/components/business/order/order-form-local-draft';
import { EMPTY_SAMPLE_FORM, type SampleOrderContext, type SampleOrderFormState, type SavedSampleDraft } from '@/components/business/order/sample-order-types';
import { createOrderSchema, type CreateOrderInput } from '@/lib/auth/schemas';

/** 缓存中无法恢复的部分：整份内容，或只有打样款式。 */
export type SampleDraftLoss = 'all' | 'item';

type RestoredSampleDraft = {
  purpose: 'SAMPLE_SHIPMENT' | 'PROOF';
  form: SampleOrderFormState;
  context: SampleOrderContext | null;
  item: CreateOrderInput['items'][number] | null;
  draft: SavedSampleDraft | null;
  submissionId: string | null;
  loss: 'item' | null;
};

const contextFields = {
  customName: createOrderSchema.shape.customName,
  packageRequirement: createOrderSchema.shape.packageRequirement,
  externalSalesUserId: createOrderSchema.shape.externalSalesUserId,
  promisedDate: createOrderSchema.shape.promisedDate,
  isUrgent: createOrderSchema.shape.isUrgent,
  expressCode: createOrderSchema.shape.expressCode,
};
const contextSchema = z.object(contextFields);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function isSampleForm(value: unknown): value is SampleOrderFormState {
  return isRecord(value) && Object.entries(EMPTY_SAMPLE_FORM).every(([key, blank]) => typeof value[key] === typeof blank);
}

/** 逐项恢复，某一项不合格时只丢下这一项，不连带丢失关联的外部销售等内容。 */
function restoreContext(value: unknown): SampleOrderContext | null {
  if (!isRecord(value)) return null;
  const accepted = Object.entries(contextFields).filter(([key, field]) => field.safeParse(value[key]).success)
    .map(([key]) => [key, value[key]]);
  const restored = contextSchema.safeParse({ isUrgent: false, promisedDate: null, expressCode: null, packageRequirement: null,
    ...Object.fromEntries(accepted) });
  return restored.success ? restored.data : null;
}

function restoreSavedOrder(value: unknown): SavedSampleDraft | null {
  if (!isRecord(value) || typeof value.orderId !== 'string' || !Array.isArray(value.itemIds)) return null;
  const itemIds = value.itemIds.filter((id): id is string => typeof id === 'string');
  return itemIds.length === value.itemIds.length ? { orderId: value.orderId, itemIds } : null;
}

/**
 * 读取本机缓存的寄样或打样内容。没填完的款式原样恢复，核对费用和保存时再检查是否完整；
 * 整份内容无法识别时返回 null，只有款式无法识别时保留其他内容并在 loss 中说明。
 */
export function parseSampleDraft(raw: string): RestoredSampleDraft | null {
  let saved: unknown;
  try {
    saved = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isRecord(saved) || (saved.purpose !== 'PROOF' && saved.purpose !== 'SAMPLE_SHIPMENT') || !isSampleForm(saved.form)) return null;
  const draft = restoreSavedOrder(saved.draft);
  const item = saved.purpose === 'PROOF' ? sanitizeOrderItemDraft(saved.item, true) : null;
  return {
    purpose: saved.purpose,
    form: saved.form,
    context: restoreContext(saved.context),
    item: item && isRecord(saved.item) ? { ...saved.item, ...item } as RestoredSampleDraft['item'] : null,
    draft,
    submissionId: isOrderSubmissionId(saved.submissionId) ? saved.submissionId : null,
    loss: saved.purpose === 'PROOF' && !item && !draft ? 'item' : null,
  };
}
