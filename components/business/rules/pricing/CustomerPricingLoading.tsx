import { SectionLoading } from '@/components/ui-business';
import { Skeleton } from '@/components/ui/skeleton';

export default function CustomerPricingLoading() {
  return (
    <SectionLoading label="客户计价规则">
      <div className="min-w-0 space-y-6">
        <Skeleton className="h-8 w-52 max-w-full motion-reduce:animate-none" />
        <Skeleton className="h-96 rounded-xl motion-reduce:animate-none" />
      </div>
    </SectionLoading>
  );
}
