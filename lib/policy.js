const PACKAGE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const PLATFORMS = new Set(['android', 'ios', 'fireos']);
export const pair = app => `${app.platform.toLowerCase()}\0${app.package_name}`;

export class ProxyError extends Error {
  constructor(status, message, headers = {}, upstreamStatus) {
    super(message);
    Object.assign(this, { status, headers, upstreamStatus });
  }
}

export function validateAccessKeys(config) {
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error('Access keys must be an object');
  }
  return new Map(Object.entries(config).map(([key, entry]) => {
    if (!key.trim() || key !== key.trim() || !entry || Array.isArray(entry) || !Array.isArray(entry.apps) || !entry.apps.length ||
        entry.apps.some(app => !app || !PLATFORMS.has(app.platform) || typeof app.package_name !== 'string' || !PACKAGE.test(app.package_name) ||
          (app.store_id !== undefined && (typeof app.store_id !== 'string' || !/^[A-Za-z0-9._-]+$/.test(app.store_id))))) {
      throw new Error('Each key needs explicit platform/package_name app pairs');
    }
    if (key === 'replace-with-a-random-proxy-key') throw new Error('Replace the example proxy key');
    if (key.length < 32) throw new Error('Proxy key must be at least 32 characters');
    if (Object.keys(entry).some(field => !['apps', 'endpoints', 'rate_limits', 'revoked', 'expires_at'].includes(field))) throw new Error('Unknown access key field');
    if (entry.apps.some(app => Object.keys(app).some(field => !['platform', 'package_name', 'store_id'].includes(field)))) throw new Error('Unknown app field');
    const isPlainObject = value => typeof value === 'object' && value !== null && !Array.isArray(value);
    if (entry.rate_limits !== undefined && (!isPlainObject(entry.rate_limits) ||
        Object.entries(entry.rate_limits).some(([group, limit]) => !['reporting', 'mediation'].includes(group) || !isPlainObject(limit)))) throw new Error('Invalid rate limit');
    if (!Array.isArray(entry.endpoints) || !entry.endpoints.length) throw new Error('Endpoint permissions required');
    const endpoints = entry.endpoints.map(rule => {
      const match = /^(GET|POST) (\/[A-Za-z0-9_./{}-]+)$/.exec(rule);
      if (!match || match[2].includes('..') || match[2].includes('//') || match[2].startsWith('/_proxy/')) {
        throw new Error('Invalid endpoint permission');
      }
      // {id} matches one literal path segment. No broad wildcard write grants.
      if (match[1] === 'POST' && match[2] !== '/mediation/v1/ad_unit/{id}' &&
          !/^\/mediation\/v1\/ad_unit\/[A-Za-z0-9_-]+$/.test(match[2])) {
        throw new Error('Only ad-unit updates may be granted write access');
      }
      const segments = match[2].split('/').map(segment => {
        if (segment === '{id}') return '[A-Za-z0-9_-]+';
        if (/[{}]/.test(segment)) throw new Error('Only whole-segment {id} placeholders are supported');
        return segment.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      });
      return { method: match[1], path: new RegExp(`^${segments.join('/')}$`) };
    });
    if (entry.revoked !== undefined && typeof entry.revoked !== 'boolean') throw new Error('Invalid revoked flag');
    if (entry.expires_at !== undefined && (typeof entry.expires_at !== 'string' ||
        !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/.test(entry.expires_at))) throw new Error('Expiry must include a timezone');
    const writtenExpiryDate = entry.expires_at?.slice(0, 10);
    if (writtenExpiryDate !== undefined && new Date(writtenExpiryDate).toJSON()?.slice(0, 10) !== writtenExpiryDate) throw new Error('Expiry date does not exist');
    const expiresAt = entry.expires_at === undefined ? Infinity : Date.parse(entry.expires_at);
    if (!Number.isFinite(expiresAt) && expiresAt !== Infinity) throw new Error('Invalid expiry');
    if (entry.expires_at !== undefined && typeof entry.expires_at !== 'string') throw new Error('Invalid expiry');
    const limits = {};
    for (const group of ['reporting', 'mediation']) {
      const limit = entry.rate_limits?.[group] ?? { requests: group === 'reporting' ? 600 : 1000, window_seconds: 3600 };
      if (!Number.isSafeInteger(limit.requests) || limit.requests < 1 ||
          !Number.isSafeInteger(limit.window_seconds) || limit.window_seconds < 1) throw new Error('Invalid rate limit');
      limits[group] = { requests: limit.requests, windowMs: limit.window_seconds * 1000 };
    }
    return [key, { ...entry, apps: entry.apps.map(app => ({ ...app })), endpoints, expiresAt, limits,
      pairs: new Set(entry.apps.map(pair)) }];
  }));
}

export function parseTarget(target, basePath) {
  if (!target.startsWith('/') || target.startsWith('//') || /[\\#\x00-\x20\x7f]/.test(target)) {
    throw new ProxyError(400, 'Invalid request target');
  }
  const split = target.indexOf('?');
  const rawPath = split < 0 ? target : target.slice(0, split);
  let decodedPath;
  try { decodedPath = decodeURIComponent(rawPath); } catch { throw new ProxyError(400, 'Invalid request path encoding'); }
  // Decode once for authorization, but retain the original path upstream. Reject
  // encoded separators, traversal and double encoding that routers can disagree on.
  if (/%(?:2f|5c)/i.test(rawPath) || /[%\\?#\x00-\x20\x7f]|\/\//.test(decodedPath) || decodedPath.split('/').some(p => p === '.' || p === '..')) {
    throw new ProxyError(400, 'Ambiguous request path');
  }
  if (basePath && !rawPath.startsWith(`${basePath}/`)) throw new ProxyError(404, 'Not found');
  const path = decodedPath.slice(basePath.length);
  const upstreamPath = rawPath.slice(basePath.length);
  const query = split < 0 ? '' : target.slice(split + 1);
  if (query.startsWith('?')) throw new ProxyError(400, 'Ambiguous request query');
  const params = new URLSearchParams(query);
  // Only authorization/scope parameters must be unambiguous. Other parameters,
  // including repeats, retain their exact spelling, encoding and order upstream.
  const sensitive = new Set(['api_key', 'filter_package_name', 'filter_platform', 'application', 'platform', 'store_id']);
  for (const name of params.keys()) {
    if (sensitive.has(name) && params.getAll(name).length !== 1) throw new ProxyError(400, 'Duplicate scope or authentication parameter');
    const canonical = name.toLowerCase().replace(/[^a-z_]/g, '');
    if (sensitive.has(canonical) && canonical !== name) throw new ProxyError(400, 'Ambiguous scope or authentication parameter');
  }
  const pieces = query ? query.split('&').filter(piece => {
    const name = new URLSearchParams(piece).keys().next().value;
    return name !== 'api_key';
  }) : [];
  return { path, upstreamPath, params, pieces };
}

export function reportingScope(permission, params, path, pieces) {
  const add = (name, value) => pieces.push(`${encodeURIComponent(name)}=${encodeURIComponent(value)}`);
  const parseFilter = (name, values, normalize = x => x) => {
    if (!params.has(name)) return null;
    const parts = params.get(name).split(',').map(normalize);
    if (!parts.length || parts.some(value => !value || !values.has(value))) throw new ProxyError(403, 'App outside key scope');
    return [...new Set(parts)];
  };
  const platforms = parseFilter('filter_platform', new Set(permission.apps.map(a => a.platform)), x => x.toLowerCase());
  const packages = parseFilter('filter_package_name', new Set(permission.apps.map(a => a.package_name)));
  if (platforms && packages && platforms.some(platform => packages.some(package_name => !permission.pairs.has(pair({ platform, package_name }))))) {
    throw new ProxyError(403, 'Platform/package pair outside key scope');
  }
  let apps = permission.apps.filter(a => (!platforms || platforms.includes(a.platform)) && (!packages || packages.includes(a.package_name)));
  if (!apps.length) throw new ProxyError(403, 'App outside key scope');

  if (path === '/max/userAdRevenueReport') {
    // This native endpoint selects one app and returns its signed download URL.
    // Its selectors differ from maxReport; filter_* alone cannot secure it.
    const platform = params.get('platform')?.toLowerCase();
    const application = params.get('application');
    const storeId = params.get('store_id');
    if (params.has('platform') && !PLATFORMS.has(platform)) throw new ProxyError(403, 'App outside key scope');
    if (params.has('application') && !application) throw new ProxyError(403, 'App outside key scope');
    if (params.has('store_id') && !storeId) throw new ProxyError(403, 'App outside key scope');
    apps = apps.filter(a => (!platform || a.platform === platform) && (!application || a.package_name === application) &&
      (!storeId || a.store_id === storeId || (a.platform !== 'ios' && a.package_name === storeId)));
    if (!apps.length) throw new ProxyError(403, 'App outside key scope');
    if (new Set(apps.map(pair)).size !== 1) throw new ProxyError(400, 'User-level reports require one application and platform');
    if (!platform) add('platform', apps[0].platform);
    if (!application && !storeId) add('application', apps[0].package_name);
  } else {
    if (!platforms) add('filter_platform', [...new Set(apps.map(a => a.platform))].join(','));
    if (!packages) add('filter_package_name', [...new Set(apps.map(a => a.package_name))].join(','));
  }
  return { apps, pairs: new Set(apps.map(pair)), platforms: [...new Set(apps.map(a => a.platform))],
    packages: [...new Set(apps.map(a => a.package_name))] };
}

export function rowAllowed(row, scope, requireIdentity = false) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) throw new ProxyError(502, 'Cannot verify upstream app scope');
  const pkg = row.package_name;
  const platform = row.platform;
  if (requireIdentity && (typeof pkg !== 'string' || typeof platform !== 'string')) throw new ProxyError(502, 'Upstream app identity missing');
  if (pkg !== undefined && typeof pkg !== 'string' || platform !== undefined && typeof platform !== 'string') {
    throw new ProxyError(502, 'Invalid upstream app identity');
  }
  const packages = pkg === undefined ? scope.packages : [pkg];
  const platforms = platform === undefined ? scope.platforms : [platform.toLowerCase()];
  const possibilities = platforms.flatMap(p => packages.map(package_name => scope.pairs.has(pair({ platform: p, package_name }))));
  if (possibilities.every(Boolean)) return true;
  if (possibilities.some(Boolean)) throw new ProxyError(502, 'Cannot verify mixed-platform aggregate; include platform and package_name columns or narrow the app filters');
  return false;
}

export function quotaLimiter(now = Date.now) {
  const buckets = new Map();
  return function consume(key, group, limit) {
    const time = now();
    const specs = [[`${key}\0${group}`, limit]];
    if (group === 'mediation') specs.push(['\0account-mediation', { requests: 2000, windowMs: 3600000 }]);
    const checked = specs.map(([id, spec]) => {
      const queue = (buckets.get(id) || []).filter(t => t > time - spec.windowMs);
      buckets.set(id, queue);
      if (queue.length >= spec.requests) throw new ProxyError(429, 'Proxy quota exceeded', {
        'Retry-After': String(Math.max(1, Math.ceil((queue[0] + spec.windowMs - time) / 1000))), 'X-RateLimit-Remaining': '0',
      });
      return { queue, spec };
    });
    checked.forEach(({ queue }) => queue.push(time));
    return String(Math.min(...checked.map(({ queue, spec }) => spec.requests - queue.length)));
  };
}
