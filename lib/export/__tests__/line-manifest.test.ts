import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { writeLineManifest } from '../line-manifest';

let directory: string;

beforeEach(async () => {
  directory = await mkdtemp(join(tmpdir(), 'line-manifest-'));
});

afterEach(async () => {
  await rm(directory, { recursive: true, force: true });
});

describe('writeLineManifest', () => {
  it('按顺序写入每一段内容', async () => {
    const filePath = join(directory, 'members');
    async function* chunks() {
      yield 'a\n';
      await new Promise((resolve) => setImmediate(resolve));
      yield 'b\nc\n';
    }

    await writeLineManifest(filePath, chunks());

    await expect(readFile(filePath, 'utf8')).resolves.toBe('a\nb\nc\n');
  });

  it('分批查询失败时删除已写的部分文件并报告原错误', async () => {
    const filePath = join(directory, 'members');
    const queryFailed = new Error('query failed');
    async function* chunks() {
      yield 'a\n';
      throw queryFailed;
    }

    await expect(writeLineManifest(filePath, chunks())).rejects.toBe(queryFailed);
    await expect(readFile(filePath, 'utf8')).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('文件已存在时拒绝写入，也不删除原有文件', async () => {
    const filePath = join(directory, 'members');
    await writeFile(filePath, 'existing\n');
    async function* chunks() {
      yield 'a\n';
    }

    await expect(writeLineManifest(filePath, chunks())).rejects.toMatchObject({
      code: 'EEXIST',
    });
    await expect(readFile(filePath, 'utf8')).resolves.toBe('existing\n');
  });
});
