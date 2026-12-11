import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createProxy } from '../server.js';

const owned = { platform: 'android', package_name: 'com.example.a' };
const endpoints = ['GET /mediation/v1/ad_unit/{id}'];
const account = Array.from({ length: 5 }, (_, i) => ({ id: `unit${i}`, ...owned }));
const json = (value, status = 200, headers = {}) => new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json', ...headers } });
const catalogueFromOffset = url => json(account.slice(Number(url.searchParams.get('offset'))));

async function startWithHeldCatalogue(t, accessKeys, answerCatalogue) {
  const calls = [];
  let releaseCatalogue;
  const catalogueReleased = new Promise(resolve => { releaseCatalogue = resolve; });
  const server = createProxy({ reportKey: 'report-secret', managementKey: 'management-secret', accessKeys,
    fetchImpl: async url => {
      calls.push(url);
      if (url.pathname !== '/mediation/v1/ad_units') return json(account.find(unit => unit.id === url.pathname.split('/').pop()));
      await catalogueReleased;
      return answerCatalogue(url);
    } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  const requestAllBeforeCatalogueAnswers = async requests => {
    const responses = [];
    for (const [id, key] of requests) {
      const arrived = once(server, 'request');
      responses.push(fetch(`${base}/mediation/v1/ad_unit/${id}`, { headers: { 'Api-Key': key } }));
      await arrived;
    }
    releaseCatalogue();
    return Promise.all(responses);
  };
  const catalogueOffsets = () => calls.filter(url => url.pathname === '/mediation/v1/ad_units').map(url => url.searchParams.get('offset'));
  return { requestAllBeforeCatalogueAnswers, catalogueOffsets };
}

test('concurrent requests on an expired ownership cache share one catalogue read', async t => {
  const f = await startWithHeldCatalogue(t, { 'client-proxy-key-0123456789abcdef': { apps: [owned], endpoints } }, catalogueFromOffset);
  const responses = await f.requestAllBeforeCatalogueAnswers(account.map(unit => [unit.id, 'client-proxy-key-0123456789abcdef']));
  assert.deepEqual(responses.map(response => response.status), [200, 200, 200, 200, 200]);
  assert.deepEqual(f.catalogueOffsets(), ['0', '5']);
});

test('an AppLovin refusal of the shared catalogue read reaches every waiting request', async t => {
  const f = await startWithHeldCatalogue(t, { 'client-proxy-key-0123456789abcdef': { apps: [owned], endpoints } },
    () => json({ message: 'Too Many Requests' }, 429, { 'retry-after': '1800' }));
  const responses = await f.requestAllBeforeCatalogueAnswers(account.map(unit => [unit.id, 'client-proxy-key-0123456789abcdef']));
  for (const response of responses) {
    assert.equal(response.status, 429);
    assert.equal(response.headers.get('retry-after'), '1800');
    assert.equal((await response.json()).upstreamStatus, 429);
  }
  assert.deepEqual(f.catalogueOffsets(), ['0']);
});

test('a waiting request does not inherit the local quota failure of the request that started the refresh', async t => {
  const starter = { apps: [owned], endpoints, rate_limits: { mediation: { requests: 1, window_seconds: 60 } } };
  const f = await startWithHeldCatalogue(t, { 'starter-proxy-key-0123456789abcdef': starter, 'client-proxy-key-0123456789abcdef': { apps: [owned], endpoints } }, catalogueFromOffset);
  const [starterResponse, waiterResponse] = await f.requestAllBeforeCatalogueAnswers([['unit0', 'starter-proxy-key-0123456789abcdef'], ['unit1', 'client-proxy-key-0123456789abcdef']]);
  assert.equal(starterResponse.status, 429);
  assert.equal((await starterResponse.json()).upstreamStatus, undefined);
  assert.equal(waiterResponse.status, 200);
  assert.deepEqual(f.catalogueOffsets(), ['0', '0', '5']);
});
