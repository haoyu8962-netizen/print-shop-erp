/** 确认框开头列出正在处理的是哪条消息、发往哪个群。 */
export function notificationTargetFacts(
  message: string,
  groupName: string | null,
): string[] {
  return [`消息：${message}`, `接收群：${groupName ?? '已删除'}`];
}
