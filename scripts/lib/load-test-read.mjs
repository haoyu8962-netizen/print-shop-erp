/**
 * 读取压测的角色页面与响应汇总。
 * @typedef {{ url: string, status: number, durationMs: number, bytes: number, error: string | null, role?: string, contentType?: string }} HttpSample
 * @typedef {{ durationSeconds: number | null, p95LimitMs: number, p99LimitMs?: number } & Record<string, unknown>} HttpSummaryConfig
 */

/** 凭据未指定 paths 时各角色读取的页面。 @type {Record<string, string[]>} */
const DEFAULT_ROLE_PATHS = {
  ADMIN: ['/owner', '/orders'],
  SALES: ['/orders'],
  WORKER: ['/worker/tasks'],
};

/**
 * @param {string} role
 * @param {unknown} [configuredPaths]
 * @returns {string[]}
 */
export function rolePaths(role, configuredPaths) {
  const paths = configuredPaths ?? DEFAULT_ROLE_PATHS[role];
  if (!Array.isArray(paths) || paths.length === 0) {
    throw new Error(`No read paths configured for role ${role}`);
  }
  for (const path of paths) {
    if (typeof path !== 'string' || !path.startsWith('/') || path.startsWith('//')) {
      throw new Error('Credential paths must start with one / and remain local');
    }
  }
  return paths;
}

/**
 * 计时前逐个会话打开它要读取的页面；任一页面不是正常的 200 页面就不开始压测。
 * @param {{ role: string, urls: URL[] }[]} targets
 * @param {(targetIndex: number, url: URL) => Promise<Pick<HttpSample, 'status' | 'error'>>} fetchPage
 */
export async function assertReadPages(targets, fetchPage) {
  /** @type {Set<string>} */
  const failures = new Set();
  for (const [index, target] of targets.entries()) {
    for (const url of target.urls) {
      const { status, error } = await fetchPage(index, url);
      if (status !== 200 || error !== null) {
        failures.add(`${target.role} ${url.pathname}: ${error ?? `HTTP ${status}`}`);
      }
    }
  }
  if (failures.size > 0) {
    throw new Error(`Read pages failed before timing started; ${[...failures].join('; ')}`);
  }
}

/**
 * @param {HttpSample[]} samples
 * @param {HttpSummaryConfig} configured
 */
export function summarizeHttpSamples(samples, configured) {
  const { p95LimitMs, p99LimitMs } = configured;
  const latencyMs = distribution(samples.map((sample) => sample.durationMs));
  const statuses = countBy(samples, (sample) => String(sample.status));
  const unexpectedErrors = samples.filter(
    (sample) => sample.status !== 200 || sample.error !== null,
  ).length;
  return {
    requests: samples.length,
    bytes: samples.reduce((sum, sample) => sum + sample.bytes, 0),
    statuses,
    unexpectedErrors,
    latencyMs,
    requestsPerSecond:
      configured.durationSeconds === null
        ? null
        : round(samples.length / configured.durationSeconds),
    byPath: summarizeHttpGroups(samples, (sample) => sample.url),
    byRole: summarizeHttpGroups(samples, (sample) => sample.role ?? 'UNKNOWN'),
    errors: countBy(
      samples.filter((sample) => sample.error),
      (sample) => sample.error,
    ),
    configured,
    thresholds: {
      p95LimitMs,
      ...(p99LimitMs === undefined ? {} : { p99LimitMs }),
      passed:
        unexpectedErrors === 0 &&
        latencyMs.p95 <= p95LimitMs &&
        (p99LimitMs === undefined || latencyMs.p99 <= p99LimitMs),
    },
  };
}

/**
 * @param {HttpSample[]} samples
 * @param {(sample: HttpSample) => string} keyFor
 */
function summarizeHttpGroups(samples, keyFor) {
  /** @type {Map<string, HttpSample[]>} */
  const groups = new Map();
  for (const sample of samples) {
    const key = String(keyFor(sample));
    const group = groups.get(key) ?? [];
    group.push(sample);
    groups.set(key, group);
  }
  return Object.fromEntries(
    [...groups.entries()].map(([path, group]) => [
      path,
      {
        requests: group.length,
        statuses: countBy(group, (sample) => String(sample.status)),
        unexpectedErrors: group.filter(
          (sample) => sample.status !== 200 || sample.error !== null,
        ).length,
        latencyMs: distribution(group.map((sample) => sample.durationMs)),
      },
    ]),
  );
}

/** @param {number[]} values */
export function distribution(values) {
  if (values.length === 0) {
    return { min: 0, mean: 0, p50: 0, p95: 0, p99: 0, max: 0 };
  }
  const sorted = [...values].sort((a, b) => a - b);
  return {
    min: round(sorted[0]),
    mean: round(sorted.reduce((sum, value) => sum + value, 0) / sorted.length),
    p50: round(quantile(sorted, 0.5)),
    p95: round(quantile(sorted, 0.95)),
    p99: round(quantile(sorted, 0.99)),
    max: round(sorted[sorted.length - 1]),
  };
}

/** @param {number[]} sorted @param {number} percentile */
function quantile(sorted, percentile) {
  const index = Math.max(0, Math.ceil(sorted.length * percentile) - 1);
  return sorted[index];
}

/**
 * @template T
 * @param {T[]} items
 * @param {(item: T) => unknown} keyFor
 * @returns {Record<string, number>}
 */
export function countBy(items, keyFor) {
  /** @type {Record<string, number>} */
  const counts = {};
  for (const item of items) {
    const key = String(keyFor(item));
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

/** @param {number} value */
function round(value) {
  return Math.round(value * 100) / 100;
}
