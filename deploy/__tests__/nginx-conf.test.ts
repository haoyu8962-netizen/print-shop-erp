import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// CI 里没有 nginx，CLAUDE.md 也明确不引入 Docker，所以这里做的是**文本结构契约**
// 断言，不是 nginx 语义校验。它挡不住语法错误（那要靠部署时的 `nginx -t`），
// 但能挡住「有人把登录限流改回只挂 callback URL」这类回归——那次回归的代价是
// 登录爆破完全无限流，而且从外部看不出任何异常（全是 200）。
const conf = readFileSync(
  path.join(process.cwd(), 'deploy', 'nginx.conf.example'),
  'utf8',
);

// 80 端口那个 server 里也有一个 `location / {`（只 return 301）。断言必须落在
// HTTPS server 上，否则 `location /` 的 proxy_set_header 检查会命中那个空壳块。
const httpsServer = conf.slice(conf.indexOf('listen 443'));

/**
 * 截取一个 location 块的块体。文件内的 location 块没有嵌套花括号，
 * 所以「下一处 4 空格缩进的 `}`」就是块尾。
 */
function locationBody(header: string): string {
  const start = httpsServer.indexOf(header);
  if (start < 0) {
    throw new Error(`nginx.conf.example 里找不到 ${header}`);
  }
  const end = httpsServer.indexOf('\n    }', start);
  if (end < 0) {
    throw new Error(`${header} 的块体没有以 4 空格缩进的 } 收尾`);
  }
  return httpsServer.slice(start, end);
}

// 漏任何一行都会静默出错：Host / X-Forwarded-Host 决定二维码与外协短链的域名，
// X-Forwarded-Proto 决定登录 cookie 的 Secure 标志与 base URL 会不会退化成
// localhost 死链。对齐空格数可以变，行本身不能少。
const PROXY_FORWARD_HEADERS: ReadonlyArray<readonly [string, string]> = [
  ['Host', '$host'],
  ['X-Forwarded-Host', '$host'],
  ['X-Forwarded-Proto', '$scheme'],
  ['X-Forwarded-For', '$proxy_add_x_forwarded_for'],
  ['X-Real-IP', '$remote_addr'],
];

function proxyHeaderPattern(name: string, value: string): RegExp {
  const escaped = (input: string) => input.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(
    `proxy_set_header\\s+${escaped(name)}\\s+${escaped(value)};`,
  );
}

describe('nginx.conf.example 登录限流契约', () => {
  it('把 erp_auth 限流挂在 /login —— 浏览器真正 POST 凭据的那个路径', () => {
    // 登录走 Server Action，<form action=""> 即当前 URL，凭据 POST 回 /login 本身。
    // 只挂 callback URL 等于没挂：浏览器一次都不会访问它。
    const login = locationBody('location = /login {');

    expect(login).toMatch(/limit_req\s+zone=erp_auth\s+burst=5\s+nodelay;/);
    expect(login).toMatch(/limit_req_status\s+429;/);
  });

  it('用 map $request_method 生成限流 key，让 GET /login 完全豁免', () => {
    const mapStart = conf.indexOf('map $request_method $erp_auth_limit_key');
    expect(mapStart).toBeGreaterThan(-1);

    const mapEnd = conf.indexOf('\n}', mapStart);
    expect(mapEnd).toBeGreaterThan(mapStart);
    const mapBody = conf.slice(mapStart, mapEnd);

    // 空 key 的请求不计数（nginx 官方语义），于是 GET / RSC 预取不受限流影响。
    expect(mapBody).toMatch(/default\s+"";/);
    expect(mapBody).toMatch(/POST\s+\$binary_remote_addr;/);

    expect(conf).toMatch(
      /limit_req_zone\s+\$erp_auth_limit_key\s+zone=erp_auth:10m\s+rate=10r\/m;/,
    );

    // 防止有人把 map 撤回去：那样 GET /login 会重新计数，未登录用户被
    // layout redirect 到登录页点几下就会看到登录页自己返回 429，无法自救。
    expect(conf).not.toMatch(
      /limit_req_zone\s+\$binary_remote_addr\s+zone=erp_auth/,
    );

    // erp_heavy 仍按客户端 IP 限流会渲染的 PDF 请求，key 见下方 PDF 限流用例。
    expect(conf).toMatch(
      /limit_req_zone\s+\$erp_pdf_render_key\s+zone=erp_heavy:10m\s+rate=10r\/m;/,
    );
  });

  it('保留 callback 块做纵深防御，并与 /login 共用同一个令牌桶', () => {
    // 该路由确实挂载在 app/api/auth/[...nextauth]/route.ts 上、可被脚本直接爆破。
    // 共用同一个桶：换条路径不该给攻击者一份新配额。
    const callback = locationBody('location = /api/auth/callback/credentials {');

    expect(callback).toMatch(/limit_req\s+zone=erp_auth\s+burst=5\s+nodelay;/);
    expect(callback).toMatch(/limit_req_status\s+429;/);
  });

  it.each([
    ['location = /login {'],
    ['location = /api/auth/callback/credentials {'],
    ['location / {'],
  ])('%s 转发全部 5 个反代头', (header) => {
    const body = locationBody(header);

    for (const [name, value] of PROXY_FORWARD_HEADERS) {
      expect(body).toMatch(proxyHeaderPattern(name, value));
    }
  });
});

/** 读取示例里 PDF location 的限流配置，按 nginx limit_req（nodelay）的漏桶规则模拟同一来源的请求。 */
function pdfRateLimiter() {
  const zones = new Map([...conf.matchAll(/limit_req_zone\s+\$(\S+)\s+zone=(\w+):\S+\s+rate=(\d+)r\/m;/g)]
    .map(([, key, zone, rate]) => [zone, { key, perSecond: Number(rate) / 60 }]));
  const pdf = locationBody('location ~ ^/api/orders/[^/]+/pdf$ {');
  const limits = [...pdf.matchAll(/limit_req\s+zone=(\w+)\s+burst=(\d+)\s+nodelay;/g)].map(([, zone, burst]) => {
    const config = zones.get(zone);
    if (!config) throw new Error(`缺少 ${zone} 的 limit_req_zone`);
    return { ...config, burst: Number(burst), excess: 0, last: null as number | null };
  });
  // 只支持本文件用到的变量：客户端地址、原始查询串 $args、$arg_名称（与 nginx 相同，参数名不分大小写），
  // 以及由它们组成的 map（先比完全相同的值，再按顺序比 ~ 正则，最后取 default）。
  const unquote = (value: string) => value.replace(/^"(.*)"$/, '$1');
  const variableValue = (name: string, url: URL): string => {
    if (name === 'binary_remote_addr') return 'client';
    if (name === 'args') return url.search.slice(1);
    const arg = name.match(/^arg_(\w+)$/);
    if (arg) return url.search.slice(1).split('&').map((pair) => pair.split('='))
      .find(([key]) => key.toLowerCase() === arg[1].toLowerCase())?.[1] ?? '';
    const map = conf.match(new RegExp(`map\\s+("[^"]*"|\\S+)\\s+\\$${name}\\s*\\{([^}]*)\\}`));
    if (!map) throw new Error(`缺少 ${name} 的 map`);
    const source = interpolate(unquote(map[1]), url);
    const entries = [...map[2].matchAll(/^\s*("[^"]*"|\S+)\s+("[^"]*"|\S+);/gm)].map(([, key, target]) => [unquote(key), target] as const);
    const target = entries.find(([key]) => key === source)?.[1]
      ?? entries.find(([key]) => key.startsWith('~') && new RegExp(key.slice(1)).test(source))?.[1]
      ?? entries.find(([key]) => key === 'default')?.[1] ?? '';
    return interpolate(unquote(target), url);
  };
  const interpolate = (template: string, url: URL) => template.replace(/\$(\w+)/g, (_, name: string) => variableValue(name, url));
  const keyFor = (variable: string, url: URL) => variableValue(variable, url);
  return (seconds: number, path: string) => {
    const url = new URL(path, 'https://erp.test');
    const counted = limits.filter((limit) => keyFor(limit.key, url) !== '');
    // 与 ngx_http_limit_req 相同：首个请求的超额为 0，之后按速率扣减再加 1，超过 burst 即拒绝且不记账。
    const next = counted.map((limit) => limit.last === null ? 0 : Math.max(limit.excess - limit.perSecond * (seconds - limit.last) + 1, 0));
    if (counted.some((limit, index) => next[index] > limit.burst)) return 429;
    counted.forEach((limit, index) => { limit.excess = next[index]; limit.last = seconds; });
    return 200;
  };
}

describe('nginx.conf.example PDF 限流', () => {
  it('等待页两分钟内每 3 秒查询一次，完成后打开 PDF，都不会收到 429', () => {
    const request = pdfRateLimiter();
    const statuses = [request(0, '/api/orders/o1/pdf')];
    for (let second = 3; second <= 120; second += 3) statuses.push(request(second, '/api/orders/o1/pdf?jobId=j1&status=1'));
    statuses.push(request(121, '/api/orders/o1/pdf?jobId=j1'));
    expect(statuses.filter((status) => status === 429)).toEqual([]);
  });

  it('同一来源两个等待页同时查询也不会收到 429', () => {
    const request = pdfRateLimiter();
    const statuses = [request(0, '/api/orders/o1/pdf'), request(1, '/api/orders/o2/pdf')];
    for (let second = 3; second <= 120; second += 3) {
      statuses.push(request(second, '/api/orders/o1/pdf?jobId=j1&status=1'), request(second + 1, '/api/orders/o2/pdf?jobId=j2&status=1'));
    }
    expect(statuses.filter((status) => status === 429)).toEqual([]);
  });

  it('会触发渲染的请求仍按 10 次每分钟限流，带 jobId 的取回请求单独计数', () => {
    const request = pdfRateLimiter();
    const renders = Array.from({ length: 4 }, (_, index) => request(index, '/api/orders/o1/pdf?regenerate=1'));
    expect(renders).toEqual([200, 200, 200, 429]);
    // 带 jobId 的请求只取回已有任务，不会渲染；它们单独计数，也不占渲染额度。
    expect(request(4, '/api/orders/o1/pdf?jobId=j1')).toBe(200);
    expect(request(5, '/api/orders/o1/pdf')).toBe(429);
  });

  it.each(['JOBID', 'jobid', 'JobId'])('参数名写成 %s 的重新生成请求仍按渲染请求计数', (name) => {
    // 应用只认区分大小写的 jobId，这类请求在应用里会新建渲染，不能计入任务查询的额度。
    const request = pdfRateLimiter();
    const renders = Array.from({ length: 4 }, (_, index) => request(index, `/api/orders/o1/pdf?${name}=1&regenerate=1`));
    expect(renders).toEqual([200, 200, 200, 429]);
  });

  it('同一来源五个等待页查询已被限流时，生成完成后的打开不受影响', () => {
    const request = pdfRateLimiter();
    const opens: number[] = [];
    for (let second = 3; second <= 120; second += 3) {
      for (let page = 0; page < 5; page += 1) request(second + page * 0.5, `/api/orders/o${page}/pdf?jobId=j${page}&status=1`);
      // 每轮查询之后都有一页完成并立即打开。
      opens.push(request(second + 2.6, `/api/orders/o${second % 5}/pdf?jobId=j${second % 5}`));
    }
    expect(request(121, '/api/orders/o1/pdf?jobId=j1&status=1')).toBe(429);
    expect(opens.filter((status) => status === 429)).toEqual([]);
  });
});

describe('nginx.conf.example CDR 下载 token 不落访问日志', () => {
  it('HTTPS server 的 access_log 使用遮蔽 CDR token 的 erp_redacted 格式', () => {
    // /api/cdr/bundles/<token> 的路径即凭证；默认 combined 格式会把它写进 access.log。
    expect(conf).toMatch(/~\^\/api\/cdr\/bundles\/\s+\/api\/cdr\/bundles\/\[token\];/);
    expect(conf).toMatch(/log_format\s+erp_redacted[^;]*\$erp_log_uri[^;]*;/);
    expect(conf).not.toMatch(/log_format\s+erp_redacted[^;]*\$request_uri/);
    expect(conf).not.toMatch(/log_format\s+erp_redacted[^;]*"\$request"/);
    expect(httpsServer).toMatch(/access_log\s+\S+\s+erp_redacted;/);
  });
});
