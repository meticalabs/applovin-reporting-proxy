import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import { createProxy, validateAccessKeys } from '../server.js';
import { quotaLimiter, ProxyError } from '../lib/policy.js';

const android = { platform: 'android', package_name: 'com.example.a' };
const ios = { platform: 'ios', package_name: 'com.example.a', store_id: '12345' };
const second = { platform: 'android', package_name: 'com.example.b' };
const stranger = { platform: 'android', package_name: 'com.other.app' };
const endpoints = ['GET /maxReport', 'GET /max/userAdRevenueReport', 'GET /mediation/v1/ad_units',
  'GET /mediation/v1/ad_unit/{id}', 'POST /mediation/v1/ad_unit/{id}', 'GET /mediation/v1/ad_unit_experiment/{id}'];
const entry = (apps = [android], more = {}) => ({ apps, endpoints, ...more });
const json = (value, status = 200, headers = {}) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json', ...headers } });
const report = rows => json({ code: 200, count: rows.length, results: rows });

async function fixture(t, { accessKeys = { 'client-proxy-key-0123456789abcdef': entry() }, handler = () => report([android]), ...options } = {}) {
  const calls = [];
  const server = createProxy({ reportKey: 'real-report-secret', managementKey: 'real-management-secret', accessKeys,
    fetchImpl: async (url, opts) => { calls.push({ url, ...opts }); return handler(url, opts, calls); }, ...options });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const get = (path = '/maxReport', init = {}) => fetch(base + path, { ...init, headers: { 'Api-Key': 'client-proxy-key-0123456789abcdef', ...init.headers } });
  return { server, base, get, calls };
}

for (const [label, config] of [
  ['legacy arrays', { 'key-proxy-key-0123456789abcdef01': ['com.example.a'] }], ['empty apps', { 'key-proxy-key-0123456789abcdef01': entry([]) }],
  ['unknown platform', { 'key-proxy-key-0123456789abcdef01': entry([{ ...android, platform: 'windows' }]) }],
  ['wildcard package', { 'key-proxy-key-0123456789abcdef01': entry([{ ...android, package_name: '*' }]) }],
  ['missing endpoint permissions', { 'key-proxy-key-0123456789abcdef01': { apps: [android] } }],
  ['create-ad-unit write', { 'key-proxy-key-0123456789abcdef01': entry([android], { endpoints: ['POST /mediation/v1/ad_unit'] }) }],
  ['experiment write', { 'key-proxy-key-0123456789abcdef01': entry([android], { endpoints: ['POST /mediation/v1/ad_unit_experiment/{id}'] }) }],
  ['invalid expiry', { 'key-proxy-key-0123456789abcdef01': entry([android], { expires_at: 'tomorrow' }) }],
  ['zero quota', { 'key-proxy-key-0123456789abcdef01': entry([android], { rate_limits: { reporting: { requests: 0, window_seconds: 60 } } }) }],
]) test(`configuration rejects ${label}`, () => assert.throws(() => validateAccessKeys(config)));

test('requires separate server credentials and independent proxy keys', () => {
  for (const options of [{ reportKey: '' }, { managementKey: '' }, { reportKey: 'client-proxy-key-0123456789abcdef' }, { reportKey: ' report ' }, { managementKey: 'management\n' }]) {
    assert.throws(() => createProxy({ accessKeys: { 'client-proxy-key-0123456789abcdef': entry() }, reportKey: 'report', managementKey: 'management', ...options }));
  }
});

test('health is unauthenticated, mounted under the constant base prefix', async t => {
  const f = await fixture(t, { basePath: '/max-proxy/v1' });
  const r = await fetch(f.base + '/max-proxy/v1/_proxy/health');
  assert.equal(r.status, 200); assert.deepEqual(await r.json(), { status: 'ok' });
  assert.equal((await f.get('/_proxy/health')).status, 404);
  assert.equal((await f.get('/max-proxy/v1/_proxy/unknown')).status, 404);
  assert.equal(f.calls.length, 0);
});

test('query and header authentication produce the same report; header wins', async t => {
  const f = await fixture(t);
  const a = await fetch(f.base + '/maxReport?api_key=client-proxy-key-0123456789abcdef');
  const b = await f.get('/maxReport?api_key=unknown');
  assert.equal(a.status, 200); assert.equal(await a.text(), await b.text());
  assert.equal(f.calls.length, 2);
  for (const call of f.calls) {
    assert.equal(call.url.origin, 'https://r.applovin.com');
    assert.deepEqual(call.url.searchParams.getAll('api_key'), ['real-report-secret']);
    assert.equal(call.headers['Api-Key'], undefined);
  }
});

for (const [label, key, extra] of [['missing', null, {}], ['unknown', 'no', {}], ['revoked', 'client-proxy-key-0123456789abcdef', { revoked: true }], ['expired', 'client-proxy-key-0123456789abcdef', { expires_at: '2000-01-01T00:00:00Z' }]]) {
  test(`401 distinguishes ${label} keys`, async t => {
    const f = await fixture(t, { accessKeys: { 'client-proxy-key-0123456789abcdef': entry([android], extra) } });
    const r = await fetch(f.base + '/maxReport', { headers: key ? { 'Api-Key': key } : {} });
    assert.equal(r.status, 401); assert.equal(r.headers.get('x-proxy-error'), '1');
    assert.match((await r.json()).error, new RegExp(label)); assert.equal(f.calls.length, 0);
  });
}

test('mediation requires header auth and strips the caller query key', async t => {
  const f = await fixture(t, { handler: () => json([android]) });
  assert.equal((await fetch(f.base + '/mediation/v1/ad_units?api_key=client-proxy-key-0123456789abcdef')).status, 401);
  assert.equal((await f.get('/mediation/v1/ad_units?api_key=unknown&fields=bid_floors')).status, 200);
  assert.equal(f.calls.length, 1);
  assert.equal(f.calls[0].url.origin, 'https://o.applovin.com');
  assert.equal(f.calls[0].url.search, '?fields=bid_floors');
  assert.equal(f.calls[0].headers['Api-Key'], 'real-management-secret');
});

test('portfolio request injects all app values, preserves columns and raw query encoding', async t => {
  const f = await fixture(t, { accessKeys: { 'client-proxy-key-0123456789abcdef': entry([android, second, ios, { ...second, platform: 'ios' }]) }, handler: () => report([android, second, ios]) });
  const r = await f.get('/maxReport?columns=day,package_name,impressions&start=2000-01-01&end=2100-01-01&sort_day=ASC&having=x%20%3E%201&unknown=a+b&unknown=a%2Bb&format=json&limit=5&offset=1&not_zero=1');
  assert.equal(r.status, 200); assert.equal((await r.json()).results.length, 3);
  const sent = f.calls[0].url;
  assert.equal(sent.searchParams.get('filter_package_name'), 'com.example.a,com.example.b');
  assert.equal(sent.searchParams.get('filter_platform'), 'android,ios');
  assert.equal(sent.searchParams.get('columns'), 'day,package_name,impressions');
  assert.ok(sent.search.includes('having=x%20%3E%201&unknown=a+b&unknown=a%2Bb'));
});

for (const query of ['filter_package_name=com.other.app', 'filter_platform=ios', 'filter_package_name=com.example.a,com.other.app', 'filter_package_name=*', 'filter_platform=android,ios']) {
  test(`outside reporting scope never reaches upstream: ${query}`, async t => {
    const f = await fixture(t); const r = await f.get('/maxReport?' + query);
    assert.equal(r.status, 403); assert.equal(f.calls.length, 0);
  });
}

test('explicit cross-pair combinations are denied before forwarding', async t => {
  const f = await fixture(t, { accessKeys: { 'client-proxy-key-0123456789abcdef': entry([android, { ...second, platform: 'ios' }]) } });
  assert.equal((await f.get('/maxReport?filter_platform=ios&filter_package_name=com.example.a')).status, 403);
  assert.equal(f.calls.length, 0);
});

test('one explicit selector narrows injected values to compatible app pairs', async t => {
  const f = await fixture(t, { accessKeys: { 'client-proxy-key-0123456789abcdef': entry([android, { ...second, platform: 'ios' }]) } });
  assert.equal((await f.get('/maxReport?filter_package_name=com.example.a')).status, 200);
  assert.equal(f.calls[0].url.searchParams.get('filter_platform'), 'android');
});

test('JSON backstop filters package AND platform without losing integer or decimal precision', async t => {
  const raw = '{"code":200,"count":3,"extra":"kept","results":[{"platform":"android","package_name":"com.example.a","large_id":9007199254740993,"value":0.1234567890123456789},{"platform":"ios","package_name":"com.example.a"},{"platform":"android","package_name":"com.other.app"}]}';
  const f = await fixture(t, { handler: () => new Response(raw, { headers: { 'content-type': 'application/json' } }) });
  const r = await f.get(); const text = await r.text();
  assert.equal(r.status, 200); assert.equal(JSON.parse(text).count, 1); assert.equal(JSON.parse(text).extra, 'kept');
  assert.ok(text.includes('9007199254740993')); assert.ok(text.includes('0.1234567890123456789'));
  assert.equal(JSON.parse(text).results[0].platform, 'android');
});

test('native JSON bytes are unchanged when no rows need filtering', async t => {
  const raw = ' { "code" : 200, "results" : [{"package_name":"com.example.a","impressions":42}], "count":1 }\n';
  const f = await fixture(t, { handler: () => new Response(raw, { headers: { 'content-type': 'application/json' } }) });
  assert.equal(await (await f.get()).text(), raw);
});

test('mixed-platform portfolio rows are isolated by exact pairs', async t => {
  const f = await fixture(t, { accessKeys: { 'client-proxy-key-0123456789abcdef': entry([android, { ...second, platform: 'ios' }]) },
    handler: () => report([android, ios, second, { ...second, platform: 'ios' }]) });
  const r = await f.get('/maxReport?columns=package_name,platform,impressions');
  assert.deepEqual((await r.json()).results, [android, { ...second, platform: 'ios' }]);
});

test('ambiguous mixed-platform aggregation fails closed, without changing requested columns', async t => {
  const f = await fixture(t, { accessKeys: { 'client-proxy-key-0123456789abcdef': entry([android, { ...second, platform: 'ios' }]) }, handler: () => report([{ package_name: android.package_name, impressions: 123 }]) });
  const r = await f.get('/maxReport?columns=package_name,impressions');
  assert.equal(r.status, 502); assert.match((await r.json()).error, /mixed-platform aggregate/);
  assert.equal(f.calls[0].url.searchParams.get('columns'), 'package_name,impressions');
});

test('CSV backstop preserves casing, quoted newlines, escaped quotes and decimal bytes', async t => {
  const header = 'Day,Package_name,Platform,Name,Revenue\r\n';
  const row = '2026-01-01,com.example.a,android,"a,""b""\nline",0.1234567890123456789\r\n';
  const f = await fixture(t, { handler: () => new Response(header + row + '2026-01-01,com.example.a,ios,secret,42\r\n', { headers: { 'content-type': 'text/csv' } }) });
  const r = await f.get('/maxReport?format=csv');
  assert.equal(r.headers.get('content-type'), 'text/csv'); assert.equal(await r.text(), header + row);
});

for (const [label, body, type] of [['bad JSON', '{oops', 'application/json'], ['incomplete CSV', 'Package_name\n"oops', 'text/csv'], ['HTML success', '<html>secret</html>', 'text/html']]) {
  test(`unverifiable success response is blocked: ${label}`, async t => {
    const f = await fixture(t, { handler: () => new Response(body, { headers: { 'content-type': type } }) });
    assert.equal((await f.get()).status, 502);
  });
}

test('future read endpoints require only a permission entry and retain native paths', async t => {
  const f = await fixture(t, { basePath: '/prefix', accessKeys: { 'client-proxy-key-0123456789abcdef': entry([android], { endpoints: ['GET /newReportingApi', 'GET /mediation/v2/future'] }) }, handler: () => json([android, stranger]) });
  assert.equal((await f.get('/prefix/newReportingApi?new_field=1')).status, 200);
  assert.equal((await f.get('/prefix/mediation/v2/future?new_field=1')).status, 200);
  assert.equal(f.calls[0].url.pathname, '/newReportingApi'); assert.equal(f.calls[1].url.origin, 'https://o.applovin.com');
  assert.equal((await f.get('/prefix/maxReport')).status, 403);
});

for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) test(`ungranted ${method} never reaches upstream`, async t => {
  const f = await fixture(t); assert.equal((await f.get('/maxReport', { method })).status, 403); assert.equal(f.calls.length, 0);
});

test('mediation list preserves native array and filters pair scope', async t => {
  const f = await fixture(t, { handler: () => json([{ id: 'a', ...android }, { id: 'b', ...ios }, { id: 'c', ...stranger }]) });
  const r = await f.get('/mediation/v1/ad_units?fields=ad_network_settings&offset=0&limit=1000');
  assert.deepEqual(await r.json(), [{ id: 'a', ...android }]);
  assert.equal(f.calls[0].url.search, '?fields=ad_network_settings&offset=0&limit=1000');
});

test('all mediation single routes resolve ownership before reads or full byte-for-byte writes', async t => {
  let current = { id: 'a', ...android, ad_network_settings: [{ FUTURE_NETWORK: { disabled: false, bid_floors: { cpm: 1 }, future_field: ['untouched'] } }] };
  const body = ' { "ad_network_settings" : [{"FUTURE_NETWORK":{"disabled":false,"bid_floors":{"cpm":4.25},"future_field":["untouched"]}}], "unknown":true }\n';
  const f = await fixture(t, { handler: (url, opts) => {
    if (url.pathname.endsWith('/ad_units')) return json([{ id: 'a', ...android }, { id: 'b', ...ios }].slice(Number(url.searchParams.get('offset'))));
    assert.equal(url.searchParams.has('api_key'), false); assert.equal(opts.headers['Api-Key'], 'real-management-secret');
    if (opts.method === 'POST') { assert.equal(opts.body.toString(), body); assert.equal(opts.headers['content-type'], 'application/json'); current = { ...current, ...JSON.parse(opts.body) }; }
    return json(current);
  } });
  assert.equal((await f.get('/mediation/v1/ad_unit/a')).status, 200);
  assert.equal((await f.get('/mediation/v1/ad_unit_experiment/a')).status, 200);
  assert.equal((await f.get('/mediation/v1/ad_unit/a?api_key=bogus&fields=ad_network_settings', { method: 'POST', body, headers: { 'Content-Type': 'application/json' } })).status, 200);
  const reread = await (await f.get('/mediation/v1/ad_unit/a')).json();
  assert.equal(reread.ad_network_settings[0].FUTURE_NETWORK.bid_floors.cpm, 4.25);
  assert.deepEqual(reread.ad_network_settings[0].FUTURE_NETWORK.future_field, ['untouched']);
  const count = f.calls.length;
  assert.equal((await f.get('/mediation/v1/ad_unit/b', { method: 'POST', body })).status, 403);
  assert.equal((await f.get('/mediation/v1/ad_unit_experiment/b')).status, 403);
  assert.equal((await f.get('/mediation/v1/ad_unit/unknown')).status, 403);
  assert.equal(f.calls.length, count);
  assert.equal(f.calls.filter(c => c.url.pathname.endsWith('/ad_units')).length, 2);
});

test('cold out-of-scope ad unit triggers only a catalogue read, never the target operation', async t => {
  const f = await fixture(t, { handler: url => json([{ id: 'b', ...ios }].slice(Number(url.searchParams.get('offset')))) });
  assert.equal((await f.get('/mediation/v1/ad_unit/b', { method: 'POST', body: '{}' })).status, 403);
  assert.equal(f.calls.length, 2); assert.equal(f.calls[0].url.pathname, '/mediation/v1/ad_units'); assert.equal(f.calls[0].method, 'GET');
});

test('changed upstream owner is never disclosed', async t => {
  const f = await fixture(t, { handler: url => json(url.pathname.endsWith('/ad_units') ? [{ id: 'a', ...android }].slice(Number(url.searchParams.get('offset'))) : { id: 'a', ...ios }) });
  assert.equal((await f.get('/mediation/v1/ad_unit/a')).status, 502);
});

test('catalogue failures preserve original upstream status in a proxy 502', async t => {
  const f = await fixture(t, { handler: () => json({ message: 'unavailable' }, 503) });
  const r = await f.get('/mediation/v1/ad_unit/a'); assert.equal(r.status, 502); assert.equal((await r.json()).upstreamStatus, 503);
});

test('user-level API validates native application/platform and preserves signed URL schema', async t => {
  const payload = { status: 200, ad_revenue_report_url: 'https://reports.example/report.csv?signature=abc' };
  const f = await fixture(t, { handler: () => json(payload) });
  const r = await f.get('/max/userAdRevenueReport?date=2000-01-01&aggregated=false&platform=android&application=com.example.a');
  assert.deepEqual(await r.json(), payload);
  assert.equal(f.calls[0].url.searchParams.get('aggregated'), 'false');
  assert.equal(f.calls[0].url.searchParams.has('filter_package_name'), false);
  for (const query of ['platform=ios&application=com.example.a', 'platform=android&application=com.other.app', 'platform=android&store_id=com.other.app']) {
    assert.equal((await f.get('/max/userAdRevenueReport?' + query)).status, 403);
  }
  assert.equal(f.calls.length, 1);
});

test('user-level defaults select a unique scope and store IDs require an explicit iOS mapping', async t => {
  const f = await fixture(t, { accessKeys: { 'client-proxy-key-0123456789abcdef': entry([ios]) }, handler: () => json({ status: 200, ad_revenue_report_url: 'https://example/report' }) });
  assert.equal((await f.get('/max/userAdRevenueReport?date=2026-01-01')).status, 200);
  assert.equal(f.calls[0].url.searchParams.get('application'), ios.package_name); assert.equal(f.calls[0].url.searchParams.get('platform'), 'ios');
  assert.equal((await f.get('/max/userAdRevenueReport?platform=ios&store_id=12345')).status, 200);
  assert.equal(f.calls[1].url.searchParams.has('application'), false);
  assert.equal((await f.get('/max/userAdRevenueReport?platform=ios&store_id=67890')).status, 403);
});

test('native user-level JSON without Content-Type passes through unchanged', async t => {
  const body = JSON.stringify({ status: 200, ad_revenue_report_url: 'https://reports.example/signed-file' });
  const f = await fixture(t, { handler: () => new Response(Buffer.from(body)) });
  const r = await f.get('/max/userAdRevenueReport?application=com.example.a&platform=android');
  assert.equal(r.status, 200); assert.equal(await r.text(), body); assert.equal(r.headers.get('content-type'), null);
});

test('single-unit JSON without Content-Type still checks returned ownership', async t => {
  const f = await fixture(t, { handler: url => url.pathname.endsWith('/ad_units') ? json([{ id: 'a', ...android }].slice(Number(url.searchParams.get('offset')))) : new Response(Buffer.from(JSON.stringify({ id: 'a', ...ios }))) });
  assert.equal((await f.get('/mediation/v1/ad_unit/a')).status, 502);
});

for (const status of [400, 401, 403, 429, 500, 503]) test(`upstream ${status} retains its native status/body and Retry-After`, async t => {
  const raw = JSON.stringify({ native: 'unchanged', status });
  const f = await fixture(t, { handler: () => new Response(raw, { status, headers: { 'content-type': 'application/json', 'retry-after': '17' } }) });
  const r = await f.get(); assert.equal(r.status, status); assert.equal(await r.text(), raw); assert.equal(r.headers.get('retry-after'), '17'); assert.equal(r.headers.get('x-proxy-error'), null);
});

for (const secret of ['real-report-secret', 'real-management-secret']) test(`protects ${secret.includes('report') ? 'report' : 'management'} credential in error bodies and headers`, async t => {
  const f = await fixture(t, { handler: () => new Response(JSON.stringify({ error: secret }), { status: 400, headers: { 'content-type': 'application/json', location: 'https://evil/' + secret } }) });
  const r = await f.get(); assert.equal(r.status, 502); assert.ok(!(await r.text()).includes(secret));
  assert.ok(!JSON.stringify([...r.headers]).includes(secret));
});

test('secret echo split across upstream chunks is withheld before any bytes are sent', async t => {
  const f = await fixture(t, { handler: () => new Response(new ReadableStream({ start(c) { c.enqueue(Buffer.from('real-report-')); c.enqueue(Buffer.from('secret')); c.close(); } }), { status: 400 }) });
  const r = await f.get(); assert.equal(r.status, 502); assert.ok(!(await r.text()).includes('real-report'));
});

test('response buffer is bounded', async t => {
  const f = await fixture(t, { maxResponseBytes: 4 }); assert.equal((await f.get()).status, 502);
});

test('per-key reporting quotas are independent of mediation and other consumers', async t => {
  let time = 0;
  const limited = entry([android], { rate_limits: { reporting: { requests: 1, window_seconds: 60 }, mediation: { requests: 2, window_seconds: 60 } } });
  const f = await fixture(t, { accessKeys: { 'client-proxy-key-0123456789abcdef': limited, 'other-proxy-key-0123456789abcdef': limited }, now: () => time, handler: url => url.pathname.startsWith('/mediation/') ? json([android]) : report([android]) });
  const r = await f.get(); assert.equal(r.headers.get('x-ratelimit-remaining'), '0');
  const throttled = await f.get(); assert.equal(throttled.status, 429); assert.equal(throttled.headers.get('retry-after'), '60');
  assert.equal((await f.get('/mediation/v1/ad_units')).status, 200);
  assert.equal((await f.get('/maxReport', { headers: { 'Api-Key': 'other-proxy-key-0123456789abcdef' } })).status, 200);
  time = 60_000; assert.equal((await f.get()).status, 200);
});

test('account mediation limit is 2000 per rolling hour across consumers', () => {
  let time = 0; const take = quotaLimiter(() => time); const limit = { requests: 5000, windowMs: 3600000 };
  for (let i = 0; i < 2000; i++) take('consumer-' + i % 2, 'mediation', limit);
  assert.throws(() => take('third', 'mediation', limit), e => e instanceof ProxyError && e.status === 429);
  assert.equal(take('third', 'reporting', limit), '4999');
  time = 3600000; assert.equal(take('third', 'mediation', limit), '1999');
});

test('atomic reload revokes immediately, rejects invalid configs and retains quota history', async t => {
  const f = await fixture(t); assert.equal((await f.get()).status, 200);
  assert.throws(() => f.server.replaceAccessKeys({ 'client-proxy-key-0123456789abcdef': ['legacy'] }));
  assert.equal((await f.get()).status, 200);
  f.server.replaceAccessKeys({ 'client-proxy-key-0123456789abcdef': entry([android], { revoked: true }) });
  const r = await f.get(); assert.equal(r.status, 401); assert.match((await r.json()).error, /revoked/);
  assert.equal(f.calls.length, 2);
});

for (const suffix of ['api_key=client-proxy-key-0123456789abcdef&api%5fkey=other', 'filter_package_name=com.example.a&filter_package_name=com.other.app', 'filter_package_name[]=com.other.app', 'Api_Key=other']) {
  test(`ambiguous authorization/scope rejected: ${suffix}`, async t => {
    const f = await fixture(t); assert.equal((await f.get('/maxReport?' + suffix)).status, 400); assert.equal(f.calls.length, 0);
  });
}

test('duplicate Api-Key headers are rejected', async t => {
  const f = await fixture(t);
  const status = await new Promise((resolve, reject) => {
    const req = http.get(f.base + '/maxReport', { headers: { 'Api-Key': ['client-proxy-key-0123456789abcdef', 'other-proxy-key-0123456789abcdef'] } }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
    req.on('error', reject);
  });
  assert.equal(status, 400); assert.equal(f.calls.length, 0);
});

test('unambiguous encoded paths retain their upstream bytes after authorization', async t => {
  const f = await fixture(t);
  assert.equal((await f.get('/%6daxReport')).status, 200);
  assert.equal(f.calls[0].url.pathname, '/%6daxReport');
});

test('encoded mediation prefix still chooses the management credential', async t => {
  const f = await fixture(t, { handler: () => json([android]) });
  assert.equal((await f.get('/%6dediation/v1/ad_units')).status, 200);
  assert.equal(f.calls[0].url.origin, 'https://o.applovin.com');
  assert.equal(f.calls[0].url.pathname, '/%6dediation/v1/ad_units');
  assert.equal(f.calls[0].headers['Api-Key'], 'real-management-secret');
  assert.equal(f.calls[0].url.searchParams.has('api_key'), false);
});

test('future endpoint rows must expose identity instead of trusting unverified filters', async t => {
  const f = await fixture(t, { accessKeys: { 'client-proxy-key-0123456789abcdef': entry([android], { endpoints: ['GET /future'] }) }, handler: () => json([{ amount: 123 }]) });
  assert.equal((await f.get('/future')).status, 502);
});

test('UTF-8 BOM and quoted CSV header are preserved while filtering', async t => {
  const csv = '\uFEFF"Package_name",Platform,Value\r\ncom.example.a,android,1\r\ncom.example.a,ios,2\r\n';
  const f = await fixture(t, { handler: () => new Response(csv, { headers: { 'content-type': 'text/csv' } }) });
  const response = await f.get('/maxReport?format=csv');
  assert.deepEqual(Buffer.from(await response.arrayBuffer()), Buffer.from(csv.split('\r\n').slice(0, 2).join('\r\n') + '\r\n'));
});

test('JSON-escaped secrets are blocked even alongside malformed URL escapes', async t => {
  const f = await fixture(t, { handler: () => new Response('{"error":"\\u0072eal-report-secret","message":"100%"}', { status: 400 }) });
  assert.equal((await f.get()).status, 502);
});

test('URL-escaped credentials cannot hide alongside a literal percent sign', async t => {
  for (const encoded of ['%72eal-report-secret', '%252572eal-report-secret']) {
    const f = await fixture(t, { handler: () => new Response(JSON.stringify({ error: encoded, message: '100%' }), { status: 400 }) });
    assert.equal((await f.get()).status, 502);
  }
});

test('oversized POST is rejected before the update is forwarded', async t => {
  const f = await fixture(t, { maxRequestBytes: 4, handler: url => json([{ id: 'a', ...android }].slice(Number(url.searchParams.get('offset')))) });
  const r = await f.get('/mediation/v1/ad_unit/a', { method: 'POST', body: '{"large":true}' });
  assert.equal(r.status, 413);
  assert.equal(f.calls.length, 2); assert.equal(f.calls[0].method, 'GET');
});

test('incomplete POST times out without forwarding any update', { timeout: 3000 }, async t => {
  const f = await fixture(t, { timeoutMs: 60, handler: url => json([{ id: 'a', ...android }].slice(Number(url.searchParams.get('offset')))) });
  const status = await new Promise((resolve, reject) => {
    const request = http.request(f.base + '/mediation/v1/ad_unit/a', { method: 'POST', headers: { 'Api-Key': 'client-proxy-key-0123456789abcdef', 'Content-Length': '1000' } }, response => {
      response.resume(); response.on('end', () => { request.destroy(); resolve(response.statusCode); });
    });
    request.on('error', reject); request.write('{');
  });
  assert.equal(status, 408); assert.equal(f.calls.length, 2);
});

test('internal ownership lookup consumes quota before the target request', async t => {
  const f = await fixture(t, { accessKeys: { 'client-proxy-key-0123456789abcdef': entry([android], { rate_limits: { mediation: { requests: 1, window_seconds: 60 } } }) }, handler: () => json([{ id: 'a', ...android }]) });
  const r = await f.get('/mediation/v1/ad_unit/a');
  assert.equal(r.status, 429); assert.equal(f.calls.length, 1); assert.equal(r.headers.get('retry-after'), '60');
});

test('owner catalogue pagination continues before resolving the requested unit', async t => {
  const units = [...Array.from({ length: 1000 }, (_, i) => ({ id: `unit${i}`, ...stranger })), { id: 'target', ...android }];
  const f = await fixture(t, { handler: url => {
    const offset = Number(url.searchParams.get('offset'));
    if (url.pathname.endsWith('/ad_units')) return json(units.slice(offset, offset + 1000));
    return json({ id: 'target', ...android });
  } });
  assert.equal((await f.get('/mediation/v1/ad_unit/target')).status, 200);
  assert.equal(f.calls.length, 4); assert.equal(f.calls[1].url.searchParams.get('offset'), '1000');
});
