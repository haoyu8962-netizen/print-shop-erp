import 'dotenv/config';

async function main() {
  if (!process.env.DATABASE_URL) throw new Error('DATABASE_URL 未设置');
  const { db } = await import('../lib/db');
  try {
    const { auditFactoryCapacity } = await import('./lib/factory-capacity');
    process.stdout.write(JSON.stringify(await auditFactoryCapacity(db), null, 2) + '\n');
  } finally {
    await db.$disconnect();
  }
}

void main().catch(error => {
  const code = error?.code;
  const reason = !process.env.DATABASE_URL ? '请先设置 DATABASE_URL' :
    typeof code === 'string' && /^P\d{4}$/.test(code) ? code : '请检查数据库配置、迁移版本与查询耗时';
  process.stderr.write('读取单厂容量失败，' + reason + '\n');
  process.exitCode = 1;
});
