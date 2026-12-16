import { useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import '@/app/globals.css';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { ReceiverAddressPasteField } from '../ReceiverAddressPasteField';

let root: Root;
let host: HTMLDivElement;

const ORIGINAL = '王建国 13800138000 广东省佛山市南海区测试路2号';

function AddressFixture() {
  const [receiver, setReceiver] = useState({ address: '', name: '', phone: '' });
  return (
    <div>
      <Button type="button" onClick={() => setReceiver((current) => ({ ...current, address: ORIGINAL }))}>恢复地址</Button>
      <ReceiverAddressPasteField
        id="fixture-address"
        value={receiver.address}
        onChange={(address, change) => setReceiver((current) => ({
          address,
          name: change.resolve('receiverName', current.name),
          phone: change.resolve('receiverPhone', current.phone),
        }))}
      />
      <Label htmlFor="fixture-name">收货人</Label>
      <Input id="fixture-name" value={receiver.name} onChange={(event) => setReceiver((current) => ({ ...current, name: event.target.value }))} />
      <Label htmlFor="fixture-phone">联系电话</Label>
      <Input id="fixture-phone" value={receiver.phone} onChange={(event) => setReceiver((current) => ({ ...current, phone: event.target.value }))} />
    </div>
  );
}

const address = () => page.getByRole('textbox', { name: '收货地址' });
const name = () => page.getByRole('textbox', { name: '收货人' });
const phone = () => page.getByRole('textbox', { name: '联系电话' });

/** 浏览器测试文件并行运行并共用系统剪贴板，这里直接派发粘贴事件后插入文字。 */
async function pasteReplacing(text: string) {
  await expect.element(address()).toBeVisible();
  const textarea = address().element() as HTMLTextAreaElement;
  textarea.focus();
  textarea.select();
  const clipboardData = new DataTransfer();
  clipboardData.setData('text/plain', text);
  textarea.dispatchEvent(new ClipboardEvent('paste', { clipboardData, bubbles: true, cancelable: true }));
  document.execCommand('insertText', false, text);
  await expect.element(address()).toHaveValue(text);
}

beforeEach(() => {
  host = document.createElement('div');
  host.className = 'p-4';
  document.body.append(host);
  root = createRoot(host);
  root.render(<AddressFixture />);
});
afterEach(() => {
  root.unmount();
  host.remove();
});

describe('ReceiverAddressPasteField', () => {
  it('键入地址时跟随识别结果，联系人更正后保持不变', async () => {
    await userEvent.type(address(), ORIGINAL);
    await expect.element(name()).toHaveValue('王建国');
    await expect.element(phone()).toHaveValue('13800138000');
    await userEvent.fill(phone(), '13800138111');
    await userEvent.type(address(), '楼');
    await expect.element(phone()).toHaveValue('13800138111');
    await expect.element(name()).toHaveValue('王建国');
  });

  it('粘贴街道保留联系人，再次粘贴相同的完整内容会恢复识别结果', async () => {
    await pasteReplacing(ORIGINAL);
    await expect.element(phone()).toHaveValue('13800138000');
    await userEvent.fill(name(), '李更正');
    await userEvent.fill(phone(), '13800138111');
    await pasteReplacing('广东省佛山市南海区新测试路8号');
    await expect.element(name()).toHaveValue('李更正');
    await expect.element(phone()).toHaveValue('13800138111');
    await pasteReplacing(ORIGINAL);
    await expect.element(name()).toHaveValue('王建国');
    await userEvent.fill(phone(), '13800138222');
    await pasteReplacing(ORIGINAL);
    await expect.element(phone()).toHaveValue('13800138000');
  });

  it('恢复草稿后键入门牌，不用地址中的电话替换已保存的电话', async () => {
    await userEvent.fill(phone(), '13800138111');
    await userEvent.click(page.getByRole('button', { name: '恢复地址' }));
    await expect.element(address()).toHaveValue(ORIGINAL);
    await userEvent.type(address(), '楼');
    await expect.element(phone()).toHaveValue('13800138111');
  });
});
