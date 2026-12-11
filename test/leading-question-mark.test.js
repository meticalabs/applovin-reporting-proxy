import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createProxy } from '../server.js';

const android = { platform: 'android', package_name: 'com.example.a' };

for (const filter of ['filter_package_name=com.example.a', 'filter_platform=android']) {
  test(`a second leading question mark cannot pass off ${filter} as the scope filter`, async t => {
    const calls = [];
    const server = createProxy({ reportKey: 'real-report-secret', managementKey: 'real-management-secret',
      accessKeys: { 'client-proxy-key-0123456789abcdef': { apps: [android], endpoints: ['GET /maxReport'] } },
      fetchImpl: async url => { calls.push(url); return new Response('{"code":200,"count":0,"results":[]}', { headers: { 'content-type': 'application/json' } }); } });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
    const response = await fetch(`http://127.0.0.1:${server.address().port}/maxReport??${filter}&columns=day,application,estimated_revenue`, { headers: { 'Api-Key': 'client-proxy-key-0123456789abcdef' } });
    assert.equal(response.status, 400);
    assert.equal(calls.length, 0);
  });
}
