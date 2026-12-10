import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createProxy, validateAccessKeys } from '../server.js';

const base = '/maxReport?api_key=client-a&filter_package_name=com.example.a';
async function fixture(t, fetchImpl, options = {}) {
  const calls = [];
  const server = createProxy({
    accessKeys: { 'client-a': ['com.example.a', '123456789'], 'client-b': ['com.example.b'] },
    upstreamKey: 'real-upstream-key',
    fetchImpl: async (...args) => { calls.push(args); return fetchImpl(...args); },
    ...options,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
  return { calls, request: (path = base, init) => fetch(`http://127.0.0.1:${server.address().port}${path}`, init) };
}

for (const [label, body, contentType] of [
  ['JSON', '{"results":[{"revenue":1.25}]}', 'application/json'],
  ['CSV', 'package_name,revenue\ncom.example.a,1.25\n', 'text/csv; charset=utf-8'],
]) {
  test(`${label} body, status, content type and parameters pass through`, async t => {
    const f = await fixture(t, () => new Response(body, { status: 200, headers: { 'content-type': contentType } }));
    const response = await f.request(`${base}&start=2026-12-01&end=2026-12-02&columns=package_name,revenue&format=${label.toLowerCase()}`, { headers: { Authorization: 'must-not-forward', Cookie: 'private=1' } });
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), contentType);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.equal(await response.text(), body);
    assert.equal(f.calls.length, 1);
    const [url, options] = f.calls[0];
    assert.equal(url.origin + url.pathname, 'https://r.applovin.com/maxReport');
    assert.equal(url.searchParams.get('api_key'), 'real-upstream-key');
    assert.equal(url.searchParams.get('filter_package_name'), 'com.example.a');
    assert.equal(url.searchParams.get('columns'), 'package_name,revenue');
    assert.equal(url.searchParams.get('start'), '2026-12-01');
    assert.equal(url.searchParams.get('end'), '2026-12-02');
    assert.equal(url.searchParams.get('format'), label.toLowerCase());
    assert.equal(options.redirect, 'manual');
    assert.equal(options.headers, undefined);
  });
}

const denied = [
  ['/maxReport', 401],
  ['/maxReport?api_key=unknown&filter_package_name=com.example.a', 401],
  ['/maxReport?api_key=toString&filter_package_name=com.example.a', 401],
  ['/maxReport?api_key=client-a', 400],
  ['/maxReport?api_key=client-a&filter_package_name=', 400],
  [base.replace('com.example.a', 'com.example.b'), 403],
  [base.replace('com.example.a', 'COM.EXAMPLE.A'), 403],
  [base + '&api_key=client-b', 400],
  [base + '&%61pi_key=client-b', 400],
  [base + '&filter_package_name=com.example.b', 400],
  [base + '&filter_package_name%5B%5D=com.example.b', 400],
  [base + '&FILTER_PACKAGE_NAME=com.example.b', 400],
  [base + '&filter_package_name%00=x', 400],
  [base + '&format=json&format=csv', 400],
  ...['*', 'com.example.*', 'com.example.a,com.example.b', 'com.example.a;com.example.b', 'com.example.a%2ccom.example.b', 'com.example.a\n', ' com.example.a', 'com.example.a&api_key=x'].map(p => ['/maxReport?api_key=client-a&filter_package_name=' + encodeURIComponent(p), 400]),
  ['/other?api_key=client-a&filter_package_name=com.example.a', 404],
  ['/maxReport/../other?api_key=client-a', 404],
];
for (const [path, status] of denied) {
  test(`reject ${path}`, async t => {
    const f = await fixture(t, () => { throw new Error('Must not reach upstream'); });
    const response = await f.request(path);
    assert.equal(response.status, status);
    assert.equal(f.calls.length, 0);
    assert.equal(response.headers.get('cache-control'), 'no-store');
  });
}

test('POST is rejected without contacting upstream', async t => {
  const f = await fixture(t, () => new Response('unexpected'));
  const response = await f.request(base, { method: 'POST', body: 'filter_package_name=com.example.b' });
  assert.equal(response.status, 405);
  assert.equal(response.headers.get('allow'), 'GET');
  assert.equal(f.calls.length, 0);
});

test('second key and numeric package IDs work only within their own allowlist', async t => {
  const f = await fixture(t, () => new Response('ok'));
  assert.equal((await f.request(base.replace('client-a', 'client-b').replace('com.example.a', 'com.example.b'))).status, 200);
  assert.equal((await f.request(base.replace('com.example.a', '123456789'))).status, 200);
  assert.equal((await f.request(base.replace('client-a', 'client-b'))).status, 403);
  assert.equal(f.calls.length, 2);
});

for (const status of [403, 429, 500, 302]) {
  test(`upstream ${status} passes through without following redirects or leaking headers`, async t => {
    const f = await fixture(t, () => new Response('upstream response', { status, headers: { 'content-type': 'text/plain', 'retry-after': '60', location: 'https://evil.example/', 'set-cookie': 'secret=1' } }));
    const response = await f.request();
    assert.equal(response.status, status);
    assert.equal(await response.text(), 'upstream response');
    assert.equal(response.headers.get('retry-after'), '60');
    assert.equal(response.headers.get('location'), null);
    assert.equal(response.headers.get('set-cookie'), null);
    assert.equal(f.calls.length, 1);
  });
}

test('upstream network errors are generic and hide secrets', async t => {
  const f = await fixture(t, () => { throw new Error('real-upstream-key'); });
  const response = await f.request();
  assert.equal(response.status, 502);
  assert.equal(await response.text(), '{"error":"Upstream unavailable"}');
});

test('upstream timeout returns 504', async t => {
  const f = await fixture(t, (_url, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
  }), { timeoutMs: 20 });
  const response = await f.request();
  assert.equal(response.status, 504);
  assert.equal(await response.text(), '{"error":"Upstream timeout"}');
});

test('timeout also cancels a stalled response body', async t => {
  const f = await fixture(t, (_url, { signal }) => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('partial'));
      signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
    },
  })), { timeoutMs: 50 });
  const response = await f.request();
  await assert.rejects(response.text());
});

test('invalid configurations fail closed', () => {
  for (const config of [null, [], {}, { key: [] }, { key: '*' }, { key: ['*'] }, { key: ['a,b'] }, { key: [null] }, { '': ['com.example.a'] }]) {
    assert.throws(() => validateAccessKeys(config));
  }
  assert.throws(() => createProxy({ accessKeys: { key: ['com.example.a'] }, upstreamKey: '' }));
  assert.throws(() => createProxy({ accessKeys: { key: ['com.example.a'] }, upstreamKey: 'secret', timeoutMs: 0 }));
});

test('timeout before the first body byte returns JSON 504 instead of resetting the connection', async t => {
  const f = await fixture(t, (_url, { signal }) => new Response(new ReadableStream({
    start(controller) {
      signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
    },
  }), { headers: { 'content-type': 'text/csv' } }), { timeoutMs: 30 });
  const response = await f.request();
  assert.equal(response.status, 504);
  assert.equal(response.headers.get('content-type'), 'application/json');
  assert.deepEqual(await response.json(), { error: 'Upstream timeout' });
});

test('body failure before the first byte returns JSON 502 without leaking the upstream error', async t => {
  const f = await fixture(t, () => new Response(new ReadableStream({
    start(controller) { controller.error(new Error('secret-upstream-key')); },
  })));
  const response = await f.request();
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), { error: 'Upstream unavailable' });
});

test('large streamed responses preserve every byte under backpressure', async t => {
  const chunk = new Uint8Array(128 * 1024).fill(97);
  let chunks = 0;
  const f = await fixture(t, () => new Response(new ReadableStream({
    pull(controller) {
      if (chunks++ < 32) controller.enqueue(chunk);
      else controller.close();
    },
  }), { headers: { 'content-type': 'text/csv' } }));
  const response = await f.request();
  assert.equal(response.status, 200);
  const body = new Uint8Array(await response.arrayBuffer());
  assert.equal(body.length, 32 * chunk.length);
  assert.ok(body.every(byte => byte === 97));
});

test('client cancellation aborts the upstream and leaves the server usable', async t => {
  let aborted;
  const cancellation = new Promise(resolve => { aborted = resolve; });
  const f = await fixture(t, (_url, { signal }) => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('partial'));
      signal.addEventListener('abort', () => {
        aborted();
        controller.error(signal.reason);
      }, { once: true });
    },
  })));
  const controller = new AbortController();
  const response = await f.request(base, { signal: controller.signal });
  await response.body.getReader().read();
  controller.abort();
  let timer;
  try {
    await Promise.race([cancellation, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Upstream not cancelled')), 1000);
    })]);
  } finally { clearTimeout(timer); }
  assert.equal((await f.request('/unknown')).status, 404);
});

test('an empty upstream response terminates normally', async t => {
  const f = await fixture(t, () => new Response(null, { status: 204 }));
  const response = await f.request();
  assert.equal(response.status, 204);
  assert.equal(await response.text(), '');
});
