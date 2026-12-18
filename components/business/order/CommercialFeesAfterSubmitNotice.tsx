/** 未提交草稿还没有报价，整单费用和制版明细在提交后才能保存。 */
export function CommercialFeesAfterSubmitNotice() {
  return (
    <p className="rounded-lg border bg-muted/40 p-3 text-sm text-muted-foreground">
      工单提交后才能添加整单费用和制版明细。
    </p>
  );
}
