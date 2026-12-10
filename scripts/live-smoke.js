// Opt-in only: real requests to AppLovin, with no credentials or report bodies logged.
import assert from 'node:assert/strict';
import { randomBytes, createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:net';
import { spawn } from 'node:child_process';

const upstream = 'https://r.applovin.com/maxReport';
const key = process.env.APPLOVIN_API_KEY;
const allowed = process.env.TEST_PACKAGE_NAME;
const denied = process.env.TEST_DENIED_PACKAGE_NAME;
const day = process.env.TEST_DATE || new Date(Date.now() - 86_400_000).toISOString().slice(0, 10);
const packagePattern = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
let checks = 0;
let child;
let directory;
let logs = '';
let clientKey;
let otherKey;
const shutdown = new AbortController();
const interrupt = () => {
  shutdown.abort();
  if (child?.pid) child.kill('SIGTERM');
};
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, interrupt);

function check(label, condition) {
  if (!condition) {
    const error = new Error(label);
    error.safeLabel = label;
    throw error;
  }
  checks++;
  console.log(`PASS ${label}`);
}

async function get(base, params) {
  const url = new URL(base);
  url.search = new URLSearchParams(params).toString();
  const response = await fetch(url, { redirect: 'manual',
    signal: AbortSignal.any([shutdown.signal, AbortSignal.timeout(40_000)]) });
  return { status: response.status, headers: response.headers, body: Buffer.from(await response.arrayBuffer()) };
}

function results(response) {
  const data = JSON.parse(response.body.toString());
  assert.equal(data.code, 200);
  assert.equal(data.count, data.results.length);
  return data.results;
}

function digest(body) {
  return createHash('sha256').update(body).digest('hex');
}

async function stopChild() {
  if (!child?.pid || child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  child.kill('SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), 5000);
  timer.unref();
  try { await exited; } finally { clearTimeout(timer); }
}

try {
  check('required environment is valid', Boolean(key?.trim() && allowed && denied && allowed !== denied &&
    packagePattern.test(allowed) && packagePattern.test(denied) && /^\d{4}-\d{2}-\d{2}$/.test(day)));
  const columns = 'day,package_name,platform,impressions,estimated_revenue';
  const common = [['start', day], ['end', day], ['columns', columns], ['sort_platform', 'ASC']];
  const direct = async (pkg, format = 'json', extra = []) => get(upstream,
    [...common, ['format', format], ['filter_package_name', pkg], ['api_key', key], ...extra]);
  // Both packages must actually have data under the same upstream key. Otherwise a
  // denied-package test could pass even if the upstream account cannot see it.
  const allowedBaseline = await direct(allowed);
  const deniedBaseline = await direct(denied);
  for (const [name, response, pkg] of [
    ['allowed', allowedBaseline, allowed], ['denied', deniedBaseline, denied],
  ]) {
    const data = results(response);
    check(`direct ${name} package has scoped data`, response.status === 200 && data.length > 0 &&
      data.every(row => row.package_name === pkg && row.day === day));
  }

  directory = await mkdtemp(join(tmpdir(), 'applovin-proxy-test-'));
  const config = join(directory, 'access-keys.json');
  clientKey = randomBytes(32).toString('hex');
  otherKey = randomBytes(32).toString('hex');
  await writeFile(config, JSON.stringify({ [clientKey]: [allowed], [otherKey]: [denied] }), { mode: 0o600 });
  const reservation = createServer();
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const port = reservation.address().port;
  await new Promise(resolve => reservation.close(resolve));
  child = spawn(process.execPath, [fileURLToPath(new URL('../server.js', import.meta.url))], {
    env: { ...process.env, ACCESS_KEYS_FILE: config, APPLOVIN_API_KEY: key, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const launch = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('startup timeout')), 5000);
    const finish = fn => value => { clearTimeout(timer); fn(value); };
    child.once('error', finish(reject));
    child.once('exit', finish(() => reject(new Error('proxy exited'))));
    child.stdout.on('data', chunk => {
      logs += chunk.toString();
      if (logs.includes(`Listening on port ${port}`)) finish(resolve)();
    });
    child.stderr.on('data', chunk => { logs += chunk.toString(); });
  });
  await launch;
  shutdown.signal.throwIfAborted();
  const proxy = `http://127.0.0.1:${port}/maxReport`;

  for (const format of ['json', 'csv']) {
    const params = [...common, ['format', format], ['filter_package_name', allowed]];
    const expected = await get(upstream, [...params, ['api_key', key]]);
    const actual = await get(proxy, [...params, ['api_key', clientKey]]);
    check(`${format} status, content type and body match AppLovin`, expected.status === 200 && actual.status === 200 &&
      expected.headers.get('content-type') === actual.headers.get('content-type') &&
      digest(expected.body) === digest(actual.body));
    check(`${format} response is not cacheable and contains no credentials`, actual.headers.get('cache-control') === 'no-store' &&
      !actual.body.includes(key) && !actual.body.includes(clientKey));
  }
  const second = await get(proxy, [...common, ['format', 'json'], ['filter_package_name', denied], ['api_key', otherKey]]);
  check('second key receives only its own package', second.status === 200 && results(second).length > 0 &&
    results(second).every(row => row.package_name === denied));
  const valid = [...common, ['format', 'json'], ['api_key', clientKey], ['filter_package_name', allowed]];
  const cases = [
    ['missing key', valid.filter(([name]) => name !== 'api_key'), 401],
    ['unknown key', valid.map(([name, value]) => [name, name === 'api_key' ? 'unknown' : value]), 401],
    ['missing package', valid.filter(([name]) => name !== 'filter_package_name'), 400],
    ['other package', valid.map(([name, value]) => [name, name === 'filter_package_name' ? denied : value]), 403],
    ['other key', valid.map(([name, value]) => [name, name === 'api_key' ? otherKey : value]), 403],
    ['duplicate package', [...valid, ['filter_package_name', denied]], 400],
    ['duplicate key', [...valid, ['api_key', otherKey]], 400],
    ['array package', [...valid, ['filter_package_name[]', denied]], 400],
    ['wildcard package', valid.map(([name, value]) => [name, name === 'filter_package_name' ? '*' : value]), 400],
    ['package list', valid.map(([name, value]) => [name, name === 'filter_package_name' ? `${allowed},${denied}` : value]), 400],
  ];
  for (const [label, params, status] of cases) {
    const response = await get(proxy, params);
    check(`reject ${label}`, response.status === status && response.headers.get('cache-control') === 'no-store');
  }
  const invalid = valid.map(([name, value]) => [name, name === 'columns' ? 'not_a_real_column' : value]);
  const errorDirect = await get(upstream, invalid.map(([name, value]) => [name, name === 'api_key' ? key : value]));
  const errorProxy = await get(proxy, invalid);
  check('real upstream error passes through without exposing the key', errorDirect.status >= 400 &&
    errorDirect.status === errorProxy.status && digest(errorDirect.body) === digest(errorProxy.body) &&
    errorDirect.headers.get('content-type') === errorProxy.headers.get('content-type') && !errorProxy.body.includes(key));
  await stopChild();
  check('process logs contain no credentials', [key, clientKey, otherKey].every(value => !logs.includes(value)));
  console.log(`${checks} live checks passed for ${day}. No report bodies or credentials were logged.`);
} catch (error) {
  // Fetch/parse errors may contain a URL or response content. Only our fixed labels are safe.
  console.error(`Live test failed: ${error.safeLabel || error.name || 'unexpected error'}`);
  process.exitCode = 1;
} finally {
  await stopChild();
  if (directory) await rm(directory, { recursive: true, force: true });
  for (const signal of ['SIGINT', 'SIGTERM']) process.off(signal, interrupt);
}
