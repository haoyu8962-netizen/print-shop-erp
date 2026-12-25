import type { PieceworkSettlementStatus } from '@/generated/prisma/enums';
import { StatusBadge } from '@/components/ui-business';
import {
  PIECEWORK_SETTLEMENT_STATUS_REGISTRY,
  paymentStatusDefinition,
} from '@/lib/ui/status-registry';

export function PaymentStatusBadge({ isPaid }: { isPaid: boolean }) {
  const definition = paymentStatusDefinition(isPaid);
  return (
    <StatusBadge tone={definition.tone} dot={definition.dot}>
      {definition.label}
    </StatusBadge>
  );
}

export function PieceworkSettlementStatusBadge({ status }: { status: PieceworkSettlementStatus }) {
  const definition = PIECEWORK_SETTLEMENT_STATUS_REGISTRY[status];
  return <StatusBadge tone={definition.tone}>{definition.label}</StatusBadge>;
}
