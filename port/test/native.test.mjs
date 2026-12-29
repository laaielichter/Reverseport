// re_native and re_match: functions, listings and references without a disassembler installed, and an honest answer to
// "is this the same machine code". Object files are written by the test; with a C compiler here, real ones are added.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { nativeTool } from '../src/native-tool.mjs';
import { matchTool } from '../src/match.mjs';
import { game, buildObject } from './elf-fixture.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rp-native-'));
process.env.REVERSEPORT_HOME = path.join(dir, 'home');
test.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }));
let n = 0;
const put = async buf => { const f = path.join(dir, `f${++n}.o`); await fs.writeFile(f, buf); return f; };
const target = await put(game());
const match = async (changes, args = {}) => matchTool({ target, candidate: await put(game(changes)), function: 'spawn', log: false, ...args });

test('re_native: overview and function list', async () => {
  const o = await nativeTool({ file: target });
  assert.equal(o.arch, 'x86-64'); assert.equal(o.objectFile, true); assert.equal(o.functions.total, 3);
  const f = await nativeTool({ file: target, action: 'functions', match: 'sp*' });
  assert.deepEqual(f.items.map(i => i.function), ['spawn']);
  assert.equal(f.items[0].size, 93);
});

test('re_native: a listing names calls, variables, texts and float constants', async () => {
  const s = await nativeTool({ file: target, function: 'spawn' });
  assert.match(s.code, /mov edx, \[count\]/);
  assert.match(s.code, /lea rax, \[enemies\]/);
  assert.match(s.code, /lea rdi, \[\.LC0\] {3}; "too many"/);
  assert.match(s.code, /call sink/);
  assert.match(s.code, /jg loc_[0-9a-f]+/);
  assert.deepEqual(s.texts, ['too many']);
  assert.deepEqual(s.callers, { total: 1, items: ['wave'] });
  const w = await nativeTool({ file: target, function: 'wave' });
  assert.deepEqual(w.numbers, ['0.5f']);
  assert.equal(w.loops, 1);
  assert.deepEqual(w.calls, { spawn: 1 });
});

test('re_native: uses finds the function behind a text; paging and errors are clear', async () => {
  const u = await nativeTool({ file: target, action: 'uses', match: 'TOO MANY' });
  assert.deepEqual(u.items.map(i => [i.in, i.uses]), [['spawn', '"too many"']]);
  const c = await nativeTool({ file: target, action: 'uses', match: 'spawn' });
  assert.deepEqual(c.items.map(i => [i.in, i.how]), [['wave', 'call']]);
  const p = await nativeTool({ file: target, function: 'spawn', limit: 5 });
  assert.equal(p.nextOffset, 5); assert.equal(p.instructions, 22);
  await assert.rejects(nativeTool({ file: target, function: 'spwn' }), { code: 'NOT_FOUND' });
  await assert.rejects(nativeTool({ file: fileURLToPath(import.meta.url) }), { code: 'BAD_FORMAT' });
});

test('re_native: similar finds the same function in another build; rank puts the small one first', async () => {
  const s = await nativeTool({ file: target, action: 'similar', function: 'spawn', against: await put(game({ health: 120, text: 'full', call: 'log' })) });
  assert.equal(s.items[0].function, 'spawn'); assert.ok(s.items[0].similarity > 0.9);
  assert.equal((await nativeTool({ file: target, action: 'rank' })).items[0].function, 'leaf');
});

test('re_match: the same code matches, also when the data around it moved', async () => {
  const same = await match({});
  assert.equal(same.match, true); assert.equal(same.score, 100);
  const moved = await match({ data: { '.LC9': Buffer.from('another text\0') } });
  assert.equal(moved.match, true, 'texts are compared by content, not by label or address');
});

test('re_match: every kind of difference is found and named', async () => {
  const number = await match({ health: 120 });
  assert.equal(number.match, false);
  assert.deepEqual(number.firstDifference, { kind: 'number', at: '+0x27', original: 'mov DWORD PTR [rax+0xc], 0x64', yours: 'mov DWORD PTR [rax+0xc], 0x78' });
  assert.deepEqual(number.differences, { number: 1 });
  assert.deepEqual((await match({ text: 'too MANY' })).differences, { symbol: 1 }, 'another text');
  assert.deepEqual((await match({ call: 'sunk' })).differences, { symbol: 1 }, 'another function');
  const sign = await match({ sign: true });
  assert.deepEqual(sign.differences, { signedness: 1 }); assert.match(sign.hints[0], /unsigned/);
  assert.deepEqual((await match({ swap: true })).differences, { order: 1 });
});

test('re_match: no single changed bit in the code goes unnoticed', async () => {
  const src = game(), start = src.indexOf(Buffer.from('f30f1efa8b15', 'hex')), fields = [[6, 10], [0x15, 0x19], [0x37, 0x3b], [0x4a, 0x4e], [0x4f, 0x53]]; // the linker overwrites these
  for (let at = 0; at < 93; at++) {
    if (fields.some(([a, b]) => at >= a && at < b)) continue;
    const m = Buffer.from(src); m[start + at] ^= 1 << (at % 8);
    assert.equal((await matchTool({ target, candidate: await put(m), function: 'spawn', log: false })).match, false, `bit ${at % 8} of byte ${at}`);
  }
});

test('re_match: the log spots a repeat, a stall and a changed target', async () => {
  const own = path.join(dir, 'pinned.o'); await fs.writeFile(own, game());
  const go = async changes => (await matchTool({ target: own, candidate: await put(game(changes)), function: 'spawn' })).attempts;
  assert.equal((await go({ health: 1 })).number, 1);
  const again = await go({ health: 1 });
  assert.equal(again.sameAsAttempt, 1); assert.match(again.advice, /same machine code as attempt 1/);
  let last; for (let h = 2; h < 9; h++) last = await go({ health: h });
  assert.match(last.advice, /attempts without a better score/);
  await fs.writeFile(own, game({ health: 8 }));
  const swapped = await matchTool({ target: own, candidate: await put(game({ health: 8 })), function: 'spawn' });
  assert.equal(swapped.match, true);
  assert.equal(swapped.attempts.targetChanged, true);
  assert.match(swapped.next, /target file changed/, 'a match against a replaced original is not celebrated');
});

test('re_match: a whole file as a table, and files that cannot be compared', async () => {
  const t = await matchTool({ target, candidate: await put(game({ health: 120 })) });
  assert.equal(t.compared, 3); assert.equal(t.matching, 2);
  assert.deepEqual(t.items.map(i => [i.function, i.mainly]), [['spawn', 'number']]);
  const arm = await put(buildObject({ machine: 183, functions: { spawn: { code: '20008052 c0035fd6' } } }));
  await assert.rejects(matchTool({ target, candidate: arm, function: 'spawn' }), { code: 'INVALID_ARGUMENT' });
});

test('damaged files never crash the reader', async () => {
  const src = game(); let seed = 11; const rnd = k => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % k; };
  for (let k = 0; k < 150; k++) {
    const m = Buffer.from(k % 5 ? src : src.subarray(0, rnd(src.length))); for (let i = 0; i < 6 && m.length; i++) m[rnd(m.length)] = rnd(256);
    const f = await put(m);
    for (const call of [() => nativeTool({ file: f }), () => nativeTool({ file: f, action: 'uses', match: 'many' }), () => nativeTool({ file: f, function: 'spawn' }), () => matchTool({ target, candidate: f, log: false })]) await call().catch(e => assert.match(String(e.code), /^(BAD_FORMAT|NOT_FOUND|INVALID_ARGUMENT|UNSUPPORTED_VERSION)$/, e.stack));
  }
});

// ------------------------------------------------------------------------------------------------ with a C compiler
const cc = process.platform === 'linux' && ['x64', 'arm64'].includes(process.arch) && spawnSync('cc', ['--version']).status === 0;
test('objects of a real compiler: each function equals its linked copy, and not one compiled from other source', { skip: cc ? false : 'needs cc on Linux' }, async () => {
  const src = path.join(HERE, 'fixtures', 'native', 'game.c'), build = (out, ...a) => { const r = spawnSync('cc', ['-O2', '-o', path.join(dir, out), ...a], { encoding: 'utf8' }); assert.equal(r.status, 0, r.stderr); return path.join(dir, out); };
  const obj = build('game.o', '-c', src), other = build('other.o', '-c', '-DCHANGED', src), exe = build('game', src);
  const linked = await matchTool({ target: obj, candidate: exe });
  assert.equal(linked.matching, linked.compared, JSON.stringify(linked.items)); assert.ok(linked.compared >= 4);
  const changed = await matchTool({ target: obj, candidate: other });
  assert.deepEqual(changed.items.map(i => i.function).sort(), ['hash', 'spawn']);
  const stripped = path.join(dir, 'stripped'); await fs.copyFile(exe, stripped);
  if (spawnSync('strip', [stripped]).status === 0) {
    const u = await nativeTool({ file: stripped, action: 'uses', match: 'too many' });
    assert.equal(u.matched, 1); assert.match(u.items[0].in, /^sub_/);
    assert.match((await nativeTool({ file: stripped, function: u.items[0].in })).code, /"too many enemies/);
  }
});
