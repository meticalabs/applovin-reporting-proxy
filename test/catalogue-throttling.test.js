import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createProxy } from '../server.js';

const owned = { platform: 'android', package_name: 'com.example.a' };

async function requestWhileCatalogueThrottled(t, retryAfter) {
  const calls = [];
  const server = createProxy({ reportKey: 'report-secret', managementKey: 'management-secret',
    accessKeys: { 'client-proxy-key-0123456789abcdef': { apps: [owned], endpoints: ['GET /mediation/v1/ad_unit/{id}'] } },
    fetchImpl: async url => {
      calls.push(url);
      return new Response('{"message":"Too Many Requests"}', { status: 429, headers: { 'content-type': 'application/json', 'retry-after': retryAfter } });
    } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const response = await fetch(`http://127.0.0.1:${server.address().port}/mediation/v1/ad_unit/unit1`, { headers: { 'Api-Key': 'client-proxy-key-0123456789abcdef' } });
  return { response, calls };
}

test('AppLovin throttling the ownership lookup reaches the client as 429 with its Retry-After', async t => {
  const { response, calls } = await requestWhileCatalogueThrottled(t, '1800');
  assert.equal(response.status, 429);
  assert.equal(response.headers.get('retry-after'), '1800');
  assert.equal(response.headers.get('x-proxy-error'), '1');
  assert.equal((await response.json()).upstreamStatus, 429);
  assert.deepEqual(calls.map(url => url.pathname), ['/mediation/v1/ad_units']);
});

test('a throttled ownership lookup withholds a Retry-After that echoes a credential', async t => {
  const { response } = await requestWhileCatalogueThrottled(t, 'management-secret');
  assert.equal(response.status, 429);
  assert.equal(response.headers.get('retry-after'), null);
});
