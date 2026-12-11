import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { ProxyError, pair, parseTarget, quotaLimiter, reportingScope, rowAllowed, validateAccessKeys } from './lib/policy.js';
import { filterResponse, leaksCredential, objectFields } from './lib/response.js';
export { validateAccessKeys } from './lib/policy.js';

const ORIGINS = { reporting: 'https://r.applovin.com', mediation: 'https://o.applovin.com' };

function requestBody(req, signal, maxBytes) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    const cleanup = () => {
      req.off('data', data); req.off('end', end); req.off('error', fail);
      signal.removeEventListener('abort', aborted);
    };
    const fail = error => { cleanup(); req.pause(); reject(error); };
    const aborted = () => fail(new ProxyError(408, 'Request body timeout'));
    const end = () => { cleanup(); resolve(Buffer.concat(chunks)); };
    const data = chunk => {
      size += chunk.length;
      if (size > maxBytes) fail(new ProxyError(413, 'Request exceeds configured buffer limit'));
      else chunks.push(chunk);
    };
    req.on('data', data); req.on('end', end); req.on('error', fail);
    signal.addEventListener('abort', aborted, { once: true });
    if (signal.aborted) aborted();
  });
}

function verifyAdUnitUpdate(body, unitId, owner) {
  let text, update;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(body);
    update = JSON.parse(text);
  } catch { throw new ProxyError(400, 'Ad-unit update must be UTF-8 JSON'); }
  if (!update || typeof update !== 'object' || Array.isArray(update)) throw new ProxyError(400, 'Ad-unit update must be a JSON object');
  let names;
  try { names = objectFields(text, text.indexOf('{')).keys(); } catch { throw new ProxyError(400, 'Ad-unit update repeats a top-level field'); }
  const expected = { id: unitId, platform: owner.platform, package_name: owner.package_name };
  for (const name of names) {
    const folded = name.toUpperCase().toLowerCase().replace(/[^a-z_]/g, '');
    if (!Object.hasOwn(expected, folded)) continue;
    if (folded !== name) throw new ProxyError(400, 'Ad-unit update respells an identity field');
    const value = name === 'platform' && typeof update.platform === 'string' ? update.platform.toLowerCase() : update[name];
    if (value !== expected[name]) throw new ProxyError(403, 'Ad-unit update names a different ad unit or app');
  }
}

export function createProxy({ accessKeys, reportKey, managementKey, basePath = '', timeoutMs = 30_000,
  maxResponseBytes = 128 * 1024 * 1024, maxRequestBytes = 16 * 1024 * 1024,
  ownershipTtlMs = 60_000, fetchImpl = fetch, now = Date.now }) {
  let permissions = validateAccessKeys(accessKeys);
  const secrets = [reportKey, managementKey];
  if (secrets.some(key => typeof key !== 'string' || !key.trim() || key !== key.trim())) throw new Error('Both AppLovin credentials must be nonempty and unpadded');
  if ([...permissions.keys()].some(key => secrets.includes(key))) throw new Error('Proxy keys must be independent');
  if (basePath && (!/^\/[A-Za-z0-9_/-]+$/.test(basePath) || basePath.endsWith('/') || basePath.includes('//'))) throw new Error('Invalid BASE_PATH');
  for (const value of [timeoutMs, maxResponseBytes, maxRequestBytes, ownershipTtlMs]) {
    if (!Number.isSafeInteger(value) || value < 1) throw new Error('Invalid resource limit');
  }
  const consume = quotaLimiter(now);
  let owners = new Map(), ownersUntil = 0, ownersRefresh = null;
  const refreshOwners = async upstream => {
    const refreshed = new Map();
    // Ownership lookups are account reads, never the requested write. They
    // consume mediation quota and never leave the proxy unfiltered.
    for (let offset = 0; ;) {
      if (offset >= 100_000) throw new ProxyError(502, 'Ad-unit catalogue exceeds configured lookup limit');
      const catalogue = await upstream(`/mediation/v1/ad_units?limit=1000&offset=${offset}`, { apiGroup: 'mediation' });
      if (catalogue.status === 429) {
        const retryAfter = catalogue.headers.get('retry-after');
        const headers = retryAfter && !leaksCredential(retryAfter, secrets) ? { 'Retry-After': retryAfter } : {};
        throw new ProxyError(429, 'Unable to resolve ad-unit ownership', headers, 429);
      }
      if (catalogue.status !== 200) throw new ProxyError(502, 'Unable to resolve ad-unit ownership', {}, catalogue.status);
      let units;
      try { units = JSON.parse(catalogue.body); } catch { throw new ProxyError(502, 'Invalid ad-unit catalogue'); }
      if (!Array.isArray(units)) throw new ProxyError(502, 'Invalid ad-unit catalogue');
      for (const item of units) {
        if (!item || typeof item.id !== 'string' || typeof item.platform !== 'string' || typeof item.package_name !== 'string' || refreshed.has(item.id)) {
          throw new ProxyError(502, 'Invalid ad-unit catalogue');
        }
        refreshed.set(item.id, { platform: item.platform.toLowerCase(), package_name: item.package_name });
      }
      if (!units.length) break;
      offset += units.length;
    }
    owners = refreshed;
    ownersUntil = now() + ownershipTtlMs;
  };

  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref();
    const disconnected = () => { if (!res.writableFinished) controller.abort(); };
    res.on('close', disconnected);
    const sendError = error => {
      if (res.destroyed) return;
      if (!req.complete) res.setHeader('Connection', 'close');
      res.writeHead(error.status, { 'Content-Type': 'application/json', 'X-Proxy-Error': '1', ...error.headers });
      res.end(JSON.stringify({ error: error.message, ...(error.upstreamStatus ? { upstreamStatus: error.upstreamStatus } : {}) }));
    };
    try {
      const { path, upstreamPath, params, pieces } = parseTarget(req.url, basePath);
      if (path === '/_proxy/health' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end('{"status":"ok"}');
      }
      if (path === '/_proxy' || path.startsWith('/_proxy/')) throw new ProxyError(404, 'Not found');
      const group = path.startsWith('/mediation/') ? 'mediation' : 'reporting';
      if (req.headersDistinct['api-key']?.length > 1) throw new ProxyError(400, 'Duplicate Api-Key header');
      const clientKey = req.headers['api-key'] ?? (group === 'reporting' ? params.get('api_key') : null);
      if (!clientKey) throw new ProxyError(401, 'Proxy key missing');
      const permission = permissions.get(clientKey);
      if (!permission) throw new ProxyError(401, 'Proxy key unknown');
      if (permission.revoked) throw new ProxyError(401, 'Proxy key revoked');
      if (permission.expiresAt <= now()) throw new ProxyError(401, 'Proxy key expired');
      if (!permission.endpoints.some(rule => rule.method === req.method && rule.path.test(path))) throw new ProxyError(403, 'Endpoint outside key scope');
      let scope = { apps: permission.apps, pairs: permission.pairs,
        platforms: [...new Set(permission.apps.map(a => a.platform))], packages: [...new Set(permission.apps.map(a => a.package_name))] };
      if (group === 'reporting') scope = reportingScope(permission, params, path, pieces);

      const upstream = async (target, { method = 'GET', body, headers = {}, apiGroup = group } = {}) => {
        controller.signal.throwIfAborted();
        const remaining = consume(clientKey, apiGroup, permission.limits[apiGroup]);
        res.setHeader('X-RateLimit-Remaining', remaining);
        const url = new URL(ORIGINS[apiGroup] + target);
        if (apiGroup === 'reporting') url.search += `${url.search ? '&' : '?'}api_key=${encodeURIComponent(reportKey)}`;
        else headers['Api-Key'] = managementKey;
        const response = await fetchImpl(url, { method, body, headers, redirect: 'manual', signal: controller.signal });
        const chunks = [];
        let length = 0;
        if (response.body) for await (const chunk of response.body) {
          length += chunk.length;
          if (length > maxResponseBytes) { controller.abort(); throw new ProxyError(502, 'Upstream response exceeds configured buffer limit'); }
          chunks.push(Buffer.from(chunk));
        }
        const data = Buffer.concat(chunks);
        if (leaksCredential(data.toString('utf8'), secrets)) throw new ProxyError(502, 'Upstream response contained a protected credential');
        // Nothing is streamed before it has passed scope and credential checks.
        return { status: response.status, headers: response.headers, body: data };
      };

      const unit = /^\/mediation\/v1\/(?:ad_unit|ad_unit_experiment)\/([A-Za-z0-9_-]+)(?:\/|$)/.exec(path);
      if (unit) {
        while (ownersRefresh) {
          try { await ownersRefresh; } catch (error) { if (error.upstreamStatus) throw error; }
        }
        if (ownersUntil <= now()) {
          ownersRefresh = refreshOwners(upstream).finally(() => { ownersRefresh = null; });
          await ownersRefresh;
        }
        const owner = owners.get(unit[1]);
        if (!owner || !permission.pairs.has(pair(owner))) throw new ProxyError(403, 'Ad unit outside key scope');
        scope = { apps: [owner], pairs: new Set([pair(owner)]), platforms: [owner.platform], packages: [owner.package_name] };
      }

      let body;
      if (req.method === 'POST') {
        if (req.headers['content-encoding'] !== undefined) throw new ProxyError(400, 'Ad-unit update with Content-Encoding cannot be verified');
        // Keep the bytes, including full ad_network_settings and unknown fields.
        body = await requestBody(req, controller.signal, maxRequestBytes);
        verifyAdUnitUpdate(body, unit[1], scope.apps[0]);
      }
      const headers = {};
      for (const name of ['content-type', 'accept', 'accept-language']) {
        if (req.headers[name]) headers[name] = req.headers[name];
      }
      const target = upstreamPath + (pieces.length ? '?' + pieces.join('&') : '');
      const result = await upstream(target, { method: req.method, body, headers });
      let data = result.body;
      if (result.status >= 200 && result.status < 300) {
        // Even authorized single-unit responses must not claim a different owner.
        if (unit && /json/i.test(result.headers.get('content-type') || '') && data.length) {
          let object;
          try { object = JSON.parse(data); } catch { throw new ProxyError(502, 'Invalid upstream JSON'); }
          if (object?.package_name !== undefined || object?.platform !== undefined) {
            if (!rowAllowed(object, scope, true)) throw new ProxyError(502, 'Upstream ad-unit ownership changed');
          }
        }
        data = filterResponse(data, result.headers.get('content-type') || '', scope,
          { requireIdentity: group === 'mediation' || path !== '/maxReport', owned: Boolean(unit), download: path === '/max/userAdRevenueReport' });
      }
      // Preserve native error statuses/bodies (in particular 400 versus 429).
      // Never follow or expose redirects, cookies, account auth, or stale framing.
      res.statusCode = result.status;
      for (const name of ['content-type', 'retry-after', 'content-disposition']) {
        const value = result.headers.get(name);
        if (value && !leaksCredential(value, secrets)) res.setHeader(name, value);
      }
      res.end(data);
    } catch (error) {
      sendError(error instanceof ProxyError ? error : new ProxyError(502, controller.signal.aborted ? 'Upstream timeout or request cancelled' : 'Upstream unavailable'));
    } finally {
      clearTimeout(timer);
      res.off('close', disconnected);
    }
  });
  server.replaceAccessKeys = config => {
    const replacement = validateAccessKeys(config);
    if ([...replacement.keys()].some(key => secrets.includes(key))) throw new Error('Proxy keys must be independent');
    permissions = replacement;
    // Previously authorized requests already in flight may finish. New requests
    // immediately see the replacement; quota history survives a reload.
  };
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const readConfig = () => JSON.parse(readFileSync(process.env.ACCESS_KEYS_FILE || './access-keys.json', 'utf8'));
    const server = createProxy({ accessKeys: readConfig(), reportKey: process.env.APPLOVIN_REPORT_KEY,
      managementKey: process.env.APPLOVIN_MANAGEMENT_KEY, basePath: process.env.BASE_PATH || '',
      timeoutMs: Number(process.env.UPSTREAM_TIMEOUT_MS || 30000),
      maxResponseBytes: Number(process.env.MAX_RESPONSE_BYTES || 128 * 1024 * 1024),
      maxRequestBytes: Number(process.env.MAX_REQUEST_BYTES || 16 * 1024 * 1024) });
    const port = Number(process.env.PORT || 3000);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid PORT');
    server.on('error', () => { console.error('Unable to listen'); process.exitCode = 1; });
    server.listen(port, process.env.HOST || '0.0.0.0', () => console.log(`Listening on port ${port}`));
    process.on('SIGHUP', () => {
      try { server.replaceAccessKeys(readConfig()); console.log('Access configuration reloaded'); }
      catch { console.error('Access configuration reload rejected; previous configuration retained'); }
    });
    for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.close());
  } catch {
    // Parser/fetch errors may contain credentials. Only fixed messages are logged.
    console.error('Startup failed: check AppLovin credentials, access configuration and server settings');
    process.exitCode = 1;
  }
}
