import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { ProxyError, parseTarget, quotaLimiter, reportingQuery, userLevelQuery, validateAccessKeys } from './lib/policy.js';
import { filterResponse, leaksCredential, userLevelCsv, userLevelLink } from './lib/response.js';
export { validateAccessKeys } from './lib/policy.js';

// The only upstream operations: GET of the MAX revenue report and of the user-level ad revenue report.
const UPSTREAM_REPORT = 'https://r.applovin.com/maxReport';
const UPSTREAM_USER_LEVEL = 'https://r.applovin.com/max/userAdRevenueReport';
// The user-level response from r.applovin.com is a small JSON object holding the download link.
const USER_LEVEL_LINK_BYTES = 64 * 1024;
const USER_LEVEL_RETRY_SECONDS = '30';

// User-level exports buffer and check a whole file, so only one runs at a time in this
// process. The slot is freed only after the handler has finished with its buffers and
// the response is closed (sent, failed or abandoned by the client).
let userLevelExportRunning = false;

function takeUserLevelSlot(res) {
  userLevelExportRunning = true;
  let holds = 2;
  const release = () => {
    holds -= 1;
    if (holds === 0) {
      userLevelExportRunning = false;
    }
  };
  if (res.closed) {
    release();
  } else {
    res.once('close', release);
  }
  return release;
}

export function createProxy({ accessKeys, reportKey, basePath = '', timeoutMs = 30_000,
  maxResponseBytes = 128 * 1024 * 1024, maxUserLevelBytes = 32 * 1024 * 1024, fetchImpl = fetch, now = Date.now, ...unsupported }) {
  if (Object.hasOwn(unsupported, 'managementKey')) {
    throw new Error('The Management Key is not used by this proxy');
  }
  let permissions = validateAccessKeys(accessKeys);
  const secrets = [reportKey];
  if (typeof reportKey !== 'string' || !reportKey.trim() || reportKey !== reportKey.trim()) {
    throw new Error('The AppLovin Report Key must be nonempty and unpadded');
  }
  if ([...permissions.keys()].some(key => secrets.includes(key))) throw new Error('Proxy keys must be independent');
  if (basePath && (!/^\/[A-Za-z0-9_/-]+$/.test(basePath) || basePath.endsWith('/') || basePath.includes('//'))) throw new Error('Invalid BASE_PATH');
  for (const value of [timeoutMs, maxResponseBytes, maxUserLevelBytes]) {
    if (!Number.isSafeInteger(value) || value < 1) throw new Error('Invalid resource limit');
  }
  const consume = quotaLimiter(now);

  async function readBody(response, controller, limit) {
    const chunks = [];
    let length = 0;
    if (response.body) {
      for await (const chunk of response.body) {
        length += chunk.length;
        if (length > limit) {
          controller.abort();
          throw new ProxyError(502, 'Upstream response exceeds configured buffer limit');
        }
        chunks.push(Buffer.from(chunk));
      }
    }
    return Buffer.concat(chunks);
  }

  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref();
    const disconnected = () => { if (!res.writableFinished) controller.abort(); };
    let releaseUserLevelSlot = null;
    res.on('close', disconnected);
    const sendError = error => {
      if (res.destroyed) return;
      if (!req.complete) res.setHeader('Connection', 'close');
      res.writeHead(error.status, { 'Content-Type': 'application/json', 'X-Proxy-Error': '1', ...error.headers });
      res.end(JSON.stringify({ error: error.message }));
    };
    try {
      const { path, query } = parseTarget(req.url, basePath);
      if (path === '/_proxy/health' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end('{"status":"ok"}');
      }
      if (path === '/_proxy' || path.startsWith('/_proxy/')) throw new ProxyError(404, 'Not found');
      if (req.headersDistinct['api-key']?.length > 1) throw new ProxyError(400, 'Duplicate Api-Key header');
      const clientKey = req.headers['api-key'] ?? query.get('api_key');
      if (!clientKey) throw new ProxyError(401, 'Proxy key missing');
      const permission = permissions.get(clientKey);
      if (!permission) throw new ProxyError(401, 'Proxy key unknown');
      if (permission.revoked) throw new ProxyError(401, 'Proxy key revoked');
      if (permission.expiresAt <= now()) throw new ProxyError(401, 'Proxy key expired');
      if (!permission.endpoints.has(`${req.method} ${path}`)) {
        throw new ProxyError(403, 'Endpoint outside key scope');
      }

      if (path === '/max/userAdRevenueReport') {
        const { search, impressions } = userLevelQuery(permission.userLevel, query);
        controller.signal.throwIfAborted();
        if (userLevelExportRunning) {
          throw new ProxyError(429, 'A user-level export is already running', { 'Retry-After': USER_LEVEL_RETRY_SECONDS });
        }
        res.setHeader('X-RateLimit-Remaining', consume(clientKey, permission.limit));
        releaseUserLevelSlot = takeUserLevelSlot(res);
        const url = new URL(UPSTREAM_USER_LEVEL);
        url.search = `${search}&api_key=${encodeURIComponent(reportKey)}`;
        const response = await fetchImpl(url, { method: 'GET', redirect: 'manual', signal: controller.signal });
        const body = await readBody(response, controller, USER_LEVEL_LINK_BYTES);
        // Native error statuses are kept without the proxy-error marker, as for /maxReport,
        // but the native body is replaced: only the status and Retry-After are passed on.
        if (response.status >= 400 && response.status < 600) {
          const retryAfter = response.headers.get('retry-after');
          if (retryAfter && !leaksCredential(retryAfter, secrets)) {
            res.setHeader('Retry-After', retryAfter);
          }
          res.writeHead(response.status, { 'Content-Type': 'application/json' });
          return res.end('{"error":"AppLovin user-level report request failed"}');
        }
        if (response.status !== 200) {
          throw new ProxyError(502, 'AppLovin user-level report request failed');
        }
        // The signed link is fetched here with the same deadline, no redirects and its own size limit.
        const link = userLevelLink(body);
        const download = await fetchImpl(link, { method: 'GET', redirect: 'manual', signal: controller.signal });
        const csv = await readBody(download, controller, maxUserLevelBytes);
        if (download.status !== 200) {
          throw new ProxyError(502, 'User-level report download failed');
        }
        const data = userLevelCsv(csv, permission.userLevel, impressions);
        if (leaksCredential(data.toString('utf8'), [...secrets, link])) {
          throw new ProxyError(502, 'Upstream response contained a protected credential');
        }
        res.writeHead(200, { 'Content-Type': 'text/csv; charset=utf-8' });
        return res.end(data);
      }

      // The upstream query is rebuilt from validated values; no client text is forwarded as-is.
      const { search, scope } = reportingQuery(permission, query);
      controller.signal.throwIfAborted();
      res.setHeader('X-RateLimit-Remaining', consume(clientKey, permission.limit));
      const url = new URL(UPSTREAM_REPORT);
      url.search = `${search}&api_key=${encodeURIComponent(reportKey)}`;
      const response = await fetchImpl(url, { method: 'GET', redirect: 'manual', signal: controller.signal });
      let data = await readBody(response, controller, maxResponseBytes);
      if (leaksCredential(data.toString('utf8'), secrets)) throw new ProxyError(502, 'Upstream response contained a protected credential');
      // Nothing is sent before it has passed scope and credential checks.
      if (response.status >= 200 && response.status < 300) {
        data = filterResponse(data, response.headers.get('content-type') || '', scope);
      }
      // Preserve native error statuses/bodies (in particular 400 versus 429).
      // Never follow or expose redirects, cookies, account auth, or stale framing.
      res.statusCode = response.status;
      for (const name of ['content-type', 'retry-after', 'content-disposition']) {
        const value = response.headers.get(name);
        if (value && !leaksCredential(value, secrets)) res.setHeader(name, value);
      }
      res.end(data);
    } catch (error) {
      sendError(error instanceof ProxyError ? error : new ProxyError(502, controller.signal.aborted ? 'Upstream timeout or request cancelled' : 'Upstream unavailable'));
    } finally {
      clearTimeout(timer);
      res.off('close', disconnected);
      if (releaseUserLevelSlot) {
        releaseUserLevelSlot();
      }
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
  if (process.env.APPLOVIN_MANAGEMENT_KEY !== undefined) {
    // Reporting-only: the account's write credential must not be present in this process.
    console.error('Startup failed: remove APPLOVIN_MANAGEMENT_KEY; this proxy uses only the Report Key');
    process.exitCode = 1;
  } else {
    try {
      const readConfig = () => JSON.parse(readFileSync(process.env.ACCESS_KEYS_FILE || './access-keys.json', 'utf8'));
      const server = createProxy({ accessKeys: readConfig(), reportKey: process.env.APPLOVIN_REPORT_KEY,
        basePath: process.env.BASE_PATH || '',
        timeoutMs: Number(process.env.UPSTREAM_TIMEOUT_MS || 30000),
        maxResponseBytes: Number(process.env.MAX_RESPONSE_BYTES || 128 * 1024 * 1024),
        maxUserLevelBytes: Number(process.env.MAX_USER_LEVEL_BYTES || 32 * 1024 * 1024) });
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
      console.error('Startup failed: check the AppLovin Report Key, access configuration and server settings');
      process.exitCode = 1;
    }
  }
}
