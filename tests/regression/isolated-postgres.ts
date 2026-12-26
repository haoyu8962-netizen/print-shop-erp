import { it } from 'vitest';
import { isDisposableE2eDatabaseName, postgresDatabaseIdentity } from '@/scripts/lib/e2e-environment';

const url = process.env.DATABASE_URL;
const identity = url && url === process.env.E2E_DATABASE_URL ? postgresDatabaseIdentity(url) : null;

// 只有明确指定且名称通过项目检查的隔离库才运行事务测试。
export const postgres = identity && identity.databaseName === process.env.E2E_DATABASE_CONFIRM_DATABASE &&
  isDisposableE2eDatabaseName(identity.databaseName) ? it : it.skip;
