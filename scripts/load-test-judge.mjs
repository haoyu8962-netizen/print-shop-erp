// 压测验收的判定逻辑：只做纯计算，不发请求，便于单独测试。
import { inflateRawSync } from 'node:zlib';

/** 读取 zip 中央目录，返回 文件名 -> 解压后的 Buffer。 */
export function readZipEntries(buffer) {
  let end = -1;
  for (let index = buffer.length - 22; index >= Math.max(0, buffer.length - 65_557); index -= 1) {
    if (buffer.readUInt32LE(index) === 0x06054b50) {
      end = index;
      break;
    }
  }
  if (end < 0) throw new Error('not a zip archive');
  const count = buffer.readUInt16LE(end + 10);
  let offset = buffer.readUInt32LE(end + 16);
  const entries = new Map();
  for (let item = 0; item < count; item += 1) {
    if (buffer.readUInt32LE(offset) !== 0x02014b50) throw new Error('corrupt zip directory');
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.toString('utf8', offset + 46, offset + 46 + nameLength);
    const localNameLength = buffer.readUInt16LE(localOffset + 26);
    const localExtraLength = buffer.readUInt16LE(localOffset + 28);
    const start = localOffset + 30 + localNameLength + localExtraLength;
    const raw = buffer.subarray(start, start + compressedSize);
    entries.set(name, method === 0 ? Buffer.from(raw) : inflateRawSync(raw));
    offset += 46 + nameLength + extraLength + commentLength;
  }
  return entries;
}

function dataRows(sheetXml) {
  return [...sheetXml.matchAll(/<row r="(\d+)"/g)].filter((match) => match[1] !== '1');
}

/** 工资导出工作簿的内容统计：汇总表数据行数、不同师傅账号数、明细行数、调整行数。 */
export function readSalaryWorkbookStats(buffer) {
  const entries = readZipEntries(buffer);
  const sheet = (index) => {
    const entry = entries.get(`xl/worksheets/sheet${index}.xml`);
    if (!entry) throw new Error(`missing worksheet ${index}`);
    return entry.toString('utf8');
  };
  const summary = sheet(1);
  const accounts = new Set(
    [...summary.matchAll(/<c r="C(\d+)"[^>]*t="inlineStr"><is><t[^>]*>([^<]*)<\/t>/g)]
      .filter((match) => match[1] !== '1')
      .map((match) => match[2]),
  );
  return {
    summaryRows: dataRows(summary).length,
    workers: accounts.size,
    detailRows: dataRows(sheet(2)).length,
    adjustmentRows: dataRows(sheet(3)).length,
  };
}

/** 返回错误说明；null 表示通过。正式模式按目标人数和行数核对，且不允许缩小到单个师傅。 */
export function judgeSalaryExport({
  formal,
  workerId = '',
  stats,
  minRows = 9_000,
  minWorkers = 50,
}) {
  if (!stats) return 'unreadable XLSX content';
  if (!formal) return null;
  if (workerId) return 'formal salary export must cover all workers';
  if (stats.workers < minWorkers || stats.summaryRows < minRows) {
    return `salary export below target: ${stats.workers} workers / ${stats.summaryRows} rows, need ${minWorkers} / ${minRows}`;
  }
  return null;
}

/** 单个 PDF 结果是否有排队处理的凭证（响应头里的渲染方式与任务编号）。 */
export function pdfQueueEvidence(headers) {
  const mode = headers?.['x-pdf-render-mode'] ?? null;
  const jobId = headers?.['x-pdf-job-id'] ?? null;
  return { renderMode: mode, jobId: mode === 'queued' && jobId ? jobId : null };
}

/** 汇总一批 PDF 结果的排队证据。 */
export function summarizePdfQueueEvidence(samples) {
  const completed = samples.filter((sample) => sample.status === 200 && sample.error === null);
  const jobIds = completed.map((sample) => sample.jobId).filter(Boolean);
  return {
    queuedCompleted: jobIds.length,
    uniqueJobIds: new Set(jobIds).size,
    directCompleted: completed.length - jobIds.length,
  };
}

/** 正式模式下，每个完成的 PDF 都必须来自互不相同的队列任务，且目标服务声明为排队模式。 */
export function pdfQueueEvidenceSatisfied({ evidence, completed, healthOrderModes }) {
  const modes = Object.keys(healthOrderModes);
  return (
    completed > 0 &&
    evidence.queuedCompleted === completed &&
    evidence.uniqueJobIds === completed &&
    modes.length === 1 &&
    modes[0] === 'queued'
  );
}
