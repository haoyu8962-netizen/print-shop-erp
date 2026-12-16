import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import '@/app/globals.css';
import { PartyForm } from '../PartyForm';

let root: Root;
let host: HTMLDivElement;

const field = (name: string) => page.getByRole('textbox', { name, exact: true });
const receiverText = () => page.getByRole('textbox', { name: /粘贴收货信息/ });

/** 浏览器测试文件并行运行并共用系统剪贴板，这里直接派发粘贴事件后插入文字。 */
async function pasteReplacing(text: string) {
  await expect.element(receiverText()).toBeVisible();
  const textarea = receiverText().element() as HTMLTextAreaElement;
  textarea.focus();
  textarea.select();
  const clipboardData = new DataTransfer();
  clipboardData.setData('text/plain', text);
  textarea.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
  document.execCommand('insertText', false, text);
  await expect.element(receiverText()).toHaveValue(text);
}

beforeEach(() => {
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
  root.render(<PartyForm mode="create" action={async () => ({ status: 'success' })} />);
});
afterEach(() => {
  root.unmount();
  host.remove();
});

it('默认收货地址只粘贴街道时，保留更正过的联系人和已拆分的省市区', async () => {
  await pasteReplacing('王建国 13800138000 广东省佛山市南海区测试路2号');
  await expect.element(field('收货人')).toHaveValue('王建国');
  await expect.element(field('省份')).toHaveValue('广东');
  await expect.element(field('详细地址')).toHaveValue('佛山市南海区测试路2号');
  await userEvent.fill(field('收货电话'), '13800138111');
  await userEvent.fill(field('城市'), '佛山市');
  await pasteReplacing('新测试路8号');
  await expect.element(field('收货人')).toHaveValue('王建国');
  await expect.element(field('收货电话')).toHaveValue('13800138111');
  await expect.element(field('省份')).toHaveValue('广东');
  await expect.element(field('城市')).toHaveValue('佛山市');
  await expect.element(field('详细地址')).toHaveValue('新测试路8号');
});

it('逐字键入收货信息时，拆分字段取完整内容', async () => {
  await userEvent.type(receiverText(), '王建国 13800138000 广东省佛山市测试路2号');
  await expect.element(field('收货人')).toHaveValue('王建国');
  await expect.element(field('收货电话')).toHaveValue('13800138000');
  await expect.element(field('省份')).toHaveValue('广东');
  await expect.element(field('详细地址')).toHaveValue('佛山市测试路2号');
});
