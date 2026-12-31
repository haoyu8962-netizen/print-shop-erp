import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MaterialMutationResult } from '@/actions/owner-materials.types';

const { actionState, bindMock } = vi.hoisted(() => ({
  actionState: {
    current: null as MaterialMutationResult | null,
    pending: false,
    action: null as unknown,
  },
  bindMock: vi.fn(),
}));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useActionState: (action: unknown) => {
      actionState.action = action;
      return [actionState.current, vi.fn(), actionState.pending];
    },
  };
});

vi.mock('@/actions/owner-materials', () => ({
  setPaperOutOfStockAction: { bind: bindMock },
}));

import { TogglePaperOutOfStockButton } from '../TogglePaperOutOfStockButton';

function render(outOfStock: boolean) {
  return renderToStaticMarkup(
    <TogglePaperOutOfStockButton paperId="paper-1" outOfStock={outOfStock} />,
  );
}

beforeEach(() => {
  actionState.current = null;
  actionState.pending = false;
  actionState.action = null;
  bindMock.mockReset().mockImplementation((...args: unknown[]) => ({ boundWith: args }));
});

describe('TogglePaperOutOfStockButton', () => {
  it('offers to mark an available paper out of stock and binds the target state', () => {
    const html = render(false);

    expect(html).toContain('标记缺货');
    expect(html).not.toContain('恢复供应');
    expect(bindMock).toHaveBeenCalledWith(null, 'paper-1', true);
    // useActionState 直接拿到绑定后的 Server Action，没有客户端闭包包裹。
    expect(actionState.action).toEqual({ boundWith: [null, 'paper-1', true] });
  });

  it('offers to restore supply for a paper that is out of stock', () => {
    const html = render(true);

    expect(html).toContain('恢复供应');
    expect(html).not.toContain('标记缺货');
    expect(bindMock).toHaveBeenCalledWith(null, 'paper-1', false);
  });

  it('reports the server result and hides stale feedback while pending', () => {
    actionState.current = { status: 'success', message: '纸张已标记为缺货' };
    const successHtml = render(true);
    expect(successHtml).toContain('纸张已标记为缺货');
    expect(successHtml).toContain('data-tone="success"');

    actionState.current = { status: 'error', message: '目标纸张不存在或不属于纸张分类' };
    const errorHtml = render(false);
    expect(errorHtml).toContain('供应状态没有保存');
    expect(errorHtml).toContain('目标纸张不存在或不属于纸张分类');
    expect(errorHtml).toContain('data-tone="error"');

    actionState.pending = true;
    const pendingHtml = render(false);
    expect(pendingHtml).toContain('正在标记缺货…');
    expect(pendingHtml).toMatch(/<form[^>]*aria-busy="true"/);
    expect(pendingHtml).not.toContain('供应状态没有保存');
  });
});
