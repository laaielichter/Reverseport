// re_sourcemap: recover the original source tree from source maps (revision 3) and answer position questions.
// Reads .map files, generated .js/.css files with a `//# sourceMappingURL=` comment (external or inline data: URL)
// and folders of those. Nothing is fetched from the network and nothing from the target is executed.
import fs from 'node:fs/promises';
import path from 'node:path';
import { RPError, statOrNull, walk, sha256, sha256File, MiB, compileMatcher, writeJson, toPosix } from './util.mjs';
import { workspaceDir, safeJoin, extractionName, isInside } from './workspace.mjs';

const MAX_MAP = 512 * MiB;          // whole-read cap for a .map
const MAX_GENERATED = 64 * MiB;     // generated files above this are not searched for a comment
const MAX_SOURCES = 200000;         // per run
const MAX_SECTIONS = 10000;         // indexed map sections
const MAX_SECTION_DEPTH = 4;
const MAX_WALK = 20000;
const CAP = 300;                    // target text shown in answers
const GENERATED_EXT = new Set(['.js', '.mjs', '.cjs', '.css']);
const cap = s => (s.length > CAP ? s.slice(0, CAP) + '…' : s);

function intArg(value, name, fallback, min, max) {
  if (value === undefined || value === null) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) throw new RPError('INVALID_ARGUMENT', `${name} must be a whole number from ${min} to ${max}.`);
  return value;
}

// ---------------------------------------------------------------- base64 VLQ `mappings`
const B64 = new Int8Array(128).fill(-1);
[...'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/'].forEach((c, i) => { B64[c.charCodeAt(0)] = i; });

/**
 * Decode a `mappings` string. Lines are separated by `;`, segments by `,`. A segment has 1, 4 or 5 VLQ fields:
 * generated column, source index, original line, original column, name index. Every field is a delta: the
 * generated column restarts at 0 on each line, the other four run on across the whole string.
 * VLQ digit: 6 bits, bit 5 = "more digits follow", low bit of the finished value = sign.
 * Calls onSegment(generatedLine, generatedColumn, source, originalLine, originalColumn, name), all 0-based,
 * source/name -1 when the segment has none. Returns { segments, lines, error? }; stops at the first bad character.
 */
export function decodeMappings(mappings, onSegment) {
  if (typeof mappings !== 'string') return { segments: 0, lines: 0, error: 'mappings is not a string' };
  let line = 0, column = 0, source = 0, originalLine = 0, originalColumn = 0, name = 0;
  const field = [0, 0, 0, 0, 0];
  let count = 0, value = 0, scale = 1, digits = 0, segments = 0;
  const fail = (i, why) => ({ segments, lines: line + 1, error: `${why} at character ${i}` });
  for (let i = 0; i <= mappings.length; i++) {
    const c = i < mappings.length ? mappings.charCodeAt(i) : 44;
    if (c === 44 || c === 59) { // , or ;
      if (digits) return fail(i, 'unfinished VLQ value');
      if (count) {
        if (count !== 1 && count !== 4 && count !== 5) return fail(i, `segment with ${count} fields`);
        column += field[0];
        if (count >= 4) { source += field[1]; originalLine += field[2]; originalColumn += field[3]; }
        if (count === 5) name += field[4];
        segments++;
        if (onSegment) onSegment(line, column, count >= 4 ? source : -1, originalLine, originalColumn, count === 5 ? name : -1);
        count = 0;
      }
      if (c === 59 && i < mappings.length) { line++; column = 0; }
      continue;
    }
    const digit = c < 128 ? B64[c] : -1;
    if (digit < 0) return fail(i, 'character outside the base64 alphabet');
    if (digits >= 7) return fail(i, 'VLQ value longer than 32 bits'); // 7 digits carry 35 bits
    value += (digit & 31) * scale;
    if (digit & 32) { scale *= 32; digits++; continue; }
    if (count >= 5) return fail(i, 'segment with more than 5 fields');
    field[count++] = value % 2 ? -Math.floor(value / 2) : value / 2;
    value = 0; scale = 1; digits = 0;
  }
  return { segments, lines: mappings.length ? line + 1 : 0 };
}

// ---------------------------------------------------------------- source names → safe relative paths
/**
 * `webpack:///./src/a.ts`, `webpack://app/./src/a.ts`, `../../src/x`, `file:///C:/p/a.js`, `C:\p\a.js`, `a.vue?1a2b`
 * → a relative path that cannot leave the output folder. A `..` that would climb above the root becomes a folder
 * called `_up`. Returns { path, dependency } (dependency: under node_modules, or webpack 1's `~/` alias for it).
 */
export function normalizeSourceName(raw) {
  let s = String(raw ?? '').replace(/\\/g, '/');
  const query = s.indexOf('?');
  if (query > 0) s = s.slice(0, query); // loader/query suffix; a leading ? is kept as a name
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]+):\/\/(.*)$/s.exec(s);
  if (scheme) {
    const kind = scheme[1].toLowerCase();
    // webpack://<namespace>/<path> (also turbopack://, ng://, ...): the namespace is not part of the path.
    s = kind === 'http' || kind === 'https' || kind === 'file' ? scheme[2] : scheme[2].replace(/^[^/]*\//, '');
  } else s = s.replace(/^[A-Za-z][A-Za-z0-9+.-]+:(?=\/)/, ''); // webpack:/src/a.js
  const parts = [];
  for (let seg of s.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') { if (parts.length && parts.at(-1) !== '_up') parts.pop(); else parts.push('_up'); continue; }
    // Characters Windows refuses in names, control characters (rollup marks virtual modules with \0), drive colons.
    seg = seg.replace(/[<>:"|?*\x00-\x1f\x7f]/g, '_').replace(/[. ]+$/, '').slice(0, 150);
    if (seg && seg !== '..') parts.push(seg);
    if (parts.length >= 64) break;
  }
  if (!parts.length) parts.push('_unnamed');
  return { path: parts.join('/'), dependency: parts.includes('node_modules') || parts[0] === '~' };
}

// ---------------------------------------------------------------- map JSON → flat view
function parseMapText(text, label) {
  let body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  if (body.startsWith(")]}'")) body = body.slice(body.indexOf('\n') + 1 || body.length); // XSSI guard line the spec allows
  let map;
  try { map = JSON.parse(body); } catch (e) { throw new RPError('BAD_FORMAT', `${label} is not valid JSON (${cap(String(e.message))}); a source map is a JSON object with "version": 3. If the file is cut off, fetch it again.`); }
  if (!map || typeof map !== 'object' || Array.isArray(map)) throw new RPError('BAD_FORMAT', `${label} is JSON but not an object; a source map is an object with "version", "sources" and "mappings".`);
  return map;
}

/** Fold a plain or indexed (`sections`) map into one list of sources, names and mapping parts with offsets. */
function flatten(map, label, warnings, depth = 0, base = { line: 0, column: 0 }, flat = { sources: [], names: [], parts: [], sections: 0, file: null }) {
  if (map.version !== 3) {
    if (depth === 0) throw new RPError('BAD_FORMAT', `${label} has "version": ${cap(JSON.stringify(map.version) ?? 'undefined')}; only source map revision 3 is read.`);
    warnings.push(`${label}: a section with version ${cap(JSON.stringify(map.version) ?? 'undefined')} was skipped.`);
    return flat;
  }
  if (depth === 0 && typeof map.file === 'string') flat.file = cap(map.file);
  if (Array.isArray(map.sections)) {
    if (depth >= MAX_SECTION_DEPTH) { warnings.push(`${label}: sections nested deeper than ${MAX_SECTION_DEPTH} were skipped.`); return flat; }
    if (map.sections.length > MAX_SECTIONS) warnings.push(`${label}: only the first ${MAX_SECTIONS} of ${map.sections.length} sections were read.`);
    for (const section of map.sections.slice(0, MAX_SECTIONS)) {
      const line = section?.offset?.line, column = section?.offset?.column;
      if (!section || typeof section !== 'object' || !Number.isInteger(line) || !Number.isInteger(column) || line < 0 || column < 0) { warnings.push(`${label}: a section without a valid offset {line, column} was skipped.`); continue; }
      if (!section.map || typeof section.map !== 'object') { warnings.push(`${label}: a section that points to a map by "url" was skipped (nothing is fetched).`); continue; }
      flat.sections++;
      // A section's column offset only applies to its first line.
      flatten(section.map, label, warnings, depth + 1, { line: base.line + line, column: line === 0 ? base.column + column : column }, flat);
    }
    return flat;
  }
  if (!Array.isArray(map.sources)) {
    if (depth === 0) throw new RPError('BAD_FORMAT', `${label} has no "sources" array and no "sections"; this is not a source map.`);
    warnings.push(`${label}: a section without "sources" was skipped.`);
    return flat;
  }
  const root = typeof map.sourceRoot === 'string' ? map.sourceRoot : '';
  const contents = Array.isArray(map.sourcesContent) ? map.sourcesContent : [];
  const sourceBase = flat.sources.length;
  for (let i = 0; i < map.sources.length; i++) {
    const raw = typeof map.sources[i] === 'string' ? map.sources[i] : '';
    // sourceRoot is prepended to every source name.
    const name = root && raw ? (root.endsWith('/') ? root + raw : `${root}/${raw}`) : raw;
    flat.sources.push({ name, content: typeof contents[i] === 'string' ? contents[i] : null });
  }
  const nameBase = flat.names.length;
  if (Array.isArray(map.names)) for (const n of map.names) flat.names.push(typeof n === 'string' ? n : '');
  if (map.mappings !== undefined && typeof map.mappings !== 'string') warnings.push(`${label}: "mappings" is not a string and was ignored.`);
  flat.parts.push({ mappings: typeof map.mappings === 'string' ? map.mappings : '', line: base.line, column: base.column, sourceBase, sourceCount: map.sources.length, nameBase });
  return flat;
}

/** Run a callback over every segment of a flattened map, in absolute generated lines and source indexes. */
function eachSegment(flat, onSegment) {
  const errors = [];
  for (const part of flat.parts) {
    const result = decodeMappings(part.mappings, (line, column, source, originalLine, originalColumn, name) => {
      const known = source >= 0 && source < part.sourceCount;
      onSegment(line + part.line, line === 0 ? column + part.column : column, known ? source + part.sourceBase : -1, originalLine, originalColumn, name >= 0 ? name + part.nameBase : -1, source >= 0 && !known);
    });
    if (result.error) errors.push(result.error);
  }
  return errors;
}

function mappingStats(flat) {
  const lines = new Set();
  const perSource = new Uint32Array(flat.sources.length);
  let mappings = 0, withSource = 0, badSource = 0;
  const errors = eachSegment(flat, (line, column, source, ol, oc, name, bad) => {
    mappings++;
    if (bad) badSource++;
    if (source >= 0) { withSource++; perSource[source]++; lines.add(line); }
  });
  return { mappings, withSource, mappedLines: lines.size, perSource, badSource, errors };
}

// ---------------------------------------------------------------- finding maps
/** The last `sourceMappingURL=` value in a generated file (the spec says the last one counts), or null. */
function mappingUrl(text) {
  const at = text.lastIndexOf('sourceMappingURL=');
  if (at < 0) return null;
  const rest = text.slice(at + 17);
  const end = rest.search(/[\s'"`]/);
  const url = (end < 0 ? rest : rest.slice(0, end)).replace(/\*\/$/, '');
  return url || null;
}

function decodeDataUrl(url, label) {
  const comma = url.indexOf(',');
  if (comma < 0) throw new RPError('BAD_FORMAT', `${label}: the inline data: source map has no payload.`);
  const header = url.slice(5, comma).toLowerCase(), payload = url.slice(comma + 1);
  if (header.split(';').includes('base64')) return Buffer.from(payload, 'base64').toString('utf8');
  try { return decodeURIComponent(payload); } catch { throw new RPError('BAD_FORMAT', `${label}: the inline data: source map is not valid percent-encoding.`); }
}

const lineCount = text => { let n = 1; for (let i = text.indexOf('\n'); i >= 0; i = text.indexOf('\n', i + 1)) n++; return n; };

async function readMapFile(abs) {
  const st = await statOrNull(abs);
  if (!st?.isFile()) throw new RPError('NOT_FOUND', `Source map not found: ${abs}`);
  if (st.size > MAX_MAP) throw new RPError('TOO_LARGE', `${abs} is over 512 MiB; source maps that large are not read whole.`);
  try { return await fs.readFile(abs, 'utf8'); } catch (e) { throw new RPError(e.code === 'ERR_STRING_TOO_LONG' ? 'TOO_LARGE' : 'NOT_FOUND', `Cannot read ${abs}: ${e.message}`); }
}

/** A generated file → its map entry, or null (with a warning) when it has none that can be read locally. */
async function entryFromGenerated(abs, size, boundary, warnings, strict) {
  const give = (code, message) => { if (strict) throw new RPError(code, message); warnings.push(message); return null; };
  if (size > MAX_GENERATED) return give('TOO_LARGE', `${abs} is over 64 MiB and was not searched for a sourceMappingURL comment; give its .map file directly.`);
  const text = await fs.readFile(abs, 'latin1'); // only ASCII parts are used
  const url = mappingUrl(text);
  if (!url) return strict ? give('BAD_FORMAT', `${abs} has no sourceMappingURL comment. Give the .map file itself, or a folder that holds both.`) : null;
  const generatedLines = lineCount(text);
  if (/^data:/i.test(url)) return { mapFile: null, generatedFile: abs, inline: true, text: decodeDataUrl(url, abs), generatedLines };
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(url) || url.startsWith('//')) return give('NOT_FOUND', `${abs} points to a remote map (${cap(url)}); nothing is fetched. Download the map and give its path.`);
  let rel = url.replace(/[?#].*$/, '');
  try { rel = decodeURI(rel); } catch { /* keep as written */ }
  const mapFile = path.resolve(path.dirname(abs), rel);
  if (!isInside(mapFile, boundary)) return give('UNSAFE_PATH', `${abs} points to a map outside the given folder (${cap(url)}); give that .map file directly if you want it read.`);
  const st = await statOrNull(mapFile);
  if (!st?.isFile()) return give('NOT_FOUND', `${abs} points to ${cap(url)}, which is not there. Put the .map beside it or give the .map path.`);
  return { mapFile, generatedFile: abs, inline: false, text: null, generatedLines };
}

async function collectEntries(abs, st, warnings) {
  if (!st.isDirectory()) {
    const ext = path.extname(abs).toLowerCase();
    if (GENERATED_EXT.has(ext)) {
      const entry = await entryFromGenerated(abs, st.size, path.dirname(abs), warnings, true);
      if (!entry.inline) entry.text = await readMapFile(entry.mapFile);
      return { entries: [entry], walked: null };
    }
    const entry = { mapFile: abs, generatedFile: null, inline: false, text: await readMapFile(abs), generatedLines: null };
    // The usual pairing: bundle.js.map sits beside bundle.js.
    const beside = abs.replace(/\.map$/i, '');
    const bst = beside !== abs ? await statOrNull(beside) : null;
    if (bst?.isFile() && bst.size <= MAX_GENERATED) { entry.generatedFile = beside; entry.generatedLines = lineCount(await fs.readFile(beside, 'latin1')); }
    return { entries: [entry], walked: null };
  }
  const tree = await walk(abs, { maxFiles: MAX_WALK });
  const byMap = new Map();
  const entries = [];
  for (const f of tree.files) if (f.ext === '.map') { const e = { mapFile: f.abs, generatedFile: null, inline: false, text: null, generatedLines: null }; byMap.set(f.abs, e); entries.push(e); }
  for (const f of tree.files) {
    if (!GENERATED_EXT.has(f.ext)) continue;
    let entry;
    try { entry = await entryFromGenerated(f.abs, f.size, abs, warnings, false); } catch (e) { if (!(e instanceof RPError)) throw e; warnings.push(e.message); continue; }
    if (!entry) continue;
    const known = entry.mapFile && byMap.get(entry.mapFile);
    if (known) { known.generatedFile ??= entry.generatedFile; known.generatedLines ??= entry.generatedLines; continue; }
    if (entry.mapFile) byMap.set(entry.mapFile, entry);
    entries.push(entry);
  }
  return { entries, walked: { files: tree.files.length, truncated: tree.truncated } };
}

// ---------------------------------------------------------------- hints
const HINTS = [
  ['webpack', n => /^webpack:\/\//i.test(n) || n.startsWith('webpack/bootstrap') || n.includes('/webpack/runtime/'), 'webpack:// source names or webpack/bootstrap'],
  ['next', n => /^webpack:\/\/_N_E\//.test(n) || n.includes('node_modules/next/dist/'), 'webpack://_N_E/ namespace or next/dist sources'],
  ['vite', n => n.includes('vite/modulepreload-polyfill') || n.includes('vite/preload-helper') || n.includes('node_modules/vite/'), 'vite helper modules'],
  ['rollup', n => n.includes('\0rollup') || n.includes('rollupPluginBabelHelpers') || n.includes('commonjsHelpers') || /(^|\/)_virtual\//.test(n), 'rollup virtual/helper modules'],
  ['esbuild', n => /^<define:[^>]*>$/.test(n) || n === '<stdin>', 'esbuild <define:…>/<stdin> sources'],
  ['parcel', n => n.includes('@parcel/'), '@parcel/ runtime sources'],
  ['react', n => /node_modules\/react(-dom)?\//.test(n), 'react sources'],
  ['vue', n => /\.vue$/.test(n.replace(/\?.*$/, '')) || n.includes('node_modules/vue/') || n.includes('node_modules/@vue/'), '.vue or vue sources'],
  ['svelte', n => /\.svelte$/.test(n.replace(/\?.*$/, '')) || n.includes('node_modules/svelte/'), '.svelte or svelte sources'],
  ['angular', n => n.includes('node_modules/@angular/') || /^ng:\/\//.test(n), '@angular sources'],
  ['typescript', n => /\.tsx?$/.test(n.replace(/\?.*$/, '')) && !n.includes('node_modules/'), '.ts/.tsx sources of the app itself'],
];

// ---------------------------------------------------------------- locate
function locate(flat, request, sourcePaths) {
  if (!request || typeof request !== 'object' || Array.isArray(request)) throw new RPError('INVALID_ARGUMENT', 'locate must be an object: {line, column} for a generated position, or {source, line} for the reverse.');
  const line = request.line, column = request.column;
  if (!Number.isInteger(line) || line < 1) throw new RPError('INVALID_ARGUMENT', 'locate.line must be a whole number, 1 for the first line.');
  if (column !== undefined && (!Number.isInteger(column) || column < 0)) throw new RPError('INVALID_ARGUMENT', 'locate.column must be a whole number, 0 for the first column.');
  const describe = (source, ol, oc, name) => {
    const src = flat.sources[source];
    const text = src.content === null ? undefined : src.content.split('\n', ol + 1)[ol];
    return { source: cap(src.name), path: sourcePaths[source], line: ol + 1, column: oc, ...(name >= 0 && flat.names[name] ? { name: cap(flat.names[name]) } : {}), ...(text !== undefined ? { text: cap(text.replace(/\r$/, '')) } : {}) };
  };
  if (request.source === undefined) {
    const want = column ?? 0;
    let best = null, first = null, onLine = 0;
    eachSegment(flat, (gl, gc, source, ol, oc, name, bad) => {
      if (gl !== line - 1 || bad) return;
      // A 1-field segment (source < 0) marks generated code that maps to nothing: it still ends the segment before it.
      if (gc <= want && (!best || gc >= best.gc)) best = { gc, source, ol, oc, name };
      if (source < 0) return;
      onLine++;
      if (!first || gc < first.gc) first = { gc, source, ol, oc, name };
    });
    if (best && best.source < 0) return { direction: 'generated → original', generated: { line, column: want }, mappingColumn: best.gc, original: null, note: 'This column is in generated code that the map marks as unmapped (bundler glue): it has no original position.' };
    const hit = best ?? first;
    if (!hit) return { direction: 'generated → original', generated: { line, column: want }, original: null, note: 'No mapping on this generated line: it is bundler glue or the map does not cover it.' };
    return {
      direction: 'generated → original', generated: { line, column: want }, mappingColumn: hit.gc, exact: hit.gc === want,
      original: describe(hit.source, hit.ol, hit.oc, hit.name), mappingsOnLine: onLine,
      ...(best ? {} : { note: 'No mapping at or before this column; the first mapping on the line is shown.' }),
    };
  }
  if (typeof request.source !== 'string' || !request.source.trim()) throw new RPError('INVALID_ARGUMENT', 'locate.source must be a source name (or the end of one) from the sources list.');
  const needle = request.source.replace(/\\/g, '/').toLowerCase();
  const names = flat.sources.map((s, i) => [s.name.toLowerCase(), sourcePaths[i].toLowerCase()]);
  let candidates = names.map((n, i) => (n[0] === needle || n[1] === needle ? i : -1)).filter(i => i >= 0);
  if (!candidates.length) candidates = names.map((n, i) => (n[0].endsWith(needle) || n[1].endsWith(needle) ? i : -1)).filter(i => i >= 0);
  if (!candidates.length) candidates = names.map((n, i) => (n[0].includes(needle) || n[1].includes(needle) ? i : -1)).filter(i => i >= 0);
  if (!candidates.length) throw new RPError('NOT_FOUND', `No source matches "${cap(request.source)}". Run without locate to list the sources.`);
  if (candidates.length > 1) return { direction: 'original → generated', ambiguous: true, candidates: candidates.slice(0, 20).map(i => cap(flat.sources[i].name)), note: 'Several sources match; give the full source name.' };
  const index = candidates[0];
  const positions = [];
  let total = 0, onLine = 0, minLine = Infinity, maxLine = -1;
  eachSegment(flat, (gl, gc, source, ol, oc, name) => {
    if (source !== index) return;
    total++;
    if (gl < minLine) minLine = gl;
    if (gl > maxLine) maxLine = gl;
    if (ol !== line - 1) return;
    onLine++;
    positions.push({ line: gl + 1, column: gc, originalColumn: oc, ...(name >= 0 && flat.names[name] ? { name: cap(flat.names[name]) } : {}) });
  });
  let shown = positions;
  if (column !== undefined && positions.length) {
    // Keep the mappings whose original column is the closest one at or before the asked column.
    const at = Math.max(...positions.filter(p => p.originalColumn <= column).map(p => p.originalColumn), -1);
    shown = positions.filter(p => p.originalColumn === (at < 0 ? Math.min(...positions.map(q => q.originalColumn)) : at));
  }
  return {
    direction: 'original → generated', original: { source: cap(flat.sources[index].name), path: sourcePaths[index], line, ...(column !== undefined ? { column } : {}) },
    generated: shown.slice(0, 20), total: shown.length, ...(shown.length > 20 ? { truncated: true } : {}),
    summary: { mappingsOnLine: onLine, mappingsInSource: total, ...(total ? { generatedLines: { first: minLine + 1, last: maxLine + 1 } } : {}) },
    ...(onLine ? {} : { note: 'This original line has no mapping: it produced no code (comment, type, blank) or was removed by the bundler.' }),
  };
}

// ---------------------------------------------------------------- the tool
export async function sourcemapTool({ path: target, out, write = true, includeDependencies = false, match, limit, offset, locate: locateRequest } = {}) {
  if (typeof target !== 'string' || !target.trim()) throw new RPError('INVALID_ARGUMENT', 'path is required: a .map file, a .js/.css file with a sourceMappingURL comment, or a folder holding them.');
  const max = intArg(limit, 'limit', 50, 1, 1000);
  const skip = intArg(offset, 'offset', 0, 0, 10_000_000);
  if (typeof write !== 'boolean') throw new RPError('INVALID_ARGUMENT', 'write must be true or false.');
  if (out !== undefined && (typeof out !== 'string' || !out.trim())) throw new RPError('INVALID_ARGUMENT', 'out must be a folder path.');
  const matches = compileMatcher(match);
  const abs = path.resolve(target);
  const st = await statOrNull(abs);
  if (!st) throw new RPError('NOT_FOUND', `Not found: ${abs}`);
  if (!st.isFile() && !st.isDirectory()) throw new RPError('INVALID_ARGUMENT', `Not a file or folder: ${abs}`);
  if (locateRequest !== undefined && st.isDirectory()) throw new RPError('INVALID_ARGUMENT', 'locate needs path to be one generated file or one .map, not a folder.');

  const warnings = [];
  const { entries, walked } = await collectEntries(abs, st, warnings);
  if (!entries.length) throw new RPError('NOT_FOUND', `No source maps under ${abs}: no .map files and no .js/.css with a readable sourceMappingURL. ${warnings[0] ?? ''}`.trim());

  // Parse every map; in a folder a broken map is reported and the rest goes on.
  const parsed = [];
  for (const entry of entries) {
    const label = entry.inline ? `inline map of ${entry.generatedFile}` : entry.mapFile;
    try {
      const text = entry.text ?? await readMapFile(entry.mapFile);
      const flat = flatten(parseMapText(text, label), label, warnings);
      parsed.push({ entry, label, flat, sha: sha256(Buffer.from(text, 'utf8')) });
    } catch (e) {
      if (!(e instanceof RPError) || !st.isDirectory()) throw e;
      warnings.push(e.message);
    }
    entry.text = null;
  }
  if (!parsed.length) throw new RPError('BAD_FORMAT', `None of the ${entries.length} source maps under ${abs} could be read. First problem: ${warnings[0]}`);

  if (locateRequest !== undefined) {
    const { flat, label } = parsed[0];
    const sourcePaths = flat.sources.map(s => normalizeSourceName(s.name).path);
    return { kind: 'sourcemap-locate', path: abs, map: label, ...locate(flat, locateRequest, sourcePaths), next: 'Run re_sourcemap without locate to write the source tree, then read the file at the reported path.' };
  }

  let root = null;
  if (write) {
    root = out ? path.resolve(out) : await workspaceDir('sourcemaps', extractionName(abs, st.isDirectory() ? sha256(Buffer.from(abs)) : await sha256File(abs)));
    await fs.mkdir(path.join(root, 'sources'), { recursive: true });
  }

  const unique = new Map();      // path + content hash → list item
  const taken = new Map();       // written path → content hash
  const missing = [], skipped = [], mapReports = [], provenanceMaps = [];
  const hintHits = new Map();
  let references = 0, written = 0, writtenBytes = 0, dependencies = 0, capped = false;

  for (const { entry, label, flat, sha } of parsed) {
    const stats = mappingStats(flat);
    for (const err of stats.errors.slice(0, 3)) warnings.push(`${label}: mappings stopped early (${err}).`);
    if (stats.badSource) warnings.push(`${label}: ${stats.badSource} mappings point to a source index that does not exist.`);
    const provenance = {};
    let withContent = 0;
    for (let i = 0; i < flat.sources.length; i++) {
      if (references >= MAX_SOURCES) { capped = true; break; }
      references++;
      const src = flat.sources[i];
      for (const [name, test] of HINTS) if (!hintHits.has(name) && test(src.name)) hintHits.set(name, cap(src.name));
      const norm = normalizeSourceName(src.name);
      const hash = src.content === null ? 'none' : sha256(Buffer.from(src.content, 'utf8'));
      const key = `${norm.path}\0${hash}`;
      if (src.content !== null) withContent++;
      const seen = unique.get(key);
      if (seen) { provenance[src.name] = seen.written ? seen.path : null; continue; }
      const item = { source: cap(src.name), path: norm.path, size: src.content === null ? null : Buffer.byteLength(src.content, 'utf8'), mappings: stats.perSource[i], ...(norm.dependency ? { dependency: true } : {}), written: false, map: mapReports.length };
      unique.set(key, item);
      if (norm.dependency) dependencies++;
      if (src.content === null) { missing.push({ source: item.source, path: norm.path, map: label }); provenance[src.name] = null; continue; }
      if (!write || (norm.dependency && !includeDependencies)) { provenance[src.name] = null; continue; }
      // Two maps can name different files alike (two builds, two webpack namespaces): keep both, the later one renamed.
      let rel = norm.path;
      for (let n = 2; taken.has(rel) && taken.get(rel) !== hash; n++) rel = norm.path.replace(/(\.[^./]*)?$/, `~${n}$1`);
      try {
        const dest = safeJoin(path.join(root, 'sources'), rel);
        await fs.mkdir(path.dirname(dest), { recursive: true });
        await fs.writeFile(dest, src.content);
        taken.set(rel, hash);
        item.path = rel; item.written = true;
        written++; writtenBytes += item.size;
        provenance[src.name] = rel;
      } catch (e) {
        if (skipped.length < 50) skipped.push({ source: item.source, reason: e instanceof RPError ? e.code : (e.code ?? 'WRITE_FAILED') });
        provenance[src.name] = null;
      }
    }
    mapReports.push({
      map: entry.inline ? `inline:${entry.generatedFile}` : entry.mapFile,
      ...(entry.generatedFile ? { generatedFile: entry.generatedFile } : {}), ...(flat.file ? { file: flat.file } : {}),
      ...(flat.sections ? { sections: flat.sections } : {}),
      sources: flat.sources.length, withContent, names: flat.names.length,
      mappings: stats.mappings, mappedLines: stats.mappedLines, ...(entry.generatedLines ? { generatedLines: entry.generatedLines } : {}),
    });
    provenanceMaps.push({ map: entry.inline ? null : entry.mapFile, generatedFile: entry.generatedFile, inline: entry.inline, sha256: sha, sources: provenance });
  }
  if (capped) warnings.push(`Only the first ${MAX_SOURCES} source references were read.`);
  if (walked?.truncated) warnings.push(`The folder holds more than ${MAX_WALK} files; only the first ${MAX_WALK} were looked at.`);

  let provenanceFile = null;
  if (write) {
    provenanceFile = path.join(root, 'provenance.json');
    await writeJson(provenanceFile, { tool: 're_sourcemap', target: abs, sourcesFolder: 'sources', maps: provenanceMaps });
  }

  const all = [...unique.values()].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const folders = {};
  for (const item of all) { const top = item.path.includes('/') ? item.path.slice(0, item.path.indexOf('/')) : '.'; folders[top] = (folders[top] ?? 0) + 1; }
  const folderList = Object.entries(folders).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  const listed = all.filter(i => matches(i.path) || matches(i.source));
  const page = listed.slice(skip, skip + max);
  const noContent = missing.length === all.length;

  return {
    kind: 'sourcemap', path: abs,
    counts: { maps: parsed.length, sources: all.length, sourceReferences: references, written, writtenBytes, dependencies, missingContent: missing.length, ...(skipped.length ? { skipped: skipped.length } : {}) },
    ...(root ? { out: toPosix(root), sourcesFolder: toPosix(path.join(root, 'sources')), provenance: toPosix(provenanceFile) } : {}),
    folders: Object.fromEntries(folderList.slice(0, 20)), ...(folderList.length > 20 ? { foldersTruncated: true } : {}),
    hints: [...hintHits].map(([name, evidence]) => ({ name, evidence })),
    maps: { total: mapReports.length, shown: Math.min(mapReports.length, 20), ...(mapReports.length > 20 ? { truncated: true } : {}), items: mapReports.slice(0, 20) },
    sources: { total: listed.length, shown: page.length, offset: skip, ...(skip + page.length < listed.length ? { truncated: true } : {}), items: page },
    ...(missing.length ? { missingContent: { total: missing.length, shown: Math.min(missing.length, 20), ...(missing.length > 20 ? { truncated: true } : {}), items: missing.slice(0, 20) } } : {}),
    ...(skipped.length ? { skipped } : {}),
    ...(warnings.length ? { warnings: warnings.slice(0, 30).map(cap) } : {}),
    next: noContent
      ? 'These maps carry no sourcesContent: only names and positions are known. Use locate:{line,column} on one generated file to name the original position, and re_scan on the bundle itself.'
      : write
        ? `Run re_scan on ${toPosix(path.join(root, 'sources'))} to map the recovered project${dependencies && !includeDependencies ? '; includeDependencies:true also writes the node_modules sources' : ''}.`
        : 'Run again with write:true to write the source tree, then re_scan on the sources folder.',
  };
}
