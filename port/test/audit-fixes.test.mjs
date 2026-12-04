// Regression tests for the audit fixes: crashes on header-supplied lengths, path traversal, quadratic regexes,
// decompression bombs, extraction budgets, string caps, false "unchanged", the guard hooks, gzip detection,
// CLI flags, raw Node errors, MCP start-up, description length and redirects into private addresses.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tempDir, buildZip, buildTar, buildIl2cppMetadata, buildPe } from './helpers.mjs';

const home = await tempDir('rp-audit-home-');
process.env.REVERSEPORT_HOME = home;
const dir = await tempDir('rp-audit-');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const { RPError, readAt, decompress, damaged, MiB } = await import('../src/util.mjs');
const { callTool, tools } = await import('../src/tools.mjs');
const { archiveTool, portablePath } = await import('../src/archive.mjs');
const { extractSymbols } = await import('../src/symbols.mjs');
const { extractStrings, inspectBinary } = await import('../src/binary.mjs');
const { compare } = await import('../src/compare.mjs');
const { decide, isLoopback, calledTools } = await import('../hooks/guard.mjs');
const { parseArgs } = await import('../cli.mjs');
const { createRelay } = await import('../src/relay.mjs');
const { httpGet, setLookupResolver, isPrivateIp } = await import('../src/lookup.mjs');
const { safeFileName, isInside } = await import('../src/workspace.mjs');

const u32 = n => { const b = Buffer.alloc(4); b.writeUInt32LE(n >>> 0); return b; };
const write = async (name, data) => { const f = path.join(dir, name); await fs.mkdir(path.dirname(f), { recursive: true }); await fs.writeFile(f, data); return f; };
const exists = f => fs.access(f).then(() => true, () => false);
const code = c => e => e instanceof RPError && e.code === c;

/** A one-entry zip whose directory declares `declared` bytes while the entry really inflates to `real`. */
function lyingZip(name, real, declared) {
  const comp = zlib.deflateRawSync(real), n = Buffer.from(name);
  const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(8, 8); lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(declared, 22); lh.writeUInt16LE(n.length, 26);
  const cd = Buffer.alloc(46); cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6); cd.writeUInt16LE(8, 10); cd.writeUInt32LE(comp.length, 20); cd.writeUInt32LE(declared, 24); cd.writeUInt16LE(n.length, 28);
  const eocd = Buffer.alloc(22); eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(1, 8); eocd.writeUInt16LE(1, 10); eocd.writeUInt32LE(46 + n.length, 12); eocd.writeUInt32LE(30 + n.length + comp.length, 16);
  return Buffer.concat([lh, n, comp, cd, n, eocd]);
}

// ------------------------------------------------------------------------------------------------ 1. readAt
test('readAt clamps to the file and refuses impossible offsets and lengths', async () => {
  const f = await write('ten.bin', Buffer.from('0123456789'));
  assert.equal((await readAt(f, 4, 1e12)).toString(), '456789', 'a length past the end is clamped, also when it is over 2 GiB');
  assert.equal((await readAt(f, 0, 0xffffffff)).length, 10);
  assert.equal((await readAt(f, 100, 5)).length, 0);
  for (const [o, l] of [[-1, 5], [0, -5], [0, NaN], [1.5, 2], [0, Infinity], [2 ** 60, 1]]) await assert.rejects(readAt(f, o, l), code('BAD_FORMAT'), `offset ${o} length ${l}`);
});

test('header lengths larger than the file are BAD_FORMAT, not a native abort (asar, FSB5, Wwise)', async () => {
  const asar = Buffer.alloc(32); asar.writeUInt32LE(4, 0); asar.writeUInt32LE(8, 4); asar.writeUInt32LE(4, 8); asar.writeUInt32LE(0xffffffff, 12); asar.write('{"files":{}}', 16);
  const fsb = Buffer.alloc(64); fsb.write('FSB5', 0); fsb.writeUInt32LE(1, 4); fsb.writeUInt32LE(1, 8); fsb.writeUInt32LE(0xfffffff0, 12);
  const bnk = Buffer.alloc(40); bnk.write('BKHD', 0); bnk.writeUInt32LE(8, 4); bnk.write('DIDX', 16); bnk.writeUInt32LE(0xfffffff0, 20);
  for (const [name, data, says] of [['app.asar', asar, /file list is 4294967295 bytes/], ['music.fsb', fsb, /sample table \(4294967280 bytes\)/], ['Init.bnk', bnk, /DIDX says it is 4294967280 bytes/]]) {
    await assert.rejects(archiveTool({ file: await write(`huge/${name}`, data) }), e => e.code === 'BAD_FORMAT' && says.test(e.message), name);
  }
});

// ------------------------------------------------------------------------------------------------ 2. traversal
test('re_il2cpp: an assembly name from the metadata never leaves the output folder; each game gets its own folder', async () => {
  const evil = '../../../victim/Pwned.dll';
  const meta = buildIl2cppMetadata({ types: [[evil, 'Game', 'Player', ['Update']], ['Assembly-CSharp.dll', 'Game', 'Enemy', ['Start']]] });
  const a = await write('GameA_Data/il2cpp_data/Metadata/global-metadata.dat', meta);
  const b = await write('GameB_Data/il2cpp_data/Metadata/global-metadata.dat', meta);
  const ra = await callTool('re_il2cpp', { file: a }), rb = await callTool('re_il2cpp', { file: b });
  assert.equal(ra.written.length, 2, 'the unsafe name does not abort the run');
  for (const w of [...ra.written, ...rb.written]) assert.ok(isInside(w, home), `${w} is inside the workspace`);
  assert.equal(await exists(path.join(home, '..', 'victim', 'Pwned.cs')), false);
  assert.equal(ra.renamed.length, 1);
  assert.equal(ra.renamed[0].assembly, evil);
  assert.doesNotMatch(ra.renamed[0].writtenAs, /[\\/]/);
  assert.ok(ra.written.some(w => path.basename(w) === 'Assembly-CSharp.cs'), 'a safe name is kept as it is');
  assert.notEqual(path.dirname(ra.written[0]), path.dirname(rb.written[0]), 'two games with the standard layout do not share a folder');
  assert.match(path.basename(path.dirname(ra.written[0])), /^GameA_Data-[0-9a-f]{8}$/);
  // an explicit out folder is still honoured, and names stay inside it
  const out = path.join(dir, 'il2cpp-out');
  const ro = await callTool('re_il2cpp', { file: a, out });
  for (const w of ro.written) assert.ok(isInside(w, out));
});

test('port_shader and port_draft: name is a file name, never a path', async () => {
  const s = await callTool('port_shader', { content: 'shader_type canvas_item;\nvoid fragment(){ COLOR = vec4(1.0); }', to: 'threejs', name: '../../victim/escaped' });
  assert.ok(isInside(s.file, path.join(home, 'shaders')), s.file);
  assert.equal(s.nameChanged.from, '../../victim/escaped');
  assert.doesNotMatch(s.nameChanged.to, /[\\/]/);
  const ok = await callTool('port_shader', { content: 'shader_type canvas_item;\nvoid fragment(){ COLOR = vec4(1.0); }', to: 'threejs', name: 'glow' });
  assert.equal(path.basename(ok.file), 'glow.js');
  assert.equal(ok.nameChanged, undefined);
  const gd = await write('player.gd', 'extends Node\nfunc _ready():\n\tpass\n');
  const d = await callTool('port_draft', { file: gd, to: 'unity', name: '../../victim/Escaped' });
  assert.ok(isInside(d.file, path.join(home, 'drafts')), d.file);
  assert.match(path.basename(d.file), /^[A-Za-z_]\w*\.cs$/);
  assert.match(d.draft, new RegExp(`class ${d.nameChanged.to}\\b`), 'the class in the draft has the safe name too');
  assert.equal((await callTool('port_draft', { file: gd, to: 'unity', name: 'Hero' })).nameChanged, undefined);
  assert.equal(await exists(path.join(home, '..', 'victim')), false);
  assert.deepEqual(safeFileName('CON.txt'), { name: '_CON.txt', changed: true });
  assert.deepEqual(safeFileName('ok-name_1.cs'), { name: 'ok-name_1.cs', changed: false });
});

// ------------------------------------------------------------------------------------------------ 3. regexes
test('re_symbols patterns stay linear on 300 KB adversarial input', () => {
  const N = 300_000;
  const rep = s => s.repeat(Math.ceil(N / s.length));
  const cases = [
    ['lua', `data = "${rep('0123456789abcdef')}"`], ['lua', rep('a.')], ['lua', `require${rep(' ')}`],
    ['javascript', rep(' ')], ['javascript', `x\n${rep(' ')}x`], ['javascript', rep(`${' '.repeat(200)}\n`)], ['javascript', `function${rep(' ')}`], ['javascript', `import ${rep(' ')}`], ['javascript', rep('import \n')], ['javascript', `  f() :${rep(' ')}`],
    ['typescript', rep('const x: ')], ['typescript', rep('const x = (')],
    ['csharp', rep('\n')], ['csharp', rep('[a]')], ['csharp', rep('a<')], ['csharp', `A f()${rep('\n')}`], ['csharp', rep('class A(\n')],
    ['cpp', rep(' \n')], ['cpp', `class A :${rep(' ')}`], ['cpp', rep('void f((\n')],
    ['python', rep('\n')], ['python', rep('class A(\n')],
    ['java', rep('public \n')], ['java', rep('@a\n')], ['java', `@a${rep('a')}`],
    ['go', rep('import (\n')], ['rust', rep('use a\n')], ['shader', rep('#include <')], ['renpy', rep(' \n')], ['gdscript', rep('func a(\n')],
  ];
  for (const [lang, text] of cases) {
    const t = performance.now();
    extractSymbols(text, lang);
    const ms = performance.now() - t;
    assert.ok(ms < 2000, `${lang} ${JSON.stringify(text.slice(0, 24))}… took ${Math.round(ms)} ms`);
  }
});

test('re_symbols still finds what the patterns are for', () => {
  const lua = extractSymbols('local M = {}\nM.run = function(a)\nend\nfunction M:stop()\nend\nlocal x = require("util.misc")\n-- tail --[[ never closed\n', 'lua');
  assert.deepEqual(lua.functions.map(f => [f.qualified ?? f.name, f.line]), [['M:stop', 4], ['M.run', 2]]);
  assert.deepEqual(lua.deps.map(d => d.spec), ['util.misc']);
  const js = extractSymbols("import a, { b } from 'x';\nimport {\n  c,\n  d\n} from \"y\";\nexport * from './z';\nclass K {\n\n  async  run(a, b) {\n  }\n  *gen() {}\n  get v(): { a: number } {\n    return 1;\n  }\n}\nfunction* walk () {}\nconst f = async (a) => 1;\nfunctionBodies(1);\n", 'typescript');
  assert.deepEqual(js.deps.map(d => d.spec), ['x', 'y', './z']);
  assert.deepEqual(js.functions.map(f => [f.name, f.line]), [['walk', 16], ['f', 17], ['run', 9], ['gen', 11], ['v', 12]], 'a method is reported on its own line, and "functionBodies(" is not a function');
  const py = extractSymbols('from a import b\nfrom .c import (d,\n  e)\nimport os, sys as s\n', 'python');
  assert.deepEqual(py.deps.map(d => d.spec), ['os', 'sys', 'a', '.c'], 'an import after a from-import is not swallowed');
  const cs = extractSymbols('using System;\nnamespace G {\n  public class P : Node {\n    [Export] public int Speed = 3;\n\n    public override void _Ready()\n    {\n    }\n    public Dictionary<string, List<int>> Map(int a) where T : class\n    {\n    }\n  }\n}\n', 'csharp');
  assert.deepEqual(cs.functions.map(f => f.name), ['_Ready', 'Map']);
  assert.deepEqual(cs.exports, ['Speed']);
  const cpp = extractSymbols('#include "a.h"\n#include <vector>\nclass GAME_API Foo final : public Bar, public Baz {\n};\nvoid Foo::run(int a, std::function<void(int)> cb) const {\n}\n', 'cpp');
  assert.deepEqual(cpp.classes.map(c => [c.name, c.extends]), [['Foo', 'Bar']]);
  assert.deepEqual(cpp.functions.map(f => f.qualified), ['Foo::run']);
  assert.deepEqual(cpp.deps.map(d => d.spec), ['a.h', 'vector']);
  const java = extractSymbols('package a.b;\nimport java.util.List;\npublic class A {\n  @Override\n  public static <T> List<T> run(int a) throws Exception {\n  }\n}\n', 'java');
  assert.deepEqual(java.functions.map(f => f.name), ['run']);
  const lone = extractSymbols(`x = 1\n${'y = 2\n'.repeat(50)}--[[ never closed\nfunction late() end\n`, 'lua');
  assert.deepEqual(lone.functions, [], 'an unclosed long comment runs to the end of the file (and the scan ends)');
});

// ------------------------------------------------------------------------------------------------ 4. decompression
test('decompress: an output cap gives TOO_LARGE that names the cap; damaged data gives BAD_FORMAT', () => {
  const big = Buffer.alloc(3 * MiB);
  for (const [kind, packed] of [['inflate', zlib.deflateSync(big)], ['inflateRaw', zlib.deflateRawSync(big)], ['gunzip', zlib.gzipSync(big)], ['unzip', zlib.gzipSync(big)], ['brotli', zlib.brotliCompressSync(big)]]) {
    assert.throws(() => decompress(kind, packed, { max: MiB, what: 'The test data' }), e => e.code === 'TOO_LARGE' && /more than the 1 MiB cap/.test(e.message) && e.details.cap === MiB, kind);
    assert.equal(decompress(kind, packed, { max: 4 * MiB }).length, big.length);
  }
  const bad = Buffer.concat([Buffer.from([0x78, 0x9c]), Buffer.alloc(40, 0xff)]);
  assert.throws(() => decompress('inflate', bad, { max: MiB }), e => e.code === 'BAD_FORMAT' && /did not decompress/.test(e.message) && !!e.details.cause);
  assert.throws(() => decompress('gunzip', zlib.gzipSync(Buffer.from('hello')).subarray(0, 12), { max: MiB }), code('BAD_FORMAT'));
});

test('a compressed SWF that unpacks past its declared length is refused, and a damaged one is BAD_FORMAT', async () => {
  const bomb = Buffer.concat([Buffer.from('CWS\x0a', 'latin1'), u32(100), zlib.deflateSync(Buffer.alloc(8 * MiB))]);
  await assert.rejects(archiveTool({ file: await write('bomb.swf', bomb) }), e => e.code === 'TOO_LARGE' && /cap/.test(e.message));
  const broken = Buffer.concat([Buffer.from('CWS\x0a', 'latin1'), u32(100), Buffer.from([0x78, 0x9c]), Buffer.alloc(64, 0xee)]);
  await assert.rejects(archiveTool({ file: await write('broken.swf', broken) }), code('BAD_FORMAT'));
});

// ------------------------------------------------------------------------------------------------ 5. zip budget
test('zip extraction counts the bytes it really writes, not the size the directory declares', async () => {
  const file = await write('bomb.zip', lyingZip('big.bin', Buffer.alloc(8 * MiB), 10));
  const out = path.join(dir, 'bomb-out');
  const r = await archiveTool({ file, action: 'extract', out, maxBytes: MiB });
  assert.equal(r.extracted, 0);
  assert.equal(r.bytes, 0);
  assert.equal(r.skipped.length, 1);
  assert.match(r.skipped[0].reason, /more than its declared 10 bytes.*1 MiB extraction budget.*partial file was deleted/);
  assert.equal(await exists(path.join(out, 'big.bin')), false, 'the partial file is gone');
  // Inside the budget the entry is written, and the answer reports the real size next to the declared one.
  const fits = await archiveTool({ file: await write('lies.zip', lyingZip('real.bin', Buffer.alloc(50_000, 7), 10)), action: 'extract', out: path.join(dir, 'lies-out') });
  assert.equal(fits.bytes, 50_000);
  assert.deepEqual([fits.files[0].size, fits.files[0].declaredSize], [50_000, 10]);
  assert.equal((await fs.stat(fits.files[0].file)).size, 50_000);
  // A damaged entry is skipped with its reason; the entries after it are still written.
  const mixed = buildZip({ 'a.txt': 'A'.repeat(200), 'b.txt': 'B'.repeat(200) });
  mixed.fill(0xff, 30 + 5, 30 + 5 + 4); // the deflate stream of a.txt
  const d = await archiveTool({ file: await write('damaged.zip', mixed), action: 'extract', out: path.join(dir, 'damaged-out') });
  assert.deepEqual(d.files.map(f => f.path), ['b.txt']);
  assert.match(d.skipped[0].reason, /did not decompress/);
});

// ------------------------------------------------------------------------------------------------ 6. strings cap
test('strings.match filters before the cap, and a cap that was hit is reported', async () => {
  const many = Buffer.concat([...Array.from({ length: 50 }, (_, i) => Buffer.from(`filler_${String(i).padStart(3, '0')}\0`)), Buffer.from('NEEDLE_IN_THE_TAIL\0')]);
  const capped = extractStrings(many, { max: 10, match: 'needle' });
  assert.deepEqual(capped.items.map(s => s.text), ['NEEDLE_IN_THE_TAIL']);
  assert.equal(capped.capped, undefined);
  const cut = extractStrings(many, { max: 10 });
  assert.deepEqual([cut.items.length, cut.total, cut.capped], [10, 51, true]);
  const both = extractStrings(many, { max: 5, select: t => t.startsWith('NEEDLE'), selectMax: 5 });
  assert.deepEqual([both.items.length, both.selected.length, both.selectedTotal], [5, 1, 1]);
  // through the tool: a match that sits after the first 300 000 strings is still found
  const parts = [];
  for (let i = 0; i < 300_050; i++) parts.push(Buffer.from(`s${i.toString(36).padStart(5, '0')}\0`));
  parts.push(Buffer.from('SECRET_API_KEY=hunter2\0'), Buffer.from('L\0i\0c\0e\0n\0s\0e\0 \0S\0e\0r\0v\0e\0r\0\0\0', 'latin1'));
  const exe = await write('strings.exe', buildPe({ sections: [{ name: '.text', data: Buffer.alloc(64, 0x90) }, { name: '.rdata', data: Buffer.concat(parts) }] }));
  for (const [match, want] of [['SECRET_API_KEY', 'SECRET_API_KEY=hunter2'], ['License Server', 'License Server']]) {
    const r = await inspectBinary({ file: exe, strings: { match } });
    assert.equal(r.strings.matching, 1, match);
    assert.match(r.strings.items[0].text, new RegExp(want));
  }
  const all = await inspectBinary({ file: exe, strings: { raw: true, min: 5, limit: 1 } });
  assert.equal(all.strings.capped, true, 'more matching strings than the cap keeps: said so');
  assert.ok(all.strings.matching > 300_000);
  const part = await inspectBinary({ file: await write('two-meg.bin', Buffer.concat([Buffer.alloc(MiB, 0x41), Buffer.alloc(MiB + 10, 0x42)])), strings: { maxMB: 1 } });
  assert.equal(part.strings.capped, true);
  assert.match(part.strings.note, /first 1 MiB/);
});

// ------------------------------------------------------------------------------------------------ 7. compare
test('re_compare: a same-size change inside an archive is "changed" (ZIP CRC-32), never silently unchanged', async () => {
  const a = await write('v1.zip', buildZip({ 'config.json': '{"godMode":false,"lives":3}', 'classes.dex': 'AAAA-original-code', 'same.txt': 'same' }));
  const b = await write('v2.zip', buildZip({ 'config.json': '{"godMode":true ,"lives":9}', 'classes.dex': 'BBBB-patched--code', 'same.txt': 'same' }));
  const r = await compare({ a, b });
  assert.equal(r.kind, 'archives');
  assert.deepEqual(r.changed.items.map(c => c.path).sort(), ['classes.dex', 'config.json']);
  assert.equal(r.summary.unverified, undefined);
  // tar keeps no checksum per entry: same-size entries are named as not compared, not as unchanged
  const ta = await write('v1.tar', buildTar({ 'a.txt': 'aaaa', 'b.txt': 'bbbb' })), tb = await write('v2.tar', buildTar({ 'a.txt': 'aaaa', 'b.txt': 'BBBB' }));
  const t = await compare({ a: ta, b: tb });
  assert.equal(t.summary.changed, 0);
  assert.equal(t.summary.unverified, 2);
  assert.match(t.note, /neither "changed" nor "unchanged"/);
});

test('re_compare: large same-size files are compared in full, not on three samples', async () => {
  const SIZE = 65 * MiB; // sparse files: over the old 64 MiB sampling limit, nearly free on disk
  const make = async (name, patch) => {
    const f = path.join(dir, name);
    await fs.mkdir(path.dirname(f), { recursive: true });
    const fh = await fs.open(f, 'w');
    try { await fh.truncate(SIZE); if (patch) await fh.write(Buffer.from(patch), 0, patch.length, 10 * MiB + 123); } finally { await fh.close(); }
  };
  await make('big-a/Game.bin'); await make('big-b/Game.bin', 'PATCHED: licence check removed');
  await make('big-a/Same.bin'); await make('big-b/Same.bin');
  const r = await compare({ a: path.join(dir, 'big-a'), b: path.join(dir, 'big-b') });
  assert.deepEqual(r.changed.items.map(c => c.file), ['Game.bin']);
  assert.deepEqual(r.summary, { added: 0, removed: 0, changed: 1, unchanged: 1 });
});

// ------------------------------------------------------------------------------------------------ 8. guard
test('guard: wrapped tool calls are judged by the tool they run', () => {
  assert.equal(decide('engine_call', { tool: 'start_frida_session', arguments: { target: 'game.exe' } })?.decision, 'ask');
  assert.match(decide('engine_call', { tool: 'start_frida_session', arguments: {} }).reason, /start_frida_session \(called through engine_call\)/);
  assert.equal(decide('run_batch', { calls: [{ tool: 're_scan', arguments: {} }, { tool: 'install_adb_package', arguments: { apk: 'x.apk' } }] })?.decision, 'ask');
  assert.equal(decide('run_batch', { calls: [{ tool: 'engine_call', arguments: { tool: 'capture_network', arguments: {} } }] })?.decision, 'ask', 'nested wrappers too');
  assert.equal(decide('engine_call', { tool: 'mcp__reverseport__gdb_console', arguments: {} })?.decision, 'ask');
  assert.equal(decide('engine_call', { tool: 'search_strings', arguments: { query: 'x' } }), null);
  assert.equal(decide('run_batch', { calls: [{ tool: 're_scan', arguments: { path: '/g' } }] }), null);
  assert.equal(decide('port_shader', { name: 'capture_glow', tool: 'start_frida_session' }), null, 'only the wrappers are unwrapped');
  assert.deepEqual(calledTools('run_batch', { calls: [{ tool: 'a' }, { tool: 'engine_call', arguments: { tool: 'b' } }] }), ['run_batch', 'a', 'engine_call', 'b']);
  assert.equal(decide('run_batch', { calls: [{ tool: 'list_browser_targets', arguments: { cdp_endpoint: 'ws://evil.example:9222' } }] })?.decision, 'deny');
});

test('guard: loopback means the parsed host, not a text prefix', () => {
  for (const ok of ['ws://127.0.0.1:9222', 'http://127.8.9.10/json', 'localhost:9229', 'ws://LOCALHOST:1/x', 'ws://[::1]:9222', 'http://[::ffff:127.0.0.1]:9222', '127.0.0.1:9222']) assert.equal(isLoopback(ok), true, ok);
  for (const bad of ['ws://127.0.0.1.evil.example:9222', 'http://127.evil.example', 'ws://localhost.evil.example', 'ws://127.0.0.1@evil.example:9222', 'ws://evil.example/127.0.0.1', 'ws://10.0.0.5:9222', 'ws://[::2]:1', 'ws://[2001:db8::1]:1', 'not a url at all']) assert.equal(isLoopback(bad), false, bad);
  assert.equal(decide('list_browser_targets', { cdp_endpoint: 'ws://127.0.0.1.evil.example:9222' })?.decision, 'deny');
  assert.equal(decide('list_browser_targets', { cdp_endpoint: 'ws://127.0.0.1:9222' }), null);
});

// ------------------------------------------------------------------------------------------------ 9. gzip
test('a gzip is a tar.gz only with a tar header, Unity web data when it holds it, else one gzip file', async () => {
  const json = JSON.stringify({ level: 1, data: 'x'.repeat(5000) });
  const plain = await write('gz/level.json.gz', zlib.gzipSync(json));
  const r = await archiveTool({ file: plain });
  assert.equal(r.format, 'gzip');
  assert.equal(r.inner.name, 'level.json');
  assert.equal(typeof r.inner.format, 'string');
  assert.deepEqual(r.entries.map(e => [e.path, e.size]), [['level.json', json.length]]);
  assert.match(r.next, /action: "extract"/);
  const ex = await archiveTool({ file: plain, action: 'extract', out: path.join(dir, 'gz-out') });
  assert.equal(await fs.readFile(path.join(dir, 'gz-out', 'level.json'), 'utf8'), json);
  assert.equal(ex.bytes, json.length);
  const small = await archiveTool({ file: plain, action: 'extract', out: path.join(dir, 'gz-out-small'), maxBytes: 100 });
  assert.equal(small.extracted, 0, 'the budget holds for a gzip too');
  const tgz = await archiveTool({ file: await write('gz/pack.tar.gz', buildTar({ 'a/one.txt': 'one', 'two.txt': 'two' }, { gzip: true })) });
  assert.equal(tgz.format, 'tar.gz');
  assert.deepEqual(tgz.entries.map(e => e.path), ['a/one.txt', 'two.txt']);
  // Unity WebGL data behind gzip (.data.gz and .unityweb) is read as Unity web data
  const files = { 'data.unity3d': Buffer.from('UnityFS-ish'), 'StreamingAssets/config.json': Buffer.from('{"a":1}') };
  const magic = Buffer.from('UnityWebData1.0\0'), table = Object.keys(files).map(n => Buffer.from(n));
  const headerSize = magic.length + 4 + table.reduce((s, t) => s + 12 + t.length, 0);
  let off = headerSize;
  const rows = table.map((t, i) => { const d = Object.values(files)[i]; const row = Buffer.concat([u32(off), u32(d.length), u32(t.length), t]); off += d.length; return row; });
  const blob = Buffer.concat([magic, u32(headerSize), ...rows, ...Object.values(files)]);
  for (const name of ['Build/game.data.gz', 'Build/game.data.unityweb', 'Build/other.gz']) {
    const u = await archiveTool({ file: await write(`gz/${name}`, zlib.gzipSync(blob)) });
    assert.equal(u.format, 'unity-webgl-data', name);
    assert.deepEqual(u.entries.map(e => e.path), Object.keys(files));
  }
  const ux = await archiveTool({ file: path.join(dir, 'gz/Build/game.data.gz'), action: 'extract', out: path.join(dir, 'unity-out') });
  assert.equal(await fs.readFile(path.join(dir, 'unity-out', 'StreamingAssets/config.json'), 'utf8'), '{"a":1}');
  assert.equal(ux.extracted, 2);
  await assert.rejects(archiveTool({ file: await write('gz/cut.gz', zlib.gzipSync(json).subarray(0, 10)) }), code('BAD_FORMAT'));
});

// ------------------------------------------------------------------------------------------------ 10. extraction
test('extract: an unsafe name is skipped with its reason, the rest is written; truncation says how to get the rest', async () => {
  const file = await write('mixed.zip', buildZip({ 'a.txt': 'A', '../evil.txt': 'E', 'z.txt': 'Z' }));
  const out = path.join(dir, 'mixed-out');
  const r = await archiveTool({ file, action: 'extract', out });
  assert.deepEqual(r.files.map(f => f.path), ['a.txt', 'z.txt']);
  assert.deepEqual(r.skipped.map(s => s.path), ['../evil.txt']);
  assert.match(r.skipped[0].reason, /unsafe name/);
  assert.equal(await exists(path.join(dir, 'evil.txt')), false);
  assert.equal(r.truncated, undefined);
  const many = {};
  for (let i = 0; i < 12; i++) many[`f/${String(i).padStart(2, '0')}.txt`] = 'x';
  const big = await write('many.zip', buildZip(many));
  const part = await archiveTool({ file: big, action: 'extract', out: path.join(dir, 'many-out'), limit: 5 });
  assert.deepEqual([part.extracted, part.notInSelection, part.truncated], [5, 7, true]);
  assert.match(part.next, /first 5 of 12 .*limit: 12/);
  const whole = await archiveTool({ file: big, action: 'extract', out: path.join(dir, 'many-out-2'), limit: 12 });
  assert.deepEqual([whole.extracted, whole.truncated, whole.next], [12, undefined, undefined]);
});

test('extract: names Windows cannot write are made portable on every platform, the manifest keeps the original', async () => {
  const names = ['dir/a:b?.txt', 'CON.txt', 'x/NUL', 'q<1>|"2"*.bin', 'trail. ', 'a_b_.txt', 'dir/a_b_.txt'];
  const file = await write('winnames.zip', buildZip(Object.fromEntries(names.map(n => [n, `data of ${n}`]))));
  const out = path.join(dir, 'win-out');
  const r = await archiveTool({ file, action: 'extract', out });
  assert.deepEqual(r.skipped, []);
  assert.deepEqual(r.files.map(f => f.path), names, 'the original names are reported');
  const written = Object.fromEntries(r.files.map(f => [f.path, f.writtenAs ?? f.path]));
  assert.deepEqual(written, { 'dir/a:b?.txt': 'dir/a_b_.txt', 'CON.txt': '_CON.txt', 'x/NUL': 'x/_NUL', 'q<1>|"2"*.bin': 'q_1___2__.bin', 'trail. ': 'trail__', 'a_b_.txt': 'a_b_.txt', 'dir/a_b_.txt': 'dir/a_b_~2.txt' });
  for (const f of r.files) {
    assert.doesNotMatch(path.relative(out, f.file), /[<>:"|?*]|(^|[\\/])(con|nul)(\.|$)/i);
    assert.equal(await fs.readFile(f.file, 'utf8'), `data of ${f.path}`, 'two names that become the same never overwrite each other');
  }
  assert.equal(portablePath('res://scenes/Main.tscn'), 'scenes/Main.tscn');
  assert.equal(portablePath('com1.log/LPT9'), '_com1.log/_LPT9');
  assert.equal(portablePath('../up'), '../up', '".." is left for safeJoin to refuse');
});

// ------------------------------------------------------------------------------------------------ 11. CLI flags
test('CLI: a boolean flag does not eat the next word; a string flag accepts text that starts with dashes', () => {
  assert.deepEqual(parseArgs('re_archive', ['--manifest', 'app.apk']), { manifest: true, file: 'app.apk' });
  assert.deepEqual(parseArgs('re_archive', ['app.apk', '--manifest', 'false', '--limit', '5']), { manifest: false, limit: 5, file: 'app.apk' });
  assert.deepEqual(parseArgs('re_archive', ['--manifest', 'true', 'app.apk']), { manifest: true, file: 'app.apk' });
  assert.deepEqual(parseArgs('re_archive', ['--manifest=false', 'app.apk']), { manifest: false, file: 'app.apk' });
  assert.deepEqual(parseArgs('port_write', ['p1', 'u1', '--content', '--- a/file\n+++ b/file', '--copy']), { content: '--- a/file\n+++ b/file', copy: true, planId: 'p1', unit: 'u1' });
  assert.deepEqual(parseArgs('port_write', ['p1', 'u1', '--content', '-- comment']), { content: '-- comment', planId: 'p1', unit: 'u1' });
  assert.deepEqual(parseArgs('re_archive', ['a.zip', '--match', '--limit', '5']), { match: true, limit: 5, file: 'a.zip' }, 'a word shaped like a flag is still the next flag');
  assert.deepEqual(parseArgs('re_binary', ['x.exe', '--strings.match', '*.dll', '--json']), { strings: { match: '*.dll' }, file: 'x.exe' });
});

// ------------------------------------------------------------------------------------------------ 12. raw errors
test('damaged files give BAD_FORMAT with a helpful message, not a raw RangeError/TypeError/SyntaxError', async () => {
  const badJson = Buffer.from('{"files": {not json');
  const asar = Buffer.concat([u32(4), u32(badJson.length + 8), u32(badJson.length + 4), u32(badJson.length), badJson]);
  await assert.rejects(archiveTool({ file: await write('raw/app.asar', asar) }), e => e.code === 'BAD_FORMAT' && /not valid JSON/.test(e.message));
  await assert.rejects(callTool('port_scene', { file: await write('raw/empty.tscn', '[gd_scene load_steps=1 format=3]\n'), to: 'unity' }), e => e.code === 'BAD_FORMAT' && /has no nodes/.test(e.message));
  await assert.rejects(callTool('port_scene', { file: await write('raw/blank.tscn', ''), to: 'threejs' }), e => e instanceof RPError);
  // a truncated metadata file, and paks whose index points at junk: an RPError either way
  const cut = buildIl2cppMetadata().subarray(0, 120);
  await assert.rejects(callTool('re_il2cpp', { file: await write('raw/Metadata/global-metadata.dat', cut) }), e => e instanceof RPError);
  const footer = Buffer.concat([Buffer.from([0xe1, 0x12, 0x6f, 0x5a]), u32(3), Buffer.from(new BigUint64Array([4n, 60n]).buffer), Buffer.alloc(20)]);
  const pak = Buffer.concat([Buffer.alloc(4), u32(1), Buffer.from([0]), u32(100000), Buffer.alloc(60, 0x11), footer]);
  await archiveTool({ file: await write('raw/junk.pak', pak) }).then(r => assert.equal(r.format, 'unreal-pak'), e => assert.ok(e instanceof RPError, `${e.name}: ${e.message}`));
  // the last-resort net
  const net = damaged(new RangeError('The value of "offset" is out of range.'), 'the input');
  assert.equal(net.code, 'BAD_FORMAT');
  assert.match(net.message, /looks damaged, cut short or is not the expected format/);
  assert.equal(net.details.cause, 'RangeError: The value of "offset" is out of range.');
  for (const E of [TypeError, SyntaxError]) assert.equal(damaged(new E('x')).code, 'BAD_FORMAT');
  const own = new RPError('NOT_FOUND', 'gone'), other = new Error('boom');
  assert.equal(damaged(own), own);
  assert.equal(damaged(other), other, 'other errors are not relabelled');
});

// ------------------------------------------------------------------------------------------------ 13. MCP start-up
function session(env) {
  const child = spawn(process.execPath, [path.join(ROOT, 'mcp.mjs')], { env: { ...process.env, REVERSEPORT_HOME: home, ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
  const seen = [], waiters = [];
  let out = '';
  child.stdout.on('data', d => {
    out += d;
    let i;
    while ((i = out.indexOf('\n')) >= 0) {
      const msg = JSON.parse(out.slice(0, i));
      out = out.slice(i + 1);
      seen.push(msg);
      for (const w of [...waiters]) if (w.match(msg)) { waiters.splice(waiters.indexOf(w), 1); w.resolve(msg); }
    }
  });
  const next = (match, ms = 20000) => {
    const hit = seen.find(match);
    if (hit) return Promise.resolve(hit);
    return new Promise((resolve, reject) => { waiters.push({ match, resolve }); setTimeout(() => reject(new Error(`timeout; seen ${JSON.stringify(seen).slice(0, 600)}`)), ms).unref(); });
  };
  const send = m => child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...m })}\n`);
  const call = (id, method, params) => { send({ id, method, params }); return next(m => m.id === id && m.method === undefined); };
  return { child, seen, send, next, call, close: () => new Promise(resolve => { // stdin ends as a client's would: the server stops its engine, also one that is still starting
    const t = setTimeout(() => child.kill('SIGKILL'), 5000);
    child.once('exit', () => { clearTimeout(t); resolve(); });
    child.stdin.end();
  }) };
}
const INIT = { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'audit-test', version: '1' } };
const FAKE = pathToFileURL(path.join(ROOT, 'test', 'fixtures', 'engine', 'fake-engine.mjs')).href;

test('MCP: an engine that never answers does not hold up initialize, and ping answers first', async () => {
  const s = session({ REVERSEPORT_ENGINE_COMMAND: JSON.stringify([process.execPath, '-e', 'setInterval(() => {}, 1000)']), REVERSEPORT_ENGINE_WAIT_MS: '1500' });
  try {
    s.send({ id: 1, method: 'initialize', params: INIT });
    s.send({ id: 2, method: 'ping' });
    const init = await s.next(m => m.id === 1);
    assert.deepEqual(s.seen.filter(m => m.id !== undefined).map(m => m.id), [2, 1], 'ping was answered while initialize was still waiting for the engine');
    assert.equal(init.result.serverInfo.name, 'reverseport');
    assert.ok(init.result.capabilities.tools.listChanged);
    s.send({ method: 'notifications/initialized' });
    const list = await s.call(3, 'tools/list', {});
    assert.ok(list.result.tools.some(t => t.name === 're_scan'), 'the local tools are there at once');
    const local = await s.call(4, 'tools/call', { name: 'port_convert', arguments: { from: 'godot', to: 'unreal', position: [1, 2, 3] } });
    assert.equal(local.result.isError, false, 'local tools work while the engine is still starting');
  } finally { await s.close(); }
  assert.equal(s.child.signalCode, null, 'the server ended by itself, so the engine that was still starting was stopped with it');
});

test('MCP: a slow engine arrives later with tools/list_changed; a call to it meanwhile waits for it', async () => {
  const s = session({ REVERSEPORT_ENGINE_COMMAND: JSON.stringify([process.execPath, '-e', 'setTimeout(() => import(process.env.RP_TEST_ENGINE), 2500)']), RP_TEST_ENGINE: FAKE, REVERSEPORT_ENGINE_WAIT_MS: '100' });
  try {
    const init = await s.call(1, 'initialize', INIT);
    assert.ok(init.result.capabilities.prompts, 'what the engine will bring is advertised');
    s.send({ method: 'notifications/initialized' });
    const before = (await s.call(2, 'tools/list', {})).result.tools.map(t => t.name);
    assert.ok(before.includes('re_scan') && !before.includes('engine_tools'), 'answered before the engine was there');
    const early = await s.call(3, 'tools/call', { name: 'decompile', arguments: { address: '0x1' } });
    assert.equal(early.result.content[0].text, 'code at 0x1', 'the call waited for the engine instead of failing');
    await s.next(m => m.method === 'notifications/tools/list_changed');
    const after = (await s.call(4, 'tools/list', {})).result.tools.map(t => t.name);
    assert.ok(after.includes('engine_tools') && after.includes('engine_call'));
  } finally { await s.close(); }
});

// ------------------------------------------------------------------------------------------------ 14. descriptions
test('MCP tools/list never sends a description over 1024 characters; the full text stays in the tool surface', async () => {
  assert.ok(tools.some(t => t.description.length > 1024), 'some full descriptions are longer than the MCP list allows');
  for (const profile of ['standard', 'full', 'compact']) {
    const relay = createRelay({}, { engine: false, profile });
    await relay.handle({ jsonrpc: '2.0', id: 1, method: 'initialize', params: INIT });
    const listed = (await relay.handle({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} })).result.tools;
    assert.ok(listed.length >= 9);
    for (const t of listed) {
      assert.ok(t.description.length <= 1024, `${profile}: ${t.name} is ${t.description.length} characters`);
      assert.ok(t.description.length > 20);
      if (profile !== 'compact') assert.ok(tools.find(x => x.name === t.name)?.description.startsWith(t.description.replace(/…$/, '')) ?? true, `${t.name} is a prefix of the full text`);
    }
  }
});

// ------------------------------------------------------------------------------------------------ 15. redirects
test('re_lookup requests: every redirect hop must be public, by name and by what the name resolves to', async () => {
  const realFetch = globalThis.fetch, asked = [];
  const routes = {
    'https://public.example/ok': () => new Response('<html>ok</html>', { status: 200 }),
    'https://public.example/hop': () => new Response(null, { status: 302, headers: { location: '/ok' } }),
    'https://public.example/to-loopback': () => new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:8080/admin' } }),
    'https://public.example/to-metadata': () => new Response(null, { status: 307, headers: { location: 'http://169.254.169.254/latest/meta-data/' } }),
    'https://public.example/to-lan-name': () => new Response(null, { status: 301, headers: { location: 'https://rebind.example/secret' } }),
    'https://public.example/loop': () => new Response(null, { status: 302, headers: { location: '/loop' } }),
    'https://public.example/away': () => new Response(null, { status: 302, headers: { location: 'https://other.example/landing' } }),
    'https://other.example/landing': () => new Response('landed', { status: 200 }),
  };
  globalThis.fetch = async (input, init = {}) => { asked.push({ url: String(input), headers: { ...init.headers }, redirect: init.redirect }); const r = routes[String(input)]; if (!r) throw new Error(`unexpected request ${input}`); return r(); };
  const before = setLookupResolver(async host => (host === 'rebind.example' ? [{ address: '10.0.0.7', family: 4 }] : host === 'v6.example' ? [{ address: 'fd00::1', family: 6 }] : [{ address: '93.184.216.34', family: 4 }]));
  const opt = { as: 'text', fresh: true };
  try {
    const ok = await httpGet('https://public.example/hop', opt);
    assert.deepEqual([ok.status, ok.text, ok.url], [200, '<html>ok</html>', 'https://public.example/ok']);
    assert.ok(asked.every(a => a.redirect === 'manual'), 'fetch never follows a redirect by itself');
    for (const p of ['to-loopback', 'to-metadata', 'to-lan-name']) await assert.rejects(httpGet(`https://public.example/${p}`, opt), code('PRIVATE_ADDRESS'), p);
    assert.ok(!asked.some(a => /127\.0\.0\.1|169\.254|rebind/.test(a.url)), 'the private hop was never requested');
    await assert.rejects(httpGet('https://rebind.example/x', opt), e => e.code === 'PRIVATE_ADDRESS' && /resolves to 10\.0\.0\.7/.test(e.message));
    await assert.rejects(httpGet('https://v6.example/x', opt), code('PRIVATE_ADDRESS'));
    await assert.rejects(httpGet('http://localhost:9000/x', opt), code('PRIVATE_ADDRESS'));
    await assert.rejects(httpGet('https://public.example/loop', opt), e => e.code === 'NETWORK' && /more than 5 redirects/.test(e.message));
    asked.length = 0;
    const away = await httpGet('https://public.example/away', { ...opt, headers: { Authorization: 'Bearer secret', 'x-keep': '1' } });
    assert.equal(away.text, 'landed');
    assert.deepEqual(asked.map(a => [a.url, a.headers.Authorization, a.headers['x-keep']]), [['https://public.example/away', 'Bearer secret', '1'], ['https://other.example/landing', undefined, '1']], 'credentials do not follow to another site');
    const manual = await httpGet('https://public.example/hop', { ...opt, redirect: 'manual' });
    assert.equal(manual.status, 302, 'a caller that asks for the redirect itself still gets it');
    // a name that does not resolve here is left to fetch (a proxy may resolve it)
    setLookupResolver(async () => { throw Object.assign(new Error('nope'), { code: 'ENOTFOUND' }); });
    assert.equal((await httpGet('https://public.example/ok', opt)).status, 200);
  } finally { globalThis.fetch = realFetch; setLookupResolver(before); }
  for (const ip of ['127.0.0.1', '10.1.2.3', '172.16.0.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', 'fe80::1', 'fd12::1', '::ffff:10.0.0.1']) assert.equal(isPrivateIp(ip), true, ip);
  for (const ip of ['93.184.216.34', '8.8.8.8', '172.32.0.1', '2606:4700::1111']) assert.equal(isPrivateIp(ip), false, ip);
});

test.after(async () => { await fs.rm(dir, { recursive: true, force: true }); await fs.rm(home, { recursive: true, force: true }); });
