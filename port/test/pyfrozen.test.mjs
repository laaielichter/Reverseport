// Tests for port/src/pyfrozen.mjs (PyInstaller CArchive + PYZ, .pyc headers, the marshal reader).
// Every fixture is built in memory by the small writers below; nothing is downloaded and no Python is run.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { tempDir } from './helpers.mjs';

const home = await tempDir('rp-pyfrozen-home-');
process.env.REVERSEPORT_HOME = home;
const { pythonTool, readMarshal } = await import('../src/pyfrozen.mjs');
const dir = await tempDir('rp-pyfrozen-');
const put = async (name, data) => { const p = path.join(dir, name); await fs.writeFile(p, data); return p; };
const rejectsWith = (promise, code) => assert.rejects(promise, e => { assert.equal(e.code, code, e.message); return true; });

// ---------------------------------------------------------------- marshal writer
const cat = (...parts) => Buffer.concat(parts.flat(Infinity).map(p => (typeof p === 'string' ? Buffer.from(p, 'latin1') : p)));
const u8 = n => Buffer.from([n & 0xff]);
const i32 = n => { const b = Buffer.alloc(4); b.writeInt32LE(n); return b; };
const be32 = n => { const b = Buffer.alloc(4); b.writeUInt32BE(n >>> 0); return b; };
const REF = 0x80;
const mNone = cat('N');
const mInt = n => cat('i', i32(n));
const mStr = (s, flag = 0) => cat(u8(0x7a | flag), u8(s.length), s);          // 'z' short ascii
const mBytes = b => cat('s', i32(b.length), b);
const mTuple = (...items) => cat(')', u8(items.length), ...items);            // ')' small tuple
const mRef = n => cat('r', i32(n));
const names = list => mTuple(...list.map(s => mStr(s)));

/** Code object in the 3.11+ field order. `filename` may be a pre-encoded object (a ref). */
function code311({ name, qualname = name, filename, consts = [mNone], globals = [], locals = [], argcount = 0, firstline = 1, flag = REF }) {
  return cat(u8(0x63 | flag), i32(argcount), i32(0), i32(0), i32(4), i32(3), mBytes(Buffer.from([0x97, 0, 0x53, 0])), mTuple(...consts), names(globals),
    names(locals), mBytes(Buffer.alloc(locals.length, 0x20)), typeof filename === 'string' ? mStr(filename) : filename, mStr(name), mStr(qualname), i32(firstline), mBytes(Buffer.alloc(2)), mBytes(Buffer.alloc(0)));
}
/** 3.8–3.10 order: six ints, then code, consts, names, varnames, freevars, cellvars, filename, name, firstlineno, lnotab. */
function code38({ name, filename, consts = [mNone], globals = [], locals = [], firstline = 1, kwonly = true }) {
  const ints = kwonly === 'no-posonly' ? [0, 0, locals.length, 2, 64] : [0, 0, 0, locals.length, 2, 64];
  return cat(u8(0x63 | REF), ints.map(i32), mBytes(Buffer.from([0x64, 0, 0x53, 0])), mTuple(...consts), names(globals), names(locals), mTuple(), mTuple(), mStr(filename), mStr(name), i32(firstline), mBytes(Buffer.alloc(2)));
}

const SOURCE = '/home/alice/game/src/app.py';
/** Module with a class-less function; the function's filename is written once with FLAG_REF and reused by reference. */
function appModule() {
  // refs: 0 = module code, 1 = jump code, 2 = the filename string inside jump
  const jump = code311({ name: 'jump', qualname: 'Player.jump', filename: mStr(SOURCE, REF), consts: [mNone, mStr('boing'), mInt(42)], globals: ['print'], locals: ['self', 'height'], argcount: 2, firstline: 7 });
  return code311({ name: '<module>', filename: mRef(2), consts: [mInt(0), mNone, jump, mStr('https://example.com/api'), mStr('AKIAABCDEFGHIJKLMNOP')], globals: ['os', 'steamworks', 'main'], firstline: 1 });
}
const helperModule = () => code311({ name: '<module>', filename: 'mygame/util.py', consts: [mStr('helper text'), mNone], globals: ['json'] });

const MAGIC_311 = Buffer.from([0xa7, 0x0d, 0x0d, 0x0a]); // 3495
const pyc = (magicNumber, headerRest, body) => cat(Buffer.from([magicNumber & 0xff, magicNumber >> 8, 0x0d, 0x0a]), headerRest, body);

// ---------------------------------------------------------------- PyInstaller writer
function buildPyz(modules, { encrypted = false } = {}) {
  const blobs = [], toc = [];
  let pos = 12;
  for (const [name, typecode, data] of modules) {
    const stored = encrypted ? Buffer.from(data.map((b, i) => b ^ 0x5a ^ (i * 7))) : zlib.deflateSync(data);
    toc.push(mTuple(mStr(name), mTuple(mInt(typecode), mInt(pos), mInt(stored.length))));
    blobs.push(stored); pos += stored.length;
  }
  const tocBytes = cat('[', i32(toc.length), ...toc);
  return cat('PYZ\0', MAGIC_311, be32(pos), ...blobs, tocBytes);
}
/** entries: [name, type, data, { compress, declaredSize }]. Cookie 2.1+ (88 bytes) unless oldCookie. */
function buildArchive(entries, { pyvers = 311, oldCookie = false, stub = Buffer.from('MZ fake stub '.repeat(10)), trailer = Buffer.alloc(0) } = {}) {
  const datas = [], toc = [];
  let pos = 0;
  for (const [name, type, data, opt = {}] of entries) {
    const stored = opt.compress ? zlib.deflateSync(data) : data;
    const nameBuf = Buffer.concat([Buffer.from(name), Buffer.alloc(16 - (Buffer.byteLength(name) % 16))]);
    toc.push(cat(be32(18 + nameBuf.length), be32(pos), be32(stored.length), be32(opt.declaredSize ?? data.length), u8(opt.compress ? 1 : 0), type, nameBuf));
    datas.push(stored); pos += stored.length;
  }
  const tocBytes = cat(...toc);
  const cookieSize = oldCookie ? 24 : 88;
  const length = pos + tocBytes.length + cookieSize;
  const lib = Buffer.alloc(64); lib.write('libpython3.11.so.1.0');
  const cookie = cat('MEI\x0c\x0b\x0a\x0b\x0e', be32(length), be32(pos), be32(tocBytes.length), be32(pyvers), oldCookie ? [] : lib);
  return cat(stub, ...datas, tocBytes, cookie, trailer);
}
function gameArchive(options) {
  const pyz = buildPyz([['mygame', 1, helperModule()], ['mygame.util', 0, helperModule()], ['json', 1, helperModule()], ['numpy.core', 0, helperModule()], ['bad\0name', 0, helperModule()]]);
  return buildArchive([
    ['pyiboot01_bootstrap', 's', appModule(), { compress: true }],
    ['app', 's', appModule(), { compress: true }],
    ['PYZ-00.pyz', 'z', pyz],
    ['libgame.so', 'b', Buffer.from('ELF pretend library'), { compress: true }],
    ['../escape.txt', 'x', Buffer.from('should never be written')],
    ['assets/bomb.bin', 'x', Buffer.alloc(1024 * 1024), { compress: true, declaredSize: 16 }],
  ], options);
}

// ---------------------------------------------------------------- tests
test('inspect reads the PyInstaller cookie, TOC and PYZ', async () => {
  const file = await put('game.bin', gameArchive());
  const r = await pythonTool({ file });
  assert.equal(r.kind, 'pyinstaller');
  assert.equal(r.pythonVersion, '3.11');
  assert.equal(r.encrypted, false);
  assert.equal(r.archive.offset, 130);
  assert.equal(r.archive.cookie.format, '2.1+ (88 bytes)');
  assert.equal(r.archive.cookie.pythonLibrary, 'libpython3.11.so.1.0');
  assert.deepEqual(r.counts, { entries: 6, byType: { script: 2, pyz: 1, binary: 1, data: 2 }, pyzArchives: 1, pyzModules: 5 });
  assert.deepEqual(r.entryScripts.map(s => s.name), ['app']);
  assert.equal(r.otherScripts, 1);
  assert.equal(r.pyz[0].modules, 5);
  assert.equal(r.pyz[0].pycMagic.number, 3495);
  assert.deepEqual(r.packages.firstParty.map(p => p.name), ['mygame', 'bad\0name']);
  assert.deepEqual(r.packages.thirdParty, ['numpy']);
  assert.equal(r.packages.stdlib, 1);
  assert.equal(r.entries.items[0].offset, 130);
  assert.match(r.next, /re_python/);
  JSON.stringify(r);
});

test('limit, offset and match page the entry and module lists', async () => {
  const file = await put('page.bin', gameArchive());
  const r = await pythonTool({ file, limit: 2, offset: 1 });
  assert.deepEqual(r.entries.items.map(e => e.name), ['app', 'PYZ-00.pyz']);
  assert.equal(r.entries.total, 6); assert.equal(r.entries.shown, 2); assert.equal(r.entries.truncated, true);
  const m = await pythonTool({ file, match: 'MYGAME' });
  assert.deepEqual(m.modules.items.map(x => x.name), ['mygame', 'mygame.util']);
  assert.equal(m.modules.truncated, false);
  assert.equal(m.entries.total, 0);
});

test('the old 24-byte cookie and bytes after the cookie are handled', async () => {
  const file = await put('old.bin', buildArchive([['main', 's', appModule(), { compress: true }]], { pyvers: 37, oldCookie: true }));
  const r = await pythonTool({ file });
  assert.equal(r.archive.cookie.format, '2.0 (24 bytes)');
  assert.equal(r.pythonVersion, '3.7');
  const signed = await put('signed.bin', gameArchive({ trailer: Buffer.alloc(5000, 0x41) }));
  const s = await pythonTool({ file: signed });
  assert.equal(s.archive.bytesAfterCookie, 5000);
  assert.equal(s.counts.entries, 6);
});

test('code shows the tree of code objects for a script and for a PYZ module', async () => {
  const file = await put('code.bin', gameArchive());
  const r = await pythonTool({ file, action: 'code', entry: 'app' });
  assert.equal(r.codeLayout, '3.11+');
  assert.equal(r.filename, SOURCE);
  assert.deepEqual(r.codeObjects.items.map(c => c.path), ['<module>', '<module>/jump']);
  const jump = r.codeObjects.items[1];
  assert.equal(jump.qualname, 'Player.jump'); assert.equal(jump.argcount, 2); assert.equal(jump.firstLine, 7);
  assert.deepEqual(jump.names, ['print']); assert.deepEqual(jump.varnames, ['self', 'height']);
  assert.deepEqual(jump.constants, [null, 'boing', 42]);
  assert.match(r.disassembly, /not provided/);
  // secrets in constants are redacted
  assert.match(r.codeObjects.items[0].constants[4], /^\[redacted secret: AKIA… 20 chars, sha256 [0-9a-f]{12}\]$/);
  const mod = await pythonTool({ file, action: 'code', entry: 'mygame.util' });
  assert.equal(mod.filename, 'mygame/util.py');
  assert.match(mod.from, /PYZ PYZ-00\.pyz/);
  await rejectsWith(pythonTool({ file, action: 'code', entry: 'nope' }), 'NOT_FOUND');
  await rejectsWith(pythonTool({ file, action: 'code' }), 'INVALID_ARGUMENT');
  await rejectsWith(pythonTool({ file, action: 'code', entry: 'libgame.so' }), 'INVALID_ARGUMENT');
});

test('extract writes entries and .pyc files, refuses path escapes and bombs', async () => {
  const file = await put('extract.bin', gameArchive());
  const r = await pythonTool({ file, action: 'extract' });
  assert.ok(r.out.startsWith(home));
  const rels = r.files.items.map(f => f.path).sort();
  assert.deepEqual(rels, ['PYZ-00.pyz', 'PYZ-00.pyz_extracted/json/__init__.pyc', 'PYZ-00.pyz_extracted/mygame/__init__.pyc', 'PYZ-00.pyz_extracted/mygame/util.pyc', 'PYZ-00.pyz_extracted/numpy/core.pyc', 'app.pyc', 'libgame.so', 'pyiboot01_bootstrap.pyc']);
  const skipped = Object.fromEntries(r.skipped.map(s => [s.name, s.reason]));
  assert.equal(skipped['../escape.txt'], 'unsafe path');
  assert.equal(skipped['bad\0name'], 'unsafe path');
  assert.match(skipped['assets/bomb.bin'], /cap/);
  await assert.rejects(fs.stat(path.join(path.dirname(r.out), 'escape.txt')));
  assert.equal(await fs.readFile(path.join(r.out, 'libgame.so'), 'utf8'), 'ELF pretend library');
  // the rebuilt header is the PYZ magic plus 12 zero bytes (3.7+), and the result reads back as a .pyc
  const written = await fs.readFile(path.join(r.out, 'app.pyc'));
  assert.deepEqual(written.subarray(0, 16), Buffer.concat([MAGIC_311, Buffer.alloc(12)]));
  const back = await pythonTool({ file: path.join(r.out, 'app.pyc') });
  assert.equal(back.kind, 'pyc'); assert.equal(back.module.filename, SOURCE);
  const manifest = JSON.parse(await fs.readFile(r.manifest, 'utf8'));
  assert.equal(manifest.files.length, 8); assert.equal(manifest.skipped.length, 3);
  // out folder and match
  const out = await tempDir('rp-pyfrozen-out-');
  const only = await pythonTool({ file, action: 'extract', out, match: 'libgame' });
  assert.equal(only.out, out); assert.equal(only.counts.written, 1);
});

test('an encrypted PYZ is reported and never decrypted', async () => {
  const pyz = buildPyz([['pyimod00_crypto_key', 0, helperModule()], ['secretgame', 0, helperModule()]], { encrypted: true });
  const file = await put('enc.bin', buildArchive([['app', 's', appModule(), { compress: true }], ['PYZ-00.pyz', 'z', pyz]]));
  const r = await pythonTool({ file });
  assert.equal(r.encrypted, true);
  assert.equal(r.encryptionEvidence.length, 2);
  assert.equal(r.counts.pyzModules, 2);
  await rejectsWith(pythonTool({ file, action: 'code', entry: 'secretgame' }), 'BAD_FORMAT');
  const x = await pythonTool({ file, action: 'extract' });
  assert.ok(x.files.items.some(f => f.path === 'PYZ-00.pyz_extracted/secretgame.pyc.encrypted' && f.encrypted));
});

test('.pyc headers: 3.11 timestamp, 3.8 hash-based, 3.6 twelve bytes', async () => {
  const stamp = Buffer.alloc(12); stamp.writeUInt32LE(0, 0); stamp.writeUInt32LE(1700000000, 4); stamp.writeUInt32LE(321, 8);
  const a = await pythonTool({ file: await put('a.pyc', pyc(3495, stamp, appModule())) });
  assert.equal(a.kind, 'pyc'); assert.equal(a.pythonVersion, '3.11');
  assert.deepEqual(a.header, { size: 16, flags: 0, hashBased: false, mtime: 1700000000, mtimeIso: '2023-11-14T22:13:20.000Z', sourceSize: 321 });
  assert.deepEqual(a.module, { name: 'app', filename: SOURCE, firstLine: 1 });
  assert.deepEqual(a.names.items, ['os', 'steamworks', 'main', 'print']);
  assert.deepEqual(a.definitions.items, [{ name: 'Player.jump', firstLine: 7, offset: a.definitions.items[0].offset }]);
  assert.deepEqual(a.strings.items.map(s => s.text).slice(0, 2), ['https://example.com/api', a.strings.items[1].text]);
  assert.match(a.strings.items[1].text, /redacted secret/);
  assert.equal(a.strings.items[2].in, '<module>/jump');

  const hashed = Buffer.alloc(12); hashed.writeUInt32LE(3, 0); Buffer.from('0102030405060708', 'hex').copy(hashed, 4);
  const b = await pythonTool({ file: await put('b.pyc', pyc(3413, hashed, code38({ name: '<module>', filename: 'C:\\Users\\bob\\tool.py', consts: [mStr('eight'), mNone], globals: ['sys'] }))) });
  assert.equal(b.pythonVersion, '3.8'); assert.equal(b.codeLayout, '3.8-3.10');
  assert.equal(b.header.hashBased, true); assert.equal(b.header.checkSource, true); assert.equal(b.header.sourceHash, '0102030405060708');
  assert.equal(b.module.name, 'tool');

  const c = await pythonTool({ file: await put('c.pyc', pyc(3379, Buffer.alloc(8), code38({ name: '<module>', filename: 'old.py', globals: ['six'], kwonly: 'no-posonly' }))) });
  assert.equal(c.pythonVersion, '3.6'); assert.equal(c.header.size, 12); assert.equal(c.codeLayout, '3.0-3.7');
  assert.deepEqual(c.names.items, ['six']);
});

test('unknown magic and bare code objects are probed, and say so', async () => {
  const odd = await pythonTool({ file: await put('odd.pyc', pyc(4000, Buffer.alloc(12), appModule())) });
  assert.equal(odd.pythonVersion, 'unknown version');
  assert.equal(odd.magic.number, 4000);
  assert.match(odd.codeLayoutChosenBy, /probed/);
  assert.equal(odd.module.filename, SOURCE);
  const raw = await pythonTool({ file: await put('raw.bin', code38({ name: '<module>', filename: 'raw.py', globals: ['a', 'b'] })), action: 'code' });
  assert.equal(raw.kind, 'code-object'); assert.equal(raw.codeLayout, '3.8-3.10');
  const block = await pythonTool({ file: await put('block.pyc', pyc(3490, Buffer.alloc(12), appModule())) });
  assert.equal(block.pythonVersion, '3.11'); assert.match(block.versionNote, /block/);
});

test('truncated, empty and garbage input gives BAD_FORMAT', async () => {
  const whole = pyc(3495, Buffer.alloc(12), appModule());
  for (const cut of [5, 15, 40, whole.length - 9]) await rejectsWith(pythonTool({ file: await put(`cut${cut}.pyc`, whole.subarray(0, cut)) }), 'BAD_FORMAT');
  await rejectsWith(pythonTool({ file: await put('empty.bin', Buffer.alloc(0)) }), 'BAD_FORMAT');
  await rejectsWith(pythonTool({ file: await put('garbage.bin', Buffer.alloc(4096, 0x99)) }), 'BAD_FORMAT');
  await rejectsWith(pythonTool({ file: await put('ccc.bin', Buffer.alloc(300, 0x63)) }), 'BAD_FORMAT');
  await rejectsWith(pythonTool({ file: path.join(dir, 'missing.pyc') }), 'NOT_FOUND');
  await rejectsWith(pythonTool({ file: await put('x.pyc', whole), action: 'run' }), 'INVALID_ARGUMENT');
  await rejectsWith(pythonTool({ file: await put('y.pyc', whole), action: 'extract' }), 'INVALID_ARGUMENT');
  await rejectsWith(pythonTool({}), 'INVALID_ARGUMENT');
});

test('a damaged archive gives BAD_FORMAT or warnings, never a crash', async () => {
  const good = gameArchive();
  // cookie claims a longer archive than the file holds
  const lying = Buffer.from(good); lying.writeUInt32BE(good.length * 4, good.length - 88 + 8);
  await rejectsWith(pythonTool({ file: await put('lying.bin', lying) }), 'BAD_FORMAT');
  // cookie cut off after the magic
  await rejectsWith(pythonTool({ file: await put('short.bin', good.subarray(0, good.length - 80)) }), 'BAD_FORMAT');
  // a TOC entry with an impossible length stops the listing with a warning
  const tocAt = 130 + good.readUInt32BE(good.length - 88 + 12);
  const bad = Buffer.from(good); bad.writeUInt32BE(7, tocAt + bad.readUInt32BE(tocAt));
  const r = await pythonTool({ file: await put('badtoc.bin', bad) });
  assert.equal(r.counts.entries, 1);
  assert.match(r.warnings[0], /impossible length/);
  // a PYZ whose TOC is not marshal data is reported, the rest still lists
  const broken = buildArchive([['app', 's', appModule(), { compress: true }], ['PYZ-00.pyz', 'z', cat('PYZ\0', MAGIC_311, be32(12), Buffer.alloc(40, 0xee))]]);
  const b = await pythonTool({ file: await put('badpyz.bin', broken) });
  assert.equal(b.counts.pyzArchives, 0);
  assert.match(b.warnings[0], /PYZ PYZ-00\.pyz/);
});

test('readMarshal decodes the value types and keeps its guards', () => {
  const long = cat('l', i32(-3), Buffer.from([1, 0, 2, 0, 3, 0]));            // -(1 + 2·2^15 + 3·2^30)
  const dbl = Buffer.alloc(8); dbl.writeDoubleLE(2.5);
  const value = readMarshal(cat('[', i32(9), 'T', 'F', long, cat('g', dbl), cat('{', mStr('k'), mInt(7), '0'), cat('<', i32(1), mInt(1)), cat('u', i32(3), Buffer.from('é!')), mStr('shared', REF), mRef(0))).value;
  assert.deepEqual(value.slice(0, 4), [true, false, -(1 + 2 * 32768 + 3 * 1073741824), 2.5]);
  assert.deepEqual(value[4], { type: 'dict', entries: [['k', 7]] });
  assert.deepEqual(value[5], { type: 'set', items: [1] });
  assert.equal(value[6], 'é!'); assert.equal(value[7], 'shared'); assert.equal(value[8], 'shared');
  const big = readMarshal(cat('l', i32(5), Buffer.alloc(10, 0xff).map((b, i) => (i % 2 ? 0x7f : 0xff)))).value;
  assert.equal(big, (1n << 75n) - 1n);
  assert.throws(() => readMarshal(Buffer.alloc(2000, 0x29 /* ')' with count 0x29, forever */)), /nested deeper|ends early/);
  assert.throws(() => readMarshal(cat('(', i32(1000000), 'N')), /implausible length/);
  assert.throws(() => readMarshal(mRef(3)), /outside the refs table/);
  assert.throws(() => readMarshal(cat('c', Buffer.alloc(40))), /no code layout/);
  assert.throws(() => readMarshal(cat('Q')), /unknown marshal type/);
});
