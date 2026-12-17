import type { CreateOrderInput } from '@/lib/auth/schemas';

export type SampleOrderFormState = {
  name: string;
  quantity: string;
  receiverName: string;
  receiverPhone: string;
  receiverAddress: string;
  province: string;
  packing: string;
  collect: boolean;
  remark: string;
};
export const EMPTY_SAMPLE_FORM: SampleOrderFormState = {
  name: '',
  quantity: '1',
  receiverName: '',
  receiverPhone: '',
  receiverAddress: '',
  province: '',
  packing: '',
  collect: false,
  remark: '',
};
export type SampleOrderContext = Pick<CreateOrderInput, 'externalSalesUserId' | 'promisedDate' | 'isUrgent' | 'expressCode' | 'customName' | 'packageRequirement'>;

export type SavedSampleDraft = { orderId: string; itemIds: string[] };
