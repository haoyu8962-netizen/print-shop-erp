import { execFileSync, spawn } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { chmod, cp, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, resolve } from 'node:path';

export const WEB = 'print-shop-erp';
export const LIGHT = 'print-shop-erp-worker-light';
export const HEAVY = 'print-shop-erp-worker-heavy';
export const PROCESS_NAMES = [WEB, LIGHT, HEAVY];

const REPOSITORY_FILES = [
  'deploy/update.sh',
  'deploy/ecosystem.config.cjs',
  'scripts/deploy-database-target.mjs',
];

/**
 * 输出当前目录中的命令实际读到的数据库地址。
 * cli 与 prisma.config.ts、维护脚本相同，只读取 .env；runtime 与 next start、后台 worker 相同，
 * 按生产优先级读取全部环境文件。两者都以已有进程变量优先。
 */
const READ_DATABASE = `
const load = (name) => require(require.resolve(name, { paths: [process.cwd()] }));
if (process.argv[2] === 'cli') load('dotenv').config({ quiet: true });
else load('@next/env').loadEnvConfig(process.cwd(), false, { info() {}, error() {} });
process.stdout.write(process.env.DATABASE_URL ?? '');
`;

export type ReleaseFixture = Awaited<ReturnType<typeof createReleaseFixture>>;

/**
 * 在临时目录建立远端仓库、线上目录和假命令，运行仓库里真正的 update.sh。
 * Git 与环境文件解析使用真实实现；依赖安装、构建、迁移、PM2、ss 均为本地假命令。
 */
export async function createReleaseFixture() {
  const root = realpathSync(await mkdtemp(resolve(tmpdir(), 'erp-update-sh-')));
  const bin = resolve(root, 'bin');
  const origin = resolve(root, 'origin.git');
  const source = resolve(root, 'source');
  const live = resolve(root, 'live');
  const pm2 = resolve(root, 'pm2');
  const calls = resolve(root, 'calls.log');
  const hooks = resolve(root, 'hooks');
  for (const directory of [bin, pm2, hooks, source]) await mkdir(directory, { recursive: true });

  const git = (cwd: string, ...args: string[]) => execFileSync('git', [
    '-c', 'user.name=fixture', '-c', 'user.email=fixture@example.test',
    '-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main', ...args,
  ], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();

  git(root, 'init', '--bare', '-q', origin);
  git(source, 'init', '-q');
  for (const file of REPOSITORY_FILES) {
    if (!existsSync(resolve(file))) continue;
    await mkdir(dirname(resolve(source, file)), { recursive: true });
    await cp(resolve(file), resolve(source, file));
  }
  await writeFile(resolve(source, '.gitignore'), '/node_modules\n/.next/\n/generated\n.env*\n');
  await writeFile(resolve(source, 'release.txt'), 'old\n');
  const commit = (message: string) => {
    git(source, 'add', '.');
    git(source, 'commit', '-q', '-m', message);
    git(source, 'push', '-q', origin, 'HEAD:refs/heads/main');
    return git(source, 'rev-parse', 'HEAD');
  };
  const oldSha = commit('old release');
  git(root, 'clone', '-q', origin, live);
  await writeFile(resolve(source, 'release.txt'), 'new\n');
  const newSha = commit('new release');

  // 线上目录已有旧版本的依赖、生成文件和静态资源。
  for (const directory of ['node_modules', 'generated', '.next/static']) {
    await mkdir(resolve(live, directory), { recursive: true });
  }
  await writeFile(resolve(live, 'node_modules/release'), 'old\n');
  await writeFile(resolve(live, 'generated/release'), 'old\n');
  await writeFile(resolve(live, '.next/static/app.css'), 'old\n');

  const modules = resolve('node_modules');
  await writeFile(resolve(root, 'read-database.cjs'), READ_DATABASE);
  const readDatabase = `'${process.execPath}' '${root}/read-database.cjs'`;
  const log = (text: string) => `printf '%s\\n' "${text}" >> '${calls}'`;
  const runHook = (name: string) => `if [ -x '${hooks}/${name}' ]; then '${hooks}/${name}' "$@" || exit $?; fi`;
  const stubs: Record<string, string> = {
    node: [
      'case "$*" in',
      `  *check-env.mjs*) ${log(`check-env|$(${readDatabase} runtime)`)} ;;`,
      '  *deploy-jobs-gate.mjs*) ;;',
      `  *) exec '${process.execPath}' "$@" ;;`,
      'esac',
    ].join('\n'),
    pnpm: [
      log('pnpm|$PWD|$*'),
      runHook('pnpm'),
      'case "$*" in',
      '  install*)',
      '    mkdir -p node_modules; echo new > node_modules/release',
      `    for name in @next dotenv; do [ -e "node_modules/$name" ] || ln -s '${modules}'/$name "node_modules/$name"; done ;;`,
      '  "exec prisma generate") mkdir -p generated; echo new > generated/release ;;',
      '  build) rm -rf .next; mkdir -p .next/static; echo new > .next/static/app.css ;;',
      // 真实检查脚本会引用生成的 Prisma Client。
      `  *--check-applied) [ -e generated/release ] || { echo '缺少 generated' >&2; exit 1; }; ${log(`check-applied|$(${readDatabase} cli)`)} ;;`,
      `  "exec prisma migrate deploy") ${log(`migrate|$(${readDatabase} cli)`)} ;;`,
      'esac',
    ].join('\n'),
    // 每个已注册进程对应一个文件，内容为当前 PID；<名称>.env 保存 PM2 记录的数据库地址。
    pm2: [
      log('pm2|$*'),
      runHook('pm2'),
      'case "$1" in',
      `  jlist) exec '${process.execPath}' '${root}/pm2-jlist.cjs' ;;`,
      `  describe) [ -f '${pm2}'/"$2" ] ;;`,
      `  pid) if [ -f '${pm2}'/"$2" ]; then cat '${pm2}'/"$2"; else echo; fi ;;`,
      `  stop) [ -f '${pm2}'/"$2" ] || exit 1; echo 0 > '${pm2}'/"$2" ;;`,
      '  startOrReload)',
      `    for name in ${PROCESS_NAMES.join(' ')}; do`,
      `      echo 4321 > '${pm2}'/"$name"`,
      `      if [ -f '${pm2}'/"$name.env" ]; then value="$(cat '${pm2}'/"$name.env")";`,
      `      else value="$(env -u DATABASE_URL NODE_ENV=production ${readDatabase} runtime)"; fi`,
      `      ${log('runtime|$value')}`,
      '    done',
      `    ${log('started|${APP_VERSION-<unset>}')} ;;`,
      'esac',
    ].join('\n'),
    curl: `${log('curl|$*')}\n${runHook('curl')}`,
    ss: 'echo "LISTEN 0 511 127.0.0.1:3000 0.0.0.0:*"',
  };
  for (const [name, body] of Object.entries(stubs)) {
    await writeFile(resolve(bin, name), `#!/bin/sh\n${body}\n`);
    await chmod(resolve(bin, name), 0o755);
  }
  await writeFile(resolve(root, 'pm2-jlist.cjs'), [
    "const { existsSync, readFileSync } = require('node:fs');",
    `const rows = ${JSON.stringify(PROCESS_NAMES)}.filter((name) => existsSync('${pm2}/' + name)).map((name) => ({`,
    `  name, pm2_env: { env: existsSync('${pm2}/' + name + '.env')`,
    `    ? { DATABASE_URL: readFileSync('${pm2}/' + name + '.env', 'utf8') } : {} },`,
    '}));',
    "console.log('[PM2] Spawning PM2 daemon');",
    'console.log(JSON.stringify(rows));',
  ].join('\n'));
  for (const name of PROCESS_NAMES) await writeFile(resolve(pm2, name), '1234\n');

  return {
    root, live, source, oldSha, newSha, git, commit,
    liveHead: () => git(live, 'rev-parse', 'HEAD'),
    read: (file: string) => readFile(resolve(live, file), 'utf8'),
    pm2File: (name: string) => resolve(pm2, name),
    calls: async () => (existsSync(calls) ? (await readFile(calls, 'utf8')).trim().split('\n') : []),
    useRealCurl: () => rm(resolve(bin, 'curl')),
    /** 在假命令执行前运行的脚本；非零退出码会作为该命令的结果。 */
    async hook(command: 'pnpm' | 'pm2' | 'curl', body: string) {
      await writeFile(resolve(hooks, command), `#!/bin/sh\n${body}\n`);
      await chmod(resolve(hooks, command), 0o755);
    },
    run(env: Record<string, string> = {}, onStart?: (kill: (signal: NodeJS.Signals) => void) => void) {
      return new Promise<{ code: number | null; stdout: string; stderr: string; elapsedMs: number }>((done, reject) => {
        const startedAt = performance.now();
        const child = spawn('bash', [resolve(live, 'deploy/update.sh')], {
          env: {
            PATH: `${bin}:/usr/bin:/bin`, HOME: root, NODE_ENV: 'test',
            // UTF-8 语言环境能发现变量名紧跟中文时的展开错误。
            LC_ALL: 'en_US.UTF-8', GIT_CONFIG_NOSYSTEM: '1', ...env,
          },
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: true,
        });
        let stdout = '';
        let stderr = '';
        child.stdout.setEncoding('utf8').on('data', (chunk: string) => { stdout += chunk; });
        child.stderr.setEncoding('utf8').on('data', (chunk: string) => { stderr += chunk; });
        child.once('error', reject);
        child.once('close', (code) => done({ code, stdout, stderr, elapsedMs: performance.now() - startedAt }));
        onStart?.((signal) => { process.kill(-child.pid!, signal); });
      });
    },
    cleanup: () => rm(root, { recursive: true, force: true }),
  };
}
