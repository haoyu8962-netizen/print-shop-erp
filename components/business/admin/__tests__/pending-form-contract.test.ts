import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

const ROOT = process.cwd();
const BUSINESS_COMPONENT_ROOT = path.join(ROOT, 'components', 'business');

const PENDING_FORM_CONTRACTS: ReadonlyArray<
  readonly [relativePath: string, busyExpression: string]
> = [
  ['admin/BackgroundJobActionButton.tsx', 'pending'],
  ['auth/ChangePasswordForm.tsx', 'pending'],
  ['auth/LoginForm.tsx', 'pending'],
  ['bill/OrderCostEntryForm.tsx', 'pending'],
  ['craft/CraftForm.tsx', 'pending'],
  ['order/EditOrderForm.tsx', 'pending'],
  ['order/OrderChangeRequestForm.tsx', 'pending'],
  ['order/OrderExportControls.tsx', 'pending'],
  ['order/OrderForm.tsx', 'pendingState.busy'],
  ['order/ReworkOrderForm.tsx', 'pending'],
  ['order/SfCollectToggleForm.tsx', 'pending'],
  ['order/SubmitOrderButton.tsx', 'pending'],
  ['order/UrgentToggleForm.tsx', 'pending'],
  ['outsource/CreateOutsourceForm.tsx', 'pending'],
  ['outsource/OutsourceAmountForm.tsx', 'pending'],
  ['product-category/ProductCategoryForm.tsx', 'pending'],
  ['production/OperationReportForm.tsx', 'pending'],
  ['salary/SalaryRuleSettingsForm.tsx', 'pending'],
  ['setting/SettingsForm.tsx', 'pending'],
];

/**
 * 可以直接使用 useActionState 的组件。其余表单和按钮使用 useRecoverableActionState，
 * 断网、网关错误或登录过期时留在原页并保留内容（ui-规范 §5.2）。
 */
const PLAIN_ACTION_STATE_COMPONENTS = [
  // 登录和改密码须在没有 JavaScript 时也能提交；改密码成功后当前登录随即失效。
  'auth/ChangePasswordForm.tsx',
  'auth/LoginForm.tsx',
  // 以下两处有各自的结果核对流程。
  'order/OrderChangeReviewForm.tsx',
  'order/OrderCommercialDetailsManager.tsx',
];

describe('business pending form accessibility contract', () => {
  it.each(PENDING_FORM_CONTRACTS)(
    '%s binds its form busy state to %s',
    (relativePath, busyExpression) => {
      const source = readFileSync(
        path.join(BUSINESS_COMPONENT_ROOT, relativePath),
        'utf8',
      );
      const escapedExpression = busyExpression.replaceAll('.', '\\.');

      expect(source, relativePath).toMatch(
        new RegExp(
          `<form[\\s\\S]{0,600}?aria-busy=\\{${escapedExpression}\\}`,
        ),
      );
    },
  );

  it('提交结果丢失时须能在原页恢复，直接使用 useActionState 的组件逐个列明', () => {
    const plain = findProductionTsxFiles(BUSINESS_COMPONENT_ROOT)
      .filter((filePath) => {
        const text = readFileSync(filePath, 'utf8');
        return text.includes('useActionState') && callsHook(
          ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX),
          ['useActionState'],
        );
      })
      .map((filePath) => path.relative(BUSINESS_COMPONENT_ROOT, filePath));

    expect(plain.sort()).toEqual(PLAIN_ACTION_STATE_COMPONENTS);
  });

  it('discovers new action-state forms and requires pending feedback', () => {
    const failures: string[] = [];

    for (const filePath of findProductionTsxFiles(BUSINESS_COMPONENT_ROOT)) {
      const sourceText = readFileSync(filePath, 'utf8');
      if (!sourceText.includes('<form')) continue;

      const source = ts.createSourceFile(
        filePath,
        sourceText,
        ts.ScriptTarget.Latest,
        true,
        ts.ScriptKind.TSX,
      );
      if (!usesPendingReactHook(source)) continue;

      const visit = (node: ts.Node) => {
        if (
          ts.isJsxElement(node) &&
          node.openingElement.tagName.getText() === 'form' &&
          !formExposesPendingState(node)
        ) {
          const line =
            source.getLineAndCharacterOfPosition(
              node.openingElement.getStart(source),
            ).line + 1;
          failures.push(`${path.relative(ROOT, filePath)}:${line}`);
        }
        ts.forEachChild(node, visit);
      };

      visit(source);
    }

    expect(
      failures,
      `Action-state forms must expose pending state through aria-busy or PendingButton:\n${failures.join('\n')}`,
    ).toEqual([]);
  });
});

function findProductionTsxFiles(root: string): string[] {
  return readdirSync(root, { withFileTypes: true }).flatMap((entry) => {
    const entryPath = path.join(root, entry.name);
    if (entry.isDirectory()) {
      return entry.name === '__tests__' ? [] : findProductionTsxFiles(entryPath);
    }
    return entry.isFile() &&
      entry.name.endsWith('.tsx') &&
      !entry.name.includes('.test.')
      ? [entryPath]
      : [];
  });
}

function usesPendingReactHook(source: ts.SourceFile): boolean {
  return callsHook(source, ['useActionState', 'useRecoverableActionState', 'useTransition']);
}

function callsHook(source: ts.SourceFile, names: readonly string[]): boolean {
  let found = false;
  const visit = (node: ts.Node) => {
    if (
      ts.isCallExpression(node) &&
      ts.isIdentifier(node.expression) &&
      names.includes(node.expression.text)
    ) {
      found = true;
      return;
    }
    if (!found) ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

function formExposesPendingState(form: ts.JsxElement): boolean {
  const hasBusyAttribute = form.openingElement.attributes.properties.some(
    (property) =>
      ts.isJsxAttribute(property) && property.name.getText() === 'aria-busy',
  );
  if (hasBusyAttribute) return true;

  let hasPendingButton = false;
  const visit = (node: ts.Node) => {
    if (
      (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
      node.tagName.getText() === 'PendingButton'
    ) {
      hasPendingButton = true;
      return;
    }
    if (!hasPendingButton) ts.forEachChild(node, visit);
  };
  form.children.forEach(visit);
  return hasPendingButton;
}
