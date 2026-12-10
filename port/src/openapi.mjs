// OpenAPI 3 JSON contract analysis, local references only. No remote resolution.
import { RPError } from './util.mjs';
import { jsonEvidence, record, pickSections } from './local-evidence.mjs';
import { readCapture } from './capture.mjs';
export const OPENAPI_SECTIONS = ['operations', 'references', 'security', 'changes', 'coverage'];
const METHODS = ['get', 'put', 'post', 'delete', 'options', 'head', 'patch', 'trace'];
function pointer(root, ref) {
  if (ref === '#') return root;
  try { ref = decodeURIComponent(ref); } catch { return undefined; }
  if (!ref.startsWith('#/')) return undefined;
  let value = root;
  for (const raw of ref.slice(2).split('/')) {
    const key = raw.replace(/~1/g, '/').replace(/~0/g, '~');
    if (value === null || typeof value !== 'object' || !Object.hasOwn(value, key)) return undefined;
    value = value[key];
  }
  return value;
}
function resolve(root, value) {
  const seen = new Set();
  while (record(value) && typeof value.$ref === 'string') {
    if (seen.has(value.$ref)) return null;
    seen.add(value.$ref); value = pointer(root, value.$ref);
  }
  return value;
}
async function readContract(file) {
  const evidence = await jsonEvidence(file), root = evidence.data;
  if (!record(root) || !/^3\.[01]\.\d+$/.test(root.openapi ?? '') || !record(root.paths)) throw new RPError('BAD_FORMAT', 'Expected OpenAPI 3.0.x or 3.1.x JSON with paths; YAML and external references are not loaded.');
  const operations = [], unresolvedPaths = [];
  for (const [route, raw] of Object.entries(root.paths)) {
    if (!route.startsWith('/')) continue;
    const item = resolve(root, raw);
    if (!record(item)) { unresolvedPaths.push(route); continue; }
    for (const method of METHODS) if (record(item[method])) {
      const op = item[method];
      const params = new Map();
      for (const rawP of [...(Array.isArray(item.parameters) ? item.parameters : []), ...(Array.isArray(op.parameters) ? op.parameters : [])]) {
        const p = resolve(root, rawP);
        if (record(p) && typeof p.name === 'string' && typeof p.in === 'string') params.set(`${p.in}:${p.name}`, p);
      }
      operations.push({ path: route, method: method.toUpperCase(), operationId: op.operationId ?? null, parameters: [...params.values()].map(p => ({ name: p.name, in: p.in, required: p.required === true, schema: p.schema ?? null })), responses: record(op.responses) ? Object.keys(op.responses) : [], security: op.security ?? root.security ?? [], bodyRequired: resolve(root, op.requestBody)?.required === true, raw: op, servers: op.servers ?? item.servers ?? root.servers ?? [] });
    }
  }
  return { ...evidence, operations, unresolvedPaths };
}
function refReport(root) {
  const refs = [], stack = [{ value: root, at: '#' }];
  while (stack.length) {
    const { value, at } = stack.pop();
    if (value === null || typeof value !== 'object') continue;
    if (typeof value.$ref === 'string') {
      const local = value.$ref.startsWith('#');
      const pointerRef = value.$ref === '#' || value.$ref.startsWith('#/');
      const found = local && pointerRef ? pointer(root, value.$ref) : undefined;
      refs.push({ at, ref: value.$ref, status: !local ? 'external-not-loaded' : !pointerRef ? 'anchor-not-resolved' : found === undefined ? 'missing' : 'resolved' });
    }
    for (const [k,v] of Object.entries(value)) if (v !== null && typeof v === 'object') stack.push({ value: v, at: `${at}/${k.replace(/~/g, '~0').replace(/\//g, '~1')}` });
  }
  return refs;
}
function securityReport(op, root) {
  const requirements = Array.isArray(op.security) ? op.security : null;
  const schemes = record(root.components?.securitySchemes) ? root.components.securitySchemes : {};
  const missingSchemes = [], unresolvedSchemes = [];
  for (const alt of requirements ?? []) if (record(alt)) for (const name of Object.keys(alt)) { if (!Object.hasOwn(schemes, name)) missingSchemes.push(name); else if (!record(resolve(root, schemes[name]))) unresolvedSchemes.push(name); }
  return { method: op.method, path: op.path, authentication: requirements === null ? 'invalid-requirement' : !requirements.length || requirements.some(r => record(r) && !Object.keys(r).length) ? 'optional-or-none' : 'required', alternatives: requirements, missingSchemes: [...new Set(missingSchemes)], unresolvedSchemes: [...new Set(unresolvedSchemes)] };
}
const key = o => `${o.method} ${o.path}`;
function changesBetween(before, after) {
  const out = [], old = new Map(before.operations.map(o => [key(o),o])), next = new Map(after.operations.map(o => [key(o),o]));
  for (const [k, op] of old) {
    const n = next.get(k);
    if (!n) { out.push({ operation: k, kind: 'operation-removed', compatibility: 'breaking' }); continue; }
    for (const p of n.parameters) if (p.required && !op.parameters.some(x => x.in === p.in && x.name === p.name && x.required)) out.push({ operation: k, kind: 'required-parameter-added', parameter: `${p.in}:${p.name}`, compatibility: 'breaking' });
    if (n.bodyRequired && !op.bodyRequired) out.push({ operation: k, kind: 'request-body-now-required', compatibility: 'breaking' });
    for (const status of op.responses) if (!n.responses.includes(status)) out.push({ operation: k, kind: 'response-status-removed', status, compatibility: 'review' });
    if (JSON.stringify(op.security) !== JSON.stringify(n.security)) out.push({ operation: k, kind: 'security-changed', compatibility: 'review' });
    if (JSON.stringify(op.raw) !== JSON.stringify(n.raw) || JSON.stringify(op.parameters) !== JSON.stringify(n.parameters)) out.push({ operation: k, kind: 'contract-changed', compatibility: 'review', limitation: 'Schema narrowing/widening and transitive reference compatibility are not proven.' });
  }
  for (const k of next.keys()) if (!old.has(k)) out.push({ operation: k, kind: 'operation-added', compatibility: 'additive' });
  if (JSON.stringify(before.data.components) !== JSON.stringify(after.data.components)) out.push({ kind: 'components-changed', compatibility: 'review', limitation: 'Shared schemas changed; transitive operation compatibility is not proven.' });
  return out;
}
function pathMatches(template, actual) {
  const t = template.split('/'), a = actual.split('/');
  return t.length === a.length && t.every((s,i) => /^\{[^{}]+\}$/.test(s) ? a[i].length > 0 : s === a[i]);
}
function serverPaths(servers) {
  if (!Array.isArray(servers) || !servers.length) return [{ base: '', origin: null }];
  return servers.flatMap(s => {
    if (typeof s?.url !== 'string') return [];
    const raw = s.url.replace(/\{([^{}]+)\}/g, (_,k) => s.variables?.[k]?.default ?? `{${k}}`);
    if (/[{}]/.test(raw)) return [];
    try { const u = new URL(raw, 'https://relative.invalid'); return [{ base: u.pathname.replace(/\/$/, ''), origin: /^[A-Za-z][A-Za-z0-9+.-]*:/.test(raw) || raw.startsWith('//') ? u.origin : null }]; } catch { return []; }
  });
}
export async function openapiTool({ file, compare, capture, section = 'all', offset = 0, limit = 20 } = {}) {
  const current = await readContract(file);
  const out = Object.fromEntries(OPENAPI_SECTIONS.map(s => [s, []]));
  out.operations = current.operations.map(({ raw, servers, ...o }) => ({ ...o, parameters: o.parameters.map(({ schema, ...p }) => p) }));
  if (section === 'all' || section === 'references') out.references = refReport(current.data);
  if (section === 'all' || section === 'security') out.security = current.operations.map(o => securityReport(o, current.data));
  let baseline = null, trafficSource = null;
  if (compare) { const other = await readContract(compare); baseline = other.source; out.changes = changesBetween(other, current); }
  if (capture) {
    const traffic = await readCapture(capture); trafficSource = { ...traffic.source, invalidEntries: traffic.issues.length };
    const observed = new Set(), matchers = current.operations.map(o => ({ operation: o, servers: serverPaths(o.servers) }));
    for (const e of traffic.entries) {
      const candidates = matchers.filter(({ operation: o, servers }) => o.method === e.method && servers.some(s => (!s.origin || s.origin === e.url.origin) && pathMatches(`${s.base}${o.path}`, e.url.pathname))).map(m => m.operation);
      // OAS gives concrete paths precedence over templated paths.
      const concrete = candidates.filter(o => !o.path.includes('{'));
      const matches = concrete.length ? concrete : candidates;
      for (const o of matches) observed.add(key(o));
      out.coverage.push({ entry: e.index, method: e.method, path: e.url.pathname, matches: matches.map(key), status: !matches.length ? 'undocumented-path' : matches.length > 1 ? 'ambiguous' : 'observed', responseDocumented: matches.length === 1 ? matches[0].responses.some(s => s === String(e.response.status) || s === 'default' || /^[1-5]XX$/.test(s) && s[0] === String(e.response.status)[0]) : null });
    }
    for (const o of current.operations) if (!observed.has(key(o))) out.coverage.push({ operation: key(o), status: 'not-observed' });
  }
  return { source: current.source, baseline, capture: trafficSource, coverage: { operations: current.operations.length, unresolvedPaths: current.unresolvedPaths }, unavailable: { ...(!compare ? { changes: 'Give compare: baseline OpenAPI JSON.' } : {}), ...(!capture ? { coverage: 'Give capture: HAR file.' } : {}) }, limitations: ['OpenAPI 3.0/3.1 JSON and local JSON Pointer refs only; external documents are never fetched.', 'Diff is a triage of selected compatibility changes, not a complete schema compatibility proof.', 'HAR matching uses method, path and absolute server origin where given; relative/default servers have unknown origin. Response status matching does not validate response bodies.'], sections: pickSections(out, section, offset, limit) };
}
