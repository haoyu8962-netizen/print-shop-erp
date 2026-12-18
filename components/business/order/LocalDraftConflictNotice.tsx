import { ActionNotice } from '@/components/ui-business';
import { Button } from '@/components/ui/button';
import type { LocalDraftConflict } from './use-stored-order-draft';

/** 其他标签页改过同一份草稿：两份内容都还在，由使用者选择。 */
export function LocalDraftConflictNotice({ conflict, disabled, onLoadLatest, onSaveAsNew }: {
  conflict: LocalDraftConflict;
  disabled: boolean;
  onLoadLatest: () => void;
  onSaveAsNew?: () => void;
}) {
  const changed = conflict === 'changed';
  return <ActionNotice
    tone="error"
    title={changed ? '这份草稿已在其他标签页修改' : '这份草稿已在其他标签页保存为工单或移除'}
    description={changed
      ? '本页的修改还没有保存到本机。可以载入其他标签页保存的内容（本页已选的文件需要重新选择），或把本页内容另存为新草稿。'
      : '本页的修改还没有保存到本机。需要继续填写时，请另存为新草稿；另存后会单独创建一张工单。'}
    action={<div className="flex flex-wrap gap-2">
      {changed ? <Button type="button" variant="outline" className="min-h-11" disabled={disabled} onClick={onLoadLatest}>载入已保存的草稿</Button> : null}
      {onSaveAsNew ? <Button type="button" variant="outline" className="min-h-11" disabled={disabled} onClick={onSaveAsNew}>另存为新草稿</Button> : null}
    </div>}
  />;
}
