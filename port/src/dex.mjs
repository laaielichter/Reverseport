// Android .dex files → the class model of javaclass.mjs. Classes and method bodies are read when asked for, so one
// class of a large app costs little.
import { RPError } from './util.mjs';
import { mutf8 } from './javaclass.mjs';

const NO_INDEX = 0xffffffff;
export const isDex = buf => buf.length >= 0x70 && buf.latin1Slice(0, 4) === 'dex\n';

// Instruction formats per opcode; the ranges follow the Dalvik bytecode reference.
const NAMES = new Array(256).fill(null), FORMATS = new Array(256).fill(null);
{
  const put = (from, format, names) => names.trim().split(/\s+/).forEach((n, i) => { NAMES[from + i] = n; FORMATS[from + i] = format; });
  put(0x00, '10x', 'nop'); put(0x01, '12x', 'move'); put(0x02, '22x', 'move'); put(0x03, '32x', 'move'); put(0x04, '12x', 'move-wide'); put(0x05, '22x', 'move-wide'); put(0x06, '32x', 'move-wide');
  put(0x07, '12x', 'move-object'); put(0x08, '22x', 'move-object'); put(0x09, '32x', 'move-object'); put(0x0a, '11x', 'move-result move-result-wide move-result-object move-exception'); put(0x0e, '10x', 'return-void'); put(0x0f, '11x', 'return return-wide return-object');
  put(0x12, '11n', 'const'); put(0x13, '21s', 'const'); put(0x14, '31i', 'const'); put(0x15, '21h', 'const'); put(0x16, '21s', 'const-wide'); put(0x17, '31i', 'const-wide'); put(0x18, '51l', 'const-wide'); put(0x19, '21h', 'const-wide');
  put(0x1a, '21c:s', 'const-string'); put(0x1b, '31c:s', 'const-string'); put(0x1c, '21c:t', 'const-class'); put(0x1d, '11x', 'monitor-enter monitor-exit'); put(0x1f, '21c:t', 'check-cast'); put(0x20, '22c:t', 'instance-of'); put(0x21, '12x', 'array-length'); put(0x22, '21c:t', 'new-instance'); put(0x23, '22c:t', 'new-array');
  put(0x24, '35c:t', 'filled-new-array'); put(0x25, '3rc:t', 'filled-new-array'); put(0x26, '31t', 'fill-array-data'); put(0x27, '11x', 'throw'); put(0x28, '10t', 'goto'); put(0x29, '20t', 'goto'); put(0x2a, '30t', 'goto'); put(0x2b, '31t', 'packed-switch sparse-switch');
  put(0x2d, '23x', 'cmpl-float cmpg-float cmpl-double cmpg-double cmp-long'); put(0x32, '22t', 'if-eq if-ne if-lt if-ge if-gt if-le'); put(0x38, '21t', 'if-eqz if-nez if-ltz if-gez if-gtz if-lez');
  put(0x44, '23x', 'aget aget-wide aget-object aget-boolean aget-byte aget-char aget-short aput aput-wide aput-object aput-boolean aput-byte aput-char aput-short');
  put(0x52, '22c:f', 'iget iget-wide iget-object iget-boolean iget-byte iget-char iget-short iput iput-wide iput-object iput-boolean iput-byte iput-char iput-short');
  put(0x60, '21c:f', 'sget sget-wide sget-object sget-boolean sget-byte sget-char sget-short sput sput-wide sput-object sput-boolean sput-byte sput-char sput-short');
  put(0x6e, '35c:m', 'invoke-virtual invoke-super invoke-direct invoke-static invoke-interface'); put(0x74, '3rc:m', 'invoke-virtual invoke-super invoke-direct invoke-static invoke-interface');
  put(0x7b, '12x', 'neg-int not-int neg-long not-long neg-float neg-double int-to-long int-to-float int-to-double long-to-int long-to-float long-to-double float-to-int float-to-long float-to-double double-to-int double-to-long double-to-float int-to-byte int-to-char int-to-short');
  const bin = 'add-int sub-int mul-int div-int rem-int and-int or-int xor-int shl-int shr-int ushr-int add-long sub-long mul-long div-long rem-long and-long or-long xor-long shl-long shr-long ushr-long add-float sub-float mul-float div-float rem-float add-double sub-double mul-double div-double rem-double';
  put(0x90, '23x', bin); put(0xb0, '12x2', bin); put(0xd0, '22s', 'add-int rsub-int mul-int div-int rem-int and-int or-int xor-int'); put(0xd8, '22b', 'add-int rsub-int mul-int div-int rem-int and-int or-int xor-int shl-int shr-int ushr-int');
  put(0xfa, '45cc', 'invoke-polymorphic'); put(0xfb, '4rcc', 'invoke-polymorphic'); put(0xfc, '35c:c', 'invoke-custom'); put(0xfd, '3rc:c', 'invoke-custom'); put(0xfe, '21c:h', 'const-method-handle'); put(0xff, '21c:p', 'const-method-type');
}

export class Dex {
  constructor(buf, label = '') {
    if (!isDex(buf)) throw new RPError('BAD_FORMAT', 'This is not a DEX file.');
    this.buf = buf; this.label = label; this.version = buf.latin1Slice(4, 7);
    if (buf.readUInt32LE(0x28) !== 0x12345678) throw new RPError('BAD_FORMAT', 'This DEX file has an unusual byte order, which is not read.');
    const at = o => ({ n: buf.readUInt32LE(o), off: buf.readUInt32LE(o + 4) });
    this.strs = at(0x38); this.types = at(0x40); this.protos = at(0x48); this.fieldIds = at(0x50); this.methodIds = at(0x58); this.defs = at(0x60);
    for (const [t, size] of [[this.strs, 4], [this.types, 4], [this.protos, 12], [this.fieldIds, 8], [this.methodIds, 8], [this.defs, 32]]) if (t.off + t.n * size > buf.length) throw new RPError('BAD_FORMAT', 'The tables of this DEX file run past its end: it is cut off, or its header was changed on purpose.');
    // Call sites and method handles exist only in the map list.
    this.sites = { n: 0, off: 0 }; this.handles = { n: 0, off: 0 };
    const map = buf.readUInt32LE(0x34);
    if (map && map + 4 <= buf.length) { const n = buf.readUInt32LE(map); for (let i = 0, p = map + 4; i < n && p + 12 <= buf.length; i++, p += 12) { const type = buf.readUInt16LE(p), x = { n: buf.readUInt32LE(p + 4), off: buf.readUInt32LE(p + 8) }; if (type === 7) this.sites = x; else if (type === 8) this.handles = x; } }
    this.cache = { s: new Map(), p: new Map(), f: new Map(), m: new Map() };
  }
  u2(o) { return this.buf.readUInt16LE(o); }
  u4(o) { return this.buf.readUInt32LE(o); }
  /** ULEB128 at this.p. */
  uleb() { const b = this.buf; let r = 0, s = 0, x; do { x = b[this.p++]; if (x === undefined) throw new RangeError('a number runs past the end of the file'); r |= (x & 0x7f) << s; s += 7; } while (x & 0x80 && s < 35); return r >>> 0; }
  sleb() { const b = this.buf; let r = 0, s = 0, x; do { x = b[this.p++]; if (x === undefined) throw new RangeError('a number runs past the end of the file'); r |= (x & 0x7f) << s; s += 7; } while (x & 0x80 && s < 35); if (s < 32 && x & 0x40) r |= -1 << s; return r | 0; }
  str(i) {
    if (i === NO_INDEX) return null;
    let s = this.cache.s.get(i);
    if (s === undefined) {
      if (i >= this.strs.n) throw new RangeError(`text ${i} does not exist`);
      const keep = this.p; this.p = this.u4(this.strs.off + 4 * i); this.uleb();
      const end = this.buf.indexOf(0, this.p); s = mutf8(this.buf, this.p, (end < 0 ? this.buf.length : end) - this.p); this.p = keep;
      this.cache.s.set(i, s);
    }
    return s;
  }
  type(i) { if (i === NO_INDEX || i === 0xffff) return null; if (i >= this.types.n) throw new RangeError(`type ${i} does not exist`); return this.str(this.u4(this.types.off + 4 * i)); }
  /** Descriptor → internal name, the way class files write an owner. */
  own(i) { const t = this.type(i); return t && (t[0] === 'L' ? t.slice(1, -1) : t); }
  typeList(off) { if (!off) return []; const out = []; for (let i = 0, n = this.u4(off); i < n; i++) out.push(this.type(this.u2(off + 4 + 2 * i))); return out; }
  proto(i) { let d = this.cache.p.get(i); if (d === undefined) { const o = this.protos.off + 12 * i; if (i >= this.protos.n) throw new RangeError(`prototype ${i} does not exist`); this.cache.p.set(i, d = `(${this.typeList(this.u4(o + 8)).join('')})${this.type(this.u4(o + 4))}`); } return d; }
  field(i) { let f = this.cache.f.get(i); if (!f) { const o = this.fieldIds.off + 8 * i; if (i >= this.fieldIds.n) throw new RangeError(`field ${i} does not exist`); this.cache.f.set(i, f = { own: this.own(this.u2(o)), name: this.str(this.u4(o + 4)), desc: this.type(this.u2(o + 2)) }); } return f; }
  method(i) { let m = this.cache.m.get(i); if (!m) { const o = this.methodIds.off + 8 * i; if (i >= this.methodIds.n) throw new RangeError(`method ${i} does not exist`); this.cache.m.set(i, m = { own: this.own(this.u2(o)), name: this.str(this.u4(o + 4)), desc: this.proto(this.u2(o + 2)) }); } return m; }
  /** Method handle in the numbering of class files: 5 virtual, 6 static, 7 special, 8 constructor, 9 interface. */
  handle(i) { const o = this.handles.off + 8 * i; if (i >= this.handles.n) throw new RangeError(`method handle ${i} does not exist`); const k = this.u2(o), id = this.u2(o + 4); return k < 4 ? { kind: [4, 2, 3, 1][k], ...this.field(id) } : { kind: [6, 5, 8, 7, 9][k - 4], ...this.method(id) }; }
  site(i) {
    this.p = this.u4(this.sites.off + 4 * i);
    const v = this.array();
    return { boot: { method: v[0].v, args: v.slice(3) }, name: v[1].v, desc: v[2].v };
  }

  array() { const n = this.uleb(), out = []; for (let i = 0; i < n; i++) out.push(this.value()); return out; }
  /** encoded_value → { t, v } as in javaclass.mjs. */
  value() {
    const h = this.buf[this.p++], kind = h & 31, arg = h >> 5, n = arg + 1;
    const int = signed => { let r = 0n; for (let i = 0; i < n; i++) r |= BigInt(this.buf[this.p++]) << BigInt(8 * i); return signed ? BigInt.asIntN(8 * n, r) : r; };
    const right = size => { const b = Buffer.alloc(size); for (let i = 0; i < n; i++) b[size - n + i] = this.buf[this.p++]; return b; };
    switch (kind) {
      case 0x00: return { t: 'B', v: Number(int(true)) }; case 0x02: return { t: 'S', v: Number(int(true)) }; case 0x03: return { t: 'C', v: Number(int(false)) };
      case 0x04: return { t: 'I', v: Number(int(true)) }; case 0x06: return { t: 'J', v: int(true) };
      case 0x10: { const b = right(4); return { t: 'F', v: b.readFloatLE(0), bits: b.readUInt32LE(0) }; } case 0x11: return { t: 'D', v: right(8).readDoubleLE(0) };
      case 0x15: return { t: 'mtype', v: this.proto(Number(int())) }; case 0x16: return { t: 'handle', v: this.handle(Number(int())) };
      case 0x17: return { t: 'Ljava/lang/String;', v: this.str(Number(int())) }; case 0x18: return { t: 'class', v: this.type(Number(int())) };
      case 0x19: return { t: 'field', v: this.field(Number(int())) }; case 0x1a: return { t: 'method', v: this.method(Number(int())) }; case 0x1b: { const f = this.field(Number(int())); return { t: 'enum', v: f.name, own: f.desc }; }
      case 0x1c: return { t: '[', v: this.array() }; case 0x1d: return { t: '@', v: this.annotation() }; case 0x1e: return { t: 'null', v: null }; case 0x1f: return { t: 'Z', v: arg };
      default: throw new RangeError(`unknown value kind 0x${kind.toString(16)}`);
    }
  }
  annotation() { const type = this.type(this.uleb()), values = []; for (let n = this.uleb(); n--;) { const k = this.str(this.uleb()); values.push([k, this.value()]); } return { type, values }; }
  annotationSet(off) { const out = []; if (off) for (let i = 0, n = this.u4(off); i < n; i++) { this.p = this.u4(off + 4 + 4 * i); const vis = this.buf[this.p++]; out.push({ ...this.annotation(), visible: vis === 1, system: vis === 2 }); } return out; }

  className(i) { return this.own(this.u4(this.defs.off + 32 * i)); }
  /** One class definition; the Dalvik system annotations become what a class file stores as attributes. */
  classDef(i) {
    const o = this.defs.off + 32 * i, name = this.className(i);
    const c = { format: 'dex', name, flags: this.u4(o + 4), sup: this.own(this.u4(o + 8)), ifs: this.typeList(this.u4(o + 12)).map(t => t.slice(1, -1)), source: this.str(this.u4(o + 16)), sig: null, fields: [], methods: [], inner: [], outer: null, annotations: [] };
    const ann = { fields: new Map(), methods: new Map(), params: new Map(), cls: 0 }, ao = this.u4(o + 20);
    if (ao) { const nf = this.u4(ao + 4), nm = this.u4(ao + 8), np = this.u4(ao + 12); ann.cls = this.u4(ao); let q = ao + 16; for (let k = nf; k--; q += 8) ann.fields.set(this.u4(q), this.u4(q + 4)); for (let k = nm; k--; q += 8) ann.methods.set(this.u4(q), this.u4(q + 4)); for (let k = np; k--; q += 8) ann.params.set(this.u4(q), this.u4(q + 4)); }
    const joined = v => (v?.t === '[' ? v.v.map(x => x.v).join('') : null);
    const take = (into, off) => {
      for (const a of this.annotationSet(off)) {
        const v = Object.fromEntries(a.values);
        switch (a.type) {
          case 'Ldalvik/annotation/Signature;': into.sig = joined(v.value); break;
          case 'Ldalvik/annotation/Throws;': into.throws = v.value.v.map(x => x.v.slice(1, -1)); break;
          case 'Ldalvik/annotation/EnclosingClass;': into.enclosing = { own: v.value.v.slice(1, -1) }; break;
          case 'Ldalvik/annotation/EnclosingMethod;': into.enclosing = { ...v.value.v }; break;
          case 'Ldalvik/annotation/InnerClass;': into.innerInfo = { simple: v.name?.v ?? null, flags: v.accessFlags?.v ?? 0 }; break;
          case 'Ldalvik/annotation/MemberClasses;': into.members = v.value.v.map(x => x.v.slice(1, -1)); break;
          case 'Ldalvik/annotation/MethodParameters;': into.paramNames = v.names?.v.map(x => x.v) ?? null; into.paramFlags = v.accessFlags?.v.map(x => x.v) ?? null; break;
          case 'Ldalvik/annotation/AnnotationDefault;': into.defaults = Object.fromEntries(v.value.v.values); break;
          case 'Ldalvik/annotation/Record;': into.recordInfo = v; break;
          case 'Ldalvik/annotation/PermittedSubclasses;': into.permitted = v.value.v.map(x => x.v.slice(1, -1)); break;
          default: if (!a.system) into.annotations.push(clean(a));
        }
      }
    };
    take(c, ann.cls);
    if (c.innerInfo) c.inner.push({ name, outer: c.enclosing && !c.enclosing.name ? c.enclosing.own : null, simple: c.innerInfo.simple, flags: c.innerInfo.flags });
    const data = this.u4(o + 24);
    if (data) {
      this.p = data;
      const ns = this.uleb(), ni = this.uleb(), nd = this.uleb(), nv = this.uleb(), rows = [];
      for (const [n, list] of [[ns, 'fields'], [ni, 'fields'], [nd, 'methods'], [nv, 'methods']]) { let id = 0; for (let k = 0; k < n; k++) { id += this.uleb(); rows.push([list, id, this.uleb(), list === 'methods' ? this.uleb() : 0]); } }
      for (const [list, id, flags, codeOff] of rows) {
        const ref = list === 'fields' ? this.field(id) : this.method(id), m = { name: ref.name, desc: ref.desc, flags: flags & ~0x10000 & ~0x20000, sig: null, annotations: [] };
        if (list === 'methods') { m.throws = []; m.codeAt = codeOff; m.code = () => (codeOff ? this.code(codeOff, m) : null); if (flags & 0x20000) m.flags |= 0x20; }
        const at = ann[list].get(id); if (at) take(m, at);
        if (list === 'methods') { const po = ann.params.get(id); if (po) { m.paramAnnotations = []; for (let k = 0, n = this.u4(po); k < n; k++) m.paramAnnotations.push(this.annotationSet(this.u4(po + 4 + 4 * k)).filter(a => !a.system).map(clean)); } if (c.defaults?.[m.name]) m.dflt = clean({ values: [['', c.defaults[m.name]]] }).values[0][1]; }
        c[list].push(m);
      }
    }
    const sv = this.u4(o + 28);
    if (sv) { this.p = sv; const vals = this.array(); c.fields.filter(f => f.flags & 8).forEach((f, k) => { if (k < vals.length) f.value = vals[k]; }); }
    return c;
  }

  /** The code of one method: instructions with registers, handlers and debug names. */
  code(off, m) {
    const b = this.buf, registers = this.u2(off), ins = this.u2(off + 2), tries = this.u2(off + 6), debug = this.u4(off + 8), size = this.u4(off + 12), from = off + 16;
    if (from + size * 2 > b.length) throw new RangeError('the code runs past the end of the file');
    const eh = [];
    if (tries) {
      const list = from + size * 2 + (size & 1 ? 2 : 0), hs = list + tries * 8;
      for (let i = 0; i < tries; i++) {
        const s = this.u4(list + 8 * i), n = this.u2(list + 8 * i + 4);
        this.p = hs + this.u2(list + 8 * i + 6);
        const k = this.sleb();
        for (let j = 0; j < Math.abs(k); j++) { const type = this.own(this.uleb()); eh.push({ from: s, to: s + n, at: this.uleb(), type }); }
        if (k <= 0) eh.push({ from: s, to: s + n, at: this.uleb(), type: null });
      }
    }
    return { kind: 'dalvik', registers, ins, insns: this.decode(from, size), eh, ...this.debug(debug, m, registers, ins, size), lines: [] };
  }
  decode(from, size) {
    const b = this.buf, out = [], data = new Set(), u2 = i => b.readUInt16LE(from + 2 * i), s2 = i => b.readInt16LE(from + 2 * i), s4 = i => b.readInt32LE(from + 2 * i);
    for (let i = 0; i < size;) {
      const w = u2(i), op = w & 0xff, hi = w >> 8;
      // Tables for switches and arrays stand between the instructions.
      if (op === 0 && hi) { if (hi === 1) i += 4 + 2 * u2(i + 1); else if (hi === 2) i += 2 + 4 * u2(i + 1); else if (hi === 3) i += 4 + ((u2(i + 1) * b.readUInt32LE(from + 2 * i + 4) + 1) >> 1); else i++; continue; }
      if (data.has(i)) { i++; continue; }
      const name = NAMES[op];
      if (!name) throw new RangeError(`unknown Dalvik opcode 0x${op.toString(16)}`);
      const x = { at: i, end: 0, op: name, r: [], a: null }, A = hi & 15, B = hi >> 4;
      const [f, ref] = FORMATS[op].split(':');
      const get = id => (ref === 's' ? this.str(id) : ref === 't' ? this.type(id) : ref === 'f' ? this.field(id) : ref === 'm' ? this.method(id) : ref === 'c' ? this.site(id) : ref === 'h' ? this.handle(id) : this.proto(id));
      const list = () => { const n = B, g = u2(i + 2); return [g & 15, (g >> 4) & 15, (g >> 8) & 15, g >> 12, A].slice(0, n); };
      const range = () => Array.from({ length: hi }, (_, k) => u2(i + 2) + k);
      let len = Number(f[0]);
      switch (f) {
        case '10x': break;
        case '12x': x.r = [A, B]; break;
        case '12x2': x.r = [A, A, B]; len = 1; break;
        case '11n': x.r = [A]; x.a = (B << 28) >> 28; break;
        case '11x': x.r = [hi]; break;
        case '10t': x.a = i + ((hi << 24) >> 24); break;
        case '20t': x.a = i + s2(i + 1); break;
        case '30t': x.a = i + s4(i + 1); break;
        case '22x': x.r = [hi, u2(i + 1)]; break;
        case '32x': x.r = [u2(i + 1), u2(i + 2)]; break;
        case '21t': x.r = [hi]; x.a = i + s2(i + 1); break;
        case '21s': x.r = [hi]; x.a = name === 'const-wide' ? BigInt(s2(i + 1)) : s2(i + 1); break;
        case '21h': x.r = [hi]; x.a = name === 'const-wide' ? BigInt(s2(i + 1)) << 48n : s2(i + 1) << 16; break;
        case '21c': x.r = [hi]; x.a = get(u2(i + 1)); break;
        case '23x': x.r = [hi, u2(i + 1) & 255, u2(i + 1) >> 8]; break;
        case '22b': x.r = [hi, u2(i + 1) & 255]; x.lit = (u2(i + 1) << 16) >> 24; break;
        case '22t': x.r = [A, B]; x.a = i + s2(i + 1); break;
        case '22s': x.r = [A, B]; x.lit = s2(i + 1); break;
        case '22c': x.r = [A, B]; x.a = get(u2(i + 1)); break;
        case '31i': x.r = [hi]; x.a = name === 'const-wide' ? BigInt(s4(i + 1)) : s4(i + 1); break;
        case '31c': x.r = [hi]; x.a = get(b.readUInt32LE(from + 2 * i + 2)); break;
        case '51l': x.r = [hi]; x.a = b.readBigInt64LE(from + 2 * i + 2); break;
        case '35c': x.r = list(); x.a = get(u2(i + 1)); break;
        case '3rc': x.r = range(); x.a = get(u2(i + 1)); break;
        case '45cc': x.r = list(); x.a = this.method(u2(i + 1)); x.proto = this.proto(u2(i + 3)); break;
        case '4rcc': x.r = range(); x.a = this.method(u2(i + 1)); x.proto = this.proto(u2(i + 3)); break;
        case '31t': {
          x.r = [hi]; const t = i + s4(i + 1);
          if (t < 0 || t >= size) throw new RangeError('a data table lies outside the method');
          const n = u2(t + 1);
          if (name === 'fill-array-data') { const width = n, count = b.readUInt32LE(from + 2 * t + 4), p = from + 2 * t + 8; if (p + width * count > b.length) throw new RangeError('array data runs past the end of the file'); x.width = width; x.data = b.subarray(p, p + width * count); data.add(t); } else {
            x.cases = []; x.def = i + 3; data.add(t);
            if (name === 'packed-switch') { const k0 = s4(t + 2); for (let k = 0; k < n; k++) x.cases.push([k0 + k, i + s4(t + 4 + 2 * k)]); } else for (let k = 0; k < n; k++) x.cases.push([s4(t + 2 + 2 * k), i + s4(t + 2 + 2 * n + 2 * k)]);
          }
          break;
        }
        default: throw new RangeError(`format ${f}`);
      }
      i += len; x.end = i; out.push(x);
    }
    return out;
  }
  /** Names of parameters and locals, when the build kept them. */
  debug(off, m, registers, ins, size) {
    const vars = [], params = [];
    if (!off) return { vars, params };
    try {
      this.p = off; this.uleb();
      const live = new Map(), n = this.uleb();
      for (let i = 0; i < n; i++) { const s = this.uleb(); params.push(s ? this.str(s - 1) : null); }
      const open = (slot, name, desc, sig, at) => { close(slot, at); const v = { from: at, to: size, slot, name, desc, ...(sig ? { sig } : {}) }; live.set(slot, v); }, last = new Map();
      const close = (slot, at) => { const v = live.get(slot); if (v) { v.to = at; if (v.name && v.to >= v.from) vars.push(v); last.set(slot, v); live.delete(slot); } };
      for (let at = 0; ;) {
        const op = this.buf[this.p++];
        if (op === 0 || op === undefined) break;
        if (op === 1) at += this.uleb(); else if (op === 2) this.sleb(); else if (op === 3 || op === 4) { const slot = this.uleb(), nm = this.uleb(), t = this.uleb(), g = op === 4 ? this.uleb() : 0; open(slot, nm ? this.str(nm - 1) : null, t ? this.type(t - 1) : null, g ? this.str(g - 1) : null, at); } else if (op === 5) close(this.uleb(), at); else if (op === 6) { const slot = this.uleb(), v = last.get(slot); if (v) open(slot, v.name, v.desc, v.sig, at); } else if (op === 9) this.uleb(); else if (op >= 10) at += Math.floor((op - 10) / 15);
      }
      for (const slot of [...live.keys()]) close(slot, size);
    } catch (e) { if (!(e instanceof RangeError)) throw e; } // damaged debug data only costs names
    return { vars, params };
  }
}

/** Annotation values of DEX in the notation of class files. */
function clean(a) {
  const one = v => (v.t === 'Ljava/lang/String;' ? { t: 's', v: v.v } : v.t === 'enum' ? { t: 'e', own: v.own, v: v.v } : v.t === 'class' ? { t: 'c', v: v.v } : v.t === '@' ? { t: '@', v: clean(v.v) } : v.t === '[' ? { t: '[', v: v.v.map(one) } : v);
  return { ...a, values: a.values.map(([k, v]) => [k, one(v)]) };
}
