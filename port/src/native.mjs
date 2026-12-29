// Machine code without a disassembler installed: functions, callers and callees, who uses a text or import, listings
// with names, texts and constants filled in, and look-alike functions. x86, x86-64 and ARM64; other processors list
// their functions only.
import { decodeX86, textX86 } from './x86.mjs';
import { decodeA64, textA64 } from './arm64.mjs';
import { decodeMips, textMips } from './mips.mjs';
import { demangle } from './demangle.mjs';
import { NativeImage } from './nativeimage.mjs';
import { RPError } from './util.mjs';

const KNOWN = new Set(['x86', 'x86-64', 'arm64', 'mips']);
const hex = v => `0x${v.toString(16)}`;
/** Labels a compiler or assembler made up: they differ between two builds of the same source. */
export const LOCAL = /^(\.L|L[A-Z]{0,4}\d+$|\$|\.(ro)?data|\.bss|\.text|\.rdata|__(text|const|cstring|literal\d+|data|bss|common|ustring)(?=$|\+))/;

/** Growable column store for references: one object per reference would not fit for a large game. */
class Refs {
  constructor() { this.n = 0; this.cap = 1 << 16; this.at = new Float64Array(this.cap); this.to = new Float64Array(this.cap); this.fn = new Uint32Array(this.cap); this.kind = new Uint8Array(this.cap); }
  push(at, to, fn, kind) {
    if (this.n === this.cap) { this.cap *= 2; for (const k of ['at', 'to', 'fn', 'kind']) { const a = new this[k].constructor(this.cap); a.set(this[k]); this[k] = a; } }
    this.at[this.n] = at; this.to[this.n] = to; this.fn[this.n] = fn; this.kind[this.n++] = kind;
  }
  /** Rows sorted by target, for lookups. */
  index() { if (!this.order || this.order.length !== this.n) { this.order = Uint32Array.from({ length: this.n }, (_, i) => i); this.order.sort((a, b) => this.to[a] - this.to[b] || this.at[a] - this.at[b]); } return this.order; }
  *toRange(lo, hi) { const o = this.index(); let a = 0, b = this.n; while (a < b) { const m = (a + b) >> 1; if (this.to[o[m]] < lo) a = m + 1; else b = m; } for (; a < this.n && this.to[o[a]] <= hi; a++) yield o[a]; }
}
export const KIND = { call: 1, jump: 2, data: 3, read: 4, write: 5 };
const KIND_NAME = ['', 'call', 'jump', 'address', 'read', 'write'];

export class Program {
  constructor(image) {
    this.image = image; this.arch = image.arch; this.supported = KNOWN.has(image.arch) && (image.arch !== 'arm64' || image.le);
    this.names = new Map();
    for (const s of image.symbols) { const old = this.names.get(s.addr); if (!old || (s.func && !old.func) || (s.global && !old.global && s.func === old.func)) this.names.set(s.addr, s); }
    this.collect();
  }
  // ---------------------------------------------------------------- functions
  collect() {
    const im = this.image, fns = new Map(), add = (addr, size, src) => { if (im.offsetOf(addr) < 0 || !im.isCode(addr)) return; const f = fns.get(addr); if (f) { if (size && !f.size) f.size = size; if (src === 'symbol') f.src = src; } else fns.set(addr, { addr, size: size || 0, src }); };
    const starts = im.rangeSource === 'LC_FUNCTION_STARTS'; // a list of starts: the end is the next one, padding included
    for (const r of im.ranges) if (!r.part) add(r.addr, starts ? 0 : r.size, 'unwind');
    for (const s of im.symbols) if (s.func && !im.imports.has(s.addr)) add(s.addr, s.size, 'symbol');
    if (im.entry) add(im.entry, 0, 'entry');
    this.fnMap = fns;
    // Files without an unwind table (32-bit Windows) or symbols: every direct call names a function.
    if (this.supported && !im.object && (!im.ranges.length || im.arch === 'x86')) this.fromCalls();
    this.settle();
    const named = this.functions.reduce((n, f) => n + (this.names.has(f.addr) ? 1 : 0), 0); this.symbolised = named > this.functions.length * 0.9;
  }
  settle() {
    const im = this.image, list = this.functions = [...this.fnMap.values()].sort((a, b) => a.addr - b.addr);
    list.forEach((f, i) => { const s = im.sectionAt(f.addr) ?? { addr: f.addr, size: 1, fileSize: 1 }, end = s.addr + Math.min(s.size, s.fileSize), next = list[i + 1]?.addr ?? Infinity; if (!f.size || f.guessed) { f.size = Math.max(1, Math.min(next, end) - f.addr); f.guessed = true; } else if (f.addr + f.size > end) f.size = end - f.addr; });
    this.starts = Float64Array.from(list, f => f.addr);
  }
  /** Index of the function that contains an address, or -1. */
  indexAt(addr) { const s = this.starts; let lo = 0, hi = s.length - 1, hit = -1; while (lo <= hi) { const m = (lo + hi) >> 1; if (s[m] <= addr) { hit = m; lo = m + 1; } else hi = m - 1; } return hit >= 0 && addr < s[hit] + this.functions[hit].size ? hit : -1; }
  /** Direct call targets, plus code that starts right after padding with a stack frame. */
  fromCalls() {
    const im = this.image, limit = Date.now() + 15000;
    for (const s of im.sections) {
      if (!s.exec || s.off === null) continue;
      const end = s.off + s.fileSize;
      let pad = true;
      for (let o = s.off, a = s.addr; o < end;) {
        const i = this.decode(o, a);
        if (!i) { o++; a++; pad = false; continue; }
        if (i.flow === 'call' && i.target !== null && im.isCode(i.target) && !this.fnMap.has(i.target) && !im.imports.has(i.target) && this.decode(im.offsetOf(i.target), i.target)) this.fnMap.set(i.target, { addr: i.target, size: 0, src: 'call' });
        if (pad && im.arch !== 'arm64' && im.buf[o] === 0x55 && (im.buf.readUInt16BE(Math.min(o + 1, im.buf.length - 2)) === 0x8bec || im.buf.readUInt16BE(Math.min(o + 1, im.buf.length - 2)) === 0x89e5) && !this.fnMap.has(a)) this.fnMap.set(a, { addr: a, size: 0, src: 'frame' });
        pad = i.flow === 'trap' || i.flow === 'ret' || (pad && /^(nop|xchg|int3|lea)/.test(i.mnem)) || (i.flow === 'jmp' && !!i.target);
        o += i.size; a += i.size;
        if ((o & 0xfffff) < 4 && Date.now() > limit) { this.partial = 'The search for functions stopped after 15 seconds.'; return; }
      }
    }
  }
  decode(off, addr) {
    const b = this.image.buf;
    if (off < 0) return null;
    if (this.arch === 'arm64') return off + 4 <= b.length ? decodeA64(b.readUInt32LE(off), addr) : null;
    if (this.arch === 'mips') return off + 4 <= b.length ? decodeMips(this.image.le ? b.readUInt32LE(off) : b.readUInt32BE(off), addr) : null;
    if (!this.supported) return null;
    const i = decodeX86(b, off, addr, this.image.bits);
    return i && off + i.size <= b.length ? i : null;
  }
  /** The relocation inside an instruction of an object file: what the linker will fill in. `plus` is the distance from the symbol. */
  relocOf(i) {
    const im = this.image, m = im.relocs; if (!m.size) return null;
    let first = null;
    for (let k = 0; k < i.size; k++) {
      const r = m.get(i.addr + k); if (!r) continue;
      // ELF counts from the relocated field; the processor from the end of the instruction.
      const relative = im.format === 'elf' && (this.arch === 'x86-64' ? ![1, 10, 11].includes(r.type) : this.arch === 'x86' && (r.type === 2 || r.type === 4));
      const hit = { ...r, at: k, plus: (r.addend ?? 0) + (relative ? i.size - k : 0) };
      if (first) { first.second = hit; break; } // x86 can store one address at another
      first = hit;
    }
    return first;
  }
  relocTarget(r) { return r.value === null ? null : r.value + r.plus; }
  /** What a relocation refers to: a symbol with its distance, or a place in a section. */
  relocLabel(r) {
    const t = this.relocTarget(r), local = r.section || LOCAL.test(r.name), at = n => (n ? (n > 0 ? `+${hex(n)}` : `-${hex(-n)}`) : '');
    if (!local) return `${pretty(r.name)}${at(r.plus)}`;
    const n = t !== null ? this.nameOf(t) : null; if (n && !LOCAL.test(n)) return n;
    return `${r.name}${at(r.plus)}`;
  }
  text(i) {
    if (i.data) return `.long ${i.ops[0].v < 0 ? '-' : ''}0x${Math.abs(i.ops[0].v).toString(16)}`;
    const r = this.image.object ? this.relocOf(i) : null;
    if (r) {
      const l = this.relocLabel(r), n = () => l;
      if (this.arch === 'mips') { const w = { 5: '%hi', 6: '%lo', 7: '%gp_rel', 9: '%got', 11: '%call16' }[r.type], t = textMips(i, { name: n }); return w ? t.replace(/-?(0x)?[0-9a-f]+(?=(\(\w+\))?$)/, `${w}(${l})`) : t; }
      if (this.arch !== 'arm64') { const out = {}, imm = i.ops.some(o => o.k === 'imm'); for (const x of [r, r.second]) if (x) out[imm && x.at + (x.type === 1 && this.arch === 'x86-64' && i.mnem === 'movabs' ? 8 : 4) === i.size ? 'imm' : 'mem'] = this.relocLabel(x); return textX86(i, { reloc: out }); }
      const t = textA64(i, { name: n, reloc: true }); if (i.flow || /^adrp?$/.test(i.mnem) || t.includes(l)) return t;
      return /\]$/.test(t) ? t.replace(/(, #[^\]]*)?\]$/, `, :lo12:${l}]`) : t.replace(/#[^,]*$/, `:lo12:${l}`);
    }
    const n = a => this.nameOf(a);
    if (this.arch === 'mips') return textMips(i, { name: n });
    return this.arch === 'arm64' ? textA64(i, { name: n }) : textX86(i, { name: n }); }

  // ---------------------------------------------------------------- names
  nameOf(addr) {
    const im = this.image, imp = im.imports.get(addr);
    if (imp) return imp;
    const s = this.names.get(addr);
    if (s) return pretty(s.name);
    if (this.fnMap.has(addr)) return `sub_${addr.toString(16)}`;
    // Inside a table or structure whose size is known: its name and the distance.
    if (!this.sized) this.sized = [...this.names.values()].filter(x => x.size > 1 && !x.func && !im.isCode(x.addr)).sort((a, b) => a.addr - b.addr);
    let lo = 0, hi = this.sized.length - 1, hit = null; while (lo <= hi) { const m = (lo + hi) >> 1; if (this.sized[m].addr <= addr) { hit = this.sized[m]; lo = m + 1; } else hi = m - 1; }
    return hit && addr < hit.addr + hit.size ? `${pretty(hit.name)}+${hex(addr - hit.addr)}` : null;
  }
  /** Every name an address has: aliases such as strtod and __strtod. */
  namesOf(addr) { if (!this.aliases) { this.aliases = new Map(); for (const y of this.image.symbols) { const l = this.aliases.get(y.addr); if (l) l.push(y.name); else this.aliases.set(y.addr, [y.name]); } } return this.aliases.get(addr) ?? []; }
  fnName(f) { return this.nameOf(f.addr) ?? `sub_${f.addr.toString(16)}`; }
  /** A function by name (exact, then demangled, then unique part), or address. */
  find(what) {
    const t = String(what).trim(), m = /^(?:0x|sub_|fcn\.|FUN_)?([0-9a-fA-F]+)$/.exec(t);
    if (m && (/^(0x|sub_|fcn\.|FUN_)/.test(t) || !this.functions.some(f => this.names.get(f.addr)?.name === t))) { const i = this.indexAt(parseInt(m[1], 16)); if (i >= 0) return { hit: this.functions[i] }; if (/^(0x|sub_|fcn\.|FUN_)/.test(t)) return { hit: null, near: [] }; }
    const exact = this.functions.filter(f => { const n = this.names.get(f.addr)?.name; return n === t || (n && pretty(n) === t); });
    if (exact.length) return { hit: exact[0], more: exact.length - 1 };
    const low = t.toLowerCase(), part = this.functions.filter(f => { const n = this.names.get(f.addr)?.name; return n && (n.toLowerCase().includes(low) || pretty(n).toLowerCase().includes(low)); });
    return part.length === 1 ? { hit: part[0] } : { hit: null, near: part.slice(0, 12).map(f => this.fnName(f)), count: part.length };
  }

  // ---------------------------------------------------------------- one function
  /** Instructions of a function. Jump tables that sit between code are left out. */
  body(f, max = 200000) {
    const out = [], im = this.image; let o = im.offsetOf(f.addr), a = f.addr; const end = f.addr + f.size;
    if (o < 0) return out;
    const tables = new Set(); let stopAt = Infinity;
    while (a < end && out.length < max) {
      if (a >= stopAt) break;
      const table = im.data.length ? im.data.find(([from, size]) => a >= from && a + 4 <= from + size) : null;
      if (table) { const v = im.buf.readInt32LE(o); out.push({ addr: a, off: o, size: 4, mnem: '.long', ops: [{ k: 'imm', v, size: 4 }], flow: null, target: null, data: true }); o += 4; a += 4; continue; }
      const i = this.decode(o, a);
      if (!i || a + i.size > end) { out.push({ addr: a, off: o, size: 1, mnem: 'db', ops: [], bad: true, byte: im.buf[o], flow: null }); o++; a++; continue; }
      i.off = o; out.push(i);
      for (const p of i.ops) if (p.k === 'mem' && p.index && p.scale === 4 && p.disp) { const t = im.isCode(p.disp) ? p.disp : im.base !== undefined && im.isCode(im.base + p.disp) ? im.base + p.disp : null; if (t !== null && t > a && t < end && !tables.has(t)) { tables.add(t); stopAt = Math.min(stopAt, t); } }
      o += i.size; a += i.size;
    }
    // Padding after the last instruction of a guessed end says nothing.
    const slot = () => this.arch === 'mips' && !!out[out.length - 2].flow; // the instruction after a MIPS branch belongs to it
    const idle = i => /^(int3|nop|xchg|\.inst|udf)/.test(i.mnem) || (i.size < 3 && !im.buf[i.off] && !im.buf[i.off + i.size - 1]);
    while (out.length > 1 && idle(out[out.length - 1]) && (f.guessed || out[out.length - 1].mnem === 'int3') && !slot()) out.pop();
    return out;
  }
  /** Calls fn(to, kind, at) for everything an instruction refers to. ARM64 needs the page registers in `st`. */
  refsOf(i, st, fn) {
    if (i.data) return;
    const im = this.image, seen = a => a !== undefined && a !== null && im.sectionAt(a);
    if (i.target !== null && i.target !== undefined && !(im.object && this.relocOf(i))) { fn(i.target, i.flow === 'call' ? KIND.call : KIND.jump, i.addr); return; }
    if (im.object) { const r = this.relocOf(i); if (r) { const t = this.relocTarget(r); if (t !== null) fn(t, i.flow === 'call' ? KIND.call : i.ops.some(p => p.k === 'mem') && i.mnem !== 'lea' ? KIND.read : KIND.data, i.addr); return; } }
    // `st` holds what a register points at; "reg?" marks a pointer whose low half is still to come.
    const set = (r, v, half) => { st.set(r, v); st.set(`${r}?`, half); };
    if (this.arch === 'mips') { // lui, then addiu or a load with the low half
      if (this.gp === undefined) this.gp = [...this.names.values()].find(x => x.name === '_gp')?.addr ?? null;
      if (this.gp !== null && !st.has('gp')) set('gp', this.gp, true);
      const d = i.ops[0], src = i.ops[1]; if (i.mnem === 'lui') { set(d, i.imm * 65536, true); return; }
      if ((i.mnem === 'addiu' || i.mnem === 'ori') && st.has(src)) { const v = (st.get(src) + i.imm) >>> 0; if (seen(v)) fn(v, KIND.data, i.addr, !st.get(`${src}?`)); set(d, v, false); return; }
      if (i.mem && st.has(i.mem.base)) { const v = (st.get(i.mem.base) + i.mem.disp) >>> 0; if (seen(v)) fn(v, /^s/.test(i.mnem) ? KIND.write : KIND.read, i.addr, !st.get(`${i.mem.base}?`)); }
      if (d && !/^(s[bhwd]|swc|sdc|b)/.test(i.mnem)) st.delete(d); return;
    }
    if (this.arch === 'arm64') {
      const d = i.ops[0]?.k === 'reg' ? i.ops[0].r : null;
      if (i.page !== undefined) { set(d, i.page, true); return; }
      if (i.ref !== undefined) { if (seen(i.ref)) fn(i.ref, i.mnem.startsWith('ldr') ? KIND.read : KIND.data, i.addr); return; }
      if (i.mnem === 'add' && i.imm !== undefined && st.has(i.ops[1].r)) { const from = i.ops[1].r, v = st.get(from) + i.imm; if (seen(v)) fn(v, KIND.data, i.addr, !st.get(`${from}?`)); set(d, v, false); return; }
      const m = i.ops.find(p => p.k === 'mem');
      if (m && !m.index && st.has(m.base)) { const v = st.get(m.base) + m.disp; if (seen(v)) fn(v, i.load === false ? KIND.write : KIND.read, i.addr, !st.get(`${m.base}?`)); }
      if (d && !(i.load === false) && !/^(cmp|tst|cbn?z|tbn?z|st)/.test(i.mnem)) st.delete(d.replace(/^w/, 'x'));
      if (i.flow === 'call') for (let r = 0; r < 19; r++) st.delete(`x${r}`);
      return;
    }
    i.ops.forEach((p, n) => {
      if (p.k === 'mem') { const a = p.addr ?? (this.image.bits === 32 && p.disp > 4096 ? p.disp >>> 0 : p.index && p.disp > 4096 ? (!im.pie && seen(p.disp) ? p.disp : im.base !== undefined ? im.base + p.disp : undefined) : undefined); if (seen(a)) fn(a, i.flow === 'call' ? KIND.call : i.flow === 'jmp' ? KIND.jump : i.mnem === 'lea' ? KIND.data : n === 0 && !/^(cmp|test|push|call|jmp|mul|div|imul|idiv|ucomi|comi|fld|fild)/.test(i.mnem) ? KIND.write : KIND.read, i.addr); }
      else if (p.k === 'imm' && p.v > 4096 && typeof p.v === 'number' && (im.bits === 32 || !im.pie) && (/^(push|mov|movabs|cmp)$/.test(i.mnem)) && seen(p.v) && (im.format !== 'elf' || !im.object)) fn(p.v, KIND.data, i.addr);
    });
  }
  /** Decode every function once and keep who refers to what. Stops at the deadline and says how far it got. */
  sweep(seconds = 25) {
    if (this.refs) return this.refs;
    const refs = new Refs(), stop = Date.now() + seconds * 1000, im = this.image; let done = 0, n = 0;
    const extra = new Set();
    for (let k = 0; k < this.functions.length; k++) {
      const f = this.functions[k], st = new Map(); let o = im.offsetOf(f.addr), a = f.addr; const end = f.addr + f.size;
      if (o >= 0) while (a < end) { const i = this.decode(o, a); if (!i) { o++; a++; continue; } n++; this.refsOf(i, st, (to, kind, at) => { if (kind !== KIND.jump || to < f.addr || to >= end) { refs.push(at, to, k, kind); if (kind === KIND.call && !this.fnMap.has(to) && im.isCode(to) && !im.imports.has(to)) extra.add(to); } }); o += i.size; a += i.size; }
      done++;
      if ((k & 255) === 0 && Date.now() > stop) break;
    }
    this.coverage = { functions: done, of: this.functions.length, instructions: n, ...(done < this.functions.length ? { partial: true } : {}) };
    this.refs = refs;
    // Leaf functions have no unwind entry; the calls to them reveal them.
    const fresh = [...extra].filter(x => this.indexAt(x) < 0 && this.decode(im.offsetOf(x), x));
    if (fresh.length) {
      const fnAt = this.functions.map(f => f.addr);
      for (const x of fresh) this.fnMap.set(x, { addr: x, size: 0, src: 'call' });
      this.settle();
      const at = new Map(this.functions.map((f, i) => [f.addr, i]));
      for (let i = 0; i < refs.n; i++) refs.fn[i] = at.get(fnAt[refs.fn[i]]);
      for (const x of fresh) { const k = at.get(x), f = this.functions[k], st = new Map(); for (const i of this.body(f)) if (!i.bad) this.refsOf(i, st, (to, kind, where) => { if (kind !== KIND.jump || to < f.addr || to >= f.addr + f.size) refs.push(where, to, k, kind); }); }
    }
    return refs;
  }
  callersOf(addr) { const r = this.sweep(), out = new Map(); const slots = [addr]; for (const [slot, n] of this.image.imports) if (n === this.image.imports.get(addr)) slots.push(slot); for (const s of new Set(slots)) for (const i of r.toRange(s, s)) if (r.kind[i] === KIND.call || r.kind[i] === KIND.jump || r.kind[i] === KIND.data || r.kind[i] === KIND.read) out.set(r.fn[i], (out.get(r.fn[i]) ?? 0) + 1); return [...out].map(([i, count]) => ({ fn: this.functions[i], count })); }

  // ---------------------------------------------------------------- notes for a listing
  /** What an operand points at, in words: a text, a number the code loads, a name. */
  note(i, st) {
    const notes = [];
    const im = this.image;
    if (im.object && (this.arch === 'arm64' || this.arch === 'mips') && i.flow !== 'call') { const r = this.relocOf(i); if (r) { const l = this.relocLabel(r); if (!LOCAL.test(l)) notes.push(l); } }
    this.refsOf(i, st, (to, kind) => {
      if (kind === KIND.jump && i.target !== null && i.target !== undefined) return;
      if (kind === KIND.call) { return; }
      const n = this.nameOf(to), t = !im.isCode(to) ? im.textAt(to) : null;
      if (t !== null && !(kind === KIND.read && FLOAT.test(i.mnem))) notes.push(JSON.stringify(t)); else if (kind === KIND.read && !im.sectionAt(to)?.write) { const v = constant(im, i, to); if (v !== null) notes.push(v); else if (n && this.arch === 'arm64') notes.push(n); } else if (n && this.arch === 'arm64') notes.push(n);
    });
    return [...new Set(notes)];
  }
  /** Lines of a function: address, text and notes, with a label where a jump lands. */
  listing(f, { offset = 0, limit = 400 } = {}) {
    const ins = this.body(f), here = new Map(ins.map((i, n) => [i.addr, n])), labels = new Set(), lines = [], st = new Map();
    for (const i of ins) if (i.target !== null && i.target !== undefined && i.flow !== 'call' && here.has(i.target)) labels.add(i.target);
    const calls = new Map(), texts = new Set(), numbers = new Set(); let blocks = 1, back = 0;
    ins.forEach((i, n) => {
      if (n && (labels.has(i.addr) || ins[n - 1].flow === 'jcc')) blocks++;
      if (i.flow === 'jcc' && i.target <= i.addr && here.has(i.target) || (i.flow === 'jmp' && i.target !== null && i.target <= i.addr && here.has(i.target))) back++;
      const notes = i.bad ? [] : this.note(i, st);
      if (i.flow === 'call') { let c = i.target !== null && i.target !== undefined ? this.nameOf(i.target) : null; const m = i.ops.find(p => p.k === 'mem' && p.addr !== undefined); if (!c && m) c = this.nameOf(m.addr); if (this.image.object) { const r = this.relocOf(i); if (r) c = pretty(r.name); } calls.set(c ?? 'through a pointer', (calls.get(c ?? 'through a pointer') ?? 0) + 1); }
      for (const t of notes) (t.startsWith('"') ? texts : /^-?[\d.]/.test(t) ? numbers : new Set()).add(t);
      if (n < offset || n >= offset + limit) return;
      if (labels.has(i.addr)) lines.push(`loc_${i.addr.toString(16)}:`);
      const t = i.bad ? `db 0x${i.byte.toString(16)}` : this.text(i).replace(/\b0x([0-9a-f]+)$/, (m0, h) => (i.flow && here.has(parseInt(h, 16)) ? `loc_${h}` : m0));
      lines.push(`  ${i.addr.toString(16)}  ${t}${notes.length ? `   ; ${notes.join(', ')}` : ''}`);
    });
    return { lines, total: ins.length, blocks, loops: back, calls, texts: [...texts], numbers: [...numbers], undecoded: ins.filter(i => i.bad || i.unsure).length };
  }
  /** Opcode sequence with everything an address or register could change left out: what two builds have in common. */
  shape(f, max = 4000) {
    if (f.shape) return f.shape;
    const out = [];
    for (const i of this.body(f, max)) out.push(i.bad ? 'db' : this.arch === 'mips' ? `${i.mnem}${i.imm !== undefined && Math.abs(i.imm) < 256 ? i.imm : ''}` : `${i.mnem.replace(/^(bnd|notrack|repz ret)\s?/, '')}${i.ops.map(o => (o.k === 'mem' ? 'm' : o.k === 'imm' ? (Math.abs(Number(o.v)) < 4096 ? `i${o.v}` : 'i') : o.k === 'reg' ? (/^[xyz]mm|^[sdqv]\d/.test(o.r) ? 'f' : 'r') : '')).join('')}`);
    return (f.shape = out);
  }
}
/** A file as a Program. Headers that point outside the file are an answer, not a crash. */
export function loadProgram(buf, { arch, name = 'The file' } = {}) {
  try { return new Program(new NativeImage(buf, { arch })); } catch (e) { if (e instanceof RangeError) throw new RPError('BAD_FORMAT', `${name} is damaged or cut off: its headers point outside the file.`); throw e; }
}
const FLOAT = /^(l[wd]c1|v?(movs[sd]|adds[sd]|subs[sd]|muls[sd]|divs[sd]|u?comis[sd]|mins[sd]|maxs[sd]|sqrts[sd]|cvts[sd]2s[sd]|xorps|andps|movaps|mulps|addps|fmadd\w+|cmps[sd])|fld|fmul|fadd|fsub|fsubr|fdiv|fdivr|fcomp?|ldr)$/;
/** A floating-point constant the instruction reads from read-only data. */
function constant(im, i, addr) {
  const m = i.mnem.replace(/^v/, ''), r = i.ops[0]?.r ?? '';
  let n = 0;
  if (i.mem) n = i.mnem === 'lwc1' ? 4 : i.mnem === 'ldc1' ? 8 : 0; else if (/ss$|ss2sd$|ps$|fmadd\w+ss/.test(m) || /^s\d/.test(r)) n = 4; else if (/sd$|sd2ss$|pd$/.test(m) || /^d\d/.test(r)) n = 8; else if (/^f/.test(m)) n = i.ops[0]?.size ?? 0;
  if (n !== 4 && n !== 8) return null;
  const b = im.bytesAt(addr, n); if (!b || b.length < n) return null;
  if (/^(and|xor|andn)p/.test(m)) { const u = b.readUInt32LE(n === 8 ? 4 : 0); return u === 0x7fffffff ? 'mask for abs()' : u === 0x80000000 ? 'mask for negation' : null; }
  const v = im.le ? (n === 4 ? b.readFloatLE(0) : b.readDoubleLE(0)) : n === 4 ? b.readFloatBE(0) : b.readDoubleBE(0);
  if (!Number.isFinite(v) || (v !== 0 && (Math.abs(v) < 1e-12 || Math.abs(v) > 1e15))) return null;
  return `${n === 4 ? shortFloat(v) : v}${n === 4 ? 'f' : ''}`;
}
const shortFloat = v => { for (let p = 1; p < 10; p++) { const s = Number(v.toPrecision(p)); if (Math.fround(s) === v) return String(s); } return String(v); };
const prettyCache = new Map();
export function pretty(name) {
  let p = prettyCache.get(name);
  if (p === undefined) { p = name; if (/^(_Z|__Z|\?)/.test(name)) { try { const d = demangle(name); if (d && typeof d === 'object' ? d.demangled : d) p = typeof d === 'object' ? d.demangled : d; } catch { /* keep the mangled name */ } } if (prettyCache.size > 200000) prettyCache.clear(); prettyCache.set(name, p); }
  return p;
}
export { hex, KIND_NAME, constant };

// ------------------------------------------------------------------------------------------------ look-alikes
/** Similarity 0..1 of two opcode sequences: shared n-grams first (cheap), then edit distance on the best ones. */
export function grams(shape) { const m = new Map(); for (let i = 0; i + 2 < shape.length; i++) { const k = `${shape[i]}|${shape[i + 1]}|${shape[i + 2]}`; m.set(k, (m.get(k) ?? 0) + 1); } return m; }
export function dice(a, b, na, nb) { let hit = 0; const [s, l] = a.size < b.size ? [a, b] : [b, a]; for (const [k, v] of s) { const w = l.get(k); if (w) hit += Math.min(v, w); } return na + nb ? (2 * hit) / (na + nb) : 0; }
export function similarity(a, b) {
  const n = a.length, m = b.length; if (!n || !m) return 0; if (n * m > 25e6) return dice(grams(a), grams(b), Math.max(0, n - 2), Math.max(0, m - 2));
  let prev = new Uint32Array(m + 1).map((_, i) => i), cur = new Uint32Array(m + 1);
  for (let i = 1; i <= n; i++) { cur[0] = i; for (let j = 1; j <= m; j++) cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)); [prev, cur] = [cur, prev]; }
  return 1 - prev[m] / Math.max(n, m);
}
