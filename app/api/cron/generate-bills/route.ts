import { NextResponse } from 'next/server';
import { isClosedAgentBillPeriod } from '@/lib/agent-monthly-billing/period';
import { BACKGROUND_JOB_TYPES } from '@/lib/background-jobs/types';
import { enqueueCronJob } from '@/lib/background-jobs/cron';
import { backgroundJobsMode } from '@/lib/background-jobs/mode';
import { requireCronAuth } from '@/lib/cron-auth';
import { isStrictYearMonth, previousShanghaiMonth } from '@/lib/cron/schedule';
import { readCronScope } from '@/lib/cron/request-scope';
import { runGenerateBillsTask } from '@/lib/cron/tasks';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function POST(req: Request) {
  const denied = requireCronAuth(req);
  if (denied) return denied;

  const requestedPeriod = await readCronScope(req, 'period');
  if (requestedPeriod === null) {
    return NextResponse.json(
      { error: 'invalid period: present but malformed' },
      { status: 400 },
    );
  }
  const period = requestedPeriod ?? previousShanghaiMonth();
  if (!isStrictYearMonth(period)) {
    return NextResponse.json({ error: `invalid period: ${period}` }, { status: 400 });
  }
  // 与账单生成使用同一检查：没有结束的月份一定生成失败，入队只会耗尽重试并触发队列告警。
  if (!isClosedAgentBillPeriod(period)) {
    return NextResponse.json({ error: `period is not closed: ${period}` }, { status: 400 });
  }

  if (backgroundJobsMode() === 'durable') {
    const queued = await enqueueCronJob({
      type: BACKGROUND_JOB_TYPES.CRON_GENERATE_BILLS,
      scope: period,
      payload: { period },
    });
    return NextResponse.json(
      { status: 'queued', period, ...queued },
      { status: 202 },
    );
  }

  try {
    return NextResponse.json(await runGenerateBillsTask(period));
  } catch {
    return NextResponse.json(
      {
        status: 'error',
        period,
        message: '账单生成批处理失败；查看 owner 页面确认',
      },
      { status: 500 },
    );
  }
}
