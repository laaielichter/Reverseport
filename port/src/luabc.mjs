// Compiled Lua, read without running it: PUC Lua 5.1, 5.2, 5.3 and 5.4 chunks (luac / string.dump) and LuaJIT
// bytecode. Gives the function prototype tree, constants, names, the globals a script reads and writes, and an
// opcode listing for all of them. The header's own sizes and byte order are honoured. Lua 5.1 chunks from
// OpenWrt's compiler (LNUM patch, 32-bit integer constants) and from TP-Link's (the same, opcodes renumbered) read too.
import fs from 'node:fs/promises';
import path from 'node:path';
import { RPError, requireFile, readAt, MiB, fingerprint, compileMatcher } from './util.mjs';
import { safeJoin } from './workspace.mjs';

const MAX_WHOLE = 512 * MiB;
const MAX_DEPTH = 200;        // Lua itself refuses deeper nesting of functions
const MAX_FUNCTIONS = 200000;
const TEXT_CAP = 300;

// ------------------------------------------------------------------------------------------------ small helpers
const clampLimit = (v, dflt = 50, max = 2000) => { const n = Number(v); return Number.isFinite(n) && v !== null && v !== undefined ? Math.max(1, Math.min(max, Math.floor(n))) : dflt; };
const clampOffset = v => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0; };
function page(list, offset, limit) {
  const items = list.slice(offset, offset + limit);
  return { total: list.length, offset, shown: items.length, truncated: offset + items.length < list.length, items };
}
const SECRET = /AKIA[0-9A-Z]{16}|gh[pousr]_[A-Za-z0-9]{30,}|sk-[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{35}|-----BEGIN [A-Z ]*PRIVATE KEY-----|eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/;
/** Text from the target is data: cut long strings, and show secrets as first 4 chars + length + a per-run id. */
function showText(s) {
  if (SECRET.test(s)) return `[redacted secret: ${s.slice(0, 4)}… ${s.length} chars, id ${fingerprint(Buffer.from(s))}]`;
  return s.length > TEXT_CAP ? `${s.slice(0, TEXT_CAP)}… (+${s.length - TEXT_CAP} chars)` : s;
}
/** Lua strings are bytes: show UTF-8 when it is valid, Latin-1 otherwise. */
const luaText = b => { const s = b.toString('utf8'); return s.includes('�') ? b.toString('latin1') : s; };

class Bad extends Error {}

class Reader {
  constructor(buf, pos = 0, little = true) { this.buf = buf; this.pos = pos; this.little = little; }
  need(n) { if (!(n >= 0) || this.pos + n > this.buf.length) throw new Bad(`data ends early at offset ${this.pos} (need ${n} more bytes)`); }
  u8() { this.need(1); return this.buf[this.pos++]; }
  bytes(n) { this.need(n); this.pos += n; return this.buf.subarray(this.pos - n, this.pos); }
  u16() { this.need(2); const at = this.pos; this.pos += 2; return this.little ? this.buf.readUInt16LE(at) : this.buf.readUInt16BE(at); }
  /** Unsigned or signed integer of 4 or 8 bytes in the chunk's byte order. */
  int(size, signed = false) {
    this.need(size);
    const at = this.pos; this.pos += size;
    if (size === 4) return signed ? (this.little ? this.buf.readInt32LE(at) : this.buf.readInt32BE(at)) : (this.little ? this.buf.readUInt32LE(at) : this.buf.readUInt32BE(at));
    const v = signed ? (this.little ? this.buf.readBigInt64LE(at) : this.buf.readBigInt64BE(at)) : (this.little ? this.buf.readBigUInt64LE(at) : this.buf.readBigUInt64BE(at));
    return v >= -9007199254740991n && v <= 9007199254740991n ? Number(v) : v;
  }
  float(size) { this.need(size); const at = this.pos; this.pos += size; return size === 4 ? (this.little ? this.buf.readFloatLE(at) : this.buf.readFloatBE(at)) : (this.little ? this.buf.readDoubleLE(at) : this.buf.readDoubleBE(at)); }
  /** A count of items that each take at least `unit` bytes: refuse counts the rest of the file cannot hold. */
  count(n, unit = 1) { if (typeof n !== 'number' || n < 0 || n * unit > this.buf.length - this.pos) throw new Bad(`implausible count ${n} at offset ${this.pos}`); return n; }
}

// ------------------------------------------------------------------------------------------------ opcode tables
// Each entry: name, operand list, and which operands index the constant table (K) or are register-or-constant (RK).
const op = (name, args = '', k = null) => ({ name, args: args ? args.split(' ') : [], k });
const RKBC = { B: 'RK', C: 'RK' };
const ARITH51 = ['ADD', 'SUB', 'MUL', 'DIV', 'MOD', 'POW'].map(n => op(n, 'A B C', RKBC));
// Lua 5.1 (lopcodes.h, 38 opcodes).
const OPS51 = [
  op('MOVE', 'A B'), op('LOADK', 'A Bx', { Bx: 'K' }), op('LOADBOOL', 'A B C'), op('LOADNIL', 'A B'), op('GETUPVAL', 'A B'), op('GETGLOBAL', 'A Bx', { Bx: 'K' }),
  op('GETTABLE', 'A B C', { C: 'RK' }), op('SETGLOBAL', 'A Bx', { Bx: 'K' }), op('SETUPVAL', 'A B'), op('SETTABLE', 'A B C', RKBC), op('NEWTABLE', 'A B C'), op('SELF', 'A B C', { C: 'RK' }),
  ...ARITH51, op('UNM', 'A B'), op('NOT', 'A B'), op('LEN', 'A B'), op('CONCAT', 'A B C'), op('JMP', 'sBx'), op('EQ', 'A B C', RKBC), op('LT', 'A B C', RKBC), op('LE', 'A B C', RKBC),
  op('TEST', 'A C'), op('TESTSET', 'A B C'), op('CALL', 'A B C'), op('TAILCALL', 'A B C'), op('RETURN', 'A B'), op('FORLOOP', 'A sBx'), op('FORPREP', 'A sBx'), op('TFORLOOP', 'A C'),
  op('SETLIST', 'A B C'), op('CLOSE', 'A'), op('CLOSURE', 'A Bx', { Bx: 'P' }), op('VARARG', 'A B'),
];
const TAIL52 = [
  op('JMP', 'A sBx'), op('EQ', 'A B C', RKBC), op('LT', 'A B C', RKBC), op('LE', 'A B C', RKBC), op('TEST', 'A C'), op('TESTSET', 'A B C'), op('CALL', 'A B C'), op('TAILCALL', 'A B C'), op('RETURN', 'A B'),
  op('FORLOOP', 'A sBx'), op('FORPREP', 'A sBx'), op('TFORCALL', 'A C'), op('TFORLOOP', 'A sBx'), op('SETLIST', 'A B C'), op('CLOSURE', 'A Bx', { Bx: 'P' }), op('VARARG', 'A B'), op('EXTRAARG', 'Ax'),
];
const HEAD52 = [
  op('MOVE', 'A B'), op('LOADK', 'A Bx', { Bx: 'K' }), op('LOADKX', 'A'), op('LOADBOOL', 'A B C'), op('LOADNIL', 'A B'), op('GETUPVAL', 'A B'), op('GETTABUP', 'A B C', { C: 'RK' }), op('GETTABLE', 'A B C', { C: 'RK' }),
  op('SETTABUP', 'A B C', RKBC), op('SETUPVAL', 'A B'), op('SETTABLE', 'A B C', RKBC), op('NEWTABLE', 'A B C'), op('SELF', 'A B C', { C: 'RK' }),
];
// Lua 5.2 (40 opcodes): LOADKX, GETTABUP/SETTABUP replace the global opcodes, TFORCALL, EXTRAARG; CLOSE is gone.
const OPS52 = [...HEAD52, ...ARITH51, op('UNM', 'A B'), op('NOT', 'A B'), op('LEN', 'A B'), op('CONCAT', 'A B C'), ...TAIL52];
// Lua 5.3 (47 opcodes): integer division and bitwise operators; the arithmetic order changed.
const OPS53 = [...HEAD52, ...['ADD', 'SUB', 'MUL', 'MOD', 'POW', 'DIV', 'IDIV', 'BAND', 'BOR', 'BXOR', 'SHL', 'SHR'].map(n => op(n, 'A B C', RKBC)),
  op('UNM', 'A B'), op('BNOT', 'A B'), op('NOT', 'A B'), op('LEN', 'A B'), op('CONCAT', 'A B C'), ...TAIL52];
// Lua 5.4 (83 opcodes). K operands index the constant table directly; RK means "constant when the k bit is set".
const OPS54 = [
  op('MOVE', 'A B'), op('LOADI', 'A sBx'), op('LOADF', 'A sBx'), op('LOADK', 'A Bx', { Bx: 'K' }), op('LOADKX', 'A'), op('LOADFALSE', 'A'), op('LFALSESKIP', 'A'), op('LOADTRUE', 'A'), op('LOADNIL', 'A B'),
  op('GETUPVAL', 'A B'), op('SETUPVAL', 'A B'), op('GETTABUP', 'A B C', { C: 'K' }), op('GETTABLE', 'A B C'), op('GETI', 'A B C'), op('GETFIELD', 'A B C', { C: 'K' }),
  op('SETTABUP', 'A B C k', { B: 'K', C: 'RK' }), op('SETTABLE', 'A B C k', { C: 'RK' }), op('SETI', 'A B C k', { C: 'RK' }), op('SETFIELD', 'A B C k', { B: 'K', C: 'RK' }), op('NEWTABLE', 'A B C k'), op('SELF', 'A B C k', { C: 'RK' }),
  op('ADDI', 'A B sC'), ...['ADDK', 'SUBK', 'MULK', 'MODK', 'POWK', 'DIVK', 'IDIVK', 'BANDK', 'BORK', 'BXORK'].map(n => op(n, 'A B C', { C: 'K' })), op('SHRI', 'A B sC'), op('SHLI', 'A B sC'),
  ...['ADD', 'SUB', 'MUL', 'MOD', 'POW', 'DIV', 'IDIV', 'BAND', 'BOR', 'BXOR', 'SHL', 'SHR'].map(n => op(n, 'A B C')), op('MMBIN', 'A B C'), op('MMBINI', 'A sB C k'), op('MMBINK', 'A B C k', { B: 'K' }),
  op('UNM', 'A B'), op('BNOT', 'A B'), op('NOT', 'A B'), op('LEN', 'A B'), op('CONCAT', 'A B'), op('CLOSE', 'A'), op('TBC', 'A'), op('JMP', 'sJ'), op('EQ', 'A B k'), op('LT', 'A B k'), op('LE', 'A B k'),
  op('EQK', 'A B k', { B: 'K' }), op('EQI', 'A sB k'), op('LTI', 'A sB k'), op('LEI', 'A sB k'), op('GTI', 'A sB k'), op('GEI', 'A sB k'), op('TEST', 'A k'), op('TESTSET', 'A B k'),
  op('CALL', 'A B C'), op('TAILCALL', 'A B C k'), op('RETURN', 'A B C k'), op('RETURN0'), op('RETURN1', 'A'), op('FORLOOP', 'A Bx'), op('FORPREP', 'A Bx'), op('TFORPREP', 'A Bx'), op('TFORCALL', 'A C'), op('TFORLOOP', 'A Bx'),
  op('SETLIST', 'A B C k'), op('CLOSURE', 'A Bx', { Bx: 'P' }), op('VARARG', 'A C'), op('VARARGPREP', 'A'), op('EXTRAARG', 'Ax'),
];
// TP-Link's Lua 5.1 for Archer routers keeps every instruction but numbers 37 of the 38 differently (only VARARG stays):
// enum OpCode in ibase/lua/src/src/lopcodes.h of the GPL source TP-Link publishes, for example for the Archer AX55 V1.
const OPS51_TPLINK = `GETTABLE GETGLOBAL SETGLOBAL SETUPVAL SETTABLE NEWTABLE SELF LOADNIL LOADK LOADBOOL GETUPVAL LT LE EQ DIV MUL SUB ADD MOD POW
  UNM NOT LEN CONCAT JMP TEST TESTSET MOVE FORLOOP FORPREP TFORLOOP SETLIST CLOSE CLOSURE CALL RETURN TAILCALL VARARG`.split(/\s+/).map(name => OPS51.find(o => o.name === name));
// LuaJIT (lj_bc.h), keyed by the version byte of the dump. Each group lists its operands: a register
// (lower case), a number (upper case); `str`, `num`, `tab`, `cdata` and `func` index the constants, `pri` is nil/false/true, `jump` is relative.
// The function header opcodes (FUNCF …) at the end of the real tables are left out, because a dump never holds them.
const LJ_OPERANDS = { a: ['A', 'R'], b: ['B', 'R'], c: ['C', 'R'], d: ['D', 'R'], str: ['D', 'KGC'], num: ['D', 'KN'], tab: ['D', 'KGC'], cdata: ['D', 'KGC'], func: ['D', 'P'], pri: ['D', 'PRI'], uv: ['D', 'UV'], jump: ['sD', 'JUMP'], lits: ['sD', null], Cstr: ['C', 'KGC'], Cnum: ['C', 'KN'], Auv: ['A', 'UV'], base: ['D', 'BASE'] };
const ljOps = text => text.trim().split('\n').flatMap(row => {
  const [names, operands = ''] = row.split(':').map(x => x.trim()), k = {};
  const args = operands.split(' ').filter(Boolean).map(o => { const [field, kind] = LJ_OPERANDS[o] ?? [o, null]; if (kind) k[field] = kind; return field; });
  return names.split(/\s+/).map(name => op(name, args.join(' '), k));
});
const ljTable = v21 => ljOps(`
  ISLT ISGE ISLE ISGT ISEQV ISNEV: a d
  ISEQS ISNES: a str
  ISEQN ISNEN: a num
  ISEQP ISNEP: a pri
  ISTC ISFC: a d
  IST ISF: d${v21 ? '\n  ISTYPE ISNUM: a D' : ''}
  MOV NOT UNM LEN: a d
  ADDVN SUBVN MULVN DIVVN MODVN ADDNV SUBNV MULNV DIVNV MODNV: a b Cnum
  ADDVV SUBVV MULVV DIVVV MODVV POW CAT: a b c
  KSTR: a str
  KCDATA: a cdata
  KSHORT: a lits
  KNUM: a num
  KPRI: a pri
  KNIL: a d
  UGET: a uv
  USETV: Auv d
  USETS: Auv str
  USETN: Auv num
  USETP: Auv pri
  UCLO: A jump
  FNEW: a func
  TNEW: a D
  TDUP: a tab
  GGET GSET: a str
  TGETV: a b c
  TGETS: a b Cstr
  TGETB: a b C${v21 ? '\n  TGETR: a b c' : ''}
  TSETV: a b c
  TSETS: a b Cstr
  TSETB: a b C
  TSETM: a base${v21 ? '\n  TSETR: a b c' : ''}
  CALLM CALL: a B C
  CALLMT CALLT: a D
  ITERC ITERN VARG: a B C
  ISNEXT: a jump
  RETM RET RET0 RET1: A D
  FORI JFORI FORL IFORL: a jump
  JFORL: a D
  ITERL IITERL: a jump
  JITERL: a D
  LOOP ILOOP: A jump
  JLOOP: A D
  JMP: A jump${v21 ? '\n  BNOT: a d\n  BAND BOR BXOR BSHL BSHR BSAR: a b c' : ''}`);
const OPS = { 0x51: OPS51, 0x52: OPS52, 0x53: OPS53, 0x54: OPS54 }, OPS_LUAJIT = { 1: ljTable(false), 2: ljTable(true) };

/** Split one 32-bit instruction into its fields. */
function fields(word, version) {
  if (version === 1 || version === 2) {
    // LuaJIT: opcode 8 bits, A 8, C 8, B 8; D 16 bits over C and B (sD = D - 32768 for jumps, two's complement for KSHORT)
    const D = word >>> 16;
    return { op: word & 0xff, A: (word >>> 8) & 0xff, B: word >>> 24, C: D & 0xff, D };
  }
  if (version === 0x54) {
    // 5.4: opcode 7 bits, A 8, k 1, B 8, C 8; Bx 17 bits (sBx = Bx - 65535); Ax and sJ 25 bits (sJ = value - 16777215); sB/sC = value - 127
    const B = (word >>> 16) & 0xff, C = (word >>> 24) & 0xff, Bx = word >>> 15, Ax = word >>> 7;
    return { op: word & 0x7f, A: (word >>> 7) & 0xff, k: (word >>> 15) & 1, B, C, Bx, sBx: Bx - 65535, Ax, sJ: Ax - 16777215, sB: B - 127, sC: C - 127 };
  }
  // 5.1–5.3: opcode 6 bits, A 8, C 9, B 9; Bx 18 bits (sBx = Bx - 131071); Ax 26 bits
  const Bx = word >>> 14;
  return { op: word & 0x3f, A: (word >>> 6) & 0xff, C: (word >>> 14) & 0x1ff, B: (word >>> 23) & 0x1ff, Bx, sBx: Bx - 131071, Ax: word >>> 6 };
}

const showNumber = n => (Object.is(n, -0) ? '-0' : String(n));
function showConstant(c, fn) {
  if (!c) return '?';
  if (c.type === 'string') return JSON.stringify(showText(c.value));
  if (c.type === 'nil') return 'nil';
  if (c.type === 'table') return `table (${c.value.array} array slots, ${c.value.hash} keys)`;
  if (c.type === 'function') return `function ${fn.path}/${c.child}`;
  if (c.type === 'int64' || c.type === 'uint64') return `${c.value}${c.type === 'int64' ? 'LL' : 'ULL'}`;
  if (c.type === 'complex') { const [re, im] = c.value; return `${showNumber(re)}${im < 0 || Object.is(im, -0) ? '-' : '+'}${Math.abs(im)}i`; }
  return showNumber(c.value);
}

/** A function's instructions. Lua 5.1 SETLIST with C = 0 keeps its batch number in the next word, which is not an instruction. */
function* instructionsOf(fn, { version, ops: table }) {
  for (let pc = 0; pc < fn.code.length; pc++) {
    const f = fields(fn.code[pc], version), spec = table[f.op], item = { pc, word: fn.code[pc], f, spec };
    if (version === 0x51 && spec?.name === 'SETLIST' && f.C === 0) item.batch = fn.code[++pc];
    yield item;
  }
}

const LJ_TYPES = { KSTR: 'string', ISEQS: 'string', ISNES: 'string', USETS: 'string', GGET: 'string', GSET: 'string', TGETS: 'string', TSETS: 'string', TDUP: 'table', FNEW: 'function' };
const LJ_ENDS = new Set(['RET', 'RET0', 'RET1', 'RETM', 'CALLT', 'CALLMT']);
// Written only into code in memory, by the JIT compiler or for LuaJIT's own library.
const LJ_NOT_IN_FILES = new Set(['ISTYPE', 'ISNUM', 'TGETR', 'TSETR', 'JFORI', 'IFORL', 'JFORL', 'IITERL', 'JITERL', 'ILOOP', 'JLOOP']);
const LJ_BIT_OPS = new Set(['BNOT', 'BAND', 'BOR', 'BXOR', 'BSHL', 'BSHR', 'BSAR']);
// Constants with a type tag come first in the file and are numbered backwards by the code; numbers follow, forwards.
const ljConstant = (fn, kind, v) => (kind === 'KN' ? fn.constants[fn.gcConstants + v] : v < fn.gcConstants ? fn.constants[fn.gcConstants - 1 - v] : undefined);
/** Does the compiler say that nothing assigns this upvalue? Its reference has bit 15 for a local of the parent, 14 for never assigned. */
function isReadOnly(fn, index) {
  if (!fn) return false;
  const known = (fn.readOnly ??= []), ref = fn.upvalueRefs[index];
  return (known[index] ??= ref & 0x8000 ? (ref & 0x4000) !== 0 : isReadOnly(fn.parent, ref));
}
/** Is this jump allowed? Loop ends go back, loop starts go forward, and each start finds the end it belongs to. */
function jumpFits(name, pc, target, nameAt) {
  switch (name) {
    case 'FORL': case 'ITERL': return target <= pc;
    case 'FORI': return target > pc && nameAt(target - 1) === 'FORL';
    case 'ISNEXT': return target > pc && /^ITER[CN]$/.test(nameAt(target));
    case 'LOOP': return target >= pc;               // `goto` can make a loop that starts and ends here
    default: return true;
  }
}
/**
 * Do these functions make sense with LuaJIT's opcode numbers? Many games ship a LuaJIT with shuffled numbers, and nothing
 * in the header says so. This checks what LuaJIT's compiler guarantees: how a function ends, that registers, upvalues and
 * jump targets exist, the type of each constant, and which instructions stand together. An order that only swaps opcodes
 * with the same operands (GGET and GSET, say) still passes.
 */
function fitsLuaJit(functions, ops, { bitOperators }) {
  const fits = (fn, word, pc) => {
    const f = fields(word, 2), spec = ops[f.op], nameAt = at => ops[fn.code[at] & 0xff]?.name;
    if (!spec || LJ_NOT_IN_FILES.has(spec.name) || (LJ_BIT_OPS.has(spec.name) && !bitOperators)) return false;
    for (const arg of spec.args) {
      const kind = spec.k[arg], v = arg === 'sD' ? f.D : f[arg];
      if (kind === 'R' && v >= fn.maxStack) return false;
      if (kind === 'UV' && (v >= fn.upvalueCount || (arg === 'A' && isReadOnly(fn, v)))) return false;
      if (kind === 'PRI' && v > 2) return false;
      if (kind === 'KGC' || kind === 'KN' || kind === 'P' || kind === 'BASE') {
        const c = ljConstant(fn, kind === 'BASE' ? 'KN' : kind, v);
        if (!c || (LJ_TYPES[spec.name] && c.type !== LJ_TYPES[spec.name])) return false;
        if (spec.name === 'KCDATA' && !['int64', 'uint64', 'complex'].includes(c.type)) return false;
      }
      if (kind === 'JUMP') {
        const target = pc + 1 + v - 0x8000;
        if (target < 0 || target >= fn.code.length || !jumpFits(spec.name, pc, target, nameAt)) return false;
      }
    }
    if (spec.name === 'RET0' || spec.name === 'RET1' || spec.name === 'RET') return spec.name === 'RET' ? f.D > 2 : f.D === (spec.name === 'RET0' ? 1 : 2);
    if (spec.name === 'VARG') return fn.isVararg;
    if (/^ITER[CN]$/.test(spec.name)) return nameAt(pc + 1) === 'ITERL';
    return !/^IS(?!NEXT)/.test(spec.name) || nameAt(pc + 1) === 'JMP';
  };
  return functions.every(fn => LJ_ENDS.has(ops[fn.code[fn.code.length - 1] & 0xff]?.name) && fn.code.every((word, pc) => fits(fn, word, pc)));
}
/** What a constant is called in the listing: KGC with a type tag, KN for plain numbers, each numbered as the operands do. */
const ljLabel = (fn, i) => (i < fn.gcConstants ? `KGC${fn.gcConstants - 1 - i}` : `KN${i - fn.gcConstants}`);
const NO_LUAJIT_LISTING = 'Opcode listing is not available for this file: its instructions do not make sense with the standard LuaJIT opcode numbers, so names would be guesses. The game probably ships a LuaJIT with changed numbers, or the file is damaged. Prototypes, constants and names are complete.';

/** LuaJIT operands in the order `luajit -bl` prints them, with constants, upvalue names and jump targets filled in. */
function luaJitOperands(fn, pc, f, spec) {
  const notes = [];
  const args = spec.args.map(arg => {
    const kind = spec.k[arg], v = arg === 'sD' ? (kind === 'JUMP' ? f.D - 0x8000 : (f.D << 16) >> 16) : f[arg];
    if (kind === 'JUMP') notes.push(`to ${pc + 1 + v}`);
    else if (kind === 'PRI') notes.push(['nil', 'false', 'true'][v]);
    else if (kind === 'UV') { const name = fn.upvalues[v]?.name; if (name) notes.push(showText(name)); }
    else if (kind === 'BASE') { const n = ljConstant(fn, 'KN', v).value; if (n >= 2 ** 52) notes.push(`from index ${n - 2 ** 52}`); } // 2^52 + the first index; some 2.0 builds write another number
    else if (kind && kind !== 'R') notes.push(showConstant(ljConstant(fn, kind === 'P' ? 'KGC' : kind, v), fn));
    return v;
  });
  return { args: args.join(' '), ...(notes.length ? { comment: notes.join(' ; ') } : {}) };
}

function disassembleFunction(fn, chunk) {
  const { version } = chunk, lines = linesOf(fn, version);
  return Array.from(instructionsOf(fn, chunk), ({ pc, word, f, spec, batch }) => {
    const row = { pc, ...(lines ? { line: lines[pc] } : {}), offset: fn.codeOffset + pc * 4 };
    if (!spec) return { ...row, op: `OP_${f.op}`, raw: word, note: 'opcode number outside the table for this version' };
    if (chunk.family === 'luajit') return { ...row, op: spec.name, ...luaJitOperands(fn, pc, f, spec) };
    const notes = [];
    for (const [arg, kind] of Object.entries(spec.k ?? {})) {
      const v = f[arg];
      if (kind === 'P') notes.push(`function ${fn.path}/${v}`);
      else if (kind === 'K') notes.push(showConstant(fn.constants[v]));
      else if (version === 0x54) { if (f.k) notes.push(showConstant(fn.constants[v])); }
      else if (v & 0x100) notes.push(showConstant(fn.constants[v & 0xff])); // RK: bit 8 marks a constant index
    }
    if (batch !== undefined) notes.push(`batch ${batch}, from the next word`);
    // Jumps whose target rule is the same in every version it is printed for: pc + 1 + offset.
    if (spec.name === 'JMP') notes.push(`to ${pc + 1 + (version === 0x54 ? f.sJ : f.sBx)}`);
    else if (version !== 0x54 && spec.args.includes('sBx')) notes.push(`to ${pc + 1 + f.sBx}`);
    return { ...row, op: spec.name, args: spec.args.map(a => f[a]).join(' '), ...(notes.length ? { comment: notes.join(' ; ') } : {}) };
  });
}

/** Source line per instruction, or null when the chunk is stripped. */
function linesOf(fn, version) {
  if (!fn.lineinfo?.length || fn.lineinfo.length !== fn.code.length) return null;
  if (version !== 0x54) return fn.lineinfo;
  // 5.4 stores a signed byte delta per instruction; -128 means "take the line from the absolute table".
  const abs = new Map(fn.abslineinfo.map(e => [e.pc, e.line]));
  let line = fn.lineDefined;
  return fn.lineinfo.map((d, pc) => (line = d === -128 ? abs.get(pc) ?? line : line + d));
}

// Operands that are always registers, and instructions that must be followed by a JMP (Lua 5.1 ldebug.c, symbexec).
const REGISTERS51 = { MOVE: 'B', LOADNIL: 'B', GETTABLE: 'B', SELF: 'B', UNM: 'B', NOT: 'B', LEN: 'B', TESTSET: 'B', CONCAT: 'BC' };
const BEFORE_JMP51 = new Set(['EQ', 'LT', 'LE', 'TEST', 'TESTSET', 'TFORLOOP']);

/** Could Lua 5.1 run these functions with this opcode table? The main checks Lua itself makes when it loads a chunk. */
function fits51(functions, ops) {
  return functions.every(fn => {
    const last = fn.code.length - 1, name = pc => ops[fields(fn.code[pc], 0x51).op]?.name;
    const register = v => v < fn.maxStack, constant = v => v < fn.constants.length, target = v => v >= 0 && v <= last;
    if (last < 0 || name(last) !== 'RETURN') return false;
    for (const { pc, f, spec, batch } of instructionsOf(fn, { version: 0x51, ops })) {
      if (!spec || !register(f.A)) return false;
      if (batch !== undefined && pc + 1 >= last) return false;                    // the batch number cannot be the final RETURN
      if (spec.args.includes('sBx') && !target(pc + 1 + f.sBx)) return false;
      for (const [arg, kind] of Object.entries(spec.k ?? {})) {
        const v = f[arg];
        if (kind === 'P' ? v >= fn.protos.length : kind === 'K' ? !constant(v) : v & 0x100 ? !constant(v & 0xff) : !register(v)) return false;
      }
      for (const arg of REGISTERS51[spec.name] ?? '') if (!register(f[arg])) return false;
      if (BEFORE_JMP51.has(spec.name) && name(pc + 1) !== 'JMP') return false;
      if (/^[GS]ETGLOBAL$/.test(spec.name) && fn.constants[f.Bx].type !== 'string') return false;
      if (/^[GS]ETUPVAL$/.test(spec.name) && f.B >= fn.upvalueCount) return false;
      if (/^FOR/.test(spec.name) && !register(f.A + 3)) return false;
    }
    return true;
  });
}

/** OpenWrt's and TP-Link's compilers write the same header, so only the instructions tell their opcode numbers apart. */
function opcodeOrder51(functions) {
  // RETURN is 30 in one order and 35 in the other, and every function ends in RETURN: a chunk cannot fit both.
  if (fits51(functions, OPS51)) return { ops: OPS51, opcodeOrder: 'standard' };
  if (fits51(functions, OPS51_TPLINK)) return { ops: OPS51_TPLINK, opcodeOrder: 'TP-Link Archer (inferred: the instructions are valid in this order and not in the standard one)' };
  return { ops: null, opcodeOrder: 'unknown', noListing: 'Opcode listing is not available for this file: its instructions are valid neither with the standard Lua 5.1 opcode numbers nor with the TP-Link Archer ones, so names would be guesses. The file is damaged or its compiler uses another numbering. Prototypes, constants and names are complete.' };
}

// ------------------------------------------------------------------------------------------------ PUC chunks
const LUAC_DATA = Buffer.from('\x19\x93\r\n\x1a\n', 'latin1');
const modified = (what, header) => new RPError('BAD_FORMAT', `${what} This looks like a modified Lua VM (games often ship one); the standard layout cannot be decoded safely. Header values: ${JSON.stringify(header)}. Run re_binary on the game executable to look for its Lua version and custom loader.`);

function readPucHeader(buf, start) {
  const r = new Reader(buf, start + 4);
  const version = r.u8(), format = r.u8();
  const h = { version: `5.${version & 0x0f}`, format };
  const sizeCheck = () => {
    if (h.instructionSize !== 4) throw modified(`Instruction size is ${h.instructionSize}, not 4.`, h);
    for (const [name, v] of Object.entries({ intSize: h.intSize, sizetSize: h.sizetSize, integerSize: h.integerSize })) if (v !== undefined && v !== 4 && v !== 8) throw modified(`${name} is ${v}; only 4 and 8 are read.`, h);
    if (h.numberSize !== 4 && h.numberSize !== 8) throw modified(`lua_Number size is ${h.numberSize}; only 4 and 8 are read.`, h);
  };
  if (version === 0x51 || version === 0x52) {
    // endianness (1 = little), sizeof int, size_t, Instruction, lua_Number, then "lua_Number is integral" (0 or 1); 5.2 adds LUAC_TAIL.
    // The LNUM patch OpenWrt applies to 5.1 stores sizeof(lua_Integer) in that last byte instead; numbers stay floating-point.
    const endian = r.u8();
    Object.assign(h, { endianness: endian === 1 ? 'little' : endian === 0 ? 'big' : `unknown (${endian})`, intSize: r.u8(), sizetSize: r.u8(), instructionSize: r.u8(), numberSize: r.u8() });
    const last = r.u8(), lnum = version === 0x51 && last === 4;
    Object.assign(h, { numberIsIntegral: last !== 0 && !lnum, ...(lnum ? { integerSize: last } : {}) });
    if (format !== 0) throw modified(`Format byte is ${format}, not 0 (the official format).`, h);
    if (endian > 1) throw modified('The endianness byte is neither 0 nor 1.', h);
    if (version === 0x51 && last > 1 && !lnum) throw modified(`The last header byte is ${last}; only 0, 1 (the official format) and 4 (the LNUM patch with 32-bit integers, as in OpenWrt) are read.`, h);
    sizeCheck();
    if (version === 0x52 && !r.bytes(6).equals(LUAC_DATA)) throw modified('The 5.2 header tail (19 93 0D 0A 1A 0A) is wrong.', h);
    r.little = endian === 1;
  } else {
    if (format !== 0) throw modified(`Format byte is ${format}, not 0 (the official format).`, { ...h });
    if (!r.bytes(6).equals(LUAC_DATA)) throw new RPError('BAD_FORMAT', 'The LUAC_DATA check bytes (19 93 0D 0A 1A 0A) are wrong: the chunk was damaged (for example by a text-mode transfer) or is not standard Lua.');
    if (version === 0x53) Object.assign(h, { intSize: r.u8(), sizetSize: r.u8() });
    Object.assign(h, { instructionSize: r.u8(), integerSize: r.u8(), numberSize: r.u8() });
    sizeCheck();
    // LUAC_INT 0x5678 as a lua_Integer shows the byte order; LUAC_NUM 370.5 as a lua_Number checks the float format.
    const raw = r.bytes(h.integerSize);
    const le = raw[0] === 0x78 && raw[1] === 0x56 && raw.subarray(2).every(b => b === 0);
    const be = raw.at(-1) === 0x78 && raw.at(-2) === 0x56 && raw.subarray(0, -2).every(b => b === 0);
    if (!le && !be) throw modified(`The integer check value is ${raw.toString('hex')}, not 0x5678.`, h);
    r.little = le; h.endianness = le ? 'little' : 'big';
    const num = r.float(h.numberSize);
    if (num !== 370.5) throw modified(`The number check value is ${num}, not 370.5.`, h);
    h.numberIsIntegral = false;
    h.mainUpvalues = r.u8();
  }
  return { header: h, version, reader: r };
}

function readPucChunk(buf, start) {
  const { header: h, version, reader: r } = readPucHeader(buf, start);
  const lnum = version === 0x51 && h.integerSize !== undefined;
  const state = { functions: 0 };
  const int = () => r.int(h.intSize, true);
  // 5.4 writes every size and int as a varint: 7 bits per byte, most significant first, the last byte has bit 7 set.
  const varint = () => { let x = 0; for (let i = 0; i < 10; i++) { const b = r.u8(); x = x * 128 + (b & 0x7f); if (b & 0x80) { if (x > Number.MAX_SAFE_INTEGER) break; return x; } } throw new Bad(`bad varint at offset ${r.pos}`); };
  const size = version === 0x54 ? varint : int;
  const number = () => (h.numberIsIntegral ? r.int(h.numberSize, true) : r.float(h.numberSize));
  const string = () => {
    let n;
    if (version <= 0x52) n = r.int(h.sizetSize);                                  // size_t length that counts the trailing NUL
    else if (version === 0x53) { n = r.u8(); if (n === 0xff) n = r.int(h.sizetSize); } // 1 byte, 0xFF = a size_t follows; counts +1
    else n = varint();                                                            // varint, counts +1
    if (n === 0) return null;
    if (typeof n !== 'number') throw new Bad(`implausible string length at offset ${r.pos}`);
    if (version <= 0x52) { const b = r.bytes(r.count(n)); return luaText(b.subarray(0, n - 1)); }
    return luaText(r.bytes(r.count(n - 1)));
  };
  const constant = () => {
    const at = r.pos, t = r.u8();
    if (t === 0) return { type: 'nil', value: null };
    if (version === 0x54) {
      // tag = type | variant << 4: false 0x01, true 0x11, integer 0x03, float 0x13, short string 0x04, long string 0x14
      if (t === 0x01 || t === 0x11) return { type: 'boolean', value: t === 0x11 };
      if (t === 0x03) return { type: 'integer', value: bigSafe(r.int(h.integerSize, true)) };
      if (t === 0x13) return { type: 'number', value: r.float(h.numberSize) };
      if (t === 0x04 || t === 0x14) return { type: 'string', value: string() ?? '' };
    } else {
      if (t === 1) return { type: 'boolean', value: r.u8() !== 0 };
      if (t === 3) return { type: 'number', value: bigSafe(number()) };
      if (lnum && t === 9) return { type: 'integer', value: r.int(h.integerSize, true) }; // LNUM: LUA_TINT
      if (version === 0x53 && t === 0x13) return { type: 'integer', value: bigSafe(r.int(h.integerSize, true)) }; // 5.3: 0x13 integer, 3 float
      if (t === 4 || (version === 0x53 && t === 0x14)) return { type: 'string', value: string() ?? '' };
    }
    throw new Bad(`unknown constant type ${t} at offset ${at}`);
  };
  const code = fn => { const n = r.count(size(), 4); fn.codeOffset = r.pos; fn.code = Array.from({ length: n }, () => r.int(4)); };
  const constants = fn => { const n = r.count(size()); fn.constants = Array.from({ length: n }, constant); };
  const upvalueDescs = fn => { const n = r.count(size(), 2); fn.upvalues = Array.from({ length: n }, () => ({ name: null, instack: r.u8() !== 0, idx: r.u8(), ...(version === 0x54 ? { kind: r.u8() } : {}) })); };
  const protos = (fn, depth) => { const n = r.count(size()); fn.protos = []; for (let i = 0; i < n; i++) fn.protos.push(func(depth + 1, fn, `${fn.path}/${i}`)); };
  const debug = fn => {
    let n = r.count(size());
    if (version === 0x54) {
      fn.lineinfo = Array.from(r.bytes(n), b => (b << 24) >> 24);
      n = r.count(size(), 2);
      fn.abslineinfo = Array.from({ length: n }, () => ({ pc: varint(), line: varint() }));
    } else { r.count(n, h.intSize); fn.lineinfo = Array.from({ length: n }, int); }
    n = r.count(size(), 3);
    fn.locals = Array.from({ length: n }, () => ({ name: string(), startpc: size(), endpc: size() }));
    n = r.count(size());
    if (version === 0x51) fn.upvalues = Array.from({ length: n }, () => ({ name: string() }));
    else for (let i = 0; i < n; i++) { const name = string(); if (fn.upvalues[i]) fn.upvalues[i].name = name; }
  };
  function func(depth, parent, pathName) {
    if (depth > MAX_DEPTH) throw new Bad(`functions nested deeper than ${MAX_DEPTH}`);
    if (++state.functions > MAX_FUNCTIONS) throw new Bad(`more than ${MAX_FUNCTIONS} functions`);
    const fn = { path: pathName, offset: r.pos, parent, upvalues: [] };
    if (version !== 0x52) fn.source = string();
    fn.lineDefined = size(); fn.lastLineDefined = size();
    if (version === 0x51) fn.upvalueCount = r.u8();
    fn.numParams = r.u8(); fn.isVararg = r.u8() !== 0; fn.maxStack = r.u8();
    code(fn); constants(fn);
    // order after the constants: 5.1 protos, debug; 5.2 protos, upvalues, source + debug; 5.3 and 5.4 upvalues, protos, debug
    if (version === 0x51) { protos(fn, depth); debug(fn); }
    else if (version === 0x52) { protos(fn, depth); upvalueDescs(fn); fn.source = string(); debug(fn); }
    else { upvalueDescs(fn); protos(fn, depth); debug(fn); }
    return fn;
  }
  let main, partial = null;
  try { main = func(0, null, '0'); } catch (e) {
    if (!(e instanceof Bad)) throw e;
    throw new RPError('BAD_FORMAT', `The Lua ${h.version} chunk cannot be decoded: ${e.message}. The file is cut off, or this is a modified Lua VM with a changed chunk layout. Header values: ${JSON.stringify(h)}.`);
  }
  if (r.pos < buf.length) partial = `${buf.length - r.pos} bytes follow the main function`;
  return { family: 'puc', version, versionName: `Lua ${h.version}`, header: h, main, warnings: partial ? [partial] : [], ops: OPS[version], ...(lnum ? opcodeOrder51(allFunctions(main)) : {}) };
}
const bigSafe = v => (typeof v === 'bigint' ? `${v}` : v);

// ------------------------------------------------------------------------------------------------ LuaJIT
const LJ_VARNAMES = [null, '(for index)', '(for limit)', '(for step)', '(for generator)', '(for state)', '(for control)'];

function readLuaJit(buf) {
  let r = new Reader(buf, 3);
  const version = r.u8();
  // ULEB128: 7 bits per byte, least significant first, bit 7 = more follows (max 5 bytes for a u32)
  const uleb = () => { let x = 0, shift = 1; for (let i = 0; i < 5; i++) { const b = r.u8(); x += (b & 0x7f) * shift; shift *= 128; if (!(b & 0x80)) return x; } throw new Bad(`bad ULEB128 at offset ${r.pos}`); };
  if (version !== 1 && version !== 2) throw new RPError('BAD_FORMAT', `LuaJIT bytecode version ${version} is not known (1 = LuaJIT 2.0, 2 = LuaJIT 2.1). This may be a modified LuaJIT.`);
  let flags;
  try { flags = uleb(); } catch (e) { if (!(e instanceof Bad)) throw e; throw new RPError('BAD_FORMAT', 'The LuaJIT header is cut off.'); }
  // header flags: 1 big-endian, 2 stripped (no debug info), 4 uses FFI, 8 FR2 (two-slot frames, 2.1 only), 16 uses the
  // bit operators that LuaJIT 2.1 has since July 2026
  const h = { bytecodeVersion: version, flags, endianness: flags & 1 ? 'big' : 'little', stripped: (flags & 2) !== 0, ffi: (flags & 4) !== 0, fr2: (flags & 8) !== 0, ...(flags & 16 ? { bitOperators: true } : {}) };
  if (flags > (version === 2 ? 31 : 7)) throw new RPError('BAD_FORMAT', `LuaJIT header has unknown flag bits (${flags}); this looks like a modified LuaJIT. Header values: ${JSON.stringify(h)}.`);
  const little = !(flags & 1);
  const warnings = [];
  const stack = [];
  let chunkName = null, count = 0;
  const u32pair = () => { const lo = uleb(), hi = uleb(); return { lo, hi }; };
  const double = ({ lo, hi }) => { const b = Buffer.alloc(8); b.writeUInt32LE(lo >>> 0, 0); b.writeUInt32LE(hi >>> 0, 4); return b.readDoubleLE(0); };
  const int64 = ({ lo, hi }, signed) => { const v = (BigInt(hi >>> 0) << 32n) | BigInt(lo >>> 0); return `${signed ? BigInt.asIntN(64, v) : v}`; };
  // table constant key/value: 0 nil, 1 false, 2 true, 3 int, 4 number (lo, hi), 5+ string of length tag - 5
  const tableItem = () => {
    const t = uleb();
    if (t >= 5) return luaText(r.bytes(r.count(t - 5)));
    return t === 0 ? null : t === 1 ? false : t === 2 ? true : t === 3 ? uleb() | 0 : double(u32pair());
  };
  try {
    if (!h.stripped) chunkName = luaText(r.bytes(r.count(uleb())));
    for (;;) {
      if (r.pos >= buf.length) { warnings.push('the terminating zero-length prototype is missing'); break; }
      const length = uleb();
      if (length === 0) { if (r.pos < buf.length) warnings.push(`${buf.length - r.pos} bytes follow the end of the bytecode`); break; }
      if (++count > MAX_FUNCTIONS) throw new Bad(`more than ${MAX_FUNCTIONS} prototypes`);
      const start = r.pos;
      r.need(length);
      // Read each function inside its own bytes, so that counts cannot claim data of the functions after it.
      r = new Reader(buf.subarray(0, start + length), start, little);
      const fn = { offset: start, protoFlags: r.u8(), numParams: r.u8(), maxStack: r.u8(), upvalueCount: r.u8(), constants: [], protos: [], upvalues: [], locals: [], source: null, depth: 0 };
      const numkgc = uleb(), numkn = uleb(), numbc = uleb();
      let debugSize = 0, firstLine = 0, lineCount = 0;
      if (!h.stripped) { debugSize = uleb(); if (debugSize) { firstLine = uleb(); lineCount = uleb(); } }
      fn.isVararg = (fn.protoFlags & 2) !== 0;                       // prototype flags: 1 has child, 2 vararg, 4 uses FFI
      fn.lineDefined = firstLine; fn.lastLineDefined = firstLine + lineCount;
      r.count(numbc, 4); fn.codeOffset = r.pos;
      fn.code = new Uint32Array(numbc);
      for (let i = 0; i < numbc; i++) fn.code[i] = r.int(4, false);
      fn.upvalueRefs = Array.from({ length: r.count(fn.upvalueCount, 2) }, () => r.u16());
      r.count(numkgc); r.count(numkn); fn.gcConstants = numkgc;
      for (let i = 0; i < numkgc; i++) {
        // GC constant tag: 0 child prototype, 1 table, 2 int64, 3 uint64, 4 complex, 5+ string of length tag - 5
        const t = uleb();
        if (t >= 5) fn.constants.push({ type: 'string', value: luaText(r.bytes(r.count(t - 5))) });
        else if (t === 0) { const child = stack.pop(); if (!child) throw new Bad(`child prototype missing at offset ${r.pos}`); fn.constants.push({ type: 'function', value: null, child: fn.protos.length }); fn.protos.push(child); fn.depth = Math.max(fn.depth, child.depth + 1); if (fn.depth > MAX_DEPTH) throw new Bad(`functions nested deeper than ${MAX_DEPTH}`); }
        else if (t === 1) {
          const narray = r.count(uleb()), nhash = r.count(uleb(), 2), items = [];
          for (let k = 0; k < narray; k++) { const v = tableItem(); if (items.length < 16) items.push(v); }
          for (let k = 0; k < nhash; k++) { const key = tableItem(), v = tableItem(); if (items.length < 16) items.push([key, v]); }
          fn.constants.push({ type: 'table', value: { array: narray, hash: nhash, items } });
        } else if (t === 2 || t === 3) fn.constants.push({ type: t === 2 ? 'int64' : 'uint64', value: int64(u32pair(), t === 2) });
        else fn.constants.push({ type: 'complex', value: [double(u32pair()), double(u32pair())] });
      }
      for (let i = 0; i < numkn; i++) {
        // 33-bit ULEB128: bit 0 of the first byte says "a double follows as lo, hi"; otherwise the 32 bits are a signed integer
        const first = r.u8();
        let v = (first >> 1) & 0x3f, shift = 64;
        if (first & 0x80) for (let n = 0; ; n++) { if (n > 4) throw new Bad(`bad number constant at offset ${r.pos}`); const b = r.u8(); v += (b & 0x7f) * shift; shift *= 128; if (!(b & 0x80)) break; }
        if (first & 1) fn.constants.push({ type: 'number', value: double({ lo: v, hi: uleb() }) });
        else fn.constants.push({ type: 'integer', value: v | 0 });
      }
      if (debugSize) {
        const end = r.pos + r.count(debugSize), whole = r;
        r = new Reader(buf.subarray(0, end), r.pos, little);
        try {
          // line numbers (1, 2 or 4 bytes each by line count), upvalue names (NUL-terminated), then variable records
          const width = lineCount < 256 ? 1 : lineCount < 65536 ? 2 : 4;
          r.need(numbc * width);
          fn.lineinfo = new Uint32Array(numbc);
          for (let i = 0; i < numbc; i++) fn.lineinfo[i] = firstLine + (width === 1 ? r.u8() : width === 4 ? r.int(4, false) : r.u16());
          const cstring = () => { const z = r.buf.indexOf(0, r.pos); if (z < 0) throw new Bad('name runs past the debug block'); const s = luaText(buf.subarray(r.pos, z)); r.pos = z + 1; return s; };
          for (let i = 0; i < fn.upvalueCount; i++) fn.upvalues.push({ name: cstring() });
          let pc = 0;
          while (r.pos < end) {
            const tag = buf[r.pos];
            if (tag === 0) break;
            let name;
            if (tag < LJ_VARNAMES.length) { name = LJ_VARNAMES[tag]; r.pos++; } else name = cstring();
            pc += uleb();
            fn.locals.push({ name, startpc: pc, endpc: pc + uleb() });
          }
        } catch (e) { if (!(e instanceof Bad)) throw e; warnings.push(`debug info of the prototype at offset ${start} is not readable: ${e.message}`); }
        r = whole; r.pos = end;
      }
      if (r.pos !== start + length) { warnings.push(`prototype at offset ${start}: decoded ${r.pos - start} of ${length} bytes`); }
      r = new Reader(buf, start + length, little);
      stack.push(fn);
    }
  } catch (e) {
    if (!(e instanceof Bad)) throw e;
    throw new RPError('BAD_FORMAT', `The LuaJIT bytecode cannot be decoded: ${e.message}. The file is cut off or comes from a modified LuaJIT. Header values: ${JSON.stringify(h)}.`);
  }
  const main = stack.pop();
  if (!main) throw new RPError('BAD_FORMAT', 'The LuaJIT dump holds no prototype.');
  if (stack.length) warnings.push(`${stack.length} prototypes are not referenced by the main function`);
  (function name(fn, pathName, parent, depth) {
    fn.path = pathName; fn.parent = parent; fn.source = depth === 0 ? chunkName : null;
    if (depth < MAX_DEPTH) fn.protos.forEach((c, i) => name(c, `${pathName}/${i}`, fn, depth + 1));
  })(main, '0', null, 0);
  const fits = fitsLuaJit(allFunctions(main), OPS_LUAJIT[version], h);
  return { family: 'luajit', version, versionName: version === 1 ? 'LuaJIT 2.0' : 'LuaJIT 2.1', header: h, main, warnings, ...(fits ? { ops: OPS_LUAJIT[version] } : { ops: null, opcodeOrder: 'unknown', noListing: NO_LUAJIT_LISTING }) };
}

// ------------------------------------------------------------------------------------------------ answers
function allFunctions(main) {
  const out = [];
  (function visit(fn, depth) { out.push(fn); if (depth < MAX_DEPTH) for (const c of fn.protos) visit(c, depth + 1); })(main, 0);
  return out;
}
const instructionCount = fn => fn.code?.length ?? 0;

/** Is upvalue `idx` of this function the global table _ENV? By name when there is debug info, else through the chain to the main chunk. */
function isEnv(fn, idx, depth = 0) {
  const uv = fn.upvalues[idx];
  if (uv?.name) return uv.name === '_ENV';
  if (!fn.parent) return idx === 0;               // the main chunk's only upvalue is _ENV
  if (!uv || uv.instack || depth > MAX_DEPTH) return false;
  return isEnv(fn.parent, uv.idx, depth + 1);
}

/** Globals a chunk reads and writes: 5.1 GETGLOBAL/SETGLOBAL; LuaJIT GGET/GSET; 5.2+ GETTABUP/SETTABUP on _ENV with a constant string key. */
function globalsOf(chunk, functions) {
  const read = new Map(), written = new Map();
  const add = (map, c) => { if (c?.type === 'string') map.set(c.value, (map.get(c.value) ?? 0) + 1); };
  const v = chunk.version;
  for (const fn of functions) {
    for (const { f, spec } of instructionsOf(fn, chunk)) {
      if (chunk.family === 'luajit') { if (spec?.name === 'GGET' || spec?.name === 'GSET') add(spec.name === 'GGET' ? read : written, ljConstant(fn, 'KGC', f.D)); }
      else if (v === 0x51) { if (spec?.name === 'GETGLOBAL') add(read, fn.constants[f.Bx]); else if (spec?.name === 'SETGLOBAL') add(written, fn.constants[f.Bx]); }
      else if (v === 0x54) { if (f.op === 11 && isEnv(fn, f.B)) add(read, fn.constants[f.C]); else if (f.op === 15 && isEnv(fn, f.A)) add(written, fn.constants[f.B]); }
      else if (f.op === 6 && isEnv(fn, f.B)) { if (f.C & 0x100) add(read, fn.constants[f.C & 0xff]); }
      else if (f.op === 8 && isEnv(fn, f.A)) { if (f.B & 0x100) add(written, fn.constants[f.B & 0xff]); }
    }
  }
  const list = map => [...map].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).map(([name, uses]) => ({ name: showText(name), uses }));
  return { read: list(read), written: list(written) };
}

function describeFunction(fn) {
  return {
    path: fn.path, offset: fn.offset, ...(fn.source !== null && fn.source !== undefined ? { source: showText(fn.source) } : {}),
    lines: [fn.lineDefined, fn.lastLineDefined], params: fn.numParams, vararg: fn.isVararg, maxStack: fn.maxStack,
    instructions: instructionCount(fn), constants: fn.constants.length,
    upvalues: fn.upvalues.some(u => u.name) ? fn.upvalues.map(u => showText(u.name ?? '?')) : fn.upvalueCount ?? fn.upvalues.length,
    locals: fn.locals.slice(0, 24).map(l => showText(l.name ?? '?')), ...(fn.locals.length > 24 ? { localsTotal: fn.locals.length } : {}),
    children: fn.protos.length,
  };
}

function findFunction(chunk, where) {
  const parts = String(where ?? '0').split('/').filter(Boolean);
  if (parts[0] !== '0' || parts.some(p => !/^\d+$/.test(p))) throw new RPError('INVALID_ARGUMENT', 'function is an index path such as "0" (the main chunk) or "0/2" (its third nested function); action "functions" lists them.');
  let fn = chunk.main;
  for (const p of parts.slice(1)) {
    fn = fn.protos[Number(p)];
    if (!fn) throw new RPError('NOT_FOUND', `No function at path ${parts.join('/')}; action "functions" lists the paths.`);
  }
  return fn;
}

function listingText(chunk, functions) {
  const out = [];
  for (const fn of functions) {
    out.push(`function ${fn.path}  lines ${fn.lineDefined}-${fn.lastLineDefined}  params ${fn.numParams}${fn.isVararg ? ' vararg' : ''}  stack ${fn.maxStack}${fn.source ? `  source ${JSON.stringify(fn.source)}` : ''}`);
    fn.constants.forEach((c, i) => out.push(`  ${chunk.family === 'luajit' ? ljLabel(fn, i) : `K${i}`} = ${c.type === 'string' ? JSON.stringify(c.value) : showConstant(c, fn)}`));
    for (const row of disassembleFunction(fn, chunk)) out.push(`  ${String(row.pc).padStart(5)}  ${row.line !== undefined ? `[${row.line}]`.padEnd(7) : ''}${(row.op ?? '').padEnd(11)} ${row.args ?? row.raw}${row.comment ? `  ; ${row.comment}` : ''}`);
    out.push('');
  }
  return out.join('\n');
}

/** Where a PUC chunk starts: at 0, or after a first line that starts with "#", which Lua's own loader skips. -1 when there is none. */
function pucStart(head) {
  const start = head[0] === 0x23 ? head.indexOf(0x0a) + 1 : 0;
  return head.length >= start + 5 && head.toString('latin1', start, start + 4) === '\x1bLua' ? start : -1;
}

// ------------------------------------------------------------------------------------------------ tool
const ACTIONS = ['inspect', 'functions', 'disassemble', 'strings'];

/** Files that are not bytecode but tell the agent where the Lua is. */
function otherKind(head, ext) {
  if (head.length >= 4 && head[0] === 0x50 && head[1] === 0x4b && (head[2] === 3 || head[2] === 5) ) {
    return { kind: ext === '.love' ? 'love-archive' : 'zip-archive', note: ext === '.love' ? 'A LÖVE game is a zip with main.lua, conf.lua and assets.' : 'A zip archive, not Lua bytecode.', next: 'Run re_archive on this file to list and extract it; then re_lua on any compiled .lua/.luac inside (plain .lua files are source, read them directly).' };
  }
  if (['.arcd', '.arci', '.dmanifest', '.darc'].includes(ext)) return { kind: 'defold-archive', note: 'Defold keeps its scripts (.luac/.scriptc entries) inside the game.arcd/game.arci archive pair.', next: 'Run re_archive on the archive to list its entries; re_lua reads LuaJIT or Lua bytecode once it is extracted.' };
  return null;
}

export async function luaTool({ file, action = 'inspect', function: where, match, limit, offset, out } = {}) {
  if (!file) throw new RPError('INVALID_ARGUMENT', 'file is required: a compiled Lua chunk (.luac, .lua, .lub, LuaJIT .ljbc/.raw …).');
  if (!ACTIONS.includes(action)) throw new RPError('INVALID_ARGUMENT', `action must be one of: ${ACTIONS.join(', ')}.`);
  if (out !== undefined && (typeof out !== 'string' || !out.trim())) throw new RPError('INVALID_ARGUMENT', 'out must be a folder path.');
  const { abs, size } = await requireFile(file);
  const matches = compileMatcher(match), max = clampLimit(limit), skip = clampOffset(offset);
  const head = await readAt(abs, 0, 4096);
  const base = { file: abs, size };
  const start = pucStart(head), isPuc = start >= 0;
  const isJit = head.length >= 4 && head.toString('latin1', 0, 3) === '\x1bLJ';
  if (!isPuc && !isJit) {
    const other = otherKind(head, path.extname(abs).toLowerCase());
    if (other) return { ...base, ...other };
    if (head.length && !head.includes(0) && /\b(function|local|end|require|return)\b/.test(head.toString('latin1'))) return { ...base, kind: 'lua-source', note: 'This is Lua source text, not bytecode.', next: 'Read the file directly; re_scan on its folder maps the whole project.' };
    throw new RPError('BAD_FORMAT', 'Not compiled Lua: the file starts with neither ESC "Lua" (PUC Lua) nor ESC "LJ" (LuaJIT). If it came from a game, it may be encrypted or packed: run re_binary or re_probe on it, or re_archive on the container it sits in.');
  }
  if (size > MAX_WHOLE) throw new RPError('TOO_LARGE', 'Files over 512 MiB are not read whole; a Lua chunk of that size is not plausible.');
  const buf = await fs.readFile(abs);
  let chunk;
  if (isJit) chunk = readLuaJit(buf);
  else {
    const version = head[start + 4];
    if (!OPS[version]) throw new RPError('BAD_FORMAT', `Lua bytecode version byte 0x${version.toString(16)} is not supported (this tool reads 5.1, 5.2, 5.3, 5.4 and LuaJIT). Lua 5.0 and 5.5, Luau and other dialects have different layouts.`);
    try { chunk = readPucChunk(buf, start); } catch (e) { if (!(e instanceof Bad)) throw e; throw new RPError('BAD_FORMAT', `The Lua header is cut off: ${e.message}.`); }
  }
  const functions = allFunctions(chunk.main);
  const head2 = { ...base, kind: chunk.family === 'luajit' ? 'luajit-bytecode' : 'lua-bytecode', version: chunk.versionName, ...(chunk.opcodeOrder ? { opcodeOrder: chunk.opcodeOrder } : {}) };
  const warn = chunk.warnings.length ? { warnings: chunk.warnings.slice(0, 20) } : {};
  const { noListing } = chunk, canList = !noListing;

  if (action === 'functions') {
    const rows = functions.filter(fn => matches(fn.path) || (fn.source && matches(fn.source)) || fn.locals.some(l => l.name && matches(l.name)));
    return { ...head2, functions: page(rows.map(describeFunction), skip, max), ...warn, next: canList ? 'Run re_lua with action "disassemble" and function set to a path to see its instructions.' : 'Run re_lua with action "strings" for the constants; opcode listing is not available for this file.' };
  }
  if (action === 'strings') {
    const rows = [];
    for (const fn of functions) fn.constants.forEach((c, index) => { if (c.type === 'string' && matches(c.value)) rows.push({ text: showText(c.value), function: fn.path, index, bytes: Buffer.byteLength(c.value) }); });
    return { ...head2, strings: page(rows, skip, max), ...warn, next: 'Use match to search; re_lua action "functions" shows which function a path is.' };
  }
  if (action === 'disassemble') {
    const fn = findFunction(chunk, where);
    const constants = fn.constants.map((c, index) => ({ index, ...(chunk.family === 'luajit' ? { operand: ljLabel(fn, index) } : {}), type: c.type, value: c.type === 'string' ? showText(c.value) : c.type === 'function' ? showConstant(c, fn) : c.value }));
    const result = { ...head2, function: describeFunction(fn), constants: page(constants, 0, Math.min(max, 100)) };
    if (!canList) return { ...result, disassembly: noListing, ...warn, next: 'Use the constants and names; for instructions use the Lua build this file was made for.' };
    const rows = disassembleFunction(fn, chunk).filter(r => !match || matches(r.op) || (r.comment && matches(r.comment)));
    result.opcodeTable = `${chunk.versionName} (${chunk.ops.length} opcodes)`;
    result.instructions = page(rows, skip, max);
    if (out) {
      const root = path.resolve(out);
      const target = safeJoin(root, `${path.basename(abs).replace(/[^A-Za-z0-9._-]+/g, '_') || 'chunk'}.listing.txt`);
      await fs.mkdir(root, { recursive: true });
      await fs.writeFile(target, listingText(chunk, functions));
      result.written = { path: target, functions: functions.length, note: 'full listing of every function' };
    }
    return { ...result, ...warn, next: fn.protos.length ? `Nested functions are ${fn.path}/0 … ${fn.path}/${fn.protos.length - 1}; pass one as function. Use offset to page, out to write the full listing.` : 'Use offset to page; out writes the full listing of every function to a folder.' };
  }
  // inspect
  const counts = new Map();
  let constantCount = 0, instructions = 0;
  for (const fn of functions) {
    instructions += instructionCount(fn); constantCount += fn.constants.length;
    for (const c of fn.constants) if (c.type === 'string' && c.value) counts.set(c.value, (counts.get(c.value) ?? 0) + 1);
  }
  const sources = [...new Set(functions.map(fn => fn.source).filter(Boolean))];
  const stripped = chunk.family === 'luajit' ? chunk.header.stripped : functions.every(fn => !fn.lineinfo?.length && !fn.locals.length);
  const strings = [...counts].filter(([s]) => matches(s)).sort((a, b) => b[1] - a[1] || b[0].length - a[0].length || (a[0] < b[0] ? -1 : 1)).map(([text, uses]) => ({ text: showText(text), uses }));
  return {
    ...head2, header: chunk.header, stripped,
    sources: sources.slice(0, 20).map(showText),
    counts: { functions: functions.length, instructions, constants: constantCount, strings: counts.size },
    ...(canList ? { globals: (g => ({ read: page(g.read.filter(x => matches(x.name)), 0, max), written: page(g.written.filter(x => matches(x.name)), 0, max) }))(globalsOf(chunk, functions)) } : { globals: 'not derived without known opcode numbers; global names are among the string constants' }),
    strings: page(strings, skip, max),
    ...warn,
    next: canList ? 'Run re_lua with action "functions" for the prototype tree, then "disassemble" with a function path.' : 'Run re_lua with action "functions" for the prototype tree and "strings" for every constant.',
  };
}
