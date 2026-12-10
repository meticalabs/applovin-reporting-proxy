import { ProxyError, rowAllowed } from './policy.js';

// Locate values in already-validated JSON. Kept rows retain their original bytes,
// including large integer IDs, decimal precision, unknown fields and whitespace.
function valueEnd(text, start) {
  let i = start;
  if (text[i] === '"') {
    for (i++; i < text.length; i++) {
      if (text[i] === '\\') i++;
      else if (text[i] === '"') return i + 1;
    }
  }
  if (text[i] === '[' || text[i] === '{') {
    let depth = 0;
    for (; i < text.length; i++) {
      if (text[i] === '"') { i = valueEnd(text, i) - 1; continue; }
      if (text[i] === '[' || text[i] === '{') depth++;
      if ((text[i] === ']' || text[i] === '}') && --depth === 0) return i + 1;
    }
  }
  while (i < text.length && !/[\s,}\]]/.test(text[i])) i++;
  return i;
}
const skip = (text, start) => { while (/\s/.test(text[start] || '') && start < text.length) start++; return start; };

export function objectFields(text, start) {
  const fields = new Map();
  let i = skip(text, start + 1);
  while (text[i] !== '}') {
    const end = valueEnd(text, i);
    const name = JSON.parse(text.slice(i, end));
    i = skip(text, skip(text, end) + 1);
    const next = valueEnd(text, i);
    if (fields.has(name)) throw new ProxyError(502, 'Ambiguous upstream response');
    fields.set(name, [i, next]);
    i = skip(text, next);
    if (text[i] === ',') i = skip(text, i + 1);
  }
  return fields;
}

function filterJson(body, scope, requireIdentity, owned) {
  const text = body.toString('utf8');
  let parsed;
  try { parsed = JSON.parse(text); } catch { throw new ProxyError(502, 'Invalid upstream JSON'); }
  const start = skip(text, 0);
  let rows, bounds, countBounds;
  if (Array.isArray(parsed)) { rows = parsed; bounds = [start, valueEnd(text, start)]; }
  else if (parsed && typeof parsed === 'object') {
    const fields = objectFields(text, start);
    const rowsKey = ['results', 'data', 'ad_units'].find(name => Array.isArray(parsed[name]));
    if (rowsKey) { rows = parsed[rowsKey]; bounds = fields.get(rowsKey); countBounds = fields.get('count'); }
    else {
      if (owned && parsed.package_name === undefined && parsed.platform === undefined) return body;
      if (rowAllowed(parsed, scope, true)) return body;
      throw new ProxyError(502, 'Upstream object outside key scope');
    }
  } else throw new ProxyError(502, 'Cannot verify upstream app scope');
  const keep = rows.map(row => rowAllowed(row, scope, requireIdentity));
  if (keep.every(Boolean)) return body;
  const raw = [];
  let i = skip(text, bounds[0] + 1);
  for (let index = 0; index < rows.length; index++) {
    const end = valueEnd(text, i);
    if (keep[index]) raw.push(text.slice(i, end));
    i = skip(text, end);
    if (text[i] === ',') i = skip(text, i + 1);
  }
  const edits = [[bounds[0], bounds[1], `[${raw.join(',')}]`]];
  if (countBounds && typeof parsed.count === 'number') edits.push([...countBounds, String(raw.length)]);
  let result = text;
  for (const [from, to, value] of edits.sort((a, b) => b[0] - a[0])) result = result.slice(0, from) + value + result.slice(to);
  return Buffer.from(result);
}

// RFC 4180 records, including quoted commas, escaped quotes and embedded CR/LF.
// Keep the original record slices; filtering never rewrites CSV field values.
function csvRecords(text) {
  const records = [];
  let start = 0, field = '', fields = [], quoted = false, afterQuote = false;
  const finish = end => { records.push({ fields: [...fields, field], raw: text.slice(start, end) }); start = end; field = ''; fields = []; afterQuote = false; };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (i === 0 && ch === '\uFEFF') continue;
    if (quoted) {
      if (ch === '"' && text[i + 1] === '"') { field += '"'; i++; }
      else if (ch === '"') { quoted = false; afterQuote = true; }
      else field += ch;
    } else if (ch === '"' && field === '' && !afterQuote) quoted = true;
    else if (ch === ',') { fields.push(field); field = ''; afterQuote = false; }
    else if (ch === '\r' || ch === '\n') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      finish(i + 1);
    } else {
      if (afterQuote || ch === '"') throw new ProxyError(502, 'Invalid upstream CSV');
      field += ch;
    }
  }
  if (quoted) throw new ProxyError(502, 'Incomplete upstream CSV');
  if (start < text.length) finish(text.length);
  return records;
}

function filterCsv(body, scope, requireIdentity) {
  const records = csvRecords(body.toString('utf8'));
  if (!records.length) return body;
  const columns = records[0].fields.map((f, i) => (i === 0 ? f.replace(/^\uFEFF/, '') : f).toLowerCase());
  if (new Set(columns).size !== columns.length) throw new ProxyError(502, 'Ambiguous upstream CSV');
  const kept = [records[0].raw];
  for (const record of records.slice(1)) {
    if (record.fields.length !== columns.length) throw new ProxyError(502, 'Invalid upstream CSV row');
    if (rowAllowed(Object.fromEntries(columns.map((name, i) => [name, record.fields[i]])), scope, requireIdentity)) kept.push(record.raw);
  }
  return kept.length === records.length ? body : Buffer.from(kept.join(''));
}

export function filterResponse(body, contentType, scope, { requireIdentity = false, owned = false, download = false } = {}) {
  if (!body.length) return body;
  // AppLovin's user-level endpoint can return JSON with no Content-Type at all.
  // Inspect it without adding or normalizing the native response header.
  if (download || /json/i.test(contentType) || (!contentType && /^[\s]*[\[{]/.test(body.toString('utf8', 0, 128)))) {
    if (download) {
      let result;
      try { result = JSON.parse(body); } catch { throw new ProxyError(502, 'Invalid upstream JSON'); }
      // Request selectors already resolve exactly one authorized app. Preserve the
      // native signed-URL response; do not fetch or expose another account's file.
      if (!result || typeof result !== 'object' || Array.isArray(result)) throw new ProxyError(502, 'Invalid user report response');
      return body;
    }
    return filterJson(body, scope, requireIdentity, owned);
  }
  if (/csv/i.test(contentType)) return filterCsv(body, scope, requireIdentity);
  throw new ProxyError(502, 'Cannot verify upstream response format');
}

export function leaksCredential(value, secrets) {
  let text = String(value);
  for (let i = 0; i < 3; i++) {
    if (secrets.some(secret => text.includes(secret) || text.includes(JSON.stringify(secret).slice(1, -1)))) return true;
    const unescaped = text.replace(/\\u([\da-f]{4})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16))).replace(/\\\//g, '/');
    const decoded = unescaped.replace(/(?:%[\da-f]{2})+/gi, encoded => {
      try { return decodeURIComponent(encoded); } catch { return encoded; }
    });
    if (decoded === text) break;
    text = decoded;
  }
  return secrets.some(secret => text.includes(secret));
}
