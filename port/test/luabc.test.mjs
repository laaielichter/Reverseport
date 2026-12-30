// Tests for port/src/luabc.mjs (PUC Lua 5.1–5.4 chunks and LuaJIT bytecode).
// REAL holds string.dump output of one small script from the reference Lua 5.1, 5.2, 5.3, 5.4 and LuaJIT 2.0/2.1
// (64-bit little-endian builds), kept as hex so no binary file is committed. The script was:
//   local n = 2.5
//   function bump(by)
//     score = (score or 0) + by + n
//     return print("hi", score)
//   end
// compiled with the chunk name "@/home/dev/main.lua". The big-endian and 32-bit cases use the small writer below.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tempDir, buildZip } from './helpers.mjs';
import { luaTool } from '../src/luabc.mjs';

const REAL = {
  lua51: '1b4c756151000104080408001400000000000000402f686f6d652f6465762f6d61696e2e6c75610000000000000000000000020205000000010000006400000000000000474000001e0080000200000003000000000000044004050000000000000062756d70000100000000000000000000000200000005000000010100040e000000450000005a40000016000080414000004c008000840000004c808000470000004580000081c00000c50000005d0080015e0000001e0080000400000004060000000000000073636f7265000300000000000000000406000000000000007072696e7400040300000000000000686900000000000e0000000300000003000000030000000300000003000000030000000300000003000000040000000400000004000000040000000400000005000000010000000300000000000000627900000000000d0000000100000002000000000000006e000500000001000000050000000500000002000000050000000100000002000000000000006e00010000000400000000000000',
  lua52: '1b4c7561520001040804080019930d0a1a0a0000000000000000000102040000000100000065000000084080801f0080000200000003000000000000044004050000000000000062756d70000100000002000000050000000100040e000000460040005b40000017000080414000004d008000850080004d808000084000804680400081c00000c60040005e0080015f0000001f0080000400000004060000000000000073636f7265000300000000000000000406000000000000007072696e74000403000000000000006869000000000002000000000001001400000000000000402f686f6d652f6465762f6d61696e2e6c7561000e0000000300000003000000030000000300000003000000030000000300000003000000040000000400000004000000040000000400000005000000010000000300000000000000627900000000000e0000000200000005000000000000005f454e560002000000000000006e000100000001001400000000000000402f686f6d652f6465762f6d61696e2e6c75610004000000010000000500000002000000050000000100000002000000000000006e0001000000040000000100000005000000000000005f454e5600',
  lua53: '1b4c7561530019930d0a1a0a0408040808785600000000000000000000002877400114402f686f6d652f6465762f6d61696e2e6c7561000000000000000000010204000000010000006c000000084080802600800002000000030000000000000440040562756d70010000000100010000000002000000050000000100040e00000046004000624000001e000080414000004d008000850080004d808000084000804680400081c00000c600400065008001660000002600800004000000040673636f726513000000000000000004067072696e74040368690200000000000100000000000e000000030000000300000003000000030000000300000003000000030000000300000004000000040000000400000004000000040000000500000001000000036279000000000e00000002000000055f454e56026e040000000100000005000000020000000500000001000000026e010000000400000001000000055f454e56',
  lua54: '1b4c7561540019930d0a1a0a040808785600000000000000000000002877400194402f686f6d652f6465762f6d61696e2e6c75618080000102855100000003000000cf0000000f000101c680010182130000000000000440048562756d708101000081808285010004908b000000c2800000380000808180ff7fa2000100ae00000609010100a2000102ae0002060f0000018b000001030101008b010000c5000300c6000000c700010083048673636f726504867072696e7404836869820000000100008090010000000000000000000100000000018081836279809082855f454e56826e85010004fd038081826e828581855f454e56',
  luajit20: '1b4c4a010013402f686f6d652f6465762f6d61696e2e6c75615f0001040103000c140203340100000e00010054020180270100001e0100012b0200001e010201350100003401010025020200340300004001030000c00768690a7072696e740a73636f72650101010101010101020202026e00627900000d0034030002000201050a000628000000310100003501010030000080470001000962756d700001808090800401050205056e0002040000',
  luajit21: '1b4c4a020813402f686f6d652f6465762f6d61696e2e6c75615f0001050103000c140203360100000e0001005802018029010000200100012d02000020010201370100003601010027030200360400004401030000c00768690a7072696e740a73636f72650101010101010101020202026e00627900000d0034030002000201050a00062a0000003301000037010100320000804b0001000962756d700001808090800401050205056e0002040000',
};
// The same script from the Lua 5.1 compilers of two router vendors: OpenWrt's (LNUM patch) and the one in TP-Link's GPL
// source for the Archer AX55 V1 (LNUM patch plus renumbered opcodes).
const ROUTER = {
  openwrt: '1b4c7561510001040404080414000000402f686f6d652f6465762f6d61696e2e6c75610000000000000000000000020205000000010000006400000000000000474000001e00800002000000030000000000000440040500000062756d700001000000000000000200000005000000010100040e000000450000005a40000016000080414000004c008000840000004c808000470000004580000081c00000c50000005d0080015e0000001e00800004000000040600000073636f726500090000000004060000007072696e74000403000000686900000000000e00000003000000030000000300000003000000030000000300000003000000030000000400000004000000040000000400000004000000050000000100000003000000627900000000000d00000001000000020000006e0005000000010000000500000005000000020000000500000001000000020000006e00010000000400000000000000',
  tplink: '1b4c7561510001040404080414000000402f686f6d652f6465762f6d61696e2e6c7561000000000000000000000002020500000008000000610000001b000000424000002300800002000000030000000000000440040500000062756d700001000000000000000200000005000000010100040e00000041000000594000001800008048400000510080008a00000051808000420000004180000088c00000c100000064008001630000002300800004000000040600000073636f726500090000000004060000007072696e74000403000000686900000000000e00000003000000030000000300000003000000030000000300000003000000030000000400000004000000040000000400000004000000050000000100000003000000627900000000000d00000001000000020000006e0005000000010000000500000005000000020000000500000001000000020000006e00010000000400000000000000',
};
// Output of `luajit -b -g` from LuaJIT 2.1 (v2.1 branch, July 2026 or later for the second). The scripts were:
//   local t = {1, 2, x = "y", f()}
//   local function add(a, ...)
//     local s = -0.5
//     for i = 1, a do s = s + i * 3 end
//     for k, v in pairs(t) do if k == "x" then t[1] = v end end
//     total = s
//     while a ~= nil and a < 10 do a = a + 1 end
//     return g(s, ...)
//   end
//   return add, 7LL, t
// and
//   return function(a, b) return ~a & b | 3 ~ (a << 2) end
const LUAJIT = {
  operands: '1b4c4a020c0d402e2e2f2e2e2f74312e6c7561e8010201090104031f4802072a0100002902010012030000290401004d02038018060105200106014f02fd7f360200002d040000420202044805048007050100580702802d0700003e060107460503035205fa7f370102000a0000005802068029020a00010002005802038055020280160002005802f87f3602030012040100470501004302010000c006670a746f74616c06780a706169727301808080ff0b0602010202020202020203030303030303030303040505050505050505060606067400610000207300021e010304020004030004690001020406070500070600076b00010476000004005f0700050004010a15000b3500000036010100420101003f01000033010200120201002803030012040000320000804a020400020700000666010301000301030206780679078080c0990401010101090a0a0a0a0a740005066164640001050000',
  bitOperators: '1b4c4a02180d402e2e2f2e2e2f74322e6c75613b80020500000008110100590200005a020102290302005d030300290403005c0303045b0203024c02020000000000000000006100000962000009001b8300010001000304000233000000320000804c000200000101010000',
};
const dir = await tempDir('rp-luabc-');
const put = async (name, data) => { const p = path.join(dir, name); await fs.writeFile(p, data); return p; };
const real = name => put(`${name}.luac`, Buffer.from(REAL[name], 'hex'));
const rejectsWith = (promise, code, pattern) => assert.rejects(promise, e => { assert.equal(e.code, code, e.message); if (pattern) assert.match(e.message, pattern); return true; });
const PUC = ['lua51', 'lua52', 'lua53', 'lua54'];

// ---------------------------------------------------------------- Lua 5.1 writer (any byte order, int and size_t size)
function chunk51({ little = true, intSize = 4, sizetSize = 4, integral = false, numberSize = 8 } = {}, main) {
  const int = (n, size = intSize) => { const b = Buffer.alloc(size); if (size === 4) (little ? b.writeInt32LE(n) : b.writeInt32BE(n)); else (little ? b.writeBigInt64LE(BigInt(n)) : b.writeBigInt64BE(BigInt(n))); return b; };
  const num = n => { if (integral) return int(n, numberSize); const b = Buffer.alloc(8); (little ? b.writeDoubleLE(n) : b.writeDoubleBE(n)); return b; };
  const str = s => (s === null ? int(0, sizetSize) : Buffer.concat([int(s.length + 1, sizetSize), Buffer.from(s, 'latin1'), Buffer.from([0])]));
  // instruction: opcode 6 bits, A 8, C 9, B 9
  const ins = ([o, a = 0, b = 0, c = 0]) => { const w = Buffer.alloc(4); const v = (o | (a << 6) | (c << 14) | (b << 23)) >>> 0; (little ? w.writeUInt32LE(v) : w.writeUInt32BE(v)); return w; };
  const func = f => Buffer.concat([
    str(f.source ?? null), int(f.line ?? 0), int(f.lastLine ?? 0), Buffer.from([0, f.params ?? 0, 2, 4]),
    int(f.code.length), ...f.code.map(ins),
    int(f.constants.length), ...f.constants.map(k => (k === null ? Buffer.from([0]) : typeof k === 'boolean' ? Buffer.from([1, k ? 1 : 0]) : typeof k === 'number' ? Buffer.concat([Buffer.from([3]), num(k)]) : Buffer.concat([Buffer.from([4]), str(k)]))),
    int((f.protos ?? []).length), ...(f.protos ?? []).map(func),
    int(0), int(0), int(0),
  ]);
  return Buffer.concat([Buffer.from('\x1bLua', 'latin1'), Buffer.from([0x51, 0, little ? 1 : 0, intSize, sizetSize, 4, numberSize, integral ? 1 : 0]), func(main)]);
}
// Bx spans the C and B fields: C is its low 9 bits, B its high 9 bits.
const GETGLOBAL = (a, k) => [5, a, k >>> 9, k & 0x1ff], SETGLOBAL = (a, k) => [7, a, k >>> 9, k & 0x1ff], RETURN = [30, 0, 1, 0];
const MAIN51 = { source: '@C:\\Users\\bob\\game\\init.lua', code: [GETGLOBAL(0, 0), SETGLOBAL(0, 1), GETGLOBAL(0, 0), RETURN], constants: ['Player', 'hero', 7, true, null], protos: [{ line: 3, lastLine: 9, params: 2, code: [RETURN], constants: ['inner'] }] };

// ---------------------------------------------------------------- tests
test('inspect: version, header, sources, counts and globals for every PUC version', async () => {
  const expectInstructions = { lua51: 19, lua52: 18, lua53: 18, lua54: 21 };
  for (const name of PUC) {
    const r = await luaTool({ file: await real(name) });
    assert.equal(r.kind, 'lua-bytecode'); assert.equal(r.version, `Lua 5.${name.at(-1)}`);
    assert.equal(r.header.endianness, 'little'); assert.equal(r.header.instructionSize, 4); assert.equal(r.header.numberSize, 8);
    assert.equal(r.stripped, false);
    assert.deepEqual(r.sources, ['@/home/dev/main.lua']);
    assert.deepEqual(r.counts, { functions: 2, instructions: expectInstructions[name], constants: name === 'lua54' ? 5 : 6, strings: 4 });
    assert.deepEqual(r.globals.read.items, [{ name: 'score', uses: 2 }, { name: 'print', uses: 1 }], name);
    assert.deepEqual(r.globals.written.items, [{ name: 'bump', uses: 1 }, { name: 'score', uses: 1 }], name);
    assert.deepEqual(r.strings.items.map(s => s.text), ['print', 'score', 'bump', 'hi']);
    assert.match(r.next, /re_lua/);
    JSON.stringify(r);
  }
  const h53 = (await luaTool({ file: await real('lua53') })).header;
  assert.deepEqual(h53, { version: '5.3', format: 0, intSize: 4, sizetSize: 8, instructionSize: 4, integerSize: 8, numberSize: 8, endianness: 'little', numberIsIntegral: false, mainUpvalues: 1 });
});

test('functions: the prototype tree with params, lines, upvalue and local names', async () => {
  for (const name of PUC) {
    const r = await luaTool({ file: await real(name), action: 'functions' });
    assert.equal(r.functions.total, 2);
    const [main, bump] = r.functions.items;
    assert.equal(main.path, '0'); assert.equal(main.children, 1); assert.equal(main.vararg, true); assert.deepEqual(main.locals, ['n']);
    assert.equal(bump.path, '0/0'); assert.deepEqual(bump.lines, [2, 5]); assert.equal(bump.params, 1); assert.equal(bump.vararg, false); assert.equal(bump.maxStack, 4);
    assert.deepEqual(bump.locals, ['by']);
    assert.deepEqual(bump.upvalues, name === 'lua51' ? ['n'] : ['_ENV', 'n']);
  }
  const paged = await luaTool({ file: await real('lua54'), action: 'functions', limit: 1, offset: 1 });
  assert.equal(paged.functions.shown, 1); assert.equal(paged.functions.items[0].path, '0/0'); assert.equal(paged.functions.truncated, false);
  assert.equal((await luaTool({ file: await real('lua54'), action: 'functions', limit: 1 })).functions.truncated, true);
});

test('disassemble: exact listings per version', async () => {
  const first = async (name, n = 4) => (await luaTool({ file: await real(name), action: 'disassemble', function: '0/0' })).instructions.items.slice(0, n).map(i => `${i.op} ${i.args}${i.comment ? ` ; ${i.comment}` : ''}`);
  assert.deepEqual(await first('lua51'), ['GETGLOBAL 1 0 ; "score"', 'TEST 1 1', 'JMP 1 ; to 4', 'LOADK 1 1 ; 0']);
  assert.deepEqual(await first('lua52'), ['GETTABUP 1 0 256 ; "score"', 'TEST 1 1', 'JMP 0 1 ; to 4', 'LOADK 1 1 ; 0']);
  assert.deepEqual(await first('lua53'), ['GETTABUP 1 0 256 ; "score"', 'TEST 1 1', 'JMP 0 1 ; to 4', 'LOADK 1 1 ; 0']);
  assert.deepEqual(await first('lua54'), ['GETTABUP 1 0 0 ; "score"', 'TEST 1 1', 'JMP 1 ; to 4', 'LOADI 1 0']);
  const main54 = await luaTool({ file: await real('lua54'), action: 'disassemble' });
  assert.equal(main54.opcodeTable, 'Lua 5.4 (83 opcodes)');
  assert.deepEqual(main54.instructions.items.map(i => i.op), ['VARARGPREP', 'LOADK', 'CLOSURE', 'SETTABUP', 'RETURN']);
  assert.deepEqual(main54.instructions.items.map(i => i.line), [1, 1, 5, 2, 5]);
  assert.equal(main54.instructions.items[2].comment, 'function 0/0');
  assert.equal(main54.instructions.items[3].comment, '"bump"');
  assert.deepEqual(main54.constants.items, [{ index: 0, type: 'number', value: 2.5 }, { index: 1, type: 'string', value: 'bump' }]);
  const sizes = {};
  for (const name of PUC) sizes[name] = (await luaTool({ file: await real(name), action: 'disassemble' })).opcodeTable;
  assert.deepEqual(sizes, { lua51: 'Lua 5.1 (38 opcodes)', lua52: 'Lua 5.2 (40 opcodes)', lua53: 'Lua 5.3 (47 opcodes)', lua54: 'Lua 5.4 (83 opcodes)' });
  // paging, match, and a missing path
  const page = await luaTool({ file: await real('lua53'), action: 'disassemble', function: '0/0', limit: 3, offset: 12 });
  assert.equal(page.instructions.total, 14); assert.deepEqual(page.instructions.items.map(i => i.op), ['RETURN', 'RETURN']);
  const calls = await luaTool({ file: await real('lua53'), action: 'disassemble', function: '0/0', match: 'score' });
  assert.deepEqual(calls.instructions.items.map(i => i.pc), [0, 7, 10]);
  await rejectsWith(luaTool({ file: await real('lua53'), action: 'disassemble', function: '0/4' }), 'NOT_FOUND');
  await rejectsWith(luaTool({ file: await real('lua53'), action: 'disassemble', function: '../x' }), 'INVALID_ARGUMENT');
});

test('disassemble with out writes the full listing inside the folder', async () => {
  const out = await tempDir('rp-luabc-out-');
  const r = await luaTool({ file: await real('lua51'), action: 'disassemble', out });
  assert.equal(path.dirname(r.written.path), out);
  const text = await fs.readFile(r.written.path, 'utf8');
  assert.match(text, /^function 0 {2}lines 0-0/m);
  assert.match(text, /function 0\/0 {2}lines 2-5 {2}params 1/);
  assert.match(text, /GETGLOBAL {3}1 0 {2}; "score"/);
  assert.deepEqual(await fs.readdir(out), ['lua51.luac.listing.txt']);
});

test('strings: constants with their function and index, match and paging', async () => {
  const r = await luaTool({ file: await real('lua54'), action: 'strings' });
  assert.deepEqual(r.strings.items, [{ text: 'bump', function: '0', index: 1, bytes: 4 }, { text: 'score', function: '0/0', index: 0, bytes: 5 }, { text: 'print', function: '0/0', index: 1, bytes: 5 }, { text: 'hi', function: '0/0', index: 2, bytes: 2 }]);
  const m = await luaTool({ file: await real('lua54'), action: 'strings', match: 'PRI' });
  assert.deepEqual(m.strings.items.map(s => s.text), ['print']);
  const p = await luaTool({ file: await real('lua54'), action: 'strings', limit: 2, offset: 1 });
  assert.deepEqual(p.strings.items.map(s => s.text), ['score', 'print']); assert.equal(p.strings.truncated, true); assert.equal(p.strings.total, 4);
});

const rowsOf = d => d.instructions.items.map(i => `${i.pc} [${i.line}] ${i.op} ${i.args}${i.comment ? ` ; ${i.comment}` : ''}`);

test('LuaJIT 2.0 and 2.1: header flags, prototypes, constants, globals and instructions', async () => {
  for (const [name, version, fr2] of [['luajit20', 'LuaJIT 2.0', false], ['luajit21', 'LuaJIT 2.1', true]]) {
    const r = await luaTool({ file: await real(name) });
    assert.equal(r.kind, 'luajit-bytecode'); assert.equal(r.version, version);
    assert.deepEqual(r.header, { bytecodeVersion: fr2 ? 2 : 1, flags: fr2 ? 8 : 0, endianness: 'little', stripped: false, ffi: false, fr2 });
    assert.deepEqual(r.sources, ['@/home/dev/main.lua']);
    assert.deepEqual(r.counts, { functions: 2, instructions: 17, constants: 6, strings: 4 });
    assert.deepEqual(r.globals.read.items, [{ name: 'score', uses: 2 }, { name: 'print', uses: 1 }]); assert.deepEqual(r.globals.written.items, [{ name: 'bump', uses: 1 }, { name: 'score', uses: 1 }]);
    const f = await luaTool({ file: await real(name), action: 'functions' });
    assert.deepEqual(f.functions.items.map(x => [x.path, x.params, x.instructions, x.lines]), [['0', 0, 5, [0, 6]], ['0/0', 1, 12, [2, 5]]]);
    assert.deepEqual(f.functions.items[1].upvalues, ['n']); assert.deepEqual(f.functions.items[1].locals, ['by']); assert.deepEqual(f.functions.items[0].locals, ['n']);
    const d = await luaTool({ file: await real(name), action: 'disassemble' });
    assert.match(d.opcodeTable, new RegExp(`^${version} `));
    assert.deepEqual(rowsOf(d), ['0 [1] KNUM 0 0 ; 2.5', '1 [5] FNEW 1 0 ; function 0/0', '2 [2] GSET 1 1 ; "bump"', '3 [5] UCLO 0 0 ; to 4', '4 [5] RET0 0 1']);
    assert.deepEqual(d.constants.items, [{ index: 0, operand: 'KGC1', type: 'string', value: 'bump' }, { index: 1, operand: 'KGC0', type: 'function', value: 'function 0/0' }, { index: 2, operand: 'KN0', type: 'number', value: 2.5 }]);
  }
  // a stripped dump (flag 2) has no chunk name and no debug sizes: header, one 11-byte prototype, terminator
  const stripped = Buffer.from('1b4c4a0202' + '0b' + '0200010000' + '0001' + '4b000100' + '00', 'hex');
  const s = await luaTool({ file: await put('stripped.ljbc', stripped) });
  assert.equal(s.stripped, true); assert.deepEqual(s.counts, { functions: 1, instructions: 1, constants: 0, strings: 0 });
});

test('LuaJIT listing: the operands, constants and jump targets that `luajit -bl` shows', async () => {
  const file = await put('operands.ljbc', Buffer.from(LUAJIT.operands, 'hex'));
  const main = await luaTool({ file, action: 'disassemble' });
  assert.deepEqual(rowsOf(main), [
    '0 [1] TDUP 0 0 ; table (3 array slots, 1 keys)', '1 [1] GGET 1 1 ; "f"', '2 [1] CALL 1 0 1', '3 [1] TSETM 1 0 ; from index 3', '4 [9] FNEW 1 2 ; function 0/0',
    '5 [10] MOV 2 1', '6 [10] KCDATA 3 3 ; 7LL', '7 [10] MOV 4 0', '8 [10] UCLO 0 0 ; to 9', '9 [10] RET 2 4',
  ]);
  const add = await luaTool({ file, action: 'disassemble', function: '0/0' });
  assert.deepEqual(rowsOf(add), [
    '0 [3] KNUM 1 0 ; -0.5', '1 [4] KSHORT 2 1', '2 [4] MOV 3 0', '3 [4] KSHORT 4 1', '4 [4] FORI 2 3 ; to 8', '5 [4] MULVN 6 5 1 ; 3', '6 [4] ADDVV 1 1 6', '7 [4] FORL 2 -3 ; to 5',
    '8 [5] GGET 2 0 ; "pairs"', '9 [5] UGET 4 0 ; t', '10 [5] CALL 2 4 2', '11 [5] ISNEXT 5 4 ; to 16', '12 [5] ISNES 5 1 ; "x"', '13 [5] JMP 7 2 ; to 16', '14 [5] UGET 7 0 ; t', '15 [5] TSETB 6 7 1',
    '16 [5] ITERN 5 3 3', '17 [5] ITERL 5 -6 ; to 12', '18 [6] GSET 1 2 ; "total"', '19 [7] ISEQP 0 0 ; nil', '20 [7] JMP 2 6 ; to 27', '21 [7] KSHORT 2 10', '22 [7] ISGE 0 2', '23 [7] JMP 2 3 ; to 27',
    '24 [7] LOOP 2 2 ; to 27', '25 [7] ADDVN 0 0 2 ; 1', '26 [7] JMP 2 -8 ; to 19', '27 [8] GGET 2 3 ; "g"', '28 [8] MOV 4 1', '29 [8] VARG 5 0 1', '30 [8] CALLMT 2 1',
  ]);
  assert.deepEqual(main.constants.items.find(c => c.type === 'function'), { index: main.constants.items.findIndex(c => c.type === 'function'), operand: 'KGC2', type: 'function', value: 'function 0/0' });
  const out = path.join(dir, 'jit-listing');
  const text = await fs.readFile((await luaTool({ file, action: 'disassemble', out })).written.path, 'utf8');
  assert.match(text, /KCDATA +3 3 {2}; 7LL/); assert.match(text, /^ {2}KGC3 = 7LL$/m); assert.match(text, /^ {2}KGC2 = function 0\/0$/m); assert.match(text, /^ {2}KN0 = /m); assert.doesNotMatch(text, /\[object Object\]/);
});

test('LuaJIT bit operators (header flag 16)', async () => {
  const file = await put('bits.ljbc', Buffer.from(LUAJIT.bitOperators, 'hex'));
  assert.equal((await luaTool({ file })).header.bitOperators, true);
  const d = await luaTool({ file, action: 'disassemble', function: '0/0' });
  assert.deepEqual(d.instructions.items.map(i => `${i.op} ${i.args}`), ['BNOT 2 0', 'BAND 2 2 1', 'KSHORT 3 2', 'BSHL 3 0 3', 'KSHORT 4 3', 'BXOR 3 4 3', 'BOR 2 2 3', 'RET1 2 2']);
});

test('LuaJIT with renumbered opcodes: constants and names, but no listing and no globals', async () => {
  const good = Buffer.from(LUAJIT.operands, 'hex'), at = pc => add.instructions.items[pc].offset;
  const add = await luaTool({ file: await put('operands.ljbc', good), action: 'disassemble', function: '0/0' });
  const main = await luaTool({ file: await put('operands.ljbc', good), action: 'disassemble' });
  const breaks = {
    'an opcode outside the table': b => { b[at(0)] = 0xf0; },
    'no return at the end': b => { b[at(30)] = b[at(28)]; },
    'a number where a string belongs': b => { b[at(8) + 2] = 200; },
    'a write to an upvalue that is never assigned': b => { b[at(9)] = b[at(9)] + 1; b[at(9) + 1] = 0; b[at(9) + 2] = 4; },
    'a register outside the frame': b => { b[at(1) + 1] = 200; },
    'a loop end that jumps forward': b => { b.writeUInt16LE(0x8001, at(17) + 2); },
    'RET0 with a value': b => { const m = main.instructions.items[9].offset; b[m] += 1; },
    'an instruction only the JIT compiler writes': b => { b[at(24)] += 1; },
    'a missing upvalue': b => { b[at(9) + 2] = 9; },
    'a jump out of the function': b => { b[at(26) + 3] = 0xff; },
    'a test without its jump': b => { b[at(20)] = b[at(28)]; },
    'a for loop without its end': b => { b[at(7)] = b[at(26)]; },
  };
  for (const [reason, change] of Object.entries(breaks)) {
    const b = Buffer.from(good); change(b);
    const file = await put('renumbered.ljbc', b), d = await luaTool({ file, action: 'disassemble', function: '0/0' });
    assert.match(d.disassembly, /do not make sense with the standard LuaJIT opcode numbers/, reason);
    assert.equal(d.opcodeOrder, 'unknown'); assert.equal(d.instructions, undefined); assert.equal(d.constants.total, 7);
    assert.match((await luaTool({ file })).globals, /not derived/);
  }
});

test('LuaJIT files that claim more than they hold are refused', async () => {
  const head = '1b4c4a0202', ret0 = '4b000100';
  const proto = (kgc, body) => { const b = Buffer.concat([Buffer.from([0, 0, 1, 0, kgc.length, 0, 1]), Buffer.from(ret0, 'hex'), Buffer.from(kgc), body ?? Buffer.alloc(0)]); return Buffer.concat([Buffer.from([b.length]), b]); };
  const file = (...protos) => Buffer.concat([Buffer.from(head, 'hex'), ...protos, Buffer.from([0])]);
  assert.equal((await luaTool({ file: await put('ok.ljbc', file(proto([]), proto([0]))) })).counts.functions, 2);
  // the first function counts the instructions of the ones after it as its own
  const greedy = proto([]); greedy[7] = 5;
  await rejectsWith(luaTool({ file: await put('greedy.ljbc', file(greedy, proto([]), proto([]), proto([]))) }), 'BAD_FORMAT', /implausible count 5/);
  await rejectsWith(luaTool({ file: await put('deep.ljbc', file(proto([]), ...Array.from({ length: 201 }, () => proto([0])))) }), 'BAD_FORMAT', /nested deeper/);
  const tail = await luaTool({ file: await put('tail.ljbc', Buffer.concat([file(proto([])), Buffer.from('more')])) });
  assert.match(tail.warnings[0], /4 bytes follow the end/);
  // debug info that is shorter than its line numbers: a warning, no invented lines
  const short = Buffer.from(REAL.luajit21, 'hex');
  assert.equal(short[33], 20); short[33] = 3;                                // debug size of the first function, 0/0
  const cut = await luaTool({ file: await put('debug.ljbc', short), action: 'disassemble', function: '0/0' });
  assert.match(cut.warnings[0], /debug info .* not readable/); assert.equal(cut.instructions.items[0].line, undefined);
  const old = Buffer.from(REAL.luajit20, 'hex'); old[4] = 8;
  await rejectsWith(luaTool({ file: await put('old.ljbc', old) }), 'BAD_FORMAT', /unknown flag bits \(8\)/);
});

test('LuaJIT big-endian dump: same listing as the little-endian one', async () => {
  const little = Buffer.from(REAL.luajit21, 'hex'), big = Buffer.from(little); big[4] |= 1;
  const list = async (name, data) => { const file = await put(name, data); return Promise.all(['0', '0/0'].map(where => luaTool({ file, action: 'disassemble', function: where }))); };
  const want = await list('le.ljbc', little);
  for (const d of want) for (const { offset } of d.instructions.items) big.subarray(offset, offset + 4).reverse();
  const last = want[1].instructions.items.at(-1).offset + 4; big.subarray(last, last + 2).reverse();   // the one upvalue reference
  assert.deepEqual((await list('be.ljbc', big)).map(rowsOf), want.map(rowsOf));
});

test('big-endian, 32-bit size_t and integral-number chunks follow the header', async () => {
  const be = await luaTool({ file: await put('be.luac', chunk51({ little: false, sizetSize: 4 }, MAIN51)) });
  assert.equal(be.header.endianness, 'big'); assert.equal(be.header.sizetSize, 4);
  assert.deepEqual(be.sources, ['@C:\\Users\\bob\\game\\init.lua']);
  assert.deepEqual(be.globals.read.items, [{ name: 'Player', uses: 2 }]);
  assert.deepEqual(be.globals.written.items, [{ name: 'hero', uses: 1 }]);
  assert.equal(be.stripped, true);
  const d = await luaTool({ file: await put('be2.luac', chunk51({ little: false, intSize: 8, sizetSize: 8 }, MAIN51)), action: 'disassemble' });
  assert.deepEqual(d.constants.items.map(c => c.value), ['Player', 'hero', 7, true, null]);
  assert.deepEqual(d.instructions.items.map(i => i.op), ['GETGLOBAL', 'SETGLOBAL', 'GETGLOBAL', 'RETURN']);
  assert.equal(d.instructions.items[0].line, undefined);
  const integral = await luaTool({ file: await put('int.luac', chunk51({ integral: true, numberSize: 4 }, MAIN51)), action: 'disassemble' });
  assert.equal(integral.constants.items[2].value, 7);
});

test('Lua 5.1 from OpenWrt and TP-Link Archer routers: integer constants and both opcode orders', async () => {
  const routers = { openwrt: /^standard$/, tplink: /^TP-Link Archer \(inferred/ };
  for (const [name, order] of Object.entries(routers)) {
    const file = await put(`${name}.luac`, Buffer.from(ROUTER[name], 'hex'));
    const r = await luaTool({ file });
    assert.equal(r.version, 'Lua 5.1'); assert.match(r.opcodeOrder, order);
    assert.equal(r.header.integerSize, 4); assert.equal(r.header.numberIsIntegral, false);
    assert.deepEqual(r.globals.read.items, [{ name: 'score', uses: 2 }, { name: 'print', uses: 1 }]);
    assert.deepEqual(r.globals.written.items, [{ name: 'bump', uses: 1 }, { name: 'score', uses: 1 }]);
    // expected rows: luac -l -l of the compiler that wrote the chunk
    const main = await luaTool({ file, action: 'disassemble' });
    assert.deepEqual(main.instructions.items.map(i => `${i.op} ${i.args}`), ['LOADK 0 0', 'CLOSURE 1 0', 'MOVE 0 0', 'SETGLOBAL 1 1', 'RETURN 0 1']);
    assert.deepEqual(main.constants.items, [{ index: 0, type: 'number', value: 2.5 }, { index: 1, type: 'string', value: 'bump' }]);
    const bump = await luaTool({ file, action: 'disassemble', function: '0/0' });
    assert.deepEqual(bump.instructions.items.map(i => `${i.op} ${i.args}`), ['GETGLOBAL 1 0', 'TEST 1 1', 'JMP 1', 'LOADK 1 1', 'ADD 1 1 0', 'GETUPVAL 2 0', 'ADD 1 1 2', 'SETGLOBAL 1 0', 'GETGLOBAL 1 2', 'LOADK 2 3', 'GETGLOBAL 3 0', 'TAILCALL 1 3 0', 'RETURN 1 0', 'RETURN 0 1']);
    assert.deepEqual(bump.constants.items[1], { index: 1, type: 'integer', value: 0 });
  }
  assert.equal((await luaTool({ file: await real('lua51') })).opcodeOrder, undefined);
});

test('a first line starting with "#" before a PUC chunk is skipped, and offsets stay file offsets', async () => {
  const line = Buffer.from('#!/usr/bin/lua\n');
  for (const bytes of [Buffer.from(ROUTER.openwrt, 'hex'), Buffer.from(REAL.lua54, 'hex')]) {
    const plain = await luaTool({ file: await put('plain.luac', bytes), action: 'disassemble' });
    const script = await luaTool({ file: await put('script', Buffer.concat([line, bytes])), action: 'disassemble' });
    assert.deepEqual(script.instructions.items, plain.instructions.items.map(i => ({ ...i, offset: i.offset + line.length })));
    assert.equal(script.warnings, undefined);
  }
  assert.equal((await luaTool({ file: await put('script.lua', '#!/usr/bin/lua\nlocal x = 1 return x\n') })).kind, 'lua-source');
});

test('an unknown Lua 5.1 opcode order gives constants and names but no listing or globals', async () => {
  const bytes = Buffer.from(ROUTER.openwrt, 'hex');
  const at = bytes.lastIndexOf(Buffer.from('1e008000', 'hex'));
  bytes[at] = 0x1f;                                                          // the last RETURN of bump becomes another opcode
  const file = await put('unknown-order.luac', bytes), out = await tempDir('rp-luabc-unknown-');
  const r = await luaTool({ file });
  assert.equal(r.opcodeOrder, 'unknown'); assert.match(r.globals, /not derived/); assert.equal(r.counts.functions, 2);
  const d = await luaTool({ file, action: 'disassemble', out });
  assert.match(d.disassembly, /names would be guesses/); assert.equal(d.instructions, undefined); assert.deepEqual(await fs.readdir(out), []);
  assert.deepEqual((await luaTool({ file, action: 'strings' })).strings.items.map(s => s.text), ['bump', 'score', 'print', 'hi']);
});

/** A stripped Lua 5.1 LNUM chunk with one function and the string constant "x". */
const oneFunction = (code, { constants = 1 } = {}) => {
  const words = Buffer.alloc(code.length * 4); code.forEach((w, i) => words.writeUInt32LE(w >>> 0, i * 4));
  const int = v => { const b = Buffer.alloc(4); b.writeUInt32LE(v); return b; };
  return Buffer.concat([Buffer.from('1b4c7561510001040404080400000000' + '0000000000000000' + '00000202', 'hex'), int(code.length), words, int(constants), ...Array(constants).fill(Buffer.from('04020000007800', 'hex')), Buffer.alloc(16)]);
};

test('Lua 5.1 SETLIST with C = 0: the next word is a batch number, not an instruction or a global', async () => {
  for (const [setlist, batch, end] of [[34, 517, 0x0080001e], [31, 513, 0x00800023]]) { // these numbers would read as GETGLOBAL 8 0
    const file = await put('setlist.luac', oneFunction([setlist, batch, end]));
    assert.deepEqual((await luaTool({ file })).globals.read.items, []);
    const rows = (await luaTool({ file, action: 'disassemble' })).instructions.items;
    assert.deepEqual(rows.map(i => [i.pc, i.op, i.comment]), [[0, 'SETLIST', `batch ${batch}, from the next word`], [2, 'RETURN', undefined]]);
  }
});

test('instructions Lua 5.1 would reject make the opcode order unknown', async () => {
  const end = 0x0080001e, bad = {
    'opcode outside the table': [63], 'missing constant': [1 | 1 << 14], 'missing upvalue': [4], 'register outside the stack': [2 << 23],
    'comparison without a jump': [23], 'loop registers outside the stack': [32 | 131071 << 14], 'batch number in place of the final RETURN': [34],
  };
  assert.equal((await luaTool({ file: await put('ok.luac', oneFunction([1, 5, end])) })).opcodeOrder, 'standard');
  for (const [what, code] of Object.entries(bad)) assert.equal((await luaTool({ file: await put('bad.luac', oneFunction([...code, end])) })).opcodeOrder, 'unknown', what);
  const number = oneFunction([5, end]); number.set([9, 2, 0, 0, 0], number.indexOf(Buffer.from('0402000000', 'hex')));   // global named by an integer
  assert.equal((await luaTool({ file: await put('number.luac', Buffer.concat([number.subarray(0, 49), number.subarray(51)])) })).opcodeOrder, 'unknown');
});

test('modified VMs are refused with the header values', async () => {
  const good = Buffer.from(REAL.lua53, 'hex');
  const num = Buffer.from(good); num.writeDoubleLE(123.25, 25);            // LUAC_NUM check value
  await rejectsWith(luaTool({ file: await put('num.luac', num) }), 'BAD_FORMAT', /modified Lua VM.*"integerSize":8/s);
  const int = Buffer.from(good); int[17] = 0x99;                            // LUAC_INT check value
  await rejectsWith(luaTool({ file: await put('int53.luac', int) }), 'BAD_FORMAT', /integer check value/);
  const fmt = Buffer.from(good); fmt[5] = 1;                                // format byte
  await rejectsWith(luaTool({ file: await put('fmt.luac', fmt) }), 'BAD_FORMAT', /Format byte is 1/);
  const data = Buffer.from(good); data[8] = 0x0a;                           // LUAC_DATA damaged
  await rejectsWith(luaTool({ file: await put('data.luac', data) }), 'BAD_FORMAT', /LUAC_DATA/);
  const ins = Buffer.from(REAL.lua51, 'hex'); ins[9] = 8;                   // sizeof(Instruction)
  await rejectsWith(luaTool({ file: await put('ins.luac', ins) }), 'BAD_FORMAT', /Instruction size is 8.*"sizetSize":8/s);
  for (const last of [2, 8, 0x84]) {                                        // other LNUM integer types, and LNUM_COMPLEX
    const lnum = Buffer.from(ROUTER.openwrt, 'hex'); lnum[11] = last;
    await rejectsWith(luaTool({ file: await put('lnum.luac', lnum) }), 'BAD_FORMAT', new RegExp(`last header byte is ${last};`));
  }
  const v = Buffer.from(good); v[4] = 0x55;
  await rejectsWith(luaTool({ file: await put('v55.luac', v) }), 'BAD_FORMAT', /0x55 is not supported/);
  const jit = Buffer.from(REAL.luajit21, 'hex'); jit[3] = 9;
  await rejectsWith(luaTool({ file: await put('jit9.ljbc', jit) }), 'BAD_FORMAT', /version 9/);
  const flags = Buffer.from(REAL.luajit21, 'hex'); flags[4] = 0x48;
  await rejectsWith(luaTool({ file: await put('jitflags.ljbc', flags) }), 'BAD_FORMAT', /modified LuaJIT/);
});

test('truncated chunks of every kind give BAD_FORMAT or a warning, never a crash', async () => {
  for (const name of Object.keys(REAL)) {
    const whole = Buffer.from(REAL[name], 'hex');
    for (let cut = 4; cut < whole.length - 1; cut += 3) {
      // a cut exactly between two LuaJIT prototypes still lists what is there, with a warning
      try { const r = await luaTool({ file: await put('cut.luac', whole.subarray(0, cut)) }); assert.ok(r.warnings?.length, `${name} cut at ${cut} gave no warning`); } catch (e) { assert.equal(e.code, 'BAD_FORMAT', `${name} cut at ${cut}: ${e.stack}`); }
    }
  }
});

test('corrupted bytes never throw anything but RPError', async () => {
  let seed = 12345;
  const rand = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff);
  for (const name of Object.keys(REAL)) {
    for (let round = 0; round < 60; round++) {
      const b = Buffer.from(REAL[name], 'hex');
      for (let k = 0; k < 3; k++) b[5 + (rand() % (b.length - 5))] = rand() & 0xff;
      const file = await put('fuzz.luac', b);
      for (const action of ['inspect', 'functions', 'strings', 'disassemble']) {
        try { JSON.stringify(await luaTool({ file, action })); } catch (e) { assert.equal(e.code, 'BAD_FORMAT', `${name} round ${round} ${action}: ${e.stack}`); }
      }
    }
  }
});

test('implausible counts and deep nesting are refused', async () => {
  const huge = chunk51({}, { code: [RETURN], constants: [] });
  huge.writeInt32LE(0x7fffffff, 12 + 4 + 4 + 4 + 4);                        // instruction count
  await rejectsWith(luaTool({ file: await put('huge.luac', huge) }), 'BAD_FORMAT', /implausible count/);
  let deep = { code: [RETURN], constants: [] };
  for (let i = 0; i < 260; i++) deep = { code: [RETURN], constants: [], protos: [deep] };
  await rejectsWith(luaTool({ file: await put('deep.luac', chunk51({}, deep)) }), 'BAD_FORMAT', /nested deeper/);
});

test('containers, source text, garbage and bad arguments', async () => {
  const love = await luaTool({ file: await put('game.love', buildZip({ 'main.lua': 'print("hi")' })) });
  assert.equal(love.kind, 'love-archive'); assert.match(love.next, /re_archive/);
  const defold = await luaTool({ file: await put('game.arcd', Buffer.alloc(64, 1)) });
  assert.equal(defold.kind, 'defold-archive'); assert.match(defold.next, /re_archive/);
  const src = await luaTool({ file: await put('main.lua', 'local x = 1\nfunction f() return x end\n') });
  assert.equal(src.kind, 'lua-source');
  await rejectsWith(luaTool({ file: await put('garbage.bin', Buffer.alloc(512, 0xfe)) }), 'BAD_FORMAT');
  await rejectsWith(luaTool({ file: await put('empty.luac', Buffer.alloc(0)) }), 'BAD_FORMAT');
  await rejectsWith(luaTool({ file: path.join(dir, 'missing.luac') }), 'NOT_FOUND');
  await rejectsWith(luaTool({ file: await real('lua51'), action: 'run' }), 'INVALID_ARGUMENT');
  await rejectsWith(luaTool({}), 'INVALID_ARGUMENT');
});

test('secrets in string constants are redacted', async () => {
  const file = await put('secret.luac', chunk51({}, { code: [RETURN], constants: ['AKIAABCDEFGHIJKLMNOP', 'x'.repeat(400)] }));
  const r = await luaTool({ file, action: 'strings' });
  assert.match(r.strings.items[0].text, /^\[redacted secret: AKIA… 20 chars, id [0-9a-f]{12}\]$/);
  assert.match(r.strings.items[1].text, /… \(\+100 chars\)$/);
});
