// re_sbom: third-party component inventory of a build folder or one binary.
// Evidence comes from three places, and each component records which: version strings inside binaries
// (patterns in knowledge/components.json), file names of well-known libraries, and package manifests
// shipped in the tree (npm, NuGet deps.json, Unity packages, pip, Cargo, Go, Composer, CocoaPods, Android).
// Nothing is executed; binaries are streamed in chunks and only matched against fixed patterns.
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { RPError, statOrNull, readAt, walk, compileMatcher, toPosix, sha256, MiB } from './util.mjs';
import { workspaceDir, safeJoin, extractionName } from './workspace.mjs';

const KNOWLEDGE_FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'knowledge', 'components.json');
let knowledgeCache = null;
/** Load and compile knowledge/components.json once. */
function knowledge() {
  if (knowledgeCache) return knowledgeCache;
  const raw = JSON.parse(fsSync.readFileSync(KNOWLEDGE_FILE, 'utf8'));
  const components = raw.components.map(c => ({
    ...c,
    strings: (c.strings ?? []).map(p => ({ ...p, re: new RegExp(p.regex, 'g'), only: p.onlyFiles ? new RegExp(p.onlyFiles, 'i') : null, literalBytes: p.literal ? Buffer.from(p.literal, 'latin1') : null, literalWide: p.literal && p.utf16 ? Buffer.from(p.literal, 'utf16le') : null })),
    files: (c.files ?? []).map(p => ({ ...p, re: new RegExp(p.regex, 'i') })),
    paths: (c.paths ?? []).map(p => ({ ...p, re: new RegExp(p.regex, 'i') })),
    licenseByVersion: (c.licenseByVersion ?? []).map(l => ({ re: new RegExp(l.versions), license: l.license })),
  }));
  knowledgeCache = { components, byId: new Map(components.map(c => [c.id, c])) };
  return knowledgeCache;
}

const cut = (s, n = 200) => (typeof s === 'string' && s.length > n ? `${s.slice(0, n)}…` : s);
const fill = (template, m) => (template ? template.replace(/\$(\d)/g, (_, i) => m[Number(i)] ?? '') : null);
const BINARY_EXT = new Set(['.exe', '.dll', '.so', '.dylib', '.node', '.pyd', '.bin', '.wasm', '.elf', '.sys', '.ocx', '.framework', '.bundle', '.xbe', '.self', '.nro']);
const SKIP_MAGIC_EXT = new Set(['.png', '.jpg', '.jpeg', '.gif', '.webp', '.ogg', '.wav', '.mp3', '.mp4', '.webm', '.txt', '.json', '.xml', '.html', '.htm', '.js', '.mjs', '.css', '.md', '.ini', '.cfg', '.yaml', '.yml', '.lua', '.py', '.cs', '.ttf', '.otf', '.zip', '.pak', '.pck', '.assets', '.resource', '.ress', '.bnk', '.wem', '.bank', '.fsb', '.dat', '.lock', '.toml', '.sum']);
const CHUNK = 8 * MiB, OVERLAP = 4096, HEAD_ONLY = 256 * 1024;
const MAX_COMPONENTS = 50000, MAX_MANIFEST = 32 * MiB, MAX_PER_MANIFEST = 20000;

function isNativeMagic(b) {
  if (b.length < 4) return false;
  const m = b.readUInt32BE(0);
  return b.readUInt16LE(0) === 0x5a4d || m === 0x7f454c46 || m === 0x0061736d || [0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe].includes(m);
}

/** Collects evidence per (component, version) and merges it into the component list at the end. */
class Inventory {
  constructor() { this.map = new Map(); this.count = 0; this.dropped = 0; }
  add({ id, name, version = null, kind, license = null, note = null, purl = null, confidence, declaredLicense = null }, evidence) {
    const key = `${id}\u0000${version ?? ''}`;
    let c = this.map.get(key);
    if (!c) {
      if (this.count >= MAX_COMPONENTS) { this.dropped++; return; }
      c = { id, name: cut(name, 160), version: version === null ? null : cut(String(version), 80), kind, license, note, purl, confidence, declaredLicense, evidence: [], evidenceTotal: 0, seen: new Set() };
      this.map.set(key, c); this.count++;
    }
    const mark = `${evidence.file}\u0000${evidence.offset ?? ''}\u0000${evidence.method}`;
    if (c.seen.has(mark)) return;
    c.seen.add(mark); c.evidenceTotal++;
    if (c.evidence.length < 8) c.evidence.push(evidence);
    if (confidence === 'high') c.confidence = 'high';
    c.purl ??= purl; c.declaredLicense ??= declaredLicense;
  }

  /**
   * Name-only entries join the one entry they agree with: `lua5.4.so` (5.4, from the name) and a version string
   * 5.4.6 in the same build are one component. With several candidates they stay apart.
   */
  list() {
    const byId = new Map();
    for (const c of this.map.values()) { if (!byId.has(c.id)) byId.set(c.id, []); byId.get(c.id).push(c); }
    const out = [];
    for (const group of byId.values()) {
      const merged = new Set();
      for (const weak of group) {
        if (weak.confidence !== 'medium') continue;
        const fits = group.filter(c => c !== weak && c.version !== null && !merged.has(c) && (weak.version === null ? true : c.confidence === 'high' && c.version.startsWith(`${weak.version}.`)));
        if (fits.length !== 1) continue;
        for (const e of weak.evidence) if (fits[0].evidence.length < 8) fits[0].evidence.push(e);
        fits[0].evidenceTotal += weak.evidenceTotal;
        merged.add(weak);
      }
      out.push(...group.filter(c => !merged.has(c)));
    }
    const order = { engine: 0, runtime: 1, middleware: 2, library: 3, package: 4 };
    return out.sort((a, b) => order[a.kind] - order[b.kind] || a.name.localeCompare(b.name) || String(a.version).localeCompare(String(b.version)))
      .map(c => { const rest = { ...c }; delete rest.seen; return rest; });
  }
}

function describe(component, version) {
  const license = component.license ?? (version ? component.licenseByVersion.find(l => l.re.test(version))?.license ?? null : null);
  return { id: component.id, name: component.name, kind: component.kind, license, note: component.note ?? null };
}

/** File-name and path evidence for one file. */
function matchNames(file, inventory) {
  const base = path.basename(file.rel);
  for (const c of knowledge().components) {
    for (const p of c.files) {
      const m = p.re.exec(base);
      if (!m) continue;
      const version = fill(p.version, m);
      inventory.add({ ...describe(c, version), version, confidence: 'medium' }, { file: file.rel, method: 'file-name' });
      break;
    }
    for (const p of c.paths) {
      const m = p.re.exec(file.rel);
      if (!m) continue;
      const where = file.rel.slice(0, m.index + m[0].length).replace(/\/$/, '');
      inventory.add({ ...describe(c, null), confidence: 'medium' }, { file: where, method: 'file-name' });
      break;
    }
  }
}

/**
 * Run the string patterns over one chunk. base = file offset of chunk[0]. Hits at or after safeEnd are left to the
 * next chunk, whose overlap shows them whole (a version cut by the chunk edge would read as a shorter one).
 */
function scanChunk(chunk, base, safeEnd, file, patterns, inventory, hits) {
  let text = null; // latin1 view, built only when a regex-only pattern needs it
  for (const { component, pattern } of patterns) {
    const found = (offset, m, method) => {
      const count = (hits.get(pattern) ?? 0) + 1;
      hits.set(pattern, count);
      if (count > 6) return; // enough evidence from one file
      const version = fill(pattern.version, m);
      const detail = fill(pattern.detail, m);
      hits.components.add(component.id);
      inventory.add({ ...describe(component, version), version, confidence: 'high' }, { file: file.rel, offset, method, ...(detail ? { detail: cut(detail, 120) } : {}) });
    };
    if (!pattern.literalBytes) {
      text ??= chunk.toString('latin1');
      pattern.re.lastIndex = 0;
      for (let m, n = 0; (m = pattern.re.exec(text)) && n < 50; n++) { if (m.index < safeEnd) found(base + m.index + m[0].indexOf(m[1] ?? m[0]), m, 'version-string'); if (m[0].length === 0) pattern.re.lastIndex++; }
      continue;
    }
    for (const [needle, wide] of [[pattern.literalBytes, false], [pattern.literalWide, true]]) {
      if (!needle) continue;
      for (let at = chunk.indexOf(needle), n = 0; at >= 0 && at < safeEnd && n < 200; at = chunk.indexOf(needle, at + 1), n++) {
        // The regex is applied to a small window around the literal, decoded as the literal was found.
        const from = wide ? Math.max(at & 1, at - 128) : Math.max(0, at - 64), to = Math.min(chunk.length, at + (wide ? 512 : 256));
        const start = wide && ((at - from) & 1) ? from + 1 : from;
        const window = chunk.toString(wide ? 'utf16le' : 'latin1', start, to);
        pattern.re.lastIndex = 0;
        const m = pattern.re.exec(window);
        if (m) found(start + m.index * (wide ? 2 : 1) + base, m, pattern.version ? 'version-string' : 'string');
      }
    }
  }
}

/** Stream a file through the string patterns, in chunks that overlap so a string on a boundary is still seen. */
async function scanBinary(file, budget, inventory, { secondPass = false, only = null } = {}) {
  const base = path.basename(file.rel);
  const patterns = [];
  for (const component of knowledge().components) {
    if (only && !only.has(component.id)) continue;
    for (const pattern of component.strings) {
      if (!!pattern.secondPass !== secondPass) continue;
      if (pattern.only && !pattern.only.test(base)) continue;
      if (!pattern.literalBytes && !pattern.only && !pattern.secondPass) continue; // regex-only patterns must be limited to named files
      patterns.push({ component, pattern });
    }
  }
  if (!patterns.length) return { bytes: 0, components: new Set() };
  const hits = new Map(); hits.components = new Set();
  const limit = Math.min(file.size, budget);
  let fh;
  try { fh = await fs.open(file.abs, 'r'); } catch { return { bytes: 0, components: hits.components, unreadable: true }; }
  try {
    const buf = Buffer.allocUnsafe(Math.min(CHUNK + OVERLAP, limit));
    let pos = 0, carried = 0; // carried = bytes of overlap kept at the start of buf
    while (pos < limit) {
      const want = Math.min(buf.length - carried, limit - pos);
      const { bytesRead } = await fh.read(buf, carried, want, pos);
      if (bytesRead <= 0) break;
      const view = buf.subarray(0, carried + bytesRead);
      pos += bytesRead;
      scanChunk(view, pos - view.length, pos < limit ? view.length - 1024 : view.length, file, patterns, inventory, hits);
      carried = Math.min(OVERLAP, view.length);
      view.copy(buf, 0, view.length - carried, view.length);
    }
    return { bytes: pos, components: hits.components, partial: pos < file.size };
  } finally { await fh.close(); }
}

// ------------------------------------------------------------------------------------------------ manifests
const purlName = s => encodeURIComponent(s).replace(/%2F/g, '/');
const npmPurl = (name, version) => `pkg:npm/${name.startsWith('@') ? `%40${purlName(name.slice(1))}` : purlName(name)}${version ? `@${encodeURIComponent(version)}` : ''}`;
const cleanVersion = v => (typeof v === 'string' && v.length <= 80 && /^[\w.+~:-]+$/.test(v) ? v : null);
const validName = n => typeof n === 'string' && n.length > 0 && n.length <= 214 && !/[\s\0]/.test(n);

/** Each reader returns [{ name, version, purl, declaredLicense? }] for one manifest file's text. */
const MANIFESTS = [
  { test: rel => /(^|\/)package\.json$/.test(rel), type: 'npm', read: text => {
    const j = JSON.parse(text);
    if (!validName(j?.name) || !cleanVersion(j.version)) return [];
    return [{ name: j.name, version: j.version, purl: npmPurl(j.name, j.version), declaredLicense: typeof j.license === 'string' ? j.license : null }];
  } },
  { test: rel => /(^|\/)package-lock\.json$/.test(rel), type: 'npm', read: text => {
    const j = JSON.parse(text), out = [];
    // lockfile v2/v3: "packages" keyed by install path; v1: nested "dependencies" keyed by name
    for (const [key, p] of Object.entries(j?.packages ?? {})) {
      const name = key.includes('node_modules/') ? key.slice(key.lastIndexOf('node_modules/') + 13) : null;
      if (name && validName(name) && cleanVersion(p?.version)) out.push({ name, version: p.version, purl: npmPurl(name, p.version), declaredLicense: typeof p.license === 'string' ? p.license : null });
    }
    const visit = (deps, depth) => { if (depth > 20) return; for (const [name, p] of Object.entries(deps ?? {})) { if (validName(name) && cleanVersion(p?.version)) out.push({ name, version: p.version, purl: npmPurl(name, p.version) }); if (p && typeof p === 'object') visit(p.dependencies, depth + 1); } };
    if (!j?.packages) visit(j?.dependencies, 0);
    return out;
  } },
  { test: rel => /\.deps\.json$/.test(rel), type: 'nuget', read: text => {
    const j = JSON.parse(text), out = [];
    for (const [key, lib] of Object.entries(j?.libraries ?? {})) {
      const slash = key.lastIndexOf('/');
      if (slash <= 0 || lib?.type !== 'package') continue; // "project" entries are the app's own assemblies
      const name = key.slice(0, slash), version = key.slice(slash + 1);
      if (validName(name) && cleanVersion(version)) out.push({ name, version, purl: `pkg:nuget/${purlName(name)}@${encodeURIComponent(version)}` });
    }
    return out;
  } },
  { test: rel => /(^|\/)Packages\/manifest\.json$/.test(rel), type: 'unity', read: text => {
    const j = JSON.parse(text);
    return Object.entries(j?.dependencies ?? {}).filter(([n]) => validName(n)).map(([name, v]) => ({ name, version: cleanVersion(v) && /^\d/.test(v) ? v : null, purl: null }));
  } },
  { test: rel => /(^|\/)Packages\/packages-lock\.json$/.test(rel), type: 'unity', read: text => {
    const j = JSON.parse(text);
    return Object.entries(j?.dependencies ?? {}).filter(([n]) => validName(n)).map(([name, p]) => ({ name, version: cleanVersion(p?.version) && /^\d/.test(p.version) ? p.version : null, purl: null }));
  } },
  { test: rel => /(^|\/)requirements[\w.-]*\.txt$/.test(rel), type: 'pypi', read: text => {
    const out = [];
    for (const line of text.split(/\r?\n/)) {
      const m = /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)\s*(?:\[[^\]]*\])?\s*(?:==\s*([\w.+!-]+))?/.exec(line.replace(/#.*$/, ''));
      if (!m || !line.trim() || /^\s*[-#]/.test(line)) continue;
      const name = m[1], version = cleanVersion(m[2] ?? null);
      out.push({ name, version, purl: version ? `pkg:pypi/${name.toLowerCase().replace(/[._]+/g, '-')}@${version}` : null }); // PyPI names compare lower-case with - for _ and .
    }
    return out;
  } },
  { test: rel => /(^|\/)Cargo\.lock$/.test(rel), type: 'cargo', read: text => {
    const out = [];
    let current = null;
    for (const line of text.split(/\r?\n/)) {
      if (/^\[\[package\]\]/.test(line)) { current = {}; out.push(current); continue; }
      if (/^\[/.test(line)) { current = null; continue; }
      const m = current && /^(name|version)\s*=\s*"([^"]*)"/.exec(line);
      if (m) current[m[1]] = m[2];
    }
    return out.filter(p => validName(p.name) && cleanVersion(p.version)).map(p => ({ name: p.name, version: p.version, purl: `pkg:cargo/${purlName(p.name)}@${p.version}` }));
  } },
  { test: rel => /(^|\/)go\.sum$/.test(rel), type: 'golang', read: text => {
    const seen = new Set(), out = [];
    for (const line of text.split(/\r?\n/)) {
      const m = /^(\S+)\s+(v[\w.+-]+?)(\/go\.mod)?\s+h1:/.exec(line); // each module is listed twice: its tree hash and its go.mod hash
      if (!m || seen.has(`${m[1]}@${m[2]}`) || !validName(m[1])) continue;
      seen.add(`${m[1]}@${m[2]}`);
      out.push({ name: m[1], version: m[2], purl: `pkg:golang/${purlName(m[1].toLowerCase())}@${encodeURIComponent(m[2])}` });
    }
    return out;
  } },
  { test: rel => /(^|\/)composer\.lock$/.test(rel), type: 'composer', read: text => {
    const j = JSON.parse(text);
    return [...(Array.isArray(j?.packages) ? j.packages : []), ...(Array.isArray(j?.['packages-dev']) ? j['packages-dev'] : [])].filter(p => validName(p?.name) && cleanVersion(p.version))
      .map(p => ({ name: p.name, version: p.version, purl: `pkg:composer/${purlName(p.name)}@${encodeURIComponent(p.version.replace(/^v/, ''))}`, declaredLicense: Array.isArray(p.license) && typeof p.license[0] === 'string' ? p.license.join(' OR ') : null }));
  } },
  { test: rel => /(^|\/)Podfile\.lock$/.test(rel), type: 'cocoapods', read: text => {
    const out = [], seen = new Set();
    let inPods = false;
    for (const line of text.split(/\r?\n/)) {
      if (/^\S/.test(line)) { inPods = /^PODS:/.test(line); continue; }
      const m = inPods && /^ {2}- "?([^\s"(]+) \(([^)]+)\)"?:?\s*$/.exec(line); // two-space entries are pods; deeper ones are their dependencies
      if (!m || seen.has(m[1]) || !cleanVersion(m[2])) continue;
      seen.add(m[1]);
      out.push({ name: m[1], version: m[2], purl: `pkg:cocoapods/${purlName(m[1])}@${m[2]}` });
    }
    return out;
  } },
  // Extracted APK: META-INF/<group>_<artifact>.version holds one version line.
  { test: rel => /(^|\/)META-INF\/[^/]+\.version$/.test(rel), type: 'maven', read: (text, rel) => {
    const stem = path.basename(rel, '.version'), split = stem.indexOf('_');
    const version = cleanVersion(text.trim().split(/\r?\n/)[0] ?? '');
    if (split <= 0 || !version) return [];
    const group = stem.slice(0, split), artifact = stem.slice(split + 1);
    return [{ name: `${group}:${artifact}`, version, purl: `pkg:maven/${purlName(group)}/${purlName(artifact)}@${version}` }];
  } },
];

async function readManifests(files, inventory, warnings) {
  let read = 0;
  for (const file of files) {
    const kotlin = /(^|\/)META-INF\/([^/]+)\.kotlin_module$/.exec(file.rel);
    if (kotlin) { inventory.add({ id: `maven:${kotlin[2]}`, name: kotlin[2], kind: 'package', confidence: 'medium' }, { file: file.rel, method: 'file-name' }); continue; }
    const manifest = MANIFESTS.find(m => m.test(file.rel));
    if (!manifest) continue;
    if (file.size > MAX_MANIFEST) { warnings.push(`${file.rel}: manifest over 32 MiB was not read.`); continue; }
    let packages;
    try { packages = manifest.read((await fs.readFile(file.abs, 'utf8')).replace(/^﻿/, ''), file.rel); } catch { warnings.push(`${file.rel}: could not be parsed as a ${manifest.type} manifest.`); continue; }
    read++;
    if (packages.length > MAX_PER_MANIFEST) { warnings.push(`${file.rel}: only the first ${MAX_PER_MANIFEST} of ${packages.length} packages are listed.`); packages = packages.slice(0, MAX_PER_MANIFEST); }
    for (const p of packages) inventory.add({ id: `${manifest.type}:${p.name}`, name: p.name, version: p.version ?? null, kind: 'package', purl: p.purl ?? null, confidence: 'high', declaredLicense: p.declaredLicense ? cut(p.declaredLicense, 100) : null }, { file: file.rel, method: 'manifest' });
  }
  return read;
}

// ------------------------------------------------------------------------------------------------ CycloneDX
const CDX_TYPE = { engine: 'framework', runtime: 'framework', middleware: 'library', library: 'library', package: 'library' };

/** CycloneDX 1.5 JSON BOM. Licences from the knowledge file are SPDX ids/expressions; licences declared by a manifest are kept as names. */
function cycloneDx(components, subject) {
  return {
    bomFormat: 'CycloneDX', specVersion: '1.5', serialNumber: `urn:uuid:${crypto.randomUUID()}`, version: 1,
    metadata: {
      timestamp: new Date().toISOString(),
      tools: { components: [{ type: 'application', name: 'ReversePort re_sbom' }] },
      component: { type: 'application', 'bom-ref': 'subject', name: subject },
    },
    components: components.map((c, i) => ({
      type: CDX_TYPE[c.kind] ?? 'library', 'bom-ref': `component-${i + 1}`, name: c.name,
      ...(c.version ? { version: c.version } : {}),
      ...(c.purl ? { purl: c.purl } : {}),
      ...(c.license ? { licenses: /\s(?:OR|AND|WITH)\s/.test(c.license) ? [{ expression: c.license }] : [{ license: { id: c.license } }] } : c.declaredLicense ? { licenses: [{ license: { name: c.declaredLicense } }] } : {}),
      properties: [
        { name: 'reverseport:kind', value: c.kind }, { name: 'reverseport:confidence', value: c.confidence },
        ...(c.note ? [{ name: 'reverseport:note', value: c.note }] : []),
        ...c.evidence.map(e => ({ name: 'reverseport:evidence', value: `${e.method}: ${e.file}${e.offset === undefined ? '' : ` @ ${e.offset}`}${e.detail ? ` (${e.detail})` : ''}` })),
      ],
    })),
  };
}

function page(items, limit, offset) {
  const max = Number.isFinite(limit) ? Math.min(1000, Math.max(1, Math.floor(limit))) : 50;
  const from = Number.isFinite(offset) ? Math.max(0, Math.floor(offset)) : 0;
  const shown = items.slice(from, from + max);
  return { total: items.length, shown: shown.length, offset: from, ...(from + shown.length < items.length ? { truncated: true } : {}), items: shown };
}

const FORMATS = ['summary', 'cyclonedx'];
const MAX_FILES = 50000;

/** re_sbom: list the engines, runtimes, middleware, libraries and packages a build ships, with evidence. */
export async function sbomTool({ path: input, format = 'summary', out, match, limit, offset, maxBytes } = {}) {
  if (!FORMATS.includes(format)) throw new RPError('INVALID_ARGUMENT', `format must be one of ${FORMATS.join(', ')}.`);
  if (typeof input !== 'string' || !input.trim()) throw new RPError('INVALID_ARGUMENT', 'Give path: a build folder or one binary file.');
  if (maxBytes !== undefined && (!Number.isFinite(maxBytes) || maxBytes < MiB)) throw new RPError('INVALID_ARGUMENT', 'maxBytes is the total number of bytes to scan inside binaries: at least 1048576 (1 MiB).');
  const matches = compileMatcher(match);
  const abs = path.resolve(input);
  const st = await statOrNull(abs);
  if (!st) throw new RPError('NOT_FOUND', `Not found: ${abs}`);
  const warnings = [];
  let files, walkTruncated = false;
  if (st.isFile()) files = [{ rel: path.basename(abs), abs, size: st.size, ext: path.extname(abs).toLowerCase() }];
  else if (st.isDirectory()) {
    const w = await walk(abs, { maxFiles: MAX_FILES, ignore: new Set(['.git', '.svn', '.hg']), ignoreBeside: {} });
    files = w.files; walkTruncated = w.truncated;
    if (walkTruncated) warnings.push(`The folder has more than ${MAX_FILES} files: only the first ${MAX_FILES} were looked at. Run re_sbom on sub-folders for the rest.`);
  } else throw new RPError('INVALID_ARGUMENT', `Not a file or folder: ${abs}`);

  const inventory = new Inventory();
  let budget = Math.min(maxBytes ?? 2048 * MiB, 64 * 1024 * MiB), scanned = 0, bytesScanned = 0, partialScans = 0, skippedForBudget = 0;
  for (const file of files) {
    matchNames(file, inventory);
    if (file.size === 0) continue;
    const base = path.basename(file.rel);
    let binary = BINARY_EXT.has(file.ext) || /\.so(\.\d+)*$/.test(base) || st.isFile();
    const named = knowledge().components.some(c => c.strings.some(p => p.only?.test(base)));
    if (!binary && !named && !SKIP_MAGIC_EXT.has(file.ext) && file.size >= 1024) { try { binary = isNativeMagic(await readAt(file.abs, 0, 4)); } catch { binary = false; } }
    if (!binary && !named) continue;
    if (budget <= 0) { skippedForBudget++; continue; }
    // Data files that only carry an engine version are read at the start; code is read whole.
    const allowance = binary ? budget : Math.min(budget, HEAD_ONLY);
    const first = await scanBinary(file, allowance, inventory);
    if (first.unreadable) { warnings.push(`${file.rel}: could not be opened.`); continue; }
    let used = first.bytes;
    if (first.components.size && knowledge().components.some(c => first.components.has(c.id) && c.strings.some(p => p.secondPass))) used += (await scanBinary(file, allowance, inventory, { secondPass: true, only: first.components })).bytes;
    scanned++; bytesScanned += used; budget -= used;
    if (first.partial && binary) partialScans++;
  }
  if (skippedForBudget || partialScans) warnings.push(`The scan budget (maxBytes) ran out: ${partialScans} file(s) were read in part and ${skippedForBudget} not at all. File-name evidence still covers them; raise maxBytes to read more.`);
  const manifestsRead = await readManifests(files, inventory, warnings);
  if (inventory.dropped) warnings.push(`More than ${MAX_COMPONENTS} components: ${inventory.dropped} further evidence items were dropped.`);

  const all = inventory.list();
  const byKind = {}, licenses = {};
  for (const c of all) { byKind[c.kind] = (byKind[c.kind] ?? 0) + 1; const l = c.license ?? (c.declaredLicense ? `declared: ${c.declaredLicense}` : c.kind === 'package' ? 'not stated' : 'proprietary or not determined'); licenses[l] = (licenses[l] ?? 0) + 1; }
  const answer = {
    kind: 'sbom', path: abs, target: st.isFile() ? 'file' : 'folder',
    counts: { filesWalked: files.length, binariesScanned: scanned, bytesScanned, manifestsRead, components: all.length, withVersion: all.filter(c => c.version).length, withLicense: all.filter(c => c.license).length },
    byKind,
    engines: all.filter(c => c.kind === 'engine').map(c => `${c.name}${c.version ? ` ${c.version}` : ''}`),
    licenses: Object.fromEntries(Object.entries(licenses).sort((a, b) => b[1] - a[1]).slice(0, 15)),
  };
  if (format === 'cyclonedx') {
    const dir = out ? path.resolve(out) : await workspaceDir('sbom', extractionName(abs, sha256(Buffer.from(abs))));
    if (out) {
      const existing = await statOrNull(dir);
      if (existing && !existing.isDirectory()) throw new RPError('INVALID_ARGUMENT', `out must be a folder (the BOM is written into it): ${dir}`);
      await fs.mkdir(dir, { recursive: true });
    }
    const target = safeJoin(dir, `${path.basename(abs).replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 80) || 'build'}.cdx.json`);
    await fs.writeFile(target, `${JSON.stringify(cycloneDx(all, path.basename(abs)), null, 2)}\n`);
    answer.bom = { path: target, specVersion: '1.5', components: all.length };
  }
  const rows = all.filter(c => matches(c.name) || matches(c.kind) || (c.license ? matches(c.license) : false) || (c.version ? matches(c.version) : false));
  const { items, ...paging } = page(rows, limit, offset);
  Object.assign(answer, paging, {
    components: items.map(c => ({
      name: c.name, version: c.version, kind: c.kind, license: c.license, ...(c.declaredLicense && !c.license ? { declaredLicense: c.declaredLicense } : {}),
      ...(c.note ? { note: c.note } : {}), confidence: c.confidence, ...(c.purl ? { purl: c.purl } : {}),
      evidence: c.evidence.slice(0, 3), ...(c.evidenceTotal > 3 ? { evidenceTotal: c.evidenceTotal } : {}),
    })),
  }, match ? { match } : {});
  if (warnings.length) answer.warnings = warnings.slice(0, 20);
  answer.note = 'license is an SPDX id and is only set when it is certain for the version found; null on middleware means proprietary or version-dependent. Version strings prove the code is linked in; file names alone are weaker (confidence medium).';
  const engine = all.find(c => c.kind === 'engine');
  answer.next = format !== 'cyclonedx' && all.length ? `Call re_sbom with format "cyclonedx" to write the BOM file; ${engine ? `then re_scan on the folder for the ${engine.name} layout.` : 're_binary on the main executable shows what it imports from these libraries.'}`
    : all.length ? 'Check the versions against known vulnerabilities, then re_scan the build for its layout.' : 'Nothing recognised: run re_scan to identify the build, or re_binary on the main executable for its imports and strings.';
  return answer;
}
