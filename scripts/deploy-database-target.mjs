#!/usr/bin/env node
/**
 * 确定本次发布唯一的数据库地址，供预检与迁移使用。
 *
 *   NODE_ENV=production node scripts/deploy-database-target.mjs <PM2 进程名>...
 *
 * Web 与 worker 按 @next/env 的生产优先级读取环境文件，PM2 已记录的进程变量优先于文件。
 * 三个进程、环境文件和执行命令时传入的地址必须一致，否则退出码为 1。
 * 标准输出只有连接串，由调用脚本捕获；提示不含账号和密码。
 */
import nextEnv from '@next/env';
import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');

function refuse(message) {
  console.error(`[deploy-database] ${message}`);
  process.exit(1);
}

function describeTarget(value) {
  try {
    const url = new URL(value);
    if (!['postgres:', 'postgresql:'].includes(url.protocol)) return null;
    return `${url.hostname}:${url.port || '5432'}${url.pathname}`;
  } catch {
    return null;
  }
}

/** pm2 jlist 可能先打印守护进程提示，最后一行才是 JSON 数组。 */
function readPm2Processes() {
  try {
    const output = execFileSync('pm2', ['jlist'], {
      encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
    });
    const rows = JSON.parse(output.trim().split('\n').at(-1) ?? '');
    if (!Array.isArray(rows)) throw new TypeError('unexpected pm2 jlist output');
    return rows;
  } catch {
    return refuse('无法读取 PM2 进程记录，不能确认运行中的数据库。请先确认 pm2 jlist 可以执行。');
  }
}

const fromShell = process.env.DATABASE_URL;
delete process.env.DATABASE_URL;
nextEnv.loadEnvConfig(root, false, { info() {}, error: console.error });
const target = process.env.DATABASE_URL;

if (!target) {
  refuse('环境文件没有设置 DATABASE_URL，Web 与 worker 启动后无法确定数据库。请写入 .env 或 .env.production。');
}
const label = describeTarget(target);
if (!label) refuse('环境文件中的 DATABASE_URL 不是有效的 PostgreSQL 地址。');
if (fromShell && fromShell !== target) {
  refuse(`执行命令时传入的 DATABASE_URL 与环境文件（${label}）不同。请取消该变量，或先改正环境文件。`);
}

const names = new Set(process.argv.slice(2));
const different = readPm2Processes()
  .filter((row) => names.has(row?.name))
  .filter((row) => {
    const recorded = row.pm2_env?.env?.DATABASE_URL ?? row.pm2_env?.DATABASE_URL;
    return recorded !== undefined && recorded !== target;
  })
  .map((row) => row.name);
if (different.length > 0) {
  refuse(
    `PM2 为 ${[...new Set(different)].join('、')} 记录的 DATABASE_URL 与环境文件（${label}）不同。` +
      '请确认正确的数据库，并让 PM2 记录与环境文件一致后再发布。',
  );
}

console.error(`[deploy-database] 本次发布使用数据库 ${label}`);
process.stdout.write(target);
