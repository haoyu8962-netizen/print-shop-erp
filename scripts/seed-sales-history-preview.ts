import { readFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { loadEnvConfig } from '@next/env';
import { activateE2eDatabase } from './lib/e2e-environment';
import { parseSalesHistoryPreview } from './lib/sales-history-preview';
import { appendSalesHistoryOrders } from './lib/sales-history-replay';

// Explicit input file, confirmed disposable database, test principals, append-only transaction.
async function main() {
  loadEnvConfig(process.cwd());
  const database = activateE2eDatabase();
  if (!database.target.startsWith('localhost:')) throw new Error('History preview requires a local test database');
  const path = process.argv[2];
  if (!path) throw new Error('Pass the verified source JSON path');
  const source = await readFile(path, 'utf8');
  const rows = parseSalesHistoryPreview(JSON.parse(source));
  const digest = createHash('sha256').update(source).digest('hex').slice(0, 12);
  const username = `history-dabiaoge-${digest}`;
  const { db } = await import('../lib/db');
  try {
    const account = await db.$transaction(async (tx) => {
      const existing = await tx.user.findUnique({ where: { username }, select: { id: true } });
      if (existing) {
        if (await tx.order.count({ where: { submitterId: existing.id } }) !== rows.length) throw new Error('Existing preview differs; use a fresh isolated database');
        return existing;
      }
      const admin = await tx.user.findUnique({ where: { username: 'e2e-owner' } });
      const template = await tx.user.findUnique({ where: { username: 'e2e-billing-sales' } });
      if (admin?.role !== 'ADMIN' || !admin.isActive || template?.role !== 'SALES') throw new Error('Prepare E2E users first');
      const user = await tx.user.create({ data: { username, password: template.password, displayName: '大表哥（历史回放测试）', role: 'SALES' } });
      await appendSalesHistoryOrders(tx, { rows, digest, submitterId: user.id, adminId: admin.id });
      return user;
    }, { timeout: 120_000 });
    console.log(JSON.stringify({ database: database.target, username, accountId: account.id, sourceHash: digest,
      orders: rows.length, simulatedSettled: rows.filter((row) => row.balanced).length,
      missingAmount: rows.filter((row) => row.amount === null).length,
      inconsistentAmount: rows.filter((row) => row.amount !== null && !row.balanced).length }));
    if (process.argv.includes('--generate-bills')) {
      const { generateAgentMonthlyBillsForPeriod } = await import('../lib/agent-monthly-billing/generation');
      const admin = await db.user.findUniqueOrThrow({ where: { username: 'e2e-owner' } });
      const currentMonth = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit' }).format(new Date());
      for (const period of [...new Set(rows.filter((row) => row.balanced).map((row) => row.date.slice(0, 7)))].sort()) {
        if (period >= currentMonth) continue;
        const result = await generateAgentMonthlyBillsForPeriod(period, { id: admin.id, role: admin.role });
        if (result.errors.length) throw new Error(`Preview billing failed in ${period}`);
      }
      console.log('Generated closed-month draft bills in the isolated database; no receipts recorded.');
    }
  } finally {
    await db.$disconnect();
  }
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "History preview failed");
  process.exitCode = 1;
});
