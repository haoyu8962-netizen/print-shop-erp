import { once } from 'node:events';
import { createWriteStream } from 'node:fs';
import { unlink } from 'node:fs/promises';
import { pipeline } from 'node:stream/promises';

/**
 * 把分批查询得到的文本逐段写入新建的成员清单文件。
 *
 * 写入流从打开到写完一直有错误监听：调用方在两批查询之间等待时，
 * 已缓冲内容的写入失败（如磁盘已满）只会让本函数拒绝，不会成为
 * 未处理的流事件让后台任务进程退出。写入或查询失败时删除已写的部分文件。
 * 打开失败（文件已存在等）不删除，因为该文件不是本次写入创建的。
 */
export async function writeLineManifest(
  filePath: string,
  chunks: AsyncIterable<string>,
): Promise<void> {
  const output = createWriteStream(filePath, { flags: 'wx', mode: 0o600 });
  await once(output, 'open');
  try {
    await pipeline(chunks, output);
  } catch (error) {
    await unlink(filePath).catch(() => undefined);
    throw error;
  }
}
