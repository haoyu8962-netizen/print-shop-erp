'use client';

import { useState } from 'react';

/** 提交失败时保留确认框中的理由，重新打开可直接修改；提交成功后清空。结果传给 `ConfirmActionController`。 */
export function useKeptReason(state: { status: string } | null) {
  const [reason, setReason] = useState('');
  const [seenState, setSeenState] = useState(state);
  if (state !== seenState) {
    setSeenState(state);
    if (state?.status === 'success') setReason('');
  }
  return { reason, onReasonChange: setReason };
}
