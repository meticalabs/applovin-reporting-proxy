import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createProxy } from '../server.js';

const owned = { platform: 'android', package_name: 'com.example.a' };
const json = value => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });

test('ownership catalogue keeps paging when AppLovin returns pages shorter than the requested limit', async t => {
  const account = Array.from({ length: 250 }, (_, i) => ({ id: `unit${i}`, ...owned }));
  const appLovinPageCap = 100;
  const calls = [];
  const server = createProxy({ reportKey: 'report-secret', managementKey: 'management-secret',
    accessKeys: { 'client-proxy-key-0123456789abcdef': { apps: [owned], endpoints: ['GET /mediation/v1/ad_unit/{id}'] } },
    fetchImpl: async url => {
      calls.push(url);
      if (url.pathname !== '/mediation/v1/ad_units') return json(account.find(unit => unit.id === url.pathname.split('/').pop()));
      const offset = Number(url.searchParams.get('offset'));
      return json(account.slice(offset, offset + Math.min(Number(url.searchParams.get('limit')), appLovinPageCap)));
    } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });

  const response = await fetch(`http://127.0.0.1:${server.address().port}/mediation/v1/ad_unit/unit249`, { headers: { 'Api-Key': 'client-proxy-key-0123456789abcdef' } });
  assert.equal(response.status, 200);
  assert.deepEqual(calls.filter(url => url.pathname === '/mediation/v1/ad_units').map(url => url.searchParams.get('offset')), ['0', '100', '200', '250']);
});
