import { readFile, rm, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createReleaseFixture, HEAVY, LIGHT, WEB, type ReleaseFixture } from './update-script-fixture';

const BASE_DATABASE = 'postgresql://app:base-secret@127.0.0.1:5432/erp_base';
const PRODUCTION_DATABASE = 'postgresql://app:live-secret@127.0.0.1:5432/erp_live';
const SHELL_DATABASE = 'postgresql://app:shell-secret@127.0.0.1:5432/erp_shell';

// 每个用例都会启动真实 bash、Git 和多个 Node 进程。
vi.setConfig({ testTimeout: 60_000, hookTimeout: 30_000 });

let fixture: ReleaseFixture;

beforeEach(async () => {
  fixture = await createReleaseFixture();
  await writeFile(resolve(fixture.live, '.env'), `DATABASE_URL="${BASE_DATABASE}"\n`);
});

afterEach(async () => { await fixture.cleanup(); });

const callsOf = async (kind: string) => (await fixture.calls())
  .filter((line) => line.startsWith(`${kind}|`)).map((line) => line.slice(kind.length + 1));

describe('production deploy acceptance', () => {
  it('fails before releasing quiesce protection unless every release gate passes', async () => {
    const script = await readFile(resolve('deploy/update.sh'), 'utf8');

    expect(script).toContain("ss -H -ltn 'sport = :3000'");
    expect(script).toContain('listeners" != "127.0.0.1:3000"');
    expect(script).toContain('node scripts/deploy-jobs-gate.mjs --wait "$JOBS_HEALTH_URL"');
    expect(script).toContain('JOBS_HEALTH_URL');
    const preflight = script.indexOf('node scripts/deploy-jobs-gate.mjs --check-config "$JOBS_HEALTH_URL"');
    expect(preflight).toBeGreaterThan(-1);
    expect(preflight).toBeLessThan(script.indexOf('\nDEPLOYMENT_QUIESCED=1'));
    expect(script).toContain('pm2 stop "$WEB_APP_NAME"');
    expect(script).toContain('pm2 stop "$LIGHT_WORKER_NAME"');
    expect(script).toContain('pm2 stop "$HEAVY_WORKER_NAME"');
    expect(script).not.toContain('该状态会自动重连，发布继续');
    expect(script).toMatch(
      /if \[ "\$ok" = "1" \]; then\s+assert_web_loopback_binding\s+assert_deploy_jobs_gate\s+DEPLOYMENT_QUIESCED=0/,
    );
  });
});

// L-15：发布必须把新 commit 作为 APP_VERSION 交给 PM2 启动的 Web 与 worker。
// 否则被 SIGKILL 的旧 worker 留下的新鲜心跳行和新进程版本字符串相同，
// 新 worker 启动即崩溃时 jobs 门禁仍会放行；换成新 SHA 后旧行只会触发
// version-mismatch，门禁拦住发布。
describe('deploy/update.sh release version', () => {
  it('exports the pulled commit as APP_VERSION to pm2 startOrReload --update-env', async () => {
    const result = await fixture.run();

    expect(result.code, result.stderr).toBe(0);
    expect(fixture.liveHead()).toBe(fixture.newSha);
    expect(await callsOf('started')).toEqual([fixture.newSha]);
    expect(await callsOf('pm2')).toContain('startOrReload deploy/ecosystem.config.cjs --update-env');
  });
});

describe('发布数据库目标（F175）', () => {
  const PRODUCTION_FILE = `DATABASE_URL="${PRODUCTION_DATABASE}"\n`;

  async function expectRefusedBeforeDowntime(result: { code: number | null; stdout: string; stderr: string }) {
    expect(result.code).not.toBe(0);
    expect(await callsOf('migrate')).toEqual([]);
    expect((await callsOf('pm2')).filter((call) => /^(stop|startOrReload)/.test(call))).toEqual([]);
    expect(`${result.stdout}${result.stderr}`).not.toMatch(/(?:base|live|shell)-secret/);
  }

  it('默认配置与生产配置不同时，预检、迁移检查和迁移都使用三个进程实际读取的数据库', async () => {
    await writeFile(resolve(fixture.live, '.env.production'), PRODUCTION_FILE);

    const result = await fixture.run();

    expect(result.code, result.stderr).toBe(0);
    expect(await callsOf('runtime')).toEqual([PRODUCTION_DATABASE, PRODUCTION_DATABASE, PRODUCTION_DATABASE]);
    expect(await callsOf('check-env')).toEqual([PRODUCTION_DATABASE]);
    expect(await callsOf('check-applied')).toEqual([PRODUCTION_DATABASE]);
    expect(await callsOf('migrate')).toEqual([PRODUCTION_DATABASE]);
    expect(`${result.stdout}${result.stderr}`).not.toMatch(/(?:base|live)-secret/);
  });

  it('执行命令时传入的地址与运行配置不同，停机前拒绝', async () => {
    await writeFile(resolve(fixture.live, '.env.production'), PRODUCTION_FILE);

    const result = await fixture.run({ DATABASE_URL: SHELL_DATABASE });

    await expectRefusedBeforeDowntime(result);
    expect(result.stderr).toContain('执行命令时传入的 DATABASE_URL');
  });

  it('执行命令时传入相同地址可以继续', async () => {
    await writeFile(resolve(fixture.live, '.env.production'), PRODUCTION_FILE);

    const result = await fixture.run({ DATABASE_URL: PRODUCTION_DATABASE });

    expect(result.code, result.stderr).toBe(0);
    expect(await callsOf('migrate')).toEqual([PRODUCTION_DATABASE]);
  });

  it('PM2 为某个进程记录了另一数据库时，停机前拒绝并指出进程', async () => {
    await writeFile(fixture.pm2File(`${LIGHT}.env`), SHELL_DATABASE);

    const result = await fixture.run();

    await expectRefusedBeforeDowntime(result);
    expect(result.stderr).toContain(LIGHT);
    expect(result.stderr).not.toContain(HEAVY);
  });

  it('环境文件没有数据库地址时，不能只凭执行命令时传入的地址发布', async () => {
    await writeFile(resolve(fixture.live, '.env'), 'AUTH_TRUST_HOST=true\n');

    const result = await fixture.run({ DATABASE_URL: SHELL_DATABASE });

    await expectRefusedBeforeDowntime(result);
    expect(result.stderr).toContain('环境文件');
  });

  it('无法读取 PM2 进程记录时，停机前拒绝', async () => {
    await fixture.hook('pm2', '[ "$1" != jlist ] || exit 1');

    const result = await fixture.run();

    await expectRefusedBeforeDowntime(result);
    expect(result.stderr).toContain('PM2');
  });

  it('尚未注册进程时按环境文件发布', async () => {
    for (const name of [WEB, LIGHT, HEAVY]) await rm(fixture.pm2File(name));

    const result = await fixture.run();

    expect(result.code, result.stderr).toBe(0);
    expect(await callsOf('migrate')).toEqual([BASE_DATABASE]);
    expect(await callsOf('runtime')).toEqual([BASE_DATABASE, BASE_DATABASE, BASE_DATABASE]);
  });
});
