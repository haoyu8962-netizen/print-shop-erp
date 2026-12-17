import type { SampleOrderFormState, SampleOrderContext, SavedSampleDraft } from './sample-order-types';
import type { CreateOrderInput } from '@/lib/auth/schemas';
import type { PendingDesignImage } from './pending-design-image';

export type SampleOrderEditorSnapshot = {
  persistedContent?: string | null;
  purpose: 'SAMPLE_SHIPMENT' | 'PROOF';
  item: CreateOrderInput['items'][number];
  form: SampleOrderFormState;
  context?: SampleOrderContext;
  draft: SavedSampleDraft | null;
  /** 样品自己的建单编号；还没请求过保存时为空。 */
  submissionId?: string | null;
};

export type OrderEditorSnapshot = {
  sample?: SampleOrderEditorSnapshot;
  values: CreateOrderInput;
  /** null 表示这份内容还没有写入本机草稿，重新打开后立即保存。 */
  persistedValues?: CreateOrderInput | null;
  files: PendingDesignImage[][];
};
export type OrderCreatedEntry = {
  orderId: string;
  orderNo: string;
  intent: 'draft' | 'submit' | 'fees';
};
export type OrderCreationEditor = {
  capture: () => OrderEditorSnapshot;
  canLeave: boolean;
  /** 删除本单的本机草稿并返回原文，供撤销移除时写回；已被其他标签页改动的不删。 */
  discardDraft: () => string | null;
};

export type OrderCreationLifecycle = {
  retainResult?: boolean;
  submissionId?: string;
  onCreated: (entry: OrderCreatedEntry) => void;
  onCompleted: (entry: OrderCreatedEntry) => void;
  /** 草稿与其他标签页冲突时，把本页内容换成新的建单编号另存。 */
  onSaveAsNew?: () => void;
  onBusyChange?: (busy: boolean) => void;
  /** 打样设计文件上传中（DesignUploadPanel）：页头返回随之锁定。须传稳定引用。 */
  onUploadingChange?: (uploading: boolean) => void;
};
