import { randomBytes } from 'node:crypto';
import { execFile } from 'node:child_process';
import { cpSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from 'pg';
import { isDisposableE2eDatabaseName, postgresDatabaseIdentity } from '../../lib/e2e-environment';

const serverUrl = process.env.DATABASE_URL;
const identity = serverUrl ? postgresDatabaseIdentity(serverUrl) : null;
export const canCreateLegacyDatabase = !!identity && isDisposableE2eDatabaseName(identity.databaseName);

const root = process.cwd();

function runPrisma(databaseUrl: string, args: string[]): Promise<{ ok: boolean; output: string }> {
  return new Promise((resolve) => {
    execFile(path.join(root, 'node_modules/.bin/prisma'), args, {
      cwd: root, env: { ...process.env, DATABASE_URL: databaseUrl }, maxBuffer: 16 * 1024 * 1024,
    }, (error, stdout, stderr) => resolve({ ok: !error, output: `${stdout}\n${stderr}` }));
  });
}

export async function withClient<T>(databaseUrl: string, run: (client: Client) => Promise<T>): Promise<T> {
  const client = new Client({ connectionString: databaseUrl });
  await client.connect();
  try {
    return await run(client);
  } finally {
    await client.end();
  }
}

/** 按原文件应用早于 migrationName 的全部迁移。 */
export async function deployMigrationsBefore(databaseUrl: string, migrationName: string): Promise<void> {
  const directory = mkdtempSync(path.join(tmpdir(), 'legacy-migrations-'));
  try {
    const migrations = path.join(root, 'prisma/migrations');
    for (const name of readdirSync(migrations)) {
      if (name === 'migration_lock.toml' || name < migrationName) {
        cpSync(path.join(migrations, name), path.join(directory, 'migrations', name), { recursive: true });
      }
    }
    const config = path.join(directory, 'prisma.config.mjs');
    writeFileSync(config, `export default ${JSON.stringify({
      schema: path.join(root, 'prisma/schema.prisma'), migrations: { path: path.join(directory, 'migrations') },
    }).replace(/\}$/u, ', datasource: { url: process.env.DATABASE_URL } };')}`);
    const result = await runPrisma(databaseUrl, ['migrate', 'deploy', '--config', config]);
    if (!result.ok) throw new Error(result.output);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
}

/** 一次性数据库集合：模板库只应用指定迁移之前的版本，各用例从模板复制。 */
export class LegacyDatabases {
  private readonly names: string[] = [];
  private template = '';

  private async create(sql: string, name: string): Promise<string> {
    await withClient(serverUrl!, (client) => client.query(sql));
    this.names.push(name);
    const url = new URL(serverUrl!);
    url.pathname = `/${name}`;
    return url.href;
  }

  private static newName(): string {
    return `erp_e2e_legacy_${randomBytes(8).toString('hex')}`;
  }

  async prepareTemplate(migrationName: string): Promise<void> {
    this.template = LegacyDatabases.newName();
    const url = await this.create(`CREATE DATABASE ${this.template}`, this.template);
    await deployMigrationsBefore(url, migrationName);
  }

  async clone(timeZone: string): Promise<{ databaseUrl: string; databaseName: string }> {
    const databaseName = LegacyDatabases.newName();
    const databaseUrl = await this.create(`CREATE DATABASE ${databaseName} TEMPLATE ${this.template}`, databaseName);
    await withClient(serverUrl!, (client) => client.query(`ALTER DATABASE ${databaseName} SET timezone = '${timeZone}'`));
    return { databaseUrl, databaseName };
  }

  async dropAll(): Promise<void> {
    if (this.names.length === 0) return;
    await withClient(serverUrl!, async (client) => {
      for (const name of this.names) await client.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    });
  }
}

/** 运行当前仓库的完整 migrate deploy，返回失败的迁移名称或 null。 */
export async function deployMigrations(databaseUrl: string): Promise<string | null> {
  const result = await runPrisma(databaseUrl, ['migrate', 'deploy']);
  if (result.ok) return null;
  const failed = /migration_name="([^"]+)"/u.exec(result.output)?.[1];
  if (!failed) throw new Error(result.output);
  return failed;
}

export async function resolveRolledBack(databaseUrl: string, migrationName: string): Promise<void> {
  const result = await runPrisma(databaseUrl, ['migrate', 'resolve', '--rolled-back', migrationName]);
  if (!result.ok) throw new Error(result.output);
}
