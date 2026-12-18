const MAX_SUMMARY_CHARACTERS = 160;
/** 只有一个地址的行：系统工单链接，或以 http 开头的网址。 */
const LINK_ONLY_LINE = /^(?:https?:\/\/|\/orders[?#])\S*$/;

/**
 * 推送记录的识别文字，供管理员与群里的消息逐条对照：取实际发送的正文，
 * 去掉 Markdown 标记并连成一行。正文没有写工单号时，在前面补上关联工单的编号。
 */
export function notificationMessageSummary(log: {
  messageContent: string;
  orderNo: string | null;
}): string {
  const text = log.messageContent
    .split(/\r?\n/)
    .map(plainMarkdownLine)
    .filter((line) => line !== '' && !LINK_ONLY_LINE.test(line))
    .join(' · ');
  const characters = [...text];
  const summary =
    characters.length > MAX_SUMMARY_CHARACTERS
      ? `${characters.slice(0, MAX_SUMMARY_CHARACTERS).join('')}…`
      : text;
  if (!log.orderNo || summary.includes(log.orderNo)) return summary;
  return [`工单 ${log.orderNo}`, summary].filter(Boolean).join(' · ');
}

function plainMarkdownLine(line: string): string {
  return line
    .replace(/<\/?font[^>]*>/gi, '')
    .replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/^\s*(?:#{1,6}\s+|>\s*)+/, '')
    .replace(/\*\*|`/g, '')
    .trim();
}
