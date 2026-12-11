import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createProxy } from '../server.js';

const entry = { apps: [{ platform: 'android', package_name: 'com.example.a' }], endpoints: ['GET /maxReport'] };

async function serve(t, accessKeys) {
  const server = createProxy({ reportKey: 'real-report-secret', managementKey: 'real-management-secret', accessKeys,
    fetchImpl: async () => { throw new Error('No upstream call expected'); } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const requestNotGrantedPath = () => fetch(`http://127.0.0.1:${server.address().port}/not-granted`, { headers: { 'Api-Key': 'client-proxy-key-0123456789abcdef' } });
  return { server, requestNotGrantedPath };
}

test('reloading an empty map after removing the only key ends its access', async t => {
  const { server, requestNotGrantedPath } = await serve(t, { 'client-proxy-key-0123456789abcdef': entry });
  assert.equal((await requestNotGrantedPath()).status, 403);
  server.replaceAccessKeys({});
  const response = await requestNotGrantedPath();
  assert.equal(response.status, 401); assert.match((await response.json()).error, /unknown/);
});

test('an empty map starts the proxy with no keys', async t => {
  const { requestNotGrantedPath } = await serve(t, {});
  const response = await requestNotGrantedPath();
  assert.equal(response.status, 401); assert.match((await response.json()).error, /unknown/);
});
