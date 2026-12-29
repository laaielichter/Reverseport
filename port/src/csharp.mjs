// .NET assemblies back to C#: types, members and method bodies (csharp-body.mjs) as text that compiles. Coroutines,
// async methods, lambdas, properties and field initialisers come back in the form the author wrote. A method that
// cannot be rebuilt says so in the code and in the report; it is never silently wrong or missing.
import { subst, sys, isSys, fullName, sameType, decodeIL } from './cilmeta.mjs';
import { Body, C, V, isV, isC, visit, mapE, slots, effects, generated, isClosureType, isNum, isFloat, BOOL } from './csharp-body.mjs';
import { eachStmt, lists } from './structure.mjs';

const KEYWORDS = new Set('abstract as base bool break byte case catch char checked class const continue decimal default delegate do double else enum event explicit extern false finally fixed float for foreach goto if implicit in int interface internal is lock long namespace new null object operator out override params private protected public readonly ref return sbyte sealed short sizeof stackalloc static string struct switch this throw true try typeof uint ulong unchecked unsafe ushort using virtual void volatile while'.split(' '));
const PRIM = { Void: 'void', Boolean: 'bool', Char: 'char', SByte: 'sbyte', Byte: 'byte', Int16: 'short', UInt16: 'ushort', Int32: 'int', UInt32: 'uint', Int64: 'long', UInt64: 'ulong', Single: 'float', Double: 'double', String: 'string', Object: 'object', Decimal: 'decimal' };
// Types of namespaces that are usually imported together; without the assemblies at hand these are the known clashes.
const KNOWN = { System: 'Random Object Action Func Type Math Version Buffer Range Index Attribute Environment Console Convert Array Delegate Enum Exception Tuple Progress Lazy Guid Uri String', UnityEngine: 'Random Object Application Color Debug Cursor Space Input Event Resources Screen Time Ray Range Matrix4x4 Vector2 Vector3 Vector4 Quaternion Plane Logger Animation', 'System.Diagnostics': 'Debug Process Trace', 'System.Numerics': 'Vector2 Vector3 Vector4 Quaternion Plane Matrix4x4 Vector', 'UnityEngine.UI': 'Image Button Text Toggle Slider Outline Shadow Mask', 'System.Drawing': 'Color Image Font Point Size', 'UnityEngine.UIElements': 'Image Button Toggle Slider Cursor', 'System.Threading': 'Timer', 'System.Timers': 'Timer' };
for (const k of Object.keys(KNOWN)) KNOWN[k] = new Set(KNOWN[k].split(' '));
const SKIP_ATTR = /^System\.(ParamArrayAttribute|Reflection\.DefaultMemberAttribute|Diagnostics\.Debugger\w+Attribute|Runtime\.CompilerServices\.(CompilerGenerated|Nullable|NullableContext|IsReadOnly|IsByRefLike|IsUnmanaged|Extension|IteratorStateMachine|AsyncStateMachine|AsyncIteratorStateMachine|TupleElementNames|RefSafetyRules|Dynamic|FixedBuffer|DecimalConstant|RuntimeCompatibility|CompilationRelaxations|CompilerFeatureRequired|RequiredMember|PreserveBaseOverrides|NativeInteger|ScopedRef|ParamCollection)Attribute)$|^Microsoft\.CodeAnalysis\./;
const BINP = { '*': 13, '/': 13, '%': 13, '+': 12, '-': 12, '<<': 11, '>>': 11, '<': 10, '>': 10, '<=': 10, '>=': 10, '==': 9, '!=': 9, '&': 8, '^': 7, '|': 6, '&&': 5, '||': 4 };
const ident = n => { let s = String(n).replace(/`\d+$/, ''); if (!/^[\p{L}\p{Nl}_][\p{L}\p{Nl}\p{Mn}\p{Mc}\p{Nd}\p{Pc}]*$/u.test(s)) s = s.replace(/[^\p{L}\p{Nl}\p{Nd}_]/gu, '_').replace(/^(\d)/, '_$1') || '_'; return KEYWORDS.has(s) ? `@${s}` : s; };
const ACCESS = ['private', 'private', 'private protected', 'internal', 'protected', 'protected internal', 'public'];
const TYPE_ACCESS = ['internal', 'public', 'public', 'private', 'protected', 'internal', 'private protected', 'protected internal'];
const esc = (s, q) => { let o = ''; for (const ch of s) { const c = ch.codePointAt(0); o += ch === q || ch === '\\' ? `\\${ch}` : c === 10 ? '\\n' : c === 13 ? '\\r' : c === 9 ? '\\t' : c === 0 ? '\\0' : c < 32 || (c >= 0x7f && c < 0xa0) || (c >= 0xd800 && c < 0xe000) || c === 0x2028 || c === 0x2029 || c === 0xfeff ? `\\u${c.toString(16).padStart(4, '0')}` : ch; } return o; };
const floatText = v => { for (let p = 1; p <= 9; p++) { const s = Number(v.toPrecision(p)); if (Math.fround(s) === v) return String(s); } return String(v); };

// ------------------------------------------------------------------------------------------------ state machines
/** A coroutine/iterator or async method: its real body lives in MoveNext of a generated type. */
class Machine {
  constructor(outer, typeRow, kind) { this.outer = outer; this.row = typeRow; this.kind = kind; this.vars = new Map(); this.stateVar = { kind: 'state', t: sys('Int32'), name: null }; this.currentVar = { kind: 'state', t: sys('Object'), name: null }; }
  map(f, t) {
    const n = f.name;
    if (n === '$PC') this.mcs = true;
    if (/^<>1__state$|^\$PC$/.test(n)) return V(this.stateVar);
    if (/^<>2__current$|^\$current$/.test(n)) { this.currentVar.t = t; return V(this.currentVar); }
    if (/^<>4__this$|^<>f__this$|^\$this$/.test(n)) return { k: 'this', t };
    if (n === '$disposing') return C(false, BOOL); // the old Mono compiler asks whether Dispose is running
    let v = this.vars.get(n);
    if (!v) {
      const p = this.outer.params.find(x => x.name === n || `<$>${x.name}` === n);
      v = p ?? { kind: /^<>(7__wrap|s__|u__|t__)|^\$(locvar|builder|awaiter)/.test(n) ? 'local' : 'cap', t, name: null, addr: false, wrap: /^<>(7__wrap|s__)|^\$locvar/.test(n), hint: /^<([^>]+)>/.exec(n)?.[1] ?? (n.startsWith('<>') || n.startsWith('$') ? null : n) };
      this.vars.set(n, v);
    }
    return V(v);
  }
  unroll(body) { if (this.kind === 'iterator') this.iterator(body); else this.async(body); }
  ev(e, env) {
    if (!e) return undefined;
    if (e.k === 'const') return typeof e.v === 'bigint' ? Number(e.v) : typeof e.v === 'boolean' ? e.v : typeof e.v === 'number' ? e.v : undefined;
    if (e.k === 'var') return env.get(e.v);
    if (e.k === 'cast' && e.num) { const v = this.ev(e.a, env); return v === undefined ? v : isSys(e.t, 'UInt32') ? v >>> 0 : v; }
    if (e.k === 'un' && e.op === '!') { const v = this.ev(e.a, env); return v === undefined ? v : !v; }
    if (e.k === 'bin') {
      const a = this.ev(e.a, env), b = this.ev(e.b, env);
      if (a === undefined || b === undefined) return undefined;
      const un = isSys(e.t, 'UInt32');
      switch (e.op) { case '==': return a === b; case '!=': return a !== b; case '<': return a < b; case '>': return a > b; case '<=': return a <= b; case '>=': return a >= b; case '-': return un ? (a - b) >>> 0 : a - b; case '+': return un ? (a + b) >>> 0 : a + b; case '&&': return a && b; case '||': return a || b; }
    }
    return undefined;
  }
  /** Every variable that only ever holds the state. */
  stateCopies(body) {
    const copies = new Set([this.stateVar]);
    for (let again = true; again;) { again = false; for (const b of body.blocks.values()) for (const s of b.stmts) { const r = s.s === 'expr' && s.e.k === 'assign' && s.e.l.k === 'var' ? (s.e.r.k === 'cast' ? s.e.r.a : s.e.r) : null; if (r?.k === 'var' && copies.has(r.v) && !copies.has(s.e.l.v)) { copies.add(s.e.l.v); again = true; } } }
    return copies;
  }
  dropThisCopies(body) {
    const defs = new Map();
    for (const b of body.blocks.values()) for (const s of b.stmts) if (s.s === 'expr' && s.e.k === 'assign' && s.e.l.k === 'var') (defs.get(s.e.l.v) ?? defs.set(s.e.l.v, []).get(s.e.l.v)).push(s.e.r);
    for (const [v, rs] of defs) if (v.kind !== 'arg' && !v.addr && rs.every(r => r.k === 'this')) { for (const b of body.blocks.values()) b.stmts = b.stmts.filter(s => !(s.s === 'expr' && s.e.k === 'assign' && isV(s.e.l, v))); body.replaceVar(v, rs[0]); }
  }
  kill(body, h) {
    h.dead = true;
    const live = body.eh.map((x, i) => [x, i]).filter(([x]) => !x.dead);
    for (const b of body.blocks.values()) b.region = live.map(([x, i]) => (b.id >= x.try && b.id < x.try + x.tryLen ? `t${i}` : b.id >= x.handler && b.id < x.handler + x.handlerLen ? `h${i}` : x.flags === 1 && b.id >= x.token && b.id < x.handler ? `f${i}` : '')).join(' ');
  }
  iterator(body) {
    for (const h of body.eh) if (h.flags === 4 && !body.eh.some(o => o !== h && h.try >= o.try && h.try < o.try + o.tryLen && h.handler + h.handlerLen <= o.try + o.tryLen)) this.kill(body, h);
    this.dropThisCopies(body);
    if (this.mcs) { while (body.mergeStraight()); body.propagateReturns(); }
    const copies = this.stateCopies(body);
    let extra = 0;
    const at = n => {
      const env = new Map([...copies].map(v => [v, undefined])); env.set(this.stateVar, n);
      let id = body.entry ?? 0;
      for (let step = 0; step < 4000; step++) {
        const b = body.blocks.get(id);
        if (!b) throw new Error('state machine jumps nowhere');
        if (n === 0 && b.region !== body.blocks.get(body.entry ?? 0).region) return id; // the method starts in front of its try, never inside
        let i = 0;
        for (; i < b.stmts.length; i++) {
          const e = b.stmts[i].s === 'expr' ? b.stmts[i].e : null;
          if (this.mcs && e?.k === 'assign' && e.l.k === 'var' && !copies.has(e.l.v) && isC(e.r) && isSys(e.l.v.t, 'Boolean')) continue; // `skip = false`
          if (e?.k !== 'assign' || e.l.k !== 'var' || !copies.has(e.l.v)) break;
          const v = this.ev(e.r, env);
          if (v === undefined || (e.l.v === this.stateVar && isC(e.r) && v <= -3)) break;
          if (e.l.v !== this.stateVar || !isC(e.r)) env.set(e.l.v, v);
        }
        const e = b.end;
        let to;
        if (i === b.stmts.length) {
          if (e.k === 'goto') to = e.to;
          else if (e.k === 'if') { const v = this.ev(e.c, env); if (v !== undefined) to = v ? e.t : e.f; } else if (e.k === 'switch') { const v = this.ev(e.e, env); if (v !== undefined) to = e.cases.find(c => c.v.includes(v))?.to ?? e.def; }
        }
        if (to !== undefined && to !== 'FIN') { id = to; continue; }
        if (i === 0) return id;
        const nid = b.id + (++extra) * 1e-6; // a block of its own, right behind the dispatch
        body.blocks.set(nid, { id: nid, stmts: b.stmts.slice(i), end: b.end, region: b.region, entry: [] });
        b.stmts = b.stmts.slice(0, i); b.end = { k: 'goto', to: nid };
        return nid;
      }
      throw new Error('state machine does not settle');
    };
    const start = at(0), resume = new Map();
    for (const b of [...body.blocks.values()]) {
      const last = b.stmts[b.stmts.length - 1];
      if (last?.s !== 'ret') continue;
      if (last.e?.k === 'var') { const i = b.stmts.findLastIndex(s => s.s === 'expr' && s.e.k === 'assign' && isV(s.e.l, last.e.v)); if (i >= 0 && isC(b.stmts[i].e.r)) { last.e = b.stmts[i].e.r; b.stmts.splice(i, 1); } }
      if (this.ev(last.e, new Map()) === true || isC(last.e, 1)) {
        let value = null, next = null;
        b.stmts = b.stmts.slice(0, -1).filter(s => {
          const e = s.s === 'expr' && s.e.k === 'assign' && s.e.l.k === 'var' ? s.e : null;
          if (e && e.l.v === this.currentVar) { value = e.r; return false; }
          if (e && e.l.v === this.stateVar && isC(e.r) && e.r.v > 0) { next = e.r.v; return false; }
          return true;
        });
        if (next === null || !value) throw new Error('a yield without a value or a next state');
        // `skip = true` tells the finally block of the old compiler that this is a yield, not the end.
        if (this.mcs) b.stmts = b.stmts.filter(s => { const flag = s.s === 'expr' && s.e.k === 'assign' && s.e.l.k === 'var' && isSys(s.e.l.v.t, 'Boolean') && isC(s.e.r, true) && s.e.l.v.kind === 'local'; if (flag) this.skip = s.e.l.v; return !flag; });
        b.stmts.push({ s: 'yield', e: value }); b.yieldTo = next;
      } else if (this.ev(last.e, new Map()) === false || isC(last.e, 0)) { b.stmts[b.stmts.length - 1] = { s: 'ybreak' }; } else throw new Error('MoveNext returns a computed value');
    }
    for (const b of [...body.blocks.values()]) if (b.yieldTo) { if (!resume.has(b.yieldTo)) resume.set(b.yieldTo, at(b.yieldTo)); b.end = { k: 'goto', to: resume.get(b.yieldTo) }; }
    body.entry = start;
    if (this.skip) { for (const b of body.blocks.values()) b.stmts = b.stmts.filter(s => !(s.s === 'expr' && s.e.k === 'assign' && isV(s.e.l, this.skip))); body.replaceVar(this.skip, C(false, BOOL)); }
    // What is left of the dispatch only sends a running method on its way.
    const idle = new Map([...copies].map(v => [v, 4294967293]));
    for (const b of body.blocks.values()) { if (b.end.k === 'if') { const v = this.ev(b.end.c, idle); if (v !== undefined) b.end = { k: 'goto', to: v ? b.end.t : b.end.f }; } else if (b.end.k === 'switch') { const v = this.ev(b.end.e, idle); if (v !== undefined) b.end = { k: 'goto', to: b.end.cases.find(c => c.v.includes(v))?.to ?? b.end.def }; } }
    for (const b of body.blocks.values()) b.stmts = b.stmts.flatMap(s => { const e = s.s === 'expr' && s.e.k === 'assign' && s.e.l.k === 'var' ? s.e : null; if (e && copies.has(e.l.v)) return e.l.v === this.stateVar && isC(e.r) && e.r.v <= -3 ? [{ s: 'mark', n: e.r.v }] : []; return e?.l.v.wrap && (isC(e.r, null) || e.r.k === 'default') ? [] : [s]; });
    const sites = [...body.blocks.values()].filter(b => b.yieldTo).length;
    body.prune();
    this.yields = [...body.blocks.values()].filter(b => b.yieldTo).length;
    if (this.yields !== sites) throw new Error('part of the coroutine could not be reached after unrolling it');
  }
  async(body) {
    const hasCall = (h, name) => [...body.blocks.values()].some(b => b.id >= h.handler && b.id < h.handler + h.handlerLen && b.stmts.some(s => s.s === 'expr' && s.e.k === 'call' && s.e.m.name === name));
    const main = body.eh.filter(h => h.flags === 0 && hasCall(h, 'SetException')).sort((a, b) => b.tryLen - a.tryLen)[0];
    if (!main) throw new Error('async method without its exception handler');
    this.kill(body, main);
    this.dropThisCopies(body);
    const copies = this.stateCopies(body), env = new Map([...copies].map(v => [v, this.mcs ? 0 : -1]));
    for (const b of body.blocks.values()) {
      const i = b.stmts.findIndex(s => s.s === 'expr' && s.e.k === 'call' && s.e.m.name === 'SetResult' && /Builder/.test(fullName(s.e.m.decl)));
      if (i >= 0) { b.stmts = [...b.stmts.slice(0, i), { s: 'ret', e: b.stmts[i].e.args[0] ?? null }]; b.end = { k: 'stop' }; }
      if (b.end.k === 'if') { let done = false; visit(b.end.c, x => { if (x.k === 'prop' && x.name === 'IsCompleted') done = true; }); if (done) { const neg = b.end.c.k === 'un'; b.end = { k: 'goto', to: neg ? b.end.f : b.end.t }; } else { const v = this.ev(b.end.c, env); if (v !== undefined) b.end = { k: 'goto', to: v ? b.end.t : b.end.f }; } } else if (b.end.k === 'switch') { const v = this.ev(b.end.e, env); if (v !== undefined) b.end = { k: 'goto', to: b.end.cases.find(c => c.v.includes(v))?.to ?? b.end.def }; }
      b.stmts = b.stmts.filter(s => !(s.s === 'expr' && s.e.k === 'assign' && s.e.l.k === 'var' && (copies.has(s.e.l.v) || (s.e.l.v.wrap && (isC(s.e.r, null) || s.e.r.k === 'default')))));
    }
    body.prune();
    while (body.mergeStraight());
    for (const b of body.blocks.values()) {
      for (let i = 0; i < b.stmts.length; i++) {
        const e = b.stmts[i].s === 'expr' && b.stmts[i].e.k === 'assign' && b.stmts[i].e.l.k === 'var' && b.stmts[i].e.r.k === 'call' && b.stmts[i].e.r.m.name === 'GetAwaiter' ? b.stmts[i].e : null;
        if (!e) continue;
        let src = e.r.obj ?? e.r.args[0];
        // `awaitable = X; awaiter = awaitable.GetAwaiter()`: a struct that lives for these two steps only.
        const p = b.stmts[i - 1];
        if (src.k === 'var' && src.v.kind === 'local' && p?.s === 'expr' && p.e.k === 'assign' && isV(p.e.l, src.v)) { src = p.e.r; b.stmts.splice(--i, 1); }
        const aw = e.l.v, tmp = { kind: 'tmp', t: src.t, name: null, addr: false };
        const holder = b.stmts[i + 1] ? slots(b.stmts[i + 1])[0] : b.end.c ? [b.end, 'c'] : b.end.e ? [b.end, 'e'] : null;
        let hit = false;
        if (holder) holder[0][holder[1]] = mapE(holder[0][holder[1]], x => (!hit && x.k === 'call' && x.m.name === 'GetResult' && isV(x.obj, aw) ? (hit = true, { k: 'await', a: V(tmp), t: x.t }) : x));
        if (!hit) throw new Error('an await whose result is not read right after it');
        this.awaits = (this.awaits ?? 0) + 1;
        b.stmts[i] = { s: 'expr', e: { k: 'assign', l: V(tmp), r: src, t: src.t } };
        if (src.k === 'var' && src.v.kind === 'local') { const { uses } = body.count(); if (uses.get(src.v) === 1) { src.v.addr = false; src.v.kind = 'tmp'; } }
      }
    }
  }
}

/** try/finally inside an iterator: the state marks where it starts, <>m__Finally1() where it ends. */
function iteratorFinally(body, list, finallyOf) {
  const isFin = x => (x.s === 'expr' && x.e.k === 'call' && /^<>m__Finally\d+$|^<>__Finally\d+$/.test(x.e.m.name) ? x.e.m.name : null);
  const names = l => { const out = new Set(); eachStmt(l, x => { const n = isFin(x); if (n) out.add(n); }); return out; };
  const strip = (l, n, mark) => { for (let i = 0; i < l.length; i++) { if (isFin(l[i]) === n || (l[i].s === 'mark' && l[i].n === mark)) l.splice(i--, 1); else for (const c of lists(l[i])) strip(c, n, mark); } };
  for (let i = 0; i < list.length; i++) {
    const x = list[i];
    if (x.s === 'mark') {
      const n = `<>m__Finally${-2 - x.n}`, rest = list.slice(i + 1);
      if (names(rest).has(n)) {
        let j = list.findIndex((y, k) => k > i && isFin(y) === n);
        if (j < 0) j = list.length;
        const inner = list.slice(i + 1, j);
        strip(inner, n, x.n); iteratorFinally(body, inner, finallyOf);
        list.splice(i, j - i + (j < list.length ? 1 : 0), { s: 'try', body: inner, catches: [], fin: finallyOf(n) });
      } else list.splice(i--, 1);
    } else if (isFin(x)) { const l = finallyOf(isFin(x)); list.splice(i, 1, ...l); i += l.length - 1; } else for (const l of lists(x)) iteratorFinally(body, l, finallyOf);
  }
}

const baseRun = Body.prototype.run;
Body.prototype.findMachine = function () {
  const raw = this.image.body(this.row);
  if (!raw) return null;
  const isM = t => { const d = t?.k === 'inst' ? t.def : t; return d?.k === 't' && d.image === this.image && d.decl && /^<.*>d(__\d+)?(`\d+)?$|^<.*>c__(Iterator|async)[\w`]+/.test(d.name) ? d : null; };
  let hit = null;
  for (const t of raw.locals) hit ??= isM(t);
  if (!hit) for (const x of decodeIL(raw.code)) if (x.op === 'newobj') { hit = isM(this.image.token(x.arg).decl); if (hit) break; }
  if (!hit) return null;
  const names = this.image.range(2, hit.row, 4, 4).map(f => this.image.s(4, f, 1)), move = this.image.range(2, hit.row, 5, 6).find(m => this.image.s(6, m, 3) === 'MoveNext' || this.image.s(6, m, 3).endsWith('.MoveNext'));
  if (!move) return null;
  if (names.some(n => /^<>2__current$|^\$current$/.test(n)) && !names.some(n => n.includes('t__builder'))) return { row: hit.row, move, kind: 'iterator' };
  if (names.some(n => /t__builder$|^\$builder$/.test(n)) && !names.some(n => /2__current/.test(n))) return { row: hit.row, move, kind: 'async' };
  return null;
};
Body.prototype.run = function () {
  const found = this.machine ? null : this.findMachine();
  if (!found) return baseRun.call(this);
  const m = new Machine(this, found.row, found.kind);
  const make = row => { const b = new Body(this.dec, this.image, row, { root: this.root, fieldMap: (f, t) => (fullName(f.decl.k === 'inst' ? f.decl.def : f.decl) === fullName(this.image.typeDef(found.row)) ? m.map(f, t) : null) }); b.parent = this; return b; };
  const inner = make(found.move);
  inner.machine = m;
  const list = baseRun.call(inner);
  if (found.kind === 'iterator') {
    iteratorFinally(inner, list, name => {
      const row = this.image.range(2, found.row, 5, 6).find(x => this.image.s(6, x, 3) === name || this.image.s(6, x, 3) === name.replace('m__', '__'));
      if (!row) return [];
      const l = baseRun.call(make(row));
      return l.filter(s => !(s.s === 'expr' && s.e.k === 'assign' && isV(s.e.l, m.stateVar)));
    });
    inner.whole = list; inner.patterns(list); inner.restoreLoops(list);
    let n = 0; eachStmt(list, x => { if (x.s === 'yield') n++; });
    if (n !== m.yields) throw new Error(`the coroutine has ${m.yields} yields and ${n} were placed`);
  } else {
    this.isAsync = true;
    let left = null; eachStmt(list, s => slots(s).forEach(([o, k]) => visit(o[k], x => { if (x.k === 'call' && /^(AwaitUnsafeOnCompleted|AwaitOnCompleted|SetResult|SetException)$/.test(x.m.name) && /Builder/.test(fullName(x.m.decl))) left = x.m.name; })));
    if (left) throw new Error(`a piece of the async state machine is left (${left})`);
  }
  this.machineKind = found.kind;
  return list;
};
const basePolish = Body.prototype.polish;
Body.prototype.polish = function (list) { this.whole = list; return basePolish.call(this, list); };

// ------------------------------------------------------------------------------------------------ declarations and names
const LOOPS = new Set(['loop', 'while', 'do', 'for', 'foreach', 'localfn']);
const DECLARED = new Set(['local', 'tmp', 'phi', 'cap', 'exc']);
function refsOf(x, into) {
  const ex = e => visit(e, y => { if (y.k === 'var') into.add(y.v); if (y.k === 'nullcond') into.add(y.v); if (y.k === 'lambda') for (const s of y.body) refsOf(s, into); });
  for (const [o, k] of slots(x)) ex(o[k]);
  if (x.v) into.add(x.v);
  for (const c of x.catches ?? []) if (c.v) into.add(c.v);
  for (const l of lists(x)) for (const s of l) refsOf(s, into);
  return into;
}
/** Could v be read before it is written when `list` runs from the top? Errs on the side of yes. */
function readFirst(list, v) {
  let bad = false;
  const ex = (e, on) => {
    if (!e || bad) return on;
    if (e.k === 'var') { if (e.v === v && !on) bad = true; return on; }
    if (e.k === 'assign' && isV(e.l, v)) { ex(e.r, on); return true; }
    if (e.k === 'mkref' && e.how === 'out' && isV(e.a, v)) return true;
    if (e.k === 'lambda') { const r = new Set(); for (const s of e.body) refsOf(s, r); if (r.has(v) && !on) bad = true; return on; }
    if ((e.k === 'bin' && (e.op === '&&' || e.op === '||')) || e.k === 'coalesce' || e.k === 'nullcond') { const a = ex(e.a, on); ex(e.b, a); return a; }
    if (e.k === 'cond') { const c = ex(e.c, on), a = ex(e.a, c), b = ex(e.b, c); return a && b; }
    let cur = on;
    const kids = []; let first = true; const root = e;
    mapE({ ...e }, x => x); // keeps the shape; children are visited below in order
    visit(root, x => { if (first) { first = false; return; } kids.push(x); });
    for (const k of directKids(e)) cur = ex(k, cur);
    return cur;
  };
  const run = (l, on) => {
    let labels = false;
    for (const x of l) {
      if (bad) return on;
      if (x.s === 'label') { labels = true; on = false; continue; }
      void labels;
      if (x.s === 'if') { const c = ex(x.c, on), a = run(x.a, c), b = run(x.b, c); on = a && b; } else if (x.s === 'while') { const c = x.c ? ex(x.c, on) : on; run(x.body, c); on = c; } else if (x.s === 'do') { const b = run(x.body, on); on = ex(x.c, b); } else if (x.s === 'for') { const i = ex(x.init, on), c = ex(x.c, i), b = run(x.body, c); ex(x.step, b); on = c; } else if (x.s === 'foreach') { on = ex(x.e, on); run(x.body, x.v === v || on); } else if (x.s === 'using' || x.s === 'lock') { on = ex(x.e, on); on = run(x.body, x.v === v || on); } else if (x.s === 'switch') { on = ex(x.e, on); let all = !!x.def; for (const c of x.cases) all = run(c.body, on) && all; if (x.def) all = run(x.def, on) && all; on = on || all; } else if (x.s === 'try') { const b = run(x.body, on); let all = b; for (const c of x.catches) { const mine = c.v === v || on; if (c.when) ex(c.when, mine); all = run(c.body, mine) && all; } on = on || all; if (x.fin) on = run(x.fin, on === b ? false : on) || on; } else { for (const [o, k] of slots(x)) on = ex(o[k], on); if (['ret', 'throw', 'goto', 'gotocase', 'break', 'continue', 'ybreak'].includes(x.s)) on = true; }
    }
    return on;
  };
  run(list, false);
  return bad;
}
function directKids(e) { const out = []; let depth = 0; const names = { field: ['obj'], prop: ['obj', 'args'], call: ['obj', 'args'], new: ['args'], newarr: ['n', 'init'], idx: ['a', 'i'], assign: ['l', 'r'], compound: ['l', 'r'], incdec: ['l'], objinit: ['n', 'items'], elems: ['items'], invoke: ['obj', 'args'], calli: ['obj', 'args'], interp: ['parts'], dlg: ['obj'] }[e.k] ?? ['a', 'b', 'c', 'n']; void depth; for (const n of names) { const x = e[n]; if (Array.isArray(x)) out.push(...x); else if (x && typeof x === 'object' && x.k) out.push(x); } return out; }

function declare(root) {
  const placed = new Set();
  const all = new Set(); for (const s of root) refsOf(s, all);
  const childLists = x => { const out = lists(x).map(l => ({ l, loop: LOOPS.has(x.s) })); for (const [o, k] of slots(x)) visit(o[k], y => { if (y.k === 'lambda') out.push({ l: y.body, loop: true, lambda: true }); }); if (x.s === 'localfn') for (const o of out) o.lambda = true; return out; };
  const has = (l, v) => l.some(s => refsOf(s, new Set()).has(v));
  const ownRef = (x, v) => { let hit = x.v === v || (x.catches ?? []).some(c => c.v === v); for (const [o, k] of slots(x)) visit(o[k], y => { if (isV(y, v) || (y.k === 'nullcond' && y.v === v)) hit = true; }); return hit; };
  // foreach variables are read-only and local to the loop
  const fixForeach = (list, count) => {
    eachStmt(list, x => {
      if (x.s !== 'foreach') { for (const [o, k] of slots(x)) visit(o[k], y => { if (y.k === 'lambda') fixForeach(y.body, count); }); return; }
      let inside = 0, written = false; const c = s => { for (const [o, k] of slots(s)) visit(o[k], y => { if (isV(y, x.v)) inside++; if ((['assign', 'compound', 'incdec'].includes(y.k) && isV(y.l, x.v)) || (y.k === 'mkref' && isV(y.a, x.v))) written = true; if (y.k === 'lambda') eachStmt(y.body, c); }); };
      eachStmt(x.body, c);
      let total = 0; const c2 = s => { if (s.s === 'foreach' && s.v === x.v && s !== x) total++; for (const [o, k] of slots(s)) visit(o[k], y => { if (isV(y, x.v)) total++; if (y.k === 'lambda') eachStmt(y.body, c2); }); };
      eachStmt(root, c2);
      const others = []; eachStmt(root, s => { if (s.s === 'foreach' && s.v === x.v && s !== x) others.push(s); });
      if (!written && total !== inside && others.length) {
        // Two loops over the same slot: give this one a variable of its own when nothing outside the loops reads it.
        let free = total - inside; for (const o of others) { free--; eachStmt(o.body, s => { for (const [a, k] of slots(s)) visit(o && a[k], y => { if (isV(y, x.v)) free--; }); }); }
        if (free === 0) { const nv = { ...x.v }, old = x.v; x.v = nv; eachStmt(x.body, s => { for (const [a, k] of slots(s)) a[k] = mapE(a[k], y => (isV(y, old) ? V(nv) : y)); }); return; }
      }
      if (written || total !== inside) { const nv = { kind: 'tmp', t: x.v.t, name: null, hint: 'item' }; x.body.unshift({ s: 'expr', e: { k: 'assign', l: V(x.v), r: V(nv), t: x.v.t } }); x.v = nv; }
    });
  };
  fixForeach(root);
  eachStmt(root, x => {
    for (const c of x.catches ?? []) {
      const count = l => { let n = 0; const scan = s => { for (const [o, k] of slots(s)) visit(o[k], y => { if (isV(y, c.v)) n++; if (y.k === 'lambda') eachStmt(y.body, scan); }); for (const d of s.catches ?? []) if (d.v === c.v && d !== c) n++; }; eachStmt(l, scan); return n; };
      if (count(root) - count(c.body) - (c.when ? [...effects(c.when).vars].filter(v => v === c.v).length : 0) > 0) { const nv = { kind: 'exc', t: c.v.t, name: null, hint: 'ex' }; const old = c.v; if (c.when) c.when = mapE(c.when, y => (isV(y, old) ? V(nv) : y)); c.v = nv; if (count(c.body) || true) c.body.unshift({ s: 'expr', e: { k: 'assign', l: V(old), r: V(nv), t: old.t } }); }
    }
  });
  all.clear(); for (const s of root) refsOf(s, all);
  const place = (list, v, inLoop) => {
    const at = []; list.forEach((x, i) => { if (refsOf(x, new Set()).has(v)) at.push(i); });
    if (!at.length) return;
    if (at.length === 1) {
      const x = list[at[0]];
      if ((x.s === 'foreach' || x.s === 'using') && x.v === v) return;
      if (x.s === 'for' && x.init?.k === 'assign' && isV(x.init.l, v)) { x.decl = v; return; }
      if (x.catches?.some(c => c.v === v) && !x.catches.some(c => c.v !== v && has(c.body, v)) && !has(x.body, v) && !(x.fin && has(x.fin, v))) return;
      if (!ownRef(x, v)) {
        const kids = childLists(x).filter(c => has(c.l, v));
        if (kids.length === 1) {
          const { l, loop } = kids[0];
          // A captured variable lives where its closure is made, which is outside the lambda that uses it.
          const shared = v.kind === 'cap' && kids[0].lambda && !(() => { let made = false; const scan = s => { for (const [o, k] of slots(s)) visit(o[k], y => { if (y.k === 'closure' && y.host === v.host) made = true; }); }; eachStmt(l, scan); return made; })();
          if (!shared && (!loop || !readFirst(l, v))) { place(l, v, loop || inLoop); return; }
        }
      }
    }
    const i = at[0], x = list[i];
    // A jump that skips the declaration: declare it at the top instead.
    const labels = list.slice(i + 1).filter(y => y.s === 'label').map(y => y.id);
    let skipped = false;
    if (labels.length) for (const y of list.slice(0, i)) eachStmt([y], z => { if (z.s === 'goto' && labels.includes(z.to)) skipped = true; });
    if (skipped) { list.unshift({ s: 'decl', v, e: { k: 'default', t: v.t } }); return; }
    if (x.s === 'expr' && x.e.k === 'assign' && isV(x.e.l, v) && !(() => { let self = false; visit(x.e.r, y => { if (isV(y, v)) self = true; if (y.k === 'lambda') { const r = new Set(); for (const s of y.body) refsOf(s, r); if (r.has(v)) self = true; } }); return self; })()) { list[i] = { s: 'decl', v, e: x.e.r }; return; }
    const outVar = null; void outVar;
    list.splice(i, 0, { s: 'decl', v, e: v.t?.k !== 'ref' && readFirst(list.slice(i), v) ? { k: 'default', t: v.t } : null });
  };
  for (const v of all) if (DECLARED.has(v.kind) && !placed.has(v)) { placed.add(v); place(root, v, false); }
  return all;
}

// ------------------------------------------------------------------------------------------------ the decompiler
export class Decompiler {
  constructor(image, world, { il = false } = {}) { this.image = image; this.world = world; this.il = il; this.stats = { methods: 0, exact: 0, gotos: 0, failed: 0 }; this.failures = []; }

  // ---------------------------------------------------------------- types as text
  use(t) {
    if (!t.ns || t.decl) return;
    this.usings.add(t.ns); const n = t.name;
    (this.seen.get(n) ?? this.seen.set(n, new Set()).get(n)).add(t.ns);
  }
  short(t) {
    const n = t.name.replace(/`\d+$/, ''), id = ident(n);
    if (t.decl) {
      // Types nested in the current type (or around it) need no prefix.
      for (let c = this.cur; c; c = c.decl) if (sameType(c, t.decl)) return id;
      return null;
    }
    this.use(t);
    return this.clash?.has(`${t.ns}.${t.name}`) ? `${t.ns ? '' : 'global::'}${t.ns ? `${t.ns.split('.').map(ident).join('.')}.` : ''}${id}` : id;
  }
  tn(t) {
    if (!t) return 'var';
    switch (t.k) {
      case 'gp': return ident(t.name);
      case 'var': return `T${t.n}`;
      case 'mvar': return `TM${t.n}`;
      case 'sz': return this.arrayName(t);
      case 'arr': return `${this.tn(t.el)}[${','.repeat(t.rank - 1)}]`;
      case 'ptr': this.unsafe = true; return `${this.tn(t.el)}*`;
      case 'ref': return `ref ${this.tn(t.el)}`;
      case 'fn': this.unsafe = true; return `delegate*<${[...t.sig.params, t.sig.ret].map(x => this.tn(x)).join(', ')}>`;
      case 'inst': {
        if (isSys(t.def, 'Nullable`1')) return `${this.tn(t.args[0])}?`;
        if (t.def.ns === 'System' && /^ValueTuple`[2-7]$/.test(t.def.name)) return `(${t.args.map(a => this.tn(a)).join(', ')})`;
        return this.genericName(t.def, t.args);
      }
      default: {
        if (t.ns === 'System' && !t.decl && PRIM[t.name]) return PRIM[t.name];
        if (isSys(t, 'IntPtr')) { this.use(t); return 'IntPtr'; }
        const arity = Number(/`(\d+)$/.exec(t.name)?.[1] ?? 0);
        if (arity || t.decl) return this.genericName(t, []);
        return this.short(t);
      }
    }
  }
  arrayName(t) { let dims = '', el = t; while (el.k === 'sz' || el.k === 'arr') { dims += el.k === 'sz' ? '[]' : `[${','.repeat(el.rank - 1)}]`; el = el.el; } return `${this.tn(el)}${dims}`; }
  /** Outer<A>.Inner<B>: the arguments belong to the nesting levels in order. */
  genericName(def, args) {
    const chain = []; for (let d = def; d; d = d.decl) chain.unshift(d);
    let at = 0; const parts = [];
    for (const d of chain) {
      const n = Number(/`(\d+)$/.exec(d.name)?.[1] ?? 0), mine = args.slice(at, at + n); at += n;
      const text = d.decl ? ident(d.name) : this.short(d);
      if (d.decl && parts.length && this.short(d) && !chain.slice(0, chain.indexOf(d)).some((c, i) => args.length && Number(/`(\d+)$/.exec(c.name)?.[1] ?? 0) && i >= 0)) parts.length = 0;
      parts.push(n ? `${text}<${mine.length ? mine.map(a => this.tn(a)).join(', ') : ','.repeat(n - 1)}>` : text);
    }
    return parts.join('.');
  }

  // ---------------------------------------------------------------- constants
  constText(e) {
    const { v, t } = e;
    if (v === null || v === undefined) return 'null';
    if (typeof v === 'string') return `"${esc(v, '"')}"`;
    if (typeof v === 'boolean') return String(v);
    if (isSys(t, 'Char')) return `'${esc(String.fromCharCode(Number(v)), "'")}'`;
    if (isFloat(t)) {
      const kw = isSys(t, 'Single') ? 'float' : 'double';
      if (Number.isNaN(v)) return `${kw}.NaN`;
      if (!Number.isFinite(v)) return `${kw}.${v > 0 ? 'Positive' : 'Negative'}Infinity`;
      if (kw === 'float') { if (v === 3.4028234663852886e38) return 'float.MaxValue'; if (v === -3.4028234663852886e38) return 'float.MinValue'; return `${Object.is(v, -0) ? '-0' : floatText(v).replace('e+', 'E')}f`; }
      if (v === Number.MAX_VALUE) return 'double.MaxValue';
      const s = Object.is(v, -0) ? '-0' : String(v).replace('e+', 'E'); return /[.eE]/.test(s) ? s : `${s}.0`;
    }
    if (!isNum(t) && !isSys(t, 'Boolean')) return this.enumText(t, BigInt(v));
    const n = BigInt(v);
    if (isSys(t, 'Int32')) { if (n === 2147483647n) return 'int.MaxValue'; if (n === -2147483648n) return 'int.MinValue'; }
    if (isSys(t, 'UInt32')) return n === 4294967295n ? 'uint.MaxValue' : `${n}u`;
    if (isSys(t, 'Int64')) return n === 9223372036854775807n ? 'long.MaxValue' : n === -9223372036854775808n ? 'long.MinValue' : `${n}L`;
    if (isSys(t, 'UInt64')) return n === 18446744073709551615n ? 'ulong.MaxValue' : `${n}uL`;
    return String(n);
  }
  enumText(t, v) {
    const info = this.world.enumInfo(t), name = this.tn(t);
    if (!info) return v === 0n ? `(${name})0` : `(${name})${v < 0n ? `(${v})` : v}`;
    const fix = x => (x < 0n ? BigInt.asUintN(64, x) : x), hit = info.members.find(m => m.v === v) ?? info.members.find(m => BigInt.asUintN(32, m.v) === BigInt.asUintN(32, v));
    if (hit) return `${name}.${ident(hit.name)}`;
    if (info.flags || v > 0n) {
      let left = fix(v); const parts = [];
      for (const m of [...info.members].sort((a, b) => (fix(b.v) > fix(a.v) ? 1 : -1))) { const f = fix(m.v); if (f && (left & f) === f) { parts.push(m.name); left &= ~f; } }
      if (!left && parts.length) return parts.reverse().map(p => `${name}.${ident(p)}`).join(' | ');
    }
    if (info.flags) {
      const bits = { SByte: 8, Byte: 8, Int16: 16, UInt16: 16, Int64: 64, UInt64: 64 }[this.world.enumUnderlying(t)?.name] ?? 32, rest = BigInt.asUintN(bits, ~v), m = info.members.find(x => BigInt.asUintN(bits, x.v) === rest);
      if (m) return `~${name}.${ident(m.name)}`;
    }
    return `(${name})${v < 0n ? `(${v})` : v}`;
  }

  // ---------------------------------------------------------------- expressions as text
  /** Text of e, in parentheses when it binds weaker than `p`. */
  x(e, p = 0) {
    const [s, q] = this.raw(e);
    return q < p ? `(${s})` : s;
  }
  member(obj, name, decl, isStatic, base) {
    if (isStatic) { const same = this.cur && sameType(decl.k === 'inst' ? decl.def : decl, this.cur) && !this.names.has(name); return same ? ident(name) : `${this.tn(decl)}.${ident(name)}`; }
    if (base) return `base.${ident(name)}`;
    if (obj.k === 'this') return this.names.has(name) ? `this.${ident(name)}` : ident(name);
    return `${this.x(obj, 16)}.${ident(name)}`;
  }
  viaInterface(e) {
    // Members implemented explicitly are only reachable through the interface.
    const d = this.world.resolve(e.decl); if (!d || !e.obj || !(d.image.raw(2, d.row, 0) & 0x20)) return e.obj;
    const o = this.world.resolve(e.obj.t); if (!o || (o.image.raw(2, o.row, 0) & 0x20)) return e.obj.t?.k === 'sz' ? { k: 'cast', a: e.obj, t: e.decl } : e.obj;
    const want = e.ptypes.map(fullName).join();
    for (let c = e.obj.t, i = 0; c && i < 32; i++) { const r = this.world.resolve(c); if (!r) return e.obj; if (r.image.range(2, r.row, 5, 6).some(m => r.image.s(6, m, 3) === e.m.name && (r.image.raw(6, m, 2) & 7) === 6 && r.image.methodSig(m).params.map(p => fullName(subst(p, c.args, e.margs ?? []))).join() === want)) return e.obj; c = this.world.base(c); }
    return { k: 'cast', a: e.obj, t: e.decl };
  }
  isBaseCall(e) {
    if (e.virt || e.obj?.k !== 'this' || !this.cur || sameType(e.decl.k === 'inst' ? e.decl.def : e.decl, this.cur)) return false;
    if (e.def) return !!(e.def.flags & 0x40);
    return this.methodName === e.m.name;
  }
  /** Could C# pick another overload for these arguments? Then the ones that differ from the parameter get a cast. */
  pinned(e, list, ptypes) {
    const def = e.def ?? (e.m?.row ? e.m : null);
    if (!def || !list.length) return list;
    const same = new Set(), im = def.image, name = im.s(6, def.row, 3);
    const convertible = (a, t) => {
      if (a.k === 'mkref' || t.k === 'ref') return (a.k === 'mkref') === (t.k === 'ref');
      if (isC(a, null)) return !this.world.isValueType(t);
      const from = a.k === 'box' ? a.a.t : a.t;
      if (['lambda', 'dlg'].includes(a.k)) return this.world.isDelegate(t) !== false;
      if (!from || t.k === 'mvar' || t.k === 'var' || t.k === 'gp' || sameType(from, t) || isSys(t, 'Object')) return true;
      if (isNum(from) && isNum(t)) return a.k === 'const' || !isSys(t, 'Char');
      if (from.k === 'sz' || t.k === 'sz') return from.k === t.k;
      if (this.world.isValueType(from) || this.world.isValueType(t)) return false;
      return this.world.derives(from, t) !== false || !!(this.world.resolve(t) && (this.world.resolve(t).image.raw(2, this.world.resolve(t).row, 0) & 0x20));
    };
    let owner = this.world.resolve(e.decl ?? e.t) ?? (e.k === 'ctorcall' ? im.typeDef(im.ownerOfMethod(def.row)) : null);
    const others = [], targs = (e.decl ?? e.t)?.args;
    for (let c = owner, i = 0; c && i < 16; i++) { for (const m of c.image.range(2, c.row, 5, 6)) if (c.image.s(6, m, 3) === name && !(c.image === im && m === def.row)) others.push(c.image.methodSig(m).params.map(p => subst(p, targs))); if (name === '.ctor') break; owner = this.world.base(c); c = this.world.resolve(owner); }
    if (e.k === 'ctorcall' && !e.base) others.push(this.selfParams ?? []);
    for (const o of others) {
      let fits = o.length === list.length && list.every((a, i) => convertible(a, o[i]));
      const last = o[o.length - 1];
      if (!fits && last?.k === 'sz' && list.length >= o.length - 1) fits = list.every((a, i) => convertible(a, i < o.length - 1 ? o[i] : last.el));
      if (fits) list.forEach((a, i) => { if (!o[i] || !sameType(o[i], ptypes[i])) same.add(i); });
    }
    return list.map((a, i) => { const t = ptypes[i], from = a.k === 'box' ? a.a.t : a.t; if (!same.has(i) || !t || ['mkref', 'lambda', 'dlg'].includes(a.k) || t.k === 'mvar' || (from && sameType(from, t) && !isC(a, null))) return a; return { k: 'cast', a: a.k === 'box' ? a.a : a, t }; });
  }
  args(list, ptypes = [], e = null) { if (e) list = this.pinned(e, list, ptypes); return list.map((a, i) => (a.k === 'dlg' || a.k === 'lambda' ? this.delegateText(a, ptypes[i]) : this.x(a, 1))).join(', '); }
  delegateText(e, target) {
    const wrap = !target || isSys(target, 'Object') || isSys(target, 'Delegate') || isSys(target, 'MulticastDelegate') || !(sameType(target, e.t));
    const inner = e.k === 'lambda' ? this.lambdaText(e) : this.groupText(e);
    return wrap ? `new ${this.tn(e.t)}(${inner})` : inner;
  }
  groupText(e) {
    const m = e.m, margs = e.margs.length ? `<${e.margs.map(a => this.tn(a)).join(', ')}>` : '';
    if (!m.sig.hasThis) return (e.obj ? `${this.x(e.obj, 16)}.${ident(m.name)}` : this.member(null, m.name, e.decl, true)) + margs;
    return this.member(e.obj, m.name, e.decl, false, !e.virt && e.obj.k === 'this' && !sameType(e.decl, this.cur) && !!((this.world.methodDef(m)?.flags ?? 0) & 0x40)) + margs;
  }
  lambdaText(e) {
    const refs = e.params.some(p => p.t.k === 'ref'), ps = e.params.map(p => (refs ? `${this.paramType(p)} ${this.vn(p)}` : this.vn(p)));
    const head = `${e.async ? 'async ' : ''}${ps.length === 1 && !refs ? ps[0] : `(${ps.join(', ')})`} =>`, b = e.body.filter(s => s.s !== 'label');
    if (b.length === 1 && (b[0].s === 'ret' && b[0].e || (b[0].s === 'expr' && this.isStatement(b[0].e)))) return `${head} ` + (b[0].s === 'ret' ? this.coerceText(b[0].e, e.async ? null : e.ret) : this.x(b[0].e, 1));
    if (!b.length) return `${head} { }`;
    const out = [], save = this.retType; this.retType = e.async ? null : e.ret; this.ind++; this.stmts(e.body, out); this.ind--; this.retType = save;
    return `${head}\n${this.pad()}{\n${out.join('\n')}\n${this.pad()}}`;
  }
  paramType(p) { return p.t.k === 'ref' ? `${(p.pflags & 3) === 2 ? 'out' : (p.pflags & 3) === 1 ? 'in' : 'ref'} ${this.tn(p.t.el)}` : this.tn(p.t); }
  vn(v) { return ident(v.name ?? 'unnamed'); }
  /** Type arguments, left out when the compiler can find them. */
  margsText(e) {
    if (!e.margs.length) return '';
    const ok = e.margs.every((a, n) => {
      const unify = (pat, t) => { if (!pat || !t) return false; if (pat.k === 'mvar') return pat.n === n ? sameType(t, a) : false; if (pat.k === 'sz' && t.k === 'sz') return unify(pat.el, t.el); if (pat.k === 'inst' && t.k === 'inst' && sameType(pat.def, t.def)) return pat.args.some((x, i) => unify(x, t.args[i])); return false; };
      return e.m.sig.params.some((p, i) => { const arg = e.args[i]; if (!arg || arg.k === 'dlg' || arg.k === 'const' || arg.k === 'cast') return false; if (arg.k === 'lambda') { if (p.k !== 'inst') return false; const r = p.args[p.args.length - 1], b = arg.body.filter(s => s.s !== 'label'); return r?.k === 'mvar' && r.n === n && /^Func`/.test(p.def.name) && b.length === 1 && b[0].s === 'ret' && !!b[0].e && b[0].e.k !== 'const' && sameType(b[0].e.t, a); } return unify(p.k === 'ref' ? p.el : p, arg.k === 'mkref' ? arg.a.t : arg.t); });
    });
    if (ok) return '';
    const names = e.margs.map(a => this.tn(a));
    return names.some(n => n.includes('AnonymousType')) ? '' : `<${names.join(', ')}>`;
  }
  isExtension(e) {
    if (e.obj || !e.args.length || e.args[0].k === 'mkref' || isC(e.args[0], null) || ['dlg', 'lambda'].includes(e.args[0].k)) return false;
    if (e.def) return e.def.image.attributes(6, e.def.row, null).some(a => a.type?.name === 'ExtensionAttribute');
    return ['System.Linq.Enumerable', 'System.Linq.Queryable'].includes(fullName(e.decl)) && !['Range', 'Repeat', 'Empty'].includes(e.m.name);
  }
  isStatement(e) { return ['call', 'invoke', 'new', 'assign', 'compound', 'incdec', 'await', 'nullcond', 'calli', 'objinit'].includes(e.k) && !(e.k === 'nullcond' && !['call', 'invoke'].includes(e.b.k)); }
  coerceText(e, t) { if (e.k === 'dlg' || e.k === 'lambda') return this.delegateText(e, t ?? e.t); if (e.k === 'cast' && e.user === 'implicit' && t && sameType(e.t, t)) return this.x(e.a, 1); return this.x(e, 1); }
  condText(e) { if (e?.k === 'cast' && e.user === 'implicit' && isSys(e.t, 'Boolean')) return this.x(e.a, 0); return this.x(e, 0); }
  isBoolCast(e) { return e.k === 'cast' && e.user === 'implicit' && isSys(e.t, 'Boolean'); }
  raw(e) {
    switch (e.k) {
      case 'const': { const s = this.constText(e); return [s, /^[-~]|^\(/.test(s) ? 15 : / \| /.test(s) ? 6 : 16]; }
      case 'var': return [this.vn(e.v), 16];
      case 'this': return ['this', 16];
      case 'field': {
        const auto = /^<(.+)>k__BackingField$/.exec(e.f.name);
        if (e.init) return [ident(auto?.[1] ?? e.f.name), 16];
        const own = e.f.name.startsWith('<') && !auto ? e.f.name.replace(/[<>]/g, '_') : auto?.[1] ?? e.f.name;
        return [this.member(e.obj, own, e.decl ?? e.f.decl, !e.obj, false), 16];
      }
      case 'prop': {
        const obj = e.obj ? this.viaInterface(e) : null, base = this.isBaseCall(e);
        if (e.name === null) return [`${base ? 'base' : this.x(obj, 16)}[${this.args(e.args, e.ptypes)}]`, 16];
        if (e.init) return [ident(e.name), 16];
        const s = this.member(obj, e.name, e.decl, !e.m.sig.hasThis, base);
        return [e.args.length ? `${s}(${this.args(e.args, e.ptypes)})` : s, 16];
      }
      case 'call': {
        if (e.m.name === 'Finalize' && e.obj?.k === 'this') return ['base.Finalize()', 16];
        const id = e.m.name.includes('.') ? e.m.name.slice(e.m.name.lastIndexOf('.') + 1) : e.m.name;
        if (this.isExtension(e)) this.use(e.decl.k === 'inst' ? e.decl.def : e.decl);
        if (this.isExtension(e)) return [`${this.x(e.args[0], 16)}.${ident(id)}${this.margsText(e)}(${this.args(e.args.slice(1), e.ptypes.slice(1))})`, 16];
        const obj = e.obj ? this.viaInterface(e) : null;
        return [`${this.member(obj, id, e.decl, !e.m.sig.hasThis, this.isBaseCall(e))}${this.margsText(e)}(${this.args(e.args, e.ptypes, e)})`, 16];
      }
      case 'invoke': return [`${e.obj.k === 'fnref' ? ident(e.obj.fn.v.name) + (e.margs?.length ? `<${e.margs.map(a => this.tn(a)).join(', ')}>` : '') : this.x(e.obj, 16)}(${this.args(e.args, e.ptypes)})`, 16];
      case 'fnref': return [ident(e.fn.v.name), 16];
      case 'calli': return [`${this.x(e.obj, 16)}(${this.args(e.args)})`, 16];
      case 'new': {
        const d = e.t.k === 'inst' ? e.t.def : e.t;
        if (/^<>f__AnonymousType/.test(d.name)) { const names = e.def ? e.def.image.params(e.def.row).slice(1).map(p => p.name) : []; return [`new { ${e.args.map((a, i) => { const s = this.x(a, 1), n = ident(names[i] ?? `Item${i + 1}`); return s === n || s.endsWith(`.${n}`) ? s : `${n} = ${s}`; }).join(', ')} }`, 16]; }
        if (e.nullable) return [`(${this.tn(e.t)})${this.x(e.args[0], 15)}`, 15];
        if (d.ns === 'System' && /^ValueTuple`[2-7]$/.test(d.name)) return [`(${this.args(e.args, e.ptypes)})`, 16];
        return [`new ${this.tn(e.t)}(${this.args(e.args, e.ptypes, e)})`, 16];
      }
      case 'objinit': { const s = this.raw(e.n)[0]; return [`${e.items.length && s.endsWith('()') ? s.slice(0, -2) : s} { ${e.items.map(i => (i.k === 'elems' ? `{ ${this.args(i.items)} }` : i.k === 'assign' ? `${this.x(i.l, 1)} = ${this.coerceText(i.r, i.l.t)}` : this.x(i, 1))).join(', ')} }`, 16]; }
      case 'newarr': {
        if (e.init && e.dims) { let at = 0; const level = d => (d === e.dims.length ? this.coerceText(e.init[at++], e.el) : `{ ${Array.from({ length: e.dims[d].v }, () => level(d + 1)).join(', ')} }`); return [`new ${this.tn(e.el)}[${e.dims.map(d => this.x(d)).join(', ')}] ${level(0)}`, 16]; }
        if (e.init) return [`new ${this.arrayName({ k: 'sz', el: e.el })} { ${e.init.map(a => this.coerceText(a, e.el)).join(', ')} }`, 16];
        if (e.dims) return [`new ${this.tn(e.el)}[${e.dims.map(d => this.x(d)).join(', ')}]`, 16];
        let el = e.el, tail = ''; while (el.k === 'sz') { tail += '[]'; el = el.el; }
        return [`new ${this.tn(el)}[${this.x(e.n)}]${tail}`, 16];
      }
      case 'idx': return [`${this.x(e.a, 16)}[${e.i.map(i => this.x(i)).join(', ')}]`, 16];
      case 'len': return [`${this.x(e.a, 16)}.Length`, 16];
      case 'bin': {
        const q = BINP[e.op], side = (a, pr) => (this.isBoolCast(a) ? this.x(a.a, pr) : this.x(a, pr));
        const logic = e.op === '&&' || e.op === '||';
        let a = logic ? side(e.a, q) : this.x(e.a, q), b = logic ? side(e.b, q + 1) : this.x(e.b, q + 1);
        if (logic && e.b.k === 'bin' && e.b.op === e.op) b = this.x(e.b, q);
        if (e.op === '|' && e.b.k === 'const') b = this.x(e.b, 6);
        // C# asks for clarity when a cast is followed by a minus
        if (b.startsWith('-') && (e.op === '-' || e.op === '+')) b = `(${b})`;
        const s = `${a} ${e.op} ${b}`;
        return e.ovf ? [`checked(${s})`, 16] : [s, q];
      }
      case 'un': { const a = e.op === '!' && this.isBoolCast(e.a) ? this.x(e.a.a, 15) : this.x(e.a, 15); return [`${e.op}${e.op === '-' && a.startsWith('-') ? `(${a})` : a}`, 15]; }
      case 'cast': {
        if (e.user === 'implicit' && isSys(e.t, 'Boolean')) return [`(bool)${this.x(e.a, 15)}`, 15];
        const a = this.x(e.a, 15), s = `(${this.tn(e.t)})${/^-/.test(a) ? `(${a})` : a}`;
        return e.ovf ? [`checked(${s})`, 16] : [s, 15];
      }
      case 'as': return [`${this.x(e.a, 10)} as ${this.tn(e.t)}`, 10];
      case 'is': return [`${this.x(e.a, 10)} is ${this.tn(e.of)}`, 10];
      case 'box': return this.raw(e.a);
      case 'text': return [`${this.x(e.a, 16)}.ToString()`, 16];
      case 'addr': if (e.a.k === 'deref') return this.raw(e.a.a); this.unsafe = true; return [`&${this.x(e.a, 15)}`, 15];
      case 'mkref': return [`${e.how === 'in' ? '' : `${e.how} `}${this.x(e.a, 1)}`, 1];
      case 'deref': if (e.a.t?.k === 'ref') return this.raw(e.a); this.unsafe = true; return [`*${this.x(e.a, 15)}`, 15];
      case 'cond': return [`${this.isBoolCast(e.c) ? this.x(e.c.a, 3) : this.x(e.c, 3)} ? ${this.x(this.armed(e.a, e.b, e.t), 2)} : ${this.x(e.b, 2)}`, 2];
      case 'coalesce': return [`${this.x(e.a, 4)} ?? ${this.x(e.b, 3)}`, 3];
      case 'nullcond': {
        const recv = this.x(e.a, 16), mark = '\u0001'; const save = e.v.name; e.v.name = null;
        const inner = this.nullTail(e.b, e.v, mark); e.v.name = save;
        return [recv + inner, 16];
      }
      case 'assign': return [`${this.lhs(e.l)} = ${this.coerceText(e.r, e.l.t)}`, 1];
      case 'compound': return [`${this.lhs(e.l)} ${e.op}= ${this.coerceText(e.r, e.l.t)}`, 1];
      case 'incdec': return [e.pre ? `${e.op}${this.lhs(e.l)}` : `${this.lhs(e.l)}${e.op}`, 15];
      case 'interp': return [`$"${e.parts.map(p => (p.k === 'lit' ? esc(p.v, '"').replace(/[{}]/g, '$&$&') : `{${/[?:]/.test(this.x(p.a, 3)) || p.a.k === 'cond' ? `(${this.x(p.a)})` : this.x(p.a, 3)}${p.align ? `,${this.x(p.align)}` : ''}${p.fmt && p.fmt.v !== null ? `:${esc(p.fmt.v, '"')}` : ''}}`)).join('')}"`, 16];
      case 'typeof': return [`typeof(${this.tn(e.of)})`, 16];
      case 'sizeof': this.unsafe = !isNum(e.of); return [`sizeof(${this.tn(e.of)})`, 16];
      case 'default': return [`default(${this.tn(e.t)})`, 16];
      case 'await': return [`await ${this.x(e.a, 15)}`, 15];
      case 'dlg': case 'lambda': return [this.delegateText(e, e.bare ? e.t : null), 16];
      case 'stackalloc': this.unsafe = true; return [`stackalloc byte[${this.x(e.n)}]`, 16];
      case 'token': return [e.ref.kind === 'type' ? `typeof(${this.tn(e.ref.type)}).TypeHandle` : `/* handle of ${e.ref.name} */ default(${this.tn(e.t)})`, 16];
      case 'ftn': return [`&${ident(e.m.name)}`, 15];
      case 'closure': return ['null /* closure */', 16];
      default: throw new Error(`no text for expression ${e.k}`);
    }
  }
  /** `c ? derived : other` needs one arm cast when neither type converts to the other. */
  armed(a, b, t) {
    if (!t || isNum(t) || isC(a, null) || !a.t || !b.t || sameType(a.t, b.t) || a.k === 'dlg' || a.k === 'lambda') return isC(b, null) || !a.t ? a : a.k === 'lambda' || a.k === 'dlg' ? { ...a, bare: false } : a;
    if (isNum(a.t) || isC(b, null)) return a;
    return this.world.derives(a.t, b.t) || this.world.derives(b.t, a.t) ? a : { k: 'cast', a, t };
  }
  lhs(e) { return this.x(e, 15); }
  nullTail(e, v) {
    const wrap = o => { if (isV(o, v)) return '?'; return this.nullTail(o, v); };
    switch (e.k) {
      case 'field': return `${wrap(e.obj)}.${ident(/^<(.+)>k__BackingField$/.exec(e.f.name)?.[1] ?? e.f.name)}`;
      case 'prop': return e.name === null ? `${wrap(e.obj)}[${this.args(e.args, e.ptypes)}]` : `${wrap(e.obj)}.${ident(e.name)}`;
      case 'call': return `${wrap(e.obj)}.${ident(e.m.name)}${this.margsText(e)}(${this.args(e.args, e.ptypes)})`;
      case 'invoke': return isV(e.obj, v) ? `?.Invoke(${this.args(e.args, e.ptypes)})` : `${this.nullTail(e.obj, v)}(${this.args(e.args, e.ptypes)})`;
      case 'idx': return `${wrap(e.a)}[${e.i.map(i => this.x(i)).join(', ')}]`;
      case 'len': return `${wrap(e.a)}.Length`;
      default: throw new Error(`no null-conditional text for ${e.k}`);
    }
  }

  // ---------------------------------------------------------------- statements as text
  pad() { return '    '.repeat(this.ind); }
  block(list, out) { out.push(`${this.pad()}{`); this.ind++; this.stmts(list, out); this.ind--; out.push(`${this.pad()}}`); }
  stmts(list, out) {
    list.forEach((x, i) => {
      const P = this.pad();
      switch (x.s) {
        case 'label': out.push(`${P.slice(4)}${this.label(x.id)}:${i === list.length - 1 ? ';' : ''}`); break;
        case 'goto': out.push(`${P}goto ${this.label(x.to)};`); break;
        case 'expr': {
          const e = x.e;
          if (e.k === 'ctorcall') { if (e.args.length || !e.base) out.push(`${P}/* ${e.base ? 'base' : 'this'}(${this.args(e.args, e.ptypes)}) */`); break; }
          if (e.k === 'initarr') throw new Error('the data of an array initialiser could not be placed');
          if (e.k === 'closure') break;
          const post = e.k === 'incdec' && e.pre ? { ...e, pre: false } : e;
          out.push(this.isStatement(e) ? `${P}${this.x(post)};` : `${P}_ = ${this.x(e, 1)};`); break;
        }
        case 'decl': {
          if (x.v.t && isClosureType(x.v.t)) break;
          const type = x.v.t?.k === 'ref' ? this.tn(x.v.t) : this.tn(x.v.t), t = type.includes('AnonymousType') || !x.v.t ? 'var' : type;
          const init = x.v.t?.k === 'ref' && x.e ? `ref ${this.x(x.e.k === 'addr' ? x.e.a : x.e, 1)}` : x.e ? this.coerceText(x.e, x.v.t) : null;
          out.push(`${P}${t} ${this.vn(x.v)}${init === null ? '' : ` = ${init}`};`); break;
        }
        case 'ret': out.push(x.e ? `${P}return ${this.retType?.k === 'ref' ? `ref ${this.x(x.e.k === 'addr' ? x.e.a : x.e)}` : this.coerceText(x.e, this.retType)};` : `${P}return;`); break;
        case 'throw': out.push(x.e ? `${P}throw ${this.x(x.e)};` : `${P}throw;`); break;
        case 'gotocase': { const v = x.c.v[0]; out.push(`${P}goto case ${typeof v === 'number' ? v : this.x(v)};`); break; }
        case 'break': case 'continue': out.push(`${P}${x.s};`); break;
        case 'yield': out.push(`${P}yield return ${this.x(x.e)};`); break;
        case 'ybreak': out.push(`${P}yield break;`); break;
        case 'mark': break;
        case 'localfn': { const f = x.fn, save = this.retType; this.retType = f.async ? (f.ret.k === 'inst' ? f.ret.args[0] : null) : f.ret; out.push('', `${P}${f.async ? 'async ' : ''}${this.tn(f.ret)} ${ident(f.v.name)}${f.margs.length ? `<${f.margs.map(g => ident(g.name)).join(', ')}>` : ''}(${f.params.map(p => `${this.paramType(p)} ${this.vn(p)}`).join(', ')})`); this.block(f.body, out); this.retType = save; break; }
        case 'if': {
          out.push(`${P}if (${this.condText(x.c)})`); this.block(x.a, out);
          let b = x.b;
          while (b.length === 1 && b[0].s === 'if') { out.push(`${P}else if (${this.condText(b[0].c)})`); this.block(b[0].a, out); b = b[0].b; }
          if (b.length) { out.push(`${P}else`); this.block(b, out); }
          break;
        }
        case 'while': out.push(`${P}while (${x.c ? this.condText(x.c) : 'true'})`); this.block(x.body, out); break;
        case 'do': out.push(`${P}do`); this.block(x.body, out); out[out.length - 1] += ` while (${this.condText(x.c)});`; break;
        case 'for': { const step = x.step.k === 'incdec' ? { ...x.step, pre: false } : x.step; out.push(`${P}for (${x.init ? `${x.decl ? `${this.tn(x.decl.t)} ` : ''}${this.x(x.init)}` : ''}; ${this.condText(x.c)}; ${this.x(step)})`); this.block(x.body, out); break; }
        case 'foreach': out.push(`${P}foreach (${/AnonymousType/.test(this.tn(x.v.t)) ? 'var' : this.tn(x.v.t)} ${this.vn(x.v)} in ${this.x(x.e)})`); this.block(x.body, out); break;
        case 'using': { let used = false; const r = new Set(); for (const s of x.body) refsOf(s, r); used = r.has(x.v); out.push(`${P}using (${used ? `${this.tn(x.v.t)} ${this.vn(x.v)} = ` : ''}${this.x(x.e)})`); this.block(x.body, out); break; }
        case 'lock': out.push(`${P}lock (${this.x(x.e)})`); this.block(x.body, out); break;
        case 'switch': {
          out.push(`${P}switch (${this.x(x.e)})`, `${P}{`); this.ind++;
          const body = l => { this.ind++; if (l.some(s => s.s === 'decl')) this.block(l, out); else this.stmts(l, out); this.ind--; };
          for (const c of x.cases) { for (const v of c.v) out.push(`${this.pad()}case ${typeof v === 'number' ? v : this.x(v)}:`); body(c.body); }
          if (x.def) { out.push(`${this.pad()}default:`); body(x.def); }
          this.ind--; out.push(`${P}}`); break;
        }
        case 'try': {
          out.push(`${P}try`); this.block(x.body, out);
          for (const c of x.catches) {
            const r = new Set(); for (const s of c.body) refsOf(s, r); const used = r.has(c.v) || (c.when && effects(c.when).vars.has(c.v)), any = isSys(c.t, 'Object');
            out.push(`${P}catch${any ? '' : ` (${this.tn(c.t)}${used ? ` ${this.vn(c.v)}` : ''})`}${c.when ? ` when (${this.condText(c.when)})` : ''}`); this.block(c.body, out);
          }
          if (x.fault) { out.push(`${P}catch // IL fault block`); this.block([...x.fin, { s: 'throw', e: null }], out); } else if (x.fin) { out.push(`${P}finally`); this.block(x.fin, out); }
          break;
        }
        default: throw new Error(`no text for statement ${x.s}`);
      }
    });
  }
  label(id) { let n = this.labels.get(id); if (!n) this.labels.set(id, n = `IL_${/^[LTF]?([\d.]+)/.test(id) ? Number(/([\d.]+)/.exec(id)[1]).toString(16).replace('.', '_').padStart(4, '0') : this.labels.size}${String(id)[0] === 'T' ? '_try' : ''}`); return n; }

  // ---------------------------------------------------------------- names for locals
  nameLocals(list, params, taken) {
    const used = new Set([...taken, ...params.map(p => p.name)]), order = [], hints = new Map(), loop = new Set();
    const add = v => { if (v && !order.includes(v)) order.push(v); };
    const seen = new Set();
    const ex = e => visit(e, x => {
      if (x.k === 'var' && !seen.has(x.v)) { seen.add(x.v); order.push(x.v); }
      if (x.k === 'assign' && x.l.k === 'var' && !hints.has(x.l.v)) hints.set(x.l.v, x.r);
      if (x.k === 'lambda') { for (const p of x.params) if (!seen.has(p)) { seen.add(p); p.lambda = true; order.push(p); } x.body.forEach(walk); }
    });
    const walk = s => {
      if (s.s === 'decl' && s.e) hints.set(s.v, s.e);
      if (s.s === 'for' && s.init?.l?.k === 'var') loop.add(s.init.l.v);
      if (s.s === 'using') hints.set(s.v, s.e);
      if (s.v && !seen.has(s.v)) { seen.add(s.v); order.push(s.v); }
      for (const [o, k] of slots(s)) ex(o[k]);
      for (const c of s.catches ?? []) { if (c.v && !seen.has(c.v)) { seen.add(c.v); order.push(c.v); } if (c.v) { c.v.hint ??= 'ex'; } }
      for (const l of lists(s)) l.forEach(walk);
    };
    list.forEach(walk); void add;
    const uniq = base => { let n = base, i = 2; while (used.has(n) || KEYWORDS.has(n)) n = `${base}${i++}`; used.add(n); return n; };
    const camel = s => { s = s.replace(/`\d+$/, '').replace(/^I(?=[A-Z][a-z])/, '').replace(/[^\w]/g, ''); s = s.replace(/^_+|^m_/, ''); return s ? s[0].toLowerCase() + s.slice(1) : 'value'; };
    const fromExpr = e => {
      if (!e) return null;
      if (e.k === 'cast' || e.k === 'as' || e.k === 'box' || e.k === 'await') return fromExpr(e.a);
      if (e.k === 'len') return 'length';
      if (e.k === 'prop' && e.name && !/^(Item|Current|Value|Instance|Length|Count)$/.test(e.name)) return camel(e.name);
      if (e.k === 'prop' && e.name === 'Count') return 'count';
      if (e.k === 'field') return camel(/^<(.+)>k__/.exec(e.f.name)?.[1] ?? e.f.name);
      if (e.k === 'call') { const m = /^(?:Get|Find|Create|Load|Read|Parse|Calculate|Compute)([A-Z]\w+)$/.exec(e.m.name); if (/^(GetComponent|GetComponentInParent|GetComponentInChildren|FindObjectOfType|AddComponent|Instantiate)$/.test(e.m.name)) return null; return m && !/^(Type|Enumerator|Value|Object)$/.test(m[1]) ? camel(m[1]) : null; }
      return null;
    };
    const fromType = t => {
      if (!t) return 'value';
      if (t.k === 'sz' || t.k === 'arr') return 'array';
      if (t.k === 'ptr') return 'ptr';
      if (t.k === 'fn') return 'function';
      if (t.k === 'ref') return 'reference';
      if (t.k === 'gp') return 'value';
      if (t.k === 'inst') { const n = t.def.name; return /^List`|^IList`/.test(n) ? 'list' : /^Dictionary`|^IDictionary`/.test(n) ? 'dictionary' : isSys(t.def, 'Nullable`1') ? fromType(t.args[0]) : camel(n); }
      if (t.ns === 'System' && !t.decl) { if (isSys(t, 'Boolean')) return 'flag'; if (isSys(t, 'String')) return 'text'; if (isSys(t, 'Char')) return 'c'; if (isSys(t, 'Object')) return 'obj'; if (isNum(t)) return 'num'; }
      return camel(t.name);
    };
    const letters = ['i', 'j', 'k', 'l', 'm', 'n'];
    for (const v of order) {
      if (v.kind === 'arg' && !v.lambda) continue;
      if (v.kind === 'fn') { v.name = uniq(v.name); continue; }
      if (v.lambda) { v.name = uniq(/^[<$]/.test(v.name) || !v.name ? fromType(v.t) : v.name); continue; }
      if (loop.has(v) && isNum(v.t) && !v.hint) { v.name = uniq(letters.find(x => !used.has(x)) ?? 'i'); continue; }
      v.name = uniq((v.hint && !/[^\w]/.test(v.hint) ? v.hint : null) ?? fromExpr(hints.get(v)) ?? fromType(v.t));
    }
    return used;
  }

  // ---------------------------------------------------------------- members
  /** The body of a method as tree, with the statistics kept. Returns { list, error }. */
  bodyOf(row) {
    this.cache ??= new Map();
    if (this.cache.has(row)) return this.cache.get(row);
    let r;
    try {
      const b = new Body(this, this.image, row), list = b.run();
      for (const fn of b.localFns) list.push({ s: 'localfn', fn });
      r = { list, body: b };
    } catch (e) { r = { list: null, error: String(e?.message ?? e), body: null, stack: e?.stack }; }
    this.cache.set(row, r);
    return r;
  }
  accessor(row) { return row ? this.image.method(row) : null; }
  attrs(table, row, prefix = '') {
    const out = [];
    for (const a of this.image.attributes(table, row, this.world)) {
      if (!a.type || SKIP_ATTR.test(fullName(a.type)) || generated(a.type.name)) continue;
      const val = x => this.attrValue(x.v, x.t);
      const name = this.tn(a.type).replace(/Attribute$/, '');
      const args = [...a.fixed.map(val), ...a.named.map(n => `${ident(n.name)} = ${val(n)}`)];
      out.push(`[${prefix}${name}${args.length ? `(${args.join(', ')})` : ''}]${a.unread ? ' // arguments not readable' : ''}`);
    }
    return out;
  }
  attrValue(v, t) {
    if (v === null || v === undefined) return 'null';
    if (Array.isArray(v)) return `new ${this.tn(t)} { ${v.map(x => this.attrValue(x.v, x.t)).join(', ')} }`;
    if (v.typeName !== undefined) { if (!v.typeName) return 'null'; const full = v.typeName.split(',')[0]; return `typeof(${full.replace(/\+/g, '.').replace(/`(\d+)(\[.*)?$/, (_, n) => `<${','.repeat(n - 1)}>`)})`; }
    if (v.boxed) return this.attrValue(v.v, v.boxed);
    return this.constText({ v, t });
  }
  constraints(gps) { return gps.map(g => { const c = []; if (g.flags & 4) c.push('class'); if (g.flags & 8) c.push('struct'); for (const t of g.constraints) if (!isSys(t, 'ValueType')) c.push(this.tn(subst(t, this.targs, this.margs))); if (g.flags & 0x10 && !(g.flags & 8)) c.push('new()'); return c.length ? ` where ${ident(g.name)} : ${c.join(', ')}` : ''; }).join(''); }
  paramList(row, sig, ext) {
    const im = this.image, info = im.params(row);
    return sig.params.map((raw, i) => {
      const t = subst(raw, this.targs, this.margs), p = info[i + 1], fl = p?.flags ?? 0;
      const at = p ? im.attributes(8, p.row, null).map(a => a.type?.name) : [], own = p ? this.attrs(8, p.row).join('') : '';
      const mod = t.k === 'ref' ? ((fl & 3) === 2 ? 'out ' : (fl & 1) || at.includes('IsReadOnlyAttribute') ? 'in ' : 'ref ') : at.includes('ParamArrayAttribute') ? 'params ' : '';
      let dflt = '';
      if (p && fl & 0x1000) { const c = im.constant(8, p.row); if (c) dflt = ` = ${c.v === null ? (this.world.isValueType(t) || t.k === 'gp' ? 'default' : 'null') : this.constText({ v: c.v, t: this.world.isEnum(t) || (t.vt && !isNum(t) && !isSys(t, 'Boolean') && !isSys(t, 'Decimal')) ? t : c.t })}`; } else if (p && fl & 0x10) dflt = ' = default';
      return `${own ? `${own} ` : ''}${ext && i === 0 ? 'this ' : ''}${mod}${this.tn(t.k === 'ref' ? t.el : t)} ${ident(p?.name || `arg${i}`)}${dflt}`;
    }).join(', ');
  }
  explicitImpl(row) {
    const r = this.image.index(25, 1, true).get(`6:${row}`)?.[0];
    if (!r || !this.image.s(6, row, 3).includes('.')) return null;
    const [t, i] = this.image.coded(25, r, 2), m = this.image.token(((t << 24) | i) >>> 0);
    return { type: subst(m.decl, this.targs), name: m.name };
  }
  modifiers(m, isInterface, isStruct) {
    const f = m.flags, out = [];
    if (isInterface) { if (f & 0x10) out.push('static'); if ((f & 7) !== 6) out.push(ACCESS[f & 7]); return out; }
    out.push(ACCESS[f & 7]);
    if (f & 0x10) out.push('static');
    if (f & 0x40) {
      if (f & 0x400) out.push('abstract', ...(f & 0x100 ? [] : ['override']));
      else if (f & 0x100) { if (!(f & 0x20) && !isStruct) out.push('virtual'); } else { if (f & 0x20) out.push('sealed'); out.push('override'); }
    }
    return out;
  }
  /** Writes one method; `lines` collects text at the current indentation. */
  method(row, lines, ctx) {
    const im = this.image, m = im.method(row), sig = im.methodSig(row), gps = im.genericParams(6, row), P = () => this.pad();
    this.margs = gps.map(g => ({ k: 'gp', name: g.name }));
    const typeName = ident(this.cur.name), isCtor = m.name === '.ctor', isStaticCtor = m.name === '.cctor';
    this.methodName = m.name;
    for (const a of this.attrs(6, row)) lines.push(P() + a);
    if (m.flags & 0x2000) { const r = im.index(28, 1, true).get(`6:${row}`)?.[0]; if (r) { const entry = im.s(28, r, 2), fl = im.raw(28, r, 0), cs = { 4: 'Unicode', 6: 'Auto' }[fl & 6], cc = { 0x200: 'Cdecl', 0x300: 'StdCall', 0x400: 'ThisCall', 0x500: 'FastCall' }[fl & 0x700]; this.usings.add('System.Runtime.InteropServices'); lines.push(`${P()}[DllImport("${esc(im.s(26, im.raw(28, r, 3), 0), '"')}"${entry !== m.name ? `, EntryPoint = "${esc(entry, '"')}"` : ''}${cs ? `, CharSet = CharSet.${cs}` : ''}${cc && cc !== 'StdCall' ? `, CallingConvention = CallingConvention.${cc}` : ''}${fl & 0x40 ? ', SetLastError = true' : ''})]`); } }
    const ex = this.explicitImpl(row), mods = isStaticCtor ? ['static'] : ex ? (m.flags & 0x10 ? ['static'] : []) : this.modifiers(m, ctx.isInterface, ctx.isStruct);
    const isExt = !!(m.flags & 0x10) && im.attributes(6, row, null).some(a => a.type?.name === 'ExtensionAttribute');
    if (m.flags & 0x2000 || (!m.rva && !(m.flags & 0x400) && !ctx.isInterface)) mods.push('extern');
    const ret = subst(sig.ret, this.targs, this.margs), generics = gps.length ? `<${gps.map(g => ident(g.name)).join(', ')}>` : '';
    this.unsafe = false; this.labels = new Map(); this.names = new Set(); this.retType = ret;
    const ps = this.paramList(row, sig, isExt);
    const at = lines.length;
    lines.push('');
    let init = '', failed = null, body = null, gotos = 0;
    const has = !!m.rva;
    if (has) {
      this.stats.methods++;
      const r = this.bodyOf(row);
      if (r.list) {
        try {
          let list = r.list;
          const fns = list.filter(s => s.s === 'localfn').map(s => s.fn);
          if (isCtor) { const i = list.findIndex(s => s.s === 'expr' && s.e.k === 'ctorcall'); if (i >= 0) { const c = list[i].e; list = [...list.slice(0, i).filter(s => !ctx.hoisted?.has(s)), ...list.slice(i + 1)]; if (!c.base || c.args.length) init = c; } }
          if (isStaticCtor) list = list.filter(s => !ctx.hoisted?.has(s));
          if (m.name === 'Finalize' && list.length === 1 && list[0].s === 'try' && list[0].fin?.length === 1) { list = list[0].body; ctx.finalizer = true; }
          const params = r.body.params, whole = [...list];
          if (init) whole.unshift({ s: 'expr', e: init });
          if (!r.named) {
            declare(list);
            const taken = new Set([...fns.map(f => f.v.name), ...fns.flatMap(f => f.params.map(p => p.name))]);
            r.named = this.nameLocals([...list, ...(init ? [{ s: 'expr', e: init }] : [])], params, taken); r.decl = list;
          } else list = r.decl;
          this.names = r.named; gotos = 0; eachStmt(whole, s => { if (s.s === 'goto') gotos++; });
          const save = this.retType;
          if (r.body.isAsync) { this.retType = ret.k === 'inst' ? ret.args[0] : null; mods.push('async'); }
          const out = [];
          this.ind++; this.stmts(list, out);
          this.ind--; this.retType = save;
          for (const n of r.body.notes) out.unshift(`${this.pad()}    // ReversePort: ${n}`);
          body = out;
          if (init) { this.selfParams = sig.params.map(t => subst(t, this.targs)); init = ` : ${init.base ? 'base' : 'this'}(${this.args(init.args, init.ptypes, init)})`; }
          if (r.body.root.unsafe) this.unsafe = true;
        } catch (e) { failed = String(e?.message ?? e); if (init && typeof init !== 'string') init = ''; if (process.env.RP_DEBUG) console.error(e); }
      } else { failed = r.error; if (process.env.RP_DEBUG) console.error(r.stack); }
      if (failed) {
        this.stats.failed++; this.failures.push({ method: `${fullName(this.cur)}.${m.name}`, reason: failed });
        body = [`${this.pad()}    // ReversePort could not rebuild this method (${failed.replace(/\s+/g, ' ')}). The IL is below.`, ...this.ilText(row).map(l => `${this.pad()}    // ${l}`), `${this.pad()}    throw new System.NotImplementedException("not decompiled");`];
      } else if (gotos) this.stats.gotos++; else this.stats.exact++;
    }
    if (this.unsafe) mods.push('unsafe');
    const op = /^op_(\w+)$/.exec(m.name);
    let name;
    if (isCtor || isStaticCtor) name = `${typeName}(${ps})${init || ''}`;
    else if (ctx.finalizer && m.name === 'Finalize') { name = `~${typeName}()`; mods.length = 0; ctx.finalizer = false; } else if (op && m.flags & 0x800 && OPNAMES[m.name]) name = m.name === 'op_Implicit' || m.name === 'op_Explicit' ? `${m.name === 'op_Implicit' ? 'implicit' : 'explicit'} operator ${this.tn(ret)}(${ps})` : `${this.tn(ret)} operator ${OPNAMES[m.name]}(${ps})`;
    else name = `${this.tn(ret)} ${ex ? `${this.tn(ex.type)}.${ident(ex.name)}` : ident(m.name)}${generics}(${ps})${(m.flags & 0x140) === 0x40 || ex ? '' : this.constraints(gps)}`;
    lines[at] = `${P()}${[...mods, name].join(' ')}`;
    if (!has) { lines[at] += ';'; return; }
    lines.push(`${P()}{`, ...body, `${P()}}`);
  }
  ilText(row) {
    try {
      const b = this.image.body(row);
      return decodeIL(b.code).map(x => { let a = x.arg; if (/tok$/.test('') || typeof a === 'number' && /^(call|callvirt|newobj|ld(s?fld|s?flda|str|token|ftn|virtftn|obj|elem|elema)|st(s?fld|obj|elem)|box|unbox|unbox\.any|castclass|isinst|newarr|initobj|constrained\.|sizeof|jmp|calli)$/.test(x.op)) { try { const t = this.image.token(a); a = t.kind === 'string' ? JSON.stringify(t.value) : t.kind === 'type' ? fullName(t.type) : t.kind === 'sig' ? 'signature' : `${fullName(t.decl)}::${t.name}`; } catch { a = `token 0x${a.toString(16)}`; } } else if (/^(b|leave)/.test(x.op) && typeof a === 'number') a = `IL_${a.toString(16).padStart(4, '0')}`; return `IL_${x.off.toString(16).padStart(4, '0')}: ${x.op}${a === undefined ? '' : ` ${Array.isArray(a) ? a.map(t => `IL_${t.toString(16).padStart(4, '0')}`).join(', ') : a}`}`.replace(/[\r\n]+/g, ' '); });
    } catch (e) { return [`(IL not readable: ${e.message})`]; }
  }
  isGeneratedMember(table, row, name) { return (generated(name) && !/^<(.+)>k__BackingField$/.test(name)) || this.image.attributes(table, row, null).some(a => a.type?.name === 'CompilerGeneratedAttribute'); }

  // ---------------------------------------------------------------- types
  /** Assignments in front of the base constructor call, the same in every constructor, are field initialisers. */
  hoist(row, isStruct) {
    const im = this.image, inits = new Map(), hoisted = new Set();
    const ctors = im.range(2, row, 5, 6).filter(m => im.s(6, m, 3) === '.ctor'), cctor = im.range(2, row, 5, 6).find(m => im.s(6, m, 3) === '.cctor');
    const leading = [];
    if (!isStruct) for (const c of ctors) {
      const l = this.bodyOf(c).list; if (!l) return { inits, hoisted };
      const i = l.findIndex(s => s.s === 'expr' && s.e.k === 'ctorcall');
      if (i < 0) return { inits, hoisted };
      if (!l[i].e.base) continue;
      const own = [];
      for (const s of l.slice(0, i)) { const e = s.s === 'expr' && s.e.k === 'assign' && s.e.l.k === 'field' && s.e.l.obj?.k === 'this' ? s.e : null; let ok = !!e; if (e) visit(e.r, x => { if (x.k === 'var' && x.v.kind !== 'cap' || x.k === 'this') ok = false; if (x.k === 'lambda') eachStmt(x.body, y => slots(y).forEach(([o, k]) => visit(o[k], z => { if (z.k === 'this' || (z.k === 'var' && z.v.kind === 'arg' && !x.params.includes(z.v))) ok = false; }))); }); if (!ok) break; own.push([s, e]); }
      leading.push(own);
    }
    if (leading.length) {
      const n = Math.min(...leading.map(l => l.length));
      for (let i = 0; i < n; i++) {
        if (!leading.every(l => l[i][1].l.f.row === leading[0][i][1].l.f.row)) break;
        inits.set(leading[0][i][1].l.f.row, leading[0][i][1]); for (const l of leading) hoisted.add(l[i][0]);
      }
    }
    if (cctor && im.raw(2, row, 0) & 0x100000) {
      const l = this.bodyOf(cctor).list;
      for (const s of l ?? []) { const e = s.s === 'expr' && s.e.k === 'assign' && s.e.l.k === 'field' && !s.e.l.obj ? s.e : null; let ok = !!e; if (e) visit(e.r, x => { if (x.k === 'var') ok = false; }); if (!ok || inits.has(e.l.f.row)) break; inits.set(e.l.f.row, e); hoisted.add(s); }
    }
    return { inits, hoisted };
  }
  initText(e, t) {
    // Lambdas in initialisers hold statements of their own.
    if (!e.named) { const l = [{ s: 'expr', e }]; visit(e, x => { if (x.k === 'lambda') declare(x.body); }); this.nameLocals(l, [], new Set()); e.named = true; }
    this.names = new Set(); this.labels = new Map();
    return this.coerceText(e.r, t);
  }
  type(row, lines) {
    const im = this.image, t = im.typeDef(row), flags = im.raw(2, row, 0), saveCur = this.cur, saveT = this.targs, P = () => this.pad();
    this.cur = t;
    const gps = im.genericParams(2, row), outerN = t.decl ? im.genericParams(2, t.decl.row).length : 0;
    this.targs = gps.map(g => ({ k: 'gp', name: g.name })); this.margs = [];
    const base = im.baseOf(row), isInterface = !!(flags & 0x20), isEnum = t.isEnum, isStruct = t.vt && !isEnum, isDelegate = !!base && isSys(base, 'MulticastDelegate');
    if (flags & 0x2000 && !isEnum && !isDelegate) { this.usings.add('System'); lines.push(`${P()}[Serializable]`); }
    if ((flags & 0x18) === 0x10) { this.usings.add('System.Runtime.InteropServices'); const cl = im.index(15, 2).get(row)?.[0]; lines.push(`${P()}[StructLayout(LayoutKind.Explicit${cl && im.raw(15, cl, 1) ? `, Size = ${im.raw(15, cl, 1)}` : ''})]`); }
    lines.push(...this.attrs(2, row).map(a => P() + a));
    const access = TYPE_ACCESS[flags & 7], name = `${ident(t.name)}${gps.length > outerN ? `<${gps.slice(outerN).map(g => `${g.flags & 1 ? 'out ' : g.flags & 2 ? 'in ' : ''}${ident(g.name)}`).join(', ')}>` : ''}`;
    if (isDelegate) {
      const inv = im.range(2, row, 5, 6).find(m => im.s(6, m, 3) === 'Invoke'), sig = im.methodSig(inv);
      lines.push(`${P()}${access} delegate ${this.tn(subst(sig.ret, this.targs))} ${name}(${this.paramList(inv, sig)})${this.constraints(gps.slice(outerN))};`);
      this.cur = saveCur; this.targs = saveT; return;
    }
    if (isEnum) {
      const under = this.world.enumUnderlying(t);
      lines.push(`${P()}${access} enum ${name}${under && !isSys(under, 'Int32') ? ` : ${this.tn(under)}` : ''}`, `${P()}{`);
      let next = 0n;
      const info = this.world.enumInfo(t), hex = info.flags;
      this.ind++;
      for (const f of im.range(2, row, 4, 4)) { const c = im.constant(4, f); if (!c) continue; const v = BigInt(c.v); for (const a of this.attrs(4, f)) lines.push(P() + a); lines.push(`${P()}${ident(im.s(4, f, 1))}${v === next && !hex ? '' : ` = ${v}`},`); next = v + 1n; }
      this.ind--; lines.push(`${P()}}`); this.cur = saveCur; this.targs = saveT; return;
    }
    const methods = im.range(2, row, 5, 6), isRecord = methods.some(m => im.s(6, m, 3) === '<Clone>$');
    const kind = isInterface ? 'interface' : isStruct ? 'struct' : isRecord ? 'record' : 'class';
    const mods = [access];
    if (!isInterface && !isStruct) { if ((flags & 0x180) === 0x180) mods.push('static'); else if (flags & 0x80) mods.push('abstract'); else if (flags & 0x100) mods.push('sealed'); }
    if (isStruct) { const at = im.attributes(2, row, null).map(a => a.type?.name); if (at.includes('IsReadOnlyAttribute')) mods.push('readonly'); if (at.includes('IsByRefLikeAttribute')) mods.push('ref'); }
    const bases = [];
    if (base && !isStruct && !isSys(base, 'Object') && !isInterface) bases.push(this.tn(subst(base, this.targs)));
    for (const r of im.index(9, 0).get(row) ?? []) { const it = subst(im.typeToken(...im.coded(9, r, 1)), this.targs); if (isRecord && /^IEquatable`1$/.test((it.def ?? it).name)) continue; bases.push(this.tn(it)); }
    lines.push(`${P()}${mods.join(' ')} ${kind} ${name}${bases.length ? ` : ${[...new Set(bases)].join(', ')}` : ''}${this.constraints(gps.slice(outerN))}`, `${P()}{`);
    this.ind++;
    const { inits, hoisted } = this.hoist(row, isStruct), ctx = { isInterface, isStruct, hoisted }, sections = [];
    // ---- properties and events know which methods are theirs
    const sem = new Map(), props = [], events = [];
    const semOf = (table, r) => { const out = {}; for (const s of im.index(24, 2, true).get(`${table}:${r}`) ?? []) { out[im.raw(24, s, 0)] = im.raw(24, s, 1); sem.set(im.raw(24, s, 1), true); } return out; };
    for (const pm of im.index(21, 0).get(row) ?? []) for (const p of im.range(21, pm, 1, 23)) props.push({ row: p, name: im.s(23, p, 1), acc: semOf(23, p) });
    for (const em of im.index(18, 0).get(row) ?? []) for (const e of im.range(18, em, 1, 20)) events.push({ row: e, name: im.s(20, e, 1), acc: semOf(20, e) });
    const fieldRows = im.range(2, row, 4, 4), byName = new Map(fieldRows.map(f => [im.s(4, f, 1), f])), eventNames = new Set(events.map(e => e.name));
    // ---- fields
    const fields = [];
    for (const f of fieldRows) {
      const n = im.s(4, f, 1), fl = im.raw(4, f, 0);
      if (n.startsWith('<') || (eventNames.has(n) && (fl & 7) === 1)) continue;
      for (const a of this.attrs(4, f)) fields.push(P() + a);
      if (fl & 0x80) { this.usings.add('System'); fields.push(`${P()}[NonSerialized]`); }
      const off = im.index(16, 1).get(f)?.[0]; if (off && (flags & 0x18) === 0x10) fields.push(`${P()}[FieldOffset(${im.raw(16, off, 0)})]`);
      this.unsafe = false;
      const ft = subst(im.fieldType(f), this.targs), c = fl & 0x40 ? im.constant(4, f) : null, e = inits.get(f);
      const type = this.tn(ft);
      const value = c ? ` = ${this.constText({ v: c.v, t: this.world.isEnum(ft) ? ft : c.t })}` : e ? ` = ${this.initText(e, ft)}` : '';
      fields.push(`${P()}${[ACCESS[fl & 7], c ? 'const' : fl & 0x10 ? 'static' : '', !c && fl & 0x20 ? 'readonly' : '', this.unsafe ? 'unsafe' : '', type].filter(Boolean).join(' ')} ${ident(n)}${value};`);
    }
    if (fields.length) sections.push(fields);
    for (const e of events) {
      const out = [], add = im.method(e.acc[8]), et = subst(im.typeToken(...im.coded(20, e.row, 2)), this.targs), ex = this.explicitImpl(e.acc[8]);
      for (const a of this.attrs(20, e.row)) out.push(P() + a);
      const auto = byName.has(e.name) || isInterface || add.flags & 0x400, head = `${P()}${[...(ex ? [] : this.modifiers(add, isInterface, isStruct)), 'event', this.tn(et)].join(' ')} ${ex ? `${this.tn(ex.type)}.` : ''}${ident(e.name.slice(e.name.lastIndexOf('.') + 1))}`;
      if (auto) out.push(`${head};`); else { out.push(head, `${P()}{`); this.ind++; for (const [k, word] of [[8, 'add'], [16, 'remove']]) { const tmp = []; this.method(e.acc[k], tmp, ctx); const at = tmp.findIndex(l => l === `${P()}{`); out.push(`${P()}${word}`, ...tmp.slice(at)); } this.ind--; out.push(`${P()}}`); }
      sections.push(out);
    }
    for (const p of props) {
      const get = p.acc[2], set = p.acc[1], main = get ?? set;
      if (!main) continue;
      if (isRecord && p.name === 'EqualityContract') continue;
      const gm = get ? im.method(get) : null, sm = set ? im.method(set) : null, rank = m => (m ? [0, 0, 1, 2, 3, 4, 5, 6].indexOf(m.flags & 7) : -1), wide = rank(gm) >= rank(sm) ? gm : sm;
      const sig = im.propSig(p.row), ptype = subst(sig.ret, this.targs), ex = this.explicitImpl(main), simple = p.name.slice(p.name.lastIndexOf('.') + 1), out = [];
      for (const a of this.attrs(23, p.row)) out.push(P() + a);
      this.unsafe = false;
      const msig = im.methodSig(main); if (!get) msig.params = msig.params.slice(0, -1);
      const label = sig.params.length ? `this[${this.paramList(main, msig)}]` : ident(simple), tail = this.tn(ptype);
      const head = `${P()}${[...(ex ? [] : this.modifiers(wide, isInterface, isStruct)), this.unsafe ? 'unsafe' : '', tail].filter(Boolean).join(' ')} ${ex ? `${this.tn(ex.type)}.` : ''}${label}`;
      const backing = byName.get(`<${p.name}>k__BackingField`), auto = isInterface || wide.flags & 0x400 || (backing && [get, set].filter(Boolean).every(m => im.attributes(6, m, null).some(a => a.type?.name === 'CompilerGeneratedAttribute')));
      const own = (m, word) => (m && wide !== m && (m.flags & 7) !== (wide.flags & 7) ? `${ACCESS[m.flags & 7]} ${word}` : word);
      if (auto && !(isInterface && main && im.method(main).rva)) {
        const e = backing ? inits.get(backing) : null;
        const fattr = backing ? this.attrs(4, backing, 'field: ') : [];
        out.push(...fattr.map(a => P() + a), `${head} { ${[gm && `${own(gm, 'get')};`, sm && `${own(sm, 'set')};`].filter(Boolean).join(' ')} }${e ? ` = ${this.initText(e, ptype)};` : ''}`);
      } else {
        out.push(head, `${P()}{`); this.ind++;
        for (const [m, r, word] of [[gm, get, 'get'], [sm, set, 'set']]) if (m) { const tmp = []; this.method(r, tmp, ctx); const at = tmp.findIndex(l => l === `${P()}{`); if (at < 0) out.push(`${P()}${own(m, word)};`); else { if (/\bunsafe\b/.test(tmp[at - 1])) out[out.findIndex(l => l === head)] = head.replace(/^(\s*)/, '$1unsafe ').replace(/^(\s*)unsafe ((?:public|private|protected|internal|static|override|virtual|abstract|sealed) )/, '$1$2unsafe '); out.push(`${P()}${own(m, word)}`, ...tmp.slice(at)); } }
        this.ind--; out.push(`${P()}}`);
      }
      sections.push(out);
    }
    const ctorCount = methods.filter(m => im.s(6, m, 3) === '.ctor').length;
    for (const m of methods) {
      const n = im.s(6, m, 3);
      if (sem.has(m) || (n !== '.ctor' && n !== '.cctor' && this.isGeneratedMember(6, m, n)) || (isRecord && (n === '.ctor' && im.attributes(6, m, null).some(a => a.type?.name === 'CompilerGeneratedAttribute')))) continue;
      if (n === '.cctor') { const l = this.bodyOf(m).list; if (l && l.every(s => hoisted.has(s))) continue; }
      if (n === '.ctor' && ctorCount === 1 && !isStruct && !im.methodSig(m).params.length && (im.raw(6, m, 2) & 7) === (flags & 0x80 ? 4 : 6)) { const l = this.bodyOf(m).list; if (l && l.every(s => hoisted.has(s) || (s.s === 'expr' && s.e.k === 'ctorcall' && s.e.base && !s.e.args.length)) && !this.attrs(6, m).length) continue; }
      const out = []; this.guarded(n, out, () => this.method(m, out, ctx)); sections.push(out);
    }
    for (const nr of im.index(41, 1).get(row) ?? []) { const r = im.raw(41, nr, 0), n = im.s(2, r, 1); if (generated(n)) continue; const out = []; this.type(r, out); sections.push(out); }
    sections.forEach((s, i) => { if (i) lines.push(''); lines.push(...s); });
    this.ind--; lines.push(`${P()}}`);
    this.cur = saveCur; this.targs = saveT;
  }
  /** Methods of the type and its bases: `Convert` the method hides `Convert` the class. */
  memberNames(cur) {
    const out = new Set();
    for (let t = cur, i = 0; t && i < 32; i++) { const d = this.world.resolve(t); if (!d) break; for (const m of d.image.range(2, d.row, 5, 6)) out.add(d.image.s(6, m, 3)); t = this.world.base(t); }
    for (const n of this.image.index(41, 1).get(cur.row) ?? []) { const r = this.image.raw(41, n, 0); out.add(this.image.s(2, r, 1).replace(/`\d+$/, '')); for (const m of this.image.range(2, r, 5, 6)) if (!(this.image.raw(6, m, 2) & 0x800)) out.add(this.image.s(6, m, 3)); }
    return out;
  }
  /** Names that would mean two things under the using lines this file needs. */
  clashes(cur) {
    const out = new Set(), im = this.image, known = (ns, n) => KNOWN[ns]?.has(n) || this.world.hasType(ns, n);
    this.world.typesOf(im);
    let members = null;
    for (const [n, nss] of this.seen) for (const ns of nss) {
      if (nss.size > 1) { out.add(`${ns}.${n}`); continue; }
      let c = [...this.usings].some(u => u && u !== ns && known(u, n) && !(ns === cur.ns));
      for (let own = cur.ns; ; own = own.slice(0, Math.max(0, own.lastIndexOf('.')))) { if (own !== ns && im.byName.has(`${own}.${n}`)) c = true; if (!own || own === ns) break; }
      for (let k = cur; k; k = k.decl) if (k.name === n && k.ns !== ns && !k.decl) c = true;
      if (c || (members ??= this.memberNames(cur)).has(n.replace(/`\d+$/, ''))) out.add(`${ns}.${n}`);
    }
    return out;
  }
  /** A member whose metadata cannot be read becomes a comment and a counted failure; the rest of the type still comes out. */
  guarded(name, out, fn) {
    const ind = this.ind;
    try { fn(); } catch (e) {
      if (!(e instanceof RangeError)) throw e;
      this.ind = ind; out.length = 0; this.stats.methods++; this.stats.failed++; this.failures.push({ method: `${fullName(this.cur)}.${name}`, reason: e.message });
      out.push(`${'    '.repeat(this.ind)}// ${ident(name)}: not readable (${e.message})`);
    }
  }
  /** C# text of one top-level (or nested) type. */
  source(row, { header = true } = {}) {
    const run = clash => { this.clash = clash; this.usings = new Set(); this.seen = new Map(); this.ind = t.ns && header ? 1 : 0; this.cur = null; this.targs = []; this.names = new Set(); this.labels = new Map(); this.stats = { methods: 0, exact: 0, gotos: 0, failed: 0 }; this.failures = []; const lines = []; this.type(row, lines); return lines; };
    const t = this.image.typeDef(row);
    let lines = run(null);
    const c = this.clashes(t);
    if (c.size) lines = run(c);
    const us = [...this.usings].filter(u => u && u !== t.ns && !`${t.ns}.`.startsWith(`${u}.`)).sort((a, b) => (b.startsWith('System') ? 1 : 0) - (a.startsWith('System') ? 1 : 0) || (a < b ? -1 : 1));
    const text = header ? [...us.map(u => `using ${u};`), ...(us.length ? [''] : []), ...(t.ns ? [`namespace ${t.ns.split('.').map(ident).join('.')}`, '{', ...lines, '}'] : lines), ''].join('\n') : `${lines.join('\n')}\n`;
    return { text, usings: us, stats: this.stats, failures: this.failures };
  }
  /** One method (all overloads are separate rows). */
  methodSource(row) {
    const im = this.image, owner = im.ownerOfMethod(row);
    this.clash = null; this.usings = new Set(); this.seen = new Map(); this.ind = 0; this.cur = im.typeDef(owner); this.targs = im.genericParams(2, owner).map(g => ({ k: 'gp', name: g.name })); this.names = new Set(); this.stats = { methods: 0, exact: 0, gotos: 0, failed: 0 }; this.failures = [];
    const lines = []; this.method(row, lines, { isInterface: !!(im.raw(2, owner, 0) & 0x20), isStruct: this.cur.vt });
    return { text: lines.join('\n'), stats: this.stats, failures: this.failures };
  }
}
const OPNAMES = { op_Addition: '+', op_Subtraction: '-', op_Multiply: '*', op_Division: '/', op_Modulus: '%', op_BitwiseAnd: '&', op_BitwiseOr: '|', op_ExclusiveOr: '^', op_LeftShift: '<<', op_RightShift: '>>', op_Equality: '==', op_Inequality: '!=', op_LessThan: '<', op_GreaterThan: '>', op_LessThanOrEqual: '<=', op_GreaterThanOrEqual: '>=', op_UnaryNegation: '-', op_UnaryPlus: '+', op_LogicalNot: '!', op_OnesComplement: '~', op_Increment: '++', op_Decrement: '--', op_True: 'true', op_False: 'false', op_Implicit: 'implicit', op_Explicit: 'explicit' };
