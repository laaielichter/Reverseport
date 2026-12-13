// Passive HAR 1.2 evidence. No network, replay, raw body or cookie-value export.
import { RPError } from './util.mjs';
import { jsonEvidence, record, pickSections } from './local-evidence.mjs';
export const CAPTURE_SECTIONS = ['endpoints', 'requests', 'responses', 'failures', 'latency', 'redirects', 'cache', 'cors', 'graphql', 'cookies'];
const BODY_LIMIT = 1024 * 1024;
const header = (headers, name) => (Array.isArray(headers) ? headers : []).filter(h => typeof h?.name === 'string' && h.name.toLowerCase() === name).map(h => String(h.value ?? '')).join(', ');
export function capturedUrl(raw, base) {
  try { const u = new URL(raw, base); if (!['http:', 'https:'].includes(u.protocol)) return null; u.username = ''; u.password = ''; u.hash = ''; return u; } catch { return null; }
}
export async function readCapture(file) {
  const { data, source } = await jsonEvidence(file);
  if (!record(data?.log) || !Array.isArray(data.log.entries)) throw new RPError('BAD_FORMAT', 'Expected HAR JSON with log.entries.');
  const entries = [], issues = [];
  for (const [index, e] of data.log.entries.entries()) {
    const url = typeof e?.request?.url === 'string' ? capturedUrl(e.request.url) : null;
    const method = e?.request?.method;
    if (!url || typeof method !== 'string' || !/^[A-Za-z]+$/.test(method) || !record(e?.response)) { issues.push({ entry: index, reason: 'Missing/invalid HTTP request URL, method or response.' }); continue; }
    entries.push({ index, url, method: method.toUpperCase(), request: e.request, response: e.response, time: Number.isFinite(e.time) && e.time >= 0 ? e.time : null, started: e.startedDateTime });
  }
  return { source, entries, issues, total: data.log.entries.length };
}
function body(text, encoding) {
  if (typeof text !== 'string') return { available: false, reason: 'body-not-retained' };
  if (Buffer.byteLength(text) > BODY_LIMIT) return { available: false, reason: 'body-over-1-MiB' };
  if (encoding && encoding !== 'base64') return { available: false, reason: 'unsupported-content-encoding' };
  if (encoding === 'base64') {
    if (text.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(text)) return { available: false, reason: 'invalid-base64' };
    text = Buffer.from(text, 'base64').toString('utf8');
  }
  try { return { available: true, value: JSON.parse(text) }; } catch { return { available: false, reason: 'not-json' }; }
}
// Finite shape inference: observed types only, never a claim about all valid inputs.
function shape(value) {
  const fields = new Map(); let nodes = 0, complete = true;
  function visit(v, pointer, depth) {
    if (++nodes > 1000 || depth > 6) { complete = false; return; }
    const type = v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v;
    if (!fields.has(pointer)) fields.set(pointer, new Set()); fields.get(pointer).add(type);
    if (Array.isArray(v)) { for (const item of v) { if (nodes >= 1000) { complete = false; break; } visit(item, `${pointer}/*`, depth + 1); } }
    else if (record(v)) for (const [k, item] of Object.entries(v)) { if (nodes >= 1000) { complete = false; break; } visit(item, `${pointer}/${k.replace(/~/g, '~0').replace(/\//g, '~1')}`, depth + 1); }
  }
  visit(value, '', 0);
  return { complete, fields: [...fields].map(([pointer, types]) => ({ pointer, types: [...types].sort() })) };
}
// Recognize document-level operation declarations, excluding fields and fragments.
function graphqlOperations(text) {
  const operations = []; let depth = 0, parens = 0, definition = true, pending = null;
  for (const match of text.matchAll(/[_A-Za-z][_0-9A-Za-z]*|[{}()$:@!\[\],=]/g)) {
    const token = match[0];
    if (!depth && token === '(') { parens++; pending = null; continue; }
    if (!depth && token === ')') { parens = Math.max(0, parens - 1); continue; }
    if (!depth && parens) continue;
    if (token === '{') {
      if (!depth && definition) operations.push({ type: 'query', name: null });
      depth++; definition = false; pending = null; continue;
    }
    if (token === '}') { depth = Math.max(0, depth - 1); if (!depth) definition = true; continue; }
    if (depth) continue;
    if (definition) {
      definition = false;
      if (['query', 'mutation', 'subscription'].includes(token)) { pending = { type: token, name: null }; operations.push(pending); }
    } else if (pending) {
      if (/^[_A-Za-z]/.test(token)) pending.name = token;
      pending = null;
    }
  }
  return operations;
}
const identity = e => ({ entry: e.index, method: e.method, url: e.url.href });
export async function captureTool({ file, section = 'all', offset = 0, limit = 20 } = {}) {
  const { source, entries, issues, total } = await readCapture(file);
  const out = Object.fromEntries(CAPTURE_SECTIONS.map(s => [s, []]));
  const wants = name => section === 'all' || section === name;
  const endpoints = new Map(), timings = new Map(), urls = new Map();
  for (const e of wants('redirects') ? entries : []) { if (!urls.has(e.url.href)) urls.set(e.url.href, []); urls.get(e.url.href).push(e.index); }
  for (const e of entries) {
    const id = identity(e), key = `${e.method} ${e.url.origin}${e.url.pathname}`;
    if (wants('endpoints')) {
      if (!endpoints.has(key)) endpoints.set(key, { method: e.method, origin: e.url.origin, path: e.url.pathname, queryNames: new Set(), statuses: new Set(), entries: [] });
      const ep = endpoints.get(key); for (const k of e.url.searchParams.keys()) ep.queryNames.add(k);
      if (Number.isInteger(e.response.status)) ep.statuses.add(e.response.status); ep.entries.push(e.index);
    }
    for (const name of ['requests', 'responses'].filter(wants)) {
      const decoded = name === 'requests' ? body(e.request.postData?.text) : body(e.response.content?.text, e.response.content?.encoding);
      out[name].push({ ...id, available: decoded.available, ...(decoded.available ? { observed: shape(decoded.value) } : { reason: decoded.reason }) });
    }
    if (wants('failures') && (!Number.isInteger(e.response.status) || e.response.status === 0 || e.response.status >= 400)) out.failures.push({ ...id, status: e.response.status ?? null, kind: e.response.status === 0 ? 'transport-failure' : !Number.isInteger(e.response.status) ? 'unknown-status' : 'http-error' });
    if (wants('latency')) { if (!timings.has(key)) timings.set(key, []); timings.get(key).push(e); }
    const location = header(e.response.headers, 'location') || e.response.redirectURL;
    if (wants('redirects') && e.response.status >= 300 && e.response.status < 400 && e.response.status !== 304) {
      const target = location ? capturedUrl(location, e.url.href) : null;
      out.redirects.push({ ...id, status: e.response.status, target: target?.href ?? null, crossOrigin: target ? target.origin !== e.url.origin : null, capturedFollowups: target ? (urls.get(target.href) ?? []).filter(i => i > e.index) : [], limitation: 'Followups are URL matches; causal attribution is not established.' });
    }
    if (wants('cache')) {
      const cc = header(e.response.headers, 'cache-control');
      const etag = header(e.response.headers, 'etag');
      const findings = [];
      if (/\bno-store\b/i.test(cc) && /\b(public|s-maxage)\b/i.test(cc)) findings.push('no-store-with-shared-cache-directive');
      if (/\bpublic\b|\bs-maxage\s*=/i.test(cc) && (header(e.request.headers, 'authorization') || header(e.response.headers, 'set-cookie'))) findings.push('shared-cache-with-auth-or-cookie-review');
      if (e.response.status === 304 && !header(e.request.headers, 'if-none-match') && !header(e.request.headers, 'if-modified-since')) findings.push('304-without-retained-validator');
      out.cache.push({ ...id, cacheControl: cc || null, etagPresent: !!etag, lastModifiedPresent: !!header(e.response.headers, 'last-modified'), findings });
    }
    if (wants('cors')) {
      const origin = header(e.request.headers, 'origin'), allow = header(e.response.headers, 'access-control-allow-origin');
      if (origin && origin !== e.url.origin) {
        const credentials = header(e.response.headers, 'access-control-allow-credentials').toLowerCase() === 'true';
        const reasons = [];
        if (!allow) reasons.push('allow-origin-not-retained');
        else if (allow !== '*' && allow !== origin) reasons.push('origin-mismatch');
        if (allow === '*' && credentials) reasons.push('wildcard-with-credentials');
        out.cors.push({ ...id, origin, allowOrigin: allow || null, credentials, findings: reasons, limitation: 'Capture-level checks only; browser credential mode and preflight success may be unknown.' });
      }
    }
    if (wants('graphql')) {
      const requestBody = body(e.request.postData?.text);
      const gql = requestBody.available ? (Array.isArray(requestBody.value) ? requestBody.value : [requestBody.value]) : [];
      if (e.url.searchParams.has('query')) gql.push({ query: e.url.searchParams.get('query'), operationName: e.url.searchParams.get('operationName') });
      for (const [batchIndex, g] of gql.entries()) if (record(g) && (typeof g.query === 'string' || record(g.extensions?.persistedQuery))) {
        // Named operations are lexical candidates; comments are stripped, strings are not interpreted as code.
        const q = String(g.query ?? '').replace(/"""[\s\S]*?"""|"(?:\\.|[^"\\])*"|#[^\n\r]*/g, ' ');
        const operations = graphqlOperations(q);
        out.graphql.push({ ...id, batchIndex, selectedOperation: typeof g.operationName === 'string' ? g.operationName : null, operations, variableNames: record(g.variables) ? Object.keys(g.variables) : [], persisted: !!g.extensions?.persistedQuery, confidence: 'lexical-candidate' });
      }
    }
    for (const h of wants('cookies') && Array.isArray(e.response.headers) ? e.response.headers : []) if (typeof h?.name === 'string' && h.name.toLowerCase() === 'set-cookie' && typeof h.value === 'string') {
      const [pair, ...attrs] = h.value.split(';'); const eq = pair.indexOf('=');
      if (eq < 1) continue;
      const name = pair.slice(0, eq).trim(); const a = new Map(attrs.map(s => { const i = s.indexOf('='); return i < 0 ? [s.trim().toLowerCase(), true] : [s.slice(0, i).trim().toLowerCase(), s.slice(i + 1).trim()]; }));
      const findings = [];
      if (String(a.get('samesite')).toLowerCase() === 'none' && !a.has('secure')) findings.push('samesite-none-without-secure');
      if (name.startsWith('__Secure-') && !a.has('secure')) findings.push('secure-prefix-without-secure');
      if (name.startsWith('__Host-') && (!a.has('secure') || a.has('domain') || a.get('path') !== '/')) findings.push('host-prefix-requirements-not-met');
      out.cookies.push({ ...id, name, secure: a.has('secure'), httpOnly: a.has('httponly'), sameSite: a.get('samesite') ?? null, findings });
    }
  }
  out.endpoints = [...endpoints.values()].map(e => ({ ...e, queryNames: [...e.queryNames].sort(), statuses: [...e.statuses].sort((a,b) => a-b) }));
  out.latency = [...timings].map(([endpoint, samples]) => {
    const measured = samples.filter(e => e.time !== null).sort((a,b) => a.time-b.time);
    return { endpoint, samples: samples.length, measured: measured.length, missing: samples.length - measured.length, medianMs: measured.length ? measured[Math.floor((measured.length - 1) / 2)].time : null, p95Ms: measured.length ? measured[Math.ceil(measured.length * 0.95) - 1].time : null, slowestEntry: measured.at(-1)?.index ?? null };
  });
  return { source, coverage: { totalEntries: total, examined: entries.length, invalid: issues.length, issues: pickSections({ issues }, 'issues', offset, limit).issues }, limitations: ['Only retained HAR data is examined; missing bodies/headers are not proof of absence.', 'Body shapes are observations, not complete API schemas. No live requests are sent.'], sections: pickSections(out, section, offset, limit) };
}
