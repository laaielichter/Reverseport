// Archive and pack listing/extraction: Godot PCK (standalone or embedded in the game executable), ZIP
// (apk, jar, ipa, nupkg, docx…), tar / tar.gz (.unitypackage), Electron asar, Unity asset bundles and serialized
// .assets files (unity.mjs), Unreal paks and more game formats (gamearchives.mjs). Encrypted content is reported,
// never decrypted. Extraction writes only into
// the ReversePort workspace (or the chosen output folder) and refuses paths that would escape it.
import fs from 'node:fs/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { Transform, Readable } from 'node:stream';
import { RPError, readAt, requireFile, compileMatcher, sha256, MiB, decompress, decompressError, parsing, gunzipHead, nextFields } from './util.mjs';
import { identify } from './formats.mjs';
import { parsePE, parseELF } from './binary.mjs';
import { safeJoin, workspaceDir, extractionName } from './workspace.mjs';
import { readRpa, readGameMaker, readFmodBank, readFsb5, readWwiseBank, readUnrealPak, readQuakePak, readDoomWad, readSwf, readUnityWebData, readEmscriptenData, swfLzmaBody, inflateSwfBody, isUnityWebData } from './gamearchives.mjs';
import { readUnityBundle, readUnityAssets, looksLikeSerializedFile } from './unity.mjs';
import { parseAxml, manifestSummary, parseArsc, parsePlist, infoPlistSummary, nativeLibsFromEntries } from './mobile.mjs';

const MAX_ENTRIES = 2_000_000;

/** Sequential reader over a file region, buffered. */
class Reader {
  constructor(fh, pos) { this.fh = fh; this.pos = pos; this.buf = Buffer.alloc(0); this.bufPos = pos; }
  async need(n) {
    const have = this.bufPos + this.buf.length - this.pos;
    if (have >= n) return;
    const start = this.pos;
    const chunk = Buffer.alloc(Math.max(n, MiB));
    const { bytesRead } = await this.fh.read(chunk, 0, chunk.length, start);
    if (bytesRead < n) throw new RPError('BAD_FORMAT', 'Unexpected end of file while reading the directory');
    this.buf = chunk.subarray(0, bytesRead); this.bufPos = start;
  }
  async bytes(n) { await this.need(n); const o = this.pos - this.bufPos; this.pos += n; return this.buf.subarray(o, o + n); }
  async u32() { return (await this.bytes(4)).readUInt32LE(0); }
  async u64() { return Number((await this.bytes(8)).readBigUInt64LE(0)); }
}

// ---------------------------------------------------------------- Godot PCK
/** Where does the Godot pack start? Standalone .pck, appended to the executable, or a "pck" section. */
export async function locatePck(abs, size) {
  if ((await readAt(abs, 0, 4)).toString('latin1') === 'GDPC') return { start: 0, embedded: false };
  if (size > 16) {
    const tail = await readAt(abs, size - 12, 12);
    if (tail.toString('latin1', 8, 12) === 'GDPC') {
      const ds = Number(tail.readBigUInt64LE(0));
      const start = size - ds - 12;
      if (start >= 0 && (await readAt(abs, start, 4)).toString('latin1') === 'GDPC') return { start, embedded: true, via: 'appended' };
    }
  }
  const head = await readAt(abs, 0, Math.min(size, 64 * MiB));
  const kind = identify(head.subarray(0, 4096)).id;
  try {
    if (kind === 'pe') {
      const sec = parsePE(head).sections.find(s => s.name === 'pck');
      if (sec) return { start: sec.rawOffset, embedded: true, via: 'pe section' };
    }
    if (kind === 'elf') {
      const sec = parseELF(head).pckSection;
      if (sec) return { start: sec.offset, embedded: true, via: 'elf section' };
    }
  } catch { /* not an executable we can read */ }
  return null;
}

export async function readPck(abs, size) {
  const where = await locatePck(abs, size);
  if (!where) throw new RPError('NOT_A_PCK', 'No Godot pack (GDPC) found in this file.');
  const fh = await fs.open(abs, 'r');
  try {
    const r = new Reader(fh, where.start + 4);
    const version = await r.u32();
    const godot = `${await r.u32()}.${await r.u32()}.${await r.u32()}`;
    // Pack format 4 (Godot 4.5+) keeps the version 3 header and directory; it adds a 32-byte salt after the
    // directory offset when an encrypted directory belongs to a sparse bundle, and the per-file flag "delta"
    // (a patch against the same file in an earlier pack). See core/io/file_access_pack.cpp in Godot 4.7.
    if (version < 1 || version > 4) throw new RPError('UNSUPPORTED_VERSION', `Godot pack format version ${version} is not supported (1–4 are).`);
    let flags = 0, base = 0;
    if (version >= 2) {
      flags = await r.u32();
      base = await r.u64();
      if (version >= 3) { const dir = await r.u64(); r.pos = where.start + dir; r.buf = Buffer.alloc(0); }
      else await r.bytes(64);
    } else await r.bytes(64);
    // Offsets are relative to the file base; whether that base counts from the pack start or from the
    // start of the containing file changed between Godot versions, so both readings are checked.
    const bases = version === 1 ? [where.start, 0] : version >= 3 || flags & 2 ? [where.start + base] : [where.start + base, base];
    const sparse = !!(flags & 4);
    const info = { format: 'godot-pck', packVersion: version, godotVersion: godot, start: where.start, embedded: where.embedded, ...(where.via ? { embeddedVia: where.via } : {}), encryptedDirectory: !!(flags & 1), sparseBundle: sparse };
    if (flags & 1) return { ...info, entries: [], note: 'The file list is encrypted. ReversePort does not decrypt packs; use the project source or an unencrypted export.' };
    const count = await r.u32();
    if (count > MAX_ENTRIES) throw new RPError('BAD_FORMAT', `Implausible file count ${count}`);
    const raw = [];
    for (let i = 0; i < count; i++) {
      const len = await r.u32();
      if (len > 8192) throw new RPError('BAD_FORMAT', `Implausible path length ${len} at entry ${i}`);
      let p = (await r.bytes(len)).toString('utf8').replace(/\0+$/, '');
      if (!/^(res|user):\/\//.test(p)) p = `res://${p}`;
      const rel = await r.u64();
      const fsize = await r.u64();
      const md5 = (await r.bytes(16)).toString('hex');
      const eflags = version >= 2 ? await r.u32() : 0;
      raw.push({ path: p, rel, size: fsize, md5, eflags });
    }
    // A sparse bundle keeps every file as its own file next to the pack; the directory offsets are not file positions.
    const inPack = sparse ? [] : raw.filter(e => !(e.eflags & 2));
    const fileBase = [...new Set(bases)].find(b => inPack.every(e => b + e.rel + e.size <= size));
    if (fileBase === undefined) throw new RPError('BAD_FORMAT', 'Pack entries point outside the file (damaged or unsupported layout).');
    const entries = raw.map(e => ({
      path: e.path, offset: fileBase + e.rel, size: e.size, md5: e.md5,
      ...(e.eflags & 1 ? { encrypted: true } : {}),
      ...(e.eflags & 2 ? { removal: true, extractable: false, skipReason: 'removal marker: this pack deletes the file, it holds no data' } : {}),
      ...(e.eflags & 4 ? { delta: true, extractable: false, skipReason: 'delta patch against the same file in an earlier pack: not a whole file' } : {}),
      ...(sparse && !(e.eflags & 2) ? { extractable: false, skipReason: 'sparse bundle: the file is stored separately next to the pack, not inside it' } : {}),
    }));
    return { ...info, entries };
  } finally { await fh.close(); }
}

// ---------------------------------------------------------------- ZIP
export function readZip(abs, size) { return parsing('the ZIP directory', () => readZipRaw(abs, size)); }
async function readZipRaw(abs, size) {
  const tailLen = Math.min(size, 65557 + 20);
  const tail = await readAt(abs, size - tailLen, tailLen);
  const eocd = tail.lastIndexOf(Buffer.from([0x50, 0x4b, 5, 6]));
  if (eocd < 0) throw new RPError('BAD_FORMAT', 'ZIP end-of-central-directory not found');
  let count = tail.readUInt16LE(eocd + 10), cdSize = tail.readUInt32LE(eocd + 12), cdOff = tail.readUInt32LE(eocd + 16);
  const loc = eocd - 20;
  if (loc >= 0 && tail.readUInt32LE(loc) === 0x07064b50) { // ZIP64
    const z64 = Number(tail.readBigUInt64LE(loc + 8));
    const rec = await readAt(abs, z64, 56);
    if (rec.readUInt32LE(0) === 0x06064b50) { count = Number(rec.readBigUInt64LE(32)); cdSize = Number(rec.readBigUInt64LE(40)); cdOff = Number(rec.readBigUInt64LE(48)); }
  }
  if (count > MAX_ENTRIES || cdOff + cdSize > size) throw new RPError('BAD_FORMAT', 'ZIP central directory is damaged');
  const cd = await readAt(abs, cdOff, cdSize);
  const entries = [];
  for (let p = 0, i = 0; i < count && p + 46 <= cd.length; i++) {
    if (cd.readUInt32LE(p) !== 0x02014b50) throw new RPError('BAD_FORMAT', `Bad central directory entry ${i}`);
    const flags = cd.readUInt16LE(p + 8), method = cd.readUInt16LE(p + 10);
    let csize = cd.readUInt32LE(p + 20), usize = cd.readUInt32LE(p + 24);
    const nl = cd.readUInt16LE(p + 28), xl = cd.readUInt16LE(p + 30), cl = cd.readUInt16LE(p + 32);
    let local = cd.readUInt32LE(p + 42);
    const name = cd.toString(flags & 0x800 ? 'utf8' : 'latin1', p + 46, p + 46 + nl);
    let x = p + 46 + nl;
    const xend = x + xl;
    while (x + 4 <= xend) {
      const id = cd.readUInt16LE(x), len = cd.readUInt16LE(x + 2);
      if (id === 1) {
        let q = x + 4;
        if (usize === 0xffffffff) { usize = Number(cd.readBigUInt64LE(q)); q += 8; }
        if (csize === 0xffffffff) { csize = Number(cd.readBigUInt64LE(q)); q += 8; }
        if (local === 0xffffffff) { local = Number(cd.readBigUInt64LE(q)); }
      }
      x += 4 + len;
    }
    if (!name.endsWith('/')) entries.push({ path: name, size: usize, compressedSize: csize, method, crc32: cd.readUInt32LE(p + 16), localHeader: local, ...(flags & 1 ? { encrypted: true } : {}) });
    p = xend + cl;
  }
  return { format: 'zip', entries };
}

async function zipDataStart(abs, entry) {
  const h = await readAt(abs, entry.localHeader, 30);
  if (h.length < 30 || h.readUInt32LE(0) !== 0x04034b50) throw new RPError('BAD_FORMAT', `Bad local header for ${entry.path}`);
  return entry.localHeader + 30 + h.readUInt16LE(26) + h.readUInt16LE(28);
}

/** One zip entry in memory, for the small metadata files (manifest, resource table, Info.plist). */
export async function readZipEntry(abs, entry, maxBytes) {
  if (entry.encrypted) throw new RPError('BAD_FORMAT', `${entry.path} is encrypted`);
  if (![0, 8].includes(entry.method)) throw new RPError('BAD_FORMAT', `${entry.path} uses compression method ${entry.method}, which is not read`);
  if (entry.size > maxBytes || entry.compressedSize > maxBytes) throw new RPError('TOO_LARGE', `${entry.path} is ${entry.size} bytes, over the ${Math.round(maxBytes / MiB)} MiB that is read into memory`);
  const raw = await readAt(abs, await zipDataStart(abs, entry), entry.compressedSize);
  return entry.method === 8 ? decompress('inflateRaw', raw, { max: maxBytes, what: entry.path }) : raw;
}

const MANIFEST_XML_MAX = MiB;
/** apk → android summary, ipa → ios summary. A file that cannot be read is reported inside the block, never thrown. */
async function mobileInfo(arc, { manifest, resourceStrings }) {
  const out = {};
  const am = arc.entries.find(e => e.path === 'AndroidManifest.xml');
  if (am) {
    try {
      const buf = await readZipEntry(arc.abs, am, 32 * MiB);
      if (buf.length >= 4 && buf.readUInt16LE(0) === 3) {
        const axml = parseAxml(buf);
        const notes = [];
        let table = null;
        const arsc = arc.entries.find(e => e.path === 'resources.arsc');
        if (arsc) { try { table = parseArsc(await readZipEntry(arc.abs, arsc, 256 * MiB), { limit: Math.max(0, Math.min(5000, resourceStrings ?? 0)) }); } catch (e) { if (!(e instanceof RPError)) throw e; notes.push(`resources.arsc not read: ${e.message}`); } }
        const android = manifestSummary(axml.root, { resolve: table?.resolve });
        android.nativeLibs = nativeLibsFromEntries(arc.entries.map(e => e.path));
        android.dexFiles = arc.entries.filter(e => /^classes\d*\.dex$/.test(e.path)).length;
        if (table) android.resources = { packages: table.packages, globalStrings: table.globalStrings, ...(table.strings ? { strings: table.strings, stringsTotal: table.stringsTotal } : {}) };
        if (manifest) { android.manifestXml = axml.xml.slice(0, MANIFEST_XML_MAX); if (axml.xml.length > MANIFEST_XML_MAX) android.manifestXmlTruncated = true; }
        if (notes.length) android.notes = notes;
        out.android = android;
      } else if (/\.(apk|apks|xapk)$/i.test(arc.abs)) out.android = { error: 'AndroidManifest.xml is not Android binary XML (plain text or protobuf, as in an .aab).' };
    } catch (e) { if (!(e instanceof RPError)) throw e; out.android = { error: e.message }; }
  }
  const plistEntry = arc.entries.find(e => /^Payload\/[^/]+\.app\/Info\.plist$/.test(e.path));
  if (plistEntry) {
    try {
      const info = parsePlist(await readZipEntry(arc.abs, plistEntry, 16 * MiB));
      const app = plistEntry.path.slice(0, -'/Info.plist'.length);
      const frameworks = [...new Set(arc.entries.map(e => /^Payload\/[^/]+\.app\/Frameworks\/([^/]+?)(?:\.framework\/|\.dylib$)/.exec(e.path)?.[1]).filter(Boolean))].sort();
      out.ios = { app, ...infoPlistSummary(info), ...(frameworks.length ? { frameworks: frameworks.slice(0, 60) } : {}), ...(manifest ? { infoPlist: info } : {}) };
    } catch (e) { if (!(e instanceof RPError)) throw e; out.ios = { error: e.message }; }
  }
  return out;
}

// ---------------------------------------------------------------- tar / tar.gz / tar.zst (streaming)
/** The zstd decompressor, or the same UNSUPPORTED answer godotbin.mjs gives on a Node that has none. */
function zstdDecompress() {
  if (typeof zlib.createZstdDecompress !== 'function') throw new RPError('UNSUPPORTED', 'This Node version cannot read zstd data (zstd needs Node 22.15+ / 23.8+).');
  return zlib.createZstdDecompress();
}

/** The first `n` bytes a zstd file unpacks to (fewer when it is shorter or damaged). */
async function zstdHead(abs, n) {
  // A zstd block can be 128 KiB, so a fixed 64 KiB read can end before the first block is complete and
  // reject a valid archive. Read until the requested decoded prefix exists (or the file ends).
  const z = zstdDecompress();
  const src = createReadStream(abs);
  const chunks = []; let got = 0;
  src.on('error', e => z.destroy(e));
  try {
    for await (const c of src.pipe(z)) { chunks.push(c); got += c.length; if (got >= n) break; }
  } catch (e) {
    // A readable head is enough to identify the file; only an empty result is a real failure.
    if (!chunks.length) throw decompressError(e, 0, 'This tar.zst');
  } finally {
    src.destroy(); z.destroy();
  }
  return Buffer.concat(chunks).subarray(0, n);
}

async function walkTar(abs, compression, onEntry) {
  let buf = Buffer.alloc(0), state = 'header', remaining = 0, pad = 0, current = null, longName = null, pax = null, sink = null, done = false;
  const handle = async () => {
    for (;;) {
      if (done) return;
      if (state === 'header') {
        if (buf.length < 512) return;
        const h = buf.subarray(0, 512); buf = buf.subarray(512);
        if (h.every(b => b === 0)) { done = true; return; }
        const name = h.toString('utf8', 0, 100).replace(/\0.*$/s, '');
        const prefix = h.toString('utf8', 345, 500).replace(/\0.*$/s, '');
        const sizeField = h.subarray(124, 136);
        const size = sizeField[0] & 0x80 ? Number(sizeField.readBigUInt64BE(4)) : parseInt(sizeField.toString('latin1').replace(/\0.*$/s, '').trim() || '0', 8);
        const type = String.fromCharCode(h[156] || 48);
        let full = longName ?? pax?.path ?? (prefix ? `${prefix}/${name}` : name);
        longName = null; pax = null;
        remaining = size; pad = (512 - (size % 512)) % 512;
        if (type === 'L' || type === 'x' || type === 'g') { current = { meta: type, chunks: [] }; }
        else { current = { path: full, size, type }; sink = (type === '0' || type === '7') ? await onEntry(current) : null; }
        state = 'data';
      } else if (state === 'data') {
        if (remaining > 0) {
          if (!buf.length) return;
          const take = buf.subarray(0, Math.min(remaining, buf.length));
          buf = buf.subarray(take.length); remaining -= take.length;
          if (current.meta) current.chunks.push(Buffer.from(take));
          else if (sink) await sink.write(take);
          if (remaining > 0) return;
        }
        if (current.meta === 'L') longName = Buffer.concat(current.chunks).toString('utf8').replace(/\0.*$/s, '');
        if (current.meta === 'x') {
          pax = {};
          for (const line of Buffer.concat(current.chunks).toString('utf8').split('\n')) { const m = line.match(/^\d+ ([^=]+)=(.*)$/); if (m) pax[m[1]] = m[2]; }
        }
        if (sink) { await sink.end(); sink = null; }
        state = 'pad';
      } else {
        if (buf.length < pad) { pad -= buf.length; buf = Buffer.alloc(0); return; }
        buf = buf.subarray(pad); pad = 0; state = 'header';
      }
    }
  };
  const decoder = compression === 'gzip' ? zlib.createGunzip() : compression === 'zstd' ? zstdDecompress() : null;
  const source = createReadStream(abs);
  const stream = decoder ? source.pipe(decoder) : source;
  source.on('error', e => stream.destroy(e));
  try {
    for await (const chunk of stream) {
      buf = buf.length ? Buffer.concat([buf, chunk]) : chunk;
      await handle();
      if (done) { source.destroy(); break; }
    }
    // Node's zstd decoder can finish normally after a truncated frame and leave a partial entry. A tar that
    // ends inside an entry, its padding or a header is cut short; never report it as a complete extraction.
    if (!done && (state === 'data' || state === 'pad' || (state === 'header' && buf.length > 0))) {
      const what = compression === 'zstd' ? 'tar.zst' : compression === 'gzip' ? 'tar.gz' : 'tar';
      throw new RPError('BAD_FORMAT', `This ${what} ends in the middle of ${state === 'data' ? 'an entry' : 'a header'}; the archive is truncated. Get a fresh copy of the file.`);
    }
  } catch (e) {
    // A damaged gzip or zstd layer is a damaged file, not an internal error.
    if (compression && typeof e?.code === 'string' && (e.code.startsWith('Z_') || e.code.startsWith('ZSTD_error_'))) throw decompressError(e, 0, compression === 'zstd' ? 'This tar.zst' : 'This tar.gz');
    throw e;
  } finally {
    source.destroy();
    decoder?.destroy();
  }
}

// ---------------------------------------------------------------- Electron asar
const ASAR_HEADER_MAX = 256 * MiB;
export function readAsar(abs) { return parsing('the asar file list', () => readAsarRaw(abs)); }
async function readAsarRaw(abs) {
  const { size } = await fs.stat(abs);
  const h = await readAt(abs, 0, 16);
  if (h.length < 16) throw new RPError('BAD_FORMAT', 'Not an Electron asar: the file is shorter than its 16-byte header.');
  const headerSize = h.readUInt32LE(4), jsonLen = h.readUInt32LE(12);
  if (jsonLen > size - 16 || headerSize > size - 8) throw new RPError('BAD_FORMAT', `The asar header says its file list is ${jsonLen} bytes, but only ${size - 16} bytes follow it. The archive is damaged or cut short; get a fresh copy of app.asar.`);
  if (jsonLen > ASAR_HEADER_MAX) throw new RPError('TOO_LARGE', `The asar file list is ${Math.round(jsonLen / MiB)} MiB, over the ${ASAR_HEADER_MAX / MiB} MiB that is read into memory.`);
  let json;
  try { json = JSON.parse((await readAt(abs, 16, jsonLen)).toString('utf8')); } catch (e) { throw new RPError('BAD_FORMAT', `The asar file list is not valid JSON (${e.message}). The archive is damaged or is not an Electron asar; get a fresh copy of app.asar.`); }
  if (!json || typeof json !== 'object' || Array.isArray(json)) throw new RPError('BAD_FORMAT', 'The asar file list is not a JSON object. The archive is damaged or is not an Electron asar.');
  const base = 8 + headerSize;
  const entries = [];
  const visit = (node, prefix) => {
    for (const [name, v] of Object.entries(node.files ?? {})) {
      const p = prefix ? `${prefix}/${name}` : name;
      if (!v || typeof v !== 'object') continue;
      if (v.files) visit(v, p);
      else if (v.link) entries.push({ path: p, link: v.link, size: 0 });
      else entries.push({ path: p, size: v.size, ...(v.unpacked ? { unpacked: true } : { offset: base + Number(v.offset) }) });
      if (entries.length > MAX_ENTRIES) throw new RPError('BAD_FORMAT', 'Too many entries');
    }
  };
  visit(json, '');
  return { format: 'asar', entries };
}

// ---------------------------------------------------------------- plain gzip
/** A tar header block: the ustar magic, or a header checksum that adds up (old v7 tars have no magic). */
function isTarHeader(block) {
  if (block.length < 512) return false;
  if (block.toString('latin1', 257, 262) === 'ustar') return true;
  const stored = parseInt(block.toString('latin1', 148, 156).replace(/[\0 ]+$/, '').trim(), 8);
  if (!Number.isFinite(stored) || !block[0]) return false;
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : block[i];
  return sum === stored;
}

/** A gzip that is not a tar: one entry (the file inside), with what that file is. */
async function describeGzip(abs, size, head, inner) {
  if (!inner.length) throw new RPError('BAD_FORMAT', 'This gzip file did not decompress: it is empty, damaged or cut short. Get a fresh copy.');
  // Original name from the gzip header (FNAME) when it is there, else the file name without its .gz ending.
  let name = null;
  if (head[3] & 8) { let p = 10; if (head[3] & 4) p += 2 + head.readUInt16LE(p); const e = head.indexOf(0, p); if (e > p) name = path.basename(head.toString('latin1', p, e).replace(/\\/g, '/')); }
  const base = path.basename(abs);
  name = name || (/\.(gz|gzip|unityweb)$/i.test(base) ? base.replace(/\.(gz|gzip|unityweb)$/i, '') : `${base}.unpacked`) || 'unpacked';
  const isize = size >= 18 ? (await readAt(abs, size - 4, 4)).readUInt32LE(0) : 0; // unpacked size modulo 4 GiB, as the trailer says
  const what = identify(inner);
  return {
    format: 'gzip', inner: { name, format: what.id, description: what.name }, entries: [{ path: name, size: isize, compressedSize: size, gunzip: true }],
    note: 'A gzip file holds one compressed file, not a file list.',
    next: `This is one gzip-compressed file (${what.name}), not an archive: call re_archive {file, action: "extract"} to unpack it, then run re_probe (or re_archive, when it is an archive itself) on the unpacked file.`,
  };
}

// ---------------------------------------------------------------- header-only formats
async function describeOnly(abs, size) {
  const tail = await readAt(abs, Math.max(0, size - 512), Math.min(512, size));
  const m = tail.lastIndexOf(Buffer.from([0xe1, 0x12, 0x6f, 0x5a]));
  if (m >= 0) return { format: 'unreal-pak', pakVersion: tail.readUInt32LE(m + 4), entries: [], note: 'Unreal paks are identified but not unpacked. Port from the Unreal project source (Content/, Source/).' };
  return null;
}

// ---------------------------------------------------------------- public: list / extract
export async function openArchive(file) {
  const { abs, size } = await requireFile(file, 'archive');
  const head = await readAt(abs, 0, 4096);
  const kind = identify(head).id;
  if (kind === 'zip') return { abs, size, ...(await readZip(abs, size)) };
  if (kind === 'asar') return { abs, size, ...(await readAsar(abs)) };
  if (kind === 'gzip') {
    // A gzip is one compressed file. It is a tar.gz only when a tar header comes out, and Unity WebGL data when
    // UnityWebData does; anything else is reported as the single file it is.
    const inner = await gunzipHead(abs, 4096);
    if (isUnityWebData(inner)) return { abs, size, ...(await readUnityWebData(abs)) };
    if (!isTarHeader(inner)) return { abs, size, ...(await describeGzip(abs, size, head, inner)) };
  }
  if (kind === 'zstd') {
    // A zstd file is a tar.zst only when a tar header comes out of it; anything else is refused, never guessed at.
    if (!isTarHeader(await zstdHead(abs, 4096))) throw new RPError('BAD_FORMAT', 'Zstandard data that is not a tar archive. Supported: Godot .pck (also embedded in a game .exe/binary), zip/apk/jar/ipa, tar, tar.gz/.unitypackage, tar.zst, Electron .asar, Unity asset bundles and .assets/level files, Ren\'Py .rpa, GameMaker data.win, FMOD .bank and .fsb, Wwise .bnk, Unreal .pak, Quake .pak, Doom .wad, Flash .swf.');
  }
  if (kind === 'tar' || kind === 'gzip' || kind === 'zstd') {
    const compression = kind === 'gzip' ? 'gzip' : kind === 'zstd' ? 'zstd' : null;
    const entries = [];
    await walkTar(abs, compression, e => { if (entries.length < MAX_ENTRIES) entries.push({ path: e.path, size: e.size }); return null; });
    return { abs, size, format: compression === 'gzip' ? 'tar.gz' : compression === 'zstd' ? 'tar.zst' : 'tar', gz: compression === 'gzip', zstd: compression === 'zstd', entries };
  }
  if (kind === 'renpy-rpa') return { abs, size, ...(await readRpa(abs, size)) };
  if (kind === 'gamemaker-data') return { abs, size, ...(await readGameMaker(abs, size)) };
  if (kind === 'fsb5') { const fsb = await readFsb5(abs, 0, size); if (fsb) return { abs, size, format: 'fsb5', fsb: { version: fsb.fsbVersion, codec: fsb.codec, samples: fsb.samples }, entries: fsb.entries, note: fsb.note }; }
  if (kind === 'fmod-bank') return { abs, size, ...(await readFmodBank(abs, size)) };
  if (kind === 'wwise-bank') return { abs, size, ...(await readWwiseBank(abs, size)) };
  if (kind === 'swf') return { abs, size, ...(await readSwf(abs, size)) };
  if (head.subarray(0, 16).toString('latin1').startsWith('UnityWebData') || /\.(data\.(gz|br)|unityweb)$/i.test(abs) || (/\.data$/i.test(abs) && /Build[\\/]/.test(abs))) { try { return { abs, size, ...(await readUnityWebData(abs)) }; } catch (e) { if (e.code !== 'BAD_FORMAT') throw e; } }
  if (/\.data$/i.test(abs)) { try { return { abs, size, ...(await readEmscriptenData(abs)) }; } catch (e) { if (e.code !== 'BAD_FORMAT') throw e; } }
  if (kind === 'pak') return { abs, size, ...(await readQuakePak(abs, size)) };
  if (kind === 'wad') return { abs, size, ...(await readDoomWad(abs, size)) };
  if (/\.pak$/i.test(abs) && kind !== 'zip') { try { return { abs, size, ...(await readUnrealPak(abs, size)) }; } catch (e) { if (e.code !== 'BAD_FORMAT') throw e; } }
  if (kind === 'unityfs' || /^Unity(Web|Raw)\0/.test(head.toString('latin1', 0, 9))) return { abs, size, ...(await readUnityBundle(abs, size)) };
  if (/\.pak$/i.test(abs)) { const d = await describeOnly(abs, size); if (d) return { abs, size, ...d }; }
  if (looksLikeSerializedFile(head, size)) return { abs, size, ...(await readUnityAssets(abs, size)) };
  try { return { abs, size, ...(await readPck(abs, size)) }; } catch (e) { if (e.code !== 'NOT_A_PCK') throw e; }
  throw new RPError('BAD_FORMAT', `Not a supported archive (${identify(head).name}). Supported: Godot .pck (also embedded in a game .exe/binary), zip/apk/jar/ipa, tar, tar.gz/.unitypackage, tar.zst, Electron .asar, Unity asset bundles and .assets/level files, Ren'Py .rpa, GameMaker data.win, FMOD .bank and .fsb, Wwise .bnk, Unreal .pak, Quake .pak, Doom .wad, Flash .swf.`);
}

class Md5Pass extends Transform {
  constructor() { super(); this.hash = crypto.createHash('md5'); }
  _transform(chunk, _enc, cb) { this.hash.update(chunk); cb(null, chunk); }
}

/** Counts the bytes that really pass (never the size a header declares) and stops the stream over `max`. */
class Meter extends Transform {
  constructor(max) { super(); this.max = max; this.bytes = 0; }
  _transform(chunk, _enc, cb) {
    this.bytes += chunk.length;
    if (this.bytes > this.max) return cb(new RPError('TOO_LARGE', 'over the extraction budget'));
    cb(null, chunk);
  }
}

const WINDOWS_DEVICE = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\.|$)/i;
/**
 * The relative path an entry is written at: the same on every platform. Characters Windows refuses in a file name
 * (< > : " | ? * and control characters), a trailing dot or space, and device names (CON, NUL, COM1…) are replaced,
 * so an extraction made on Linux can be copied to Windows and writeFile never fails on a name.
 */
export function portablePath(name) {
  return String(name).replace(/\\/g, '/').replace(/^(res|user):\/\//, '').split('/').filter(seg => seg && seg !== '.').map(seg => {
    if (seg === '..') return seg; // left for safeJoin to refuse
    let s = seg.replace(/[<>:"|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, m => '_'.repeat(m.length));
    if (WINDOWS_DEVICE.test(s)) s = `_${s}`;
    return s;
  }).join('/');
}

export async function archiveTool({ file, action = 'list', match, limit = 500, out, maxBytes, manifest = false, resourceStrings = 0 } = {}) {
  const arc = await openArchive(file);
  const want = compileMatcher(match);
  const selected = arc.entries.filter(e => want(e.path));
  const summary = { format: arc.format, file: arc.abs, size: arc.size };
  for (const k of ['packVersion', 'godotVersion', 'embedded', 'embeddedVia', 'start', 'encryptedDirectory', 'sparseBundle', 'unityVersion', 'unityRevision', 'compression', 'pakVersion', 'wadType', 'bundleFormat', 'note', 'rpaVersion', 'keyed', 'renpy', 'chunks', 'game', 'yyc', 'counts', 'names', 'fsb', 'events', 'buses', 'vcas', 'bankVersion', 'bankId', 'objects', 'objectCount', 'namedIds', 'mountPoint', 'encryptedIndex', 'encryptionKeyGuid', 'compressionMethods', 'unreal', 'swfVersion', 'stage', 'tags', 'actionScript', 'documentClass', 'symbolClasses', 'frameLabels', 'classes', 'identifierStrings', 'loader', 'packageSize', 'engine', 'unity', 'blockCompression', 'blockInfoCompression', 'blocks', 'encrypted', 'signature', 'assets', 'inner', 'next']) if (arc[k] !== undefined) summary[k] = arc[k];
  const byExt = {};
  // Unity objects are views of the serialized files (counted in assets.classes): totals and types count the files.
  const counted = arc.entries.some(e => !e.derived) ? arc.entries.filter(e => !e.derived) : arc.entries;
  for (const e of counted) { const ext = path.extname(e.path).toLowerCase() || '(none)'; byExt[ext] = byExt[ext] ?? { files: 0, bytes: 0 }; byExt[ext].files++; byExt[ext].bytes += e.size ?? 0; }
  const topTypes = Object.entries(byExt).sort((a, b) => b[1].bytes - a[1].bytes).slice(0, 25).map(([ext, v]) => ({ ext, ...v }));
  const max = Math.max(1, Math.min(20000, limit));
  if (action === 'list') {
    const mobile = arc.format === 'zip' ? await mobileInfo(arc, { manifest, resourceStrings }) : {};
    // What another tool reads further once it is extracted (only when the format itself named no next step).
    const inside = test => arc.entries.some(e => test.test(e.path));
    const then = tool => `extract (action "extract"), then ${tool} on the extracted `;
    if (!summary.next) {
      if (arc.format === 'zip' && inside(/^classes\d*\.dex$|\.class$|^classes\.jar$/)) summary.next = `Java code inside: re_java ${JSON.stringify({ file: arc.abs })} reads it as Java without unpacking: types, one type or method, who uses a name or text, or an export of everything.`;
      else if (inside(/\.(js|mjs|cjs|css)\.map$/i)) summary.next = `Source maps inside: ${then('re_sourcemap')}folder rebuilds the original sources.`;
      else if (inside(/(^|\/)aa\/catalog[^/]*\.json$/i)) summary.next = `A Unity Addressables catalog inside: ${then('re_addressables')}folder maps keys to assets and bundles.`;
      else if (inside(/\.wasm$/i)) summary.next = `WebAssembly inside: ${then('re_wasm')}.wasm file reads its functions and strings.`;
      else if (inside(/\.(luac|ljbc)$/i)) summary.next = `Compiled Lua inside: ${then('re_lua')}files reads functions, constants and globals.`;
    }
    return { ...summary, ...mobile, totalEntries: arc.entries.length, matching: selected.length, totalBytes: counted.reduce((s, e) => s + (e.size ?? 0), 0), types: topTypes, entries: selected.slice(0, max).map(({ localHeader, method, crc32, sha1, gunzip, produce, prefix, derived, ...e }) => e), truncated: selected.length > max };
  }
  if (action !== 'extract') throw new RPError('INVALID_ARGUMENT', 'action must be "list" or "extract".');
  if (!arc.entries.length && ['unityfs', 'unity-bundle', 'unreal-pak'].includes(arc.format)) throw new RPError('UNSUPPORTED_ARCHIVE', summary.note ?? 'nothing to extract');
  const budget = Math.min(maxBytes ?? 4096 * MiB, 64 * 1024 * MiB);
  const root = out ? path.resolve(out) : await workspaceDir('extracted', extractionName(arc.abs, sha256(`${arc.abs}:${arc.size}`)));
  await fs.mkdir(root, { recursive: true });
  const files = [], skipped = [], mismatches = [];
  let written = 0;
  const taken = new Set();
  const overBudget = `over the ${Math.round(budget / MiB)} MiB extraction budget (raise maxBytes)`;
  /** Where an entry is written, or null (reported in `skipped`) when its name would leave the output folder. */
  const destFor = e => {
    let dest;
    try { safeJoin(root, e.path); dest = safeJoin(root, portablePath(e.path)); }
    catch (err) { if (err.code !== 'UNSAFE_PATH') throw err; skipped.push({ path: e.path, reason: 'unsafe name: it points outside the output folder (.., a drive letter or a NUL byte), so it was not written' }); return null; }
    // Two names that differ only in a replaced character must not overwrite each other.
    for (let n = 2, first = dest; taken.has(dest.toLowerCase()); n++) { const ext = path.extname(first); dest = `${first.slice(0, first.length - ext.length)}~${n}${ext}`; }
    taken.add(dest.toLowerCase());
    return dest;
  };
  const done = (e, dest, size, extra = {}) => {
    const rel = path.relative(root, dest).split(path.sep).join('/');
    const asNamed = e.path.replace(/\\/g, '/').replace(/^(res|user):\/\//, '').split('/').filter(seg => seg && seg !== '.').join('/');
    files.push({ path: e.path, file: dest, size, ...(rel !== asNamed ? { writtenAs: rel } : {}), ...extra });
  };
  const plan = selected.slice(0, max);
  const allow = new Set(plan.map(e => e.path));
  const canWrite = e => {
    if (e.encrypted) { skipped.push({ path: e.path, reason: 'encrypted — not decrypted' }); return false; }
    if (e.extractable === false) { skipped.push({ path: e.path, reason: e.skipReason ?? (e.compressionMethod ? `${e.compressionMethod}-compressed entry: only stored and Zlib entries are extracted` : 'not extractable') }); return false; }
    if (e.size == null) { skipped.push({ path: e.path, reason: 'size unknown (not in the directory index)' }); return false; }
    if (e.inflated) { skipped.push({ path: e.path, reason: 'inside a compressed SWF body: extract from the inflated FWS copy (written as swf-inflated.swf)' }); return false; }
    if (e.unpacked) { skipped.push({ path: e.path, reason: 'stored outside the asar (app.asar.unpacked)' }); return false; }
    if (e.link) { skipped.push({ path: e.path, reason: 'symbolic link' }); return false; }
    if (written + (e.size ?? 0) > budget) { skipped.push({ path: e.path, reason: overBudget }); return false; }
    return true;
  };
  if (arc.format === 'swf' && arc.compression !== 'none') {
    const whole = await fs.readFile(arc.abs);
    const body = arc.compression === 'LZMA' ? swfLzmaBody(whole, whole.readUInt32LE(4)) : inflateSwfBody(whole.subarray(8), whole.readUInt32LE(4));
    if (8 + body.length > budget) skipped.push({ path: 'swf-inflated.swf', reason: overBudget });
    else {
      const header = Buffer.from(whole.subarray(0, 8)); header.write('FWS', 0, 'latin1');
      const dest = path.join(root, 'swf-inflated.swf');
      await fs.writeFile(dest, Buffer.concat([header, body]));
      files.push({ path: 'swf-inflated.swf', file: dest, size: 8 + body.length });
      written += 8 + body.length;
    }
  }
  if (arc.format === 'tar' || arc.format === 'tar.gz' || arc.format === 'tar.zst') {
    await walkTar(arc.abs, arc.zstd ? 'zstd' : arc.gz ? 'gzip' : null, async e => {
      if (!allow.has(e.path) || !canWrite(e)) return null;
      const dest = destFor(e);
      if (!dest) return null;
      await fs.mkdir(path.dirname(dest), { recursive: true });
      const ws = createWriteStream(dest);
      written += e.size; done(e, dest, e.size);
      return { write: chunk => new Promise((res, rej) => ws.write(chunk, err => (err ? rej(err) : res()))), end: () => new Promise((res, rej) => { ws.once('error', rej); ws.end(res); }) };
    });
  } else {
    for (const e of plan) {
      if (!canWrite(e)) continue;
      const dest = destFor(e);
      if (!dest) continue;
      await fs.mkdir(path.dirname(dest), { recursive: true });
      if (e.produce) {
        // One unreadable object or truncated block skips that entry, never the whole extraction; the output size
        // (a PNG can be far larger than its serialized object) counts against the budget before anything is written.
        let bytes, note;
        try {
          const made = await e.produce();
          if (made.chunks) { const ws = createWriteStream(dest); await pipeline(Readable.from(made.chunks), ws); bytes = e.size ?? 0; }
          else {
            if (written + made.data.length > budget) { skipped.push({ path: e.path, reason: overBudget }); continue; }
            await fs.writeFile(dest, made.data); bytes = made.data.length;
          }
          note = made.note;
        } catch (err) {
          if (!(err instanceof RPError)) throw err;
          await fs.rm(dest, { force: true });
          skipped.push({ path: e.path, reason: err.message }); continue;
        }
        written += bytes;
        done(e, dest, bytes, note ? { note } : {});
        continue;
      }
      // `bytes` is what was really written: a declared size is a claim, and a compressed entry can unpack to far more.
      let bytes;
      try {
        if (arc.format === 'zip' || e.gunzip) {
          if (!e.gunzip && ![0, 8].includes(e.method)) { skipped.push({ path: e.path, reason: `compression method ${e.method} not supported` }); continue; }
          const start = e.gunzip ? 0 : await zipDataStart(arc.abs, e);
          const clen = e.gunzip ? arc.size : e.compressedSize;
          const src = clen ? createReadStream(arc.abs, { start, end: start + clen - 1 }) : Readable.from([]);
          const meter = new Meter(budget - written);
          const unpack = e.gunzip ? zlib.createGunzip() : e.method === 8 ? zlib.createInflateRaw() : null;
          await pipeline(...[src, unpack, meter, createWriteStream(dest)].filter(Boolean));
          bytes = meter.bytes;
        } else if (e.inMemory && arc.data) {
          const data = arc.data.subarray(e.offset, e.offset + e.size);
          await fs.writeFile(dest, data); bytes = data.length;
        } else if (e.zlibBlocks) {
          const ws = createWriteStream(dest);
          bytes = 0;
          try {
            for (const b of e.zlibBlocks) {
              const chunk = decompress('inflate', await readAt(arc.abs, b.start, b.end - b.start), { max: Math.max(1, Math.min(e.size - bytes, budget - written - bytes)), what: e.path });
              bytes += chunk.length;
              await new Promise((res, rej) => ws.write(chunk, err => (err ? rej(err) : res())));
            }
          } finally { await new Promise((res, rej) => { ws.once('error', rej); ws.end(res); }); }
        } else {
          const parts = [];
          if (e.prefix?.length) parts.push(Readable.from([Buffer.from(e.prefix)]));
          const body = e.size ? createReadStream(arc.abs, { start: e.offset, end: e.offset + Math.max(0, e.size - (e.prefix?.length ?? 0)) - 1 }) : Readable.from([]);
          const src = parts.length ? Readable.from((async function* () { for (const s of parts) yield* s; yield* body; })()) : body;
          const md5 = new Md5Pass(), meter = new Meter(budget - written);
          await pipeline(src, md5, meter, createWriteStream(dest));
          bytes = meter.bytes;
          if (arc.format === 'godot-pck' && e.md5 && !/^0+$/.test(e.md5) && md5.hash.digest('hex') !== e.md5) mismatches.push(e.path);
        }
      } catch (err) {
        // One damaged or oversized entry is removed and reported; the rest of the archive is still extracted.
        const zlibError = typeof err?.code === 'string' && /^(Z_|ERR_BROTLI|ERR_ZLIB|ERR_BUFFER_TOO_LARGE)/.test(err.code);
        if (!(err instanceof RPError) && !zlibError) throw err;
        await fs.rm(dest, { force: true });
        const tooLarge = err.code === 'TOO_LARGE' || err.code === 'ERR_BUFFER_TOO_LARGE';
        skipped.push({ path: e.path, reason: tooLarge ? `unpacks to more than its declared ${e.size ?? 0} bytes and ${overBudget}; the partial file was deleted` : `did not decompress (${err.code}): the entry is damaged; the partial file was deleted` });
        continue;
      }
      written += bytes;
      done(e, dest, bytes, bytes !== e.size && e.size != null ? { declaredSize: e.size } : {});
    }
  }
  const left = Math.max(0, selected.length - plan.length);
  const steps = [];
  if (left) steps.push(selected.length <= 20000
    ? `Only the first ${plan.length} of ${selected.length} matching entries were extracted (limit ${max}). Call re_archive again with action "extract" and limit: ${selected.length} to write all of them, or narrow the selection with match.`
    : `Only the first ${plan.length} of ${selected.length} matching entries were extracted (limit ${max}; the most per call is 20000). Extract the rest in parts with match (for example one folder at a time).`);
  if (summary.next) steps.push(summary.next);
  delete summary.next;
  return { ...summary, action: 'extract', outputDir: root, extracted: files.length, bytes: written, files: files.slice(0, 2000), skipped, ...(mismatches.length ? { md5Mismatches: mismatches } : {}), notInSelection: left, ...(left ? { truncated: true } : {}), ...nextFields(steps) };
}
