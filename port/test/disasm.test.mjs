// The disassemblers behind re_native and re_match. Known encodings are written out here; on Linux a whole program is
// compared with objdump as well, because one wrong instruction length shifts everything after it.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { decodeX86, textX86 } from '../src/x86.mjs';
import { decodeA64, textA64 } from '../src/arm64.mjs';
import { decodeMips, textMips } from '../src/mips.mjs';

const x86 = (hex, bits = 64, addr = 0x1000) => { const b = Buffer.from(hex.replace(/ /g, ''), 'hex'), i = decodeX86(b, 0, addr, bits); assert.equal(i.size, b.length, `${hex}: length`); return textX86(i); };

test('x86-64: prefixes, addressing, SSE and AVX', () => {
  for (const [hex, text] of [
    ['f30f1efa', 'endbr64'], ['55', 'push rbp'], ['4889e5', 'mov rbp, rsp'], ['4883ec10', 'sub rsp, 0x10'], ['c3', 'ret'],
    ['e8fbefffff', 'call 0x0'], ['0f84fa000000', 'je 0x1100'], ['ebfe', 'jmp 0x1000'],
    ['488b04c8', 'mov rax, [rax+rcx*8]'], ['488d050a000000', 'lea rax, [0x1011]'], ['c7458c64000000', 'mov DWORD PTR [rbp-0x74], 0x64'],
    ['f30f1015f8000000', 'movss xmm2, [0x1100]'], ['660fefc0', 'pxor xmm0, xmm0'], ['c5f877', 'vzeroupper'], ['c5fc58c1', 'vaddps ymm0, ymm0, ymm1'],
    ['49b88877665544332211', 'movabs r8, 0x1122334455667788'], ['660f1f840000000000', 'nop WORD PTR [rax+rax*1]'],
  ]) assert.equal(x86(hex), text, hex);
});

test('x86, 32-bit: the same bytes read differently', () => {
  assert.equal(x86('40', 32), 'inc eax');
  assert.equal(x86('a144332211', 32), 'mov eax, [0x11223344]');
  assert.equal(x86('d9450c', 32), 'fld DWORD PTR [ebp+0xc]');
  assert.equal(x86('6800204000', 32), 'push 0x402000');
});

test('ARM64: aliases as an assembler writes them', () => {
  const t = (word, addr = 0x1000) => textA64(decodeA64(word, addr), {});
  assert.equal(t(0xd65f03c0), 'ret');
  assert.equal(t(0xa9be7bfd), 'stp x29, x30, [sp, #-32]!');
  assert.equal(t(0x910003fd), 'mov x29, sp');
  assert.equal(t(0x94000004), 'bl 0x1010');
  assert.equal(t(0x52800c80), 'mov w0, #0x64');
  assert.equal(t(0x34000040), 'cbz w0, 0x1008');
  assert.equal(t(0x1e202820), 'fadd s0, s1, s0');
  assert.equal(t(0xf9400c01), 'ldr x1, [x0, #24]');
  assert.equal(decodeA64(0x00000000, 0).unsure, true, 'unknown words are marked, not guessed');
});

test('MIPS: big-endian words as on N64 and PS2-era tools', () => {
  const t = (word, addr = 0x80000000) => textMips(decodeMips(word, addr), {});
  assert.equal(t(0x27bdffe8), 'addiu sp, sp, -24');
  assert.equal(t(0xafbf0014), 'sw ra, 20(sp)');
  assert.equal(t(0x03e00008), 'jr ra');
  assert.equal(t(0x00000000), 'nop');
  assert.equal(t(0x3c048001), 'lui a0, 0x8001');
  assert.equal(t(0x0c000400), 'jal 0x80001000');
});

test('any bytes: a length of at least one, or null, and never past the end', () => {
  let seed = 3; const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) >> 8 & 255;
  for (let k = 0; k < 30000; k++) {
    const b = Buffer.from(Array.from({ length: 1 + (k % 16) }, rnd)), i = decodeX86(b, 0, 0x1000, k % 2 ? 64 : 32);
    if (i) { assert.ok(i.size >= 1 && i.size <= 15); textX86(i); }
    if (b.length >= 4) { textA64(decodeA64(b.readUInt32LE(0), 0x1000), {}); textMips(decodeMips(b.readUInt32BE(0), 0x1000), {}); }
  }
});

const bash = '/bin/bash', od = process.platform === 'linux' && process.arch === 'x64' && fs.existsSync(bash) && /GNU objdump/.test(spawnSync('objdump', ['--version'], { encoding: 'utf8' }).stdout ?? '');
test('a whole program reads the same as with objdump', { skip: od ? false : 'needs GNU objdump on x86-64 Linux' }, () => {
  const run = (...a) => spawnSync('objdump', a, { encoding: 'utf8', maxBuffer: 1 << 30 }).stdout.split('\n'), head = run('-h', bash).find(l => /\s\.text\s/.test(l)).trim().split(/\s+/);
  const buf = fs.readFileSync(bash), va = parseInt(head[3], 16), off = parseInt(head[5], 16);
  const norm = s => s.replace(/#.*$/, '').replace(/<[^>]*>/g, '').replace(/\s+/g, ' ').trim().replace(/, ?/g, ',').replace(/^(data16 |cs |ds |es |ss |rex\.\w+ |rex |addr32 |notrack )+/, '').replace(/^((?:bnd )?(?:j\w+|call|loop\w*|xbegin)) ([0-9a-f]+)$/, '$1 0x$2').replace(/\{[^}]*\}/g, '');
  let n = 0, wrong = 0, next = null; const lengths = [];
  for (const l of run('-d', '-M', 'intel', '--no-show-raw-insn', '-w', '-j', '.text', bash)) {
    const m = /^\s*([0-9a-f]+):\t(.*)$/.exec(l); if (!m) continue;
    const a = parseInt(m[1], 16); if (next !== null && next !== a) lengths.push(m[1]);
    const i = decodeX86(buf, off + a - va, a, 64); n++; next = i ? a + i.size : null;
    if (!/\(bad\)/.test(m[2]) && (!i || norm(textX86(i, { full: true })) !== norm(m[2]))) wrong++;
  }
  assert.ok(n > 50000); assert.deepEqual(lengths.slice(0, 5), []); assert.ok(wrong / n < 0.001, `${wrong} of ${n} differ`);
});
