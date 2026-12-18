import { existsSync } from 'node:fs';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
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

describe('在独立候选目录构建（F176）', () => {
  const RELEASE_FILES = ['release.txt', 'node_modules/release', 'generated/release', '.next/static/app.css'];
  const OLD = ['old', 'old', 'old', 'old'];
  const NEW = ['new', 'new', 'new', 'new'];
  const readRelease = () => Promise.all(RELEASE_FILES.map(async (file) =>
    (await fixture.read(file).catch(() => '缺失')).trim()));
  /** 在假命令执行时记下线上目录的内容，缺少的文件记为“缺失”。 */
  const recordLive = (label: string) => `(
    cd '${fixture.live}'; line=''
    for file in ${RELEASE_FILES.join(' ')}; do line="$line,$(cat "$file" 2>/dev/null || echo 缺失)"; done
    echo "${label}|\${line#,}" >> '${fixture.root}/calls.log'
  )`;
  const candidate = () => `${fixture.live}.candidate`;

  it('旧进程停止前，线上目录的代码、依赖、生成文件和样式始终是旧版本，启动时全部换成新版本', async () => {
    await fixture.hook('pnpm', [
      'case "$*" in',
      // 真实构建先清理输出目录，所以在构建命令内、清理之后观察。
      `  build) rm -rf .next; ${recordLive('live-build')} ;;`,
      `  "exec prisma generate") ${recordLive('live-generate')} ;;`,
      'esac',
    ].join('\n'));
    await fixture.hook('pm2', [
      'case "$1" in',
      `  stop) ${recordLive('live-stop')} ;;`,
      `  startOrReload) ${recordLive('live-start')} ;;`,
      'esac',
    ].join('\n'));

    const result = await fixture.run();

    expect(result.code, result.stderr).toBe(0);
    expect(await callsOf('live-generate')).toEqual([OLD.join(',')]);
    expect(await callsOf('live-build')).toEqual([OLD.join(',')]);
    expect(await callsOf('live-stop')).toEqual([OLD.join(','), OLD.join(','), OLD.join(',')]);
    expect(await callsOf('live-start')).toEqual([NEW.join(',')]);
    expect(await readRelease()).toEqual(NEW);
    expect(existsSync(candidate())).toBe(false);
    // 迁移在切换后的线上目录执行，环境文件保持原样。
    expect((await callsOf('pnpm')).find((call) => call.endsWith('|exec prisma migrate deploy')))
      .toBe(`${fixture.live}|exec prisma migrate deploy`);
    expect(await fixture.read('.env')).toBe(`DATABASE_URL="${BASE_DATABASE}"\n`);
  });

  it('构建失败后旧版本保持完整且进程未停止，修正后可以重新执行', async () => {
    await fixture.hook('pnpm', 'if [ "$*" = build ]; then rm -rf .next; exit 5; fi');

    const failed = await fixture.run();

    expect(failed.code).toBe(5);
    expect(await readRelease()).toEqual(OLD);
    expect(fixture.liveHead()).toBe(fixture.oldSha);
    expect((await callsOf('pm2')).filter((call) => /^(stop|startOrReload)/.test(call))).toEqual([]);

    await fixture.hook('pnpm', ':');
    const retried = await fixture.run();
    expect(retried.code, retried.stderr).toBe(0);
    expect(await readRelease()).toEqual(NEW);
  });

  it('构建期间中断命令，旧版本仍可用', async () => {
    await fixture.hook('pnpm', `if [ "$*" = build ]; then rm -rf .next; touch '${fixture.root}/building'; exec sleep 30; fi`);

    const result = await fixture.run({}, (kill) => {
      const timer = setInterval(() => {
        if (!existsSync(resolve(fixture.root, 'building'))) return;
        clearInterval(timer);
        kill('SIGTERM');
      }, 50);
    });

    expect(result.code).toBe(143);
    expect(await readRelease()).toEqual(OLD);
    expect((await callsOf('pm2')).filter((call) => /^stop/.test(call))).toEqual([]);
  });

  it('切换后迁移失败，重新执行可以从已切换的目录完成发布', async () => {
    await fixture.hook('pnpm', 'if [ "$*" = "exec prisma migrate deploy" ]; then exit 6; fi');

    const failed = await fixture.run();
    expect(failed.code).toBe(6);
    expect(await callsOf('started')).toEqual([]);

    await fixture.hook('pnpm', ':');
    const retried = await fixture.run();
    expect(retried.code, retried.stderr).toBe(0);
    expect(await readRelease()).toEqual(NEW);
    expect(await callsOf('started')).toEqual([fixture.newSha]);
  });

  it('线上代码有未提交改动时停机前拒绝，部署路径配置的改动保留', async () => {
    const config = `${await fixture.read('deploy/ecosystem.config.cjs')}// 本机部署路径\n`;
    await writeFile(resolve(fixture.live, 'deploy/ecosystem.config.cjs'), config);
    const allowed = await fixture.run();
    expect(allowed.code, allowed.stderr).toBe(0);
    expect(await fixture.read('deploy/ecosystem.config.cjs')).toBe(config);

    await writeFile(resolve(fixture.live, 'release.txt'), 'local\n');
    const refused = await fixture.run();
    expect(refused.code).not.toBe(0);
    expect(refused.stderr).toContain('release.txt');
    expect(await fixture.read('release.txt')).toBe('local\n');
    expect(await callsOf('started')).toEqual([fixture.newSha]);
  });

  describe('PM2 配置有语法错误时停机前拒绝', () => {
    const CONFIG = 'deploy/ecosystem.config.cjs';
    const broken = async () => (await fixture.read(CONFIG))
      .replace("const cwd = '/var/www/print-shop-erp';", 'const cwd = /srv/print shop;');

    async function expectRefusedOnline(configPath: string) {
      const result = await fixture.run();

      expect((await callsOf('pm2')).filter((call) => /^(stop|startOrReload)/.test(call))).toEqual([]);
      expect(await callsOf('migrate')).toEqual([]);
      expect(result.code).not.toBe(0);
      expect(result.stderr).toContain(`PM2 配置无法加载：${configPath}`);
      expect(await readRelease()).toEqual(OLD);
    }

    it('部署目录里按本机修改的配置有错误', async () => {
      await writeFile(resolve(fixture.live, CONFIG), await broken());

      await expectRefusedOnline(resolve(fixture.live, CONFIG));
      expect((await callsOf('pnpm')).some((call) => call.endsWith('|build'))).toBe(false);
    });

    it('本机未修改，新版本的配置有错误', async () => {
      await writeFile(resolve(fixture.source, CONFIG), await broken());
      fixture.commit('broken config');

      await expectRefusedOnline(resolve(candidate(), CONFIG));
    });

    it('构建期间本机配置被改错', async () => {
      await writeFile(resolve(fixture.root, 'broken.cjs'), await broken());
      await fixture.hook('pnpm',
        `if [ "$*" = build ]; then cp '${fixture.root}/broken.cjs' '${fixture.live}/${CONFIG}'; fi`);

      await expectRefusedOnline(resolve(fixture.live, CONFIG));
    });

    it('本机未修改的旧配置有错误、新版本已修正时可以发布', async () => {
      const fixed = await fixture.read(CONFIG);
      await writeFile(resolve(fixture.source, CONFIG), await broken());
      fixture.commit('broken config');
      fixture.git(fixture.live, 'pull', '-q', '--ff-only');
      await writeFile(resolve(fixture.source, CONFIG), fixed);
      fixture.commit('fixed config');

      const result = await fixture.run();

      expect(result.code, result.stderr).toBe(0);
      expect(await fixture.read(CONFIG)).toBe(fixed);
    });
  });

  it('新版本会覆盖线上目录的改动或未跟踪文件时，停机前拒绝', async () => {
    await writeFile(resolve(fixture.source, 'added.txt'), 'from release\n');
    fixture.commit('add file');
    await writeFile(resolve(fixture.live, 'added.txt'), 'local only\n');

    const result = await fixture.run();

    expect(result.code).not.toBe(0);
    expect(await callsOf('pnpm')).toEqual([]);
    expect(await fixture.read('added.txt')).toBe('local only\n');
    expect(await readRelease()).toEqual(OLD);
  });

  it('候选目录位置已有其他内容时拒绝并原样保留', async () => {
    await mkdir(candidate());
    await writeFile(resolve(candidate(), 'keep.txt'), 'keep\n');

    const result = await fixture.run();

    expect(result.code).not.toBe(0);
    expect(result.stderr).toContain(candidate());
    expect(await readFile(resolve(candidate(), 'keep.txt'), 'utf8')).toBe('keep\n');
    expect(await readRelease()).toEqual(OLD);
  });
});

describe('停机窗口内失败后的停止结果（F177）', () => {
  const ALL_STOPPED = 'Web 与两个 worker 已确认停止';
  /** 三个进程启动后 PM2 返回失败码 9；pm2Hook 用 started 区分此后的停止与查询。 */
  async function failAfterStart(pm2Hook: string) {
    await fixture.hook('pm2', [
      'if [ "$1" = startOrReload ]; then',
      ...[WEB, LIGHT, HEAVY].map((name) => `  echo 4321 > '${fixture.pm2File(name)}'`),
      '  exit 9',
      'fi',
      `started() { grep -q '^pm2|startOrReload' '${fixture.root}/calls.log'; }`,
      pm2Hook,
    ].join('\n'));
    return fixture.run();
  }

  it('三个进程都确认停止时如实提示并保留失败码', async () => {
    const result = await failAfterStart(':');

    expect(result.code).toBe(9);
    expect(result.stderr).toContain(ALL_STOPPED);
    const pm2Calls = await callsOf('pm2');
    const afterStart = pm2Calls.slice(pm2Calls.findIndex((call) => call.startsWith('startOrReload')));
    for (const name of [WEB, LIGHT, HEAVY]) {
      expect(afterStart).toContain(`stop ${name}`);
      expect((await readFile(fixture.pm2File(name), 'utf8')).trim()).toBe('0');
    }
  });

  it('停止命令全部失败且进程仍在运行时，逐个列出进程和 PID，不再声称已停止', async () => {
    const result = await failAfterStart('if [ "$1" = stop ] && started; then exit 1; fi');

    expect(result.code).toBe(9);
    expect(result.stderr).not.toContain(ALL_STOPPED);
    expect(result.stderr).not.toMatch(/已保持停止/);
    for (const name of [WEB, LIGHT, HEAVY]) {
      expect(result.stderr).toMatch(new RegExp(`${name}：仍在运行（PID 4321）`));
    }
    expect(result.stderr).toContain('pm2 stop');
  });

  it('只有一个进程停止失败时，仍停止其余进程并只列出该进程', async () => {
    const result = await failAfterStart(`if [ "$1 $2" = "stop ${WEB}" ] && started; then exit 1; fi`);

    expect(result.code).toBe(9);
    expect(result.stderr).not.toContain(ALL_STOPPED);
    expect(result.stderr).toMatch(new RegExp(`${WEB}：仍在运行`));
    expect(result.stderr).not.toContain(`${LIGHT}：仍在运行`);
    expect(result.stderr).toContain(`已确认停止：${LIGHT} ${HEAVY}`);
    expect((await readFile(fixture.pm2File(LIGHT), 'utf8')).trim()).toBe('0');
    expect((await readFile(fixture.pm2File(HEAVY), 'utf8')).trim()).toBe('0');
  });

  it('停止命令成功但进程仍有 PID，或无法查询状态，都不算停止', async () => {
    const result = await failAfterStart([
      `if [ "$1 $2" = "pid ${HEAVY}" ] && started; then exit 1; fi`,
      `if [ "$1 $2" = "pid ${LIGHT}" ] && started; then echo 8765 > '${fixture.pm2File(LIGHT)}'; fi`,
    ].join('\n'));

    expect(result.code).toBe(9);
    expect(result.stderr).toMatch(new RegExp(`${LIGHT}：仍在运行（PID 8765）`));
    expect(result.stderr).toMatch(new RegExp(`${HEAVY}：无法查询状态`));
    expect(result.stderr).toContain(`已确认停止：${WEB}`);
    expect(result.stderr).not.toContain(ALL_STOPPED);
  });

  it('停止命令失败、当时没有 PID 但仍在 PM2 注册的进程可能被重新启动，不算停止', async () => {
    const result = await failAfterStart(
      `if [ "$1 $2" = "stop ${WEB}" ] && started; then echo 0 > '${fixture.pm2File(WEB)}'; exit 1; fi`,
    );

    expect(result.code).toBe(9);
    expect(result.stderr).toMatch(new RegExp(`${WEB}：停止命令失败`));
    expect(result.stderr).not.toContain(ALL_STOPPED);
  });
});

describe('就绪等待上限（F178）', () => {
  /** 本机就绪服务；respond 决定第几次请求如何回答。用真实 curl 访问。 */
  async function runWithReadyServer(
    respond: (response: ServerResponse, attempt: number) => void, env: Record<string, string> = {},
  ) {
    let attempts = 0;
    const server = createServer((_request, response) => { attempts += 1; respond(response, attempts); });
    await new Promise<void>((done) => { server.listen(0, '127.0.0.1', done); });
    const { port } = server.address() as AddressInfo;
    await fixture.useRealCurl();
    let safety: NodeJS.Timeout | undefined;
    try {
      const result = await fixture.run({
        HEALTH_URL: `http://127.0.0.1:${port}/api/health/ready`,
        DEPLOY_READY_REQUEST_SECONDS: '1', DEPLOY_READY_MAX_SECONDS: '5', ...env,
      }, (kill) => { safety = setTimeout(() => kill('SIGTERM'), 30_000); });
      return { ...result, attempts };
    } finally {
      clearTimeout(safety);
      server.closeAllConnections();
      await new Promise((done) => { server.close(done); });
    }
  }

  it.each([
    { name: '建立连接后没有响应', respond: () => {} },
    { name: '返回 200 但内容一直不结束', respond: (response: ServerResponse) => {
      response.writeHead(200); response.write('{');
    } },
  ])('就绪请求$name时会再次尝试，到达总时限后进入失败处理并停止进程', async ({ respond }) => {
    const result = await runWithReadyServer(respond);

    expect(result.code, result.stderr).toBe(1);
    expect(result.attempts).toBeGreaterThan(1);
    expect(result.stderr).toContain('5 秒内未就绪');
    expect(result.stderr).toContain('Web 与两个 worker 已确认停止');
  });

  it('第一次请求无响应、之后恢复时可以完成发布', async () => {
    const result = await runWithReadyServer((response, attempt) => {
      if (attempt > 1) response.end('{}');
    });

    expect(result.code, result.stderr).toBe(0);
    expect(result.attempts).toBe(2);
  });

  it('持续返回 503 时在总时限后失败', async () => {
    const result = await runWithReadyServer((response) => { response.writeHead(503).end('{}'); },
      { DEPLOY_READY_MAX_SECONDS: '3' });

    expect(result.code).toBe(1);
    expect(result.stderr).toContain('3 秒内未就绪');
  });

  it.each([
    ['DEPLOY_READY_REQUEST_SECONDS', '0'], ['DEPLOY_READY_REQUEST_SECONDS', '1.5'],
    ['DEPLOY_READY_MAX_SECONDS', 'abc'], ['DEPLOY_READY_MAX_SECONDS', '601'],
  ])('时限设置无效时停机前拒绝：%s=%s', async (name, value) => {
    const result = await fixture.run({ [name]: value });

    expect(result.code).toBe(1);
    expect(result.stderr).toContain(name);
    expect(await fixture.calls()).toEqual([]);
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
