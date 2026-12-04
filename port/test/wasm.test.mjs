// re_wasm: every fixture is a real WebAssembly module assembled byte by byte in this file.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tempDir } from './helpers.mjs';

const dir = await tempDir('rp-wasm-');
process.env.REVERSEPORT_HOME = path.join(dir, 'home');
const { wasmTool } = await import('../src/wasm.mjs');

// ---------------------------------------------------------------- encoders
const uleb = n => { const out = []; do { let b = n & 0x7f; n = Math.floor(n / 128); if (n) b |= 0x80; out.push(b); } while (n); return out; };
const sleb = n => { const out = []; for (;;) { const b = n & 0x7f; n >>= 7; if ((n === 0 && !(b & 0x40)) || (n === -1 && (b & 0x40))) { out.push(b); return out; } out.push(b | 0x80); } };
const str = s => { const b = [...Buffer.from(s)]; return [...uleb(b.length), ...b]; };
const vec = items => [...uleb(items.length), ...items.flat()];
const section = (id, payload) => [id, ...uleb(payload.length), ...payload];
const custom = (name, payload) => section(0, [...str(name), ...payload]);
const I32 = 0x7f;
const body = (locals, code) => { const b = [...vec(locals), ...code]; return [...uleb(b.length), ...b]; };

const DATA = 'hello world\0second string\0';
function buildModule({ extraFunction } = {}) {
  const types = vec([[0x60, ...vec([[I32], [I32]]), ...vec([[I32]])], [0x60, 0, 0], [0x60, ...vec([[I32]]), 0]]);
  const imports = vec([[...str('env'), ...str('puts'), 0, 2], [...str('wasi_snapshot_preview1'), ...str('fd_write'), 0, 0]]);
  const add = body([], [0x20, 0, 0x20, 1, 0x6a, 0x0b]);
  const main = body([[1, I32]], [
    0x41, ...sleb(1024), 0x10, 0,            // i32.const 1024; call puts
    0x02, 0x40,                              // block
    0x41, 1, 0x41, 2, 0x10, 2, 0x1a,         //   i32.const 1; i32.const 2; call add; drop
    0x41, 3, 0x41, 4, 0x10, 2, 0x21, 0,      //   i32.const 3; i32.const 4; call add; local.set 0
    0x41, 0, 0x11, 1, 0,                     //   i32.const 0; call_indirect (type 1)
    0x41, 5, 0x04, 0x40, 0x01, 0x05, 0x00, 0x0b, // i32.const 5; if; nop; else; unreachable; end
    0x0b, 0x0b]);
  const unused = body([], [0x41, 0, 0x41, 0, 0x41, 0, 0xfc, 11, 0, 0x42, 0x7f, 0x1a, 0x43, 0, 0, 0xc0, 0x3f, 0x1a,
    0xfd, 12, ...new Array(16).fill(0xab), 0x1a, 0x28, 2, 8, 0x1a, 0x0b]);
  const functions = [add, main, unused];
  const typeIndexes = [0, 1, 1];
  if (extraFunction) { functions.push(body([], extraFunction)); typeIndexes.push(1); }
  const names = [
    0, ...(() => { const p = str('demo'); return [...uleb(p.length), ...p]; })(),
    1, ...(() => { const p = vec([[2, ...str('add')], [4, ...str('unused')]]); return [...uleb(p.length), ...p]; })(),
    2, ...(() => { const p = vec([[2, ...vec([[0, ...str('a')], [1, ...str('b')]])]]); return [...uleb(p.length), ...p]; })(),
  ];
  return Buffer.from([
    0x00, 0x61, 0x73, 0x6d, 1, 0, 0, 0,
    ...section(1, types),
    ...section(2, imports),
    ...section(3, vec(typeIndexes.map(t => [t]))),
    ...section(4, vec([[0x70, 0, 1]])),
    ...section(5, vec([[1, 1, 16]])),
    ...section(6, vec([[I32, 1, 0x41, ...sleb(66560), 0x0b]])),
    ...section(7, vec([[...str('memory'), 2, 0], [...str('main'), 0, 3]])),
    ...section(9, vec([[0, 0x41, 0, 0x0b, ...vec([[2]])]])),
    ...section(12, [2]),
    ...section(10, vec(functions)),
    ...section(11, vec([[0, 0x41, ...sleb(1024), 0x0b, ...str(DATA)], [1, ...str('passive!')]])),
    ...custom('name', names),
    ...custom('producers', vec([[...str('language'), ...vec([[...str('Rust'), ...str('')]])], [...str('processed-by'), ...vec([[...str('rustc'), ...str('1.80.0')]])]])),
    ...custom('target_features', vec([[0x2b, ...str('bulk-memory')]])),
    ...custom('sourceMappingURL', str('demo.wasm.map')),
    ...custom('.debug_info', [1, 2, 3, 4, 5]),
  ]);
}
const write = async (name, buf) => { const p = path.join(dir, name); await fs.writeFile(p, buf); return p; };
const demo = await write('demo.wasm', buildModule());

test('summary: counts, imports by module, exports, memory, producers', async () => {
  const r = await wasmTool({ file: demo });
  assert.equal(r.kind, 'wasm');
  assert.equal(r.moduleName, 'demo');
  assert.deepEqual({ types: r.counts.types, imports: r.counts.imports, importedFunctions: r.counts.importedFunctions, functions: r.counts.functions, exports: r.counts.exports, dataSegments: r.counts.dataSegments, dataBytes: r.counts.dataBytes },
    { types: 3, imports: 2, importedFunctions: 2, functions: 3, exports: 2, dataSegments: 2, dataBytes: DATA.length + 8 });
  assert.deepEqual(r.imports.modules.map(m => [m.module, m.count, m.sample]).sort(), [['env', 1, ['puts']], ['wasi_snapshot_preview1', 1, ['fd_write']]]);
  assert.deepEqual(r.exports.items.map(e => [e.name, e.kind, e.index]), [['memory', 'memory', 0], ['main', 'func', 3]]);
  assert.deepEqual(r.memories, [{ minPages: 1, maxPages: 16, minBytes: 65536, shared: undefined, memory64: undefined, imported: undefined }]);
  assert.deepEqual(r.producers, [{ field: 'language', values: ['Rust'] }, { field: 'processed-by', values: ['rustc 1.80.0'] }]);
  assert.ok(r.toolchain.some(t => t.name === 'Rust'));
  assert.ok(r.toolchain.some(t => t.name === 'WASI'));
  assert.deepEqual(r.targetFeatures, ['+bulk-memory']);
  assert.equal(r.sourceMappingURL, 'demo.wasm.map');
  assert.deepEqual(r.debugInfo.sections.map(s => [s.name, s.size]), [['sourceMappingURL', 14], ['.debug_info', 5]]);
  assert.equal(r.biggestFunctions[0].name, 'unused');
  assert.equal(r.warnings, undefined);
  assert.equal(typeof r.next, 'string');
});

test('functions: names from name section, export and func[N]; paging and match', async () => {
  const r = await wasmTool({ file: demo, action: 'functions' });
  assert.equal(r.total, 5);
  assert.deepEqual(r.functions.map(f => [f.index, f.name, f.signature]), [
    [0, 'env.puts', '(i32) -> ()'], [1, 'wasi_snapshot_preview1.fd_write', '(i32, i32) -> (i32)'],
    [2, 'add', '(i32, i32) -> (i32)'], [3, 'main', '() -> ()'], [4, 'unused', '() -> ()']]);
  assert.equal(r.functions[0].imported, true);
  assert.equal(r.functions[3].locals, 1);
  assert.equal(r.functions[3].exported, 'main');
  assert.equal(r.functions[2].bodySize, 7);
  const paged = await wasmTool({ file: demo, action: 'functions', limit: 2, offset: 1 });
  assert.deepEqual([paged.shown, paged.truncated, paged.functions[0].index], [2, true, 1]);
  const matched = await wasmTool({ file: demo, action: 'functions', match: 'UNU' });
  assert.deepEqual(matched.functions.map(f => f.index), [4]);
});

test('disassemble: nesting, call names, string annotation, local names', async () => {
  const r = await wasmTool({ file: demo, action: 'disassemble', function: 'main' });
  const lines = r.listing.split('\n').map(l => l.replace(/^[0-9a-f]{6}  /, ''));
  assert.deepEqual(lines, [
    '(func $main (;3;)',
    '  (local i32)',
    '  i32.const 1024 ;; "hello world"',
    '  call $env.puts',
    '  block',
    '    i32.const 1',
    '    i32.const 2',
    '    call $add',
    '    drop',
    '    i32.const 3',
    '    i32.const 4',
    '    call $add',
    '    local.set 0',
    '    i32.const 0',
    '    call_indirect (type 1) ;; () -> ()',
    '    i32.const 5',
    '    if',
    '      nop',
    '    else',
    '      unreachable',
    '    end',
    '  end',
    ')']);
  assert.equal(r.function.index, 3);
  const add = await wasmTool({ file: demo, action: 'disassemble', function: 2 });
  assert.match(add.listing, /\(func \$add \(;2;\) \(param i32 i32\) \(result i32\)\n[0-9a-f]{6}  {3}local\.get \$a\n[0-9a-f]{6}  {3}local\.get \$b\n[0-9a-f]{6}  {3}i32\.add\n\)/);
});

test('disassemble: 0xFC, SIMD const, i64/f32 constants and memarg', async () => {
  const r = await wasmTool({ file: demo, action: 'disassemble', function: 'unused' });
  assert.match(r.listing, /memory\.fill\n/);
  assert.match(r.listing, /i64\.const -1\n/);
  assert.match(r.listing, /f32\.const 1\.5\n/);
  assert.match(r.listing, /v128\.const 0x(ab){16}\n/);
  assert.match(r.listing, /i32\.load offset=8 align=4\n/);
  assert.equal(r.warnings, undefined);
  const paged = await wasmTool({ file: demo, action: 'disassemble', function: 4, limit: 3, offset: 1 });
  assert.deepEqual([paged.shown, paged.truncated, paged.offset], [3, true, 1]);
});

test('disassemble: an unknown opcode stops that function with a note', async () => {
  const file = await write('unknown.wasm', buildModule({ extraFunction: [0x01, 0xfb, 0x00, 0x0b] }));
  const r = await wasmTool({ file, action: 'disassemble', function: 5 });
  assert.match(r.listing, /nop\n {2};; stopped: unsupported opcode 0xFB at offset \d+/);
  assert.match(r.warnings[0], /unsupported opcode 0xFB/);
  const simd = await write('simd.wasm', buildModule({ extraFunction: [0xfd, 0x94, 0x02, 0x0b] })); // 0xFD 276 is past relaxed SIMD
  const s = await wasmTool({ file: simd, action: 'disassemble', function: 5 });
  assert.match(s.listing, /unsupported opcode 0xFD 276 at offset/);
  // the other functions still decode
  assert.match((await wasmTool({ file, action: 'disassemble', function: 2 })).listing, /i32\.add/);
});

test('calls: edges, most called, never called, callers of a function', async () => {
  const r = await wasmTool({ file: demo, action: 'calls' });
  assert.deepEqual(r.counts, { directCallSites: 3, uniqueEdges: 2, indirectCallSites: 1, functionsNotDecoded: undefined });
  assert.deepEqual(r.mostCalled.items.map(f => [f.name, f.callSites, f.callers]), [['add', 2, 1], ['env.puts', 1, 1]]);
  assert.deepEqual(r.neverCalled.items.map(f => f.name), ['unused']);
  assert.deepEqual(r.indirectByType, [{ type: 1, signature: '() -> ()', callSites: 1 }]);
  const callers = await wasmTool({ file: demo, action: 'calls', function: 'add' });
  assert.deepEqual(callers.callers.items, [{ index: 3, name: 'main', calls: 2 }]);
  assert.equal(callers.function.inTable, true);
  const callees = await wasmTool({ file: demo, action: 'calls', function: 3 });
  assert.deepEqual(callees.callees.items.map(c => [c.name, c.calls]), [['add', 2], ['env.puts', 1]]);
});

test('data: segments with offset expression, strings and match search', async () => {
  const r = await wasmTool({ file: demo, action: 'data' });
  assert.equal(r.segments.total, 2);
  assert.deepEqual([r.items[0].mode, r.items[0].at, r.items[0].address, r.items[0].size], ['active', 'i32.const 1024', 1024, DATA.length]);
  assert.deepEqual(r.items[0].strings.map(s => s.text), ['hello world', 'second string']);
  assert.deepEqual([r.items[1].mode, r.items[1].strings[0].text], ['passive', 'passive!']);
  const raw = await fs.readFile(demo);
  assert.equal(raw.toString('latin1', r.items[0].offset, r.items[0].offset + 5), 'hello');
  const hit = await wasmTool({ file: demo, action: 'data', match: 'SECOND' });
  assert.deepEqual(hit.strings.items.map(s => [s.segment, s.address, s.text]), [[0, 1036, 'second string']]);
});

test('out writes a listing inside the given folder or the workspace', async () => {
  const outDir = path.join(dir, 'listing');
  const r = await wasmTool({ file: demo, out: outDir });
  assert.equal(r.written.path, path.join(outDir, 'module.wat'));
  assert.equal(r.written.functions, 3);
  const text = await fs.readFile(r.written.path, 'utf8');
  assert.match(text, /\(func \$add/);
  assert.match(text, /;; export "main" func 3/);
  const one = await wasmTool({ file: demo, action: 'disassemble', function: 'add', out: true });
  assert.ok(one.written.path.startsWith(path.join(dir, 'home', 'wasm')));
  assert.equal(path.basename(one.written.path), 'func-2.wat');
});

test('bad input: not wasm, empty, wrong version, bad arguments', async () => {
  await assert.rejects(wasmTool({}), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(wasmTool({ file: path.join(dir, 'missing.wasm') }), { code: 'NOT_FOUND' });
  await assert.rejects(wasmTool({ file: await write('empty.wasm', Buffer.alloc(0)) }), { code: 'BAD_FORMAT' });
  await assert.rejects(wasmTool({ file: await write('text.wasm', Buffer.from('(module)')) }), { code: 'BAD_FORMAT' });
  await assert.rejects(wasmTool({ file: await write('component.wasm', Buffer.from([0, 0x61, 0x73, 0x6d, 0x0d, 0, 1, 0])) }), { code: 'BAD_FORMAT' });
  await assert.rejects(wasmTool({ file: demo, action: 'explode' }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(wasmTool({ file: demo, action: 'disassemble' }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(wasmTool({ file: demo, action: 'disassemble', function: 99 }), { code: 'NOT_FOUND' });
  await assert.rejects(wasmTool({ file: demo, action: 'disassemble', function: 'nothing_like_this' }), { code: 'NOT_FOUND' });
  await assert.rejects(wasmTool({ file: demo, limit: -1 }), { code: 'INVALID_ARGUMENT' });
});

test('truncated and garbage modules give warnings, never a crash', async () => {
  const full = buildModule();
  for (const cut of [9, 20, 60, 100, 140, full.length - 30]) {
    const file = await write(`cut-${cut}.wasm`, full.subarray(0, cut));
    for (const action of ['summary', 'functions', 'calls', 'data']) {
      const r = await wasmTool({ file, action });
      assert.equal(r.kind, 'wasm');
      assert.ok(Array.isArray(r.warnings) && r.warnings.length > 0, `cut ${cut} ${action} should warn`);
    }
  }
  let seed = 7;
  const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) & 0xff;
  for (let round = 0; round < 40; round++) {
    const noisy = Buffer.from(full);
    for (let i = 0; i < 6; i++) noisy[8 + (rnd() * 256 + rnd()) % (noisy.length - 8)] = rnd();
    const file = await write('noisy.wasm', noisy);
    for (const action of ['summary', 'functions', 'calls', 'data']) await wasmTool({ file, action });
    for (let f = 0; f < 5; f++) await wasmTool({ file, action: 'disassemble', function: f }).catch(e => assert.ok(e.code, e.stack));
  }
});

test('LEB128 is bounded: an over-long u32 is reported, not followed', async () => {
  // type section whose count is a 6-byte LEB
  const file = await write('leb.wasm', Buffer.from([0, 0x61, 0x73, 0x6d, 1, 0, 0, 0, 1, 7, 0x80, 0x80, 0x80, 0x80, 0x80, 0x00, 0x60]));
  const r = await wasmTool({ file });
  assert.match(r.warnings[0], /LEB128 u32 longer than 5 bytes at offset 10/);
  assert.equal(r.counts.types, 0);
});
