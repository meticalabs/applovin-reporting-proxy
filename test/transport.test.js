import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { gzipSync } from 'node:zlib';
import { createProxy } from '../server.js';

async function fixture(t, handler, timeoutMs = 500) {
  const source = http.createServer(handler);
  source.listen(0, '127.0.0.1');
  await once(source, 'listening');
  const proxy = createProxy({ accessKeys: { 'client-proxy-key-0123456789abcdef': { apps: [{ platform: 'android', package_name: 'com.example.a' }], endpoints: ['GET /maxReport'] } }, reportKey: 'server-secret', timeoutMs,
    fetchImpl: (url, options) => {
      assert.equal(url.origin + url.pathname, 'https://r.applovin.com/maxReport');
      assert.equal(options.method, 'GET');
      return fetch(`http://127.0.0.1:${source.address().port}${url.pathname}${url.search}`, options);
    } });
  proxy.listen(0, '127.0.0.1');
  await once(proxy, 'listening');
  t.after(async () => {
    for (const server of [proxy, source]) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  });
  const url = `http://127.0.0.1:${proxy.address().port}/maxReport?api_key=client-proxy-key-0123456789abcdef&filter_package_name=com.example.a&columns=day,package_name,platform,impressions`;
  return { source, proxy, url, request: init => fetch(url, init) };
}

test('actual HTTP: compressed CSV is decoded once and framing headers are not forwarded', { timeout: 3000 }, async t => {
  const csv = 'Day,Package_name,Platform,Impressions\n2026-12-09,com.example.a,android,100\n';
  const zipped = gzipSync(csv);
  const f = await fixture(t, (req, res) => {
    assert.equal(new URL(req.url, 'http://local').searchParams.get('api_key'), 'server-secret');
    assert.equal(req.headers.authorization, undefined);
    assert.equal(req.headers.cookie, undefined);
    res.writeHead(200, { 'content-type': 'text/csv', 'content-encoding': 'gzip', 'content-length': zipped.length });
    res.end(zipped);
  });
  const r = await f.request({ headers: { authorization: 'private', cookie: 'private=1' } });
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-encoding'), null);
  assert.equal(Number(r.headers.get('content-length')), Buffer.byteLength(csv));
  assert.equal(await r.text(), csv);
});

test('actual HTTP: upstream reset before headers returns a usable 502', { timeout: 3000 }, async t => {
  const f = await fixture(t, (req) => req.socket.destroy());
  const r = await f.request();
  assert.equal(r.status, 502);
  assert.deepEqual(await r.json(), { error: 'Upstream unavailable' });
});

test('actual HTTP: upstream reset after headers but before data returns a usable 502', { timeout: 3000 }, async t => {
  const f = await fixture(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'text/csv' });
    res.flushHeaders();
    setTimeout(() => res.destroy(), 30);
  });
  const r = await f.request();
  assert.equal(r.status, 502);
  assert.deepEqual(await r.json(), { error: 'Upstream unavailable' });
});

test('actual HTTP: partial body is never reported as a complete report', { timeout: 3000 }, async t => {
  const f = await fixture(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'text/csv', 'content-length': '1000' });
    res.write('partial');
    setTimeout(() => res.destroy(), 30);
  });
  const r = await f.request();
  assert.equal(r.status, 502);
  assert.equal(r.headers.get('x-proxy-error'), '1');
  assert.deepEqual(await r.json(), { error: 'Upstream unavailable' });
});

test('actual HTTP: stalled first byte returns 502 and releases upstream', { timeout: 3000 }, async t => {
  let closed;
  const disconnected = new Promise(resolve => { closed = resolve; });
  const f = await fixture(t, (req, res) => {
    res.writeHead(200, { 'content-type': 'text/csv' });
    res.flushHeaders();
    res.on('close', closed);
  }, 60);
  const r = await f.request();
  assert.equal(r.status, 502);
  assert.deepEqual(await r.json(), { error: 'Upstream timeout or request cancelled' });
  await disconnected;
});

test('actual HTTP: redirect does not forward credentials to its target', { timeout: 3000 }, async t => {
  let calls = 0;
  const f = await fixture(t, (req, res) => {
    calls++;
    res.writeHead(302, { location: '/redirect-target', 'set-cookie': 'secret=1' });
    res.end('redirect');
  });
  const r = await f.request();
  assert.equal(r.status, 302);
  assert.equal(await r.text(), 'redirect');
  assert.equal(r.headers.get('location'), null);
  assert.equal(r.headers.get('set-cookie'), null);
  assert.equal(calls, 1);
});

test('actual HTTP: client disconnect before response headers cancels upstream', { timeout: 3000 }, async t => {
  let received, closed;
  const accepted = new Promise(resolve => { received = resolve; });
  const disconnected = new Promise(resolve => { closed = resolve; });
  const f = await fixture(t, (req, res) => {
    received();
    res.on('close', closed);
  });
  const controller = new AbortController();
  const pending = f.request({ signal: controller.signal });
  await accepted;
  controller.abort();
  await assert.rejects(pending);
  await disconnected;
});

test('actual HTTP: raw invalid targets and key variants never reach upstream', { timeout: 3000 }, async t => {
  let calls = 0;
  const f = await fixture(t, (req, res) => { calls++; res.end('unexpected'); });
  const port = f.proxy.address().port;
  const query = '?api_key=client-proxy-key-0123456789abcdef&filter_package_name=com.example.a';
  for (const target of [
    'https://evil.example/maxReport' + query,
    '//evil.example/maxReport' + query,
    '/%252e%252e/maxReport' + query,
    '/maxReport/..' + query,
    '/maxReport' + query + '&api%5fkey=attacker',
    '/maxReport' + query + '&filter_package_name%20=other',
  ]) {
    const result = await new Promise((resolve, reject) => {
      const req = http.get({ hostname: '127.0.0.1', port, path: target }, res => {
        res.resume(); res.on('end', () => resolve(res.statusCode));
      });
      req.on('error', reject);
    });
    assert.ok([400, 403, 404].includes(result), target);
  }
  assert.equal(calls, 0);
});
