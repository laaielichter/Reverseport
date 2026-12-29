// Loads ELF, PE and Mach-O files (and .o/.obj object files) for the native tools: sections, symbols, imports by the
// address code uses to reach them, relocations, and the function table the compiler left for unwinding.
import { RPError } from './util.mjs';

const MACH = { 3: ['x86', 32], 62: ['x86-64', 64], 183: ['arm64', 64], 8: ['mips', 32], 20: ['ppc', 32], 40: ['arm', 32], 243: ['riscv', 64] };
const PE_ARCH = { 0x14c: ['x86', 32], 0x8664: ['x86-64', 64], 0xaa64: ['arm64', 64], 0x1c0: ['arm', 32], 0x1c4: ['arm', 32] };
const MACHO_ARCH = { 7: ['x86', 32], 0x01000007: ['x86-64', 64], 0x0100000c: ['arm64', 64], 12: ['arm', 32], 18: ['ppc', 32] };
const ALLSYMS = 2000000;

/** A C name has one underscore more in Mach-O; names that start with l or L are labels of the compiler. */
const machName = n => (n[0] === '_' ? n.slice(1) : /^[lL]/.test(n) ? `.L${n.slice(1)}` : n);

class Reader {
  constructor(buf, le = true) { this.b = buf; this.le = le; }
  u8(o) { return this.b.readUInt8(o); }
  u16(o) { return this.le ? this.b.readUInt16LE(o) : this.b.readUInt16BE(o); }
  u32(o) { return this.le ? this.b.readUInt32LE(o) : this.b.readUInt32BE(o); }
  i32(o) { return this.le ? this.b.readInt32LE(o) : this.b.readInt32BE(o); }
  u64(o) { const v = this.le ? this.b.readBigUInt64LE(o) : this.b.readBigUInt64BE(o); return v > 9007199254740991n ? NaN : Number(v); }
  i64(o) { const v = this.le ? this.b.readBigInt64LE(o) : this.b.readBigInt64BE(o); return Number(v); }
  str(o, max = 4096) { if (o < 0 || o >= this.b.length) return ''; let e = this.b.indexOf(0, o); if (e < 0 || e > o + max) e = Math.min(this.b.length, o + max); return this.b.toString('utf8', o, e); }
}

export class NativeImage {
  constructor(buf, { arch } = {}) {
    this.buf = buf; this.sections = []; this.symbols = []; this.imports = new Map(); this.ranges = []; this.relocs = new Map(); this.exports = []; this.warnings = []; this.data = []; this.entry = null; this.object = false; this.le = true; this.rangeSource = null;
    if (buf.length < 64) throw new RPError('BAD_FORMAT', 'The file is too small to be an executable or object file.');
    const m = buf.readUInt32BE(0);
    if (m === 0x7f454c46) this.elf();
    else if ((m >>> 16) === 0x4d5a) this.pe(buf.readUInt32LE(0x3c), arch);
    else if (m === 0xcafebabe || m === 0xcafebabf) this.fat(arch, m === 0xcafebabf);
    else if ([0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe].includes(m)) this.macho(0);
    else if (PE_ARCH[buf.readUInt16LE(0)] && buf.readUInt16LE(2) < 4096 && buf.readUInt16LE(16) === 0) this.coff();
    else throw new RPError('BAD_FORMAT', 'Not an ELF, PE or Mach-O file, and not a .o or .obj object file. re_binary says what it is.');
    this.sections.sort((a, b) => a.addr - b.addr);
    this.symbols = this.symbols.filter(s => Number.isFinite(s.addr));
  }
  /** Adds a section, cut to what the file really holds: damaged headers promise gigabytes. */
  section(s) {
    if (!Number.isFinite(s.addr) || !(s.size > 0)) return;
    if (s.off !== null && !(s.off >= 0 && s.off < this.buf.length)) { s.off = null; s.fileSize = 0; }
    if (s.off !== null) { const left = this.buf.length - s.off; if (!(s.fileSize <= left)) { s.fileSize = left; if (!this.cut) { this.cut = true; this.warnings.push('A section is longer than the file: the file is cut off or damaged.'); } } }
    if (s.exec && s.off !== null) s.size = Math.min(s.size, Math.max(s.fileSize, 1));
    this.sections.push(s);
  }
  /** The section that holds an address, by binary search. */
  sectionAt(addr) {
    const s = this.sections; let lo = 0, hi = s.length - 1, hit = null;
    while (lo <= hi) { const mid = (lo + hi) >> 1; if (s[mid].addr <= addr) { hit = s[mid]; lo = mid + 1; } else hi = mid - 1; }
    return hit && addr < hit.addr + hit.size ? hit : null;
  }
  offsetOf(addr) { const s = this.sectionAt(addr); return s && s.off !== null && addr - s.addr < s.fileSize ? s.off + (addr - s.addr) : -1; }
  bytesAt(addr, n) { const o = this.offsetOf(addr); return o < 0 ? null : this.buf.subarray(o, Math.min(this.buf.length, o + n)); }
  isCode(addr) { return !!this.sectionAt(addr)?.exec; }

  // ---------------------------------------------------------------- ELF
  elf() {
    const b = this.buf, is64 = b[4] === 2, r = new Reader(b, b[5] !== 2); this.le = r.le; this.r = r; this.format = 'elf';
    const machine = r.u16(18), type = r.u16(16); [this.arch, this.bits] = MACH[machine] ?? [`machine ${machine}`, is64 ? 64 : 32];
    if (is64) this.bits = 64;
    this.object = type === 1; this.pie = type === 3;
    const shoff = is64 ? r.u64(0x28) : r.u32(0x20), shent = r.u16(is64 ? 0x3a : 0x2e), shnum = r.u16(is64 ? 0x3c : 0x30), shstr = r.u16(is64 ? 0x3e : 0x32);
    const entry = is64 ? r.u64(0x18) : r.u32(0x18); this.entry = entry || null;
    const sh = [];
    for (let i = 0; i < shnum && shoff && shoff + (i + 1) * shent <= b.length; i++) { const o = shoff + i * shent; sh.push(is64 ? { n: r.u32(o), type: r.u32(o + 4), flags: r.u64(o + 8), addr: r.u64(o + 16), off: r.u64(o + 24), size: r.u64(o + 32), link: r.u32(o + 40), info: r.u32(o + 44), ent: r.u64(o + 56) } : { n: r.u32(o), type: r.u32(o + 4), flags: r.u32(o + 8), addr: r.u32(o + 12), off: r.u32(o + 16), size: r.u32(o + 20), link: r.u32(o + 24), info: r.u32(o + 28), ent: r.u32(o + 36) }); }
    const names = sh[shstr];
    let next = 0x10000;
    sh.forEach((s, i) => {
      s.name = names ? r.str(names.off + s.n, 256) : ''; s.i = i;
      if (!(s.flags & 2) || !s.size) return;
      // Object files have no addresses yet: lay the sections out one after another.
      if (this.object) { s.addr = next; next += Math.ceil((s.size + 0x1000) / 0x1000) * 0x1000; }
      this.section({ name: s.name, addr: s.addr, size: s.size, off: s.type === 8 ? null : s.off, fileSize: s.type === 8 ? 0 : s.size, exec: !!(s.flags & 4), write: !!(s.flags & 1), index: i });
    });
    if (!this.sections.length) this.elfSegments(is64, r); // section headers are stripped: use the program headers
    // ---- symbols
    const seen = new Set();
    const table = s => { const str = sh[s.link], out = []; if (!str || !s.ent) return out; for (let o = s.off, n = 0; o + s.ent <= Math.min(b.length, s.off + s.size) && n < ALLSYMS; o += s.ent, n++) out.push(is64 ? { name: r.str(str.off + r.u32(o)), info: b[o + 4], shndx: r.u16(o + 6), value: r.u64(o + 8), size: r.u64(o + 16) } : { name: r.str(str.off + r.u32(o)), value: r.u32(o + 4), size: r.u32(o + 8), info: b[o + 12], shndx: r.u16(o + 14) }); return out; };
    const tables = new Map();
    for (const s of sh) if (s.type === 2 || s.type === 11) {
      const list = table(s); tables.set(s.i, list);
      for (const y of list) {
        const t = y.info & 15; if (!y.shndx || y.shndx >= 0xff00 || t === 3 || t === 4 || !y.name || /^\$[adtx](\.|$)/.test(y.name)) continue;
        const addr = this.object ? (sh[y.shndx]?.addr ?? NaN) + y.value : y.value, key = `${addr}:${y.name}`;
        const code = this.sectionAt2(addr)?.exec; if (seen.has(key) || (t !== 2 && t !== 10 && !code && t !== 1 && t !== 0)) continue;
        seen.add(key); this.symbols.push({ name: y.name, addr, size: y.size, func: t === 2 || t === 10 || (t === 0 && code && this.object && !/^\.L/.test(y.name)), global: y.info >> 4 !== 0 });
      }
    }
    // ---- relocations: imports for linked files, operand names for object files
    for (const s of sh) if (s.type === 4 || s.type === 9) {
      const rela = s.type === 4, syms = tables.get(s.link) ?? [], step = is64 ? (rela ? 24 : 16) : rela ? 12 : 8, target = sh[s.info];
      if (this.object && !(target?.flags & 2)) continue;
      for (let o = s.off, n = 0; o + step <= Math.min(b.length, s.off + s.size) && n < ALLSYMS; o += step, n++) {
        const off = is64 ? r.u64(o) : r.u32(o); let sym, rt;
        if (is64) { rt = r.u32(r.le ? o + 8 : o + 12); sym = r.u32(r.le ? o + 12 : o + 8); } else { const i = r.u32(o + 4); rt = i & 0xff; sym = i >>> 8; }
        const y = syms[sym], addend = rela ? (is64 ? r.i64(o + 16) : r.i32(o + 8)) : null;
        if (this.object) { const at = target.addr + off, sec = y && (y.info & 15) === 3 ? sh[y.shndx] : null; this.relocs.set(at, { type: rt, name: sec ? sec.name : y?.name ?? '', section: !!sec, addend, value: y && y.shndx && y.shndx < 0xff00 ? (sh[y.shndx]?.addr ?? 0) + y.value : null }); }
        else if (y?.name && !y.shndx) this.imports.set(off, y.name); else if (y?.name && y.shndx) this.imports.set(off, y.name);
      }
    }
    if (this.object) this.inPlace();
    this.sections.sort((a, c) => a.addr - c.addr);
    if (!this.object) { this.plt(); this.ehFrame(); }
  }
  /** Relocations without an addend field keep it in the instruction: 32-bit x86, MIPS (a high and a low half) and COFF. */
  inPlace() {
    const r = this.r, wait = []; let last = 0;
    for (const [at, x] of this.relocs) { // in the order of the file: a high half comes right before its low half
      if (x.addend !== null) continue;
      const s = this.sectionAt2(at), o = s && s.off !== null ? s.off + at - s.addr : -1; if (o < 0 || o + 4 > this.buf.length) { x.addend = 0; continue; }
      if (this.arch === 'mips') {
        const w = r.u32(o), low = (w << 16) >> 16, high = (w & 0xffff) * 65536;
        if (x.type === 4) x.addend = (w & 0x3ffffff) * 4;
        else if (x.type === 5 || (x.type === 9 && x.section)) { x.addend = high; wait.push(x); }
        else if (x.type === 6) { for (const h of wait) if (h.value === x.value && h.name === x.name) { last = h.addend; h.addend += low; } wait.length = 0; x.addend = last + low; } else x.addend = x.type === 7 ? low : x.type === 2 ? w | 0 : 0;
      } else if (this.arch === 'arm64') { const w = r.u32(o); x.addend = x.type === 4 ? (((w >>> 5) & 0x7ffff) << 13 >> 13) * 4 + ((w >>> 29) & 3) : x.type === 6 ? (w >>> 10) & 0xfff : x.type === 7 ? ((w >>> 10) & 0xfff) * 2 ** (w >>> 30) : 0; } else x.addend = r.i32(o);
    }
  }
  sectionAt2(addr) { return this.sections.find(s => addr >= s.addr && addr < s.addr + s.size) ?? null; }
  elfSegments(is64, r) {
    const off = is64 ? r.u64(0x20) : r.u32(0x1c), ent = r.u16(is64 ? 0x36 : 0x2a), n = r.u16(is64 ? 0x38 : 0x2c);
    for (let i = 0; i < n; i++) { const o = off + i * ent; if (r.u32(o) !== 1) continue; const p = is64 ? { fl: r.u32(o + 4), off: r.u64(o + 8), va: r.u64(o + 16), fs: r.u64(o + 32), ms: r.u64(o + 40) } : { off: r.u32(o + 4), va: r.u32(o + 8), fs: r.u32(o + 16), ms: r.u32(o + 20), fl: r.u32(o + 24) }; this.section({ name: `segment${i}`, addr: p.va, size: p.ms, off: p.off, fileSize: p.fs, exec: !!(p.fl & 1), write: !!(p.fl & 2) }); }
    this.warnings.push('The section headers are gone; the program headers were used.');
  }
  /** Names for the stubs that jump through the import table. */
  plt() {
    for (const s of this.sections.filter(x => /^\.plt/.test(x.name) && x.off !== null)) {
      const step = this.arch === 'arm64' ? 4 : 1, end = s.off + s.fileSize;
      if (this.arch === 'arm64') {
        for (let o = s.off; o + 16 <= end; o += step) { const w0 = this.buf.readUInt32LE(o), w1 = this.buf.readUInt32LE(o + 4); if ((w0 & 0x9f00001f) >>> 0 !== 0x90000010 || (w1 & 0xffc003ff) >>> 0 !== 0xf9400211) continue; const at = s.addr + o - s.off, imm = (((w0 >>> 5) & 0x7ffff) << 13 >> 13) * 4 + ((w0 >>> 29) & 3), got = Math.floor(at / 4096) * 4096 + imm * 4096 + ((w1 >>> 10) & 0xfff) * 8, n = this.imports.get(got); const bti = o - 4 >= s.off && this.buf.readUInt32LE(o - 4) === 0xd503245f; if (n) this.imports.set(bti ? at - 4 : at, n); }
      } else for (let o = s.off; o + 6 <= end; o++) {
        if (this.buf[o] !== 0xff || this.buf[o + 1] !== 0x25) continue;
        const at = s.addr + o - s.off, d = this.buf.readInt32LE(o + 2), got = this.bits === 64 ? at + 6 + d : d >>> 0, n = this.imports.get(got);
        if (!n) continue;
        let start = at; if (o - 4 >= s.off && this.buf.readUInt32LE(o - 4) === 0xfa1e0ff3) start -= 4; else if (o - 5 >= s.off && this.buf[o - 1] === 0xf2 && this.buf.readUInt32LE(o - 5) === 0xfa1e0ff3) start -= 5;
        this.imports.set(start, n); o += 5;
      }
    }
  }
  /** .eh_frame lists the start and length of nearly every function, also in stripped files. */
  ehFrame() {
    const s = this.sections.find(x => x.name === '.eh_frame' || x.name === '__eh_frame'); if (!s || s.off === null) return;
    const b = this.buf, r = this.r ?? new Reader(b), ptr = this.bits / 8, cies = new Map(), end = Math.min(b.length, s.off + s.fileSize);
    const uleb = p => { let v = 0, sh = 0, c; do { c = b[p.o++]; v += (c & 127) * 2 ** sh; sh += 7; } while (c & 128); return v; };
    const enc = (p, e, base) => { if (e === 0xff) return null; const at = p.o, va = s.addr + at - s.off; let v; switch (e & 15) { case 0: v = ptr === 8 ? r.i64(p.o) : r.u32(p.o); p.o += ptr; break; case 1: v = uleb(p); break; case 2: v = r.u16(p.o); p.o += 2; break; case 3: v = r.u32(p.o); p.o += 4; break; case 4: v = r.i64(p.o); p.o += 8; break; case 10: v = b.readInt16LE(p.o); p.o += 2; break; case 11: v = r.i32(p.o); p.o += 4; break; case 12: v = r.i64(p.o); p.o += 8; break; default: throw new RangeError('eh pointer encoding'); } if (base && (e & 0x70) === 0x10) v += va; return v; };
    try {
      for (let o = s.off; o + 4 <= end;) {
        const len = r.u32(o); if (!len) { o += 4; continue; } if (len === 0xffffffff) break;
        const body = o + 4, next = body + len, id = r.u32(body);
        if (!id) { const p = { o: body + 5 }, e0 = b.indexOf(0, p.o), aug = b.toString('latin1', p.o, e0); p.o = e0 + 1; uleb(p); uleb(p); if (b[body + 4] === 1) p.o++; else uleb(p); let fde = 0; if (aug[0] === 'z') { uleb(p); for (const c of aug.slice(1)) { if (c === 'R') fde = b[p.o++]; else if (c === 'L') p.o++; else if (c === 'P') { const e = b[p.o++]; enc(p, e, false); } else if (c === 'S' || c === 'B') continue; else break; } } cies.set(o, fde); }
        else { const e = cies.get(body - id); if (e !== undefined) { const p = { o: body + 4 }, start = enc(p, e, true), size = enc(p, e & 15, false); if (size > 0 && this.isCode(start)) this.ranges.push({ addr: start, size }); } }
        o = next;
      }
      if (this.ranges.length) this.rangeSource = '.eh_frame';
    } catch (e) { if (!(e instanceof RangeError)) throw e; this.warnings.push('.eh_frame is not fully readable.'); }
  }

  // ---------------------------------------------------------------- PE and COFF
  pe(at) {
    const b = this.buf, r = this.r = new Reader(b); this.format = 'pe';
    if (at + 24 > b.length || r.u32(at) !== 0x4550) throw new RPError('BAD_FORMAT', 'An MZ file without a PE header (a DOS program). The engine reads those with Ghidra.');
    const machine = r.u16(at + 4), n = r.u16(at + 6), opt = at + 24, plus = r.u16(opt) === 0x20b; [this.arch, this.bits] = PE_ARCH[machine] ?? [`machine 0x${machine.toString(16)}`, plus ? 64 : 32];
    const base = this.base = plus ? r.u64(opt + 24) : r.u32(opt + 28), sec = opt + r.u16(at + 20); this.entry = r.u32(opt + 16) ? base + r.u32(opt + 16) : null;
    const dirs = opt + (plus ? 112 : 96), nd = r.u32(dirs - 4), dir = i => (i < nd ? { rva: r.u32(dirs + i * 8), size: r.u32(dirs + i * 8 + 4) } : { rva: 0, size: 0 });
    for (let i = 0; i < n; i++) { const o = sec + i * 40, vs = r.u32(o + 8), rs = r.u32(o + 16), fl = r.u32(o + 36); this.section({ name: b.toString('latin1', o, o + 8).replace(/\0+$/, ''), addr: base + r.u32(o + 12), size: Math.max(vs, vs ? 0 : rs), off: r.u32(o + 20), fileSize: Math.min(rs, vs || rs), exec: !!(fl & 0x20000000), write: !!(fl & 0x80000000) }); }
    this.sections.sort((x, y) => x.addr - y.addr);
    const off = rva => this.offsetOf(base + rva);
    if (dir(14).rva) this.warnings.push('This file holds .NET code: use re_csharp for the C#. Only native parts are read here.');
    try { // exports
      const e = dir(0); if (e.rva) { const o = off(e.rva), nf = r.u32(o + 20), nn = r.u32(o + 24), fa = off(r.u32(o + 28)), na = off(r.u32(o + 32)), oa = off(r.u32(o + 36)); for (let i = 0; i < Math.min(nn, 200000); i++) { const k = r.u16(oa + i * 2); if (k >= nf) continue; const rva = r.u32(fa + k * 4), name = r.str(off(r.u32(na + i * 4))); if (rva >= e.rva && rva < e.rva + e.size) continue; this.exports.push(name); this.symbols.push({ name, addr: base + rva, size: 0, func: this.isCode(base + rva), global: true }); } }
    } catch (x) { if (!(x instanceof RangeError)) throw x; this.warnings.push('The export table is damaged.'); }
    try { // imports, and delay-loaded imports
      const load = (d, delay) => { if (!d.rva) return; for (let o = off(d.rva), k = 0; o > 0 && k < 4096; o += delay ? 32 : 20, k++) { const nameRva = r.u32(o + (delay ? 4 : 12)), thunk = r.u32(o + (delay ? 12 : 16)), look = r.u32(o + (delay ? 16 : 0)) || thunk; if (!nameRva) break; const dll = r.str(off(nameRva), 256), step = plus ? 8 : 4; for (let j = 0; j < 65536; j++) { const p = off(look + j * step); if (p < 0) break; const lo = r.u32(p), hi = plus ? r.u32(p + 4) : lo; if (!lo && !(plus ? hi : 0)) break; const ord = (hi & 0x80000000) !== 0; this.imports.set(base + thunk + j * step, ord ? `${dll}!#${lo & 0xffff}` : `${dll}!${r.str(off(lo & 0x7fffffff) + 2, 1024)}`); } } };
      load(dir(1), false); load(dir(13), true);
    } catch (x) { if (!(x instanceof RangeError)) throw x; this.warnings.push('The import table is damaged.'); }
    try { // the exception table: every function of a 64-bit file that touches the stack
      const d = dir(3), step = this.arch === 'arm64' ? 8 : 12;
      if (d.rva && this.bits === 64) { const o = off(d.rva); for (let i = 0; i + step <= d.size; i += step) { const a = r.u32(o + i); if (!a) break; if (this.arch === 'arm64') { const u = r.u32(o + i + 4); let size = 0; if (u & 3) size = ((u >> 2) & 0x7ff) * 4; else { const x = off(u); if (x > 0) size = (r.u32(x) & 0x3ffff) * 4; } if (size) this.ranges.push({ addr: base + a, size }); } else { const e = r.u32(o + i + 4), u = off(r.u32(o + i + 8)); const chained = u > 0 && (b[u] >> 3) & 4; if (e > a && this.isCode(base + a)) this.ranges.push({ addr: base + a, size: e - a, ...(chained ? { part: true } : {}) }); } } if (this.ranges.length) this.rangeSource = '.pdata'; }
    } catch (x) { if (!(x instanceof RangeError)) throw x; this.warnings.push('The exception table is damaged.'); }
    const st = r.u32(at + 12), sn = r.u32(at + 16); if (st && sn && st + sn * 18 <= b.length) this.coffSymbols(st, sn, i => this.peSec(sec, i));
    if (!this.ranges.length && this.bits === 64) this.ehFrame();
  }
  peSec(sec, i) { const o = sec + (i - 1) * 40; return o + 40 <= this.buf.length ? { addr: this.base + this.r.u32(o + 12) } : null; }
  coffSymbols(st, sn, secOf) {
    const r = this.r, b = this.buf, str = st + sn * 18, out = [];
    for (let i = 0; i < Math.min(sn, ALLSYMS); i++) {
      const o = st + i * 18, name = r.u32(o) ? b.toString('latin1', o, o + 8).replace(/\0.*$/, '') : r.str(str + r.u32(o + 4)), value = r.u32(o + 8), sec = b.readInt16LE(o + 12), type = r.u16(o + 14), cls = b[o + 16], aux = b[o + 17];
      const y = { name, value, sec, type, cls, i }; out[i] = y;
      if (sec > 0 && name && (cls === 2 || cls === 3) && !/^\.(text|data|bss|rdata|xdata|pdata|debug|drectve|ctors|idata|CRT|tls|chks|voltbl)/.test(name)) { const s = secOf(sec); if (s) { const addr = s.addr + value, code = this.sectionAt2(addr)?.exec; this.symbols.push({ name, addr, size: 0, func: type === 0x20 || (!!code && cls === 2) || (!!code && this.object && !/^[.$]/.test(name)), global: cls === 2 }); } }
      i += aux;
    }
    return out;
  }
  coff() {
    const b = this.buf, r = this.r = new Reader(b); this.format = 'coff'; this.object = true; this.base = 0;
    const machine = r.u16(0), n = r.u16(2); [this.arch, this.bits] = PE_ARCH[machine];
    let next = 0x10000; const secs = [];
    const st = r.u32(8), sn = r.u32(12), str = st + sn * 18;
    for (let i = 0; i < n; i++) { const o = 20 + i * 40, fl = r.u32(o + 36), size = r.u32(o + 16); let name = b.toString('latin1', o, o + 8).replace(/\0+$/, ''); if (/^\/\d+$/.test(name)) name = r.str(str + Number(name.slice(1)), 256); const s = { name, addr: next, size, off: r.u32(o + 20) || null, fileSize: r.u32(o + 20) ? size : 0, exec: !!(fl & 0x20000000), write: !!(fl & 0x80000000), rel: r.u32(o + 24), nrel: r.u16(o + 32), index: i + 1 }; next += Math.ceil((size + 0x1000) / 0x1000) * 0x1000; secs.push(s); if (size && !(fl & 0x02000800)) this.section(s); }
    const syms = this.coffSymbols(st, sn, i => secs[i - 1]);
    for (const s of secs) for (let k = 0; k < s.nrel; k++) { const o = s.rel + k * 10; if (o + 10 > b.length) break; const y = syms[r.u32(o + 4)]; this.relocs.set(s.addr + r.u32(o), { type: r.u16(o + 8), name: y?.name ?? '', section: y?.cls === 3 && /^\./.test(y.name), addend: null, value: y && y.sec > 0 && secs[y.sec - 1] ? secs[y.sec - 1].addr + y.value : null }); }
    this.inPlace();
  }

  // ---------------------------------------------------------------- Mach-O
  fat(arch, wide) {
    const b = this.buf, n = b.readUInt32BE(4), all = []; if (n > 32) throw new RPError('BAD_FORMAT', 'Not a universal Mach-O file (it looks like a Java class).');
    for (let i = 0; i < n; i++) { const o = 8 + i * (wide ? 32 : 20), cpu = b.readUInt32BE(o); all.push({ arch: MACHO_ARCH[cpu]?.[0] ?? `cpu ${cpu}`, off: wide ? Number(b.readBigUInt64BE(o + 8)) : b.readUInt32BE(o + 8) }); }
    const pick = arch ? all.find(x => x.arch === arch) : all.find(x => x.arch === 'arm64') ?? all.find(x => x.arch === 'x86-64') ?? all[0];
    if (!pick) throw new RPError('INVALID_ARGUMENT', `This file has no ${arch} part. It has: ${all.map(x => x.arch).join(', ')}.`);
    this.slices = all.map(x => x.arch); this.macho(pick.off);
  }
  macho(at) {
    const b = this.buf, magic = b.readUInt32BE(at), le = magic === 0xcefaedfe || magic === 0xcffaedfe, is64 = magic === 0xfeedfacf || magic === 0xcffaedfe, r = this.r = new Reader(b, le); this.le = le; this.format = 'macho';
    [this.arch, this.bits] = MACHO_ARCH[r.u32(at + 4)] ?? [`cpu ${r.u32(at + 4)}`, is64 ? 64 : 32]; this.object = r.u32(at + 12) === 1;
    const secs = []; let sym = null, dys = null, starts = null, inCode = null, text = 0, entryOff = null;
    for (let i = 0, o = at + (is64 ? 32 : 28), n = Math.min(r.u32(at + 16), 4096); i < n; i++) {
      const cmd = r.u32(o) & 0x7fffffff, size = r.u32(o + 4); if (size < 8) break;
      if (cmd === (is64 ? 0x19 : 1)) {
        const seg = b.toString('latin1', o + 8, o + 24).replace(/\0.*$/, ''), va = is64 ? r.u64(o + 24) : r.u32(o + 24), ns = r.u32(o + (is64 ? 64 : 48)); if (seg === '__TEXT') text = va;
        for (let k = 0; k < Math.min(ns, 512); k++) { const s = o + (is64 ? 72 + k * 80 : 56 + k * 68), fl = r.u32(s + (is64 ? 64 : 56)), zero = [1, 12].includes(fl & 0xff), sz = is64 ? r.u64(s + 40) : r.u32(s + 36), x = { name: b.toString('latin1', s, s + 16).replace(/\0.*$/, ''), segment: b.toString('latin1', s + 16, s + 32).replace(/\0.*$/, ''), addr: is64 ? r.u64(s + 32) : r.u32(s + 32), size: sz, off: zero ? null : at + r.u32(s + (is64 ? 48 : 40)), fileSize: zero ? 0 : sz, exec: !!(fl & 0x80000400), write: /DATA/.test(seg), kind: fl & 0xff, r1: r.u32(s + (is64 ? 68 : 60)), r2: r.u32(s + (is64 ? 72 : 64)), reloff: at + r.u32(s + (is64 ? 56 : 48)), nreloc: r.u32(s + (is64 ? 60 : 52)) }; secs.push(x); if (sz) this.section(x); }
      } else if (cmd === 2) sym = { off: at + r.u32(o + 8), n: r.u32(o + 12), str: at + r.u32(o + 16) }; else if (cmd === 0xb) dys = { off: at + r.u32(o + 56), n: r.u32(o + 60) }; else if (cmd === 0x29) inCode = { off: at + r.u32(o + 8), size: r.u32(o + 12) }; else if (cmd === 0x26) starts = { off: at + r.u32(o + 8), size: r.u32(o + 12) }; else if (cmd === 0x28) entryOff = r.u64(o + 8);
      o += size;
    }
    this.sections.sort((x, y) => x.addr - y.addr); if (entryOff !== null) this.entry = text + entryOff;
    const names = [], step = is64 ? 16 : 12;
    if (sym) for (let i = 0; i < Math.min(sym.n, ALLSYMS); i++) { const o = sym.off + i * step; if (o + step > b.length) break; const name = r.str(sym.str + r.u32(o)), t = b[o + 4], sec = b[o + 5], v = is64 ? r.u64(o + 8) : r.u32(o + 8); names[i] = { name, value: v, sec }; if ((t & 0xe0) || (t & 0x0e) !== 0x0e || !name) continue; const plain = machName(name); this.symbols.push({ name: plain, addr: v, size: 0, func: !!secs[sec - 1]?.exec && !plain.startsWith('.L'), global: !!(t & 1) }); }
    if (dys) for (const s of secs) if ([6, 7, 8].includes(s.kind)) { const w = s.kind === 8 ? s.r2 : is64 ? 8 : 4; if (w) for (let k = 0; k * w < s.size; k++) { const o = dys.off + (s.r1 + k) * 4; if (o + 4 > b.length) break; const n = names[r.u32(o) & 0x3fffffff]?.name; if (n) this.imports.set(s.addr + k * w, machName(n)); } }
    if (starts) { let a = text, o = starts.off; const end = starts.off + starts.size, list = []; while (o < end) { let v = 0, sh = 0, c; do { c = b[o++]; v += (c & 127) * 2 ** sh; sh += 7; } while (c & 128 && o < end); if (!v) break; a += v; list.push(a); } list.forEach((x, i) => { const s = this.sectionAt(x); if (s?.exec) this.ranges.push({ addr: x, size: Math.min(list[i + 1] ?? Infinity, s.addr + s.size) - x }); }); if (list.length) this.rangeSource = 'LC_FUNCTION_STARTS'; }
    // Jump tables inside the code, as the assembler marked them. Offsets count from the file in a linked image.
    if (inCode) for (let o = inCode.off; o + 8 <= Math.min(b.length, inCode.off + inCode.size); o += 8) { const from = r.u32(o), s = secs.find(x => x.exec && x.off !== null && (this.object ? from >= x.addr && from < x.addr + x.size : at + from >= x.off && at + from < x.off + x.fileSize)); if (s) this.data.push([this.object ? from : s.addr + at + from - s.off, r.u16(o + 4)]); }
    if (this.object) this.machRelocs(secs, names);
    if (!this.ranges.length && !this.object) this.ehFrame();
  }

  /** Mach-O keeps the distance from the symbol in the instruction (x86-64) or in a relocation before it (ARM64). */
  machRelocs(secs, names) {
    const b = this.buf, r = this.r;
    for (const s of secs) {
      let extra = 0;
      for (let k = 0; k < Math.min(s.nreloc, ALLSYMS); k++) {
        const o = s.reloff + k * 8; if (o + 8 > b.length) break;
        const a = r.u32(o), i = r.u32(o + 4), type = i >>> 28, num = i & 0xffffff; if (a & 0x80000000) continue;
        if (this.arch === 'arm64' && type === 10) { extra = (num << 8) >> 8; continue; }
        const ext = (i >>> 27) & 1, y = ext ? names[num] : null, at = s.addr + a, p = s.off === null ? -1 : s.off + a;
        let addend = extra, value = y?.sec ? y.value : null; extra = 0;
        if (this.arch !== 'arm64' && p >= 0 && p + 4 <= b.length) { const stored = r.i32(p), tail = this.arch === 'x86-64' ? { 6: 1, 7: 2, 8: 4 }[type] ?? 0 : 0; if (ext) addend = stored + tail; else { value = (i >>> 24) & 1 ? at + 4 + tail + stored : stored; } }
        const sec = ext ? null : secs[num - 1]; if (sec && value !== null) { addend = value - sec.addr; value = sec.addr; }
        this.relocs.set(at, { type, name: y ? machName(y.name ?? '') : sec?.name ?? '', section: !ext, addend, value });
      }
    }
  }

  /** NUL-terminated ASCII/UTF-8 or UTF-16 text at an address, or null. */
  textAt(addr, max = 200) {
    const s = this.sectionAt(addr); if (!s || s.off === null) return null;
    const o = s.off + addr - s.addr, end = Math.min(s.off + s.fileSize, o + max * 2 + 2, this.buf.length), b = this.buf; if (o >= end) return null;
    let n = o; while (n < end && ((b[n] >= 32 && b[n] < 127) || b[n] === 9 || b[n] === 10 || b[n] === 13 || b[n] >= 0xc2)) n++;
    if (n < end && b[n] === 0 && (n - o >= 3 || (n - o === 2 && b[o - 1] === 0))) { const t = b.toString('utf8', o, n); if (!t.includes('\ufffd') && /[A-Za-z0-9%]/.test(t)) return t.length > max ? `${t.slice(0, max)}…` : t; }
    if (n - o === 1 && b[n] === 0 && this.format !== 'elf') { let m = o; while (m + 1 < end && b[m + 1] === 0 && b[m] >= 32 && b[m] < 127) m += 2; if (m + 1 < end && !b[m] && !b[m + 1] && (m - o) / 2 >= 3) return b.toString('utf16le', o, m); }
    return null;
  }
}
