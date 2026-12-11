// Opt-in report reads only. Never prints credentials or report rows.
import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:net';
import { spawn } from 'node:child_process';

const reportKey = process.env.APPLOVIN_REPORT_KEY;
const allowed = process.env.TEST_PACKAGE_NAME;
const denied = process.env.TEST_DENIED_PACKAGE_NAME;
const platform = process.env.TEST_PLATFORM || 'android';
const day = process.env.TEST_DATE || new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
const endpoints = ['GET /maxReport'];
let checks = 0, child, directory, clientKey, otherKey, portfolioKey, logs = '';
const shutdown = new AbortController();
const interrupt = () => { shutdown.abort(); child?.kill('SIGTERM'); };
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, interrupt);
const digest = body => createHash('sha256').update(body).digest('hex');
function check(label, condition) {
  if (!condition) { const error = new Error(label); error.safeLabel = label; throw error; }
  checks++; console.log(`PASS ${label}`);
}
async function get(url, params = [], headers = {}) {
  const target = new URL(url);
  target.search = new URLSearchParams(params).toString();
  const r = await fetch(target, { headers, redirect: 'manual', signal: AbortSignal.any([shutdown.signal, AbortSignal.timeout(40_000)]) });
  const body = Buffer.from(await r.arrayBuffer());
  return { status: r.status, headers: r.headers, body, json: () => JSON.parse(body) };
}
function results(r) { const data = r.json(); assert.equal(data.code, 200); assert.equal(data.count, data.results.length); return data.results; }
async function stopChild() {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit'); child.kill('SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), 5000); timer.unref();
  try { await exited; } finally { clearTimeout(timer); }
}
try {
  check('required environment is valid', Boolean(reportKey?.trim() && process.env.APPLOVIN_MANAGEMENT_KEY === undefined && allowed && denied && allowed !== denied &&
    [allowed, denied].every(p => /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(p)) && ['android', 'ios', 'fireos'].includes(platform) && /^\d{4}-\d{2}-\d{2}$/.test(day)));
  const common = [['start', day], ['end', day], ['columns', 'day,package_name,platform,impressions,estimated_revenue'], ['sort_package_name', 'ASC']];
  const directReport = (pkg, format = 'json', extra = []) => get('https://r.applovin.com/maxReport',
    [...common, ['format', format], ['filter_package_name', pkg], ['filter_platform', platform], ['api_key', reportKey], ...extra]);
  for (const [label, pkg] of [['allowed', allowed], ['denied', denied]]) {
    const r = await directReport(pkg);
    check(`direct ${label} package has data`, r.status === 200 && results(r).length > 0 && results(r).every(row => row.package_name === pkg && row.platform.toLowerCase() === platform));
  }
  directory = await mkdtemp(join(tmpdir(), 'applovin-proxy-test-'));
  const config = join(directory, 'access-keys.json');
  [clientKey, otherKey, portfolioKey] = Array.from({ length: 3 }, () => randomBytes(32).toString('hex'));
  const permission = packages => ({ apps: packages.map(package_name => ({ platform, package_name })), endpoints });
  await writeFile(config, JSON.stringify({ [clientKey]: permission([allowed]), [otherKey]: permission([denied]), [portfolioKey]: permission([allowed, denied]) }), { mode: 0o600 });
  const reservation = createServer(); reservation.listen(0, '127.0.0.1'); await once(reservation, 'listening');
  const port = reservation.address().port; await new Promise(resolve => reservation.close(resolve));
  child = spawn(process.execPath, [fileURLToPath(new URL('../server.js', import.meta.url))], {
    env: { ...process.env, ACCESS_KEYS_FILE: config, PORT: String(port), HOST: '127.0.0.1', BASE_PATH: '/max-proxy/v1' }, stdio: ['ignore', 'pipe', 'pipe'],
  });
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('startup timeout')), 5000);
    const finish = fn => value => { clearTimeout(timer); fn(value); };
    child.once('error', finish(reject)); child.once('exit', finish(() => reject(new Error('proxy exited'))));
    child.stdout.on('data', chunk => { logs += chunk.toString(); if (logs.includes(`Listening on port ${port}`)) finish(resolve)(); });
    child.stderr.on('data', chunk => { logs += chunk.toString(); });
  });
  shutdown.signal.throwIfAborted();
  const base = `http://127.0.0.1:${port}/max-proxy/v1`;
  const proxy = (path, params = [], key = clientKey) => get(base + path, params, key ? { 'Api-Key': key } : {});
  const health = await proxy('/_proxy/health', [], null);
  check('unauthenticated health', health.status === 200 && health.json().status === 'ok');
  for (const format of ['json', 'csv']) {
    const params = [...common, ['format', format]];
    const expected = await directReport(allowed, format);
    const header = await proxy('/maxReport', params);
    const query = await proxy('/maxReport', [...params, ['api_key', clientKey]], null);
    check(`${format} native body and content type match direct AppLovin`, header.status === 200 && header.headers.get('content-type') === expected.headers.get('content-type') && digest(header.body) === digest(expected.body));
    check(`${format} header and query authentication are identical`, query.status === 200 && digest(query.body) === digest(header.body));
    check(`${format} response is private and contains no keys`, header.headers.get('cache-control') === 'no-store' && [reportKey, clientKey].every(key => !header.body.includes(key)));
  }
  const portfolio = await proxy('/maxReport', [...common, ['format', 'json']], portfolioKey);
  const directPortfolio = await directReport(`${allowed},${denied}`);
  check('unfiltered portfolio returns every scoped app with native aggregation', portfolio.status === 200 && new Set(results(portfolio).map(row => row.package_name)).size === 2 && digest(portfolio.body) === digest(directPortfolio.body));
  const acceptanceColumns = [['start', day], ['end', day], ['columns', 'day,package_name,platform,impressions'], ['format', 'json']];
  const acceptance = await proxy('/maxReport', acceptanceColumns, portfolioKey);
  check('acceptance query with package_name and platform columns returns every scoped app', acceptance.status === 200 && new Set(results(acceptance).map(row => row.package_name)).size === 2);
  const second = await proxy('/maxReport', [...common, ['format', 'json']], otherKey);
  check('second consumer remains isolated', second.status === 200 && results(second).every(row => row.package_name === denied));
  const precedence = await proxy('/maxReport', [...common, ['format', 'json'], ['api_key', otherKey]]);
  check('header takes precedence over query auth', precedence.status === 200 && results(precedence).every(row => row.package_name === allowed));
  for (const [label, query, key, expected] of [
    ['missing key', [], null, 401], ['unknown key', [], 'unknown', 401],
    ['other package', [['filter_package_name', denied]], clientKey, 403],
    ['other platform', [['filter_platform', platform === 'ios' ? 'android' : 'ios']], clientKey, 403],
    ['duplicate package', [['filter_package_name', allowed], ['filter_package_name', denied]], clientKey, 400],
    ['missing identity columns', [['columns', 'day,impressions']], clientKey, 400],
  ]) {
    const base = query.some(([name]) => name === 'columns') ? common.filter(([name]) => name !== 'columns') : common;
    const r = await proxy('/maxReport', [...base, ['format', 'json'], ...query], key);
    check(`reject ${label}`, r.status === expected && r.headers.get('x-proxy-error') === '1');
  }
  const invalid = [...common.filter(([name]) => name !== 'columns'), ['columns', 'day,package_name,platform,not_a_real_column'], ['format', 'json']];
  const directError = await get('https://r.applovin.com/maxReport', [...invalid, ['filter_package_name', allowed], ['filter_platform', platform], ['api_key', reportKey]]);
  const proxyError = await proxy('/maxReport', invalid);
  check('native upstream errors preserve status and payload', directError.status >= 400 && directError.status === proxyError.status && digest(directError.body) === digest(proxyError.body));

  await stopChild();
  check('logs contain no credentials', [reportKey, clientKey, otherKey, portfolioKey].every(value => !logs.includes(value)));
  console.log(`${checks} live checks passed for ${day}. Report reads only; no account settings changed.`);
} catch (error) {
  console.error(`Live test failed: ${error.safeLabel || error.name || 'unexpected error'}`); process.exitCode = 1;
} finally {
  await stopChild(); if (directory) await rm(directory, { recursive: true, force: true });
  for (const signal of ['SIGINT', 'SIGTERM']) process.off(signal, interrupt);
}
