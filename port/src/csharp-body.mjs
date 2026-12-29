// One IL method body → a tree of C# statements. The stack becomes expressions, branches become if/while/for/switch
// (structure.mjs), and what the C# compiler generated (closures, iterators, async, foreach, using, lock, string
// switches) goes back to the form the author wrote. A pass that does not recognise a pattern leaves the code as it is.
import { decodeIL, subst, sys, isSys, fullName, sameType } from './cilmeta.mjs';
import { structure, tidy, shapeLoops, lists, eachStmt, ends, hasContinue, mapGotos, countGotos } from './structure.mjs';

const BOOL = sys('Boolean'), INT = sys('Int32'), UINT = sys('UInt32'), LONG = sys('Int64'), ULONG = sys('UInt64'), STR = sys('String'), OBJ = sys('Object'), F32 = sys('Single'), F64 = sys('Double'), CHAR = sys('Char'), VOID = sys('Void'), NINT = sys('IntPtr'), NUINT = sys('UIntPtr');
const SMALL = new Set(['SByte', 'Byte', 'Int16', 'UInt16', 'Char', 'Boolean', 'Int32']);
const RANGE = { SByte: [-128, 127], Byte: [0, 255], Int16: [-32768, 32767], UInt16: [0, 65535], Char: [0, 65535], Int32: [-2147483648, 2147483647], UInt32: [0, 4294967295] };
const isInt32ish = t => t?.k === 't' && t.ns === 'System' && !t.decl && SMALL.has(t.name);
const isFloat = t => isSys(t, 'Single') || isSys(t, 'Double');
const isNum = t => t?.k === 't' && t.ns === 'System' && !t.decl && /^(S?Byte|U?Int(16|32|64|Ptr)|Char|Single|Double)$/.test(t.name);
const isUnsigned = t => t?.k === 't' && t.ns === 'System' && /^(Byte|UInt(16|32|64|Ptr)|Char)$/.test(t.name);
const MATH = { add: '+', sub: '-', mul: '*', div: '/', rem: '%', and: '&', or: '|', xor: '^', shl: '<<', shr: '>>' };
const OPS = { op_Addition: '+', op_Subtraction: '-', op_Multiply: '*', op_Division: '/', op_Modulus: '%', op_BitwiseAnd: '&', op_BitwiseOr: '|', op_ExclusiveOr: '^', op_LeftShift: '<<', op_RightShift: '>>', op_Equality: '==', op_Inequality: '!=', op_LessThan: '<', op_GreaterThan: '>', op_LessThanOrEqual: '<=', op_GreaterThanOrEqual: '>=' };
const UNOPS = { op_UnaryNegation: '-', op_UnaryPlus: '+', op_LogicalNot: '!', op_OnesComplement: '~' };
export const generated = name => name.startsWith('<') || name.includes('$<>');
const isClosureType = t => t?.k === 'inst' ? isClosureType(t.def) : t?.k === 't' && !!t.decl && /^<>c__DisplayClass|^<>c__AnonStorey|^<[^>]*>c__AnonStorey/.test(t.name);
const isLambdaHost = t => t?.k === 'inst' ? isLambdaHost(t.def) : t?.k === 't' && !!t.decl && /^<>c(__\d+)?(`\d+)?$/.test(t.name);

// ------------------------------------------------------------------------------------------------ expressions
// Children in evaluation order; a trailing * marks a list.
const KIDS = {
  field: ['obj'], prop: ['obj', 'args*'], call: ['obj', 'args*'], new: ['args*'], newarr: ['n', 'init*'], idx: ['a', 'i*'], len: ['a'], bin: ['a', 'b'], un: ['a'], cast: ['a'], as: ['a'], is: ['a'], box: ['a'],
  addr: ['a'], deref: ['a'], cond: ['c', 'a', 'b'], coalesce: ['a', 'b'], nullcond: ['a', 'b'], assign: ['l', 'r'], compound: ['l', 'r'], incdec: ['l'], dlg: ['obj'], await: ['a'], invoke: ['obj', 'args*'], interp: ['parts*'], hole: ['a'],
  objinit: ['n', 'items*'], stackalloc: ['n'], calli: ['obj', 'args*'], throwx: ['a'], tern: [], mkref: ['a'], initarr: ['a'], ctorcall: ['args*'], elems: ['items*'], text: ['a'],
};
export function visit(e, fn) {
  if (!e) return;
  fn(e);
  for (const key of KIDS[e.k] ?? []) { if (key.endsWith('*')) for (const x of e[key.slice(0, -1)] ?? []) visit(x, fn); else visit(e[key], fn); }
}
export function mapE(e, fn) {
  if (!e) return e;
  let out = e;
  for (const key of KIDS[e.k] ?? []) {
    if (key.endsWith('*')) { const k = key.slice(0, -1), old = e[k]; if (!old) continue; let nu = null; for (let i = 0; i < old.length; i++) { const x = mapE(old[i], fn); if (x !== old[i]) { nu ??= old.slice(); nu[i] = x; } } if (nu) { if (out === e) out = { ...e }; out[k] = nu; } } else { const x = mapE(e[key], fn); if (x !== e[key]) { if (out === e) out = { ...e }; out[key] = x; } }
  }
  return fn(out);
}
/** Expressions held directly by a statement, as [object, key]. */
export function slots(x) {
  switch (x.s) {
    case 'expr': case 'ret': case 'throw': case 'yield': case 'switch': case 'using': case 'lock': case 'foreach': case 'decl': return x.e ? [[x, 'e']] : [];
    case 'if': case 'while': case 'do': return x.c ? [[x, 'c']] : [];
    case 'for': return [...(x.init ? [[x, 'init']] : []), ...(x.c ? [[x, 'c']] : []), ...(x.step ? [[x, 'step']] : [])];
    case 'try': return x.catches.filter(c => c.when).map(c => [c, 'when']);
    default: return [];
  }
}
export const C = (v, t = INT) => ({ k: 'const', v, t });
const NULL = C(null, OBJ);
const V = v => ({ k: 'var', v, t: v.t });
const isC = (e, v) => e?.k === 'const' && (v === undefined || e.v === v);
const isV = (e, v) => e?.k === 'var' && e.v === v;
const bin = (op, a, b, t) => ({ k: 'bin', op, a, b, t });
const CMP = new Set(['==', '!=', '<', '>', '<=', '>=']);
const NEG = { '==': '!=', '!=': '==', '<': '>=', '>=': '<', '>': '<=', '<=': '>' };
const easy = e => (e.k === 'un' && e.op === '!') || (e.k === 'bin' && CMP.has(e.op) && !e.user && (e.op === '==' || e.op === '!=' || (!isFloat(e.a.t) && !isFloat(e.b.t))));
export function not(e) {
  if (e.k === 'const') return C(!e.v, BOOL);
  if (e.k === 'un' && e.op === '!' && !e.user) return e.a;
  if (e.k === 'bin' && !e.user && easy(e)) return { ...e, op: NEG[e.op] };
  if (e.k === 'bin' && e.user && (e.op === '==' || e.op === '!=')) return { ...e, op: NEG[e.op] };
  if (e.k === 'bin' && (e.op === '&&' || e.op === '||') && (easy(e.a) || deepNot(e.a)) && (easy(e.b) || deepNot(e.b))) return { ...e, op: e.op === '&&' ? '||' : '&&', a: not(e.a), b: not(e.b) };
  return { k: 'un', op: '!', a: e, t: BOOL };
}
const deepNot = e => e.k === 'bin' && (e.op === '&&' || e.op === '||') && (easy(e.a) || deepNot(e.a)) && (easy(e.b) || deepNot(e.b));
const tnames = new WeakMap(); let tcount = 0;
const vid = v => { let n = tnames.get(v); if (!n) tnames.set(v, n = ++tcount); return n; };
/** Structural key: two expressions with the same key are the same text. */
export function key(e) {
  if (!e) return '-';
  switch (e.k) {
    case 'const': return `#${typeof e.v}:${String(e.v)}`;
    case 'var': return `v${vid(e.v)}`;
    case 'this': return 'this';
    case 'field': return `${e.obj ? key(e.obj) : fullName(e.f.decl)}.${e.f.name}`;
    case 'prop': return `${e.obj ? key(e.obj) : fullName(e.m.decl)}.p:${e.name}(${e.args.map(key)})`;
    case 'idx': return `${key(e.a)}[${e.i.map(key)}]`;
    case 'len': return `${key(e.a)}.len`;
    case 'bin': return `(${key(e.a)}${e.op}${key(e.b)})`;
    case 'un': return `${e.op}${key(e.a)}`;
    case 'cast': case 'as': case 'box': return `${e.k}<${fullName(e.t)}>${key(e.a)}`;
    case 'deref': case 'addr': return `${e.k}(${key(e.a)})`;
    default: return `?${vid(e)}`;
  }
}
const IMPURE = new Set(['call', 'initarr', 'ctorcall', 'interp', 'prop', 'new', 'assign', 'compound', 'incdec', 'await', 'invoke', 'objinit', 'calli', 'stackalloc', 'throwx', 'nullcond']);
const READS = new Set(['field', 'idx', 'deref', 'len']);
function effects(e) {
  const r = { impure: false, reads: false, vars: new Set(), writes: new Set(), throws: false };
  visit(e, x => {
    if (IMPURE.has(x.k)) r.impure = true;
    if (READS.has(x.k)) r.reads = true;
    if (x.k === 'cast' || x.k === 'idx' || (x.k === 'bin' && (x.op === '/' || x.op === '%'))) r.throws = true;
    if (x.k === 'var') { r.vars.add(x.v); if (x.v.addr) r.reads = true; }
    if (['assign', 'compound', 'incdec'].includes(x.k) && x.l.k === 'var') r.writes.add(x.l.v);
    if (x.k === 'addr' && x.a.k === 'var') r.writes.add(x.a.v);
  });
  return r;
}

export class Unsupported extends Error {}

// ------------------------------------------------------------------------------------------------ the method
export class Body {
  /** dec: Decompiler (csharp.mjs). root: the outermost Body when this one is a lambda, else null. */
  constructor(dec, image, row, { root = null, fieldMap = null } = {}) {
    this.dec = dec; this.world = dec.world; this.image = image; this.row = row; this.root = root ?? this;
    this.method = image.token(0x06000000 | row); this.sig = this.method.sig;
    const owner = image.ownerOfMethod(row);
    this.targs = image.genericParams(2, owner).map(g => this.gp(g)); this.margs = image.genericParams(6, row).map(g => this.gp(g));
    this.self = this.T(image.selfType(owner));
    this.isStatic = !this.sig.hasThis;
    if (!root) { this.closures = new Map(); this.locals = []; this.notes = []; this.localFns = []; }
    this.fieldMap = fieldMap;
    const names = image.params(row);
    this.params = this.sig.params.map((t, i) => this.newVar('arg', this.T(t), { name: names[i + 1]?.name || `arg${i}`, pflags: names[i + 1]?.flags ?? 0, index: i }));
    this.ret = this.T(this.sig.ret);
  }
  gp(g) { return { k: 'gp', name: g.name, cls: !!(g.flags & 4) || g.constraints.some(t => { const d = this.world.resolve(t); return d && !(d.image.raw(2, d.row, 0) & 0x20) && !isSys(t, 'ValueType'); }) }; }
  T(t) { return subst(t, this.targs, this.margs); }
  newVar(kind, t, more = {}) { return { kind, t, name: null, addr: false, ...more }; }
  isEnum(t) { return t?.k === 't' && t.ns !== undefined && !(t.ns === 'System' && /^(U?Int(16|32|64|Ptr)|S?Byte|Char|Boolean|Single|Double|String|Object|Void)$/.test(t.name)) && this.world.isEnum(t); }

  /** The statements of this method. */
  run() {
    const body = this.image.body(this.row);
    if (!body) return [];
    this.il = decodeIL(body.code); this.eh = body.eh;
    this.vars = body.locals.map((t, i) => this.newVar('local', this.T(t), { slot: i }));
    for (const x of this.il) { if (x.op === 'ldloca') { this.vars[x.arg].addr = true; this.vars[x.arg].taken = (this.vars[x.arg].taken ?? 0) + 1; } if (x.op === 'ldarga') { const p = this.params[x.arg - (this.isStatic ? 0 : 1)]; if (p) p.addr = true; } }
    // Two rounds: the first one only learns which type each value left on the stack at a join has.
    this.buildBlocks(); this.probing = true; this.simulate();
    if ([...this.blocks.values()].some(b => b.phis)) { const joins = [...this.blocks].filter(([, b]) => b.phis); this.phiTypes = new Map(joins.map(([id, b]) => [id, b.phis.map(p => p.t)])); this.phiThis = new Map(joins.map(([id, b]) => [id, b.phis.map(p => p.onlyThis)])); }
    this.buildBlocks(); this.probing = false; this.simulate(); this.propagateReturns();
    // Variables whose address was only taken to turn them into text need no address.
    for (const v of this.vars) if (v.addr && v.shown === v.taken) { v.addr = false; v.auto = true; }
    if (this.machine) { this.machine.unroll(this); this.propagateReturns(); }
    this.splitVariables();
    for (let i = 0; i < 20 && [this.inlineAll(), this.mergeStraight()].some(Boolean); i++);
    this.foldSwitches(); this.reduce(); this.foldSwitches(); this.reduce();
    let list = this.layout();
    tidy(list, { not }); shapeLoops(list, { not });
    list = this.polish(list);
    return list;
  }

  // ------------------------------------------------------------------------------------------ blocks
  buildBlocks() {
    const il = this.il, starts = new Set([0]);
    const BR = new Set(['br', 'brtrue', 'brfalse', 'beq', 'bge', 'bgt', 'ble', 'blt', 'bne.un', 'bge.un', 'bgt.un', 'ble.un', 'blt.un', 'leave']);
    for (const x of il) {
      if (BR.has(x.op)) { starts.add(x.arg); starts.add(x.end); } else if (x.op === 'switch') { for (const a of x.arg) starts.add(a); starts.add(x.end); } else if (['ret', 'throw', 'rethrow', 'endfinally', 'endfilter', 'jmp'].includes(x.op)) starts.add(x.end);
    }
    for (const h of this.eh) { starts.add(h.try); starts.add(h.try + h.tryLen); starts.add(h.handler); starts.add(h.handler + h.handlerLen); if (h.flags === 1) starts.add(h.token); }
    this.blocks = new Map();
    let cur = null;
    for (const x of il) { if (starts.has(x.off)) { cur = { id: x.off, il: [], stmts: [], end: null, entry: null }; this.blocks.set(x.off, cur); } cur.il.push(x); }
    // How many ways lead into each block: with one, values on the stack simply stay where they are.
    this.fanIn = new Map([[0, 2]]);
    const into = id => this.fanIn.set(id, (this.fanIn.get(id) ?? 0) + 1);
    for (const b of this.blocks.values()) { const x = b.il[b.il.length - 1]; if (x.op === 'switch') { for (const a of new Set(x.arg)) into(a); into(x.end); } else if (BR.has(x.op)) { into(x.arg); if (x.op !== 'br' && x.op !== 'leave') into(x.end); } else if (!['ret', 'throw', 'rethrow', 'endfinally', 'endfilter', 'jmp'].includes(x.op)) into(x.end); }
    // Which protected ranges a block sits in; blocks merge only within the same ranges.
    for (const b of this.blocks.values()) {
      b.region = this.eh.map((h, i) => (b.id >= h.try && b.id < h.try + h.tryLen ? `t${i}` : b.id >= h.handler && b.id < h.handler + h.handlerLen ? `h${i}` : h.flags === 1 && b.id >= h.token && b.id < h.handler ? `f${i}` : '')).join(' ');
    }
  }
  simulate() {
    const work = [];
    const visitBlock = (id, stack) => {
      const b = this.blocks.get(id);
      if (!b) throw new Unsupported(`branch into the middle of an instruction (IL_${id.toString(16)})`);
      if (b.entry) return;
      b.entry = stack; work.push(b);
    };
    visitBlock(0, []);
    for (const h of this.eh) {
      if (h.flags === 2 || h.flags === 4) visitBlock(h.handler, []);
      else {
        const t = h.flags === 0 ? this.T(this.image.token(h.token).type) : OBJ;
        h.exc = this.newVar('exc', t); visitBlock(h.handler, [V(h.exc)]);
        if (h.flags === 1) { h.fexc = this.newVar('exc', OBJ); visitBlock(h.token, [V(h.fexc)]); }
      }
    }
    while (work.length) this.simBlock(work.pop(), visitBlock);
    for (const [id, b] of this.blocks) if (!b.entry) this.blocks.delete(id);
  }
  flowTo(b, id, stack, visitBlock) {
    const to = this.blocks.get(id);
    if (!to) throw new Unsupported(`branch into the middle of an instruction (IL_${id.toString(16)})`);
    if (!stack.length) { visitBlock(id, []); return; }
    if (!to.entry && this.fanIn.get(id) === 1 && stack.every(e => e.k === 'const' || e.k === 'this' || (e.k === 'var' && ['tmp', 'phi'].includes(e.v.kind)))) { visitBlock(id, stack.slice()); return; }
    if (!to.entry) { to.phis = stack.map((e, i) => this.newVar('phi', this.phiTypes?.get(id)?.[i] ?? (e.k === 'const' && e.v === null ? undefined : e.t), { weak: isC(e, 0) || isC(e, 1), onlyThis: e.k === 'this' })); visitBlock(id, to.phis.map((p, i) => (this.phiThis?.get(id)?.[i] ? stack[i] : V(p)))); }
    if (!to.phis || to.phis.length !== stack.length) throw new Unsupported('the stack has a different height on two paths');
    stack.forEach((e, i) => { const p = to.phis[i], fixed = this.phiTypes?.get(id)?.[i]; if (this.phiThis?.get(id)?.[i]) return; if (e.k !== 'this') p.onlyThis = false; if (!fixed) { p.t = p.weak && isSys(e.t, 'Boolean') ? BOOL : this.join(p.t, e); if (!isC(e, 0) && !isC(e, 1)) p.weak = false; } else e = this.to(e, fixed); b.stmts.push({ s: 'expr', e: { k: 'assign', l: V(p), r: e, t: p.t, phi: true } }); });
  }
  /** The type two paths agree on. */
  join(t, e) {
    if (!t) return isC(e, null) ? undefined : e.t;
    if (isC(e, null) || sameType(t, e.t)) return t;
    if (isSys(t, 'Boolean') && isInt32ish(e.t)) return e.k === 'const' && (e.v === 0 || e.v === 1) ? t : INT;
    if (isSys(e.t, 'Boolean') && isInt32ish(t)) return t;
    if (this.isEnum(t) && isInt32ish(e.t)) return t;
    if (this.isEnum(e.t) && isInt32ish(t)) return e.t;
    if (isInt32ish(t) && isInt32ish(e.t)) return INT;
    if (isNum(t) || isNum(e.t)) return t;
    if (isSys(e.t, 'Object') || isSys(t, 'Object')) return OBJ;
    if (this.world.derives(e.t, t)) return t;
    if (this.world.derives(t, e.t)) return e.t;
    // Walk up to a common base class.
    for (let c = t, i = 0; c && i < 32; i++) { if (this.world.derives(e.t, c) === true) return c; c = this.world.base(c); }
    return t;
  }
  simBlock(b, visitBlock) {
    const st = b.entry.slice();
    const pop = () => { if (!st.length) throw new Unsupported('the evaluation stack is empty where a value is needed'); return st.pop(); };
    const emit = e => {
      const w = effects(e);
      st.forEach((x, i) => {
        if (x.k === 'const' || x.k === 'this' || x.k === 'typeof' || x.k === 'ftn' || (x.k === 'addr' && x.a.k === 'var')) return;
        const r = effects(x);
        const clash = r.impure || r.reads || [...r.vars].some(v => w.writes.has(v) || (v.addr && w.impure));
        if (!clash) return;
        const tmp = this.newVar('tmp', x.t); b.stmts.push({ s: 'expr', e: { k: 'assign', l: V(tmp), r: x, t: x.t } }); st[i] = V(tmp);
      });
      b.stmts.push({ s: 'expr', e });
    };
    const assign = (l, r) => emit({ k: 'assign', l, r: this.to(r, l.t), t: l.t });
    const argVar = n => { if (!this.isStatic) { if (n === 0) return { k: 'this', t: this.self }; n--; } const p = this.params[n]; if (!p) throw new Unsupported(`argument ${n} does not exist`); return V(p); };
    let end = null, constrained = null;
    for (const x of b.il) {
      const { op, arg } = x;
      if (MATH[op] || /^(add|sub|mul)\.ovf|^(div|rem|shr)\.un$/.test(op)) { const r = pop(), l = pop(); st.push(this.math(op, l, r)); continue; }
      if (op.startsWith('conv.')) { st.push(this.conv(op, pop())); continue; }
      if (op.startsWith('ldind.') || op === 'ldobj') {
        const a = pop(), t = op === 'ldobj' ? this.T(this.image.token(arg).type) : { i1: sys('SByte'), u1: sys('Byte'), i2: sys('Int16'), u2: sys('UInt16'), i4: INT, u4: UINT, i8: LONG, i: NINT, r4: F32, r8: F64 }[op.slice(6)];
        st.push(this.deref(a, t)); continue;
      }
      if (op.startsWith('stind.') || op === 'stobj') { const v = pop(), a = pop(), t = op === 'stobj' ? this.T(this.image.token(arg).type) : { i1: sys('SByte'), i2: sys('Int16'), i4: INT, i8: LONG, i: NINT, r4: F32, r8: F64 }[op.slice(6)]; assign(this.deref(a, t), v); continue; }
      if (op.startsWith('ldelem') && op !== 'ldelema') { const i = pop(), a = pop(); st.push(this.elem(a, i, op === 'ldelem' ? this.T(this.image.token(arg).type) : undefined)); continue; }
      if (op.startsWith('stelem')) { let v = pop(); const i = pop(), a = pop(); if (a.t?.k === 'sz' && isSys(a.t.el, 'String') && a.k === 'var' && ['tmp', 'phi'].includes(a.v.kind)) { const o = this.plainText(v); if (o !== v) v = { k: 'text', a: o, t: STR }; } assign(this.elem(a, i, op === 'stelem' ? this.T(this.image.token(arg).type) : undefined), v); continue; }
      if (/^(beq|bge|bgt|ble|blt|bne)/.test(op)) { const r = pop(), l = pop(); end = { k: 'if', c: this.compare(op, l, r), t: arg, f: x.end }; continue; }
      switch (op) {
        case 'nop': case 'break': case 'volatile.': case 'tail.': case 'unaligned.': case 'readonly.': case 'no.': break;
        case 'ldarg': st.push(argVar(arg)); break;
        case 'ldarga': { const a = argVar(arg); st.push(a.k === 'this' ? a : { k: 'addr', a, t: { k: 'ref', el: a.t } }); break; }
        case 'starg': assign(argVar(arg), pop()); break;
        case 'ldloc': st.push(V(this.vars[arg])); break;
        case 'ldloca': st.push({ k: 'addr', a: V(this.vars[arg]), t: { k: 'ref', el: this.vars[arg].t } }); break;
        case 'stloc': assign(V(this.vars[arg]), pop()); break;
        case 'ldnull': st.push(NULL); break;
        case 'ldc.i4': st.push(C(arg)); break;
        case 'ldc.i8': st.push(C(arg, LONG)); break;
        case 'ldc.r4': st.push(C(arg, F32)); break;
        case 'ldc.r8': st.push(C(arg, F64)); break;
        case 'ldstr': st.push(C(this.image.token(arg).value, STR)); break;
        case 'dup': {
          const e = pop();
          if (['const', 'this', 'var', 'typeof'].includes(e.k) || (e.k === 'addr' && e.a.k === 'var')) st.push(e, e);
          else { const tmp = this.newVar('tmp', e.t); emit({ k: 'assign', l: V(tmp), r: e, t: e.t }); st.push(V(tmp), V(tmp)); }
          break;
        }
        case 'pop': { const e = pop(); if (effects(e).impure) emit(e); break; }
        case 'call': case 'callvirt': { const e = this.call(this.image.token(arg), op === 'callvirt', constrained, pop); constrained = null; if (isSys(e.t, 'Void')) emit(e); else st.push(e); break; }
        case 'calli': { const s = this.image.token(arg).sig, f = pop(), args = s.params.map(() => pop()).reverse(), e = { k: 'calli', obj: f, args, t: this.T(s.ret) }; if (s.hasThis) args.unshift(pop()); this.root.unsafe = true; if (isSys(e.t, 'Void')) emit(e); else st.push(e); break; }
        case 'constrained.': constrained = this.T(this.image.token(arg).type); break;
        case 'newobj': st.push(this.newobj(this.image.token(arg), pop)); break;
        case 'ret': { const e = isSys(this.ret, 'Void') ? null : pop(); b.stmts.push({ s: 'ret', e: e && this.to(e, this.ret, 'assign') }); end = { k: 'stop' }; break; }
        case 'br': end = { k: 'goto', to: arg }; break;
        case 'leave': st.length = 0; end = { k: 'goto', to: arg, leave: true }; break;
        case 'brtrue': end = { k: 'if', c: this.truth(pop()), t: arg, f: x.end }; break;
        case 'brfalse': end = { k: 'if', c: not(this.truth(pop())), t: arg, f: x.end }; break;
        case 'switch': { const e = pop(), cases = new Map(); arg.forEach((to, i) => { if (to !== x.end) (cases.get(to) ?? cases.set(to, []).get(to)).push(i); }); end = { k: 'switch', e, cases: [...cases].map(([to, v]) => ({ to, v })), def: x.end }; break; }
        case 'ceq': case 'cgt': case 'cgt.un': case 'clt': case 'clt.un': { const r = pop(), l = pop(); st.push(this.compare(op, l, r)); break; }
        case 'neg': { const a = pop(); st.push(a.k === 'const' && typeof a.v === 'number' && a.v !== 0 ? { ...a, v: -a.v } : { k: 'un', op: '-', a: this.arith(a), t: this.arithType(a.t) }); break; }
        case 'not': { const a = pop(); st.push({ k: 'un', op: '~', a: this.isEnum(a.t) ? a : this.arith(a), t: this.isEnum(a.t) ? a.t : this.arithType(a.t) }); break; }
        case 'ldfld': case 'ldflda': case 'ldsfld': case 'ldsflda': {
          const f = this.image.token(arg), e = this.field(op.startsWith('lds') ? null : pop(), f);
          st.push(op.endsWith('a') && op !== 'ldfld' ? (e.k === 'this' ? e : { k: 'addr', a: e, t: { k: 'ref', el: e.t } }) : e); break;
        }
        case 'stfld': { const v = pop(), o = pop(); assign(this.field(o, this.image.token(arg)), v); break; }
        case 'stsfld': assign(this.field(null, this.image.token(arg)), pop()); break;
        case 'castclass': { const t = this.T(this.image.token(arg).type), a = pop(); st.push(sameType(a.t, t) ? a : { k: 'cast', a, t }); break; }
        case 'unbox.any': { const t = this.T(this.image.token(arg).type), a = pop(); st.push(a.k === 'box' && sameType(a.a.t, t) ? a.a : a.k === 'as' && sameType(a.t, t) && (t.k !== 'gp' ? !this.world.isValueType(t) || isSys(t.def, 'Nullable`1') : t.cls) ? { ...a, unboxed: true } : { k: 'cast', a: a.k === 'box' ? { k: 'cast', a: a.a, t: OBJ } : a.k === 'as' ? (a.a.k === 'box' ? { k: 'cast', a: a.a.a, t: OBJ } : t.k === 'gp' && !isSys(a.a.t, 'Object') ? { k: 'cast', a: a.a, t: OBJ } : a.a) : t.k === 'gp' && !isSys(a.t, 'Object') ? { k: 'cast', a, t: OBJ } : a, t }); break; }
        case 'unbox': { const t = this.T(this.image.token(arg).type); st.push({ k: 'addr', a: { k: 'cast', a: pop(), t }, t: { k: 'ref', el: t } }); break; }
        case 'isinst': { const t = this.T(this.image.token(arg).type); st.push({ k: 'as', a: this.unbox1(pop()), t }); break; }
        case 'box': { const t = this.T(this.image.token(arg).type), a = this.to(pop(), t); st.push({ k: 'box', a, t: OBJ }); break; }
        case 'newarr': { const t = this.T(this.image.token(arg).type); st.push({ k: 'newarr', el: t, n: this.dropWiden(pop()), t: { k: 'sz', el: t } }); break; }
        case 'ldlen': { const a = pop(); st.push({ k: 'len', a, t: NUINT }); break; }
        case 'ldelema': { this.T(this.image.token(arg).type); const i = pop(), a = pop(), e = this.elem(a, i, this.T(this.image.token(arg).type)); st.push({ k: 'addr', a: e, t: { k: 'ref', el: e.t } }); break; }
        case 'initobj': { const t = this.T(this.image.token(arg).type), a = this.deref(pop(), t); if (a.k === 'var' && !this.probing) a.v.shown = (a.v.shown ?? 0) + 1; if (!(a.k === 'var' && isClosureType(t))) assign(a, { k: 'default', t }); break; }
        case 'ldtoken': { const r = this.image.token(arg); st.push({ k: 'token', ref: r, t: sys(r.kind === 'type' ? 'RuntimeTypeHandle' : r.kind === 'field' ? 'RuntimeFieldHandle' : 'RuntimeMethodHandle') }); break; }
        case 'ldftn': st.push({ k: 'ftn', m: this.image.token(arg), t: NINT }); break;
        case 'ldvirtftn': { const m = this.image.token(arg); st.push({ k: 'ftn', m, obj: pop(), virt: true, t: NINT }); break; }
        case 'sizeof': st.push({ k: 'sizeof', of: this.T(this.image.token(arg).type), t: INT }); break;
        case 'localloc': this.root.unsafe = true; st.push({ k: 'stackalloc', n: this.dropWiden(pop()), t: { k: 'ptr', el: sys('Byte') } }); break;
        case 'throw': emit0(b, { s: 'throw', e: pop() }); end = { k: 'stop' }; break;
        case 'rethrow': b.stmts.push({ s: 'throw', e: null }); end = { k: 'stop' }; break;
        case 'endfinally': end = { k: 'goto', to: 'FIN' }; break;
        case 'endfilter': end = { k: 'stop' }; b.stmts.push({ s: 'ret', e: this.truth(pop()), filter: true }); break;
        default: throw new Unsupported(`IL opcode ${op}`);
      }
    }
    if (!end) { const last = b.il[b.il.length - 1]; if (!this.blocks.has(last.end)) throw new Unsupported('the method runs past its last instruction'); end = { k: 'goto', to: last.end }; }
    // Values left on the stack travel to every successor.
    const targets = end.k === 'goto' ? [end.to] : end.k === 'if' ? [end.f, end.t] : end.k === 'switch' ? [end.def, ...end.cases.map(c => c.to)] : [];
    if (end.k !== 'goto' && st.length && targets.length) {
      // The condition was computed after these values, so they are pinned to temporaries first.
      st.forEach((e, i) => { if (!['const', 'this'].includes(e.k) && !(e.k === 'var' && ['tmp', 'phi'].includes(e.v.kind))) { const tmp = this.newVar('tmp', e.t); b.stmts.push({ s: 'expr', e: { k: 'assign', l: V(tmp), r: e, t: e.t } }); st[i] = V(tmp); } });
    }
    for (const id of new Set(targets)) if (id !== 'FIN') this.flowTo(b, id, st, visitBlock);
    b.end = end; b.il = null;
  }

  // ------------------------------------------------------------------------------------------ building expressions
  dropWiden(e) { return e.k === 'cast' && (isSys(e.t, 'IntPtr') || isSys(e.t, 'UIntPtr')) ? e.a : e; }
  unbox1(e) { return e.k === 'box' ? e : e; }
  deref(a, t) {
    if (a.k === 'addr') return a.a;
    if (a.k === 'this') return { ...a, t: this.self };
    const el = a.t?.k === 'ref' || a.t?.k === 'ptr' ? a.t.el : null;
    const same = el && (!t || sameType(el, t) || !isNum(t) || isInt32ish(el) || this.isEnum(el));
    if (!el || el.k === 't' && isSys(el, 'Void') || !same) { this.root.unsafe = true; return { k: 'deref', a: el && t && !same ? { k: 'cast', a, t: { k: 'ptr', el: t } } : a, t: t ?? OBJ }; }
    if (a.t.k === 'ptr') this.root.unsafe = true;
    return { k: 'deref', a, t: el };
  }
  elem(a, i, t) { const el = a.t?.k === 'sz' ? a.t.el : t ?? OBJ; i = this.dropWiden(i); return { k: 'idx', a, i: [this.isEnum(i.t) ? { k: 'cast', a: i, t: INT } : i], t: el }; }
  arithType(t) { return isInt32ish(t) ? INT : this.isEnum(t) ? this.world.enumUnderlying(t) && isInt32ish(this.world.enumUnderlying(t)) ? INT : this.world.enumUnderlying(t) ?? INT : t; }
  /** A value as a number: enums and bools get an explicit conversion. */
  arith(e) { if (isSys(e.t, 'Boolean')) return this.to(e, INT); if (this.isEnum(e.t)) return { k: 'cast', a: e, t: this.arithType(e.t) }; return e; }
  retype(e, t) { return { ...e, t }; }
  unsign(e) {
    if (e.k === 'const') { if (typeof e.v === 'bigint') return C(BigInt.asUintN(64, e.v), ULONG); if (typeof e.v === 'number' && !isFloat(e.t)) return C(e.v >>> 0, UINT); }
    const t = this.arithType(e.t);
    if (isSys(t, 'Int32') && !isUnsigned(e.t)) return { k: 'cast', a: this.arith(e), t: UINT };
    if (isSys(t, 'Int64')) return { k: 'cast', a: e, t: ULONG };
    if (isSys(t, 'IntPtr')) return { k: 'cast', a: e, t: NUINT };
    return this.arith(e);
  }
  sign(e) {
    const t = this.arithType(e.t);
    if (isSys(t, 'UInt32')) return { k: 'cast', a: e, t: INT };
    if (isSys(t, 'UInt64')) return { k: 'cast', a: e, t: LONG };
    return e;
  }
  /** Make both operands one numeric type: C# would widen int with uint to long. */
  level(a, b) {
    const ta = this.arithType(a.t), tb = this.arithType(b.t);
    if (isFloat(ta) || isFloat(tb) || !isNum(ta) || !isNum(tb)) return [a, b, isSys(ta, 'Double') || isSys(tb, 'Double') ? F64 : isFloat(ta) ? ta : isFloat(tb) ? tb : ta?.k === 'ptr' ? ta : tb?.k === 'ptr' ? tb : ta];
    if (sameType(ta, tb)) return [a, b, ta];
    const has = n => isSys(ta, n) || isSys(tb, n);
    const pick = has('UInt64') ? ULONG : has('Int64') ? LONG : has('UIntPtr') ? NUINT : has('IntPtr') ? NINT : has('UInt32') ? UINT : INT;
    const fix = (e, t) => (sameType(t, pick) || (sameType(pick, UINT) && isUnsigned(e.t)) ? e : this.to(e, pick));
    return [fix(a, ta), fix(b, tb), pick];
  }
  math(op, a, b) {
    const un = op.endsWith('.un'), ovf = op.includes('.ovf'), base = op.split('.')[0], sym = MATH[base];
    // Values that are bool or enum on both sides keep their type for & | ^.
    if ('&|^'.includes(sym)) {
      if (isSys(a.t, 'Boolean') && (isSys(b.t, 'Boolean') || isC(b, 0) || isC(b, 1))) return bin(sym, a, this.to(b, BOOL), BOOL);
      if (isSys(b.t, 'Boolean') && (isC(a, 0) || isC(a, 1))) return bin(sym, this.to(a, BOOL), b, BOOL);
      if (this.isEnum(a.t) && (sameType(a.t, b.t) || b.k === 'const')) return bin(sym, a, this.to(b, a.t), a.t);
      if (this.isEnum(b.t) && a.k === 'const') return bin(sym, this.to(a, b.t), b, b.t);
    }
    if (a.t?.k === 'ptr' || b.t?.k === 'ptr' || a.t?.k === 'ref' || b.t?.k === 'ref') {
      // Pointer arithmetic in IL is in bytes.
      this.root.unsafe = true;
      const p = a.t?.k === 'ptr' || a.t?.k === 'ref' ? a : b, o = p === a ? b : a, bytes = { k: 'ptr', el: sys('Byte') };
      if (o.t?.k === 'ptr') return { k: 'cast', a: bin(sym, { k: 'cast', a, t: bytes }, { k: 'cast', a: b, t: bytes }, LONG), t: NINT };
      return { k: 'cast', a: bin(sym, { k: 'cast', a: p, t: bytes }, this.dropWiden(o), bytes), t: p.t.k === 'ptr' ? p.t : bytes };
    }
    if (base === 'shl' || base === 'shr') {
      const l = un ? this.unsign(a) : base === 'shr' ? this.sign(this.arith(a)) : this.arith(a), wide = isSys(this.arithType(l.t), 'Int64') || isSys(this.arithType(l.t), 'UInt64');
      // The compiler masks a variable shift count; C# does that by itself.
      const m = b.k === 'bin' && b.op === '&' && isC(b.b, wide ? 63 : 31) ? b.a : b;
      return bin(sym, l, this.to(this.arith(m), INT), un && isInt32ish(l.t) ? UINT : this.arithType(l.t));
    }
    a = this.arith(a); b = this.arith(b);
    if (un) { a = this.unsign(a); b = this.unsign(b); } else if (base === 'div' || base === 'rem' || (ovf && !un)) { a = this.sign(a); b = this.sign(b); }
    const [l, r, t] = this.level(a, b);
    if (l.k === 'const' && r.k === 'const' && typeof l.v === 'number' && typeof r.v === 'number' && isInt32ish(l.t) && isInt32ish(r.t) && ['add', 'sub'].includes(base)) return C(base === 'add' ? (l.v + r.v) | 0 : (l.v - r.v) | 0);
    if (!isFloat(t) && r.k === 'const' && base === 'add' && ((typeof r.v === 'number' && r.v < 0 && r.v > -2147483648) || (typeof r.v === 'bigint' && r.v < 0n && isSys(r.t, 'Int64')))) return bin('-', l, { ...r, v: -r.v }, t);
    return { ...bin(sym, l, r, t), ...(ovf ? { ovf: true } : {}) };
  }
  conv(op, a) {
    const ovf = op.includes('.ovf'), un = op.endsWith('.un'), name = op.replace('conv.', '').replace('ovf.', '').replace('.un', '');
    const t = { i1: sys('SByte'), u1: sys('Byte'), i2: sys('Int16'), u2: sys('UInt16'), i4: INT, u4: UINT, i8: LONG, u8: ULONG, r4: F32, r8: F64, r: F64, i: NINT, u: NUINT }[name];
    if (a.k === 'len') return isSys(t, 'Int32') ? { ...a, t: INT } : { k: 'cast', a: { ...a, t: INT }, t };
    if (isSys(a.t, 'Boolean')) a = this.to(a, INT);
    if (a.k === 'const' && typeof a.v === 'number' && !isFloat(a.t)) {
      if (isSys(t, 'Int64')) return C(BigInt(a.v), LONG);
      if (isSys(t, 'UInt64')) return C(BigInt(a.v >>> 0), ULONG);
      if (RANGE[t.name] && a.v >= RANGE[t.name][0] && a.v <= RANGE[t.name][1]) return C(a.v, t);
      if (isSys(t, 'UInt32')) return C(a.v >>> 0, UINT);
    }
    const from = this.arithType(a.t);
    if (name === 'r' || (un && name[0] !== 'r')) a = this.unsign(a);
    else if (isFloat(t)) a = this.sign(a);
    else if (name === 'i8' && isSys(from, 'UInt32')) a = { k: 'cast', a, t: INT };
    else if (name === 'u8' && isSys(from, 'Int32') && !isUnsigned(a.t)) a = { k: 'cast', a: this.arith(a), t: UINT };
    if (sameType(a.t, t) || (isSys(t, 'Int32') && isInt32ish(a.t) && !isUnsigned(a.t))) return a;
    if (a.t?.k === 'ref' && (name === 'u' || name === 'i')) return { ...a, t: { k: 'ptr', el: a.t.el } };
    if (a.t?.k === 'ptr' && (name === 'u' || name === 'i')) return a;
    // (byte)(x & 0xff) and double casts that change nothing
    if (a.k === 'cast' && a.num && isInt32ish(a.t) && RANGE[a.t.name] && RANGE[t.name] && RANGE[a.t.name][0] <= RANGE[t.name][0] && RANGE[a.t.name][1] >= RANGE[t.name][1]) a = a.a;
    return { k: 'cast', a, t, num: true, ...(ovf ? { ovf: true } : {}) };
  }
  compare(op, a, b) {
    if (a.k === 'len') a = { ...a, t: INT };
    if (b.k === 'len') b = { ...b, t: INT };
    const un = op.endsWith('.un'), base = op.replace('.un', '');
    const isNull = e => isC(e, null), refish = e => e.k !== 'const' && !isNum(e.t) && !isSys(e.t, 'Boolean') && !this.isEnum(e.t);
    if (base === 'cgt' && un && (isNull(b) || (isC(b, 0) && refish(a)))) return this.truth(a);
    if (base === 'clt' && un && isNull(a)) return this.truth(b);
    if (base === 'ceq' || base === 'beq' || base === 'bne') {
      const eq = base !== 'bne';
      if (isC(b, 0) && isSys(a.t, 'Boolean')) return eq ? not(a) : a;
      if (isC(b, 1) && isSys(a.t, 'Boolean')) return eq ? a : not(a);
      if (isC(b, 0) && !isNum(a.t) && !this.isEnum(a.t)) return eq ? not(this.truth(a)) : this.truth(a);
      if (isNull(b)) return eq ? not(this.truth(a)) : this.truth(a);
      return this.cmp(eq ? '==' : '!=', a, b);
    }
    const float = isFloat(a.t) || isFloat(b.t);
    const sym = { cgt: '>', clt: '<', bgt: '>', blt: '<', bge: '>=', ble: '<=' }[base];
    // On floats .un means "or not comparable", which only the negation of the opposite test keeps for NaN.
    if (un && float) return { k: 'un', op: '!', a: this.cmp(NEG[sym], a, b), t: BOOL };
    if (un) { if (isC(b, 0) && sym === '>') return this.cmp('!=', a, b); if (isC(b, 0) && sym === '<=') return this.cmp('==', a, b); if (!this.isEnum(a.t) || !this.isEnum(b.t)) { a = this.unsign(a); b = this.unsign(b); } } else if (!this.isEnum(a.t) && !this.isEnum(b.t)) { a = this.sign(a); b = this.sign(b); }
    return this.cmp(sym, a, b);
  }
  cmp(op, a, b) {
    if ((a.k === 'box' || b.k === 'box') && !isC(a, null) && !isC(b, null)) { const o = e => (e.k === 'box' ? { k: 'cast', a: e.a, t: OBJ } : e); return bin(op, o(a), o(b), BOOL); }
    if (a.k === 'const' && b.k !== 'const' && a.v !== null) return this.cmp({ '<': '>', '>': '<', '<=': '>=', '>=': '<=' }[op] ?? op, b, a);
    if (this.isEnum(a.t) && !sameType(a.t, b.t)) b = this.to(b, a.t);
    else if (this.isEnum(b.t) && !sameType(a.t, b.t)) a = this.to(a, b.t);
    else if (isSys(a.t, 'Char') && b.k === 'const') b = this.to(b, CHAR);
    else if (isSys(a.t, 'Boolean') !== isSys(b.t, 'Boolean')) { a = this.arith(a); b = this.arith(b); } else if (isNum(a.t) && isNum(b.t)) [a, b] = this.level(a, b);
    else if (!isNum(a.t) && !isNum(b.t) && a.t?.k !== 'ptr' && this.world.resolve(a.t) && !this.isEnum(a.t) && !isSys(a.t, 'Boolean') && !isSys(a.t, 'Object') && a.v !== null && b.v !== null) {
      // Identity, not an overloaded ==.
      if (this.hasOperator(a.t, op) || this.hasOperator(b.t, op)) a = { k: 'cast', a, t: OBJ };
    }
    // x - y == 0 stays; (a == b) == true was folded earlier
    return bin(op, a, b, BOOL);
  }
  hasOperator(t, op) {
    const name = op === '==' ? 'op_Equality' : 'op_Inequality';
    if (this.world.isDelegate(t)) return false;
    for (let c = t, i = 0; c && i < 16; i++) { const d = this.world.resolve(c); if (!d) return false; if (d.image.range(2, d.row, 5, 6).some(m => d.image.s(6, m, 3) === name)) return true; c = this.world.base(c); }
    return false;
  }
  /** An expression used as a condition. */
  truth(e) {
    if (e.k === 'as' && !e.unboxed) return { k: 'is', a: e.a, of: e.t, t: BOOL };
    if (isSys(e.t, 'Boolean')) return e;
    if (e.k === 'const') return C(e.v !== null && e.v !== 0 && e.v !== 0n, BOOL);
    if (e.k === 'len') return bin('!=', { ...e, t: INT }, C(0), BOOL);
    if (e.k === 'cond') return { ...e, a: this.truth(e.a), b: this.truth(e.b), t: BOOL };
    if (isNum(e.t)) return bin('!=', e, isSys(e.t, 'Int64') || isSys(e.t, 'UInt64') ? C(0n, e.t) : C(0), BOOL);
    if (this.isEnum(e.t)) return bin('!=', e, this.to(C(0), e.t), BOOL);
    if (e.k === 'box') return bin('!=', e.a, NULL, BOOL);
    if (e.t?.k === 'ref') return bin('!=', { ...e }, NULL, BOOL);
    // A value type of an assembly that is not here, tested against zero: an enum.
    if (e.t?.k === 't' && e.t.vt && !this.world.resolve(e.t)) return bin('!=', e, C(0), BOOL);
    return bin('!=', !e.t || isSys(e.t, 'Object') || isSys(e.t, 'String') || e.t.k !== 't' || !this.hasOperator(e.t, '==') ? e : { k: 'cast', a: e, t: OBJ }, NULL, BOOL);
  }
  /** Convert an expression to the type its place needs. how: 'assign' may rely on implicit conversions; 'arg' may not. */
  to(e, t, how = 'assign') {
    if (!t || !e || sameType(e.t, t)) return e;
    if (e.k === 'len' && isInt32ish(t)) return { ...e, t: INT };
    if (e.k === 'const') {
      if (e.v === null) return e;
      if (typeof e.v === 'number' && !isFloat(e.t)) {
        if (isSys(t, 'Boolean')) return C(e.v !== 0, BOOL);
        if (isSys(t, 'Char') && e.v >= 0 && e.v < 65536) return C(e.v, CHAR);
        if (isSys(t, 'UInt32')) return C(e.v >>> 0, UINT);
        if (RANGE[t.name] && t.ns === 'System' && e.v >= RANGE[t.name][0] && e.v <= RANGE[t.name][1]) return C(e.v, t);
        if (isSys(t, 'Byte') || isSys(t, 'UInt16')) return C(e.v & RANGE[t.name][1], t);
        if (isSys(t, 'UInt64')) return C(BigInt(e.v >>> 0), ULONG);
        if (isSys(t, 'Int64')) return C(BigInt(e.v), LONG);
        if (this.isEnum(t) || (t.k === 't' && t.vt && !isNum(t) && t.ns !== 'System')) return { ...C(e.v, t), enum: true };
        if (t.k === 'ptr' && e.v === 0) return NULL;
        if (isSys(t, 'IntPtr') || isSys(t, 'UIntPtr')) return { k: 'cast', a: e, t };
        return e;
      }
      if (typeof e.v === 'bigint') { if (isSys(t, 'UInt64')) return C(BigInt.asUintN(64, e.v), ULONG); if (isSys(t, 'Int64')) return C(BigInt.asIntN(64, e.v), LONG); if (this.isEnum(t)) return { ...C(e.v, t), enum: true }; }
      if (typeof e.v === 'boolean' && isInt32ish(t)) return C(e.v ? 1 : 0, INT);
      if (isFloat(t) && isFloat(e.t)) return isSys(t, 'Double') ? C(e.v, F64) : { k: 'cast', a: e, t };
      return e;
    }
    if (e.k === 'cond') return { ...e, a: this.to(e.a, t, how), b: this.to(e.b, t, how), t };
    if (e.k === 'coalesce') return e;
    if (isSys(t, 'Boolean')) return isNum(e.t) || this.isEnum(e.t) ? this.truth(e) : e;
    if (isSys(e.t, 'Boolean') && (isNum(t) || this.isEnum(t))) return e.k === 'cond' ? e : { k: 'cond', c: e, a: this.to(C(1), t), b: this.to(C(0), t), t: isNum(t) ? t : t };
    const en = this.isEnum(e.t), tn = this.isEnum(t);
    if (en && tn) return { k: 'cast', a: e, t };
    if (en !== tn && (isNum(e.t) || isNum(t))) return { k: 'cast', a: e.k === 'cast' && e.num && isNum(e.t) ? e.a : e, t };
    if (isNum(e.t) && isNum(t)) {
      if (e.k === 'cast' && e.num && how === 'assign' && this.widens(e.a.t, t) && this.widens(e.t, t)) return this.to(e.a, t, how);
      if (this.widens(e.t, t) && how === 'assign') return e;
      return { k: 'cast', a: e, t, num: true };
    }
    if (e.k === 'dlg') return { ...e, t: this.world.isDelegate(t) === false || isSys(t, 'Object') || isSys(t, 'Delegate') || isSys(t, 'MulticastDelegate') ? e.t : e.t, bare: !isSys(t, 'Object') && !isSys(t, 'Delegate') && !isSys(t, 'MulticastDelegate') };
    if (e.t?.k === 't' && e.t.vt && isNum(t) && !this.world.resolve(e.t)) return { k: 'cast', a: e, t }; // an enum of an assembly that is not here
    return e;
  }
  widens(a, b) {
    if (sameType(a, b)) return true;
    if (!isNum(a) || !isNum(b)) return false;
    const to = { SByte: 'Int16 Int32 Int64 Single Double IntPtr', Byte: 'Int16 UInt16 Int32 UInt32 Int64 UInt64 Single Double IntPtr UIntPtr', Int16: 'Int32 Int64 Single Double IntPtr', UInt16: 'Int32 UInt32 Int64 UInt64 Single Double IntPtr UIntPtr', Char: 'UInt16 Int32 UInt32 Int64 UInt64 Single Double', Int32: 'Int64 Single Double IntPtr', UInt32: 'Int64 UInt64 Single Double UIntPtr', Int64: 'Single Double', UInt64: 'Single Double', Single: 'Double', IntPtr: 'Int64', UIntPtr: 'UInt64' }[a.name];
    return !!to && to.split(' ').includes(b.name);
  }

  // ------------------------------------------------------------------------------------------ members
  field(obj, f) {
    const declArgs = f.decl.k === 'inst' ? f.decl.args.map(a => this.T(a)) : this.targs, t = subst(f.type, declArgs);
    if (obj) {
      if (obj.k === 'addr') obj = obj.a;
      else if (obj.t?.k === 'ref' || obj.t?.k === 'ptr') obj = this.deref(obj);
      // Fields of a closure or a state machine are the variables of the method the author wrote.
      const owner = obj.t;
      if (obj.k === 'this' && this.fieldMap) { const m = this.fieldMap(f, t); if (m) return m; }
      if (isClosureType(owner) || isClosureType(f.decl)) return this.captured(isClosureType(owner) ? owner : f.decl, f, t);
    }
    return { k: 'field', obj, f, t, decl: this.T(f.decl) };
  }
  captured(host, f, t) {
    if (/^<>\d+__this$|^<>f__this$/.test(f.name) || f.name === '<>4__this') return { k: 'this', t };
    // A captured parameter is the parameter itself.
    for (let b = this; b; b = b.parent) { const p = b.params.find(x => x.name === f.name && sameType(x.t, t)); if (p) return V(p); }
    const id = `${fullName(host.k === 'inst' ? host.def : host)}::${f.name}`, map = this.root.closures;
    let v = map.get(id);
    if (!v) map.set(id, v = this.newVar('cap', t, { hint: f.name.replace(/^<([^>]*)>.*/, '$1').replace(/^CS\$.*/, 'scope'), host: fullName(host.k === 'inst' ? host.def : host) }));
    return V(v);
  }
  call(m, virt, constrained, pop) {
    if (m.kind !== 'method') throw new Unsupported('call through a token that is not a method');
    const n = m.sig.params.length, args = [];
    const declArgs = m.decl.k === 'inst' ? m.decl.args.map(a => this.T(a)) : [], margs = (m.margs ?? []).map(a => this.T(a));
    const ptypes = m.sig.params.map(t => subst(t, declArgs, margs)), ret = subst(m.sig.ret, declArgs, margs);
    for (let i = 0; i < n; i++) args.unshift(pop());
    let obj = m.sig.hasThis ? pop() : null;
    const def = this.world.methodDef(m), pinfo = def?.row ? def.image.params(def.row) : [];
    const name = m.name, decl = m.decl.k === 'inst' ? { ...m.decl, args: declArgs } : m.decl, dn = fullName(m.decl.k === 'inst' ? m.decl.def : m.decl);
    for (let i = 0; i < n; i++) {
      const pt = ptypes[i];
      if (pt.k === 'ref') {
        const fl = pinfo[i + 1]?.flags ?? 0;
        const guess = !def && (/^Try/.test(name) || /^(Raycast|SphereCast|Linecast|CapsuleCast|BoxCast|TryGetComponent|SamplePosition|DivRem|SinCos)$/.test(name) || (/^(TryGetValue|TryParse)$/.test(name)));
        args[i] = { k: 'mkref', a: args[i].k === 'addr' ? args[i].a : this.deref(args[i], pt.el), how: (fl & 3) === 2 || guess ? 'out' : (fl & 3) === 1 ? 'in' : 'ref', t: pt };
      } else args[i] = this.to(args[i], pt, 'arg');
    }
    if (obj) {
      if (constrained) obj = obj.k === 'addr' ? obj.a : this.deref(obj, constrained);
      else if (obj.k === 'addr') obj = obj.a;
      else if (obj.t?.k === 'ref' || obj.t?.k === 'ptr') obj = this.deref(obj);
      if (obj.k === 'box') obj = { k: 'cast', a: obj.a, t: isSys(decl, 'Object') || isSys(decl, 'ValueType') || isSys(decl, 'Enum') ? null : decl };
      if (obj.k === 'cast' && obj.t === null) obj = obj.a;
    }
    const mk = extra => ({ k: 'call', m, def, obj, args, t: ret, margs, decl, virt, ptypes, ...extra });
    // ---- arrays with more than one dimension
    if (m.decl.k === 'arr') {
      if (name === 'Get') return { k: 'idx', a: obj, i: args, t: m.decl.el && this.T(m.decl.el) };
      if (name === 'Set') return { k: 'assign', l: { k: 'idx', a: obj, i: args.slice(0, -1), t: this.T(m.decl.el) }, r: this.to(args[n - 1], this.T(m.decl.el)), t: VOID };
      if (name === 'Address') { const el = this.T(m.decl.el); return { k: 'addr', a: { k: 'idx', a: obj, i: args, t: el }, t: { k: 'ref', el } }; }
    }
    if (name === '.ctor') {
      if (obj?.k === 'this') return { k: 'ctorcall', base: !sameType(this.world.resolve(m.decl) ?? decl, this.world.resolve(this.self) ?? this.self) && fullName(m.decl.k === 'inst' ? m.decl.def : m.decl) !== fullName(this.self.k === 'inst' ? this.self.def : this.self), args, ptypes, def, t: VOID };
      return { k: 'assign', l: obj, r: { k: 'new', m, def, args, ptypes, t: decl }, t: VOID };
    }
    if (dn === 'System.Runtime.CompilerServices.RuntimeHelpers' && name === 'InitializeArray') return { k: 'initarr', a: args[0], ref: args[1], t: VOID };
    if (dn === 'System.Type' && name === 'GetTypeFromHandle' && args[0].k === 'token' && args[0].ref.kind === 'type') return { k: 'typeof', of: this.T(args[0].ref.type), t: ret };
    if (dn === 'System.Activator' && name === 'CreateInstance' && margs.length === 1 && !n && margs[0].k === 'gp') return { k: 'new', m, args: [], ptypes: [], t: margs[0] };
    if (dn === 'System.String' && name === 'Concat' && n >= 2 && ptypes.every(t => isSys(t, 'String') || isSys(t, 'Object'))) return this.concat(args);
    // ---- operators
    if (!obj && n === 2 && OPS[name]) return { k: 'bin', op: OPS[name], a: args[0], b: args[1], t: ret, user: true };
    if (!obj && n === 1 && UNOPS[name]) return { k: 'un', op: UNOPS[name], a: args[0], t: ret, user: true };
    if (!obj && n === 1 && (name === 'op_Implicit' || name === 'op_Explicit')) return { k: 'cast', a: args[0], t: ret, user: name === 'op_Implicit' ? 'implicit' : 'explicit' };
    if (!obj && n === 1 && (name === 'op_Increment' || name === 'op_Decrement')) return bin(name === 'op_Increment' ? '+' : '-', args[0], C(1), ret);
    if (!obj && n === 1 && name === 'op_True') return { ...args[0], t: BOOL };
    // ---- properties and events
    const special = def ? !!(def.flags & 0x800) : !m.row;
    const pm = special && /^(get|set|add|remove)_(.+)$/.exec(name.slice(name.lastIndexOf('.') + 1));
    if (pm) {
      const [, kind, pname] = pm, indexer = this.isIndexer(m, def, pname, kind, n);
      if (kind === 'get' && !isSys(ret, 'Void') && (n === 0 || indexer)) return { k: 'prop', obj, name: indexer ? null : pname, args, m, def, decl, virt, ptypes, t: ret };
      if (kind === 'set' && isSys(ret, 'Void') && n >= 1 && (n === 1 || indexer)) { const pt = ptypes[n - 1]; return { k: 'assign', l: { k: 'prop', obj, name: indexer && n > 1 ? null : pname, args: args.slice(0, -1), m, def, decl, virt, ptypes, t: pt }, r: this.to(args[n - 1], pt), t: VOID }; }
      if ((kind === 'add' || kind === 'remove') && n === 1) return { k: 'compound', op: kind === 'add' ? '+' : '-', l: { k: 'prop', obj, name: pname, args: [], m, def, decl, virt, ptypes, t: ptypes[0] }, r: this.to(args[0], ptypes[0]), t: VOID, event: true };
    }
    if (name === 'Invoke' && obj && (this.world.isDelegate(m.decl) || (!def && /^(Action|Func|EventHandler|UnityAction|Predicate|Comparison|Converter)(`\d+)?$/.test((m.decl.def ?? m.decl).name ?? '')))) return { k: 'invoke', obj, args, ptypes, t: ret };
    // Local functions take their captured variables as trailing ref arguments.
    if (/^<.*>g__/.test(name) && m.row && m.image === this.image && !this.probing) return this.localFunction(m, obj, args, ptypes, ret, margs);
    return mk({});
  }
  isIndexer(m, def, pname, kind, n) {
    if (kind === 'get' ? n === 0 : n === 1) return false;
    if (pname === 'Item' || pname === 'Chars') return true;
    return !!def;
  }
  concat(args) {
    let e = args[0];
    // `"a" + i` compiles to i.ToString(); for numbers the text is the same without it.
    const strip = x => (x.k === 'box' || x.k === 'text' ? x.a : this.plainText(x));
    const parts = args.map(strip);
    if (!isSys(parts[0].t, 'String') && !isSys(parts[1].t, 'String')) parts.unshift(C('', STR));
    e = parts[0];
    for (const p of parts.slice(1)) e = bin('+', e, p, STR);
    return e;
  }
  plainText(x) {
    if (x.k !== 'call' || x.m.name !== 'ToString' || x.args.length || !x.obj || !(isNum(x.obj.t) || isSys(x.obj.t, 'Boolean')) || isSys(x.obj.t, 'Char')) return x;
    if (x.obj.k === 'var' && !this.probing && !x.shown) { x.obj.v.shown = (x.obj.v.shown ?? 0) + 1; x.shown = true; }
    return x.obj;
  }
  newobj(m, pop) {
    const n = m.sig.params.length, args = [];
    const declArgs = m.decl.k === 'inst' ? m.decl.args.map(a => this.T(a)) : [];
    const ptypes = m.sig.params.map(t => subst(t, declArgs)), decl = this.T(m.decl);
    for (let i = 0; i < n; i++) args.unshift(pop());
    if (m.decl.k === 'arr') return { k: 'newarr', el: this.T(m.decl.el), n: args[0], dims: args, t: decl };
    if (n === 2 && args[1].k === 'ftn') return this.delegate(decl, args[0], args[1]);
    const def = this.world.methodDef(m);
    args.forEach((a, i) => { args[i] = ptypes[i].k === 'ref' ? { k: 'mkref', a: a.k === 'addr' ? a.a : this.deref(a), how: 'ref', t: ptypes[i] } : this.to(a, ptypes[i], 'arg'); });
    if (isClosureType(decl)) return { k: 'closure', host: fullName(decl.k === 'inst' ? decl.def : decl), caps: this.root.closures, t: decl };
    if (n === 1 && decl.k === 'inst' && isSys(decl.def, 'Nullable`1')) return { k: 'new', m, def, args, ptypes, t: decl, nullable: true };
    return { k: 'new', m, def, args, ptypes, t: decl };
  }
  /** A delegate over a compiler-generated method is a lambda; anything else is a method group. */
  delegate(t, obj, ftn) {
    const m = ftn.m;
    if (!this.probing && m.row && m.image === this.image && generated(m.name) && !/^<.*>g__/.test(m.name) && this.depth() < 12) {
      const host = this.image.typeDef(this.image.ownerOfMethod(m.row));
      const sub = new Body(this.dec, this.image, m.row, { root: this.root });
      if (isClosureType(host)) sub.fieldMap = (f, ft) => (this.ownedBy(f, host) ? this.captured(host, f, ft) : null);
      sub.parent = this; sub.lambda = true;
      if (m.decl.k === 'inst') sub.targs = m.decl.args.map(a => this.T(a));
      if (m.margs?.length) sub.margs = m.margs.map(a => this.T(a));
      if (isClosureType(host) || isLambdaHost(host)) sub.selfIsClosure = true;
      sub.params.forEach(p => { p.t = sub.T(this.image.methodSig(m.row).params[p.index]); });
      sub.ret = sub.T(m.sig.ret);
      const body = sub.run();
      return { k: 'lambda', params: sub.params, body, t, ret: sub.ret, async: !!sub.isAsync };
    }
    if (obj?.k === 'box') obj = obj.a;
    return { k: 'dlg', obj: isC(obj, null) ? null : obj, m, virt: !!ftn.virt, margs: (m.margs ?? []).map(a => this.T(a)), decl: this.T(m.decl), t };
  }
  ownedBy(f, host) { return fullName(f.decl.k === 'inst' ? f.decl.def : f.decl) === fullName(host); }
  depth() { let n = 0; for (let b = this; b; b = b.parent) n++; return n; }
  localFunction(m, obj, args, ptypes, ret, margs) {
    const root = this.root, name = /^<.*>g__([^|]+)\|/.exec(m.name)?.[1] ?? 'Local';
    const keep = ptypes.map(t => !(t.k === 'ref' && isClosureType(t.el)));
    let fn = root.localFns.find(f => f.row === m.row);
    if (!fn) {
      const sub = new Body(this.dec, this.image, m.row, { root });
      const host = this.image.typeDef(this.image.ownerOfMethod(m.row));
      if (isClosureType(host)) sub.fieldMap = (f, ft) => (this.ownedBy(f, host) ? this.captured(host, f, ft) : null);
      sub.parent = this;
      fn = { row: m.row, v: this.newVar('fn', null, { name }), params: null, ret: null, body: [], margs: sub.margs, attrs: null };
      root.localFns.push(fn);
      fn.ret = sub.ret; fn.params = sub.params.filter((p, i) => keep[i]); fn.body = sub.run(); fn.async = sub.isAsync;
    }
    return { k: 'invoke', obj: { k: 'fnref', fn, t: ret }, args: args.filter((a, i) => keep[i]), ptypes: ptypes.filter((t, i) => keep[i]), t: ret, margs };
  }

  // ------------------------------------------------------------------------------------------ flow graph passes
  preds() {
    const p = new Map([...this.blocks.keys()].map(k => [k, []]));
    for (const b of this.blocks.values()) for (const s of this.succs(b)) p.get(s)?.push(b.id);
    return p;
  }
  succs(b) { const e = b.end; return e.k === 'goto' ? [e.to] : e.k === 'if' ? [e.t, e.f] : e.k === 'switch' ? [...new Set([e.def, ...e.cases.map(c => c.to)])] : []; }
  roots() { return [this.entry ?? 0, ...this.eh.flatMap(h => (h.dead ? [] : [h.handler, ...(h.flags === 1 ? [h.token] : [])]))]; }
  prune() {
    const seen = new Set(), work = this.roots();
    // A handler lives only while its protected range does.
    while (work.length) { const id = work.pop(); if (seen.has(id) || !this.blocks.has(id)) continue; seen.add(id); work.push(...this.succs(this.blocks.get(id))); }
    for (const id of [...this.blocks.keys()]) if (!seen.has(id)) this.blocks.delete(id);
  }
  /** `V = x; goto L; … L: return V` → `return x`, so code reads as it was written. */
  propagateReturns() {
    for (let round = 0; round < 4; round++) {
      let changed = false;
      for (const b of this.blocks.values()) {
        if (b.end.k !== 'goto' || b.end.to === 'FIN') continue;
        const t = this.blocks.get(b.end.to);
        if (!t || t === b || t.end.k !== 'stop' || t.stmts.length !== 1 || t.stmts[0].s !== 'ret' || t.stmts[0].filter || (b.region.includes('t') && b.region !== t.region && !b.end.leave)) continue;
        const r = t.stmts[0].e;
        if (r && r.k !== 'var' && r.k !== 'const') continue;
        b.stmts.push({ s: 'ret', e: r && { ...r } }); b.end = { k: 'stop' }; changed = true;
      }
      if (!changed) break;
    }
    // the value just stored
    for (const b of this.blocks.values()) {
      const n = b.stmts.length, last = b.stmts[n - 1], prev = b.stmts[n - 2];
      if (last?.s === 'ret' && last.e?.k === 'var' && last.e.v.kind !== 'arg' && !last.e.v.addr && prev?.s === 'expr' && prev.e.k === 'assign' && isV(prev.e.l, last.e.v)) { last.e = prev.e.r; b.stmts.splice(n - 2, 1); }
    }
    this.prune();
  }
  count() {
    const uses = new Map(), defs = new Map(), bump = (m, v) => m.set(v, (m.get(v) ?? 0) + 1);
    const ex = e => visit(e, x => { if (x.k === 'var') bump(uses, x.v); if (x.k === 'assign' && x.l.k === 'var') { bump(defs, x.l.v); uses.set(x.l.v, (uses.get(x.l.v) ?? 0) - 1); } if (x.k === 'lambda' || x.k === 'fnref') { const body = x.k === 'lambda' ? x.body : x.fn.body; if (x.k === 'lambda') eachStmt(body, s => slots(s).forEach(([o, k]) => ex(o[k]))); } });
    for (const b of this.blocks.values()) { for (const s of b.stmts) slots(s).forEach(([o, k]) => ex(o[k])); if (b.end.c) ex(b.end.c); if (b.end.e) ex(b.end.e); }
    return { uses, defs };
  }
  reduce() {
    this.prune();
    for (let round = 0; round < 60; round++) {
      const a = this.inlineAll(), b = this.mergeStraight(), c = this.foldConditions();
      if (!a && !b && !c) break;
    }
  }
  mergeStraight() {
    let changed = false;
    const preds = this.preds(), protect = new Set(this.roots());
    for (const h of this.eh) if (!h.dead) protect.add(h.try);
    for (const id of [...this.blocks.keys()]) {
      const b = this.blocks.get(id);
      if (!b) continue;
      for (;;) {
        if (b.end.k === 'if' && b.end.c.k === 'const') { b.end = { k: 'goto', to: b.end.c.v ? b.end.t : b.end.f }; changed = true; this.dirty = true; }
        if (b.end.k !== 'goto') break;
        const t = this.blocks.get(b.end.to);
        if (!t || t === b || protect.has(t.id) || preds.get(t.id).length !== 1 || t.region !== b.region) break;
        for (const s of t.stmts) b.stmts.push(s);
        b.end = t.end; this.blocks.delete(t.id);
        for (const s of this.succs(b)) { const p = preds.get(s); if (p) p[p.indexOf(t.id)] = b.id; }
        changed = true;
      }
    }
    // Empty blocks that only jump on: send their predecessors straight to the target.
    for (const b of this.blocks.values()) {
      const skip = id => { let n = 0; for (let t = this.blocks.get(id); t && !t.stmts.length && t.end.k === 'goto' && t.end.to !== 'FIN' && t !== b && !protect.has(t.id) && t.region === b.region && this.blocks.get(t.end.to)?.region === t.region && n < 50; t = this.blocks.get(id)) { id = t.end.to; n++; } return id; };
      const e = b.end;
      if (e.k === 'goto' && e.to !== 'FIN') { const n = skip(e.to); if (n !== e.to) { e.to = n; changed = true; } } else if (e.k === 'if') { const t = skip(e.t), f = skip(e.f); if (t !== e.t || f !== e.f) { e.t = t; e.f = f; changed = true; } } else if (e.k === 'switch') { for (const c of e.cases) { const n = skip(c.to); if (n !== c.to) { c.to = n; changed = true; } } const n = skip(e.def); if (n !== e.def) { e.def = n; changed = true; } }
    }
    if (this.dirty) { this.dirty = false; }
    if (changed) this.prune();
    return changed;
  }
  inlineAll() {
    let changed = false;
    const { uses, defs } = this.count();
    for (const b of this.blocks.values()) if (this.inlineBlock(b.stmts, b.end, uses, defs)) changed = true;
    return changed;
  }
  /** Move single-use temporaries into the expression that uses them when the order of evaluation stays the same. */
  inlineBlock(list, end, uses, defs) {
    let changed = false;
    for (let i = list.length - 1; i >= 0; i--) {
      const s = list[i];
      if (s.s !== 'expr' || s.e.k !== 'assign' || s.e.l.k !== 'var') continue;
      const v = s.e.l.v, r = s.e.r, u = uses.get(v) ?? 0, d = defs.get(v) ?? 0, temp = v.kind === 'tmp' || v.kind === 'phi' || (v.auto && u === 1);
      if (r.k === 'var' && r.v === v) { list.splice(i, 1); changed = true; continue; }
      if (v.addr || d !== 1) continue;
      if (u === 0) { if (temp) { if (effects(r).impure) list[i] = { s: 'expr', e: r }; else list.splice(i, 1); changed = true; } continue; }
      const holder = i + 1 < list.length ? slots(list[i + 1])[0] : end.k === 'if' ? [end, 'c'] : end.k === 'switch' ? [end, 'e'] : null;
      // copies of this, a constant or an unchanged argument
      if (temp && (['const', 'this'].includes(r.k) || (r.k === 'var' && ['tmp', 'phi'].includes(r.v.kind) && !r.v.addr && defs.get(r.v) === 1 && sameType(r.v.t, v.t)))) { this.replaceVar(v, r); list.splice(i, 1); changed = true; continue; }
      // `t = value; x = t; use(t)`: the variable the author named carries on
      if (temp && u > 1 && i + 1 < list.length) {
        const n = list[i + 1];
        if (n.s === 'expr' && n.e.k === 'assign' && n.e.l.k === 'var' && n.e.l.v.kind !== 'phi' && !n.e.l.v.addr && this.sameValue(n.e.r, v) && sameType(n.e.l.v.t, v.t) && this.onlyIn(v, list, i + 2, end, uses.get(v) - 1, n.e.l.v)) {
          const nv = n.e.l.v, sub = e => mapE(e, x => (isV(x, v) ? V(nv) : x));
          for (let j = i + 2; j < list.length; j++) for (const [o, k] of slots(list[j])) o[k] = sub(o[k]);
          if (end.c) end.c = sub(end.c); if (end.e) end.e = sub(end.e);
          list[i + 1] = { s: 'expr', e: { ...n.e, r } }; list.splice(i, 1); uses.set(nv, (uses.get(nv) ?? 0) + uses.get(v) - 1); changed = true; continue;
        }
      }
      // `t = value; this.f = t; use(t)` → `use(this.f = value)`
      if (temp && u === 2 && i + 1 < list.length) {
        const n = list[i + 1], h = i + 2 < list.length ? slots(list[i + 2])[0] : end.k === 'if' ? [end, 'c'] : end.k === 'switch' ? [end, 'e'] : null;
        if (h && n.s === 'expr' && n.e.k === 'assign' && isV(n.e.r, v) && ['field', 'prop', 'idx'].includes(n.e.l.k) && !this.hasImpure(n.e.l) && this.inlineInto(h, v, { k: 'assign', l: n.e.l, r, t: v.t })) { list.splice(i, 2); uses.set(v, 0); defs.set(v, 0); changed = true; continue; }
      }
      if (u !== 1 || !holder) continue;
      if (!temp) {
        // A named local goes only when the next thing is `return x`, `if (x)` or `switch (x)`: that is how debug builds store them.
        const next = list[i + 1], direct = next ? next.s === 'ret' && isV(next.e, v) : (end.k === 'if' && (isV(end.c, v) || (end.c.k === 'un' && isV(end.c.a, v)))) || (end.k === 'switch' && isV(end.e, v));
        const passes = next?.s === 'expr' && next.e.k === 'assign' && next.e.phi && isV(next.e.r, v);
        const step = next?.s === 'expr' && next.e.k === 'assign' && next.e.r.k === 'bin' && isV(next.e.r.a, v) && next.e.r.b.k === 'const' && key(next.e.l) === key(r) && !key(r).includes('?');
        if (!(direct || step || passes) || v.kind !== 'local') continue;
      }
      if (this.inlineInto(holder, v, r)) { list.splice(i, 1); uses.set(v, 0); defs.set(v, 0); changed = true; continue; }
      // A value nothing in between can change may skip over statements.
      if (temp && i + 2 <= list.length) {
        const fx = effects(r);
        if (!fx.impure && !fx.reads && !fx.throws) {
          for (let j = i + 1; j <= list.length; j++) {
            const h = j < list.length ? slots(list[j])[0] : end.k === 'if' ? [end, 'c'] : end.k === 'switch' ? [end, 'e'] : null;
            if (!h) break;
            if (this.inlineInto(h, v, r)) { list.splice(i, 1); uses.set(v, 0); defs.set(v, 0); changed = true; break; }
            const w = effects(h[0][h[1]]);
            if ([...fx.vars].some(x => w.writes.has(x)) || w.vars.has(v)) break;
          }
        }
      }
    }
    return changed;
  }
  sameValue(e, v) { return isV(e, v); }
  onlyIn(v, list, from, end, want, target) {
    let n = 0, ok = true;
    const scan = e => visit(e, x => { if (isV(x, v)) n++; if (['assign', 'compound', 'incdec'].includes(x.k) && isV(x.l, target)) ok = n >= want ? ok : false; });
    for (let j = from; j < list.length; j++) for (const [o, k] of slots(list[j])) scan(o[k]);
    if (end.c) scan(end.c); if (end.e) scan(end.e);
    return ok && n === want;
  }
  replaceVar(v, r) {
    const sub = e => mapE(e, x => (isV(x, v) ? this.to(r, v.t) : x));
    for (const b of this.blocks.values()) { for (const s of b.stmts) for (const [o, k] of slots(s)) o[k] = sub(o[k]); if (b.end.c) b.end.c = sub(b.end.c); if (b.end.e) b.end.e = sub(b.end.e); }
  }
  inlineInto([o, k], v, r) {
    const fx = effects(r), stable = !fx.impure && !fx.reads && !fx.throws;
    let state = 'before', blocked = false;
    // Walks in evaluation order until the use of v; anything evaluated earlier must not interact with r.
    const walk = (e, conditional) => {
      if (!e || state === 'found' || blocked) return;
      if (isV(e, v)) { if (conditional && !stable) blocked = true; else state = 'found'; return; }
      if (e.k === 'assign' || e.k === 'compound' || e.k === 'incdec') {
        if (e.l.k !== 'var') for (const key of KIDS[e.l.k] ?? []) { if (key.endsWith('*')) for (const x of e.l[key.slice(0, -1)] ?? []) walk(x, conditional); else walk(e.l[key], conditional); } else if (e.k !== 'assign' && isV(e.l, v)) { blocked = true; return; }
        if (e.k !== 'incdec') walk(e.r, conditional);
      } else if (e.k === 'lambda') { let hit = false; eachStmt(e.body, s => slots(s).forEach(([a, b]) => visit(a[b], x => { if (isV(x, v)) hit = true; }))); if (hit) blocked = true; return; } else {
        const cond = (e.k === 'bin' && (e.op === '&&' || e.op === '||')) || e.k === 'cond' || e.k === 'coalesce' || e.k === 'nullcond';
        (KIDS[e.k] ?? []).forEach((key, n) => { if (key.endsWith('*')) for (const x of e[key.slice(0, -1)] ?? []) walk(x, conditional); else walk(e[key], conditional || (cond && n > 0)); });
      }
      if (state === 'found' || blocked) return;
      // e itself was evaluated before v
      if (IMPURE.has(e.k)) { if (!stable) blocked = true; } else if (READS.has(e.k) || (e.k === 'var' && e.v.addr)) { if (fx.impure) blocked = true; } else if (e.k === 'var' && fx.writes.has(e.v)) blocked = true;
    };
    walk(o[k], false);
    if (blocked || state !== 'found') return false;
    const value = v.t ? this.to(r, v.t) : r;
    o[k] = mapE(o[k], x => {
      if (isV(x, v)) return value;
      if (x.k === 'bin' && (x.op === '!=' || x.op === '==') && x.a === value && value.k === 'cond' && isC(x.b, 0) && value.a.k === 'const' && value.b.k === 'const') { const c = this.ternary(value.c, this.truth(value.a), this.truth(value.b), BOOL); return x.op === '!=' ? c : not(c); }
      if (x.k === 'un' && x.op === '!' && !x.user && x.a === value) return not(value);
      if (x.k === 'addr' && x.a === value) return x;
      if (x.k === 'deref' && x.a === value && value.k === 'addr') return value.a;
      if (x.k === 'field' && x.obj === value && value.k === 'addr') return { ...x, obj: value.a };
      return x;
    });
    return true;
  }
  foldConditions() {
    let changed = false;
    const preds = this.preds();
    const single = (id, from) => { const b = this.blocks.get(id); return b && b.id !== from.id && preds.get(id).length === 1 && b.region === from.region && !this.roots().includes(id) && !this.eh.some(h => !h.dead && h.try === id) ? b : null; };
    const only = b => (b && b.stmts.length === 1 && b.stmts[0].s === 'expr' && b.stmts[0].e.k === 'assign' && b.stmts[0].e.phi && b.end.k === 'goto' ? b.stmts[0].e : null);
    for (const b of [...this.blocks.values()]) {
      if (!this.blocks.has(b.id) || b.end.k !== 'if') continue;
      const { c, t, f } = b.end;
      if (t === f) { if (effects(c).impure) b.stmts.push({ s: 'expr', e: c }); b.end = { k: 'goto', to: t }; changed = true; continue; }
      const T = single(t, b), F = single(f, b);
      // `if (cache == null) cache = lambda;` in front of the use: how the old Mono compiler keeps a lambda
      const N = c.k === 'bin' && (c.op === '==' || c.op === '!=') && isC(c.b, null) && c.a.k === 'field' && !c.a.obj && /^<>f__(am|mg)\$/.test(c.a.f.name) ? (c.op === '==' ? T : F) : null;
      if (N && N.stmts.length === 1 && N.stmts[0].s === 'expr' && N.stmts[0].e.k === 'assign' && key(N.stmts[0].e.l) === key(c.a) && ['lambda', 'dlg'].includes(N.stmts[0].e.r.k)) {
        const k = key(c.a), value = N.stmts[0].e.r, sub = e => mapE(e, x => (x.k === 'field' && key(x) === k ? value : x));
        b.end = { k: 'goto', to: N === T ? f : t }; this.blocks.delete(N.id);
        for (const o of this.blocks.values()) { for (const s of o.stmts) for (const [h, i] of slots(s)) h[i] = sub(h[i]); if (o.end.c) o.end.c = sub(o.end.c); if (o.end.e) o.end.e = sub(o.end.e); }
        return true;
      }
      this.shareStack(b, T, F, t, f);
      const ta = only(T), fa = only(F);
      // c ? x : y
      if (ta && fa && T.end.to === F.end.to && ta.l.v === fa.l.v) {
        const v = ta.l.v;
        b.stmts.push({ s: 'expr', e: { k: 'assign', l: V(v), r: this.ternary(c, ta.r, fa.r, v.t), t: v.t, phi: true } });
        b.end = { k: 'goto', to: T.end.to }; this.blocks.delete(t); this.blocks.delete(f); return true;
      }
      // both arms return a value: c ? x : y only when both are short expressions
      // S = x; if (x != null) goto J; S = y; J:   →  S = x ?? y      (dup; brtrue)
      const last = b.stmts[b.stmts.length - 1]?.e;
      if (last?.k === 'assign' && last.phi) {
        const v = last.l.v, [N, n, j, test] = fa && F.end.to === t && fa.l.v === v ? [F, fa, t, c] : ta && T.end.to === f && ta.l.v === v ? [T, ta, f, not(c)] : [];
        if (N) {
          const kept = last.r, isNotNull = test.k === 'bin' && test.op === '!=' && isC(test.b, null) && !test.user && key(test.a) === key(kept) && ['var', 'this'].includes(kept.k);
          b.stmts.pop();
          let r;
          if (isNotNull) r = { k: 'coalesce', a: kept, b: n.r, t: v.t };
          else r = this.ternary(test, kept, n.r, v.t);
          b.stmts.push({ s: 'expr', e: { k: 'assign', l: V(v), r, t: v.t, phi: true } });
          b.end = { k: 'goto', to: j }; this.blocks.delete(N.id); return true;
        }
      }
      // a && b, a || b: the second block only tests
      for (const [x, other, neg] of [[T, f, false], [F, t, true]]) {
        if (!x || x.stmts.length || x.end.k !== 'if') continue;
        const e = x.end, first = neg ? c : c;
        if (e.f === other && !neg) { b.end = { k: 'if', c: bin('&&', first, e.c, BOOL), t: e.t, f: other }; }
        else if (e.t === other && !neg) { b.end = { k: 'if', c: bin('&&', first, not(e.c), BOOL), t: e.f, f: other }; }
        else if (e.t === other && neg) { b.end = { k: 'if', c: bin('||', first, e.c, BOOL), t: other, f: e.f }; }
        else if (e.f === other && neg) { b.end = { k: 'if', c: bin('||', first, not(e.c), BOOL), t: other, f: e.t }; }
        else continue;
        this.blocks.delete(x.id); return true;
      }
      // x?.Member: null check with a null (or default) on the other side
      if (this.nullConditional(b, T, F, t, f)) return true;
    }
    return changed;
  }
  /** Values that only pass through both arms are assigned once, in front of the test. */
  shareStack(b, T, F, t, f) {
    const phi = s => s.s === 'expr' && s.e.k === 'assign' && s.e.phi && ['const', 'var', 'this'].includes(s.e.r.k);
    if (T && F && T.end.k === 'goto' && F.end.k === 'goto' && T.end.to === F.end.to) {
      for (const s of [...T.stmts]) { const o = phi(s) ? F.stmts.find(x => phi(x) && x.e.l.v === s.e.l.v && key(x.e.r) === key(s.e.r)) : null; if (o && T.stmts.length > 1 && F.stmts.length > 1) { T.stmts.splice(T.stmts.indexOf(s), 1); F.stmts.splice(F.stmts.indexOf(o), 1); b.stmts.push(s); } }
    }
    for (const [N, j] of [[F, t], [T, f]]) if (N && N.end.k === 'goto' && N.end.to === j) {
      for (const s of [...N.stmts]) if (phi(s) && N.stmts.length > 1) { const o = b.stmts.find(x => phi(x) && x.e.l.v === s.e.l.v && key(x.e.r) === key(s.e.r)); if (o) { N.stmts.splice(N.stmts.indexOf(s), 1); if (b.stmts.indexOf(o) === b.stmts.length - 1) { b.stmts.pop(); let k = b.stmts.length; while (k > 0 && b.stmts[k - 1].e?.phi) k--; b.stmts.splice(k, 0, o); } } }
    }
  }
  ternary(c, a, b, t) {
    if (t && isSys(t, 'Boolean')) {
      a = this.to(a, BOOL); b = this.to(b, BOOL);
      if (isC(b, false)) return isC(a, true) ? c : bin('&&', c, a, BOOL);
      if (isC(a, true)) return bin('||', c, b, BOOL);
      if (isC(a, false)) return isC(b, true) ? not(c) : bin('&&', not(c), b, BOOL);
      if (isC(b, true)) return bin('||', not(c), a, BOOL);
    }
    return { k: 'cond', c, a: this.to(a, t), b: this.to(b, t), t };
  }
  nullConditional(b, T, F, t, f) {
    const { c } = b.end, last = b.stmts[b.stmts.length - 1]?.e;
    if (c.k !== 'bin' || (c.op !== '!=' && c.op !== '==') || !isC(c.b, null) || c.user || c.a.k !== 'var' || c.a.v.kind !== 'tmp' || last?.k !== 'assign' || !isV(last.l, c.a.v)) return false;
    const v = c.a.v, [Y, N, yes, no] = c.op === '!=' ? [T, F, t, f] : [F, T, f, t];
    if (!Y || Y.end.k !== 'goto') return false;
    if (Y.stmts.length !== 1 || Y.stmts[0].s !== 'expr') return false;
    const { uses } = this.count();
    if (uses.get(v) !== 2) return false;
    const st = Y.stmts[0].e, value = st.k === 'assign' && st.phi ? st.r : st;
    if (st.k === 'assign' && !st.phi) return false;
    // the receiver chain of value must start with v
    let cur = value, ok = false;
    for (;;) { if (isV(cur, v)) { ok = cur !== value; break; } if (['call', 'prop', 'field', 'invoke', 'idx', 'len'].includes(cur.k)) { cur = cur.k === 'idx' || cur.k === 'len' ? cur.a : cur.obj; if (!cur) break; } else break; }
    if (!ok) return false;
    if (st.k === 'assign') {
      const na = N && N.stmts.length === 1 && N.end.k === 'goto' && N.end.to === Y.end.to ? N.stmts[0].e : null;
      if (!na || na.k !== 'assign' || !na.phi || na.l.v !== st.l.v || !(isC(na.r, null) || na.r.k === 'default') || (na.r.k === 'default' && value.t && !(st.r.k === 'new' && st.r.nullable))) return false;
      b.stmts.pop();
      b.stmts.push({ s: 'expr', e: { ...st, r: { k: 'nullcond', a: last.r, v, b: value, t: value.t } } });
      b.end = { k: 'goto', to: Y.end.to }; this.blocks.delete(Y.id); this.blocks.delete(N.id);
      return true;
    }
    if (Y.end.to !== no && !(N && !N.stmts.length && N.end.k === 'goto' && N.end.to === Y.end.to)) return false;
    void yes;
    b.stmts.pop();
    b.stmts.push({ s: 'expr', e: { k: 'nullcond', a: last.r, v, b: value, t: value.t } });
    b.end = { k: 'goto', to: Y.end.to }; this.blocks.delete(Y.id);
    return true;
  }

  // ------------------------------------------------------------------------------------------ regions
  layout() {
    const eh = this.eh.filter(h => !h.dead && this.blocks.has(h.try));
    const inside = (id, from, len) => id >= from && id < from + len;
    let groups = 0;
    const region = (ids, from, len, clauses, entry) => {
      // Clauses whose try range starts here and is not nested in another one of this region.
      const nodes = new Map(), taken = new Set(), own = [];
      const span = h => ({ a: h.try, b: h.handler + h.handlerLen });
      const local = clauses.filter(h => inside(h.try, from, len));
      const outer = local.filter(h => !local.some(o => o !== h && !(o.try === h.try && o.tryLen === h.tryLen) && (inside(h.try, o.try, o.tryLen) && h.try + h.tryLen <= o.try + o.tryLen || inside(h.try, o.handler, o.handlerLen) || (o.flags === 1 && h.try >= o.token && h.try < o.handler))));
      const byTry = new Map();
      for (const h of outer) (byTry.get(`${h.try}:${h.tryLen}`) ?? byTry.set(`${h.try}:${h.tryLen}`, []).get(`${h.try}:${h.tryLen}`)).push(h);
      for (const hs of byTry.values()) {
        const h0 = hs[0], rest = local.filter(h => !hs.includes(h)), id = `T${groups++}`;
        const part = (a, n, e) => { const set = ids.filter(i => inside(i, a, n)); for (const i of set) taken.add(i); return region(set, a, n, rest, e); };
        // finally and fault protect one range each; several finallys on one range nest
        const st = { s: 'try', body: part(h0.try, h0.tryLen, h0.try), catches: [], fin: null };
        for (const h of hs) {
          if (h.flags === 2 || h.flags === 4) { st.finEnd = `F${groups++}`; st.fin = part(h.handler, h.handlerLen, h.handler); mapGotos(st.fin, 'FIN', () => ({ s: 'goto', to: st.finEnd })); st.fault = h.flags === 4; }
          else {
            const c = { t: h.exc.t, v: h.exc, body: part(h.handler, h.handlerLen, h.handler), when: null };
            // `catch (E ex) { local = ex; …`: the local is the name the author gave it.
            const at = c.body.findIndex(x => x.s !== 'label'), f0 = c.body[at];
            if (h.flags === 0 && f0?.s === 'expr' && f0.e.k === 'assign' && f0.e.l.k === 'var' && ['local', 'cap', 'tmp'].includes(f0.e.l.v.kind) && isV(f0.e.r, h.exc) && sameType(f0.e.l.v.t, h.exc.t)) { c.v = f0.e.l.v; c.body.splice(at, 1); }
            if (h.flags === 1) { const fl = part(h.token, h.handler - h.token, h.token); this.filter(c, fl, h); }
            st.catches.push(c);
          }
        }
        own.push({ id, at: h0.try, st, span: span(h0) });
      }
      const idOf = off => { const g = own.find(o => o.at === off); return g ? g.id : typeof off === 'number' && ids.includes(off) && !taken.has(off) ? `L${off}` : off; };
      const fix = e => (e.k === 'goto' ? { k: 'goto', to: idOf(e.to) } : e.k === 'if' ? { ...e, t: idOf(e.t), f: idOf(e.f) } : e.k === 'switch' ? { ...e, cases: e.cases.map(c => ({ ...c, to: idOf(c.to) })), def: idOf(e.def) } : e);
      for (const i of ids) if (!taken.has(i)) { const b = this.blocks.get(i); nodes.set(`L${i}`, { id: `L${i}`, order: i, stmts: b.stmts, end: fix(b.end) }); }
      for (const g of own) {
        const to = new Set();
        eachStmt([g.st], x => { if (x.s === 'goto' && typeof x.to === 'number') { x.to = idOf(x.to); to.add(x.to); } });
        nodes.set(g.id, { id: g.id, order: g.at, stmts: [g.st], end: { k: 'multi', to: [...to] } });
      }
      return structure(nodes, idOf(entry), { not });
    };
    const ids = [...this.blocks.keys()].sort((a, b) => a - b);
    return region(ids, 0, Infinity, eh, this.entry ?? 0);
  }
  /** `catch (T e) when (test)`: the compiler wraps the test in a type check and a store. */
  filter(c, list, h) {
    tidy(list, { not });
    let rets = []; eachStmt(list, x => { if (x.s === 'ret') rets.push(x); });
    // `flag = test … return flag`: the assignments are the results.
    if (rets.length === 1 && rets[0].e?.k === 'var') { const v = rets[0].e.v, sets = []; eachStmt(list, x => { if (x.s === 'expr' && x.e.k === 'assign' && isV(x.e.l, v)) sets.push({ e: this.truth(x.e.r) }); }); if (sets.length) rets = sets; }
    let type = null;
    const see = e => visit(e, x => { if (x.k === 'as' && isV(x.a, h.fexc)) type ??= x.t; if (x.k === 'is' && isV(x.a, h.fexc)) type ??= x.of; });
    eachStmt(list, s => slots(s).forEach(([o, k]) => see(o[k])));
    if (type) c.t = type;
    // Every variable that is just the caught exception under another name.
    const same = new Set([h.fexc, h.exc]), sets = [];
    eachStmt(list, s => { if (s.s === 'expr' && s.e.k === 'assign' && s.e.l.k === 'var') sets.push(s.e); });
    const bare = e => { while (e && (e.k === 'as' || e.k === 'cast')) e = e.a; return e; };
    for (let again = true; again;) { again = false; for (const e of sets) { const r = bare(e.r); if (r?.k === 'var' && same.has(r.v) && !same.has(e.l.v)) { same.add(e.l.v); again = true; } } }
    const inBody = [...same].find(v => v !== h.exc && v !== h.fexc && this.refsIn(c.body, v)), held = inBody ?? [...same].find(v => v !== h.exc && v !== h.fexc) ?? h.exc;
    c.v = held;
    const real = rets.find(r => !isC(r.e, false));
    let test = real ? real.e : C(true, BOOL);
    const known = new Map(sets.filter(e => !same.has(e.l.v) && !isC(e.r)).map(e => [e.l.v, e.r]));
    for (let i = 0; i < 20; i++) { const was = test; test = mapE(test, x => (x.k === 'var' && known.has(x.v) ? known.get(x.v) : x)); if (test === was) break; }
    const rename = e => mapE(e, x => (x.k === 'var' && same.has(x.v) ? V(held) : x));
    test = mapE(rename(test), x => this.simplify(x));
    eachStmt(c.body, s => slots(s).forEach(([o, k]) => { o[k] = rename(o[k]); }));
    if (test.k === 'cond' && isC(test.b, false)) test = test.a;
    if (test.k === 'bin' && test.op === '&&' && test.a.k === 'is') test = test.b;
    if (!real || rets.length > 2 || [...effects(test).vars].some(v => ['tmp', 'phi'].includes(v.kind) && v !== held)) { this.root.notes.push('An exception filter could not be rebuilt; its test is shown as true.'); test = C(true, BOOL); }
    c.when = test;
    held.t = held === h.exc && type ? type : held.t;
    const drop = c.body.findIndex(x => x.s === 'expr' && x.e.k === 'assign' && isV(x.e.l, held) && isV(x.e.r, held));
    if (drop >= 0) c.body.splice(drop, 1);
  }
  /**
   * The compiler turns a switch into a tree of tests: on numbers by halving the range, on strings by hash, length or
   * character first. Collect which values reach which target; one target for everything else makes it a switch again.
   */
  foldSwitches() {
    this.mapSwitches();
    for (let again = true, n = 0; again && n < 200; n++) {
      again = false;
      const preds = this.preds();
      for (const b of this.blocks.values()) if (['if', 'switch'].includes(b.end.k) && !b.end.str && (this.stringSwitch(b, preds) || this.numberSwitch(b, preds))) { again = true; break; }
    }
  }
  /** The old Mono compiler looks a string up in a static Dictionary<string, int> and switches on the number. */
  mapSwitches() {
    for (const a of [...this.blocks.values()]) {
      const c = a.end.k === 'if' ? a.end.c : null;
      if (!c || c.k !== 'bin' || (c.op !== '==' && c.op !== '!=') || !isC(c.b, null) || c.a.k !== 'field' || !/^<>f__switch\$map/.test(c.a.f.name)) continue;
      const [fill, look] = (c.op === '==' ? [a.end.t, a.end.f] : [a.end.f, a.end.t]).map(x => this.blocks.get(x));
      if (!fill || !look || look.stmts.length || look.end.k !== 'if') continue;
      const map = new Map(); let any = false;
      for (const s of fill.stmts) { const e = s.s === 'expr' ? s.e : null; if (e?.k === 'call' && e.m.name === 'Add' && isC(e.args[0]) && isC(e.args[1])) { map.set(e.args[0].v, e.args[1].v); any = true; } }
      let t = look.end.c, hit = look.end.t, miss = look.end.f; if (t.k === 'un' && t.op === '!') { t = t.a; [hit, miss] = [miss, hit]; }
      const sw = this.blocks.get(hit);
      if (!any || t.k !== 'call' || t.m.name !== 'TryGetValue' || t.args[0].k !== 'var' || t.args[1].k !== 'mkref' || !sw || sw.stmts.length || !['switch', 'if'].includes(sw.end.k)) continue;
      const num = t.args[1].a.v, target = n => { let b = sw; for (let i = 0; i < 100; i++) { if (b.end.k === 'switch' && isV(b.end.e, num)) return b.end.cases.find(x => x.v.includes(n))?.to ?? b.end.def; if (b.end.k === 'if' && b.end.c.k === 'bin' && isV(b.end.c.a, num) && isC(b.end.c.b) && ['==', '!='].includes(b.end.c.op)) { const yes = (b.end.c.b.v === n) === (b.end.c.op === '=='), to = yes ? b.end.t : b.end.f, nb = this.blocks.get(to); if (nb && !nb.stmts.length && nb.end.k === 'if' && isV(nb.end.c.a ?? {}, num)) { b = nb; continue; } return to; } return null; } return null; };
      const by = new Map(); let ok = true;
      for (const [text, n] of map) { const to = target(n); if (to === null) ok = false; (by.get(to) ?? by.set(to, []).get(to)).push(C(text, STR)); }
      if (!ok) continue;
      a.end = { k: 'switch', e: t.args[0], cases: [...by].filter(([to]) => to !== miss).map(([to, v]) => ({ to, v })), def: miss, str: true };
      num.addr = false; this.prune();
      // `if (s != null)` in front of it adds nothing: null goes to default already.
      for (const p of this.blocks.values()) if (p.end.k === 'if' && !a.stmts.length && p.end.c.k === 'bin' && isC(p.end.c.b, null) && isV(p.end.c.a, t.args[0].v) && (p.end.c.op === '!=' ? p.end.t : p.end.f) === a.id && this.sameReturn()((p.end.c.op === '!=' ? p.end.f : p.end.t)) !== undefined) { const other = p.end.c.op === '!=' ? p.end.f : p.end.t, canon = this.sameReturn(); canon(miss); if (other === miss || canon(other) === miss) p.end = { ...a.end }; }
      this.prune();
    }
  }
  /** Blocks that only return the same simple value count as one target. */
  sameReturn() { const by = new Map(); return id => { const n = this.blocks.get(id); if (!n || n.stmts.length !== 1 || n.stmts[0].s !== 'ret' || (n.stmts[0].e && !['const', 'var'].includes(n.stmts[0].e.k))) return id; const k = `${n.region}|${key(n.stmts[0].e)}`; if (!by.has(k)) by.set(k, id); return by.get(k); }; }
  setSwitch(b, e, cases, def, nodes, str) {
    const merged = new Map();
    for (const [v, to] of cases) (merged.get(to) ?? merged.set(to, []).get(to)).push(v);
    b.end = { k: 'switch', e, cases: [...merged].map(([to, v]) => ({ to, v })), def, str };
    for (const id of nodes) this.blocks.delete(id);
    this.prune();
  }
  stringSwitch(b, preds) {
    const eq = c => { let neg = false; if (c.k === 'un' && c.op === '!') { neg = true; c = c.a; } return c.k === 'bin' && (c.op === '==' || c.op === '!=') && c.b.k === 'const' && typeof c.b.v === 'string' && c.a.k === 'var' ? { v: c.a.v, s: c.b.v, eq: (c.op === '==') !== neg } : null; };
    // What a probe reads: the hash, the length or one character of the string.
    const probe = (e, sv) => { if (e.k !== 'assign' || e.l.k !== 'var' || e.l.v.addr) return null; const r = e.r, is = x => x?.k === 'var' && (!sv || x.v === sv); if (r.k === 'call' && /^Compute(ReadOnlySpan|Span)?(String)?Hash$/.test(r.m.name) && is(r.args[0])) return { v: e.l.v, sv: r.args[0].v, what: 'hash' }; if (r.k === 'prop' && r.name === 'Length' && is(r.obj) && isSys(r.obj.t, 'String')) return { v: e.l.v, sv: r.obj.v, what: 'len' }; if (r.k === 'prop' && r.name === null && is(r.obj) && isSys(r.obj.t, 'String') && isC(r.args[0])) return { v: e.l.v, sv: r.obj.v, what: r.args[0].v }; return null; };
    const last = b.stmts[b.stmts.length - 1], first = last?.s === 'expr' ? probe(last.e) : null;
    const nullTest = c => (c.k === 'bin' && (c.op === '!=' || c.op === '==') && isC(c.b, null) && c.a.k === 'var' && isSys(c.a.t, 'String') ? { v: c.a.v, notNull: c.op === '!=' } : null);
    const sv = first?.sv ?? (b.end.k === 'if' ? eq(b.end.c)?.v ?? nullTest(b.end.c)?.v : null);
    if (!sv) return false;
    const cases = new Map(), outs = new Set(), nodes = [], used = new Set(), canon = this.sameReturn();
    let ok = true, tests = 0;
    const walk = (id, state, top) => {
      const n = top ? b : this.blocks.get(id);
      if (!ok || !n || nodes.length > 4000) { ok = false; return; }
      const what = new Map(state.what), e = n.end;
      let inner = top || (n.region === b.region && preds.get(id).every(p => p === b.id || nodes.includes(p)));
      if (inner) for (const s of top ? (first ? [last] : []) : n.stmts) { const p = s.s === 'expr' ? probe(s.e, sv) : null; if (!p) { inner = false; break; } what.set(p.v, p.what); used.add(p.v); }
      const go = (to, more = {}) => walk(to, { what, len: state.len, chars: state.chars, ...more }, false), known = v => what.get(v);
      if (inner && e.k === 'if') {
        const q = eq(e.c), z = nullTest(e.c);
        if (q && q.v === sv) { if (!top) nodes.push(id); tests++; const hit = q.eq ? e.t : e.f; if (cases.has(q.s) && cases.get(q.s) !== hit) ok = false; cases.set(q.s, hit); go(q.eq ? e.f : e.t); return; }
        if (z && z.v === sv) { if (!top) nodes.push(id); go(z.notNull ? e.t : e.f); go(z.notNull ? e.f : e.t, { isNull: true }); return; }
        let v = null, other = false; visit(e.c, x => { if (x.k === 'var') { if (known(x.v) !== undefined && (!v || v === x.v)) v = x.v; else other = true; } if (IMPURE.has(x.k)) other = true; });
        if (v && !other) {
          if (!top) nodes.push(id);
          const w = known(v), c = e.c, val = c.k === 'bin' && (c.op === '==' || c.op === '!=') && isV(c.a, v) && c.b.k === 'const' ? c.b.v : null;
          const learn = val === null ? {} : w === 'len' ? { len: val } : typeof w === 'number' ? { chars: { ...state.chars, [w]: String.fromCharCode(val) } } : {};
          go(e.t, c.op === '==' ? learn : {}); go(e.f, c.op === '!=' ? learn : {}); return;
        }
      }
      if (inner && e.k === 'switch' && e.e.k === 'var' && known(e.e.v) !== undefined) {
        if (!top) nodes.push(id);
        const w = known(e.e.v);
        for (const c of e.cases) for (const x of c.v) go(c.to, w === 'len' ? { len: x } : typeof w === 'number' ? { chars: { ...state.chars, [w]: String.fromCharCode(x) } } : {});
        go(e.def); return;
      }
      if (inner && e.k === 'switch' && e.e.k === 'bin' && e.e.op === '-' && e.e.a.k === 'var' && known(e.e.a.v) !== undefined && isC(e.e.b)) {
        if (!top) nodes.push(id);
        const w = known(e.e.a.v), d = e.e.b.v;
        for (const c of e.cases) for (const x of c.v) go(c.to, w === 'len' ? { len: x + d } : typeof w === 'number' ? { chars: { ...state.chars, [w]: String.fromCharCode(x + d) } } : {});
        go(e.def); return;
      }
      if (top) { ok = false; return; }
      // Length and every character known: that is the string itself.
      const cs = state.chars ?? {};
      if (!state.isNull && state.len !== undefined && state.len !== null && Object.keys(cs).length === Number(state.len) && Number(state.len) > 0) { const text = Array.from({ length: Number(state.len) }, (_, i) => cs[i]).join(''); cases.set(text, id); tests++; } else outs.add(canon(id));
    };
    walk(b.id, { what: new Map() }, true);
    for (const o of [...outs]) if (nodes.includes(o)) ok = false;
    if (!ok || outs.size !== 1 || cases.size < 3) return false;
    // Everything a probe variable is used for must be inside the tree.
    const { uses } = this.count(); let inside = 0;
    for (const id of [b.id, ...nodes]) { const n = this.blocks.get(id); for (const e of [n.end.c, n.end.e]) if (e) visit(e, x => { if (x.k === 'var' && used.has(x.v)) inside++; }); }
    if ([...used].reduce((n, v) => n + (uses.get(v) ?? 0), 0) !== inside) return false;
    if (first) b.stmts.pop();
    this.setSwitch(b, V(sv), [...cases].map(([t, to]) => [C(t, STR), to]), [...outs][0], nodes, true);
    return true;
  }
  numberSwitch(b, preds) {
    const LO = -2147483648, HI = 4294967295;
    // `x`, `x - 3`, `(uint)(x - 3)` compared with a constant → { v, off, op, k, un }
    const test = c => {
      let neg = false; while (c.k === 'un' && c.op === '!' && !c.user) { neg = !neg; c = c.a; }
      if (c.k !== 'bin' || !CMP.has(c.op) || c.user || c.b.k !== 'const' || typeof c.b.v !== 'number' || isFloat(c.b.t)) return null;
      let a = c.a, un = false, off = 0;
      if (a.k === 'cast' && isSys(a.t, 'UInt32')) { un = true; a = a.a; }
      if (a.k === 'cast' && this.isEnum(a.a.t)) a = a.a;
      if (a.k === 'bin' && (a.op === '-' || a.op === '+') && a.b.k === 'const' && typeof a.b.v === 'number') { off = a.op === '-' ? a.b.v : -a.b.v; a = a.a; if (a.k === 'cast' && this.isEnum(a.a.t)) a = a.a; }
      if (off && !un) return null;
      if (a.k !== 'var' || a.v.addr || isFloat(a.t) || !(isNum(a.t) || this.isEnum(a.t) || a.t?.vt)) return null;
      return { v: a.v, e: a, op: neg ? NEG[c.op] : c.op, k: c.b.v, un, off };
    };
    const sw = e => { let a = e.e, off = 0; if (a.k === 'cast' && this.isEnum(a.a.t)) a = a.a; if (a.k === 'bin' && (a.op === '-' || a.op === '+') && isC(a.b) && typeof a.b.v === 'number') { off = a.op === '-' ? a.b.v : -a.b.v; a = a.a; } if (a.k === 'cast' && this.isEnum(a.a.t)) a = a.a; return a.k === 'var' && !a.v.addr && e.cases.every(c => c.v.every(x => typeof x === 'number')) ? { v: a.v, e: a, off } : null; };
    const top = b.end.k === 'if' ? test(b.end.c) : sw(b.end);
    if (!top) return false;
    const leaves = new Map(), nodes = [], canon = this.sameReturn();
    let tests = 0, ok = true;
    const cut = (rs, lo, hi) => rs.map(([a, z]) => [Math.max(a, lo), Math.min(z, hi)]).filter(([a, z]) => a <= z);
    const split = (rs, t) => {
      let yes;
      const k = t.k;
      if (t.un && (t.op === '<=' || t.op === '<')) { const n = t.op === '<' ? k - 1 : k; yes = [[t.off, t.off + n]]; } else if (t.un && (t.op === '>' || t.op === '>=')) { const n = t.op === '>' ? k : k - 1; yes = [[LO, t.off - 1], [t.off + n + 1, HI]]; } else yes = { '==': [[k + (t.un ? t.off : 0), k + (t.un ? t.off : 0)]], '!=': [[LO, k + (t.un ? t.off : 0) - 1], [k + (t.un ? t.off : 0) + 1, HI]], '<': [[LO, k - 1]], '<=': [[LO, k]], '>': [[k + 1, HI]], '>=': [[k, HI]] }[t.op];
      const no = []; let at = LO; for (const [a, z] of yes) { if (a > at) no.push([at, a - 1]); at = z + 1; } if (at <= HI) no.push([at, HI]);
      return [yes, no].map(set => set.flatMap(([a, z]) => cut(rs, a, z)));
    };
    const walk = (id, rs, first) => {
      if (!rs.length) return;
      const n = first ? b : this.blocks.get(id);
      if (!n || nodes.length > 4000) { ok = false; return; }
      const e = n.end, inner = first || (!n.stmts.length && n.region === b.region && preds.get(id).every(p => p === b.id || nodes.includes(p)));
      const t = inner && e.k === 'if' ? test(e.c) : null;
      if (t && t.v === top.v) { if (!first) nodes.push(id); tests++; const [y, no] = split(rs, t); walk(e.t, y, false); walk(e.f, no, false); return; }
      const w = inner && e.k === 'switch' ? sw(e) : null;
      if (w && w.v === top.v) { if (!first) nodes.push(id); tests += 2; let rest = rs; for (const c of e.cases) for (const x of c.v) { const k = x + w.off; walk(c.to, cut(rs, k, k), false); rest = rest.flatMap(([a, z]) => (k < a || k > z ? [[a, z]] : [[a, k - 1], [k + 1, z]].filter(([p, q]) => p <= q))); } walk(e.def, rest, false); return; }
      { const to = canon(id); (leaves.get(to) ?? leaves.set(to, []).get(to)).push(...rs); }
    };
    walk(b.id, [[LO, HI]], true);
    if (!ok || tests < 3 || !nodes.length || leaves.size < 3) return false;
    const width = rs => rs.reduce((s, [a, z]) => s + z - a + 1, 0), sorted = [...leaves].sort((x, y) => width(y[1]) - width(x[1]));
    const cases = [];
    for (const [to, rs] of sorted.slice(1)) { if (width(rs) > 64 || nodes.includes(to)) return false; for (const [a, z] of rs) for (let v = a; v <= z; v++) cases.push([v, to]); }
    if (cases.length < 3 || nodes.includes(sorted[0][0])) return false;
    this.setSwitch(b, top.e, cases.sort((x, y) => x[0] - y[0]), sorted[0][0], nodes, false);
    b.end.num = true;
    return true;
  }
  /**
   * One IL slot often holds several unrelated variables. Definitions that reach a common use belong together; every
   * other group becomes a variable of its own.
   */
  splitVariables() {
    // dup and shared returns put one node in several places; here every use must be a node of its own.
    const own = e => mapE(e, x => (x.k === 'var' ? { ...x } : x));
    for (const b of this.blocks.values()) { for (const s of b.stmts) for (const [o, k] of slots(s)) o[k] = own(o[k]); if (b.end.c) b.end.c = own(b.end.c); if (b.end.e) b.end.e = own(b.end.e); }
    const defs = new Map(), blocks = [...this.blocks.values()], sites = new Map();
    const each = (b, onUse, onDef) => {
      const ex = e => {
        if (!e) return;
        if (e.k === 'assign' && e.l.k === 'var') { ex(e.r); onDef(e.l.v, e); return; }
        if (e.k === 'var') { onUse(e.v, e); return; }
        if (e.k === 'lambda') { eachStmt(e.body, s => slots(s).forEach(([o, k]) => ex(o[k]))); return; }
        for (const key of KIDS[e.k] ?? []) { if (key.endsWith('*')) for (const x of e[key.slice(0, -1)] ?? []) ex(x); else ex(e[key]); }
      };
      for (const s of b.stmts) for (const [o, k] of slots(s)) ex(o[k]);
      ex(b.end.c); ex(b.end.e);
    };
    for (const b of blocks) each(b, () => {}, (v, e) => { if (v.kind === 'local' && !v.addr && !v.wrap) (defs.get(v) ?? defs.set(v, []).get(v)).push(e); });
    const wanted = [...defs].filter(([, d]) => d.length > 1).map(([v]) => v);
    if (!wanted.length || blocks.length * wanted.length > 400000) return;
    const want = new Set(wanted), handlers = this.eh.filter(h => !h.dead);
    const succs = new Map(blocks.map(b => [b.id, this.succs(b).filter(x => this.blocks.has(x))]));
    const coversOf = b => handlers.filter(h => b.id >= h.try && b.id < h.try + h.tryLen).flatMap(h => (h.flags === 1 ? [h.token, h.handler] : [h.handler]));
    // endfinally continues wherever a leave went: treat every exit of the protected range as a successor.
    for (const h of handlers) if (h.flags === 2 || h.flags === 4) { const outs = new Set(); for (const b of blocks) if (b.id >= h.try && b.id < h.try + h.tryLen) for (const s of succs.get(b.id)) if (s < h.try || s >= h.try + h.tryLen) outs.add(s); for (const b of blocks) if (b.id >= h.handler && b.id < h.handler + h.handlerLen && b.end.k === 'goto' && b.end.to === 'FIN') succs.get(b.id).push(...outs); }
    const parent = new Map(), find = x => { while (parent.get(x) !== x) { parent.set(x, parent.get(parent.get(x))); x = parent.get(x); } return x; };
    for (const v of wanted) { const start = { start: v }; parent.set(start, start); for (const d of defs.get(v)) parent.set(d, d); sites.set(v, start); }
    // Reaching definitions: v → set of definitions, per block entry.
    const entry = new Map(blocks.map(b => [b.id, new Map()])), root = this.entry ?? 0;
    for (const v of wanted) entry.get(root)?.set(v, new Set([sites.get(v)]));
    const work = blocks.map(b => b.id), queued = new Set(work), useDefs = new Map();
    const merge = (to, state) => { const t = entry.get(to); if (!t) return; let grew = false; for (const [v, ds] of state) { let have = t.get(v); if (!have) t.set(v, have = new Set()); for (const d of ds) if (!have.has(d)) { have.add(d); grew = true; } } if (grew && !queued.has(to)) { queued.add(to); work.push(to); } };
    for (let guard = 0; work.length && guard < 200000; guard++) {
      const id = work.shift(); queued.delete(id);
      const b = this.blocks.get(id), state = new Map([...entry.get(id)].map(([v, d]) => [v, d])), cov = coversOf(b);
      for (const h of cov) merge(h, state);
      each(b, (v, e) => { if (want.has(v)) useDefs.set(e, [v, state.get(v)]); }, (v, e) => { if (want.has(v)) { state.set(v, new Set([e])); if (cov.length) for (const h of cov) merge(h, new Map([[v, state.get(v)]])); } });
      for (const s of succs.get(id)) merge(s, state);
    }
    for (const [, [, ds]] of useDefs) { let a = null; for (const d of ds ?? []) { if (a === null) a = find(d); else parent.set(find(d), a); } }
    for (const v of wanted) {
      const groups = new Map();
      const nv = d => { const r = find(d); let x = groups.get(r); if (!x) groups.set(r, x = groups.size ? this.newVar('local', v.t, { slot: v.slot, auto: v.auto }) : v); return x; };
      const list = defs.get(v).map(d => [d, nv(d)]);
      if (groups.size < 2) continue;
      for (const [d, x] of list) d.l = V(x);
      for (const [e, [u, ds]] of useDefs) if (u === v && ds?.size) e.v = nv([...ds][0]);
    }
  }

  // ------------------------------------------------------------------------------------------ statement patterns
  polish(list) {
    this.sharedExits(list);
    this.rewriteExprs(list);
    this.patterns(list);
    if (this.machine?.kind !== 'iterator') this.restoreLoops(list);
    // a trailing `return;` says nothing
    while (list.length && list[list.length - 1].s === 'ret' && !list[list.length - 1].e) list.pop();
    if (this.machine?.kind === 'iterator') while (list.length && list[list.length - 1].s === 'ybreak' && list.length > 1) list.pop();
    return list;
  }
  restoreLoops(list) { list.forEach((x, i) => { if (x.s === 'foreach' && !x.e) list[i] = x.back(); for (const l of lists(list[i])) this.restoreLoops(l); }); }
  /** `if (a) { …; return x; } return x;` → one return. */
  sharedExits(list) {
    for (let i = 0; i < list.length; i++) {
      const x = list[i], next = list[i + 1];
      if (x.s === 'if' && !x.b.length && next?.s === 'ret' && x.a.length > 1) { const l = x.a[x.a.length - 1]; if (l.s === 'ret' && key(l.e) === key(next.e) && !key(l.e).includes('?')) x.a.pop(); }
      for (const l of lists(x)) this.sharedExits(l);
    }
  }
  rewriteExprs(list) {
    eachStmt(list, s => { for (const [o, k] of slots(s)) o[k] = mapE(o[k], e => this.simplify(e)); });
    eachStmt(list, s => { if (s.s === 'switch') this.typeSwitch(s); });
    const drop = l => { for (let i = l.length - 1; i >= 0; i--) { const e = l[i].s === 'expr' && l[i].e.k === 'assign' ? l[i].e : null; if (e && ((e.l.k === 'this' && (e.r.k === 'this' || isC(e.r, null))) || (e.l.k === 'var' && isV(e.r, e.l.v)))) l.splice(i, 1); else for (const c of lists(l[i])) drop(c); } };
    drop(list);
  }
  simplify(e) {
    if (e.k === 'coalesce') {
      // `<>c.<>9__0 ?? (<>c.<>9__0 = lambda)`: the compiler's cache of a lambda
      const c = e.a.k === 'field' && /^<>(9__|f__am\$|O\.|\d)|^<\d+>__/.test(e.a.f.name) ? e.b : null;
      if (c?.k === 'assign' && (c.r.k === 'lambda' || c.r.k === 'dlg')) return c.r;
    }
    if (e.k === 'assign' && e.r.k === 'cast' && e.r.a.k === 'bin' && !e.r.ovf && (e.r.num || this.isEnum(e.r.t)) && key(e.r.a.a) === key(e.l) && sameType(e.r.t, e.l.t) && isNum(e.l.t)) e = { ...e, r: { ...e.r.a, t: e.l.t } };
    if (e.k === 'assign' && e.r.k === 'cast' && e.r.a.k === 'call' && (e.r.a.m.name === 'Combine' || e.r.a.m.name === 'Remove') && fullName(e.r.a.m.decl) === 'System.Delegate' && key(e.r.a.args[0]) === key(e.l)) return { k: 'compound', op: e.r.a.m.name === 'Combine' ? '+' : '-', l: e.l, r: e.r.a.args[1], t: e.t };
    if (e.k === 'assign' && e.r.k === 'bin' && !['&&', '||'].includes(e.r.op) && !CMP.has(e.r.op) && key(e.r.a) === key(e.l) && !this.hasImpure(e.l) && !key(e.l).includes('?')) {
      const b = e.r.b, one = b.k === 'const' && (b.v === 1 || b.v === 1n);
      if (one && (e.r.op === '+' || e.r.op === '-') && isNum(e.l.t)) return { k: 'incdec', op: e.r.op + e.r.op, l: e.l, t: e.t, pre: true };
      return { k: 'compound', op: e.r.op, l: e.l, r: b, t: e.t, ...(e.r.ovf ? { ovf: true } : {}) };
    }
    if (e.k === 'deref' && e.a.k === 'addr') return e.a.a;
    if (e.k === 'bin' && (e.op === '!=' || e.op === '==') && e.a.k === 'cond' && isC(e.b, 0) && e.a.a.k === 'const' && e.a.b.k === 'const') { const c = this.ternary(e.a.c, this.truth(e.a.a), this.truth(e.a.b), BOOL); return e.op === '!=' ? c : not(c); }
    return e;
  }
  hasImpure(l) { let bad = false; for (const k of KIDS[l.k] ?? []) { const list = k.endsWith('*') ? l[k.slice(0, -1)] ?? [] : [l[k]]; for (const x of list) visit(x, y => { if (IMPURE.has(y.k) && y.k !== 'prop') bad = true; }); } return bad; }
  typeSwitch(s) {
    let e = s.e, shift = 0; // labels are the numbers of the jump table
    // switch (x - 3): put the offset into the labels
    while (e.k === 'bin' && (e.op === '-' || e.op === '+') && e.b.k === 'const' && typeof e.b.v === 'number' && !s.cases.some(c => c.v.some(v => typeof v === 'object'))) { shift += e.op === '-' ? e.b.v : -e.b.v; e = e.a; }
    if (e.k === 'cast' && this.isEnum(e.a.t)) e = e.a;
    s.e = e;
    for (const c of s.cases) c.v = c.v.map(v => (typeof v === 'number' ? this.to(C(v + shift), e.t) : v));
    if (s.def && s.def.length === 1 && s.def[0].s === 'break') s.def = null;
  }
  /** Patterns over neighbouring statements, innermost first. */
  patterns(list) {
    for (const x of list) for (const l of lists(x)) this.patterns(l);
    // try { try { } catch { } } finally { } is one statement
    for (const x of list) if (x.s === 'try' && x.fin && !x.catches.length && x.body.length === 1 && x.body[0].s === 'try' && !x.body[0].fin) { x.catches = x.body[0].catches; x.body = x.body[0].body; }
    // a = x; b = y; x = a + b  →  x += y
    for (let i = 0; i + 2 < list.length; i++) {
      const [p, q, r] = [0, 1, 2].map(k => (list[i + k].s === 'expr' && list[i + k].e.k === 'assign' ? list[i + k].e : null));
      if (p?.l.k === 'var' && q?.l.k === 'var' && r?.r.k === 'bin' && isV(r.r.a, p.l.v) && isV(r.r.b, q.l.v) && key(r.l) === key(p.r) && !key(r.l).includes('?') && !this.hasImpure(r.l) && this.refsIn(this.whole ?? list, p.l.v) === 2 && this.refsIn(this.whole ?? list, q.l.v) === 2) list.splice(i, 3, { s: 'expr', e: { k: 'compound', op: r.r.op, l: r.l, r: q.r, t: r.t } });
    }
    for (let i = 0; i < list.length; i++) {
      const x = list[i];
      this.arrayInit(list, i); this.initializer(list, i); this.concatArray(list, i); this.interpolate(list, i);
      if (list[i] !== x) { i--; continue; } // folded away: look at what took its place
      if (x.s === 'while') this.toForeach(list, i) || this.toFor(list, i);
      if (list[i]?.s === 'try') i += this.toUsing(list, i) || this.toLock(list, i) || 0;
      if (i < 0) i = 0;
    }
    this.cleanTemps(list);
  }
  cleanTemps(list) {
    // Inline once more: patterns above may have left single-use temporaries.
    const uses = new Map(), defs = new Map();
    const bump = (m, v, n = 1) => m.set(v, (m.get(v) ?? 0) + n);
    const ex = e => visit(e, x => { if (x.k === 'var') bump(uses, x.v); if (x.k === 'assign' && x.l.k === 'var') { bump(defs, x.l.v); bump(uses, x.l.v, -1); } if (['compound', 'incdec'].includes(x.k) && x.l.k === 'var') bump(defs, x.l.v); if (x.k === 'lambda') eachStmt(x.body, s => slots(s).forEach(([o, k]) => ex(o[k]))); });
    eachStmt(this.whole ?? list, s => slots(s).forEach(([o, k]) => ex(o[k])));
    if (!this.whole) return;
    this.inlineBlock(list, { k: 'stop' }, uses, defs);
  }
  arrayInit(list, i) {
    const s = list[i], e = s?.s === 'expr' && s.e.k === 'assign' && s.e.r.k === 'newarr' && s.e.l.k === 'var' ? s.e : null;
    if (!e || !isC(e.r.n) || e.r.init || (e.r.dims && !e.r.dims.every(d => isC(d)))) return;
    const v = e.l.v, n = e.r.dims ? e.r.dims.reduce((p, d) => p * d.v, 1) : e.r.n.v, items = [];
    let j = i + 1;
    if (list[j]?.s === 'expr' && list[j].e.k === 'initarr' && isV(list[j].e.a, v)) {
      const data = this.arrayData(list[j].e.ref, e.r.el, n);
      if (!data) return;
      items.push(...data); j++;
    } else if (e.r.dims) return;
    else {
      for (; j < list.length && items.length < n; j++) {
        const x = list[j];
        if (x.s !== 'expr' || x.e.k !== 'assign' || x.e.l.k !== 'idx' || !isV(x.e.l.a, v) || !isC(x.e.l.i[0])) break;
        const at = x.e.l.i[0].v; let self = false;
        visit(x.e.r, y => { if (isV(y, v)) self = true; });
        if (self || at < items.length) break;
        while (items.length < at) items.push(this.zero(e.r.el));
        items.push(x.e.r);
      }
      if (!items.length || (v.kind === 'local' && items.length < n && n > 8)) return;
      while (items.length < n && n <= 64) items.push(this.zero(e.r.el));
      if (items.length < n) return;
    }
    e.r = { ...e.r, init: items }; list.splice(i + 1, j - i - 1);
    this.pullTemp(list, i, v);
  }
  /** More than four strings are joined through an array: `a[0] = x; …; string.Concat(a)` → `x + …`. */
  concatArray(list, i) {
    const s = list[i], e = s?.s === 'expr' && s.e.k === 'assign' && s.e.r.k === 'newarr' && s.e.r.init && isSys(s.e.r.el, 'String') && s.e.l.k === 'var' && ['tmp', 'phi'].includes(s.e.l.v.kind) ? s.e : null;
    if (!e) return;
    const v = e.l.v, items = e.r.init.slice(), drop = [];
    for (let j = i + 1; j < list.length; j++) {
      const h = slots(list[j])[0]; if (!h) return;
      const x = h[0][h[1]];
      if (list[j].s === 'expr' && x.k === 'assign' && x.l.k === 'idx' && isV(x.l.a, v) && isC(x.l.i[0])) { const r = x.r.k === 'text' ? x.r.a : x.r, fx = effects(r); if (fx.impure || fx.reads) return; items[x.l.i[0].v] = r; drop.push(j); continue; }
      let used = false, call = null;
      visit(x, y => { if (isV(y, v)) used = true; if (y.k === 'call' && y.m.name === 'Concat' && fullName(y.m.decl) === 'System.String' && y.args.length === 1 && isV(y.args[0], v)) call = y; });
      if (!used) continue;
      if (!call || this.refsIn(this.whole ?? list, v) !== 2 + drop.length) return;
      const text = this.concat(items);
      h[0][h[1]] = mapE(x, y => (y === call ? text : y));
      for (const d of drop.reverse()) list.splice(d, 1);
      list.splice(i, 1); return;
    }
  }
  /** DefaultInterpolatedStringHandler calls → $"…". */
  interpolate(list, i) {
    const s = list[i], e = s?.s === 'expr' && s.e.k === 'assign' && s.e.l.k === 'var' && s.e.r.k === 'new' && fullName(s.e.r.t) === 'System.Runtime.CompilerServices.DefaultInterpolatedStringHandler' && s.e.r.args.length === 2 ? s.e : null;
    if (!e) return;
    const v = e.l.v, parts = [];
    let j = i + 1;
    for (; j < list.length; j++) {
      const c = list[j].s === 'expr' && list[j].e.k === 'call' && isV(list[j].e.obj, v) ? list[j].e : null;
      if (c?.m.name === 'AppendLiteral' && c.args[0].k === 'const') parts.push({ k: 'lit', v: c.args[0].v, t: STR });
      else if (c?.m.name === 'AppendFormatted') { const names = c.m.sig.params, a = c.args.slice(1); parts.push({ k: 'hole', a: c.args[0].k === 'box' ? c.args[0].a : c.args[0], align: a.find((x, n) => isSys(names[n + 1], 'Int32')) ?? null, fmt: a.find((x, n) => isSys(names[n + 1], 'String')) ?? null, t: STR }); } else break;
    }
    const h = list[j] ? slots(list[j])[0] : null;
    if (!h || !parts.length) return;
    let call = null; visit(h[0][h[1]], y => { if (y.k === 'call' && y.m.name === 'ToStringAndClear' && isV(y.obj, v)) call = y; });
    if (!call) return;
    h[0][h[1]] = mapE(h[0][h[1]], y => (y === call ? { k: 'interp', parts, t: STR } : y));
    list.splice(i, j - i);
  }
  /** After an initialiser was folded, the temporary that held the object is used once more: put the value there. */
  pullTemp(list, i, v) {
    if (v.kind !== 'tmp' && v.kind !== 'phi') return;
    const next = list[i + 1];
    if (!next) return;
    let n = 0;
    for (const x of list.slice(i + 1)) { const c = y => slots(y).forEach(([o, k]) => visit(o[k], z => { if (isV(z, v)) n++; })); c(x); for (const l of lists(x)) eachStmt(l, c); }
    if (n === 1) { const h = slots(next)[0]; if (h && this.inlineInto(h, v, list[i].e.r)) { h[0][h[1]] = mapE(h[0][h[1]], x => (x.k === 'call' && x.m.name === 'Concat' && x.args.length === 1 && x.args[0].k === 'newarr' && x.args[0].init?.length > 1 && isSys(x.args[0].el, 'String') ? this.concat(x.args[0].init) : x)); list.splice(i, 1); } }
  }
  zero(t) { return this.isEnum(t) ? this.to(C(0), t) : isSys(t, 'Boolean') ? C(false, BOOL) : isFloat(t) ? C(0, t) : isNum(t) ? this.to(C(0), t) : this.world.isValueType(t) || t.k === 'gp' ? { k: 'default', t } : NULL; }
  arrayData(ref, el, n) {
    const f = ref?.k === 'token' && ref.ref.kind === 'field' && ref.ref.row ? ref.ref : null;
    if (!f || n > 20000) return null;
    const t = this.isEnum(el) ? this.world.enumUnderlying(el) : el, rd = { SByte: ['readInt8', 1], Byte: ['readUInt8', 1], Boolean: ['readUInt8', 1], Char: ['readUInt16LE', 2], Int16: ['readInt16LE', 2], UInt16: ['readUInt16LE', 2], Int32: ['readInt32LE', 4], UInt32: ['readUInt32LE', 4], Int64: ['readBigInt64LE', 8], UInt64: ['readBigUInt64LE', 8], Single: ['readFloatLE', 4], Double: ['readDoubleLE', 8] }[t?.name];
    if (!rd) return null;
    const data = this.image.fieldData(f.row, n * rd[1]);
    if (!data || data.length < n * rd[1]) return null;
    return Array.from({ length: n }, (_, k) => { const v = data[rd[0]](k * rd[1]); return isFloat(t) ? C(v, t) : this.to(C(v, typeof v === 'bigint' ? t : INT), el); });
  }
  /** `t = new X(); t.a = 1; t.Add(b); use(t)` → `new X { a = 1 }`, for temporaries only. */
  initializer(list, i) {
    const s = list[i], e = s?.s === 'expr' && s.e.k === 'assign' && s.e.r.k === 'new' && s.e.l.k === 'var' && s.e.l.v.kind === 'tmp' ? s.e : null;
    if (!e) return;
    const v = e.l.v, items = [];
    let j = i + 1, mode = null;
    for (; j < list.length; j++) {
      const x = list[j].s === 'expr' ? list[j].e : null;
      if (!x) break;
      let it = null;
      if (x.k === 'assign' && ['field', 'prop'].includes(x.l.k) && isV(x.l.obj, v) && !x.l.args?.length && mode !== 'add') { it = { k: 'assign', l: { ...x.l, obj: null, init: true }, r: x.r, t: x.t }; mode = 'set'; } else if (x.k === 'call' && x.m.name === 'Add' && isV(x.obj, v) && x.args.length >= 1 && mode !== 'set') { it = x.args.length === 1 ? x.args[0] : { k: 'elems', items: x.args, t: null }; mode = 'add'; }
      if (!it) break;
      let self = false; visit(it, y => { if (isV(y, v)) self = true; });
      if (self) break;
      items.push(it);
    }
    if (!items.length) return;
    e.r = { k: 'objinit', n: e.r, items, t: e.r.t }; list.splice(i + 1, j - i - 1);
    this.pullTemp(list, i, v);
  }
  refsIn(list, v) { let n = 0; const scan = s => slots(s).forEach(([o, k]) => visit(o[k], x => { if (isV(x, v)) n++; if (x.k === 'lambda') eachStmt(x.body, scan); })); eachStmt(list, scan); return n; }
  toFor(list, i) {
    const w = list[i];
    if (!w.c || !w.body.length) return false;
    // The step is the last statement; a label right before it is where `continue` jumps to.
    const last = w.body[w.body.length - 1];
    if (last.s !== 'expr' || !['incdec', 'compound', 'assign'].includes(last.e.k) || last.e.l.k !== 'var') return false;
    const v = last.e.l.v;
    let inCond = false; visit(w.c, x => { if (isV(x, v)) inCond = true; });
    if (!inCond) return false;
    const before = w.body.slice(0, -1);
    if (hasContinue(before)) return false;
    let label = null;
    if (before[before.length - 1]?.s === 'label') { label = before.pop().id; if (before[before.length - 1]?.s === 'label') return false; }
    const prev = list[i - 1], init = prev?.s === 'expr' && prev.e.k === 'assign' && isV(prev.e.l, v) ? prev.e : null;
    if (!init && !label) return false;
    if (label) mapGotos(before, label, () => ({ s: 'continue' }), false);
    if (label && countGotos(before, label)) { before.push({ s: 'label', id: label }); mapGotos(before, label, () => ({ s: 'goto', to: label })); return false; }
    const f = { s: 'for', init, c: w.c, step: last.e, body: before };
    if (init) list.splice(i - 1, 2, f); else list[i] = f;
    // for over an array that only reads each element once → foreach
    this.arrayForeach(list, init ? i - 1 : i);
    return true;
  }
  /** `a = X; for (i = 0; i < a.Length; i++) { T x = a[i]; … }` with a compiler-made copy of the array. */
  arrayForeach(list, i) {
    const f = list[i], first = f.body[0], prev = list[i - 1];
    if (!f.init || !isC(f.init.r, 0) || f.c.k !== 'bin' || f.c.op !== '<' || f.c.b.k !== 'len' || f.c.b.a.k !== 'var' || f.step.k !== 'incdec' || f.step.op !== '++') return;
    const iv = f.init.l.v, av = f.c.b.a.v;
    if (iv.kind !== 'local' || av.kind === 'arg' || av.kind === 'cap' || !isV(f.c.a, iv) || prev?.s !== 'expr' || prev.e.k !== 'assign' || !isV(prev.e.l, av)) return;
    if (first?.s !== 'expr' || first.e.k !== 'assign' || first.e.l.k !== 'var') return;
    let r = first.e.r, cast = null; if (r.k === 'cast') { cast = r.t; r = r.a; }
    if (r.k !== 'idx' || !isV(r.a, av) || !isV(r.i[0], iv) || this.refsIn(f.body, iv) !== 1 || this.refsIn(f.body, av) !== 1) return;
    if (this.refsIn(this.whole ?? list, av) !== 3 || this.refsIn(this.whole ?? list, iv) !== 4) return;
    if (cast && !sameType(cast, first.e.l.v.t)) return;
    list.splice(i - 1, 2, { s: 'foreach', v: first.e.l.v, e: prev.e.r, body: f.body.slice(1) });
  }
  /** while (e.MoveNext()) { x = e.Current; … } */
  toForeach(list, i) {
    const w = list[i], c = w.c;
    if (!c || c.k !== 'call' || c.m.name !== 'MoveNext' || c.args.length || c.obj?.k !== 'var') return false;
    const ev = c.obj.v, prev = list[i - 1], body = w.body;
    const at = prev?.s === 'expr' && prev.e.k === 'assign' && isV(prev.e.l, ev) ? i - 1 : -1;
    const src = at >= 0 && prev.e.r.k === 'call' && prev.e.r.m.name === 'GetEnumerator' && !prev.e.r.args.length ? prev.e.r.obj : null;
    let used = 0;
    const holder = body.length && body[0].s === 'expr' && body[0].e.k === 'assign' && body[0].e.l.k === 'var' ? body[0].e : null;
    const isCurrent = e => e.k === 'prop' && e.name === 'Current' && isV(e.obj, ev);
    let v = null, rest = body;
    if (holder) { let r = holder.r; while (r.k === 'cast' || r.k === 'box') r = r.a; if (isCurrent(r)) { v = holder.l.v; rest = body.slice(1); if (holder.r.k === 'cast' && !sameType(holder.r.t, v.t)) v = null; } }
    if (!v && body.length) {
      // the element is used directly: name it
      for (const s of body) { const n = y => slots(y).forEach(([o, k]) => visit(o[k], x => { if (isCurrent(x)) used++; })); n(s); for (const l of lists(s)) eachStmt(l, n); }
      if (!used) { if (this.refsIn(body, ev)) return false; v = this.newVar('tmp', OBJ, { hint: 'item' }); const g = src?.t; v.t = this.elementType(g) ?? OBJ; } else {
        let t = null, cast = null;
        eachStmt(body, s => slots(s).forEach(([o, k]) => visit(o[k], x => { if (isCurrent(x)) t ??= x.t; if (x.k === 'cast' && isCurrent(x.a)) cast ??= x.t; })));
        v = this.newVar('tmp', isSys(t, 'Object') && cast ? cast : t);
        eachStmt(body, s => { for (const [o, k] of slots(s)) o[k] = mapE(o[k], x => (x.k === 'cast' && isV(x.a, v) && sameType(x.t, v.t) ? x.a : isCurrent(x) ? V(v) : x)); });
        rest = body;
      }
    }
    if (!v || this.refsIn(rest, ev)) return false;
    if (src) { list.splice(at, 2, { s: 'foreach', v, e: src, body: rest, ev }); return true; }
    // The enumerator is made outside the try around this loop; toUsing connects them or puts the while back.
    list[i] = { s: 'foreach', v, e: null, body: rest, ev, back: () => ({ s: 'while', c, body: [{ s: 'expr', e: { k: 'assign', l: V(v), r: holder && v === holder.l.v ? holder.r : { k: 'prop', obj: V(ev), name: 'Current', args: [], m: { ...c.m, name: 'get_Current' }, decl: c.decl, virt: true, ptypes: [], t: v.t }, t: v.t } }, ...rest] }) };
    return true;
  }
  elementType(t) { return t?.k === 'sz' ? t.el : t?.k === 'inst' && t.args.length === 1 ? t.args[0] : null; }
  /** try/finally around a foreach or a resource. */
  toUsing(list, i) {
    const t = list[i];
    if (!t.fin || t.catches.length || t.fault) return 0;
    const fin = t.fin.filter(x => x.s !== 'label');
    // what is disposed?
    let v = null;
    const dispose = e => { if (e?.k === 'nullcond') { const b = e.b; return b.k === 'call' && b.m.name === 'Dispose' ? inner(e.a) : null; } return e?.k === 'call' && e.m.name === 'Dispose' && !e.args.length ? inner(e.obj) : null; };
    const inner = e => { while (e && (e.k === 'cast' || e.k === 'as' || e.k === 'box')) e = e.a; return e?.k === 'var' ? e.v : null; };
    if (fin.length === 1 && fin[0].s === 'expr') v = dispose(fin[0].e);
    else if (fin.length === 1 && fin[0].s === 'if' && !fin[0].b.length && fin[0].a.length === 1 && fin[0].a[0].s === 'expr') v = dispose(fin[0].a[0].e);
    else if (fin.length === 2 && fin[0].s === 'expr' && fin[0].e.k === 'assign' && fin[0].e.l.k === 'var' && fin[1].s === 'if' && fin[1].a.length === 1 && fin[1].a[0].s === 'expr') { if (dispose(fin[1].a[0].e) === fin[0].e.l.v) v = inner(fin[0].e.r); } else if (fin.length === 2 && fin[0].s === 'expr' && fin[0].e.k === 'assign' && fin[1].s === 'expr') { if (dispose(fin[1].e) === fin[0].e.l.v) v = inner(fin[0].e.r); }
    if (!v) return 0;
    const prev = list[i - 1], body = t.body;
    const loop = body.find(x => x.s === 'foreach' && x.ev === v);
    if (loop && !loop.e) {
      if (prev?.s !== 'expr' || prev.e.k !== 'assign' || !isV(prev.e.l, v) || prev.e.r.k !== 'call' || prev.e.r.m.name !== 'GetEnumerator' || prev.e.r.args.length || !prev.e.r.obj || body.filter(x => x.s !== 'label').length !== 1) return 0;
      loop.e = prev.e.r.obj;
      if (loop.v.kind === 'tmp' && isSys(loop.v.t, 'Object')) loop.v.t = this.elementType(loop.e.t) ?? loop.v.t;
      list.splice(i - 1, 2, ...body); return -1;
    }
    if (prev?.s !== 'expr' || prev.e.k !== 'assign' || !isV(prev.e.l, v)) return 0;
    const idisp = { k: 't', ns: 'System', name: 'IDisposable', decl: null }, seen = new Set(), has = x => { for (let c = x, n = 0; c && n < 32; n++) { const d = this.world.resolve(c); if (!d) return true; if (sameType(d, idisp)) return true; const k = fullName(d); if (seen.has(k)) return false; seen.add(k); for (const r of d.image.index(9, 0).get(d.row) ?? []) if (has(d.image.typeToken(...d.image.coded(9, r, 1)))) return true; c = this.world.base(c); } return false; };
    if (v.t?.k !== 'gp' && !has(v.t)) return 0;
    list.splice(i - 1, 2, { s: 'using', v, e: prev.e.r, body }); return -1;
  }
  toLock(list, i) {
    const t = list[i];
    if (!t.fin || t.catches.length) return 0;
    const isMon = (e, n) => e?.k === 'call' && fullName(e.m.decl) === 'System.Threading.Monitor' && e.m.name === n;
    const fin = t.fin.filter(x => x.s !== 'label'), exit = fin.length === 1 ? (fin[0].s === 'if' && fin[0].a.length === 1 ? fin[0].a[0].e : fin[0].e) : null;
    if (!isMon(exit, 'Exit')) return 0;
    const k0 = t.body.findIndex(x => x.s !== 'label'), first = t.body[k0];
    if (isMon(first?.e, 'Enter')) {
      const o = first.e.args[0], flag = first.e.args[1]?.a, prev = list[i - 1], prev2 = list[i - 2];
      let start = i, obj = o;
      if (flag && prev?.s === 'expr' && prev.e.k === 'assign' && key(prev.e.l) === key(flag)) start = i - 1;
      const def = start === i - 1 ? prev2 : prev;
      if (o.k === 'var' && def?.s === 'expr' && def.e.k === 'assign' && isV(def.e.l, o.v)) { obj = def.e.r; start--; }
      const body = t.body.slice(k0 + 1), n = i - start;
      list.splice(start, n + 1, { s: 'lock', e: obj, body }); return -n;
    }
    const prev = list[i - 1];
    if (isMon(prev?.e, 'Enter')) {
      let start = i - 1, obj = prev.e.args[0]; const def = list[i - 2];
      if (obj.k === 'var' && def?.s === 'expr' && def.e.k === 'assign' && isV(def.e.l, obj.v)) { obj = def.e.r; start--; }
      const n = i - start;
      list.splice(start, n + 1, { s: 'lock', e: obj, body: t.body }); return -n;
    }
    return 0;
  }
}
function emit0(b, s) { b.stmts.push(s); }
export { V, isV, isC, effects, isClosureType, isLambdaHost, ends, BOOL, INT, OBJ, STR, isNum, isFloat };
