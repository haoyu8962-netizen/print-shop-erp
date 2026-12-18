import type { ComponentProps } from 'react';
import { ConfirmActionController, ConfirmActionDialog, PendingLink } from '@/components/ui-business';
import { Button } from '@/components/ui/button';
import type { OrderCreatedEntry } from './order-creation-editor';

/** 待建工单已保存或完成后的结果；本机还留着草稿时，由使用者决定另建还是清除。 */
export function OrderCreationResult({ created, done, localDraft, href, pending, onNavigate, onCreateFromDraft, onClearDraft }: {
  created: OrderCreatedEntry;
  done: boolean;
  localDraft: boolean;
  href: string;
  pending: boolean;
  onNavigate: ComponentProps<typeof PendingLink>['onNavigate'];
  onCreateFromDraft: () => void;
  onClearDraft: () => void;
}) {
  return <section className="space-y-3 rounded-xl border bg-card p-5" role="status">
    <h2 className="text-lg font-semibold">{done ? '工单已创建' : '工单已保存，请继续完善'}</h2>
    <p>{created.orderNo}</p>
    {!done ? <p className="text-sm text-muted-foreground">请到工单详情核对文件、费用和提交状态，继续处理已有工单。</p> : null}
    <PendingLink className="inline-flex min-h-11 items-center underline" href={href} pending={pending} onNavigate={onNavigate}>查看工单{created.intent === 'fees' ? '并编辑收费' : ''}</PendingLink>
    {localDraft ? <div className="space-y-3 border-t pt-3">
      <p className="text-sm text-muted-foreground">上次建单没有收到结果，这张工单其实已经保存。本机还留着当时填写的内容，再次建单会多出一张工单。</p>
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" className="min-h-11" disabled={pending} onClick={onCreateFromDraft}>用本机草稿另建工单</Button>
        <ConfirmActionController level="L2" disabled={pending} onConfirm={onClearDraft}
          trigger={<Button type="button" variant="outline" className="min-h-11" disabled={pending}>清除本机草稿</Button>}>
          <ConfirmActionDialog action="清除本机草稿" changes={[]} confirmText="清除本机草稿" danger
            consequences={[`工单 ${created.orderNo} 保持不变。`, '保存工单之后在本机修改、还没有存到工单里的内容将丢失。']} />
        </ConfirmActionController>
      </div>
    </div> : null}
  </section>;
}
