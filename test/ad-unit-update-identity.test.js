import test from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createProxy } from '../server.js';

const owned = { id: 'owned1', platform: 'android', package_name: 'com.example.a' };
const victim = { id: 'victim1', platform: 'android', package_name: 'com.other.app' };
const json = value => new Response(JSON.stringify(value), { headers: { 'content-type': 'application/json' } });

async function postUpdate(t, body, headers = {}) {
  const calls = [];
  const server = createProxy({ reportKey: 'real-report-secret', managementKey: 'real-management-secret',
    accessKeys: { 'client-proxy-key-0123456789abcdef': { apps: [{ platform: owned.platform, package_name: owned.package_name }], endpoints: ['POST /mediation/v1/ad_unit/{id}'] } },
    fetchImpl: async (url, opts) => { calls.push({ url, ...opts }); return json(url.pathname.endsWith('/ad_units') ? [owned, victim].slice(Number(url.searchParams.get('offset'))) : owned); } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); });
  const response = await fetch(`http://127.0.0.1:${server.address().port}/mediation/v1/ad_unit/owned1`,
    { method: 'POST', body, headers: { 'Api-Key': 'client-proxy-key-0123456789abcdef', 'Content-Type': 'application/json', ...headers } });
  return { status: response.status, writes: calls.filter(call => call.method === 'POST') };
}

for (const [label, body] of [
  ['another ad unit and app', JSON.stringify({ ...victim, ad_network_settings: [] })],
  ['another ad unit id', '{"id":"victim1"}'],
  ['a non-string ad unit id', '{"id":["owned1"]}'],
  ['another package', '{"package_name":"com.other.app"}'],
  ['another platform', '{"platform":"ios"}'],
]) test(`ad-unit update naming ${label} is refused before it is forwarded`, async t => {
  const { status, writes } = await postUpdate(t, body);
  assert.equal(status, 403);
  assert.equal(writes.length, 0);
});

for (const [label, body, headers] of [
  ['invalid JSON', '{"id":"owned1"'],
  ['a JSON array', '[{"id":"owned1"}]'],
  ['a repeated id', '{"id":"victim1","id":"owned1"}'],
  ['a repeated escaped id', '{"id":"victim1","i\\u0064":"owned1"}'],
  ['a respelled id', '{"ID":"victim1"}'],
  ['an overlong UTF-8 id', Buffer.concat([Buffer.from('{"i'), Buffer.from([0xc1, 0xa4]), Buffer.from('":"victim1"}')])],
  ['a Content-Encoding header', '{"ad_network_settings":[]}', { 'Content-Encoding': 'gzip' }],
]) test(`unverifiable ad-unit update with ${label} is rejected before it is forwarded`, async t => {
  const { status, writes } = await postUpdate(t, body, headers);
  assert.equal(status, 400);
  assert.equal(writes.length, 0);
});

test('ad-unit update matching its owner is forwarded byte for byte with nested and unknown fields', async t => {
  const body = ' { "id" : "owned1", "platform":"ANDROID", "package_name":"com.example.a", "ad_network_settings":[{"FUTURE":{"id":"victim1"}}], "unknown":true }\n';
  const { status, writes } = await postUpdate(t, body);
  assert.equal(status, 200);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].body.toString(), body);
});
