export type ReferenceImpactItem = {
  key: string;
  label: string;
  count: number;
  unit: string;
};

export function ReferenceImpactSummary({
  items,
  variant = 'full',
}: {
  items: readonly ReferenceImpactItem[];
  variant?: 'full' | 'compact';
}) {
  if (variant === 'compact') {
    const used = items.filter((item) => item.count > 0);
    if (used.length === 0) {
      return <span className="text-muted-foreground">未被引用</span>;
    }
    return (
      <ul
        aria-label="引用情况"
        className="space-y-0.5 text-xs text-muted-foreground"
      >
        {used.map((item) => (
          <li key={item.key}>
            {item.label}{' '}
            <span className="font-sans tabular-nums text-foreground">
              {item.count}
            </span>{' '}
            {item.unit}
          </li>
        ))}
      </ul>
    );
  }

  return (
    <dl className="grid gap-x-6 gap-y-3 text-sm sm:grid-cols-3">
      {items.map((item) => (
        <div key={item.key}>
          <dt className="text-muted-foreground">{item.label}</dt>
          <dd className="mt-0.5 font-sans font-medium tabular-nums">
            {item.count} {item.unit}
          </dd>
        </div>
      ))}
    </dl>
  );
}
