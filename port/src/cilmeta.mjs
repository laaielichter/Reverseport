// .NET metadata (ECMA-335) without a runtime: every table, signatures, IL bodies, custom attributes, and a resolver
// that finds referenced assemblies next to the file. csharp.mjs turns this into C#.
import fs from 'node:fs';
import path from 'node:path';
import { RPError } from './util.mjs';

const T = n => ['t', n];
const CODED = {
  TypeDefOrRef: [2, [2, 1, 27]], HasConstant: [2, [4, 8, 23]],
  HasCustomAttribute: [5, [6, 4, 1, 2, 8, 9, 10, 0, 14, 23, 20, 17, 26, 27, 32, 35, 38, 39, 40, 42, 44, 43]],
  HasFieldMarshal: [1, [4, 8]], HasDeclSecurity: [2, [2, 6, 32]], MemberRefParent: [3, [2, 1, 26, 6, 27]],
  HasSemantics: [1, [20, 23]], MethodDefOrRef: [1, [6, 10]], MemberForwarded: [1, [4, 6]], Implementation: [2, [38, 35, 39]],
  CustomAttributeType: [3, [null, null, 6, 10, null]], ResolutionScope: [2, [0, 26, 35, 1]], TypeOrMethodDef: [1, [2, 6]],
};
const C = name => ['c', name];
// Column layout of every table, by table number (ECMA-335 II.22).
const TABLES = {
  0: ['u2', 'str', 'guid', 'guid', 'guid'], 1: [C('ResolutionScope'), 'str', 'str'], 2: ['u4', 'str', 'str', C('TypeDefOrRef'), T(4), T(6)],
  3: [T(4)], 4: ['u2', 'str', 'blob'], 5: [T(6)], 6: ['u4', 'u2', 'u2', 'str', 'blob', T(8)], 7: [T(8)], 8: ['u2', 'u2', 'str'],
  9: [T(2), C('TypeDefOrRef')], 10: [C('MemberRefParent'), 'str', 'blob'], 11: ['u2', C('HasConstant'), 'blob'],
  12: [C('HasCustomAttribute'), C('CustomAttributeType'), 'blob'], 13: [C('HasFieldMarshal'), 'blob'], 14: ['u2', C('HasDeclSecurity'), 'blob'],
  15: ['u2', 'u4', T(2)], 16: ['u4', T(4)], 17: ['blob'], 18: [T(2), T(20)], 19: [T(20)], 20: ['u2', 'str', C('TypeDefOrRef')],
  21: [T(2), T(23)], 22: [T(23)], 23: ['u2', 'str', 'blob'], 24: ['u2', T(6), C('HasSemantics')], 25: [T(2), C('MethodDefOrRef'), C('MethodDefOrRef')],
  26: ['str'], 27: ['blob'], 28: ['u2', C('MemberForwarded'), 'str', T(26)], 29: ['u4', T(4)], 30: ['u4', 'u4'], 31: ['u4'],
  32: ['u4', 'u2', 'u2', 'u2', 'u2', 'u4', 'blob', 'str', 'str'], 33: ['u4'], 34: ['u4', 'u4', 'u4'],
  35: ['u2', 'u2', 'u2', 'u2', 'u4', 'blob', 'str', 'str', 'blob'], 36: ['u4', T(35)], 37: ['u4', 'u4', 'u4', T(35)],
  38: ['u4', 'str', 'blob'], 39: ['u4', 'u4', 'str', 'str', C('Implementation')], 40: ['u4', 'u4', 'str', C('Implementation')],
  41: [T(2), T(2)], 42: ['u2', 'u2', C('TypeOrMethodDef'), 'str'], 43: [C('MethodDefOrRef'), 'blob'], 44: [T(42), C('TypeDefOrRef')],
};
const PRIMS = { 1: 'Void', 2: 'Boolean', 3: 'Char', 4: 'SByte', 5: 'Byte', 6: 'Int16', 7: 'UInt16', 8: 'Int32', 9: 'UInt32', 10: 'Int64', 11: 'UInt64', 12: 'Single', 13: 'Double', 14: 'String', 0x16: 'TypedReference', 0x18: 'IntPtr', 0x19: 'UIntPtr', 0x1c: 'Object' };
const REF_PRIMS = new Set(['String', 'Object', 'Void']);

const primCache = new Map();
/** A type of the System namespace, shared by every image. */
export function sys(name) {
  let t = primCache.get(name);
  if (!t) { t = { k: 't', ns: 'System', name, decl: null, vt: !REF_PRIMS.has(name), image: null, row: 0 }; primCache.set(name, t); }
  return t;
}
export const fullName = t => {
  if (!t) return '?';
  if (t.k === 't') return t.decl ? `${fullName(t.decl)}/${t.name}` : t.ns ? `${t.ns}.${t.name}` : t.name;
  if (t.k === 'inst') return `${fullName(t.def)}<${t.args.map(fullName).join(',')}>`;
  if (t.k === 'sz') return `${fullName(t.el)}[]`;
  if (t.k === 'arr') return `${fullName(t.el)}[${','.repeat(t.rank - 1)}]`;
  if (t.k === 'ptr') return `${fullName(t.el)}*`;
  if (t.k === 'ref') return `${fullName(t.el)}&`;
  if (t.k === 'gp') return t.name;
  return t.k === 'var' ? `!${t.n}` : t.k === 'mvar' ? `!!${t.n}` : 'fnptr';
};
export const isSys = (t, name) => t?.k === 't' && t.ns === 'System' && t.name === name && !t.decl;
export const sameType = (a, b) => a === b || (!!a && !!b && fullName(a) === fullName(b));

/** Replace generic parameters: !n by targs[n] and !!n by margs[n]. */
export function subst(t, targs, margs) {
  if (!t || (!targs?.length && !margs?.length)) return t;
  switch (t.k) {
    case 'var': return targs?.[t.n] ?? t;
    case 'mvar': return margs?.[t.n] ?? t;
    case 'inst': return { ...t, args: t.args.map(a => subst(a, targs, margs)) };
    case 'sz': case 'arr': case 'ptr': case 'ref': return { ...t, el: subst(t.el, targs, margs) };
    default: return t;
  }
}

class Blob {
  constructor(buf, at = 0) { this.b = buf; this.p = at; }
  u8() { if (this.p >= this.b.length) throw new RangeError('signature cut short'); return this.b[this.p++]; }
  uint() {
    const a = this.u8();
    if (!(a & 0x80)) return a;
    if (!(a & 0x40)) return ((a & 0x3f) << 8) | this.u8();
    return ((a & 0x1f) << 24 | this.u8() << 16 | this.u8() << 8 | this.u8()) >>> 0;
  }
  sint() {
    const start = this.p, v = this.uint(), n = this.p - start, neg = v & 1, r = v >>> 1;
    return neg ? r - (n === 1 ? 0x40 : n === 2 ? 0x2000 : 0x10000000) : r;
  }
}

// ------------------------------------------------------------------------------------------------ image
export class ClrImage {
  constructor(buf, file = '') {
    this.buf = buf; this.file = file; this.warnings = [];
    if (buf.length < 0x80 || buf.readUInt16LE(0) !== 0x5a4d) throw new RPError('BAD_FORMAT', 'Not a .NET assembly: no MZ header.');
    const pe = buf.readUInt32LE(0x3c);
    if (pe + 24 > buf.length || buf.readUInt32LE(pe) !== 0x4550) throw new RPError('BAD_FORMAT', 'Not a .NET assembly: no PE header.');
    const nsec = buf.readUInt16LE(pe + 6), opt = pe + 24, plus = buf.readUInt16LE(opt) === 0x20b, secs = opt + buf.readUInt16LE(pe + 20);
    this.sections = [];
    for (let i = 0; i < nsec; i++) {
      const s = secs + i * 40;
      this.sections.push({ vsize: buf.readUInt32LE(s + 8), va: buf.readUInt32LE(s + 12), rsize: buf.readUInt32LE(s + 16), raw: buf.readUInt32LE(s + 20) });
    }
    const dirs = opt + (plus ? 112 : 96), nDirs = buf.readUInt32LE(dirs - 4);
    const cliRva = nDirs > 14 ? buf.readUInt32LE(dirs + 14 * 8) : 0;
    if (!cliRva) throw new RPError('BAD_FORMAT', 'This PE file has no .NET (CLI) header: it is native code. Use re_native for functions and disassembly.');
    const cli = this.off(cliRva);
    this.cliFlags = buf.readUInt32LE(cli + 16);
    this.entryToken = buf.readUInt32LE(cli + 20);
    this.resourcesRva = buf.readUInt32LE(cli + 24);
    const md = this.off(buf.readUInt32LE(cli + 8));
    if (buf.readUInt32LE(md) !== 0x424a5342) throw new RPError('BAD_FORMAT', 'The .NET metadata has no BSJB signature. A protector may have moved it; nothing is unpacked here.');
    const vlen = buf.readUInt32LE(md + 12);
    this.runtime = buf.toString('utf8', md + 16, md + 16 + vlen).replace(/\0.*$/s, '');
    this.readStreams(md, md + 16 + vlen);
    this.readTables();
    this.typeCache = new Map(); this.members = new Map();
  }
  off(rva) {
    for (const s of this.sections) if (rva >= s.va && rva < s.va + Math.max(s.vsize, s.rsize)) return rva - s.va + s.raw;
    throw new RangeError(`RVA 0x${rva.toString(16)} is outside every section`);
  }
  readStreams(md, at) {
    this.streams = {};
    let p = at + 4;
    for (let i = 0, n = this.buf.readUInt16LE(at + 2); i < n; i++) {
      const o = this.buf.readUInt32LE(p), size = this.buf.readUInt32LE(p + 4), end = this.buf.indexOf(0, p + 8);
      const name = this.buf.toString('latin1', p + 8, end);
      this.streams[name] ??= this.buf.subarray(md + o, md + o + size);
      p += 8 + ((end - (p + 8) + 4) & ~3);
    }
    this.strings = this.streams['#Strings'] ?? Buffer.alloc(1); this.blobs = this.streams['#Blob'] ?? Buffer.alloc(1);
    this.us = this.streams['#US'] ?? Buffer.alloc(1); this.guids = this.streams['#GUID'] ?? Buffer.alloc(0);
  }
  readTables() {
    const h = this.streams['#~'] ?? this.streams['#-'];
    if (!h) throw new RPError('BAD_FORMAT', 'The .NET metadata has no table stream.');
    const heap = h[6], valid = h.readBigUInt64LE(8);
    const rows = this.rows = new Array(64).fill(0);
    let p = 24;
    for (let i = 0; i < 64; i++) if ((valid >> BigInt(i)) & 1n) { rows[i] = h.readUInt32LE(p); p += 4; }
    if (heap & 0x40) p += 4;
    const size = c => {
      if (c === 'u2') return 2;
      if (c === 'u4') return 4;
      if (c === 'str') return heap & 1 ? 4 : 2;
      if (c === 'guid') return heap & 2 ? 4 : 2;
      if (c === 'blob') return heap & 4 ? 4 : 2;
      if (c[0] === 't') return rows[c[1]] < 0x10000 ? 2 : 4;
      const [bits, tabs] = CODED[c[1]];
      return Math.max(...tabs.map(x => (x === null ? 0 : rows[x]))) < 2 ** (16 - bits) ? 2 : 4;
    };
    this.tab = {};
    for (let i = 0; i < 64; i++) {
      if (!rows[i]) continue;
      if (!TABLES[i]) { this.warnings.push(`table ${i} is not an ECMA-335 table; rows after it are not read`); break; }
      const cols = TABLES[i].map(c => ({ c, size: size(c) }));
      const width = cols.reduce((s, c) => s + c.size, 0);
      let o = 0;
      for (const c of cols) { c.o = o; o += c.size; }
      this.tab[i] = { at: p, width, cols };
      p += width * rows[i];
    }
    if (p > h.length + 4) this.warnings.push('the table stream is shorter than its row counts say');
    this.tables = h;
  }
  /** One raw column value of a 1-based row. */
  raw(table, row, col) {
    const t = this.tab[table];
    if (!t || row < 1 || row > this.rows[table]) throw new RangeError(`table ${table} has no row ${row}`);
    const c = t.cols[col], o = t.at + (row - 1) * t.width + c.o;
    return c.size === 2 ? this.tables.readUInt16LE(o) : this.tables.readUInt32LE(o);
  }
  str(i) { const e = this.strings.indexOf(0, i); return this.strings.toString('utf8', i, e < 0 ? this.strings.length : e); }
  blob(i) { if (!i) return Buffer.alloc(0); const b = new Blob(this.blobs, i), n = b.uint(); return this.blobs.subarray(b.p, b.p + n); }
  userString(i) { const b = new Blob(this.us, i), n = b.uint(); return this.us.toString('utf16le', b.p, b.p + (n & ~1)); }
  s(table, row, col) { return this.str(this.raw(table, row, col)); }
  b(table, row, col) { return this.blob(this.raw(table, row, col)); }
  /** A coded index as [table, row]. */
  coded(table, row, col) {
    const v = this.raw(table, row, col), [bits, tabs] = CODED[TABLES[table][col][1]];
    return [tabs[v & ((1 << bits) - 1)], v >>> bits];
  }
  /** Rows of `table` whose column `col` equals `value`, through a lazily built index. */
  index(table, col, coded = false) {
    const key = `${table}:${col}`;
    this.idx ??= new Map();
    let m = this.idx.get(key);
    if (!m) {
      m = new Map();
      for (let r = 1; r <= this.rows[table]; r++) {
        const v = coded ? this.coded(table, r, col).join(':') : this.raw(table, r, col);
        (m.get(v) ?? m.set(v, []).get(v)).push(r);
      }
      this.idx.set(key, m);
    }
    return m;
  }
  range(table, row, col, target) {
    const from = this.raw(table, row, col), to = row < this.rows[table] ? this.raw(table, row + 1, col) : this.rows[target] + 1;
    const out = [];
    for (let i = from; i < to && i <= this.rows[target]; i++) out.push(i);
    return out;
  }

  // ---------------------------------------------------------------- types
  typeDef(row) {
    const key = `2:${row}`;
    let t = this.typeCache.get(key);
    if (t) return t;
    const parent = this.index(41, 0).get(row)?.[0];
    t = { k: 't', ns: this.s(2, row, 2), name: this.s(2, row, 1), decl: null, vt: undefined, image: this, row };
    this.typeCache.set(key, t);
    if (parent) t.decl = this.typeDef(this.raw(41, parent, 1));
    const base = this.baseOf(row);
    t.vt = !!base && base.ns === 'System' && !base.decl && (base.name === 'ValueType' ? fullName(t) !== 'System.Enum' : base.name === 'Enum');
    t.isEnum = !!base && isSys(base, 'Enum');
    return t;
  }
  baseOf(row) { const [tb, r] = this.coded(2, row, 3); return r ? this.typeToken(tb, r) : null; }
  typeRef(row) {
    const key = `1:${row}`;
    let t = this.typeCache.get(key);
    if (t) return t;
    const [st, sr] = this.coded(1, row, 0);
    t = { k: 't', ns: this.s(1, row, 2), name: this.s(1, row, 1), decl: null, vt: undefined, image: null, row: 0, from: this };
    this.typeCache.set(key, t);
    if (st === 1) t.decl = this.typeRef(sr); else if (st === 35) t.asm = this.s(35, sr, 6);
    return t;
  }
  typeToken(table, row) {
    if (table === 2) return this.typeDef(row);
    if (table === 1) return this.typeRef(row);
    if (table === 27) {
      const key = `27:${row}`;
      let t = this.typeCache.get(key);
      if (!t) { t = this.readType(new Blob(this.b(27, row, 0))); this.typeCache.set(key, t); }
      return t;
    }
    throw new RangeError(`token table ${table} is not a type`);
  }
  readType(b, depth = 0) {
    if (depth > 64) throw new RangeError('type signature nested too deeply');
    const e = b.u8();
    if (PRIMS[e]) return sys(PRIMS[e]);
    switch (e) {
      case 0x0f: return { k: 'ptr', el: this.readType(b, depth + 1) };
      case 0x10: return { k: 'ref', el: this.readType(b, depth + 1) };
      case 0x11: case 0x12: {
        const v = b.uint(), t = this.typeToken([2, 1, 27][v & 3], v >>> 2);
        if (t.k === 't' && t.vt === undefined) t.vt = e === 0x11;
        return t;
      }
      case 0x13: return { k: 'var', n: b.uint() };
      case 0x1e: return { k: 'mvar', n: b.uint() };
      case 0x14: {
        const el = this.readType(b, depth + 1), rank = b.uint();
        for (let i = 0, n = b.uint(); i < n; i++) b.uint();
        for (let i = 0, n = b.uint(); i < n; i++) b.sint();
        return { k: 'arr', el, rank };
      }
      case 0x15: {
        const def = this.readType(b, depth + 1), args = [];
        for (let i = 0, n = b.uint(); i < n; i++) args.push(this.readType(b, depth + 1));
        return { k: 'inst', def, args };
      }
      case 0x1b: return { k: 'fn', sig: this.readMethodSig(b, depth + 1) };
      case 0x1d: return { k: 'sz', el: this.readType(b, depth + 1) };
      case 0x1f: case 0x20: { b.uint(); return this.readType(b, depth + 1); } // custom modifiers carry no C# meaning here
      case 0x41: return this.readType(b, depth + 1); // sentinel
      case 0x45: return { ...this.readType(b, depth + 1), pinned: true };
      default: throw new RangeError(`unknown element type 0x${e.toString(16)}`);
    }
  }
  readMethodSig(b, depth = 0) {
    const cc = b.u8(), generic = cc & 0x10 ? b.uint() : 0, n = b.uint();
    const ret = this.readType(b, depth), params = [];
    for (let i = 0; i < n; i++) params.push(this.readType(b, depth));
    return { hasThis: !!(cc & 0x20), explicitThis: !!(cc & 0x40), conv: cc & 0xf, generic, ret, params };
  }
  methodSig(row) { return this.readMethodSig(new Blob(this.b(6, row, 4))); }
  fieldType(row) { const b = new Blob(this.b(4, row, 2)); b.u8(); return this.readType(b); }
  propSig(row) { const b = new Blob(this.b(23, row, 2)), cc = b.u8(), n = b.uint(), ret = this.readType(b), params = []; for (let i = 0; i < n; i++) params.push(this.readType(b)); return { hasThis: !!(cc & 0x20), ret, params }; }
  localTypes(token) {
    if (!token) return [];
    const b = new Blob(this.b(17, token & 0xffffff, 0));
    if (b.u8() !== 7) return [];
    const out = [];
    for (let i = 0, n = b.uint(); i < n; i++) out.push(this.readType(b));
    return out;
  }

  // ---------------------------------------------------------------- members
  ownerOfMethod(row) {
    if (!this.methodOwner) {
      this.methodOwner = new Uint32Array(this.rows[6] + 2); this.fieldOwner = new Uint32Array(this.rows[4] + 2);
      for (let t = 1; t <= this.rows[2]; t++) { for (const m of this.range(2, t, 5, 6)) this.methodOwner[m] = t; for (const f of this.range(2, t, 4, 4)) this.fieldOwner[f] = t; }
    }
    return this.methodOwner[row];
  }
  ownerOfField(row) { this.ownerOfMethod(1); return this.fieldOwner[row]; }
  method(row) {
    return { kind: 'method', image: this, row, rva: this.raw(6, row, 0), impl: this.raw(6, row, 1), flags: this.raw(6, row, 2), name: this.s(6, row, 3) };
  }
  params(row) {
    const out = [];
    for (const p of this.range(6, row, 5, 8)) out[this.raw(8, p, 1)] = { row: p, flags: this.raw(8, p, 0), name: this.s(8, p, 2) };
    return out;
  }
  /** A method, field, type or string token as used by an IL operand. */
  token(tok) {
    const cached = this.members.get(tok);
    if (cached) return cached;
    const table = tok >>> 24, row = tok & 0xffffff;
    let r;
    if (table === 0x70) return { kind: 'string', value: this.userString(row) };
    if (table === 1 || table === 2 || table === 27) r = { kind: 'type', type: this.typeToken(table, row) };
    else if (table === 6) r = { ...this.method(row), decl: this.selfType(this.ownerOfMethod(row)), sig: this.methodSig(row), margs: [] };
    else if (table === 4) r = { kind: 'field', image: this, row, name: this.s(4, row, 1), flags: this.raw(4, row, 0), decl: this.selfType(this.ownerOfField(row)), type: this.fieldType(row) };
    else if (table === 10) {
      const [pt, pr] = this.coded(10, row, 0), name = this.s(10, row, 1), blob = this.b(10, row, 2);
      let decl = null;
      if (pt === 6) { const o = this.token(0x06000000 | pr); r = { ...o, sig: this.readMethodSig(new Blob(blob)) }; }
      else {
        decl = pt === 26 ? sys('Object') : this.typeToken(pt, pr);
        if (blob[0] === 6) { const b = new Blob(blob); b.u8(); r = { kind: 'field', image: this, row: 0, ref: row, name, flags: 0, decl, type: this.readType(b) }; }
        else r = { kind: 'method', image: this, row: 0, ref: row, name, flags: 0, decl, sig: this.readMethodSig(new Blob(blob)), margs: [] };
        // Inside a generic type the compiler refers to its own members this way: find the definition.
        const own = decl.k === 'inst' && decl.def.image === this ? decl.def : decl.image === this ? decl : null;
        if (own && r.kind === 'field') { const f = this.range(2, own.row, 4, 4).find(x => this.s(4, x, 1) === name); if (f) { r.row = f; r.flags = this.raw(4, f, 0); } }
        if (own && r.kind === 'method') {
          const want = r.sig.params.map(fullName).join(), hits = this.range(2, own.row, 5, 6).filter(x => this.s(6, x, 3) === name), f = hits.length === 1 ? hits[0] : hits.find(x => this.methodSig(x).params.map(fullName).join() === want && this.methodSig(x).generic === r.sig.generic);
          if (f) r = { ...r, ...this.method(f), decl, sig: r.sig, margs: [] };
        }
      }
    } else if (table === 43) {
      const [mt, mr] = this.coded(43, row, 0), base = this.token(((mt << 24) | mr) >>> 0), b = new Blob(this.b(43, row, 1));
      b.u8();
      const margs = [];
      for (let i = 0, n = b.uint(); i < n; i++) margs.push(this.readType(b));
      r = { ...base, margs };
    } else if (table === 17) { const b = new Blob(this.b(17, row, 0)); r = { kind: 'sig', sig: this.readMethodSig(b) }; }
    else throw new RangeError(`token 0x${tok.toString(16)} has no meaning in IL`);
    this.members.set(tok, r);
    return r;
  }
  /** The type as seen from inside: generic types carry their own parameters as arguments. */
  selfType(row) {
    const def = this.typeDef(row), n = this.genericParams(2, row).length;
    return n ? { k: 'inst', def, args: Array.from({ length: n }, (_, i) => ({ k: 'var', n: i })) } : def;
  }
  genericParams(table, row) {
    const out = [];
    for (const g of this.index(42, 2, true).get(`${table}:${row}`) ?? []) {
      out[this.raw(42, g, 0)] = { name: this.s(42, g, 3), flags: this.raw(42, g, 1), constraints: (this.index(44, 0).get(g) ?? []).map(c => this.typeToken(...this.coded(44, c, 1))) };
    }
    return out;
  }
  constant(table, row) {
    const r = this.index(11, 1, true).get(`${table}:${row}`)?.[0];
    if (!r) return undefined;
    const type = this.raw(11, r, 0) & 0xff, b = this.b(11, r, 2);
    switch (type) {
      case 2: return { t: sys('Boolean'), v: b[0] !== 0 };
      case 3: return { t: sys('Char'), v: b.readUInt16LE(0) };
      case 4: return { t: sys('SByte'), v: b.readInt8(0) };
      case 5: return { t: sys('Byte'), v: b[0] };
      case 6: return { t: sys('Int16'), v: b.readInt16LE(0) };
      case 7: return { t: sys('UInt16'), v: b.readUInt16LE(0) };
      case 8: return { t: sys('Int32'), v: b.readInt32LE(0) };
      case 9: return { t: sys('UInt32'), v: b.readUInt32LE(0) };
      case 10: return { t: sys('Int64'), v: b.readBigInt64LE(0) };
      case 11: return { t: sys('UInt64'), v: b.readBigUInt64LE(0) };
      case 12: return { t: sys('Single'), v: b.readFloatLE(0) };
      case 13: return { t: sys('Double'), v: b.readDoubleLE(0) };
      case 14: return { t: sys('String'), v: b.toString('utf16le') };
      default: return { t: sys('Object'), v: null };
    }
  }
  /** Custom attributes of a row: { type, fixed: [{t,v}], named: [{name,t,v}] } or { type, unread: true }. */
  attributes(table, row, world) {
    return (this.index(12, 0, true).get(`${table}:${row}`) ?? []).map(r => {
      const [ct, cr] = this.coded(12, r, 1), ctor = this.token(((ct << 24) | cr) >>> 0), out = { type: ctor.decl, fixed: [], named: [] };
      try {
        const buf = this.b(12, r, 2), b = new Blob(buf);
        if (buf.length < 2) return out;
        b.p = 2;
        const text = () => { if (b.b[b.p] === 0xff) { b.p++; return null; } const n = b.uint(), s = b.b.toString('utf8', b.p, b.p + n); b.p += n; return s; };
        const num = (name, size) => { const v = b.b[name](b.p); b.p += size; return v; };
        const value = t => {
          if (t.k === 'sz') { const n = num('readInt32LE', 4); if (n < 0) return null; const a = []; for (let i = 0; i < n; i++) a.push({ t: t.el, v: value(t.el) }); return a; }
          if (t.k === 't' && t.ns === 'System' && !t.decl) switch (t.name) {
            case 'Boolean': return b.u8() !== 0; case 'Char': return num('readUInt16LE', 2); case 'SByte': return num('readInt8', 1); case 'Byte': return b.u8();
            case 'Int16': return num('readInt16LE', 2); case 'UInt16': return num('readUInt16LE', 2); case 'Int32': return num('readInt32LE', 4); case 'UInt32': return num('readUInt32LE', 4);
            case 'Int64': return num('readBigInt64LE', 8); case 'UInt64': return num('readBigUInt64LE', 8); case 'Single': return num('readFloatLE', 4); case 'Double': return num('readDoubleLE', 8);
            case 'String': return text(); case 'Type': return { typeName: text() };
            case 'Object': { const bt = boxed(); return { boxed: bt, v: value(bt) }; }
          }
          const under = world?.enumUnderlying(t);
          return value(under ?? sys('Int32'));
        };
        const boxed = () => {
          const e = b.u8();
          if (e === 0x50) return sys('Type');
          if (e === 0x51) return sys('Object');
          if (e === 0x1d) return { k: 'sz', el: boxed() };
          if (e === 0x55) return namedType(text());
          return sys(PRIMS[e] ?? 'Int32');
        };
        const namedType = n => { const full = (n ?? '').split(',')[0].trim(), parts = full.split('+'), dot = parts[0].lastIndexOf('.'); let t = { k: 't', ns: dot < 0 ? '' : parts[0].slice(0, dot), name: parts[0].slice(dot + 1), decl: null, vt: true, image: null, row: 0, from: this, asm: (n ?? '').split(',')[1]?.trim() }; for (const p of parts.slice(1)) t = { k: 't', ns: '', name: p, decl: t, vt: true, image: null, row: 0, from: this }; return t; };
        for (const t of ctor.sig.params) out.fixed.push({ t, v: value(t) });
        for (let i = 0, n = num('readUInt16LE', 2); i < n; i++) { const field = b.u8() === 0x53, t = boxed(), name = text(); out.named.push({ name, field, t, v: value(t) }); }
        return out;
      } catch { return { type: ctor.decl, fixed: [], named: [], unread: true }; }
    });
  }
  /** Raw bytes of a field with an RVA (array initialisers). */
  fieldData(row, size) { const r = this.index(29, 1).get(row)?.[0]; if (!r) return null; const o = this.off(this.raw(29, r, 0)); return this.buf.subarray(o, o + size); }

  // ---------------------------------------------------------------- IL
  body(row) {
    const rva = this.raw(6, row, 0);
    if (!rva) return null;
    const buf = this.buf, at = this.off(rva), h = buf[at];
    if ((h & 3) === 2) return { code: buf.subarray(at + 1, at + 1 + (h >> 2)), locals: [], eh: [], maxStack: 8, init: false };
    if ((h & 3) !== 3) throw new RangeError('method body header is damaged');
    const flags = buf.readUInt16LE(at), size = buf.readUInt32LE(at + 4), start = at + (flags >> 12) * 4;
    const eh = [];
    if (flags & 8) {
      let p = (start + size + 3) & ~3, more = true;
      while (more) {
        const kind = buf[p]; more = !!(kind & 0x80);
        if (!(kind & 1)) break;
        const fat = kind & 0x40, len = fat ? buf.readUIntLE(p + 1, 3) : buf[p + 1];
        for (let q = p + 4; q + (fat ? 24 : 12) <= p + len; q += fat ? 24 : 12) {
          eh.push(fat
            ? { flags: buf.readUInt32LE(q), try: buf.readUInt32LE(q + 4), tryLen: buf.readUInt32LE(q + 8), handler: buf.readUInt32LE(q + 12), handlerLen: buf.readUInt32LE(q + 16), token: buf.readUInt32LE(q + 20) }
            : { flags: buf.readUInt16LE(q), try: buf.readUInt16LE(q + 2), tryLen: buf[q + 4], handler: buf.readUInt16LE(q + 5), handlerLen: buf[q + 7], token: buf.readUInt32LE(q + 8) });
        }
        p = (p + len + 3) & ~3;
      }
    }
    return { code: buf.subarray(start, start + size), locals: this.localTypes(buf.readUInt32LE(at + 8)), eh, maxStack: buf.readUInt16LE(at + 2), init: !!(flags & 0x10) };
  }
}

// name:operand kind. Kinds: none, i1, i4, i8, r4, r8, tok, br1, br4, v1, v2, sw
const OP1 = ('nop break ldarg.0 ldarg.1 ldarg.2 ldarg.3 ldloc.0 ldloc.1 ldloc.2 ldloc.3 stloc.0 stloc.1 stloc.2 stloc.3 ldarg:v1 ldarga:v1 starg:v1 ldloc:v1 ldloca:v1 stloc:v1 ldnull ldc.i4.m1 ' +
  'ldc.i4.0 ldc.i4.1 ldc.i4.2 ldc.i4.3 ldc.i4.4 ldc.i4.5 ldc.i4.6 ldc.i4.7 ldc.i4.8 ldc.i4:i1 ldc.i4:i4 ldc.i8:i8 ldc.r4:r4 ldc.r8:r8 ? dup pop jmp:tok call:tok calli:tok ret ' +
  'br:br1 brfalse:br1 brtrue:br1 beq:br1 bge:br1 bgt:br1 ble:br1 blt:br1 bne.un:br1 bge.un:br1 bgt.un:br1 ble.un:br1 blt.un:br1 ' +
  'br:br4 brfalse:br4 brtrue:br4 beq:br4 bge:br4 bgt:br4 ble:br4 blt:br4 bne.un:br4 bge.un:br4 bgt.un:br4 ble.un:br4 blt.un:br4 switch:sw ' +
  'ldind.i1 ldind.u1 ldind.i2 ldind.u2 ldind.i4 ldind.u4 ldind.i8 ldind.i ldind.r4 ldind.r8 ldind.ref stind.ref stind.i1 stind.i2 stind.i4 stind.i8 stind.r4 stind.r8 ' +
  'add sub mul div div.un rem rem.un and or xor shl shr shr.un neg not conv.i1 conv.i2 conv.i4 conv.i8 conv.r4 conv.r8 conv.u4 conv.u8 callvirt:tok cpobj:tok ldobj:tok ldstr:tok newobj:tok castclass:tok isinst:tok conv.r.un ' +
  '? ? unbox:tok throw ldfld:tok ldflda:tok stfld:tok ldsfld:tok ldsflda:tok stsfld:tok stobj:tok conv.ovf.i1.un conv.ovf.i2.un conv.ovf.i4.un conv.ovf.i8.un conv.ovf.u1.un conv.ovf.u2.un conv.ovf.u4.un conv.ovf.u8.un conv.ovf.i.un conv.ovf.u.un ' +
  'box:tok newarr:tok ldlen ldelema:tok ldelem.i1 ldelem.u1 ldelem.i2 ldelem.u2 ldelem.i4 ldelem.u4 ldelem.i8 ldelem.i ldelem.r4 ldelem.r8 ldelem.ref stelem.i stelem.i1 stelem.i2 stelem.i4 stelem.i8 stelem.r4 stelem.r8 stelem.ref ldelem:tok stelem:tok unbox.any:tok ' +
  '? ? ? ? ? ? ? ? ? ? ? ? ? conv.ovf.i1 conv.ovf.u1 conv.ovf.i2 conv.ovf.u2 conv.ovf.i4 conv.ovf.u4 conv.ovf.i8 conv.ovf.u8 ? ? ? ? ? ? ? refanyval:tok ckfinite ? ? mkrefany:tok ? ? ? ? ? ? ? ? ? ' +
  'ldtoken:tok conv.u2 conv.u1 conv.i conv.ovf.i conv.ovf.u add.ovf add.ovf.un mul.ovf mul.ovf.un sub.ovf sub.ovf.un endfinally leave:br4 leave:br1 stind.i conv.u').split(' ');
const OP2 = 'arglist ceq cgt cgt.un clt clt.un ldftn:tok ldvirtftn:tok ? ldarg:v2 ldarga:v2 starg:v2 ldloc:v2 ldloca:v2 stloc:v2 localloc ? endfilter unaligned.:i1 volatile. tail. initobj:tok constrained.:tok cpblk initblk no.:i1 rethrow ? sizeof:tok refanytype readonly.'.split(' ');
const parseOp = s => { if (s === '?') return null; const [name, kind = 'none'] = s.split(':'); return { name, kind }; };
const ONE = OP1.map(parseOp), TWO = OP2.map(parseOp);

/** Decode an IL body into { off, end, op, arg }. Short forms are folded into their long form (ldloc.0 → ldloc 0). */
export function decodeIL(code) {
  const out = [];
  let p = 0;
  while (p < code.length) {
    const off = p;
    let b = code[p++], d = ONE[b];
    if (b === 0xfe) d = TWO[b = code[p++]];
    if (!d) throw new RangeError(`unknown IL opcode at IL_${off.toString(16).padStart(4, '0')}`);
    let op = d.name, arg;
    switch (d.kind) {
      case 'none': { const m = /^(ldarg|ldloc|stloc)\.(\d)$|^(ldc\.i4)\.(m1|\d)$/.exec(op); if (m) { op = m[1] ?? m[3]; arg = m[4] === 'm1' ? -1 : Number(m[2] ?? m[4]); } break; }
      case 'i1': arg = code.readInt8(p); p += 1; break;
      case 'v1': arg = code[p]; p += 1; break;
      case 'v2': arg = code.readUInt16LE(p); p += 2; break;
      case 'i4': arg = code.readInt32LE(p); p += 4; break;
      case 'i8': arg = code.readBigInt64LE(p); p += 8; break;
      case 'r4': arg = code.readFloatLE(p); p += 4; break;
      case 'r8': arg = code.readDoubleLE(p); p += 8; break;
      case 'tok': arg = code.readUInt32LE(p); p += 4; break;
      case 'br1': arg = code.readInt8(p); p += 1; arg += p; break;
      case 'br4': arg = code.readInt32LE(p); p += 4; arg += p; break;
      case 'sw': { const n = code.readUInt32LE(p); p += 4; if (n > code.length) throw new RangeError('switch table is damaged'); arg = []; for (let i = 0; i < n; i++, p += 4) arg.push(code.readInt32LE(p)); arg = arg.map(x => x + p); break; }
    }
    out.push({ off, end: p, op, arg });
  }
  return out;
}

// ------------------------------------------------------------------------------------------------ resolver
/** Finds the definition of a type in the assemblies next to the file, loading each one at most once. */
export class World {
  constructor(image, dirs = []) {
    this.main = image; this.images = new Map(); this.missing = new Set(); this.defs = new Map();
    this.dirs = [...new Set([path.dirname(image.file || '.'), ...dirs])];
    if (image.rows[32]) this.images.set(image.s(32, 1, 7).toLowerCase(), image);
  }
  load(name) {
    const key = name.toLowerCase();
    if (this.images.has(key)) return this.images.get(key);
    let img = null;
    if (/^[\w.+-]+$/.test(name)) for (const d of this.dirs) {
      const file = path.join(d, `${name}.dll`);
      try { if (fs.statSync(file).size < 256 * 1024 * 1024) { img = new ClrImage(fs.readFileSync(file), file); break; } } catch { /* not here, or not a managed assembly */ }
    }
    if (!img) this.missing.add(name);
    this.images.set(key, img);
    return img;
  }
  typesOf(image) {
    if (image.byName) return image.byName;
    const m = image.byName = new Map();
    for (let r = 1; r <= image.rows[2]; r++) if (!image.index(41, 0).get(r)) m.set(`${image.s(2, r, 2)}.${image.s(2, r, 1)}`, r);
    image.forwards = new Map();
    for (let r = 1; r <= image.rows[39]; r++) { const [tb, i] = image.coded(39, r, 4); if (tb === 35) image.forwards.set(`${image.s(39, r, 3)}.${image.s(39, r, 2)}`, image.s(35, i, 6)); }
    return m;
  }
  /** The defining { image, row } type object of a reference, or null when its assembly is not available. */
  resolve(t) {
    if (!t) return null;
    if (t.k === 'inst') return this.resolve(t.def);
    if (t.k !== 't') return null;
    if (t.image) return t;
    const key = `${t.asm ?? ''}|${fullName(t)}`;
    if (this.defs.has(key)) return this.defs.get(key);
    this.defs.set(key, null);
    let found = null;
    if (t.decl) {
      const outer = this.resolve(t.decl);
      if (outer) for (const n of outer.image.index(41, 1).get(outer.row) ?? []) { const r = outer.image.raw(41, n, 0); if (outer.image.s(2, r, 1) === t.name) { found = outer.image.typeDef(r); break; } }
    } else {
      const want = `${t.ns}.${t.name}`;
      const look = (img, hops) => { if (!img || hops > 8) return null; const r = this.typesOf(img).get(want); if (r) return img.typeDef(r); const f = img.forwards.get(want); return f ? look(this.load(f), hops + 1) : null; };
      found = t.asm ? look(this.load(t.asm), 0) : null;
      if (!found && !t.asm) found = look(this.main, 0) ?? (t.ns === 'System' ? look(this.load('mscorlib'), 0) ?? look(this.load('System.Runtime'), 0) ?? look(this.load('System.Private.CoreLib'), 0) : null);
    }
    this.defs.set(key, found);
    if (found && t.vt === undefined) t.vt = found.vt;
    return found;
  }
  isEnum(t) { return !!this.resolve(t)?.isEnum; }
  isValueType(t) {
    if (!t) return false;
    if (t.k === 'inst') return this.isValueType(t.def);
    if (t.k !== 't') return false;
    if (t.vt === undefined) this.resolve(t);
    return !!t.vt;
  }
  enumUnderlying(t) {
    const d = this.resolve(t);
    if (!d?.isEnum) return null;
    for (const f of d.image.range(2, d.row, 4, 4)) if (!(d.image.raw(4, f, 0) & 0x10)) return d.image.fieldType(f);
    return sys('Int32');
  }
  /** { members: [{name, v: BigInt}], flags } of an enum, or null. */
  enumInfo(t) {
    const d = this.resolve(t);
    if (!d?.isEnum) return null;
    if (d.enumInfo) return d.enumInfo;
    const members = [];
    for (const f of d.image.range(2, d.row, 4, 4)) { const c = d.image.constant(4, f); if (c && c.v !== null) members.push({ name: d.image.s(4, f, 1), v: BigInt(c.v) }); }
    const flags = d.image.attributes(2, d.row, null).some(a => a.type?.name === 'FlagsAttribute');
    return (d.enumInfo = { members, flags });
  }
  base(t) {
    const d = this.resolve(t);
    if (!d) return null;
    const b = d.image.baseOf(d.row);
    return b && t.k === 'inst' ? subst(b, t.args) : b;
  }
  /** true, false or null (unknown: an assembly on the way up is missing). */
  derives(t, target) {
    if (t?.k === 'sz' || t?.k === 'arr') return isSys(target, 'Object') || isSys(target, 'Array') || (target?.k === t.k && this.derives(t.el, target.el) === true && !this.isValueType(t.el));
    for (let cur = t, i = 0; cur && i < 64; i++) { if (sameType(cur, target) || sameType(cur.def, target)) return true; if (!this.resolve(cur)) return isSys(cur, 'Object') ? false : null; cur = this.base(cur); }
    return false;
  }
  isDelegate(t) { const d = this.resolve(t), b = d ? d.image.baseOf(d.row) : null; return b ? isSys(b, 'MulticastDelegate') : null; }
  /** The definition row of a referenced method, matched by name and signature shape. */
  methodDef(m) {
    if (m.row) return m;
    if (m.resolved !== undefined) return m.resolved;
    m.resolved = null;
    const d = this.resolve(m.decl);
    if (d) {
      const want = m.sig.params.map(fullName).join(), named = [];
      for (const r of d.image.range(2, d.row, 5, 6)) if (d.image.s(6, r, 3) === m.name) named.push(r);
      const shape = named.filter(r => { const s = d.image.methodSig(r); return s.params.length === m.sig.params.length && s.generic === m.sig.generic; });
      const hit = shape.find(r => d.image.methodSig(r).params.map(fullName).join() === want) ?? (shape.length === 1 ? shape[0] : 0);
      if (hit) m.resolved = { ...d.image.method(hit), decl: m.decl, sig: m.sig, margs: m.margs };
    }
    return m.resolved;
  }
  /** Public top-level types of every assembly next to the file, as `ns.name`: what a using line would bring in. */
  publicNames() {
    if (this.names) return this.names;
    const names = this.names = new Set();
    for (const d of this.dirs) {
      let files = [];
      try { files = fs.readdirSync(d).filter(f => /\.dll$/i.test(f)).slice(0, 600); } catch { /* folder not readable: only what is loaded counts */ }
      for (const f of files) {
        const img = this.load(f.slice(0, -4));
        if (img) for (const [full, r] of this.typesOf(img)) if ((img.raw(2, r, 0) & 7) === 1) names.add(full);
      }
    }
    return names;
  }
  hasType(ns, name) { return this.typesOf(this.main).has(`${ns}.${name}`) || this.publicNames().has(`${ns}.${name}`); }
}
