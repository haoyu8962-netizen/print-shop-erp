/** 只按系统错误码判断。文件不存在（ENOENT）以外的打开错误可能恢复，不能当作文件丢失。 */
export function isFileSystemError(error: unknown, code: string): boolean {
  return fileSystemErrorCode(error) === code;
}

export function fileSystemErrorCode(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error && typeof error.code === 'string'
    ? error.code
    : undefined;
}
