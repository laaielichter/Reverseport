// Shared helpers: errors, file access with limits, hashing, entropy, walking a tree, naming.
import fs from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import crypto from 'node:crypto';
import path from 'node:path';
import zlib from 'node:zlib';

export class RPError extends Error {
  constructor(code, message, details) { super(message); this.code = code; if (details) this.details = details; }
}

export const MiB = 1024 * 1024;

/** Folders that never hold source a port needs (caches, build output, VCS, package stores). */
export const IGNORED_DIRS = new Set([
  '.git', '.svn', '.hg', 'node_modules', '.godot', '.import', 'Library', 'Temp', 'Logs', 'UserSettings', 'obj',
  '__pycache__', '.venv', 'venv', '.gradle', '.idea', '.vs', '.vscode', 'DerivedDataCache', 'Intermediate', 'Saved',
  '.mono', '.reverseport', '.cache', '.next', '.nuxt', '.parcel-cache', '.turbo', 'Pods', '.dart_tool',
  '.pytest_cache', '.mypy_cache', '.ruff_cache', '.tox', 'zig-cache', '.zig-cache', 'zig-out', 'DerivedData',
  '.svelte-kit', '.angular', '.vite', '.expo', '.terraform', 'bower_components', 'jspm_packages',
]);

/**
 * Folders that are build output or a package store only next to a marker file: `target/` is Rust or Maven output
 * beside Cargo.toml/pom.xml but may be real source elsewhere; `vendor/` holds copied dependencies beside go.mod,
 * composer.json or a Gemfile.
 */
export const IGNORED_DIRS_BESIDE = {
  target: ['Cargo.toml', 'pom.xml', 'build.sbt'],
  vendor: ['go.mod', 'composer.json', 'Gemfile'],
  '.build': ['Package.swift'],
  '.gradle': [],
};

export async function statOrNull(file) { try { return await fs.stat(file); } catch { return null; } }

export async function requireFile(file, what = 'file') {
  if (typeof file !== 'string' || !file.trim()) throw new RPError('INVALID_ARGUMENT', `Give the ${what} path.`);
  const abs = path.resolve(file);
  const st = await statOrNull(abs);
  if (!st) throw new RPError('NOT_FOUND', `${what} not found: ${abs}`);
  if (!st.isFile()) throw new RPError('NOT_A_FILE', `Not a file: ${abs}`);
  return { abs, size: st.size };
}

export async function requireDir(dir, what = 'folder') {
  if (typeof dir !== 'string' || !dir.trim()) throw new RPError('INVALID_ARGUMENT', `Give the ${what} path.`);
  const abs = path.resolve(dir);
  const st = await statOrNull(abs);
  if (!st) throw new RPError('NOT_FOUND', `${what} not found: ${abs}`);
  if (!st.isDirectory()) throw new RPError('NOT_A_FOLDER', `Not a folder: ${abs}`);
  return abs;
}

/** The most one read returns: Node's fs.read aborts the process on a length of 2 GiB or more. */
export const MAX_READ = 0x7fffffff;

/**
 * Read `length` bytes at `offset`, clamped to the file. Offsets and lengths usually come from a file header, so a
 * value that is not a non-negative safe integer is a damaged file (BAD_FORMAT), never a crash.
 */
export async function readAt(file, offset, length) {
  for (const [what, v] of [['offset', offset], ['length', length]]) {
    if (!Number.isSafeInteger(v) || v < 0) throw new RPError('BAD_FORMAT', `Could not read ${path.basename(String(file))}: its header gives an impossible ${what} (${v}). The file looks damaged or is not the expected format; check it with re_identify.`, { offset, length });
  }
  const fh = await fs.open(file, 'r');
  try {
    const { size } = await fh.stat();
    const want = Math.min(length, Math.max(0, size - offset));
    if (want > MAX_READ) throw new RPError('TOO_LARGE', `Reading ${want} bytes of ${path.basename(String(file))} at once is over the 2 GiB that fits in memory. Read a smaller part (re_struct or re_binary with an offset).`, { offset, length });
    const buf = Buffer.alloc(want);
    let got = 0;
    while (got < want) { const { bytesRead } = await fh.read(buf, got, want - got, offset + got); if (!bytesRead) break; got += bytesRead; }
    return buf.subarray(0, got);
  } finally { await fh.close(); }
}

const DECOMPRESSORS = { inflate: 'inflateSync', inflateRaw: 'inflateRawSync', gunzip: 'gunzipSync', unzip: 'unzipSync', brotli: 'brotliDecompressSync', zstd: 'zstdDecompressSync' };
const sizeText = n => (n >= MiB ? `${Math.round(n / MiB)} MiB` : `${Math.max(1, Math.round(n / 1024))} KiB`);

/**
 * Decompress in memory with a hard output cap. `kind`: inflate, inflateRaw, gunzip, unzip, brotli or zstd.
 * Over the cap → TOO_LARGE (the message names the cap); damaged data → BAD_FORMAT. Never a raw Node error.
 */
export function decompress(kind, buf, { max, what = 'compressed data' } = {}) {
  const fn = zlib[DECOMPRESSORS[kind]];
  if (typeof fn !== 'function') throw new RPError('UNSUPPORTED', `${what}: this Node version cannot read ${kind} data${kind === 'zstd' ? ' (zstd needs Node 22.15+ / 23.8+)' : ''}.`);
  if (!Number.isSafeInteger(max) || max <= 0) throw new TypeError('decompress needs a max output size');
  try { return fn(buf, { maxOutputLength: max }); } catch (e) { throw decompressError(e, max, what); }
}

/** Turn a zlib/brotli/zstd failure into TOO_LARGE (output over `max`) or BAD_FORMAT (damaged data). */
export function decompressError(e, max, what = 'compressed data') {
  if (e instanceof RPError) return e;
  if (e?.code === 'ERR_BUFFER_TOO_LARGE' || /larger than|Cannot create a Buffer/i.test(String(e?.message))) {
    return new RPError('TOO_LARGE', `${what} unpacks to more than the ${sizeText(max)} cap, so it was not unpacked. If the file is genuine, unpack it with an external tool first and give ReversePort the unpacked file.`, { cap: max });
  }
  return new RPError('BAD_FORMAT', `${what} did not decompress (${e?.message ?? e}). The file looks damaged, cut short or is not the expected format.`, { cause: e?.code ?? String(e?.message ?? e) });
}

/** The first `n` bytes a gzip file unpacks to (fewer when it is shorter or damaged); reads at most 64 KiB of it. */
export async function gunzipHead(file, n) {
  const src = createReadStream(file, { end: 65535 });
  const gz = zlib.createGunzip({ finishFlush: zlib.constants.Z_SYNC_FLUSH });
  const chunks = [];
  let got = 0;
  src.on('error', e => gz.destroy(e));
  try { for await (const c of src.pipe(gz)) { chunks.push(c); got += c.length; if (got >= n) break; } } catch { /* damaged or cut short: what came out so far */ } finally { src.destroy(); gz.destroy(); }
  return Buffer.concat(chunks).subarray(0, n);
}

/**
 * Run a hand-written parser over untrusted bytes. A read past the end of a buffer (RangeError), a missing structure
 * (TypeError) or bad embedded JSON (SyntaxError) means the file is damaged: report BAD_FORMAT, not a raw Node error.
 */
export async function parsing(what, fn) {
  try { return await fn(); } catch (e) { throw damaged(e, what); }
}

/**
 * BAD_FORMAT for a RangeError/TypeError/SyntaxError out of a parser; any other error is returned unchanged.
 * The original error stays in details (cause, and where it was thrown) so a real bug can still be reported.
 */
export function damaged(e, what = 'this file') {
  if (e instanceof RPError || !(e instanceof RangeError || e instanceof TypeError || e instanceof SyntaxError)) return e;
  const at = String(e.stack ?? '').split('\n').find(l => /^\s+at /.test(l))?.trim().replace(/\(?file:\/\/\S*[\\/]([^\\/]+\.mjs:\d+):\d+\)?/, '($1)');
  return new RPError('BAD_FORMAT', `Could not read ${what} (it looks damaged, cut short or is not the expected format). Check what it is with re_probe, or get a fresh copy of the file.`, { cause: `${e.name}: ${e.message}`, ...(at ? { at } : {}) });
}

/** Read the start of a file, at most `max` bytes. */
export async function readHead(file, max) {
  const st = await fs.stat(file);
  return readAt(file, 0, Math.min(st.size, max));
}

export function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    createReadStream(file).on('data', d => hash.update(d)).on('error', reject).on('end', () => resolve(hash.digest('hex')));
  });
}

export const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex');

// A redacted secret still needs a mark that says "the same value again". Any hash of the value would let a weak
// password be guessed offline, so the mark is a random id that this process remembers per value.
const FINGERPRINTS = new Map();
/** Twelve hex characters that are equal for equal values within one run and are not derived from the value. */
export function fingerprint(value) {
  const key = typeof value === 'string' ? value : Buffer.from(value).toString('latin1');
  let id = FINGERPRINTS.get(key);
  if (!id) {
    if (FINGERPRINTS.size >= 100_000) FINGERPRINTS.clear();
    id = crypto.randomBytes(6).toString('hex');
    FINGERPRINTS.set(key, id);
  }
  return id;
}

/** Shannon entropy in bits per byte (0 = constant, 8 = random/compressed/encrypted). */
export function entropy(buf) {
  if (!buf?.length) return 0;
  const counts = new Uint32Array(256);
  for (let i = 0; i < buf.length; i++) counts[buf[i]]++;
  let e = 0;
  for (const c of counts) if (c) { const p = c / buf.length; e -= p * Math.log2(p); }
  return Math.round(e * 1000) / 1000;
}

/** Heuristic: is this buffer text (UTF-8/ASCII) rather than binary? */
export function isText(buf) {
  const n = Math.min(buf.length, 8192);
  if (!n) return true;
  let odd = 0;
  for (let i = 0; i < n; i++) {
    const b = buf[i];
    if (b === 0) return false;
    if (b < 7 || (b > 13 && b < 32 && b !== 27)) odd++;
  }
  return odd / n < 0.02;
}

export const toPosix = p => p.split(path.sep).join('/');

/** Walk a folder. Returns files with posix relative paths; skips IGNORED_DIRS and symlinks. */
export async function walk(root, { maxFiles = 50000, ignore = IGNORED_DIRS, ignoreBeside = ignore === IGNORED_DIRS ? IGNORED_DIRS_BESIDE : {}, maxDepth = 40 } = {}) {
  const files = [];
  const skipped = new Set();
  const unreadable = [];
  let truncated = false;
  async function visit(dir, depth) {
    if (truncated || depth > maxDepth) return;
    let entries;
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch (e) { if (unreadable.length < 50) unreadable.push({ path: toPosix(path.relative(root, dir)) || '.', code: e.code ?? 'ERROR' }); return; }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const names = new Set(entries.map(e => e.name));
    const buildOutput = name => ignoreBeside[name]?.some(marker => names.has(marker));
    for (const e of entries) {
      if (truncated) return;
      const abs = path.join(dir, e.name);
      if (e.isSymbolicLink()) continue;
      if (e.isDirectory()) {
        if (ignore.has(e.name) || buildOutput(e.name)) { skipped.add(toPosix(path.relative(root, abs))); continue; }
        await visit(abs, depth + 1);
      } else if (e.isFile()) {
        if (files.length >= maxFiles) { truncated = true; return; }
        let size = 0;
        try { size = (await fs.stat(abs)).size; } catch { continue; }
        files.push({ rel: toPosix(path.relative(root, abs)), abs, size, ext: path.extname(e.name).toLowerCase() });
      }
    }
  }
  await visit(root, 0);
  return { files, truncated, skippedDirs: [...skipped].sort(), unreadable };
}

export function limit(list, max) {
  return list.length > max ? { items: list.slice(0, max), truncated: true, total: list.length } : { items: list, truncated: false, total: list.length };
}

export const countLines = text => (text ? text.split('\n').length - (text.endsWith('\n') ? 1 : 0) : 0);

const words = s => String(s).replace(/\.[^.]+$/, '').replace(/([a-z0-9])([A-Z])/g, '$1 $2').split(/[^A-Za-z0-9]+/).filter(Boolean);
export const pascalCase = s => words(s).map(w => w[0].toUpperCase() + w.slice(1)).join('') || 'Unnamed';
export const camelCase = s => { const p = pascalCase(s); return p[0].toLowerCase() + p.slice(1); };
export const kebabCase = s => words(s).map(w => w.toLowerCase()).join('-') || 'unnamed';
export const snakeCase = s => words(s).map(w => w.toLowerCase()).join('_') || 'unnamed';
/** Name key used to compare symbols across languages: `_physics_process`, `PhysicsProcess`, `physicsProcess` → `physicsprocess`. */
export const nameKey = s => String(s).replace(/[^A-Za-z0-9]/g, '').toLowerCase();

export const hex = (n, width = 0) => '0x' + Number(n).toString(16).padStart(width, '0');

export function compileMatcher(match) {
  if (!match) return () => true;
  if (typeof match !== 'string' || match.length > 300) throw new RPError('INVALID_ARGUMENT', 'match must be a string (≤ 300 chars).');
  if (match.startsWith('/') && match.lastIndexOf('/') > 0) {
    const end = match.lastIndexOf('/');
    let re;
    try { re = new RegExp(match.slice(1, end), match.slice(end + 1).replace(/[^imsu]/g, '')); } catch (e) { throw new RPError('INVALID_ARGUMENT', `Bad regular expression: ${e.message}`); }
    return s => re.test(s);
  }
  if (/[*?]/.test(match)) {
    const re = new RegExp('^' + match.split('').map(c => (c === '*' ? '.*' : c === '?' ? '.' : c.replace(/[.+^${}()|[\]\\]/g, '\\$&'))).join('') + '$', 'i');
    return s => re.test(s) || re.test(s.split('/').pop());
  }
  const needle = match.toLowerCase();
  return s => s.toLowerCase().includes(needle);
}

export async function readJson(file, fallback) {
  try { return JSON.parse(await fs.readFile(file, 'utf8')); } catch { return fallback; }
}

let tmpCount = 0;
/** Write whole or not at all: a temp file of its own (two writers never share one), then one rename. */
export async function writeJson(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.${++tmpCount}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  try {
    await fs.writeFile(tmp, JSON.stringify(value, null, 2) + '\n');
    await renameOver(tmp, file);
  } catch (e) { await fs.rm(tmp, { force: true }).catch(() => {}); throw e; }
}

/** Windows refuses to replace a file another handle has open for a moment (EPERM/EACCES/EBUSY): wait and try again. */
async function renameOver(from, to) {
  for (let attempt = 0; ; attempt++) {
    try { return await fs.rename(from, to); } catch (e) {
      if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code) || attempt >= 20) throw e;
      await new Promise(r => setTimeout(r, 10 * (attempt + 1)));
    }
  }
}

/** One shape for "what next": next is one line, nextSteps every option (only when there are several). */
export function nextFields(steps) {
  if (!steps.length) return {};
  return { next: steps[0], ...(steps.length > 1 ? { nextSteps: steps } : {}) };
}
