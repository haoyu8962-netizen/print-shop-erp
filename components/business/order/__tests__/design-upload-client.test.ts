import { beforeEach, describe, expect, it, vi } from 'vitest';
import { DesignFileType } from '@/generated/prisma/enums';

const { signDesignUploadAction, recordDesignUploadAction } = vi.hoisted(() => ({
  signDesignUploadAction: vi.fn(),
  recordDesignUploadAction: vi.fn(),
}));

vi.mock('@/actions/design-upload', () => ({
  signDesignUploadAction,
  recordDesignUploadAction,
}));

import {
  prepareDesignFile,
  uploadOrderItemDesignFile,
} from '../design-upload-client';

beforeEach(() => {
  signDesignUploadAction.mockReset();
  recordDesignUploadAction.mockReset();
  vi.unstubAllGlobals();
});

describe('prepareDesignFile', () => {
  it.each([
    [150 * 1024 * 1024, true],
    [200 * 1024 * 1024, true],
    [200 * 1024 * 1024 + 1, false],
  ])('CDR 文件 %s 字节按 200 MB 上限判断（可选择：%s）', (size, accepted) => {
    const file = new File(['cdr'], 'source.cdr', { type: 'application/octet-stream' });
    Object.defineProperty(file, 'size', { value: size });
    const result = prepareDesignFile(file);
    expect(result.ok).toBe(accepted);
    if (!result.ok) expect(result.message).toBe('文件过大，上限 200 MB');
  });

  it('normalizes an unnamed clipboard PNG to an extension-bound file name', () => {
    const clipboardFile = new File(['png'], '', { type: 'image/png' });
    const result = prepareDesignFile(clipboardFile, {
      fallbackStem: 'pasted-design-test',
    });

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.file.name).toBe('pasted-design-test.png');
    expect(result.value.fileType).toBe(DesignFileType.IMAGE);
    expect(result.value.mimeType).toBe('image/png');
  });

  it('rejects GIF clipboard content because the server allowlist does not accept it', () => {
    const result = prepareDesignFile(
      new File(['gif'], 'clipboard.gif', { type: 'image/gif' }),
    );

    expect(result).toEqual({
      ok: false,
      message: '仅支持 JPG、PNG、WEBP 图片或 CDR 源文件',
    });
  });

  it('accepts CDR in the pre-create design-file queue', () => {
    const result = prepareDesignFile(
      new File(['cdr'], 'source.cdr', { type: 'application/octet-stream' }),
    );

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.fileType).toBe(DesignFileType.CDR);
    expect(result.value.mimeType).toBe('application/octet-stream');
  });

  it('uses canonical JPEG MIME when the browser reports an empty type', () => {
    const result = prepareDesignFile(new File(['jpeg'], 'artwork.jpeg'));

    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.mimeType).toBe('image/jpeg');
  });
});

describe('uploadOrderItemDesignFile', () => {
  it('signs, PUTs with the signed MIME, and records the uploaded object', async () => {
    signDesignUploadAction.mockResolvedValue({
      status: 'ok',
      putUrl: 'https://oss.example.test/signed-put',
      objectKey: 'design/order-1/item-1/image-1.jpg',
    });
    recordDesignUploadAction.mockResolvedValue({ ok: true });
    const fetchMock = vi.fn().mockResolvedValue({ ok: true, status: 200 });
    vi.stubGlobal('fetch', fetchMock);
    const prepared = prepareDesignFile(
      new File(['jpeg'], 'design.jpg', { type: 'image/jpeg' }),
    );
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;

    const result = await uploadOrderItemDesignFile({
      orderId: 'order-1',
      orderItemId: 'item-1',
      prepared: prepared.value,
    });

    expect(result).toEqual({ ok: true });
    expect(signDesignUploadAction).toHaveBeenCalledWith(
      expect.objectContaining({
        orderId: 'order-1',
        orderItemId: 'item-1',
        fileType: DesignFileType.IMAGE,
        fileName: 'design.jpg',
        mimeType: 'image/jpeg',
      }),
    );
    expect(fetchMock).toHaveBeenCalledWith(
      'https://oss.example.test/signed-put',
      expect.objectContaining({
        method: 'PUT',
        headers: { 'Content-Type': 'image/jpeg' },
      }),
    );
    expect(recordDesignUploadAction).toHaveBeenCalledWith({
      orderId: 'order-1',
      orderItemId: 'item-1',
      objectKey: 'design/order-1/item-1/image-1.jpg',
      fileType: DesignFileType.IMAGE,
      fileName: 'design.jpg',
      clientUploadId: prepared.value.clientUploadId,
    });
  });

  it('does not attempt PUT when credential signing fails', async () => {
    signDesignUploadAction.mockResolvedValue({
      status: 'error',
      message: '上传凭证签发失败',
    });
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const prepared = prepareDesignFile(
      new File(['png'], 'design.png', { type: 'image/png' }),
    );
    expect(prepared.ok).toBe(true);
    if (!prepared.ok) return;

    const result = await uploadOrderItemDesignFile({
      orderId: 'order-1',
      orderItemId: 'item-1',
      prepared: prepared.value,
    });

    expect(result).toEqual({ ok: false, message: '上传凭证签发失败' });
    expect(fetchMock).not.toHaveBeenCalled();
    expect(recordDesignUploadAction).not.toHaveBeenCalled();
  });
});

it('does not record a blocked PUT and reacquires a signature on retry', async () => {
  const prepared = prepareDesignFile(new File(['png'], 'design.png', { type: 'image/png' }));
  if (!prepared.ok) throw new Error('Invalid test fixture');
  signDesignUploadAction
    .mockResolvedValueOnce({ status: 'ok', putUrl: 'https://oss.example.test/first', objectKey: 'first' })
    .mockResolvedValueOnce({ status: 'ok', putUrl: 'https://oss.example.test/retry', objectKey: 'retry' });
  const fetchMock = vi.fn()
    .mockRejectedValueOnce(new TypeError('Failed to fetch'))
    .mockResolvedValueOnce({ ok: true, status: 200 });
  vi.stubGlobal('fetch', fetchMock);
  recordDesignUploadAction.mockResolvedValue({ ok: true });
  const input = { orderId: 'order-1', orderItemId: 'item-1', prepared: prepared.value };
  expect(await uploadOrderItemDesignFile(input)).toEqual({
    ok: false,
    message: '文件未上传，请检查网络；仍失败请联系管理员核对上传设置后重试',
  });
  expect(recordDesignUploadAction).not.toHaveBeenCalled();
  expect(await uploadOrderItemDesignFile(input)).toEqual({ ok: true });
  expect(signDesignUploadAction).toHaveBeenCalledTimes(2);
  expect(fetchMock.mock.calls[1]?.[0]).toBe('https://oss.example.test/retry');
  expect(recordDesignUploadAction).toHaveBeenCalledExactlyOnceWith({
    orderId: 'order-1', orderItemId: 'item-1', objectKey: 'retry', fileType: DesignFileType.IMAGE, fileName: 'design.png',
    clientUploadId: prepared.value.clientUploadId,
  });
});

it('没有收到登记结果后重新上传沿用同一编号，再次选择同一文件得到新编号', async () => {
  const file = new File(['png'], 'design.png', { type: 'image/png' });
  const [first, second] = [prepareDesignFile(file), prepareDesignFile(file)];
  if (!first.ok || !second.ok) throw new Error('Invalid test fixture');
  signDesignUploadAction.mockResolvedValue({ status: 'ok', putUrl: 'https://oss.example.test/put', objectKey: 'temporary' });
  vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true, status: 200 }));
  recordDesignUploadAction.mockRejectedValueOnce(new TypeError('Failed to fetch')).mockResolvedValue({ ok: true });
  const upload = (prepared: typeof first.value) => uploadOrderItemDesignFile({ orderId: 'order-1', orderItemId: 'item-1', prepared });
  expect(await upload(first.value)).toMatchObject({ ok: false, unconfirmed: true });
  expect(await upload(first.value)).toEqual({ ok: true });
  expect(await upload(second.value)).toEqual({ ok: true });
  const ids = recordDesignUploadAction.mock.calls.map(([input]) => input.clientUploadId);
  expect(ids[0]).toMatch(/^[0-9a-f-]{36}$/);
  expect(ids[1]).toBe(ids[0]);
  expect(ids[2]).not.toBe(ids[0]);
});
