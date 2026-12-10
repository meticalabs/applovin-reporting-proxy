import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { Readable } from 'node:stream';
import { once } from 'node:events';

const UPSTREAM = 'https://r.applovin.com/maxReport';
const PACKAGE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function validateAccessKeys(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config) || !Object.keys(config).length) {
    throw new Error('Access keys must be a nonempty JSON object');
  }
  for (const [key, packages] of Object.entries(config)) {
    if (!key.trim() || !Array.isArray(packages) || !packages.length ||
        packages.some(p => typeof p !== 'string' || !PACKAGE.test(p))) {
      throw new Error('Each access key must map to a nonempty array of literal package names');
    }
  }
  return new Map(Object.entries(config).map(([key, packages]) => [key, new Set(packages)]));
}

export function createProxy({ accessKeys, upstreamKey, timeoutMs = 30_000, fetchImpl = fetch }) {
  const permissions = validateAccessKeys(accessKeys);
  if (typeof upstreamKey !== 'string' || !upstreamKey.trim()) throw new Error('APPLOVIN_API_KEY is required');
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs <= 0) throw new Error('Timeout must be a positive integer');

  return createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const error = (status, message) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: message }));
    };
    if (req.method !== 'GET') {
      res.setHeader('Allow', 'GET');
      return error(405, 'Only GET is supported');
    }
    // Only origin-form requests to this exact path; never accept a caller-supplied host.
    if (!req.url.startsWith('/maxReport?') && req.url !== '/maxReport') return error(404, 'Not found');
    const url = new URL(req.url, 'http://localhost');
    const params = url.searchParams;
    const seen = new Set();
    for (const [name] of params) {
      if (!/^[a-z][a-z0-9_]*$/.test(name) || seen.has(name)) {
        return error(400, 'Duplicate or ambiguous query parameter');
      }
      seen.add(name);
    }
    const allowed = permissions.get(params.get('api_key'));
    if (!allowed) return error(401, 'Invalid access key');
    const packageName = params.get('filter_package_name');
    if (!packageName || !PACKAGE.test(packageName)) return error(400, 'One literal filter_package_name is required');
    if (!allowed.has(packageName)) return error(403, 'Package not allowed');

    const upstream = new URL(UPSTREAM);
    params.set('api_key', upstreamKey);
    upstream.search = params.toString();
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref();
    const disconnected = () => { if (!res.writableFinished) controller.abort(); };
    res.on('close', disconnected);
    try {
      const response = await fetchImpl(upstream, { redirect: 'manual', signal: controller.signal });
      // Do not follow redirects or pass Location/Set-Cookie through to clients.
      res.statusCode = response.status;
      for (const name of ['content-type', 'retry-after']) {
        const value = response.headers.get(name);
        if (value) res.setHeader(name, value);
      }
      if (response.body) {
        // pipeline() destroys the client socket even when no response has started.
        // Keep it writable so early body failures can return a useful 502/504.
        for await (const chunk of Readable.fromWeb(response.body, { signal: controller.signal })) {
          if (!res.write(chunk)) await once(res, 'drain', { signal: controller.signal });
        }
      }
      res.end();
    } catch {
      if (res.destroyed) return;
      if (res.headersSent) res.destroy();
      else error(controller.signal.aborted ? 504 : 502, controller.signal.aborted ? 'Upstream timeout' : 'Upstream unavailable');
    } finally {
      clearTimeout(timer);
      res.off('close', disconnected);
    }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const server = createProxy({
      accessKeys: JSON.parse(readFileSync(process.env.ACCESS_KEYS_FILE || './access-keys.json', 'utf8')),
      upstreamKey: process.env.APPLOVIN_API_KEY,
    });
    const port = Number(process.env.PORT || 3000);
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('Invalid PORT');
    server.on('error', () => { console.error('Unable to listen'); process.exitCode = 1; });
    server.listen(port, '0.0.0.0', () => console.log(`Listening on port ${port}`));
    for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => server.close());
  } catch {
    // JSON/parser errors can contain secret file contents. Never print them.
    console.error('Startup failed: check APPLOVIN_API_KEY, ACCESS_KEYS_FILE, its JSON mapping, and PORT');
    process.exitCode = 1;
  }
}
