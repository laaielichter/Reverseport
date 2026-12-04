// Frozen and compiled Python, read without running it: PyInstaller executables (CArchive + PYZ), .pyc files and
// raw marshalled code objects. A hand-written `marshal` reader gives the tree of code objects with their names,
// file names and constants. Nothing is executed and nothing is decrypted.
import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { RPError, requireFile, readAt, MiB, sha256, fingerprint, compileMatcher } from './util.mjs';
import { workspaceDir, safeJoin, extractionName } from './workspace.mjs';

const MAX_WHOLE = 512 * MiB;          // a .pyc or code object is read whole; larger is refused
const MAX_TOC = 64 * MiB;             // a CArchive or PYZ table of contents larger than this is not a real one
const MAX_ENTRIES = 200000;
const ENTRY_CAP = 256 * MiB;          // one inflated entry
const TOTAL_CAP = 1024 * MiB;         // everything one extract call may write
const TEXT_CAP = 300;

// ------------------------------------------------------------------------------------------------ small helpers
const clampLimit = (v, dflt = 50, max = 1000) => { const n = Number(v); return Number.isFinite(n) && v !== null && v !== undefined ? Math.max(1, Math.min(max, Math.floor(n))) : dflt; };
const clampOffset = v => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0; };
function page(list, offset, limit) {
  const items = list.slice(offset, offset + limit);
  return { total: list.length, offset, shown: items.length, truncated: offset + items.length < list.length, items };
}
const SECRET = /AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{30,}|sk-[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{35}|-----BEGIN [A-Z ]*PRIVATE KEY-----|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/;
/** Text from the target is data: cut long strings, and show secrets as first 4 chars + length + a per-run id. */
function showText(s) {
  if (SECRET.test(s)) return `[redacted secret: ${s.slice(0, 4)}… ${s.length} chars, id ${fingerprint(Buffer.from(s))}]`;
  return s.length > TEXT_CAP ? `${s.slice(0, TEXT_CAP)}… (+${s.length - TEXT_CAP} chars)` : s;
}

// ------------------------------------------------------------------------------------------------ versions
// The .pyc magic is a little-endian u16 followed by "\r\n". Exact values are the final-release numbers; for 3.11+
// CPython reserves a block of 50 per release (3.11 starts at 3450, 3.12 at 3500, 3.13 at 3550, 3.14 at 3600).
const MAGIC_EXACT = { 62211: '2.7', 3131: '3.0', 3151: '3.1', 3180: '3.2', 3230: '3.3', 3310: '3.4', 3350: '3.5', 3351: '3.5', 3379: '3.6', 3394: '3.7', 3413: '3.8', 3425: '3.9', 3439: '3.10', 3495: '3.11', 3531: '3.12', 3571: '3.13' };
const MAGIC_BLOCKS = [[3450, '3.11'], [3500, '3.12'], [3550, '3.13'], [3600, '3.14']];
const FINAL_MAGIC = { '2.7': 62211, '3.0': 3131, '3.1': 3151, '3.2': 3180, '3.3': 3230, '3.4': 3310, '3.5': 3351, '3.6': 3379, '3.7': 3394, '3.8': 3413, '3.9': 3425, '3.10': 3439, '3.11': 3495, '3.12': 3531, '3.13': 3571 };
function versionOfMagic(n) {
  if (MAGIC_EXACT[n]) return { version: MAGIC_EXACT[n], exact: true };
  for (const [start, version] of MAGIC_BLOCKS) if (n >= start && n < start + 50) return { version, exact: false };
  return { version: null, exact: false };
}
const looksLikePycMagic = b => b.length >= 4 && b[2] === 0x0d && b[3] === 0x0a;
const versionParts = v => { const m = /^(\d+)\.(\d+)/.exec(v ?? ''); return m ? [Number(m[1]), Number(m[2])] : null; };
/** Header after the 4 magic bytes: 3.7+ flags + (mtime, size | hash) = 16 bytes; 3.3–3.6 mtime + size = 12; older mtime = 8. */
function pycHeaderSize(version) {
  const p = versionParts(version);
  if (!p) return null;
  if (p[0] === 3 && p[1] >= 7) return 16;
  if (p[0] === 3 && p[1] >= 3) return 12;
  return 8;
}
/** PyInstaller stores the Python version as major*100+minor (311) or, in old builds, major*10+minor (27, 37). */
function versionOfCookie(n) {
  if (!Number.isInteger(n) || n <= 0) return null;
  const [major, minor] = n >= 100 ? [Math.floor(n / 100), n % 100] : [Math.floor(n / 10), n % 10];
  return major === 2 || major === 3 ? `${major}.${minor}` : null;
}

// ------------------------------------------------------------------------------------------------ marshal
// Code object field order per version. 'i' = 32-bit int written inline, 'o' = a marshalled object.
const TAIL_OLD = [['o', 'code'], ['o', 'consts'], ['o', 'names'], ['o', 'varnames'], ['o', 'freevars'], ['o', 'cellvars'], ['o', 'filename'], ['o', 'name'], ['i', 'firstlineno'], ['o', 'linetable']];
const ints = (...names) => names.map(n => ['i', n]);
const CODE_LAYOUTS = {
  '2.x': [...ints('argcount', 'nlocals', 'stacksize', 'flags'), ...TAIL_OLD],
  '3.0-3.7': [...ints('argcount', 'kwonlyargcount', 'nlocals', 'stacksize', 'flags'), ...TAIL_OLD],
  '3.8-3.10': [...ints('argcount', 'posonlyargcount', 'kwonlyargcount', 'nlocals', 'stacksize', 'flags'), ...TAIL_OLD],
  // 3.11 dropped nlocals, merged the three variable-name tuples into localsplusnames(+kinds), added qualname and the exception table.
  '3.11+': [...ints('argcount', 'posonlyargcount', 'kwonlyargcount', 'stacksize', 'flags'), ['o', 'code'], ['o', 'consts'], ['o', 'names'], ['o', 'varnames'], ['o', 'localspluskinds'], ['o', 'filename'], ['o', 'name'], ['o', 'qualname'], ['i', 'firstlineno'], ['o', 'linetable'], ['o', 'exceptiontable']],
};
function layoutForVersion(version) {
  const p = versionParts(version);
  if (!p) return null;
  if (p[0] === 2) return '2.x';
  if (p[0] !== 3) return null;
  return p[1] >= 11 ? '3.11+' : p[1] >= 8 ? '3.8-3.10' : '3.0-3.7';
}

class Bad extends Error {}
const NULL = Symbol('marshal-null');
const isCode = v => v !== null && typeof v === 'object' && v.type === 'code';
const isBytes = v => v !== null && typeof v === 'object' && v.type === 'bytes';
/** A Python str (or a Python 2 byte string) as text; anything else is null. */
const asText = v => (typeof v === 'string' ? v : isBytes(v) ? v.data.toString('latin1') : null);

/**
 * Read one marshalled object. Returns { value, end }. Python values map to: None → null, bool, int → number or
 * BigInt, float → number, str → string, bytes → {type:'bytes'}, tuple/list → array, dict/set/complex/code → {type}.
 */
export function readMarshal(buf, layoutName = null, { maxObjects = 2000000, maxDepth = 200 } = {}) {
  let pos = 0, count = 0;
  const refs = [], interned = [];
  const layout = layoutName ? CODE_LAYOUTS[layoutName] : null;
  const need = n => { if (!(n >= 0) || pos + n > buf.length) throw new Bad(`marshal data ends early at offset ${pos} (need ${n} bytes)`); };
  const u8 = () => { need(1); return buf[pos++]; };
  const i32 = () => { need(4); pos += 4; return buf.readInt32LE(pos - 4); };
  const size = () => { const n = i32(); if (n < 0 || n > buf.length - pos) throw new Bad(`implausible length ${n} at offset ${pos - 4}`); return n; };
  const bytes = n => { need(n); pos += n; return buf.subarray(pos - n, pos); };
  const list = (n, depth) => { const out = []; for (let i = 0; i < n; i++) { const v = object(depth + 1); if (v === NULL) throw new Bad(`NULL inside a container at offset ${pos - 1}`); out.push(v); } return out; };

  function object(depth) {
    if (depth > maxDepth) throw new Bad(`objects nested deeper than ${maxDepth}`);
    if (++count > maxObjects) throw new Bad(`more than ${maxObjects} objects`);
    const at = pos, byte = u8();
    const type = String.fromCharCode(byte & 0x7f);
    // Singletons and references never enter the refs table.
    switch (type) {
      case '0': return NULL;
      case 'N': return null;
      case 'F': return false;
      case 'T': return true;
      case 'S': return { type: 'StopIteration' };
      case '.': return { type: 'Ellipsis' };
      case 'r': { // TYPE_REF: index into the table of objects that were written with FLAG_REF
        const n = i32();
        if (n < 0 || n >= refs.length) throw new Bad(`reference ${n} outside the refs table (${refs.length}) at offset ${at}`);
        return refs[n] === undefined ? { type: 'ref', index: n } : refs[n];
      }
      case 'R': { // Python 2 TYPE_STRINGREF: index into the interned-string list
        const n = i32();
        if (n < 0 || n >= interned.length) throw new Bad(`string reference ${n} outside the interned list at offset ${at}`);
        return interned[n];
      }
    }
    // FLAG_REF (0x80): the object takes the next refs slot before its children are read.
    const slot = byte & 0x80 ? refs.push(undefined) - 1 : -1;
    const value = body(type, at, depth);
    if (slot >= 0) refs[slot] = value;
    return value;
  }

  function body(type, at, depth) {
    switch (type) {
      case 'i': return i32();
      case 'I': { need(8); pos += 8; const v = buf.readBigInt64LE(pos - 8); return v >= -9007199254740991n && v <= 9007199254740991n ? Number(v) : v; }
      case 'l': { // long: signed digit count, then 15-bit digits (u16 each), least significant first
        const n = i32(), digits = Math.abs(n);
        need(digits * 2);
        let v = 0n;
        for (let i = digits - 1; i >= 0; i--) v = (v << 15n) | BigInt(buf.readUInt16LE(pos + i * 2));
        pos += digits * 2;
        if (n < 0) v = -v;
        return v >= -9007199254740991n && v <= 9007199254740991n ? Number(v) : v;
      }
      case 'g': { need(8); pos += 8; return buf.readDoubleLE(pos - 8); }
      case 'f': return Number(bytes(u8()).toString('latin1'));
      case 'y': { need(16); pos += 16; return { type: 'complex', real: buf.readDoubleLE(pos - 16), imag: buf.readDoubleLE(pos - 8) }; }
      case 'x': { const real = Number(bytes(u8()).toString('latin1')); return { type: 'complex', real, imag: Number(bytes(u8()).toString('latin1')) }; }
      case 's': return { type: 'bytes', data: bytes(size()) };
      case 't': { const v = { type: 'bytes', data: bytes(size()) }; interned.push(v); return v; } // Python 2 interned str
      case 'u': case 'A': case 'a': return bytes(size()).toString('utf8'); // unicode (UTF-8) and ascii, 32-bit length
      case 'z': case 'Z': return bytes(u8()).toString('latin1');           // short ascii, 1-byte length
      case '(': case '[': return list(size(), depth);
      case ')': return list(u8(), depth);                                  // small tuple, 1-byte count
      case '<': case '>': return { type: type === '<' ? 'set' : 'frozenset', items: list(size(), depth) };
      case ':': return { type: 'slice', items: list(3, depth) };           // marshal version 5 (Python 3.14)
      case '{': { // dict: key, value pairs until a NULL key
        const entries = [];
        for (;;) { const k = object(depth + 1); if (k === NULL) break; const v = object(depth + 1); if (v === NULL) throw new Bad(`dict value missing at offset ${pos}`); entries.push([k, v]); }
        return { type: 'dict', entries };
      }
      case 'c': {
        if (!layout) throw new Bad(`code object at offset ${at} but no code layout was chosen`);
        const code = { type: 'code', offset: at };
        for (const [kind, name] of layout) {
          if (kind === 'i') code[name] = i32();
          else { const v = object(depth + 1); if (v === NULL) throw new Bad(`code field ${name} is NULL at offset ${pos - 1}`); code[name] = v; }
        }
        return code;
      }
      default: throw new Bad(`unknown marshal type 0x${(type.charCodeAt(0)).toString(16)} at offset ${at}`);
    }
  }
  const value = object(0);
  if (value === NULL) throw new Bad('top-level NULL object');
  return { value, end: pos };
}

const plausibleCode = c => isCode(c) && asText(c.filename) !== null && asText(c.name) !== null && Array.isArray(c.consts) && Array.isArray(c.names) && c.firstlineno >= 0 && c.argcount >= 0 && c.argcount < 65536;

/** Read a top-level code object. With a known version one layout is used; without, each layout is tried in turn. */
function readCodeObject(buf, version) {
  const known = layoutForVersion(version);
  const candidates = known ? [known] : ['3.11+', '3.8-3.10', '3.0-3.7', '2.x'];
  let firstError = null;
  for (const layout of candidates) {
    try {
      const { value, end } = readMarshal(buf, layout);
      if (!plausibleCode(value)) throw new Bad(isCode(value) ? 'the fields do not form a code object (wrong layout for this version)' : 'the top-level object is not a code object');
      if (!known && end !== buf.length) throw new Bad('bytes left over after the code object');
      return { code: value, layout, layoutSource: known ? `Python ${version}` : 'probed (no version known): the first layout that parsed the whole object', trailing: buf.length - end };
    } catch (e) { if (!(e instanceof Bad)) throw e; firstError ??= e; }
  }
  throw new RPError('BAD_FORMAT', `Could not read the marshalled code object${version ? ` as Python ${version}` : ''}: ${firstError.message}. If this is an obfuscated or encrypted build (PyArmor, a custom loader), the code is not plain marshal data.`);
}

/** Every code object in the tree, parents first, with a path made of names. */
function walkCode(root) {
  const out = [];
  const seen = new Set();
  const scanned = new Set(); // marshal back-references share containers: walk each one once, not once per path to it
  (function visit(code, parentPath, depth) {
    if (seen.has(code) || out.length >= 100000 || depth > 100) return;
    seen.add(code);
    const name = asText(code.name) ?? '?';
    const pathName = parentPath ? `${parentPath}/${name}` : name;
    out.push({ code, path: pathName, depth });
    (function scan(v, d) {
      if (d > 8) return;
      if (isCode(v)) { visit(v, pathName, depth + 1); return; }
      const items = Array.isArray(v) ? v : v && typeof v === 'object' && Array.isArray(v.items) ? v.items : null;
      if (!items || scanned.has(items)) return;
      scanned.add(items);
      for (const x of items) scan(x, d + 1);
    })(code.consts, 0);
  })(root, '', 0);
  return out;
}

function showConstant(v, depth = 0) {
  if (v === null || typeof v === 'boolean' || typeof v === 'number') return v;
  if (typeof v === 'bigint') return `${v}`;
  if (typeof v === 'string') return showText(v);
  if (isBytes(v)) return `bytes(${v.data.length}) ${v.data.subarray(0, 24).toString('hex')}${v.data.length > 24 ? '…' : ''}`;
  if (isCode(v)) return `<code ${showText(asText(v.name) ?? '?')}>`;
  if (Array.isArray(v)) return depth >= 2 ? `(${v.length} items)` : v.length > 8 ? [...v.slice(0, 8).map(x => showConstant(x, depth + 1)), `… (+${v.length - 8})`] : v.map(x => showConstant(x, depth + 1));
  if (v?.type === 'complex') return `${v.real}+${v.imag}j`;
  if (v?.type === 'dict') return `{dict of ${v.entries.length}}`;
  if (Array.isArray(v?.items)) return `${v.type}(${v.items.length} items)`;
  return v?.type ? `<${v.type}>` : null;
}
const textList = v => (Array.isArray(v) ? v.map(asText).filter(s => s !== null) : []);

function describeCode({ code, path: where, depth }, { constants = 12 } = {}) {
  const consts = Array.isArray(code.consts) ? code.consts : [];
  const names = textList(code.names), varnames = textList(code.varnames);
  return {
    path: where, depth, offset: code.offset,
    name: showText(asText(code.name) ?? '?'),
    ...(code.qualname !== undefined ? { qualname: showText(asText(code.qualname) ?? '?') } : {}),
    argcount: code.argcount, ...(code.posonlyargcount ? { posonlyargcount: code.posonlyargcount } : {}), ...(code.kwonlyargcount ? { kwonlyargcount: code.kwonlyargcount } : {}),
    firstLine: code.firstlineno, flags: code.flags, codeBytes: isBytes(code.code) ? code.code.data.length : 0,
    names: names.slice(0, 40).map(showText), ...(names.length > 40 ? { namesTotal: names.length } : {}),
    varnames: varnames.slice(0, 40).map(showText), ...(varnames.length > 40 ? { varnamesTotal: varnames.length } : {}),
    constants: consts.slice(0, constants).map(v => showConstant(v)), ...(consts.length > constants ? { constantsTotal: consts.length } : {}),
  };
}

/** Collect string constants from a constants value (tuples and frozensets included, code objects excluded). `seen` holds the containers already walked. */
function stringsOf(v, out, seen, depth = 0) {
  if (depth > 6) return;
  if (typeof v === 'string') { out.push(v); return; }
  const items = Array.isArray(v) ? v : v && typeof v === 'object' && !isCode(v) && Array.isArray(v.items) ? v.items : null;
  if (!items || seen.has(items)) return;
  seen.add(items);
  for (const x of items) stringsOf(x, out, seen, depth + 1);
}

// ------------------------------------------------------------------------------------------------ .pyc
function readPycHeader(buf) {
  const magicNumber = buf.readUInt16LE(0);
  const { version, exact } = versionOfMagic(magicNumber);
  const magic = { number: magicNumber, hex: buf.subarray(0, 4).toString('hex') };
  if (!version) return { magic, version: null, headerSize: null, header: { note: 'unknown magic number: the Python version and the header length are not known' } };
  const headerSize = pycHeaderSize(version);
  if (buf.length < headerSize) throw new RPError('BAD_FORMAT', `The file ends inside the ${headerSize}-byte .pyc header (Python ${version}).`);
  const header = { size: headerSize };
  const stamp = at => { const t = buf.readUInt32LE(at); header.mtime = t; if (t) header.mtimeIso = new Date(t * 1000).toISOString(); };
  if (headerSize === 16) {
    // flags bit 0: hash-based pyc (8-byte source hash instead of mtime + size); bit 1: check_source
    const flags = buf.readUInt32LE(4);
    header.flags = flags; header.hashBased = (flags & 1) === 1;
    if (header.hashBased) { header.checkSource = (flags & 2) === 2; header.sourceHash = buf.subarray(8, 16).toString('hex'); } else { stamp(8); header.sourceSize = buf.readUInt32LE(12); }
  } else { stamp(4); if (headerSize === 12) header.sourceSize = buf.readUInt32LE(8); }
  return { magic, version, versionExact: exact, headerSize, header };
}

/** Code object from the bytes of a .pyc (with header) or a bare marshalled code object. */
function loadCode(buf, versionHint) {
  if (buf.length < 2) throw new RPError('BAD_FORMAT', 'Too short to be a .pyc or a marshalled code object.');
  if (looksLikePycMagic(buf)) {
    const h = readPycHeader(buf);
    if (h.version) return { kind: 'pyc', ...h, ...readCodeObject(buf.subarray(h.headerSize), h.version) };
    // Unknown magic: the header is 16 bytes on every release since 3.7, so try that, then the older sizes.
    for (const skip of [16, 12, 8]) {
      if (buf.length <= skip || (buf[skip] & 0x7f) !== 0x63) continue;
      try { return { kind: 'pyc', ...h, headerSize: skip, ...readCodeObject(buf.subarray(skip), null) }; } catch (e) { if (e.code !== 'BAD_FORMAT') throw e; }
    }
    throw new RPError('BAD_FORMAT', `Unknown .pyc magic number ${h.magic.number} (bytes ${h.magic.hex}) and no code layout fits; this Python version is not supported.`);
  }
  if ((buf[0] & 0x7f) !== 0x63) throw new RPError('BAD_FORMAT', 'Not a .pyc (no magic ending in \\r\\n) and not a marshalled code object (first byte is not "c").');
  return { kind: 'code-object', version: versionHint ?? null, ...readCodeObject(buf, versionHint) };
}

function codeFacts(loaded) {
  const nodes = walkCode(loaded.code);
  const filename = asText(loaded.code.filename);
  const names = new Set(), strings = [], seenText = new Set(), definitions = [], walked = new Set();
  for (const n of nodes) {
    for (const name of textList(n.code.names)) names.add(name);
    const found = [];
    stringsOf(n.code.consts, found, walked);
    for (const s of found) if (s && !seenText.has(s)) { seenText.add(s); strings.push({ text: s, in: n.path, offset: n.code.offset }); }
    if (n.depth > 0) definitions.push({ name: asText(n.code.qualname) ?? n.path.split('/').slice(1).join('.'), firstLine: n.code.firstlineno, offset: n.code.offset });
  }
  return { nodes, filename, names: [...names], strings, definitions };
}

function inspectCode(loaded, { limit, offset, matches }) {
  const f = codeFacts(loaded);
  const moduleName = f.filename ? path.posix.basename(f.filename.replace(/\\/g, '/')).replace(/\.pyw?$/, '') : null;
  return {
    kind: loaded.kind,
    pythonVersion: loaded.version ?? 'unknown version',
    ...(loaded.magic ? { magic: loaded.magic, ...(loaded.versionExact === false ? { versionNote: 'magic number is inside the block CPython reserves for this release, not its final-release value' } : {}), header: loaded.header } : {}),
    codeLayout: loaded.layout, codeLayoutChosenBy: loaded.layoutSource,
    module: { name: moduleName ? showText(moduleName) : null, filename: f.filename === null ? null : showText(f.filename), firstLine: loaded.code.firstlineno },
    counts: { codeObjects: f.nodes.length, names: f.names.length, strings: f.strings.length, definitions: f.definitions.length },
    names: page(f.names.filter(matches).map(showText), offset, limit),
    definitions: page(f.definitions.filter(d => matches(d.name)).map(d => ({ ...d, name: showText(d.name) })), offset, limit),
    strings: page(f.strings.filter(s => matches(s.text)).map(s => ({ text: showText(s.text), in: s.in, offset: s.offset })), offset, limit),
    note: 'filename is the path the module was compiled from (it often shows the author\'s folder). names are every global, attribute and imported name the code uses; imports are not split out because that needs the opcode table.',
  };
}

function codeTree(loaded, { limit, offset, matches }) {
  const nodes = walkCode(loaded.code).filter(n => matches(n.path));
  return {
    kind: loaded.kind, pythonVersion: loaded.version ?? 'unknown version',
    codeLayout: loaded.layout, codeLayoutChosenBy: loaded.layoutSource,
    filename: asText(loaded.code.filename) === null ? null : showText(asText(loaded.code.filename)),
    codeObjects: page(nodes.map(n => describeCode(n)), offset, limit),
    disassembly: 'not provided: opcode numbers change with every Python release and this reader does not carry per-version opcode tables',
  };
}

// ------------------------------------------------------------------------------------------------ PyInstaller
const COOKIE_MAGIC = Buffer.from('MEI\x0c\x0b\x0a\x0b\x0e', 'latin1');
const TYPE_NAMES = { s: 'script', m: 'module', M: 'package', z: 'pyz', b: 'binary', x: 'data', d: 'dependency', o: 'option', Z: 'zipfile', l: 'splash', n: 'symlink' };

async function findCookie(abs, size) {
  // The cookie closes the archive; a code signature or ELF section table may follow it, so look further back too.
  for (const span of [64 * 1024, 8 * MiB]) {
    const start = Math.max(0, size - span);
    const tail = await readAt(abs, start, size - start);
    const i = tail.lastIndexOf(COOKIE_MAGIC);
    if (i >= 0) return start + i;
    if (start === 0) break;
  }
  return -1;
}

async function readCArchive(abs, size, cookieAt) {
  const raw = await readAt(abs, cookieAt, 88);
  if (raw.length < 24) throw new RPError('BAD_FORMAT', 'The PyInstaller cookie is cut off (fewer than 24 bytes after the magic).');
  // Big-endian. 2.0: magic, archive length, TOC offset, TOC length, python version (24 bytes).
  // 2.1+: the same plus a 64-byte Python library name (88 bytes).
  const length = raw.readUInt32BE(8), tocOffset = raw.readUInt32BE(12), tocLength = raw.readInt32BE(16), pyvers = raw.readInt32BE(20);
  const lib = raw.length >= 88 ? raw.subarray(24, 88) : null;
  const libText = lib ? lib.subarray(0, lib.indexOf(0) < 0 ? 64 : lib.indexOf(0)).toString('latin1') : '';
  const isNew = !!lib && /^[\x20-\x7e]+$/.test(libText) && lib.subarray(libText.length).every(b => b === 0);
  const cookieSize = isNew ? 88 : 24;
  const start = cookieAt + cookieSize - length;
  if (start < 0 || tocLength < 0 || tocLength > MAX_TOC || tocOffset + tocLength > length) {
    throw new RPError('BAD_FORMAT', `PyInstaller cookie found at offset ${cookieAt} but its numbers do not fit the file (archive length ${length}, TOC offset ${tocOffset}, TOC length ${tocLength}). The file is cut off or the archive was altered.`);
  }
  const toc = await readAt(abs, start + tocOffset, tocLength);
  const entries = [], warnings = [];
  if (toc.length < tocLength) warnings.push(`table of contents is cut off (${toc.length} of ${tocLength} bytes)`);
  let p = 0;
  while (p + 18 <= toc.length && entries.length < MAX_ENTRIES) {
    // entry length u32, position u32, compressed size u32, uncompressed size u32, compress flag u8, type char, name (NUL padded)
    const entryLength = toc.readUInt32BE(p);
    if (entryLength < 18 || p + entryLength > toc.length) { warnings.push(`TOC entry at offset ${start + tocOffset + p} has an impossible length ${entryLength}; stopped there`); break; }
    const nameRaw = toc.subarray(p + 18, p + entryLength);
    const nul = nameRaw.indexOf(0);
    entries.push({
      name: nameRaw.subarray(0, nul < 0 ? nameRaw.length : nul).toString('utf8'), type: String.fromCharCode(toc[p + 17]),
      position: toc.readUInt32BE(p + 4), compressedSize: toc.readUInt32BE(p + 8), size: toc.readUInt32BE(p + 12), compressed: toc[p + 16] !== 0,
    });
    p += entryLength;
  }
  for (const e of entries) e.offset = start + e.position;
  return { start, length, cookie: { offset: cookieAt, format: isNew ? '2.1+ (88 bytes)' : '2.0 (24 bytes)', ...(isNew ? { pythonLibrary: libText } : {}) }, pythonVersion: versionOfCookie(pyvers), pyvers, entries, warnings, trailingBytes: size - (cookieAt + cookieSize) };
}

function inflateCapped(raw, cap) {
  try { return zlib.inflateSync(raw, { maxOutputLength: Math.max(1, cap) }); } catch (e) {
    if (e.code === 'ERR_BUFFER_TOO_LARGE') throw new RPError('TOO_LARGE', `inflates past the ${cap}-byte cap`);
    throw new RPError('BAD_FORMAT', `does not zlib-inflate (${e.code ?? e.message})`);
  }
}

/** Bytes of one CArchive entry, inflated when its compress flag is set. */
async function readEntry(abs, size, e, cap = ENTRY_CAP) {
  if (e.offset + e.compressedSize > size) throw new RPError('BAD_FORMAT', 'lies outside the file');
  if (e.compressedSize > cap || e.size > cap) throw new RPError('TOO_LARGE', `is larger than the ${cap}-byte per-entry cap`);
  const raw = await readAt(abs, e.offset, e.compressedSize);
  // The TOC states the inflated size, so anything that grows past it is a bomb or a lie.
  return e.compressed ? inflateCapped(raw, e.size) : raw;
}

/** PYZ: "PYZ\0", the 4-byte pyc magic, big-endian TOC position, then zlib-compressed marshalled modules. */
async function readPyz(abs, size, pyzOffset, pyzLength) {
  const head = await readAt(abs, pyzOffset, 12);
  if (head.length < 12 || head.toString('latin1', 0, 4) !== 'PYZ\0') throw new RPError('BAD_FORMAT', 'no "PYZ\\0" magic');
  const tocAt = head.readUInt32BE(8);
  const tocLength = pyzLength - tocAt;
  if (tocAt < 12 || tocLength <= 0 || tocLength > MAX_TOC || pyzOffset + pyzLength > size) throw new RPError('BAD_FORMAT', `TOC position ${tocAt} does not fit the ${pyzLength}-byte archive`);
  const magicNumber = head.readUInt16LE(4);
  let toc;
  try { toc = readMarshal(await readAt(abs, pyzOffset + tocAt, tocLength)).value; } catch (e) { if (!(e instanceof Bad)) throw e; throw new RPError('BAD_FORMAT', `TOC is not marshal data: ${e.message}`); }
  // A list of (name, (typecode, position, length)); very old builds wrote a dict with the same values.
  const pairs = Array.isArray(toc) ? toc : toc?.type === 'dict' ? toc.entries : null;
  if (!pairs) throw new RPError('BAD_FORMAT', 'TOC is neither a list nor a dict');
  const modules = [];
  for (const pair of pairs.slice(0, MAX_ENTRIES)) {
    const name = Array.isArray(pair) ? asText(pair[0]) : null, info = Array.isArray(pair) ? pair[1] : null;
    if (name === null || !Array.isArray(info) || info.length < 3 || !info.slice(0, 3).every(Number.isInteger)) continue;
    // typecode: 0 module, 1 package, 2 data, 3 namespace package
    modules.push({ name, typecode: info[0], isPackage: info[0] === 1 || info[0] === 3, offset: pyzOffset + info[1], length: info[2] });
  }
  return { offset: pyzOffset, length: pyzLength, pycMagic: { number: magicNumber, hex: head.subarray(4, 8).toString('hex') }, pythonVersion: versionOfMagic(magicNumber).version, modules };
}

async function readPyzModule(abs, size, m, cap = ENTRY_CAP) {
  if (m.length < 0 || m.offset < 0 || m.offset + m.length > size) throw new RPError('BAD_FORMAT', 'lies outside the file');
  if (m.length > cap) throw new RPError('TOO_LARGE', `is larger than the ${cap}-byte per-entry cap`);
  return inflateCapped(await readAt(abs, m.offset, m.length), cap);
}

// Small lists for sorting top-level names: enough to keep the standard library and common packages out of "first-party".
const STDLIB = new Set(('__future__ _aix_support _collections_abc _colorize _compat_pickle _compression _markupbase _opcode_metadata _osx_support _py_abc _pydatetime _pydecimal _pyio _pylong _sitebuiltins _strptime _sysconfigdata _threading_local _weakrefset abc aifc argparse ast asynchat asyncio asyncore base64 bdb bisect bz2 calendar cgi cgitb chunk cmd code codecs codeop collections colorsys compileall concurrent configparser contextlib contextvars copy copyreg crypt csv ctypes curses dataclasses datetime dbm decimal difflib dis distutils doctest email encodings enum filecmp fileinput fnmatch fractions ftplib functools genericpath getopt getpass gettext glob graphlib gzip hashlib heapq hmac html http imaplib imghdr imp importlib inspect io ipaddress json keyword lib2to3 linecache locale logging lzma mailbox mailcap mimetypes modulefinder multiprocessing netrc nntplib ntpath nturl2path numbers opcode operator optparse os pathlib pdb pickle pickletools pipes pkgutil platform plistlib poplib posixpath pprint profile pstats pty py_compile pyclbr pydoc pydoc_data queue quopri random re reprlib rlcompleter runpy sched secrets selectors shelve shlex shutil signal site smtpd smtplib sndhdr socket socketserver sqlite3 sre_compile sre_constants sre_parse ssl stat statistics string stringprep struct subprocess sunau symtable sysconfig tabnanny tarfile telnetlib tempfile textwrap this threading timeit tkinter token tokenize tomllib trace traceback tracemalloc tty turtle types typing unittest urllib uu uuid venv warnings wave weakref webbrowser wsgiref xdrlib xml xmlrpc zipapp zipfile zipimport zoneinfo').split(' '));
const THIRD_PARTY = new Set(('numpy scipy pandas matplotlib requests urllib3 certifi charset_normalizer chardet idna PyQt5 PyQt6 PySide2 PySide6 sip shiboken2 shiboken6 wx kivy pygame pyglet arcade panda3d OpenGL PIL cv2 torch tensorflow keras sklearn skimage yaml toml lxml bs4 jinja2 markupsafe flask django fastapi starlette uvicorn aiohttp websockets websocket httpx httpcore h11 anyio sniffio trio twisted tornado gevent greenlet zmq serial usb psutil win32com win32api win32con pythoncom pywintypes pywin32_system32 cryptography Crypto Cryptodome nacl bcrypt paramiko OpenSSL jwt rsa pyasn1 cffi pycparser six attr attrs pydantic pydantic_core typing_extensions dateutil pytz tzdata packaging setuptools pkg_resources distutils_hack wheel pip importlib_metadata importlib_resources zipp platformdirs appdirs click colorama rich tqdm termcolor prompt_toolkit pygments docutils sqlalchemy pymysql psycopg2 pymongo redis boto3 botocore s3transfer google grpc protobuf discord telegram selenium playwright pyautogui pynput keyboard mouse pyperclip mss numba llvmlite sympy networkx openpyxl xlrd xlsxwriter docx reportlab fitz pypdf PyPDF2 simplejson ujson orjson msgpack lz4 zstandard brotli sounddevice soundfile pyaudio pydub mutagen imageio moderngl glfw sdl2 pymunk Box2D esper steam steamworks renpy tcod cocos ursina customtkinter ttkbootstrap dearpygui pystray plyer').split(' '));
const topLevel = name => name.split('.')[0] || name;
function originOf(top) {
  if (/^(pyimod\d|pyi_|_pyi_|pyiboot|PyInstaller$|_pyinstaller)/.test(top)) return 'pyinstaller';
  if (STDLIB.has(top)) return 'stdlib';
  if (THIRD_PARTY.has(top)) return 'thirdParty';
  return 'firstParty';
}
const scriptRole = name => (/^pyiboot\d/.test(name) ? 'bootstrap' : /^pyi_rth_/.test(name) ? 'runtime-hook' : 'entry');

async function loadArchive(abs, size, cookieAt) {
  const arc = await readCArchive(abs, size, cookieAt);
  const pyzList = [];
  for (const e of arc.entries.filter(x => x.type === 'z')) {
    try { pyzList.push({ entry: e, ...(await readPyz(abs, size, e.offset, e.compressedSize)) }); } catch (err) {
      if (!(err instanceof RPError)) throw err;
      arc.warnings.push(`PYZ ${e.name} at offset ${e.offset}: ${err.message}`);
    }
  }
  const version = arc.pythonVersion ?? pyzList.find(p => p.pythonVersion)?.pythonVersion ?? null;
  // Encrypted builds (PyInstaller < 6 with --key) ship the key module and their PYZ entries are not zlib streams.
  const keyModule = arc.entries.some(e => /^pyimod00_crypto_key/.test(e.name)) || pyzList.some(p => p.modules.some(m => m.name === 'pyimod00_crypto_key'));
  let failedInflate = 0, probed = 0;
  for (const p of pyzList) {
    for (const m of p.modules.filter(x => x.typecode <= 1 && x.length > 0).slice(0, 3)) {
      probed++;
      try { await readPyzModule(abs, size, m, 16 * MiB); } catch (err) { if (!(err instanceof RPError)) throw err; if (err.code === 'BAD_FORMAT') failedInflate++; }
    }
  }
  const encrypted = keyModule || (probed > 0 && failedInflate === probed);
  return { ...arc, pyzList, version, encrypted, encryptionEvidence: [...(keyModule ? ['pyimod00_crypto_key is present'] : []), ...(failedInflate ? [`${failedInflate} of ${probed} sampled PYZ modules do not zlib-inflate`] : [])] };
}

function inspectArchive(arc, { limit, offset, matches }) {
  const byType = {};
  for (const e of arc.entries) { const t = TYPE_NAMES[e.type] ?? `type ${JSON.stringify(e.type)}`; byType[t] = (byType[t] ?? 0) + 1; }
  const modules = arc.pyzList.flatMap(p => p.modules.map(m => ({ ...m, pyz: p.entry.name })));
  const tops = new Map();
  for (const name of [...modules.map(m => m.name), ...arc.entries.filter(e => e.type === 'm' || e.type === 'M').map(e => e.name)]) { const t = topLevel(name); tops.set(t, (tops.get(t) ?? 0) + 1); }
  const groups = { firstParty: [], thirdParty: [], stdlib: [], pyinstaller: [] };
  for (const [name, count] of tops) groups[originOf(name)].push({ name: showText(name), modules: count });
  for (const g of Object.values(groups)) g.sort((a, b) => b.modules - a.modules || (a.name < b.name ? -1 : 1));
  const scripts = arc.entries.filter(e => e.type === 's').map(e => ({ name: showText(e.name), role: scriptRole(e.name), offset: e.offset, size: e.size }));
  return {
    kind: 'pyinstaller',
    pythonVersion: arc.version ?? 'unknown version',
    encrypted: arc.encrypted, ...(arc.encrypted ? { encryptionEvidence: arc.encryptionEvidence, encryptionNote: 'The PYZ modules are encrypted; this tool lists them but never decrypts.' } : {}),
    archive: { offset: arc.start, length: arc.length, cookie: arc.cookie, ...(arc.trailingBytes > 0 ? { bytesAfterCookie: arc.trailingBytes } : {}) },
    counts: { entries: arc.entries.length, byType, pyzArchives: arc.pyzList.length, pyzModules: modules.length },
    entryScripts: scripts.filter(s => s.role === 'entry').slice(0, 20),
    otherScripts: scripts.filter(s => s.role !== 'entry').length,
    pyz: arc.pyzList.map(p => ({ name: showText(p.entry.name), offset: p.offset, length: p.length, modules: p.modules.length, pycMagic: p.pycMagic, pythonVersion: p.pythonVersion ?? 'unknown version' })),
    packages: {
      firstParty: groups.firstParty.slice(0, 40), ...(groups.firstParty.length > 40 ? { firstPartyTotal: groups.firstParty.length } : {}),
      thirdParty: groups.thirdParty.slice(0, 40).map(g => g.name), stdlib: groups.stdlib.length, pyinstaller: groups.pyinstaller.length,
      note: 'first-party = not in the built-in lists of standard-library and well-known third-party names; less common libraries land here too.',
    },
    entries: page(arc.entries.filter(e => matches(e.name)).map(e => ({ name: showText(e.name), type: TYPE_NAMES[e.type] ?? e.type, offset: e.offset, size: e.size, compressedSize: e.compressedSize })), offset, limit),
    modules: page(modules.filter(m => matches(m.name)).map(m => ({ name: showText(m.name), package: m.isPackage, pyz: m.pyz, offset: m.offset, compressedSize: m.length })), offset, limit),
  };
}

/** Bytes of one named entry as a code blob: a CArchive script/module first, then a PYZ module. */
async function entryCode(abs, size, arc, entry) {
  const e = arc.entries.find(x => x.name === entry && 'smM'.includes(x.type)) ?? arc.entries.find(x => x.name === entry);
  if (e) {
    if (!'smM'.includes(e.type)) throw new RPError('INVALID_ARGUMENT', `${entry} is a ${TYPE_NAMES[e.type] ?? e.type} entry, not Python code. Use action "extract" to write it out.`);
    try { return { data: await readEntry(abs, size, e, 64 * MiB), from: `archive entry at offset ${e.offset}` }; } catch (err) { if (!(err instanceof RPError)) throw err; throw new RPError(err.code, `Entry ${entry} ${err.message}.`); }
  }
  for (const p of arc.pyzList) {
    const m = p.modules.find(x => x.name === entry);
    if (!m) continue;
    if (arc.encrypted) throw new RPError('BAD_FORMAT', `${entry} is in an encrypted PYZ (${arc.encryptionEvidence.join('; ')}). This tool does not decrypt; only the module list is available.`);
    try { return { data: await readPyzModule(abs, size, m, 64 * MiB), from: `PYZ ${p.entry.name} module at offset ${m.offset}`, version: p.pythonVersion }; } catch (err) { if (!(err instanceof RPError)) throw err; throw new RPError(err.code, `Module ${entry} ${err.message}.`); }
  }
  throw new RPError('NOT_FOUND', `No entry or PYZ module named "${entry}". Run action "inspect" with match to see the names.`);
}

function pycHeaderFor(version, pyzMagicHex) {
  const number = FINAL_MAGIC[version];
  const magic = pyzMagicHex ? Buffer.from(pyzMagicHex, 'hex') : number ? Buffer.from([number & 0xff, number >> 8, 0x0d, 0x0a]) : null;
  const total = pycHeaderSize(version);
  return magic && total ? Buffer.concat([magic, Buffer.alloc(total - 4)]) : null;
}

async function extractArchive(abs, size, arc, { out, matches, limit }) {
  const root = out ? path.resolve(out) : await workspaceDir('python', extractionName(abs, sha256(`${abs}:${size}`)));
  await fs.mkdir(root, { recursive: true });
  const written = [], skipped = [];
  let total = 0;
  const pyzMagic = arc.pyzList[0]?.pycMagic.hex;
  const save = async (rel, data, info) => {
    if (total + data.length > TOTAL_CAP) { skipped.push({ name: info.name, reason: `total output cap of ${TOTAL_CAP} bytes reached` }); return; }
    let target;
    try { target = safeJoin(root, rel); } catch (e) { if (e.code !== 'UNSAFE_PATH') throw e; skipped.push({ name: info.name, reason: 'unsafe path' }); return; }
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, data);
    total += data.length;
    written.push({ ...info, path: rel, size: data.length });
  };
  const note = (name, err) => { if (!(err instanceof RPError)) throw err; skipped.push({ name, reason: err.message }); };
  for (const e of arc.entries) {
    if (!matches(e.name) || e.type === 'o' || e.type === 'd' || e.type === 'n') continue;
    let data;
    try { data = await readEntry(abs, size, e); } catch (err) { note(e.name, err); continue; }
    let rel = e.name;
    if ('smM'.includes(e.type)) {
      // Since PyInstaller 5.3 code entries are bare marshal data; older ones carry the .pyc header already.
      const header = looksLikePycMagic(data) ? Buffer.alloc(0) : (data[0] & 0x7f) === 0x63 ? pycHeaderFor(arc.version, pyzMagic) : null;
      if (header) { data = Buffer.concat([header, data]); rel += '.pyc'; }
    }
    await save(rel, data, { name: e.name, type: TYPE_NAMES[e.type] ?? e.type, offset: e.offset });
  }
  for (const p of arc.pyzList) {
    const header = pycHeaderFor(p.pythonVersion ?? arc.version, p.pycMagic.hex);
    for (const m of p.modules) {
      if (!matches(m.name)) continue;
      const base = `${p.entry.name}_extracted/${m.name.split('.').join('/')}${m.isPackage ? '/__init__' : ''}`;
      const info = { name: m.name, type: m.typecode === 2 ? 'pyz-data' : 'pyz-module', offset: m.offset };
      if (m.typecode === 3) continue; // namespace package: no code stored
      if (arc.encrypted) {
        if (m.offset + m.length > size || m.length > ENTRY_CAP || m.length < 0) { skipped.push({ name: m.name, reason: 'lies outside the file' }); continue; }
        await save(`${base}.pyc.encrypted`, await readAt(abs, m.offset, m.length), { ...info, encrypted: true });
        continue;
      }
      let data;
      try { data = await readPyzModule(abs, size, m); } catch (err) { note(m.name, err); continue; }
      if (m.typecode === 2 || !header) await save(m.typecode === 2 ? base : `${base}.marshal`, data, info);
      else await save(`${base}.pyc`, Buffer.concat([header, data]), info);
    }
  }
  await fs.writeFile(path.join(root, 'manifest.json'), JSON.stringify({ source: abs, pythonVersion: arc.version, encrypted: arc.encrypted, files: written, skipped }, null, 2) + '\n');
  return {
    kind: 'pyinstaller', pythonVersion: arc.version ?? 'unknown version', encrypted: arc.encrypted,
    out: root, manifest: path.join(root, 'manifest.json'),
    counts: { written: written.length, skipped: skipped.length, bytes: total },
    files: { total: written.length, shown: Math.min(limit, written.length), truncated: written.length > limit, items: written.slice(0, limit) },
    ...(skipped.length ? { skipped: skipped.slice(0, 50).map(s => ({ name: showText(s.name), reason: s.reason })), ...(skipped.length > 50 ? { skippedTotal: skipped.length } : {}) } : {}),
    ...(arc.encrypted ? { note: 'PYZ modules are encrypted and were written as-is with the suffix .pyc.encrypted; nothing was decrypted.' } : {}),
  };
}

// ------------------------------------------------------------------------------------------------ tool
const ACTIONS = ['inspect', 'extract', 'code'];

export async function pythonTool({ file, action = 'inspect', entry, match, limit, offset, out } = {}) {
  if (!file) throw new RPError('INVALID_ARGUMENT', 'file is required: a PyInstaller executable, a .pyc file or a marshalled code object.');
  if (!ACTIONS.includes(action)) throw new RPError('INVALID_ARGUMENT', `action must be one of: ${ACTIONS.join(', ')}.`);
  if (out !== undefined && (typeof out !== 'string' || !out.trim())) throw new RPError('INVALID_ARGUMENT', 'out must be a folder path.');
  const { abs, size } = await requireFile(file);
  const opts = { limit: clampLimit(limit), offset: clampOffset(offset), matches: compileMatcher(match), out };
  const head = await readAt(abs, 0, 16);
  const base = { file: abs, size };

  const isPyc = looksLikePycMagic(head) && (versionOfMagic(head.readUInt16LE(0)).version || (head.length > 12 && (head[12] & 0x7f) === 0x63) || path.extname(abs).toLowerCase() === '.pyc');
  if (!isPyc) {
    if (head.toString('latin1', 0, 4) === 'PYZ\0') {
      // A PYZ on its own (already extracted from an executable): list its modules.
      let pyz;
      try { pyz = await readPyz(abs, size, 0, size); } catch (e) { if (!(e instanceof RPError)) throw e; throw new RPError('BAD_FORMAT', `PYZ archive: ${e.message}.`); }
      if (action !== 'inspect') throw new RPError('INVALID_ARGUMENT', 'A bare PYZ is listed only; run "extract" or "code" on the executable it came from.');
      return { ...base, kind: 'pyz', pythonVersion: pyz.pythonVersion ?? 'unknown version', pycMagic: pyz.pycMagic, counts: { modules: pyz.modules.length },
        modules: page(pyz.modules.filter(m => opts.matches(m.name)).map(m => ({ name: showText(m.name), package: m.isPackage, offset: m.offset, compressedSize: m.length })), opts.offset, opts.limit),
        next: 'Run re_python on the executable this PYZ came from to extract modules as .pyc.' };
    }
    const cookieAt = await findCookie(abs, size);
    if (cookieAt >= 0) {
      const arc = await loadArchive(abs, size, cookieAt);
      const warn = arc.warnings.length ? { warnings: arc.warnings.slice(0, 20) } : {};
      if (action === 'inspect') {
        return { ...base, ...inspectArchive(arc, opts), ...warn,
          next: arc.encrypted ? 'The module list is what can be read; the PYZ is encrypted. action "code" still works on the entry scripts.' : 'Run re_python with action "code" and entry set to an entry script or module name to see its functions and constants, or action "extract" to write everything out as .pyc.' };
      }
      if (action === 'extract') return { ...base, ...(await extractArchive(abs, size, arc, opts)), ...warn, next: 'Give the .pyc files to a Python decompiler of your choice, or run re_python with action "code" on one of them for names and constants.' };
      if (typeof entry !== 'string' || !entry) throw new RPError('INVALID_ARGUMENT', 'action "code" on an archive needs entry: the name of a script or module (see action "inspect").');
      const blob = await entryCode(abs, size, arc, entry);
      const loaded = loadCode(blob.data, blob.version ?? arc.version);
      return { ...base, archive: 'pyinstaller', entry: showText(entry), from: blob.from, ...codeTree(loaded, opts), ...warn, next: 'Use match to narrow to one function or class; re_python action "extract" writes the module as a .pyc for a decompiler.' };
    }
  }
  if (!isPyc && (head.length < 1 || (head[0] & 0x7f) !== 0x63)) {
    throw new RPError('BAD_FORMAT', 'Not frozen Python this tool reads: no PyInstaller cookie near the end of the file, no .pyc magic and no marshalled code object. Run re_binary or re_scan to identify the file (cx_Freeze and Nuitka builds, and .zip/.egg bundles, need re_archive or re_binary instead).');
  }
  if (size > MAX_WHOLE) throw new RPError('TOO_LARGE', 'Files over 512 MiB are not read whole; a .pyc of that size is not plausible.');
  if (action === 'extract') throw new RPError('INVALID_ARGUMENT', 'action "extract" is for PyInstaller archives; a .pyc or code object has nothing to unpack. Use "inspect" or "code".');
  const loaded = loadCode(await fs.readFile(abs), null);
  const body = action === 'code' ? codeTree(loaded, opts) : inspectCode(loaded, opts);
  return { ...base, ...body, ...(loaded.trailing > 0 ? { warnings: [`${loaded.trailing} bytes follow the code object`] } : {}),
    next: action === 'code' ? 'Use match to narrow to one function or class, offset to page.' : 'Run re_python with action "code" for the tree of functions and classes with their names and constants.' };
}
