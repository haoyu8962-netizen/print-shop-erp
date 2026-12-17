import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { CraftMutationResult } from '@/actions/owner-crafts.types';

const { actionState } = vi.hoisted(() => ({
  actionState: {
    current: null as CraftMutationResult | null,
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

import { CraftForm } from '../CraftForm';

function visibleText(html: string): string {
  return html.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
}

describe('CraftForm business language', () => {
  const action = vi.fn(async () => ({ status: 'success' as const }));

  beforeEach(() => {
    actionState.current = null;
    actionState.pending = false;
  });

  it('lets the server generate the code when creating a craft', () => {
    const html = renderToStaticMarkup(
      <CraftForm mode="create" action={action} />,
    );

    expect(visibleText(html)).not.toContain('工艺代码');
    expect(visibleText(html)).not.toContain('自定义代码');
    expect(html).not.toContain('name="code"');
  });

  it('编辑时不把稳定内部编号交给客户端', () => {
    const internalCode = 'INTERNAL_CRAFT_CODE';
    const html = renderToStaticMarkup(
      <CraftForm
        mode="edit"
        action={action}
        initial={{
          name: '局部烫金',
          isOutsource: false,
          machineTypes: null,
          sortOrder: 10,
          isActive: true,
        }}
      />,
    );

    const text = visibleText(html);
    expect(text).not.toContain('工艺代码');
    expect(text).not.toContain(internalCode);
    expect(html).not.toContain('name="code"');
    expect(text).not.toContain('生产机型');
  });

  it('生产机型按已有设置勾选，缺少时在该组说明原因', () => {
    const initial = { name: '铜版纸纯彩印', isOutsource: false, machineTypes: ['WINDMILL' as const], sortOrder: 60, isActive: true };
    const html = renderToStaticMarkup(<CraftForm mode="edit" action={action} initial={initial} />);
    const inputs = html.match(/<input[^>]*name="machineTypes"[^>]*>/g) ?? [];
    expect(inputs.map((input) => [input.match(/value="([^"]*)"/)?.[1], input.includes('checked=""')])).toEqual([
      ['HAND_PRESS', false], ['WINDMILL', true], ['GLUE', false],
    ]);

    actionState.current = { status: 'invalid', fieldErrors: { machineTypes: ['请选择生产机型'] } };
    const refused = renderToStaticMarkup(<CraftForm mode="edit" action={action} initial={initial} />);
    expect(refused).toMatch(/<fieldset[^>]*aria-describedby="machineTypes-error"/);
    expect(refused).toMatch(/<p id="machineTypes-error" role="alert"[^>]*>请选择生产机型/);
    expect(visibleText(refused)).not.toContain('部分设置无法保存');
  });

  it('does not expose retired assignment or capacity controls', () => {
    const html = renderToStaticMarkup(
      <CraftForm mode="create" action={action} />,
    );

    expect(html).not.toContain('name="defaultWorkerType"');
    expect(html).not.toContain('name="defaultMachineType"');
    expect(visibleText(html)).not.toContain('接单岗位');
    expect(visibleText(html)).not.toContain('排产');
  });

  it('uses the shared checkbox while preserving the form field', () => {
    const html = renderToStaticMarkup(
      <CraftForm
        mode="edit"
        action={action}
        initial={{
          name: '镭射压纹',
          isOutsource: true,
          machineTypes: [],
          sortOrder: 20,
          isActive: true,
        }}
      />,
    );

    expect(html).toContain('data-slot="checkbox"');
    expect(html).toContain('role="checkbox"');
    expect(html).toContain('name="isOutsource"');
    expect(html).toContain('aria-checked="true"');
    const input = html.match(/<input[^>]*name="isOutsource"[^>]*>/)?.[0];
    expect(input).toBeDefined();
    expect(input).not.toContain('value=');
  });

  it('disables the outsource checkbox while the form is pending', () => {
    actionState.pending = true;

    const html = renderToStaticMarkup(
      <CraftForm mode="create" action={action} />,
    );

    expect(html).toContain('data-slot="checkbox"');
    expect(html).toContain('data-disabled=""');
    expect(html).toContain('name="isOutsource"');
  });

  it('历史服务端返回未归属字段错误时仍给出可见反馈', () => {
    actionState.current = {
      status: 'invalid',
      fieldErrors: {
        code: ['INTERNAL_CRAFT_CODE 已被占用'],
      },
    };

    const html = renderToStaticMarkup(
      <CraftForm mode="create" action={action} />,
    );
    const text = visibleText(html);

    expect(text).toContain('部分设置无法保存，请刷新后重试');
    expect(text).not.toContain('INTERNAL_CRAFT_CODE');
  });
});
