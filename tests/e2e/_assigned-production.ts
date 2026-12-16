import { execFileSync } from 'node:child_process';
import { assertActivatedE2eDatabase } from '../../scripts/lib/e2e-environment';

const MARK = 'ASSIGNED_PRODUCTION:';

/**
 * 在隔离库中用真实业务函数准备过去日期的单人生产数据。
 * 脚本正文可使用 facts（assignedProduction 的返回值）、db 与 lockDay(workerId, day)，返回值须能转为 JSON。
 */
export function prepareAssignedProduction<T>(body: string): T {
  const output = execFileSync(process.execPath, ['--conditions=react-server', '--import', 'tsx', '-e', `
    const { db } = require('./lib/db.ts');
    const { lockPieceworkSettlement } = require('./lib/salary/piecework-settlement.ts');
    const facts = require('./lib/production/__tests__/fixtures/assigned-production.ts').assignedProduction('e2e_production');
    const lockDay = (reporterId, workDate) => lockPieceworkSettlement({ reporterId, workDate, actor: facts.admin });
    (async () => {
      await facts.createAccounts();
      const result = await (async () => { ${body} })();
      console.log('${MARK}' + JSON.stringify(result));
    })().catch(error => { console.error(error); process.exitCode = 1; }).finally(() => db.$disconnect());
  `], { cwd: process.cwd(), env: { ...process.env, DATABASE_URL: assertActivatedE2eDatabase().url }, encoding: 'utf8', timeout: 90_000 });
  const line = output.split('\n').find(row => row.startsWith(MARK));
  if (!line) throw new Error('隔离生产数据没有准备完成');
  return JSON.parse(line.slice(MARK.length)) as T;
}
