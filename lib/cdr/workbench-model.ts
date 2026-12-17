import { z } from 'zod';
import { cdrWorkbenchScopeSchema } from '../auth/schemas/cdr-workbench';

export const CDR_WORKBENCH_PAGE_SIZE = 100;
export { cdrWorkbenchFilterSchema, cdrWorkbenchScopeSchema, cdrSelectionSchema } from '../auth/schemas/cdr-workbench';
export type { CdrWorkbenchFilter, CdrWorkbenchScope } from '../auth/schemas/cdr-workbench';
export const cdrManifestSchema = z.object({
  version: z.literal(1),
  // 选择时的工单范围；2026-12-17 之前的清单没有记录，不按待生产复核。
  scope: cdrWorkbenchScopeSchema.optional(),
  orders: z.array(z.object({ id: z.string(), fingerprint: z.string() })),
  files: z.array(z.object({
    id: z.string(), orderNo: z.string(), fileName: z.string(), fileUrl: z.string(),
    folders: z.array(z.string()).length(3),
  })),
});
export type CdrManifest = z.infer<typeof cdrManifestSchema>;
export type CdrWorkbenchOrder = {
  id: string; orderNo: string; name: string; salesId: string; salesLabel: string;
  submittedAt: string; status: string; fileCount: number; version: string;
  issue: string | null; packageState: 'new' | 'updated' | 'unchanged' | 'unknown';
};
