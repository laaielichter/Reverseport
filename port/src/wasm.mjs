// re_wasm: a standalone reader for WebAssembly core modules (binary format 1.0 plus the widely shipped
// extensions): sections, names, a .wat-like disassembler, the direct call graph and data-segment strings.
// Nothing is executed. An opcode this reader does not know stops that one function with a clear note
// instead of desynchronising the rest.
import fs from 'node:fs/promises';
import path from 'node:path';
import { RPError, requireFile, readAt, MiB, sha256, fingerprint } from './util.mjs';
import { workspaceDir, safeJoin, extractionName } from './workspace.mjs';

const MAX_WHOLE = 512 * MiB;
const MAX_LISTING_BYTES = 256 * MiB; // cap for a whole-module listing written with `out`
const TEXT_CAP = 300;

/** A format error inside one section or function; carries the file offset. */
class Bad extends Error {
  constructor(message, offset) { super(`${message} at offset ${offset}`); this.offset = offset; }
}

const hex2 = n => n.toString(16).toUpperCase().padStart(2, '0');
const utf8 = new TextDecoder('utf-8', { fatal: false });
// A leading U+FEFF is part of an import or export name.
const interfaceUtf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const utf8Strict = new TextDecoder('utf-8', { fatal: true });

class Reader {
  constructor(buf, pos = 0, end = buf.length) { this.buf = buf; this.pos = pos; this.end = Math.min(end, buf.length); }
  get left() { return this.end - this.pos; }
  u8() {
    if (this.pos >= this.end) throw new Bad('unexpected end of data', this.pos);
    return this.buf[this.pos++];
  }
  /** Unsigned LEB128 for u32: at most 5 bytes, and the value must fit 32 bits. */
  u32() {
    const at = this.pos;
    let result = 0;
    for (let i = 0; i < 5; i++) {
      const b = this.u8();
      result += (b & 0x7f) * 2 ** (7 * i);
      if (!(b & 0x80)) {
        if (result > 0xffffffff) throw new Bad('LEB128 u32 out of range', at);
        return result;
      }
    }
    throw new Bad('LEB128 u32 longer than 5 bytes', at);
  }
  /** Unsigned LEB128 for u64: at most 10 bytes. Returned as a Number (exact up to 2^53). */
  u64() {
    const at = this.pos;
    let result = 0;
    for (let i = 0; i < 10; i++) {
      const b = this.u8();
      result += (b & 0x7f) * 2 ** (7 * i);
      if (!(b & 0x80)) return result;
    }
    throw new Bad('LEB128 u64 longer than 10 bytes', at);
  }
  /** Signed LEB128 for s32: at most 5 bytes. */
  s32() {
    const at = this.pos;
    let result = 0, shift = 0;
    for (let i = 0; i < 5; i++) {
      const b = this.u8();
      result |= (b & 0x7f) << shift;
      shift += 7;
      if (!(b & 0x80)) {
        if (shift < 32 && (b & 0x40)) result |= (~0 << shift);
        return result;
      }
    }
    throw new Bad('LEB128 s32 longer than 5 bytes', at);
  }
  /** Signed LEB128 for s64 (also used for s33 block types): at most 10 bytes. */
  s64() {
    const at = this.pos;
    let result = 0n, shift = 0n;
    for (let i = 0; i < 10; i++) {
      const b = this.u8();
      result |= BigInt(b & 0x7f) << shift;
      shift += 7n;
      if (!(b & 0x80)) {
        if (shift < 64n && (b & 0x40)) result |= (-1n << shift);
        return BigInt.asIntN(64, result);
      }
    }
    throw new Bad('LEB128 s64 longer than 10 bytes', at);
  }
  bytes(n) {
    if (n < 0 || n > this.left) throw new Bad(`${n} bytes wanted, ${this.left} left`, this.pos);
    const out = this.buf.subarray(this.pos, this.pos + n);
    this.pos += n;
    return out;
  }
  /** A name is a vec(byte) holding UTF-8. */
  name() { return (this.interfaceOnly ? interfaceUtf8 : utf8).decode(this.bytes(this.u32())); }
  /** A vec count; every item needs at least `minBytes`, so a count beyond the data left is a lie. */
  count(minBytes = 1) {
    const at = this.pos;
    const n = this.u32();
    if (n * minBytes > this.left) throw new Bad(`count ${n} does not fit the ${this.left} bytes left`, at);
    if (this.interfaceOnly && n > 100000) throw new RPError('TOO_LARGE', 'Split this module into smaller interfaces.');
    return n;
  }
}

// Value types: number types 0x7F..0x7C, vector type 0x7B, reference types 0x70 funcref and 0x6F externref.
const VALTYPE = { 0x7f: 'i32', 0x7e: 'i64', 0x7d: 'f32', 0x7c: 'f64', 0x7b: 'v128', 0x70: 'funcref', 0x6f: 'externref' };
function valType(r) {
  const at = r.pos;
  const t = VALTYPE[r.u8()];
  if (!t) throw new Bad(`unsupported value type 0x${hex2(r.buf[at])}`, at);
  return t;
}

// ---------------------------------------------------------------- opcode tables
const NONE = 0, BT = 1, IDX = 2, MEM = 3, I32 = 4, I64 = 5, F32 = 6, F64 = 7, BRTABLE = 8, CALLI = 9, SELT = 10, HEAP = 11, TRYTABLE = 12, PREFIX = 13;
const NAMES = new Array(256);
const IMM = new Array(256);
const def = (op, name, imm = NONE) => { NAMES[op] = name; IMM[op] = imm; };
const run = (first, prefix, names, imm = NONE) => names.split(' ').forEach((n, i) => def(first + i, prefix + n, imm));

def(0x00, 'unreachable'); def(0x01, 'nop');
def(0x02, 'block', BT); def(0x03, 'loop', BT); def(0x04, 'if', BT); def(0x05, 'else'); def(0x0b, 'end');
// Exception handling: the legacy try/catch/delegate form and the newer try_table/throw_ref form.
def(0x06, 'try', BT); def(0x07, 'catch', IDX); def(0x08, 'throw', IDX); def(0x09, 'rethrow', IDX); def(0x0a, 'throw_ref');
def(0x18, 'delegate', IDX); def(0x19, 'catch_all'); def(0x1f, 'try_table', TRYTABLE);
def(0x0c, 'br', IDX); def(0x0d, 'br_if', IDX); def(0x0e, 'br_table', BRTABLE); def(0x0f, 'return');
def(0x10, 'call', IDX); def(0x11, 'call_indirect', CALLI);
def(0x12, 'return_call', IDX); def(0x13, 'return_call_indirect', CALLI); // tail calls
def(0x1a, 'drop'); def(0x1b, 'select'); def(0x1c, 'select', SELT);
run(0x20, '', 'local.get local.set local.tee global.get global.set table.get table.set', IDX);
run(0x28, '', 'i32.load i64.load f32.load f64.load i32.load8_s i32.load8_u i32.load16_s i32.load16_u i64.load8_s i64.load8_u i64.load16_s i64.load16_u i64.load32_s i64.load32_u i32.store i64.store f32.store f64.store i32.store8 i32.store16 i64.store8 i64.store16 i64.store32', MEM);
def(0x3f, 'memory.size', IDX); def(0x40, 'memory.grow', IDX); // the immediate is the memory index (0x00 in MVP)
def(0x41, 'i32.const', I32); def(0x42, 'i64.const', I64); def(0x43, 'f32.const', F32); def(0x44, 'f64.const', F64);
const INT_CMP = 'eqz eq ne lt_s lt_u gt_s gt_u le_s le_u ge_s ge_u';
const FLOAT_CMP = 'eq ne lt gt le ge';
const INT_ARITH = 'clz ctz popcnt add sub mul div_s div_u rem_s rem_u and or xor shl shr_s shr_u rotl rotr';
const FLOAT_ARITH = 'abs neg ceil floor trunc nearest sqrt add sub mul div min max copysign';
run(0x45, 'i32.', INT_CMP); run(0x50, 'i64.', INT_CMP); run(0x5b, 'f32.', FLOAT_CMP); run(0x61, 'f64.', FLOAT_CMP);
run(0x67, 'i32.', INT_ARITH); run(0x79, 'i64.', INT_ARITH); run(0x8b, 'f32.', FLOAT_ARITH); run(0x99, 'f64.', FLOAT_ARITH);
run(0xa7, '', 'i32.wrap_i64 i32.trunc_f32_s i32.trunc_f32_u i32.trunc_f64_s i32.trunc_f64_u i64.extend_i32_s i64.extend_i32_u i64.trunc_f32_s i64.trunc_f32_u i64.trunc_f64_s i64.trunc_f64_u f32.convert_i32_s f32.convert_i32_u f32.convert_i64_s f32.convert_i64_u f32.demote_f64 f64.convert_i32_s f64.convert_i32_u f64.convert_i64_s f64.convert_i64_u f64.promote_f32 i32.reinterpret_f32 i64.reinterpret_f64 f32.reinterpret_i32 f64.reinterpret_i64');
run(0xc0, '', 'i32.extend8_s i32.extend16_s i64.extend8_s i64.extend16_s i64.extend32_s'); // sign-extension operators
def(0xd0, 'ref.null', HEAP); def(0xd1, 'ref.is_null'); def(0xd2, 'ref.func', IDX);
def(0xfc, 'misc', PREFIX); def(0xfd, 'simd', PREFIX); def(0xfe, 'atomic', PREFIX);

// 0xFC prefix: 0..7 saturating float-to-int, 8..17 bulk memory and table operations.
const FC_NAMES = 'i32.trunc_sat_f32_s i32.trunc_sat_f32_u i32.trunc_sat_f64_s i32.trunc_sat_f64_u i64.trunc_sat_f32_s i64.trunc_sat_f32_u i64.trunc_sat_f64_s i64.trunc_sat_f64_u memory.init data.drop memory.copy memory.fill table.init elem.drop table.copy table.grow table.size table.fill'.split(' ');
const FC_INDEXES = [0, 0, 0, 0, 0, 0, 0, 0, 2, 1, 2, 1, 2, 1, 2, 1, 1, 1]; // how many u32 indexes follow
const SIMD_NAMES = { 0: 'v128.load', 11: 'v128.store', 12: 'v128.const', 13: 'i8x16.shuffle', 14: 'i8x16.swizzle' };

/** Block type: 0x40 empty, a value type, or a type index as s33. */
function blockType(r) {
  const at = r.pos;
  const v = Number(r.s64());
  if (v >= 0) return ` (type ${v})`;
  if (v === -64) return '';
  const t = VALTYPE[v & 0x7f];
  if (!t) throw new Bad('unsupported block type', at);
  return ` (result ${t})`;
}

/** memarg: alignment exponent and offset. Bit 6 of the alignment field says a memory index follows (multi-memory). */
function memArg(r) {
  const align = r.u32();
  const memory = align & 0x40 ? r.u32() : 0;
  const offset = r.u64();
  return `${memory ? ` (memory ${memory})` : ''}${offset ? ` offset=${offset}` : ''} align=${2 ** (align & 0x3f)}`;
}

const floatText = v => Number.isNaN(v) ? 'nan' : v === Infinity ? 'inf' : v === -Infinity ? '-inf' : String(v);

/**
 * Decode one instruction at the reader position. Fills ins = {at, op, sub, arg, text}.
 * `fmt` (optional) turns indexes into names; without it no text is built (fast pass for the call graph).
 */
function decodeInstr(r, ins, fmt) {
  ins.at = r.pos;
  const op = r.u8();
  ins.op = op; ins.sub = -1; ins.arg = 0;
  const imm = IMM[op];
  if (imm === undefined) throw new Bad(`unsupported opcode 0x${hex2(op)}`, ins.at);
  let text = NAMES[op];
  switch (imm) {
    case NONE: break;
    case BT: text += blockType(r); break;
    case IDX: {
      const index = r.u32();
      ins.arg = index;
      if (fmt) {
        if (op === 0x10 || op === 0x12 || op === 0xd2) text += ` ${fmt.func(index)}`;
        else if (op >= 0x20 && op <= 0x22) text += ` ${fmt.local(index)}`;
        else if (op === 0x3f || op === 0x40) text += index ? ` ${index}` : '';
        else text += ` ${index}`;
      }
      break;
    }
    case MEM: text += memArg(r); break;
    case I32: {
      ins.arg = r.s32();
      if (fmt) text += ` ${ins.arg}${fmt.note(ins.arg)}`;
      break;
    }
    case I64: { const v = r.s64(); if (fmt) text += ` ${v}`; break; }
    case F32: { const b = r.bytes(4); if (fmt) text += ` ${floatText(b.readFloatLE(0))}`; break; }
    case F64: { const b = r.bytes(8); if (fmt) text += ` ${floatText(b.readDoubleLE(0))}`; break; }
    case BRTABLE: {
      const n = r.count();
      const labels = [];
      for (let i = 0; i <= n; i++) { const l = r.u32(); if (fmt && labels.length < 64) labels.push(l); } // n labels + default
      if (fmt) text += ` ${labels.join(' ')}${n + 1 > labels.length ? ` … (${n + 1} labels)` : ''}`;
      break;
    }
    case CALLI: {
      const type = r.u32(), table = r.u32();
      ins.arg = type;
      if (fmt) text += `${table ? ` (table ${table})` : ''} (type ${type})${fmt.type(type)}`;
      break;
    }
    case SELT: { const n = r.count(); const types = []; for (let i = 0; i < n; i++) types.push(valType(r)); text += ` (result ${types.join(' ')})`; break; }
    case HEAP: {
      const at = r.pos;
      const v = Number(r.s64());
      if (v === -16) text += ' func'; else if (v === -17) text += ' extern'; else if (v >= 0) text += ` (type ${v})`;
      else throw new Bad('unsupported heap type', at);
      break;
    }
    case TRYTABLE: {
      text += blockType(r);
      const n = r.count(2);
      // catch clauses: 0 catch tag label, 1 catch_ref tag label, 2 catch_all label, 3 catch_all_ref label
      for (let i = 0; i < n; i++) {
        const at = r.pos;
        const kind = r.u8();
        if (kind > 3) throw new Bad('unsupported try_table catch clause', at);
        if (kind < 2) { const tag = r.u32(); text += ` (${kind ? 'catch_ref' : 'catch'} ${tag} ${r.u32()})`; }
        else text += ` (${kind === 3 ? 'catch_all_ref' : 'catch_all'} ${r.u32()})`;
      }
      break;
    }
    case PREFIX: {
      const sub = r.u32();
      ins.sub = sub;
      if (op === 0xfc) {
        if (sub >= FC_NAMES.length) throw new Bad(`unsupported opcode 0xFC ${sub}`, ins.at);
        text = FC_NAMES[sub];
        for (let i = 0; i < FC_INDEXES[sub]; i++) { const index = r.u32(); if (index || (i === 0 && sub !== 10 && sub !== 11)) text += ` ${index}`; } // memory index 0 is left out
      } else if (op === 0xfd) {
        // SIMD immediates: 0..11 and 92/93 take a memarg, 12 and 13 take 16 bytes, 21..34 take a lane byte,
        // 84..91 take a memarg and a lane byte; everything else up to relaxed SIMD (0x113) takes none.
        if (sub > 0x113) throw new Bad(`unsupported opcode 0xFD ${sub}`, ins.at);
        text = SIMD_NAMES[sub] ?? `simd.op 0x${hex2(sub)}`;
        if (sub <= 11 || sub === 92 || sub === 93) text += memArg(r);
        else if (sub === 12 || sub === 13) text += ` 0x${Buffer.from(r.bytes(16)).toString('hex')}`;
        else if (sub >= 21 && sub <= 34) text += ` lane=${r.u8()}`;
        else if (sub >= 84 && sub <= 91) { text += memArg(r); text += ` lane=${r.u8()}`; }
      } else {
        // Threads: 0 notify, 1/2 wait take a memarg; 3 atomic.fence takes one zero byte; 0x10..0x4E take a memarg.
        if (sub <= 2 || (sub >= 0x10 && sub <= 0x4e)) text = `atomic.op 0x${hex2(sub)}${memArg(r)}`;
        else if (sub === 3) { r.u8(); text = 'atomic.fence'; }
        else throw new Bad(`unsupported opcode 0xFE ${sub}`, ins.at);
      }
      break;
    }
  }
  if (fmt) ins.text = text;
}

/** A constant expression (global initialiser, segment offset): instructions up to the matching `end`. */
function constExpr(r) {
  const ins = {};
  const fmt = { func: i => String(i), local: i => String(i), note: () => '', type: () => '' };
  const parts = [];
  let value = null, depth = 0;
  for (let guard = 0; guard < 4096; guard++) {
    decodeInstr(r, ins, fmt);
    if (ins.op === 0x0b) { if (depth === 0) return { text: parts.join('; '), value: parts.length === 1 ? value : null }; depth--; }
    else if (IMM[ins.op] === BT) depth++;
    if (ins.op === 0x41) value = ins.arg;
    parts.push(ins.text);
  }
  throw new Bad('constant expression too long', r.pos);
}

// ---------------------------------------------------------------- sections
const SECTION_NAMES = ['custom', 'type', 'import', 'function', 'table', 'memory', 'global', 'export', 'start', 'element', 'code', 'data', 'data count', 'tag'];
const EXTERNAL_KIND = ['func', 'table', 'memory', 'global', 'tag'];

/** limits: flag bit 0 = has maximum, bit 1 = shared (threads), bit 2 = 64-bit indexes (memory64). */
function limits(r) {
  const flags = r.u32();
  if (flags > 7) throw new Bad('unsupported limits flags', r.pos - 1);
  const out = { min: r.u64() };
  if (flags & 1) out.max = r.u64();
  if (flags & 2) out.shared = true;
  if (flags & 4) out.memory64 = true;
  return out;
}
function tableType(r) { const elem = valType(r); return { elem, ...limits(r) }; }

function readModule(buf, interfaceOnly = false) {
  if (buf.length < 8 || buf.readUInt32LE(0) !== 0x6d736100) throw new RPError('BAD_FORMAT', 'Not a WebAssembly binary: the file does not start with "\\0asm". For .wat text or other binaries use re_probe or re_binary.');
  const version = buf.readUInt32LE(4);
  if (version !== 1) throw new RPError('BAD_FORMAT', `WebAssembly version field is 0x${version.toString(16)}; this tool reads core modules (version 1) only, not components or other layers.`);
  const mod = {
    types: [], imports: [], importedFuncs: [], funcTypes: [], tables: [], memories: [], globals: [], exports: [], start: null,
    elements: [], elementFuncs: new Set(), bodies: [], data: [], dataCount: null, tags: 0, sections: [], customs: [],
    names: { module: null, funcs: new Map(), locals: new Map() }, producers: [], targetFeatures: [], sourceMappingURL: null, warnings: [],
    importCounts: { func: 0, table: 0, memory: 0, global: 0, tag: 0 },
  };
  const top = new Reader(buf, 8);
  while (top.left > 0) {
    const headAt = top.pos;
    let id, size;
    try { id = top.u8(); size = top.u32(); } catch (e) { mod.warnings.push(`section header: ${e.message}`); break; }
    const start = top.pos;
    let end = start + size;
    if (end > buf.length) { mod.warnings.push(`section ${SECTION_NAMES[id] ?? id} at offset ${headAt} claims ${size} bytes but only ${buf.length - start} are left (file truncated)`); end = buf.length; }
    const r = new Reader(buf, start, end);
    r.interfaceOnly = interfaceOnly;
    const section = { id, name: SECTION_NAMES[id] ?? `unknown(${id})`, offset: start, size: end - start };
    mod.sections.push(section);
    try {
      if (!interfaceOnly || (id >= 1 && id <= 8) || id === 13) {
        readSection(mod, id, r, section);
        if (interfaceOnly && r.left) throw new Bad('unsupported interface encoding', r.pos);
      }
    } catch (e) {
      if (!(e instanceof Bad)) throw e;
      mod.warnings.push(`${section.name} section: ${e.message}`);
    }
    top.pos = end;
    if (mod.sections.length > 100000) { mod.warnings.push('more than 100000 sections; stopped'); break; }
  }
  if (!interfaceOnly && mod.funcTypes.length !== mod.bodies.length) mod.warnings.push(`function section declares ${mod.funcTypes.length} functions but the code section holds ${mod.bodies.length} bodies`);
  return mod;
}

// Validate bytes without instantiating the module or invoking its start function.
// The local linker needs complete interfaces. re_wasm keeps its partial recovery.
export function readWasmInterface(buf) {
  if (!WebAssembly.validate(buf)) throw new RPError('BAD_FORMAT', 'Invalid core module or unsupported by this Node runtime.');
  const mod = readModule(buf, true);
  if (mod.warnings.length) throw new RPError('BAD_FORMAT', 'Incomplete interface: ' + mod.warnings[0]);
  return mod;
}

function readSection(mod, id, r, section) {
  switch (id) {
    case 0: return readCustom(mod, r, section);
    case 1: {
      const n = r.count(3);
      for (let i = 0; i < n; i++) {
        const at = r.pos;
        // Function type: 0x60, vec(param types), vec(result types). Other forms belong to the GC proposal.
        if (r.u8() !== 0x60) throw new Bad(`type ${i} is not a function type (0x60); GC types are not supported`, at);
        const params = []; for (let k = r.count(); k > 0; k--) params.push(valType(r));
        const results = []; for (let k = r.count(); k > 0; k--) results.push(valType(r));
        mod.types.push({ params, results });
      }
      return;
    }
    case 2: {
      const n = r.count(4);
      for (let i = 0; i < n; i++) {
        const offset = r.pos;
        const module = r.name(), name = r.name();
        const kindAt = r.pos;
        const kind = EXTERNAL_KIND[r.u8()];
        if (!kind) throw new Bad('unknown import kind', kindAt);
        const imp = { module, name, kind, offset };
        if (kind === 'func') { imp.type = r.u32(); imp.index = mod.importedFuncs.length; mod.importedFuncs.push(imp); }
        else if (kind === 'table') Object.assign(imp, tableType(r));
        else if (kind === 'memory') { Object.assign(imp, limits(r)); mod.memories.push({ ...imp, imported: `${module}.${name}` }); }
        else if (kind === 'global') { imp.type = valType(r); imp.mutable = r.u8() === 1; }
        else { r.u8(); imp.type = r.u32(); } // tag: attribute byte, then the type index
        mod.importCounts[kind]++;
        mod.imports.push(imp);
      }
      return;
    }
    case 3: { const n = r.count(); for (let i = 0; i < n; i++) mod.funcTypes.push(r.u32()); return; }
    case 4: { const n = r.count(2); for (let i = 0; i < n; i++) mod.tables.push(tableType(r)); return; }
    case 5: { const n = r.count(2); for (let i = 0; i < n; i++) mod.memories.push(limits(r)); return; }
    case 6: {
      const n = r.count(3);
      for (let i = 0; i < n; i++) { const offset = r.pos; const type = valType(r); const mutable = r.u8() === 1; mod.globals.push({ type, mutable, init: constExpr(r).text, offset }); }
      return;
    }
    case 7: {
      const n = r.count(3);
      for (let i = 0; i < n; i++) {
        const offset = r.pos;
        const name = r.name();
        const kindAt = r.pos;
        const kind = EXTERNAL_KIND[r.u8()];
        if (!kind) throw new Bad('unknown export kind', kindAt);
        mod.exports.push({ name, kind, index: r.u32(), offset });
      }
      return;
    }
    case 8: mod.start = r.u32(); return;
    case 9: {
      const n = r.count(2);
      for (let i = 0; i < n; i++) {
        const offset = r.pos;
        // Segment flags 0..7: bit 0 passive/declarative, bit 1 explicit table index (or declarative), bit 2 expressions.
        const flags = r.u32();
        if (flags > 7) throw new Bad('unsupported element segment flags', offset);
        const seg = { index: i, mode: flags & 1 ? (flags & 2 ? 'declarative' : 'passive') : 'active', offset, functions: 0 };
        if (!(flags & 1)) { if (flags & 2) seg.table = r.u32(); seg.at = constExpr(r).text; }
        if (flags & 3) { if (flags & 4) valType(r); else r.u8(); } // reftype, or elemkind 0x00
        const count = r.count();
        seg.items = count;
        for (let k = 0; k < count; k++) {
          if (flags & 4) {
            // each item is an expression: ref.func idx or ref.null
            const ins = {};
            for (let guard = 0; guard < 64; guard++) {
              decodeInstr(r, ins, null);
              if (ins.op === 0xd2) { mod.elementFuncs.add(ins.arg); seg.functions++; }
              if (ins.op === 0x0b) break;
            }
          } else { mod.elementFuncs.add(r.u32()); seg.functions++; }
        }
        mod.elements.push(seg);
      }
      return;
    }
    case 10: {
      const n = r.count();
      for (let i = 0; i < n; i++) {
        const sizeAt = r.pos;
        const size = r.u32();
        const offset = r.pos;
        if (size > r.left) throw new Bad(`function body ${i} claims ${size} bytes, ${r.left} left`, sizeAt);
        const body = { offset, size, end: offset + size, locals: 0, localGroups: [], codeStart: null, error: null };
        try {
          const b = new Reader(r.buf, offset, offset + size);
          // locals: vec of (count, value type) runs
          for (let k = b.count(2); k > 0; k--) { const count = b.u32(); const type = valType(b); body.locals += count; if (body.localGroups.length < 64) body.localGroups.push([count, type]); }
          body.codeStart = b.pos;
        } catch (e) { if (!(e instanceof Bad)) throw e; body.error = e.message; }
        mod.bodies.push(body);
        r.pos = offset + size;
      }
      return;
    }
    case 11: {
      const n = r.count();
      for (let i = 0; i < n; i++) {
        const offset = r.pos;
        // Data segment flags: 0 active in memory 0, 1 passive, 2 active with an explicit memory index.
        const flags = r.u32();
        if (flags > 2) throw new Bad('unsupported data segment flags', offset);
        const seg = { index: i, mode: flags === 1 ? 'passive' : 'active', offset };
        if (flags !== 1) { seg.memory = flags === 2 ? r.u32() : 0; const e = constExpr(r); seg.at = e.text; seg.address = e.value === null ? null : e.value >>> 0; }
        const size = r.u32();
        seg.dataOffset = r.pos;
        seg.size = size;
        r.bytes(size);
        mod.data.push(seg);
      }
      return;
    }
    case 12: mod.dataCount = r.u32(); return;
    case 13: {
      mod.tags = r.count(2);
      if (r.interfaceOnly) {
        mod.tagTypes = [];
        for (let i = 0; i < mod.tags; i++) { r.u8(); mod.tagTypes.push(r.u32()); }
      }
      return;
    }
    default: mod.warnings.push(`unknown section id ${id} at offset ${section.offset} skipped`);
  }
}

function readCustom(mod, r, section) {
  const name = r.name();
  section.name = `custom "${cap(name, 80)}"`;
  const custom = { name: cap(name, 120), offset: r.pos, size: r.left };
  mod.customs.push(custom);
  if (name === 'name') {
    while (r.left > 0) {
      const id = r.u8();
      const size = r.u32();
      const subStart = r.pos;
      r.bytes(size);
      const sub = new Reader(r.buf, subStart, subStart + size);
      // Name subsections: 0 module name, 1 function names, 2 local names (per function).
      if (id === 0) mod.names.module = cap(sub.name(), TEXT_CAP);
      else if (id === 1) { for (let k = sub.count(2); k > 0; k--) { const index = sub.u32(); mod.names.funcs.set(index, sub.name()); } }
      else if (id === 2) {
        for (let k = sub.count(2); k > 0; k--) {
          const func = sub.u32();
          const map = new Map();
          for (let j = sub.count(2); j > 0; j--) { const index = sub.u32(); map.set(index, sub.name()); }
          mod.names.locals.set(func, map);
        }
      }
    }
  } else if (name === 'producers') {
    // vec of fields (language, processed-by, sdk), each a vec of (name, version) pairs
    for (let k = r.count(2); k > 0; k--) {
      const field = cap(r.name(), 80);
      const values = [];
      for (let j = r.count(2); j > 0; j--) { const tool = r.name(), ver = r.name(); if (values.length < 16) values.push(cap(ver ? `${tool} ${ver}` : tool, 120)); }
      mod.producers.push({ field, values });
    }
  } else if (name === 'target_features') {
    // vec of (prefix '+' used, '-' disallowed, '=' required; feature name)
    for (let k = r.count(2); k > 0; k--) { const prefix = String.fromCharCode(r.u8()); const feature = r.name(); if (mod.targetFeatures.length < 64) mod.targetFeatures.push(cap(prefix + feature, 60)); }
  } else if (name === 'sourceMappingURL') mod.sourceMappingURL = cap(r.name(), TEXT_CAP);
}

// ---------------------------------------------------------------- naming and text helpers
function cap(text, max = TEXT_CAP) {
  const s = String(text).replace(/[\u0000-\u001f\u007f]/g, ' ');
  return s.length > max ? `${s.slice(0, max)}…(+${s.length - max} chars)` : s;
}

const SECRET = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\bAKIA[0-9A-Z]{16}\b|\b(?:sk|pk|rk)[-_](?:live|test|proj)?[-_]?[A-Za-z0-9]{20,}|\bgh[pousr]_[A-Za-z0-9]{30,}|\bxox[abprs]-[A-Za-z0-9-]{10,}|\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+/;
/** Text that looks like a credential is shown as its first 4 characters, its length and a per-run id. */
function redact(text) {
  return SECRET.test(text) ? `${text.slice(0, 4)}…[redacted secret, ${text.length} chars, id ${fingerprint(Buffer.from(text))}]` : text;
}

const sigText = t => t ? `(${t.params.join(', ')}) -> (${t.results.join(', ')})` : '(unknown type)';

function indexModule(mod) {
  const imported = mod.importedFuncs.length;
  const exportNames = new Map();
  for (const e of mod.exports) if (e.kind === 'func' && !exportNames.has(e.index)) exportNames.set(e.index, e.name);
  const total = imported + mod.bodies.length;
  const funcName = index => {
    const named = mod.names.funcs.get(index) ?? exportNames.get(index);
    if (named !== undefined && named !== '') return cap(named, 160);
    if (index < imported) return cap(`${mod.importedFuncs[index].module}.${mod.importedFuncs[index].name}`, 160);
    return `func[${index}]`;
  };
  const funcType = index => mod.types[index < imported ? mod.importedFuncs[index].type : mod.funcTypes[index - imported]];
  return { imported, total, exportNames, funcName, funcType };
}

// ---------------------------------------------------------------- data segments and strings
/** Active segments with a constant address, sorted, for "which string does this i32.const point at". */
function addressMap(mod) {
  const segs = mod.data.filter(s => s.mode === 'active' && typeof s.address === 'number' && s.size > 0).sort((a, b) => a.address - b.address);
  return address => {
    let lo = 0, hi = segs.length - 1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const s = segs[mid];
      if (address < s.address) hi = mid - 1; else if (address >= s.address + s.size) lo = mid + 1; else return s;
    }
    return null;
  };
}

/** The printable NUL-terminated string at a memory address, or null. */
function stringAt(buf, find, address) {
  if (address < 8) return null;
  const seg = find(address);
  if (!seg) return null;
  const start = seg.dataOffset + (address - seg.address);
  const limit = Math.min(seg.dataOffset + seg.size, start + 4096);
  let end = start;
  while (end < limit && buf[end] !== 0) end++;
  if (end === limit || end - start < 2) return null; // no terminator, or too short to mean anything
  let text;
  try { text = utf8Strict.decode(buf.subarray(start, end)); } catch { return null; }
  if (/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) return null;
  return text;
}

/** Runs of printable ASCII (at least `min` long) in buf[start, end). */
function* asciiStrings(buf, start, end, min = 4) {
  let from = -1;
  for (let i = start; i <= end; i++) {
    const c = i < end ? buf[i] : 0;
    if (c >= 0x20 && c < 0x7f) { if (from < 0) from = i; }
    else { if (from >= 0 && i - from >= min) yield { offset: from, length: i - from }; from = -1; }
  }
}

// ---------------------------------------------------------------- disassembly
function formatter(mod, idx, buf, funcIndex) {
  const find = addressMap(mod);
  const locals = mod.names.locals.get(funcIndex);
  const ident = s => `$${String(s).replace(/[^\x21-\x7e]/g, '_').replace(/[()";]/g, '_').slice(0, 160)}`;
  return {
    func: i => ident(idx.funcName(i)),
    local: i => { const n = locals?.get(i); return n ? ident(n) : String(i); },
    type: i => mod.types[i] ? ` ;; ${sigText(mod.types[i])}` : '',
    note: v => { const s = stringAt(buf, find, v >>> 0); return s === null ? '' : ` ;; ${JSON.stringify(redact(cap(s, 80)))}`; },
  };
}

/** Lines of one function, .wat-like, each prefixed with the file offset of the instruction. */
function listFunction(mod, idx, buf, index) {
  const lines = [];
  const type = idx.funcType(index);
  const head = `(func $${idx.funcName(index).replace(/[^\x21-\x7e]/g, '_')} (;${index};)${type ? `${type.params.length ? ` (param ${type.params.join(' ')})` : ''}${type.results.length ? ` (result ${type.results.join(' ')})` : ''}` : ''}`;
  if (index < idx.imported) {
    const imp = mod.importedFuncs[index];
    return { lines: [`(import ${JSON.stringify(cap(imp.module, 120))} ${JSON.stringify(cap(imp.name, 120))} ${head}))`], error: null, instructions: 0 };
  }
  const body = mod.bodies[index - idx.imported];
  lines.push(head);
  if (body.error) return { lines: [...lines, `  ;; ${body.error}`, ')'], error: body.error, instructions: 0 };
  if (body.localGroups.length) lines.push(`  (local ${body.localGroups.map(([n, t]) => n === 1 ? t : `${t} x${n}`).join(' ')})`);
  const fmt = formatter(mod, idx, buf, index);
  const r = new Reader(buf, body.codeStart, body.end);
  const ins = {};
  let depth = 1, error = null, instructions = 0, closed = false;
  try {
    while (r.left > 0) {
      decodeInstr(r, ins, fmt);
      instructions++;
      const op = ins.op;
      let indent = depth;
      if (op === 0x05 || op === 0x07 || op === 0x19) indent = depth - 1;       // else, catch, catch_all
      else if (op === 0x0b || op === 0x18) { depth--; indent = depth; }       // end, delegate close a block
      if (depth === 0 && op === 0x0b) { closed = true; break; }                // the function's own end
      lines.push(`${ins.at.toString(16).padStart(6, '0')}  ${'  '.repeat(Math.max(1, Math.min(indent, 40)))}${ins.text}`);
      if (op === 0x02 || op === 0x03 || op === 0x04 || op === 0x06 || op === 0x1f) depth++;
      if (depth < 0) throw new Bad('more end instructions than blocks', ins.at);
    }
    if (!closed) error = `function body ended without its final end at offset ${r.pos}`;
    else if (r.left > 0) error = `${r.left} bytes follow the final end at offset ${r.pos}`;
  } catch (e) {
    if (!(e instanceof Bad)) throw e;
    error = e.message;
  }
  if (error) lines.push(`  ;; stopped: ${error}`);
  lines.push(')');
  return { lines, error, instructions };
}

function resolveFunction(mod, idx, wanted) {
  if (wanted === undefined || wanted === null || wanted === '') return null;
  if (typeof wanted === 'number' || /^\d+$/.test(String(wanted).trim())) {
    const index = Number(wanted);
    if (!Number.isInteger(index) || index < 0 || index >= idx.total) throw new RPError('NOT_FOUND', `Function index ${wanted} is outside 0..${idx.total - 1}. Use action "functions" to list them.`);
    return index;
  }
  const name = String(wanted).replace(/^\$/, '');
  const lower = name.toLowerCase();
  const partial = [];
  for (let i = 0; i < idx.total; i++) {
    const n = idx.funcName(i);
    if (n === name) return i;
    if (n.toLowerCase().includes(lower) && partial.length < 12) partial.push(i);
  }
  if (partial.length === 1) return partial[0];
  if (partial.length) throw new RPError('INVALID_ARGUMENT', `"${cap(name, 80)}" matches several functions; give the index.`, { candidates: partial.map(i => ({ index: i, name: idx.funcName(i) })) });
  throw new RPError('NOT_FOUND', `No function named "${cap(name, 80)}". Use action "functions" with match to find it.`);
}

// ---------------------------------------------------------------- actions
function page(items, offset, limit) {
  const shown = items.slice(offset, offset + limit);
  return { total: items.length, offset, shown: shown.length, truncated: offset + shown.length < items.length || undefined, items: shown };
}

function toolchainHints(mod, idx) {
  const hints = [];
  const add = (name, why) => { if (!hints.some(h => h.name === name)) hints.push({ name, why }); };
  const modules = new Set(mod.imports.map(i => i.module));
  const importNames = mod.imports.map(i => i.name);
  const exportNames = mod.exports.map(e => e.name);
  const produced = mod.producers.flatMap(p => p.values).join(' ');
  const anyName = pattern => { for (const n of mod.names.funcs.values()) if (pattern.test(n)) return true; return exportNames.some(n => pattern.test(n)) || importNames.some(n => pattern.test(n)); };
  if (/rustc|Rust/.test(produced) || mod.producers.some(p => p.field === 'language' && p.values.some(v => /^Rust/.test(v)))) add('Rust', 'producers section');
  if (modules.has('__wbindgen_placeholder__') || modules.has('wbg') || exportNames.some(n => n.startsWith('__wbindgen_'))) add('Rust wasm-bindgen', '__wbindgen imports/exports');
  if (modules.has('wasi_snapshot_preview1') || modules.has('wasi_unstable')) add('WASI', 'imports from wasi_snapshot_preview1');
  if (/emscripten|Emscripten/.test(produced) || importNames.some(n => /^(emscripten_|_emscripten_|__syscall|invoke_)/.test(n)) || exportNames.some(n => /^(stackSave|stackRestore|_emscripten_|emscripten_stack_)/.test(n)) || modules.has('a')) add('Emscripten', modules.has('a') && !/emscripten/i.test(produced) ? 'minified import module "a" (Emscripten -O2 style) or emscripten_* names' : 'emscripten_* imports/exports or producers');
  if (anyName(/il2cpp_|Il2Cpp/)) add('Unity IL2CPP', 'il2cpp_* function names; the global-metadata.dat beside the build goes to re_il2cpp');
  if (modules.has('go') || modules.has('gojs') || /\bGo\b/.test(produced)) add('Go', 'imports from module "go"/"gojs"');
  if (anyName(/^mono_wasm_|^mono_/)) add('.NET / Mono', 'mono_* function names');
  if (exportNames.includes('__new') && exportNames.includes('__pin') && exportNames.includes('__collect')) add('AssemblyScript', '__new/__pin/__collect exports');
  if (/clang|LLVM/.test(produced) && !hints.length) add('C/C++ (clang)', 'producers section');
  if (modules.has('godot') || anyName(/^godot_|GDExtension/)) add('Godot', 'godot_* names');
  return hints;
}

function summary(mod, idx, limit) {
  const byModule = new Map();
  for (const imp of mod.imports) {
    const g = byModule.get(imp.module) ?? { module: cap(imp.module, 120), count: 0, functions: 0, sample: [] };
    g.count++;
    if (imp.kind === 'func') g.functions++;
    if (g.sample.length < 8) g.sample.push(cap(imp.name, 80));
    byModule.set(imp.module, g);
  }
  const biggest = mod.bodies.map((b, i) => ({ index: idx.imported + i, size: b.size, offset: b.offset }))
    .sort((a, b) => b.size - a.size).slice(0, 10).map(f => ({ ...f, name: idx.funcName(f.index) }));
  const exportsPage = page(mod.exports, 0, limit);
  const debug = mod.customs.filter(c => /^\.debug_|^external_debug_info$|^sourceMappingURL$/.test(c.name));
  return {
    moduleName: mod.names.module ?? undefined,
    counts: {
      types: mod.types.length, imports: mod.imports.length, importedFunctions: idx.imported, functions: mod.bodies.length,
      tables: mod.tables.length + mod.importCounts.table, memories: mod.memories.length, globals: mod.globals.length + mod.importCounts.global,
      exports: mod.exports.length, elementSegments: mod.elements.length, tableFunctions: mod.elementFuncs.size,
      dataSegments: mod.data.length, dataBytes: mod.data.reduce((s, d) => s + d.size, 0), codeBytes: mod.bodies.reduce((s, b) => s + b.size, 0),
      namedFunctions: mod.names.funcs.size, tags: mod.tags + mod.importCounts.tag || undefined,
    },
    // Memory limits are in pages of 64 KiB.
    memories: mod.memories.map(m => ({ minPages: m.min, maxPages: m.max, minBytes: m.min * 65536, shared: m.shared, memory64: m.memory64, imported: m.imported ? cap(m.imported, 120) : undefined })),
    start: mod.start === null ? undefined : { index: mod.start, name: idx.funcName(mod.start) },
    toolchain: toolchainHints(mod, idx),
    producers: mod.producers.length ? mod.producers : undefined,
    targetFeatures: mod.targetFeatures.length ? mod.targetFeatures : undefined,
    sourceMappingURL: mod.sourceMappingURL ?? undefined,
    imports: { total: mod.imports.length, modules: [...byModule.values()].sort((a, b) => b.count - a.count).slice(0, limit) },
    exports: { total: exportsPage.total, shown: exportsPage.shown, truncated: exportsPage.truncated, items: exportsPage.items.map(e => ({ name: cap(e.name, 160), kind: e.kind, index: e.index, offset: e.offset })) },
    biggestFunctions: biggest,
    sections: mod.sections.filter(s => s.id !== 0).map(s => ({ name: s.name, offset: s.offset, size: s.size })),
    customSections: mod.customs.filter(c => !debug.includes(c)).slice(0, 40).map(c => ({ name: c.name, offset: c.offset, size: c.size })),
    debugInfo: debug.length ? { sections: debug.slice(0, 40).map(c => ({ name: c.name, offset: c.offset, size: c.size })), bytes: debug.reduce((s, c) => s + c.size, 0) } : undefined,
    next: mod.bodies.length ? 'Call re_wasm with action "functions" (match a name) or action "calls" to find the code worth disassembling.' : 'This module has no code; use action "data" or re_probe on the file.',
  };
}

function functionsList(mod, idx, { match, limit, offset }) {
  const exported = new Map();
  for (const e of mod.exports) if (e.kind === 'func' && !exported.has(e.index)) exported.set(e.index, e.name);
  const needle = match ? String(match).toLowerCase() : null;
  const hits = [];
  for (let i = 0; i < idx.total; i++) if (!needle || idx.funcName(i).toLowerCase().includes(needle)) hits.push(i);
  const p = page(hits, offset, limit);
  return {
    total: p.total, offset, shown: p.shown, truncated: p.truncated,
    functions: p.items.map(i => {
      const body = i < idx.imported ? null : mod.bodies[i - idx.imported];
      const item = { index: i, name: idx.funcName(i), signature: sigText(idx.funcType(i)) };
      if (!body) return { ...item, imported: true, offset: mod.importedFuncs[i].offset };
      return { ...item, bodySize: body.size, locals: body.locals, offset: body.offset, exported: exported.has(i) ? cap(exported.get(i), 160) : undefined, error: body.error ?? undefined };
    }),
    next: 'Call re_wasm with action "disassemble" and function set to an index or name from this list.',
  };
}

function callGraph(mod, idx, buf, target) {
  const callSites = new Uint32Array(idx.total), callerCount = new Uint32Array(idx.total);
  const indirect = new Map();
  const targetCallers = new Map();
  let targetCallees = null, direct = 0, edges = 0, indirectSites = 0, undecoded = 0;
  const ins = {};
  for (let b = 0; b < mod.bodies.length; b++) {
    const body = mod.bodies[b];
    const caller = idx.imported + b;
    if (body.error) { undecoded++; continue; }
    const seen = new Map();
    const r = new Reader(buf, body.codeStart, body.end);
    try {
      while (r.left > 0) {
        decodeInstr(r, ins, null);
        if (ins.op === 0x10 || ins.op === 0x12) { direct++; if (ins.arg < idx.total) seen.set(ins.arg, (seen.get(ins.arg) ?? 0) + 1); }
        else if (ins.op === 0x11 || ins.op === 0x13) { indirectSites++; indirect.set(ins.arg, (indirect.get(ins.arg) ?? 0) + 1); }
      }
    } catch (e) { if (!(e instanceof Bad)) throw e; undecoded++; }
    for (const [callee, n] of seen) { callSites[callee] += n; callerCount[callee]++; edges++; if (callee === target) targetCallers.set(caller, n); }
    if (caller === target) targetCallees = seen;
  }
  return { callSites, callerCount, indirect, targetCallers, targetCallees, direct, edges, indirectSites, undecoded };
}

function callsAnswer(mod, idx, buf, { func, match, limit, offset }) {
  const g = callGraph(mod, idx, buf, func ?? -1);
  const out = { counts: { directCallSites: g.direct, uniqueEdges: g.edges, indirectCallSites: g.indirectSites, functionsNotDecoded: g.undecoded || undefined } };
  if (func !== null && func !== undefined) {
    const callers = [...g.targetCallers].sort((a, b) => b[1] - a[1]);
    const callees = [...(g.targetCallees ?? [])].sort((a, b) => b[1] - a[1]);
    const pc = page(callers, offset, limit), pe = page(callees, offset, limit);
    out.function = { index: func, name: idx.funcName(func), signature: sigText(idx.funcType(func)), inTable: mod.elementFuncs.has(func) || undefined };
    out.callers = { total: pc.total, offset, shown: pc.shown, truncated: pc.truncated, items: pc.items.map(([i, n]) => ({ index: i, name: idx.funcName(i), calls: n })) };
    out.callees = { total: pe.total, offset, shown: pe.shown, truncated: pe.truncated, items: pe.items.map(([i, n]) => ({ index: i, name: idx.funcName(i), calls: n })) };
    out.next = 'Call re_wasm with action "disassemble" on a caller to see how this function is used.';
    return out;
  }
  const needle = match ? String(match).toLowerCase() : null;
  const keep = i => !needle || idx.funcName(i).toLowerCase().includes(needle);
  const called = [];
  for (let i = 0; i < idx.total; i++) if (g.callSites[i] && keep(i)) called.push(i);
  called.sort((a, b) => g.callSites[b] - g.callSites[a] || a - b);
  const pm = page(called, offset, limit);
  out.mostCalled = { total: pm.total, offset, shown: pm.shown, truncated: pm.truncated, items: pm.items.map(i => ({ index: i, name: idx.funcName(i), callSites: g.callSites[i], callers: g.callerCount[i], imported: i < idx.imported || undefined })) };
  const exported = new Set(mod.exports.filter(e => e.kind === 'func').map(e => e.index));
  const never = [];
  for (let i = idx.imported; i < idx.total; i++) if (!g.callSites[i] && !exported.has(i) && i !== mod.start && !mod.elementFuncs.has(i) && keep(i)) never.push(i);
  const pn = page(never, offset, limit);
  out.neverCalled = {
    total: pn.total, offset, shown: pn.shown, truncated: pn.truncated,
    note: 'No direct call, not exported, not the start function and not in a table (table functions can be reached by call_indirect and are left out).',
    items: pn.items.map(i => ({ index: i, name: idx.funcName(i), bodySize: mod.bodies[i - idx.imported].size })),
  };
  out.indirectByType = [...g.indirect].sort((a, b) => b[1] - a[1]).slice(0, Math.min(limit, 20)).map(([type, n]) => ({ type, signature: sigText(mod.types[type]), callSites: n }));
  out.next = 'Call re_wasm with action "calls" and function set to an index or name to list its callers and callees.';
  return out;
}

function dataAnswer(mod, buf, { match, limit, offset }) {
  const totalBytes = mod.data.reduce((s, d) => s + d.size, 0);
  const text = s => {
    const t = buf.toString('latin1', s.offset, s.offset + Math.min(s.length, TEXT_CAP));
    return redact(s.length > TEXT_CAP ? `${t}…(+${s.length - TEXT_CAP} chars)` : t);
  };
  if (match) {
    const needle = String(match).toLowerCase();
    const hits = [];
    let total = 0;
    for (const seg of mod.data) {
      for (const s of asciiStrings(buf, seg.dataOffset, seg.dataOffset + seg.size)) {
        if (!buf.toString('latin1', s.offset, s.offset + s.length).toLowerCase().includes(needle)) continue;
        if (total >= offset && hits.length < limit) hits.push({ segment: seg.index, offset: s.offset, address: typeof seg.address === 'number' ? seg.address + (s.offset - seg.dataOffset) : undefined, length: s.length, text: text(s) });
        total++;
      }
    }
    return { segments: mod.data.length, dataBytes: totalBytes, match: String(match), strings: { total, offset, shown: hits.length, truncated: offset + hits.length < total || undefined, items: hits }, next: 'Search the code for an address with re_wasm action "disassemble"; i32.const values that point at strings are annotated.' };
  }
  const p = page(mod.data, offset, limit);
  return {
    segments: { total: p.total, offset, shown: p.shown, truncated: p.truncated, dataBytes: totalBytes },
    items: p.items.map(seg => {
      const strings = [];
      let count = 0;
      for (const s of asciiStrings(buf, seg.dataOffset, seg.dataOffset + seg.size)) { if (strings.length < 5) strings.push({ offset: s.offset, text: text(s) }); count++; }
      return { index: seg.index, mode: seg.mode, memory: seg.memory, at: seg.at, address: seg.address ?? undefined, size: seg.size, offset: seg.dataOffset, stringCount: count, strings };
    }),
    next: 'Call re_wasm with action "data" and match to search the strings of every segment.',
  };
}

async function writeListing(mod, idx, buf, root, func) {
  const name = func === null ? 'module.wat' : `func-${func}.wat`;
  const dest = safeJoin(root, name);
  await fs.mkdir(root, { recursive: true });
  const fh = await fs.open(dest, 'w');
  let bytes = 0, functions = 0, stopped;
  try {
    const put = async text => { bytes += Buffer.byteLength(text); await fh.write(text); };
    await put(`;; .wat-like listing written by re_wasm (not guaranteed to reassemble). Left column: file offset (hex).\n`);
    if (func !== null) { await put(`${listFunction(mod, idx, buf, func).lines.join('\n')}\n`); functions = 1; }
    else {
      await put(`(module${mod.names.module ? ` ;; ${mod.names.module}` : ''}\n`);
      const head = [];
      mod.types.forEach((t, i) => head.push(`  ;; type ${i}: ${sigText(t)}`));
      for (const imp of mod.imports) head.push(`  ;; import ${JSON.stringify(cap(imp.module, 120))} ${JSON.stringify(cap(imp.name, 120))} ${imp.kind}${imp.kind === 'func' ? ` (;${imp.index};) type ${imp.type}` : ''}`);
      for (const e of mod.exports) head.push(`  ;; export ${JSON.stringify(cap(e.name, 160))} ${e.kind} ${e.index}`);
      mod.globals.forEach((g, i) => head.push(`  ;; global ${i}: ${g.mutable ? 'mut ' : ''}${g.type} = ${g.init}`));
      for (const d of mod.data) head.push(`  ;; data ${d.index}: ${d.mode}${d.at ? ` at (${d.at})` : ''}, ${d.size} bytes, file offset ${d.dataOffset}`);
      await put(`${head.join('\n')}\n`);
      for (let i = idx.imported; i < idx.total; i++) {
        if (bytes > MAX_LISTING_BYTES) { stopped = `listing stopped at function ${i}: over ${MAX_LISTING_BYTES / MiB} MiB of text`; break; }
        await put(`${listFunction(mod, idx, buf, i).lines.join('\n')}\n`);
        functions++;
      }
      await put(')\n');
    }
  } finally { await fh.close(); }
  return { path: dest, bytes, functions, stopped };
}

function intArg(value, name, fallback, min, max) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min) throw new RPError('INVALID_ARGUMENT', `${name} must be a whole number of at least ${min}.`);
  return Math.min(n, max);
}

const ACTIONS = ['summary', 'functions', 'disassemble', 'calls', 'data'];

/** re_wasm: read a WebAssembly module. See the tool spec for the actions. */
export async function wasmTool({ file, action = 'summary', function: wanted, match, limit, offset, out } = {}) {
  if (!file) throw new RPError('INVALID_ARGUMENT', 'file is required: the path of a .wasm module.');
  if (!ACTIONS.includes(action)) throw new RPError('INVALID_ARGUMENT', `action must be one of: ${ACTIONS.join(', ')}.`);
  const max = intArg(limit, 'limit', action === 'disassemble' ? 200 : 50, 1, action === 'disassemble' ? 5000 : 1000);
  const skip = intArg(offset, 'offset', 0, 0, Number.MAX_SAFE_INTEGER);
  const { abs, size } = await requireFile(file);
  const head = await readAt(abs, 0, 8);
  if (head.length < 8 || head.readUInt32LE(0) !== 0x6d736100) throw new RPError('BAD_FORMAT', 'Not a WebAssembly binary: the file does not start with "\\0asm". For .wat text or other binaries use re_probe or re_binary.');
  if (size > MAX_WHOLE) throw new RPError('TOO_LARGE', 'WebAssembly files over 512 MiB are not read.');
  const buf = await fs.readFile(abs);
  const mod = readModule(buf);
  const idx = indexModule(mod);
  const base = { file: abs, size, kind: 'wasm', version: 1, action };
  const warnings = mod.warnings.slice(0, 20);
  const func = action === 'disassemble' || action === 'calls' ? resolveFunction(mod, idx, wanted) : null;
  let answer;
  if (action === 'summary') answer = summary(mod, idx, max);
  else if (action === 'functions') answer = functionsList(mod, idx, { match, limit: max, offset: skip });
  else if (action === 'calls') answer = callsAnswer(mod, idx, buf, { func, match, limit: max, offset: skip });
  else if (action === 'data') answer = dataAnswer(mod, buf, { match, limit: max, offset: skip });
  else if (func === null && !out) throw new RPError('INVALID_ARGUMENT', 'disassemble needs function (an index or a name), or out to write the whole module listing. Use action "functions" to find one.');
  else if (func === null) answer = { next: 'Read the written listing, or call re_wasm with action "disassemble" and function for one function.' };
  else {
    const listed = listFunction(mod, idx, buf, func);
    const p = page(listed.lines, skip, max);
    answer = {
      function: { index: func, name: idx.funcName(func), signature: sigText(idx.funcType(func)), imported: func < idx.imported || undefined, offset: func < idx.imported ? mod.importedFuncs[func].offset : mod.bodies[func - idx.imported].offset, bodySize: func < idx.imported ? undefined : mod.bodies[func - idx.imported].size },
      instructions: listed.instructions, totalLines: p.total, offset: skip, shown: p.shown, truncated: p.truncated,
      listing: p.items.join('\n'),
      next: p.truncated ? `More lines: call again with offset ${skip + p.shown}, or pass out to write the full listing.` : 'Call re_wasm with action "calls" and this function to see who calls it.',
    };
    if (listed.error) warnings.unshift(`function ${func}: ${listed.error}`);
  }
  if (out) {
    const root = typeof out === 'string' && out.trim() ? path.resolve(out) : await workspaceDir('wasm', extractionName(abs, sha256(`${abs}:${size}`)));
    const written = await writeListing(mod, idx, buf, root, action === 'disassemble' || action === 'calls' ? func : null);
    if (written.stopped) warnings.push(written.stopped);
    answer.written = { path: written.path, bytes: written.bytes, functions: written.functions };
  }
  const { next, ...rest } = answer;
  return { ...base, ...rest, warnings: warnings.length ? warnings : undefined, next };
}
