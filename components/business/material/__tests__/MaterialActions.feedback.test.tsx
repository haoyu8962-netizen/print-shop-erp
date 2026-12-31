import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { MaterialMutationResult } from '@/actions/owner-materials.types';

const { actionState } = vi.hoisted(() => ({
  actionState: {
    current: null as MaterialMutationResult | null,
    pending: false,
  },
}));

vi.mock('react', async (importOriginal) => {
  const actual = await importOriginal<typeof import('react')>();
  return {
    ...actual,
    useActionState: () => [actionState.current, vi.fn(), actionState.pending],
  };
});

vi.mock('@/actions/owner-materials', () => ({
  setMaterialActiveAction: vi.fn(),
}));

import { ToggleMaterialActiveButton } from '../ToggleMaterialActiveButton';

beforeEach(() => {
  actionState.current = null;
  actionState.pending = false;
});

describe('material action forms structured feedback', () => {
  it('uses explicit material toggle success, error and progress labels', () => {
    actionState.current = { status: 'success' };
    const successHtml = renderToStaticMarkup(
      <ToggleMaterialActiveButton materialId="material-1" currentlyActive />,
    );
    expect(successHtml).toContain('物料已停用');
    expect(successHtml).toContain('data-tone="success"');

    actionState.current = { status: 'error', message: '该物料仍被未完成工单引用' };
    const errorHtml = renderToStaticMarkup(
      <ToggleMaterialActiveButton materialId="material-1" currentlyActive />,
    );
    expect(errorHtml).toContain('data-tone="error"');
    expect(errorHtml).toContain('该物料仍被未完成工单引用');

    actionState.pending = true;
    const pendingHtml = renderToStaticMarkup(
      <ToggleMaterialActiveButton materialId="material-1" currentlyActive />,
    );
    expect(pendingHtml).toContain('正在停用物料…');
    expect(pendingHtml).not.toContain('该物料仍被未完成工单引用');
  });
});
