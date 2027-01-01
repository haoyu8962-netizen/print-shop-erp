'use server';

import { revalidatePath } from 'next/cache';
import { requirePermission } from '@/lib/auth/permissions';
import { createOrderCostEntrySchema } from '@/lib/auth/schemas';
import { addOrderCostEntry, BillError } from '@/lib/bill';
import type { OrderCostMutationResult } from './bill.types';
import { collectFieldErrorsDeep } from '@/lib/admin/action-helpers';

function mapBillError(
  err: unknown,
): { status: 'error'; message: string } | null {
  if (err instanceof BillError) {
    return { status: 'error', message: err.message };
  }
  return null;
}

export async function createOrderCostEntryAction(
  _prev: OrderCostMutationResult | null,
  formData: FormData,
): Promise<OrderCostMutationResult> {
  const actor = await requirePermission('bill:manage');
  const parsed = createOrderCostEntrySchema.safeParse({
    idempotencyKey: formData.get('idempotencyKey'),
    orderId: formData.get('orderId'),
    category: formData.get('category'),
    description: formData.get('description'),
    quantity: formData.get('quantity'),
    unit: formData.get('unit'),
    unitPrice: formData.get('unitPrice'),
    amount: formData.get('amount'),
    remark: formData.get('remark'),
  });
  if (!parsed.success) {
    return {
      status: 'invalid',
      fieldErrors: collectFieldErrorsDeep(parsed.error.issues),
    };
  }
  try {
    const entry = await addOrderCostEntry(parsed.data, actor);
    revalidatePath(`/orders/${parsed.data.orderId}`);
    revalidatePath('/owner/bills');
    return { status: 'success', costEntryId: entry.id };
  } catch (error) {
    const mapped = mapBillError(error);
    if (mapped) return mapped;
    throw error;
  }
}
