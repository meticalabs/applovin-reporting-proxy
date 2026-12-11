import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createProxy, validateAccessKeys } from '../server.js';

const android = { platform: 'android', package_name: 'com.example.a' };
const entry = (more = {}) => ({ apps: [android], endpoints: ['GET /maxReport'], ...more });
const credentials = { reportKey: 'real-report-secret', managementKey: 'real-management-secret' };
const exampleConfig = JSON.parse(readFileSync(new URL('../access-keys.example.json', import.meta.url), 'utf8'));
const exampleEntry = exampleConfig['replace-with-a-random-proxy-key'];

for (const [label, config] of [
  ['revoke instead of revoked', { 'client-proxy-key-0123456789abcdef': entry({ revoke: true }) }],
  ['expires instead of expires_at', { 'client-proxy-key-0123456789abcdef': entry({ expires: '2020-01-01T00:00:00Z' }) }],
  ['expiresAt instead of expires_at', { 'client-proxy-key-0123456789abcdef': entry({ expiresAt: '2020-01-01T00:00:00Z' }) }],
  ['rate_limit instead of rate_limits', { 'client-proxy-key-0123456789abcdef': entry({ rate_limit: { reporting: { requests: 5, window_seconds: 3600 } } }) }],
  ['an unknown rate limit group', { 'client-proxy-key-0123456789abcdef': entry({ rate_limits: { reportng: { requests: 5, window_seconds: 3600 } } }) }],
  ['rate limits written as text', { 'client-proxy-key-0123456789abcdef': entry({ rate_limits: '5 per hour' }) }],
  ['null rate limits', { 'client-proxy-key-0123456789abcdef': entry({ rate_limits: null }) }],
  ['a null rate limit group', { 'client-proxy-key-0123456789abcdef': entry({ rate_limits: { reporting: null } }) }],
  ['an unknown app field', { 'client-proxy-key-0123456789abcdef': { ...entry(), apps: [{ ...android, storeid: '12345' }] } }],
  ['an expiry on February 30', { 'client-proxy-key-0123456789abcdef': entry({ expires_at: '2026-02-30T00:00:00Z' }) }],
  ['an expiry on February 29 of a common year', { 'client-proxy-key-0123456789abcdef': entry({ expires_at: '2026-02-29T12:00:00+02:00' }) }],
  ['the unedited example key', exampleConfig],
  ['a key shorter than 32 characters', { ['k'.repeat(31)]: entry() }],
]) test(`configuration rejects ${label} at load and at reload`, () => {
  assert.throws(() => validateAccessKeys(config));
  assert.throws(() => createProxy({ ...credentials, accessKeys: config }));
  const server = createProxy({ ...credentials, accessKeys: { 'client-proxy-key-0123456789abcdef': entry() } });
  assert.throws(() => server.replaceAccessKeys(config));
});

test('configuration accepts every documented field, a leap day written with an offset, and the example under a real key', () => {
  const complete = { 'client-proxy-key-0123456789abcdef': { apps: [android, { platform: 'ios', package_name: 'com.example.a', store_id: '12345' }],
    endpoints: ['GET /maxReport'], revoked: false, expires_at: '2028-02-29T23:30:00-05:00',
    rate_limits: { reporting: { requests: 5, window_seconds: 60 }, mediation: { requests: 5, window_seconds: 60 } } } };
  assert.doesNotThrow(() => validateAccessKeys(complete));
  assert.doesNotThrow(() => validateAccessKeys({ 'a-random-proxy-key-0123456789abcdef': exampleEntry }));
  const server = createProxy({ ...credentials, accessKeys: { 'client-proxy-key-0123456789abcdef': entry() } });
  assert.doesNotThrow(() => server.replaceAccessKeys(complete));
});
