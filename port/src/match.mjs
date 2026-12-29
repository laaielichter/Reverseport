// re_match: is my recompiled function the same machine code as the original? Compares instruction by instruction with
// addresses and relocations taken out, names the first difference and what kind of source change usually causes it,
// and keeps the attempts, so an agent can check its own work instead of believing it.
import fs from 'node:fs/promises';
import path from 'node:path';
import { RPError, sha256, readHead, requireFile, MiB } from './util.mjs';
import { workspaceDir } from './workspace.mjs';
import { loadProgram, pretty, constant, KIND, LOCAL } from './native.mjs';

// Bits a relocation fills in, by file format, processor and relocation type; the rest of the instruction must be equal.
const PAGE = 0x60ffffe0, LOW12 = 0x003ffc00, B26 = 0x03ffffff, B19 = 0x00ffffe0;
const MASKS = {
  elf: { arm64: { 274: PAGE, 275: PAGE, 276: PAGE, 277: LOW12, 278: LOW12, 284: LOW12, 285: LOW12, 286: LOW12, 299: LOW12, 273: B19, 279: 0x0007ffe0, 280: B19, 282: B26, 283: B26, 311: PAGE, 312: LOW12, 541: PAGE, 542: LOW12, 549: LOW12, 551: LOW12, 562: PAGE, 563: LOW12, 564: LOW12 }, mips: { 4: B26, 5: 0xffff, 6: 0xffff, 7: 0xffff, 9: 0xffff, 10: 0xffff, 11: 0xffff } },
  coff: { arm64: { 3: B26, 4: PAGE, 5: PAGE, 6: LOW12, 7: LOW12, 9: LOW12, 10: LOW12, 11: LOW12, 15: B19, 16: 0x0007ffe0 } },
  macho: { arm64: { 2: B26, 3: PAGE, 4: LOW12, 5: PAGE, 6: LOW12, 8: PAGE, 9: LOW12 } },
};

const open = async file => { const { abs, size } = await requireFile(file); if (size > 1024 * MiB) throw new RPError('TOO_LARGE', `${path.basename(abs)} is over 1 GiB.`); return { abs, buf: await readHead(abs, size) }; };

/** The part of a branch or call that holds the distance. */
const branchMask = (arch, i) => (arch === 'arm64' ? `w${/^tbn?z$/.test(i.mnem) ? 0x0007ffe0 : i.flow === 'jcc' ? B19 : B26}` : arch === 'mips' ? `w${/^j(al)?$/.test(i.mnem) ? B26 : 0xffff}` : i.size > 4 ? `${i.size - 4}:4` : `${i.size - 1}:1`);
/** What an instruction reads from read-only data, by content, because its address and label differ: a text, a number, or the bytes. */
function literal(p, i, to) {
  const im = p.image; if (to === null || im.isCode(to) || im.sectionAt(to)?.write) return null;
  const t = im.textAt(to); if (t !== null && !NUMBER.test(i.mnem)) return JSON.stringify(t);
  const v = constant(im, i, to); if (v !== null) return v;
  if (i.ops.some(o => o.k === 'imm')) return null;
  const size = i.mem ? LOAD[i.mnem] : i.ops.find(o => o.k === 'mem' && !o.index)?.size ?? 0; if (!size || size > 16 || i.mnem === 'lea' || im.relocs.has(to)) return null;
  const b = im.bytesAt(to, size); return b?.length === size ? `0x${b.toString('hex')}` : null;
}
const NUMBER = /^(l[wd]c1|v?(mov|add|sub|mul|div|u?comi)s[sd]|ldr|fld|fmul|fadd|fsub|fdiv)/, LOAD = { lw: 4, lwc1: 4, ldc1: 8, lh: 2, lhu: 2, lb: 1, lbu: 1, ld: 8 };

/** The function as lines. `mask` says which bits of an instruction the linker or the load address decides. */
function units(p, f) {
  const im = p.image, ins = p.body(f), out = [], st = new Map(), end = f.addr + f.size, marks = im.object ? MASKS[im.format]?.[p.arch] ?? {} : null, words = p.arch === 'arm64' || p.arch === 'mips';
  while (ins.length > 1 && /^(int3|nop|xchg)/.test(ins[ins.length - 1].mnem) && ins[ins.length - 2].flow && p.arch !== 'mips') ins.pop();
  const uppers = p.arch === 'mips' && !im.object ? highHalves(p, ins) : null;
  for (const i of ins) {
    const bytes = im.buf.subarray(i.off, i.off + i.size), r = im.object ? p.relocOf(i) : null, raw = bytes.toString('hex');
    if (i.bad) { out.push({ rel: i.addr - f.addr, mnem: 'db', text: `db 0x${i.byte.toString(16)}`, ops: [], raw, mask: '', sure: im.object, cache: null }); continue; }
    let sym = null, lit = null, mask = '', aka = null, place = null, lost = false, self = null;
    const named = to => { aka ??= to; if (!words && to >= f.addr && to < end && i.flow !== 'call') self = to - f.addr; if (i.flow || (!words && im.isCode(to))) lost = p.symbolised && !p.fnMap.has(to) && !im.imports.has(to) && !/plt/.test(im.sectionAt(to)?.name ?? ''); const n = p.names.get(to) || im.imports.has(to) || !p.fnMap.has(to) ? p.nameOf(to) : null; return n && !LOCAL.test(n) && !/^range_extension_thunk|_veneer$/.test(n) ? n : null; };
    const inside = !r && i.flow !== 'call' && i.target !== null && i.target !== undefined && i.target >= f.addr && i.target < end;
    if (r) {
      mask = words ? `w${marks[r.type] ?? 0}` : `${r.at}:${r.type === 1 && p.arch === 'x86-64' && im.format !== 'macho' ? 8 : 4}`;
      if (r.second) mask += `,${r.second.at}:4`;
      const label = p.relocLabel(r); if (!LOCAL.test(label)) sym = label; else { place = label; lit = literal(p, i, p.relocTarget(r)); }
    } else if (i.target !== null && i.target !== undefined && !inside) { mask = branchMask(p.arch, i); sym = named(i.target); }
    else if (uppers?.has(i)) mask = 'w65535'; // the instruction with the low half carries the name
    else if (!inside) p.refsOf(i, st, (to, kind, at, whole) => {
      if (whole) return; // an offset from a pointer that is already complete belongs to the source
      if (p.arch === 'arm64') mask = `w${i.mnem === 'adrp' || i.mnem === 'adr' ? PAGE : /^ldr/.test(i.mnem) && i.ref !== undefined ? B19 : LOW12}`; else if (p.arch === 'mips') mask = 'w65535';
      else for (let k = i.size - 4; k > 0; k--) { const d = bytes.readInt32LE(k); if (i.ops.some(q => (q.k === 'mem' && q.disp === d && (q.rip || q.addr !== undefined || q.index || im.bits === 32)) || (q.k === 'imm' && q.v > 4096 && (q.v | 0) === d))) { mask = `${k}:4`; break; } }
      sym ??= named(to); if (!sym) lit ??= literal(p, i, to);
    });
    if (p.arch === 'arm64' && i.mnem === 'adrp') mask ||= `w${PAGE}`;
    let text = p.text(i); if (inside) text = text.replace(/(0x[0-9a-f]+|loc_[0-9a-f]+|[\w@.+]+)$/, `+0x${(i.target - f.addr).toString(16)}`);
    out.push({ rel: i.addr - f.addr, mnem: i.mnem, text, i, ops: i.ops, raw, mask, arch: p.arch, sure: im.object, jump: inside ? branchMask(p.arch, i) : '', reloc: r?.type, le: im.le, sym, aka: () => (aka === null ? [] : p.namesOf(aka)), lit, place, lost, self, inside, to: inside ? i.target - f.addr : null, cache: null });
  }
  return out;
}
/** The bytes with the masked bits cleared. */
function masked(u, mask) {
  if (!mask) return u.raw;
  const old = u.cache?.get(mask); if (old !== undefined) return old;
  const b = Buffer.from(u.raw, 'hex');
  if (mask[0] === 'w') { if (b.length === 4) { const m = Number(mask.slice(1)), w = ((u.le ? b.readUInt32LE(0) : b.readUInt32BE(0)) & ~m) >>> 0; if (u.le) b.writeUInt32LE(w); else b.writeUInt32BE(w); } } else for (const part of mask.split(',')) { const [at, n] = part.split(':').map(Number); b.fill(0, Math.min(at, b.length), Math.min(at + n, b.length)); }
  const v = b.toString('hex'); (u.cache ??= new Map()).set(mask, v); return v;
}
/** MIPS builds an address in two halves; the `lui` only makes sense together with the instruction that adds the rest. */
function highHalves(p, ins) {
  const out = new Map(), last = new Map(), st = new Map();
  for (const i of ins) { if (i.bad) continue; if (i.mnem === 'lui') last.set(i.ops[0], i); else p.refsOf(i, st, (to, kind) => { if (kind === KIND.call || kind === KIND.jump) return; const h = last.get(i.mem?.base ?? i.ops[1]); if (h && !out.has(h)) out.set(h, to); }); if (i.mnem === 'lui') p.refsOf(i, st, () => {}); }
  return out;
}
/**
 * The mask two lines are compared with, or null when they cannot be equal. An object file states its relocations;
 * in a linked file they are worked out, so the object file has the last word when only one side is one.
 */
function commonMask(a, b) { return a.sure === b.sure ? (a.mask === b.mask ? a.mask : null) : a.sure ? a.mask : b.mask; }
const plain = s => s.replace(/^.*!/, '').replace(/^\.pic\./, '').replace(/^_*imp_/, '').replace(/^_+/, '').replace(/@[\w@]*(?=$|\+)/, '').replace(/\.\d+(?=$|\+)/, '');
const equalName = (a, b) => a === b || plain(a) === plain(b);
/** Names agree when any alias of one place is the name the other side uses. */
const sameName = (a, b) => equalName(a.sym, b.sym) || (!a.sure && a.aka().some(n => equalName(pretty(n), b.sym))) || (!b.sure && b.aka().some(n => equalName(pretty(n), a.sym)));
/** A linker may shorten what the compiler wrote: a load of an address becomes the address, a far call a near one. */
function shortened(a, b) {
  if (a.sure === b.sure) return false;
  const o = a.sure ? a : b, l = a.sure ? b : a, reg = u => u.ops?.[0]?.r ?? u.ops?.[0];
  if (!(o.sym && l.sym ? sameName(o, l) : o.mask || o.reloc)) return false;
  if (o.arch === 'arm64' && o.reloc !== undefined && /^(adrp|add|ldr)$/.test(o.mnem)) return l.mnem === 'nop' || (o.mnem === 'adrp' && l.mnem === 'adr' && reg(o) === reg(l)) || (o.mnem === 'ldr' && l.mnem === 'ldr' && l.i.ref !== undefined && reg(o) === reg(l));
  return (o.mnem === 'adrp' && l.mnem === 'adr' && reg(o) === reg(l)) || (o.reloc === 37 && ((o.mnem === 'jalr' && l.mnem === 'bal') || (o.mnem === 'jr' && l.mnem === 'b')))
    || ((o.reloc === 41 || o.reloc === 42) && ((o.mnem === 'mov' && l.mnem === 'lea' && reg(o) === reg(l)) || (o.mnem === l.mnem && /^(call|jmp)$/.test(o.mnem))));
}
/** Two lines are the same when their bytes agree and, where both sides know it, they name the same thing. */
function same(a, b) {
  if (a.mnem !== b.mnem || a.raw.length !== b.raw.length) return shortened(a, b);
  const m = commonMask(a, b); if (m === null || masked(a, m) !== masked(b, m)) return shortened(a, b);
  return !m || !elsewhere(a, b);
}
/** Do two lines with equal bytes use different things? Raw bytes of linked files can hold addresses, so those say nothing there. */
function elsewhere(a, b) {
  if (a.sym && b.sym) return !sameName(a, b);
  if (a.self !== b.self) return true; // a jump table or label of the function itself
  if ((a.sym && b.lost) || (b.sym && a.lost)) return true; // one names a function, the other lands between functions
  return !!a.lit && !!b.lit && a.lit !== b.lit && (a.sure || b.sure || !/^0x/.test(a.lit));
}
function near(a, b, map) { return a.mnem === b.mnem && a.inside && b.inside && map.get(a.rel) === b.rel && a.jump === b.jump && masked(a, a.jump) === masked(b, b.jump); }

function align(a, b) {
  const n = a.length, m = b.length;
  // Equal head and tail first; the table is only built for the part in between.
  let s = 0; while (s < n && s < m && same(a[s], b[s])) s++;
  let e = 0; while (e < n - s && e < m - s && same(a[n - 1 - e], b[m - 1 - e])) e++;
  const A = a.slice(s, n - e), B = b.slice(s, m - e), rows = [];
  for (let k = 0; k < s; k++) rows.push([a[k], b[k]]);
  if (A.length * B.length > 30e6) { for (let k = 0; k < Math.max(A.length, B.length); k++) rows.push([A[k] ?? null, B[k] ?? null]); } else {
    const W = B.length + 1, D = new Float32Array((A.length + 1) * W), cost = (x, y) => (same(x, y) ? 0 : x.mnem === y.mnem ? 0.5 : 1.6);
    for (let i = 1; i <= A.length; i++) D[i * W] = i; for (let j = 1; j <= B.length; j++) D[j] = j;
    for (let i = 1; i <= A.length; i++) for (let j = 1; j <= B.length; j++) D[i * W + j] = Math.min(D[(i - 1) * W + j] + 1, D[i * W + j - 1] + 1, D[(i - 1) * W + j - 1] + cost(A[i - 1], B[j - 1]));
    const mid = []; let i = A.length, j = B.length;
    while (i || j) { const v = D[i * W + j]; if (i && j && Math.abs(v - (D[(i - 1) * W + j - 1] + cost(A[i - 1], B[j - 1]))) < 1e-4) mid.push([A[--i], B[--j]]); else if (i && Math.abs(v - (D[(i - 1) * W + j] + 1)) < 1e-4) mid.push([A[--i], null]); else mid.push([null, B[--j]]); }
    for (const r of mid.reverse()) rows.push(r);
  }
  for (let k = e; k > 0; k--) rows.push([a[n - k], b[m - k]]);
  return rows;
}

const SIGN = [['jl', 'jb'], ['jg', 'ja'], ['jle', 'jbe'], ['jge', 'jae'], ['sar', 'shr'], ['idiv', 'div'], ['movsx', 'movzx'], ['imul', 'mul'], ['asr', 'lsr'], ['sdiv', 'udiv'], ['b.lt', 'b.cc'], ['b.gt', 'b.hi'], ['b.ge', 'b.cs'], ['b.le', 'b.ls'], ['slt', 'sltu'], ['sra', 'srl'], ['lb', 'lbu'], ['lh', 'lhu'], ['div', 'divu'], ['mult', 'multu'], ['ldrsb', 'ldrb'], ['ldrsh', 'ldrh'], ['ldrsw', 'ldr'], ['cmovl', 'cmovb'], ['cmovg', 'cmova'], ['setl', 'setb'], ['setg', 'seta'], ['sxtw', 'uxtw'], ['cvtsi2ss', 'cvtsi2sd']];
const STACK = /^(rsp|esp|rbp|ebp|sp|x29|s8)$/;
const regsOf = u => (u.ops ?? []).flatMap(o => (typeof o === 'string' ? [o.replace(/^-?\d+\((\w+)\)$/, '$1')] : o.k === 'reg' ? [o.r] : o.k === 'mem' ? [o.base, o.index].filter(Boolean) : []));
const numsOf = u => (u.ops ?? []).flatMap(o => (typeof o === 'string' ? /^-?(0x)?[0-9a-f]+(\(|$)/.test(o) ? [o.replace(/\(.*/, '')] : [] : o.k === 'imm' || o.k === 'fimm' ? [String(o.v)] : o.k === 'mem' ? [String(o.disp)] : []));
const onStack = u => (u.ops ?? []).some(o => (typeof o === 'string' ? /\((sp|s8)\)$/.test(o) : o.k === 'mem' && STACK.test(o.base ?? '')));
function kindOf(a, b) {
  if (!a) return 'extra'; if (!b) return 'missing';
  if (a.mnem !== b.mnem) return SIGN.some(([x, y]) => (a.mnem === x && b.mnem === y) || (a.mnem === y && b.mnem === x)) ? 'signedness' : 'instruction';
  if (elsewhere(a, b)) return 'symbol';
  if (a.inside && b.inside) return 'branch';
  const form = u => (u.ops ?? []).map(o => (typeof o === 'string' ? (/^[a-z]/.test(o) ? 'r' : /\(/.test(o) ? 'm' : 'i') : o.k)).join(); if (form(a) !== form(b)) return 'instruction';
  const num = numsOf(a).join() !== numsOf(b).join(), reg = regsOf(a).join() !== regsOf(b).join();
  if (num && onStack(a) && onStack(b)) return 'stack';
  return num ? 'number' : reg ? 'register' : 'encoding';
}
const HINT = {
  register: 'Only registers differ: the logic is right. Try another declaration order, reuse or drop a temporary, or split an expression.',
  stack: 'Stack slots differ: check the number, size and order of local variables and arrays, and whether a value is kept in a variable.',
  number: 'A constant or field offset differs: check struct layouts, array sizes, element types and literals.',
  signedness: 'A signed and an unsigned operation are swapped: check int against unsigned, char and short types, and the types compared.',
  symbol: 'Another function, variable or text is used.',
  instruction: 'Different operations: check the expression, the operand types (float against double, int size) and the condition.',
  missing: 'The original has instructions yours lacks: a statement, a check, a store or a call is missing, or was optimised away.',
  extra: 'Yours has instructions the original lacks: an extra statement, conversion or reload of a value.',
  branch: 'A branch goes elsewhere: check the order of the blocks, an inverted condition, or an early return.',
  encoding: 'The same instruction in another encoding: usually another compiler or assembler version, not your source.',
  order: 'The same instructions in another order: move the statement, or change the evaluation order of an expression.',
};

const weight = kind => ({ missing: 1, extra: 1, register: 0.25, stack: 0.25, number: 0.4, branch: 0.2, encoding: 0.1, symbol: 0.4 })[kind] ?? 0.8;
const own = u => `${masked(u, u.mask)}|${u.mask && u.sym ? plain(u.sym) : ''}|${u.mask && u.lit ? u.lit : ''}`;

export function compareFunctions(pa, fa, pb, fb) {
  const a = units(pa, fa), b = units(pb, fb), rows = align(a, b), at = new Map();
  for (const [x, y] of rows) if (x && y) at.set(x.rel, y.rel);
  at.set(fa.size, fb.size);
  let equal = 0, open = 0, cost = 0, first = null, prefix = 0, broken = false; const kinds = {}, diffs = [], loose = [];
  rows.forEach(([x, y], k) => {
    const ok = x && y && (same(x, y) || (near(x, y, at) && x.i.size === y.i.size)) && !(x.inside && y.inside && (at.get(x.to) ?? x.to) !== y.to);
    if (ok && !x.inside && commonMask(x, y) && !(x.sym && y.sym) && !(x.lit && y.lit)) { open++; const p1 = x.place ?? x.sym, p2 = y.place ?? y.sym; if (p1 && p2 && p1 !== p2 && loose.length < 5) loose.push({ at: `+0x${x.rel.toString(16)}`, original: p1, yours: p2 }); }
    if (ok) { equal++; if (!broken) prefix++; return; }
    broken = true;
    const kind = kindOf(x, y); kinds[kind] = (kinds[kind] ?? 0) + 1; diffs.push({ k, kind }); cost += weight(kind);
    first ??= { k, kind, ...(x ? { at: `+0x${x.rel.toString(16)}`, original: x.text } : {}), ...(y ? { yours: y.text, ...(x ? {} : { at: `+0x${y.rel.toString(16)}` }) } : {}) };
  });
  // A line that turns up at another place only moved: that is one kind of its own, however the lines were paired.
  const left = new Map(), right = new Map(), put = (m, u, d) => { const k = own(u), l = m.get(k); if (l) l.push(d); else m.set(k, [d]); };
  for (const d of diffs) { const [x, y] = rows[d.k]; if (x) put(left, x, d); if (y) put(right, y, d); }
  const paired = (m, other) => { const out = new Set(); for (const [k, l] of m) for (const d of l.slice(0, other.get(k)?.length ?? 0)) out.add(d); return out; };
  const movedX = paired(left, right), movedY = paired(right, left), moved = diffs.filter(d => (!rows[d.k][0] || movedX.has(d)) && (!rows[d.k][1] || movedY.has(d)));
  if (moved.length) { for (const d of moved) { if (!--kinds[d.kind]) delete kinds[d.kind]; cost -= weight(d.kind) - 0.3; if (first.k === d.k) first.kind = 'order'; d.kind = 'order'; } kinds.order = Math.ceil(moved.length / 2); }
  if (first) delete first.k;
  const n = Math.max(a.length, b.length), identical = !diffs.length && a.length === b.length;
  return { identical, score: identical ? 100 : Math.max(0, Math.min(99.99, Math.round((1 - cost / Math.max(1, n)) * 10000) / 100)), rows, diffs, kinds, first, prefix, equal, open, loose, sizes: [a.length, b.length], bytes: [fa.size, fb.size], units: [a, b], fingerprint: sha256(Buffer.from(b.map(u => own(u)).join('\n'))).slice(0, 16) };
}
/** Changed places with a few equal lines around them, as a unified listing. */
function render(c, { context = 2, limit = 80 } = {}) {
  const show = new Set(); for (const d of c.diffs) for (let k = d.k - context; k <= d.k + context; k++) if (k >= 0 && k < c.rows.length) show.add(k);
  const out = [], kind = new Map(c.diffs.map(d => [d.k, d.kind])); let last = -1, cut = 0;
  for (const k of [...show].sort((x, y) => x - y)) {
    if (out.length >= limit) { cut++; continue; }
    if (k !== last + 1) out.push('  …'); last = k;
    const [x, y] = c.rows[k];
    if (!kind.has(k)) out.push(`   ${x.rel.toString(16).padStart(4)}  ${x.text}`);
    else { if (x) out.push(` - ${x.rel.toString(16).padStart(4)}  ${x.text}${x.lit ? `   ; ${x.lit}` : ''}${y ? '' : `   (${kind.get(k)})`}`); if (y) out.push(` + ${y.rel.toString(16).padStart(4)}  ${y.text}${y.lit ? `   ; ${y.lit}` : ''}   (${kind.get(k)})`); }
  }
  if (cut) out.push(`  … ${cut} more lines`);
  return out;
}

async function program(file, arch) { const { abs, buf } = await open(file); return { abs, buf, p: loadProgram(buf, { arch, name: path.basename(abs) }) }; }
function pickFunction(side, name, other) {
  const { p, abs } = side;
  if (!p.functions.length) throw new RPError('NOT_FOUND', `${path.basename(abs)} holds no functions, only data.`);
  if (name === undefined && p.functions.length === 1) return p.functions[0];
  if (name === undefined) throw new RPError('INVALID_ARGUMENT', `${path.basename(abs)} has ${p.functions.length} functions; name one with ${other}.`);
  const r = p.find(name);
  if (!r.hit && other === 'as' && p.functions.length === 1) return p.functions[0];
  if (!r.hit) throw new RPError('NOT_FOUND', `No function ${name} in ${path.basename(abs)}.${r.near?.length ? ` Close: ${r.near.join(', ')}.` : ' re_native {file, action:"functions"} lists them.'}`);
  return r.hit;
}

export async function matchTool({ target, candidate, function: fn, as, arch, limit = 80, context = 2, log = true } = {}) {
  const A = await program(target, arch), B = await program(candidate, arch);
  if (A.p.arch !== B.p.arch) throw new RPError('INVALID_ARGUMENT', `The files are for different processors: ${A.p.arch} and ${B.p.arch}.`);
  if (!A.p.supported) throw new RPError('UNSUPPORTED_VERSION', `re_match reads x86, x86-64, ARM64 and MIPS code; this is ${A.p.arch}.`);
  if (fn === undefined && as === undefined && (A.p.functions.length > 1 || B.p.functions.length > 1)) return table(A, B, limit);
  const fa = pickFunction(A, fn, 'function'), fb = pickFunction(B, as ?? (B.p.functions.length === 1 && fn === undefined ? undefined : A.p.names.get(fa.addr)?.name ?? fn), 'as');
  const c = compareFunctions(A.p, fa, B.p, fb), kinds = Object.entries(c.kinds).sort((x, y) => y[1] - x[1]);
  const out = { function: A.p.fnName(fa), target: A.abs, candidate: B.abs, arch: A.p.arch, match: c.identical, score: c.score, instructions: { original: c.sizes[0], yours: c.sizes[1], equal: c.equal, equalFromStart: c.prefix }, bytes: { original: c.bytes[0], yours: c.bytes[1] } };
  if (!c.identical) Object.assign(out, { firstDifference: c.first, differences: Object.fromEntries(kinds), hints: kinds.slice(0, 3).map(([k]) => HINT[k]), diff: render(c, { context, limit }) });
  if (c.open) out.notCompared = `${c.open} reference${c.open === 1 ? '' : 's'} to something that has no name in one of the files: that both point at the same thing was not checked.`;
  if (c.loose.length) out.otherPlace = c.loose;
  if (log) out.attempts = await remember(A, fa, c);
  out.next = out.attempts?.targetChanged ? out.attempts.advice : c.identical && c.loose.length ? 'The instructions are the same. otherPlace lists references that land somewhere else in an unnamed section: check those by hand (a different table or static variable, or only another layout of the file).' : c.identical ? 'The machine code is the same. Names, comments and types are still yours to choose: make the source readable, then compare once more.' : out.attempts?.advice ?? 'Change the source, compile with the original compiler and flags, and call re_match again.';
  return out;
}
/** Every function both files have, worst first: the state of a whole object file or build. */
function table(A, B, limit) {
  const rows = [], by = new Map(); for (const f of B.p.functions) { const n = B.p.names.get(f.addr)?.name; if (n) by.set(pretty(n), f); }
  let done = 0, only = 0; const missing = [], stop = Date.now() + 25000; let partial = false;
  for (const f of A.p.functions) {
    const s = A.p.names.get(f.addr); if (!s) { only++; continue; }
    const n = pretty(s.name), g = by.get(n); if (!g) { missing.push(n); continue; }
    if (Date.now() > stop) { partial = true; break; }
    const c = compareFunctions(A.p, f, B.p, g); if (c.identical) done++;
    rows.push({ function: n, score: c.score, match: c.identical, instructions: c.sizes[0], ...(c.identical ? {} : { mainly: Object.entries(c.kinds).sort((x, y) => y[1] - x[1])[0]?.[0] }) });
  }
  if (!rows.length) throw new RPError('NOT_FOUND', 'The files share no function names. Give function and as (names or addresses).');
  const total = rows.reduce((s, r) => s + r.instructions, 0);
  return { target: A.abs, candidate: B.abs, arch: A.p.arch, compared: rows.length, matching: done, matchingInstructions: total ? Math.round(rows.filter(r => r.match).reduce((s, r) => s + r.instructions, 0) / total * 10000) / 100 : 0, notInCandidate: missing.length, ...(missing.length ? { missing: missing.slice(0, 20) } : {}), ...(only ? { withoutName: only } : {}), ...(partial ? { partial: true } : {}), items: rows.filter(r => !r.match).sort((x, y) => y.score - x.score || x.instructions - y.instructions).slice(0, limit), next: 'The list shows what does not match yet, closest first. re_match with function shows one of them line by line.' };
}

/** The attempts of one function, kept by the original's own bytes. A changed original is reported, never accepted silently. */
async function remember(A, f, c) {
  const dir = await workspaceDir('match'), name = A.p.fnName(f), code = sha256(Buffer.from(c.units[0].map(u => u.raw).join(''))).slice(0, 24), file = path.join(dir, `${sha256(Buffer.from(`${A.abs}|${name}`)).slice(0, 24)}.json`);
  let log = { target: A.abs, function: name, code, attempts: [] }, changed = false;
  try { const old = JSON.parse(await fs.readFile(file, 'utf8')); if (old.function === name && Array.isArray(old.attempts)) { changed = old.code !== code; log = changed ? { ...log, before: { code: old.code, attempts: old.attempts.length } } : old; } } catch { /* the first attempt */ }
  const again = log.attempts.findIndex(x => x.fingerprint === c.fingerprint) + 1, best = log.attempts.reduce((m, x) => Math.max(m, x.score), 0);
  log.attempts.push({ at: new Date().toISOString(), score: c.score, match: c.identical, fingerprint: c.fingerprint, kinds: c.kinds });
  if (log.attempts.length > 500) log.attempts.splice(0, log.attempts.length - 500);
  await fs.writeFile(file, JSON.stringify(log));
  const n = log.attempts.length, since = n - 1 - log.attempts.findLastIndex((x, i) => x.score > Math.max(-1, ...log.attempts.slice(0, i).map(y => y.score)));
  let advice = null;
  if (changed) advice = 'The original function is not the one of earlier attempts: the target file changed. Check that nobody replaced it before you trust this result.';
  else if (!c.identical && again) advice = `This is the same machine code as attempt ${again}: the source change had no effect. Change something else.`;
  else if (!c.identical && since >= 6) advice = `${since} attempts without a better score (best ${Math.max(best, c.score)}). Look at a similar function that already matches (re_native action "similar"), or stop here and tell the user what is left.`;
  return { number: n, best: Math.max(best, c.score), ...(again ? { sameAsAttempt: again } : {}), ...(changed ? { targetChanged: true } : {}), ...(advice ? { advice } : {}) };
}
