// Bytecode → basic blocks with expressions. Java bytecode has an operand stack and local slots, Dalvik has registers;
// after this file both are blocks of statements over variables, and the rest of the decompiler no longer knows which.
import { parseDesc } from './javaclass.mjs';
import { C, NULL, V, bin, set, effects, hasEffect, clash, isC, isWide, isRef, Unsupported, OBJECT, STRING } from './java-ir.mjs';

const ARITH = { add: '+', sub: '-', mul: '*', div: '/', rem: '%', and: '&', or: '|', xor: '^', shl: '<<', shr: '>>', ushr: '>>>' };
const COND = { eq: '==', ne: '!=', lt: '<', ge: '>=', gt: '>', le: '<=' };
const KINDS = { i: 'I', l: 'J', f: 'F', d: 'D', a: OBJECT, b: 'B', c: 'C', s: 'S' };
const WORD = { int: 'I', long: 'J', float: 'F', double: 'D', byte: 'B', char: 'C', short: 'S' };
const CALM_JVM = /^(nop|aconst_null|[ilfd]const_.*|[bs]ipush|ldc|[ilfda](load|store)|pop2?|dup.*|swap|[ilfd](add|sub|mul|neg|shl|shr|ushr|and|or|xor)|[fd](div|rem)|iinc|[ilfd]2[ilfdbcs]|lcmp|[fd]cmp[lg]|if.*|goto|tableswitch|lookupswitch|[ilfda]?return|instanceof|monitorexit)$/;
const CALM_DEX = /^(nop|move.*|const.*|return.*|goto|if-.*|packed-switch|sparse-switch|cmp.*|instance-of|monitor-exit|fill-array-data|neg-.*|not-.*|.*-to-.*|(add|rsub|sub|mul|and|or|xor|shl|shr|ushr)-.*|(div|rem)-(float|double))$/;
const ENDS = /^([ilfda]?return|athrow|return-void|return-wide|return-object|throw|ret)$/;
const elem = t => (t?.[0] === '[' ? t.slice(1) : null);
const cat = t => (!t ? '?' : isRef(t) ? 'r' : isWide(t) ? 'w' : 'i');

/** Which slots an instruction reads and which one it writes. */
function access(x, jvm) {
  const { op, r } = x;
  if (jvm) {
    const m = /^([ilfda])(load|store)$/.exec(op);
    if (m) return m[2] === 'load' ? { u: [x.a], d: -1 } : { u: [], d: x.a, c: m[1] === 'a' ? 'r' : m[1] === 'l' || m[1] === 'd' ? 'w' : 'i' };
    return op === 'iinc' ? { u: [x.a], d: x.a, c: 'i' } : { u: [], d: -1 };
  }
  if (/^(move|move-wide|move-object|array-length|instance-of|new-array|neg-.*|not-.*|.*-to-.*)$/.test(op) || /^iget/.test(op)) return { u: [r[1]], d: r[0] };
  if (/^(move-result.*|move-exception|const.*|new-instance|sget.*)$/.test(op)) return { u: [], d: r[0] };
  if (/^(return|return-wide|return-object|monitor-.*|fill-array-data|throw|packed-switch|sparse-switch|sput.*|if-.*|aput.*|iput.*|filled-new-array)$/.test(op)) return { u: r, d: -1 };
  if (op === 'check-cast') return { u: [r[0]], d: r[0], c: 'r' };
  if (/^(aget.*|cmp.*)$/.test(op)) return { u: [r[1], r[2]], d: r[0] };
  if (op.startsWith('invoke-')) {
    const desc = op === 'invoke-custom' ? x.a.desc : x.proto ?? x.a.desc, u = []; let i = 0;
    if (op !== 'invoke-static' && op !== 'invoke-custom') u.push(r[i++]);
    for (const t of parseDesc(desc).params) { if (i >= r.length) throw new Unsupported('a call has fewer registers than its method has parameters'); u.push(r[i]); i += isWide(t) ? 2 : 1; }
    return { u, d: -1 };
  }
  if (x.lit !== undefined) return { u: [r[1]], d: r[0] };
  if (r.length === 3) return { u: [r[1], r[2]], d: r[0] };
  return { u: [], d: -1 };
}

export const lift = {
  // ------------------------------------------------------------------------------------------ blocks
  split() {
    const code = this.code, jvm = code.kind === 'jvm', starts = new Set([0]), known = new Set(code.insns.map(x => x.at));
    for (const x of code.insns) {
      if (x.op === 'jsr' || x.op === 'ret') throw new Unsupported('jsr/ret subroutines of compilers before Java 6');
      if (x.op === 'goto' || x.op.startsWith('if')) { starts.add(x.a); starts.add(x.end); } else if (x.cases) { for (const [, to] of x.cases) starts.add(to); starts.add(x.def); starts.add(x.end); } else if (ENDS.test(x.op)) starts.add(x.end);
    }
    for (const h of code.eh) { starts.add(h.from); starts.add(h.to); starts.add(h.at); }
    this.blocks = new Map(); this.handlers = new Map();
    let cur = null;
    for (const x of code.insns) { if (!cur || starts.has(x.at)) { cur = { id: x.at, ins: [], stmts: [], end: null, hs: [], clean: true }; this.blocks.set(x.at, cur); } cur.ins.push(x); if (!(jvm ? CALM_JVM : CALM_DEX).test(x.op)) { cur.clean = false; x.throws = true; } }
    const go = to => { if (!known.has(to)) throw new Unsupported('a jump into the middle of an instruction'); return to; };
    for (const b of this.blocks.values()) {
      const x = b.ins[b.ins.length - 1];
      b.next = x.op === 'goto' ? [go(x.a)] : x.op.startsWith('if') ? [go(x.a), go(x.end)] : x.cases ? [...new Set([...x.cases.map(c => go(c[1])), go(x.def)])] : ENDS.test(x.op) ? [] : [x.end];
      // The handlers that protect this block, in the order the machine tries them.
      // Catching Throwable is catching everything, however the file says it.
      for (const h of code.eh) { const type = h.type === 'java/lang/Throwable' ? null : h.type; if (b.id >= h.from && b.id < h.to && !b.hs.some(o => o.type === null || o.type === type)) b.hs.push({ at: go(h.at), type }); }
    }
    // Compilers start a protected range after instructions that cannot throw. When one of those decides where to go, the
    // range has two ways in. The end of that block can join the range, which nobody can notice (settle in java-body.mjs).
    for (const b of [...this.blocks.values()]) {
      if (b.clean || b.next.length < 2 || !code.eh.length) continue;
      const to = b.next.map(id => this.blocks.get(id)).filter(t => t.hs.some(h => !b.hs.some(o => o.at === h.at)));
      let k = b.ins.length; while (k > 0 && !b.ins[k - 1].throws) k--;
      if (to.length < 1 || k === b.ins.length || k === 0) continue;
      const tail = { id: b.ins[k].at, ins: b.ins.splice(k), stmts: [], end: null, hs: b.hs.slice(), clean: true, keep: true, next: b.next };
      b.next = [tail.id]; this.blocks.set(tail.id, tail);
    }
    // Only code that can run counts.
    const seen = new Set(), work = [0];
    while (work.length) { const id = work.pop(); if (seen.has(id)) continue; seen.add(id); const b = this.blocks.get(id); if (!b) throw new Unsupported('the method runs past its last instruction'); work.push(...b.next, ...b.hs.map(h => h.at)); }
    for (const id of [...this.blocks.keys()]) if (!seen.has(id)) this.blocks.delete(id);
    for (const b of this.blocks.values()) for (const h of b.hs) if (!this.handlers.has(h.at)) this.handlers.set(h.at, { at: h.at, exc: this.newVar('exc', null) });
  },

  // ------------------------------------------------------------------------------------------ variables
  /** Definitions of a slot that reach a common use are one variable; everything else in that slot is another. */
  webs() {
    const code = this.code, jvm = code.kind === 'jvm', blocks = [...this.blocks.values()];
    const parent = [], info = [];
    const node = more => { parent.push(parent.length); info.push(more); return parent.length - 1; };
    const find = x => { while (parent[x] !== x) x = parent[x] = parent[parent[x]]; return x; };
    const union = (a, b) => { a = find(a); b = find(b); if (a !== b) parent[Math.max(a, b)] = Math.min(a, b); };
    const args = new Map();
    this.params.forEach((p, i) => { args.set(p.slot, node({ param: p, slot: p.slot, at: 0 })); });
    if (!this.isStatic) args.set(this.thisSlot, node({ self: true, slot: this.thisSlot, at: 0 }));
    const preds = new Map(blocks.map(b => [b.id, []])), covers = new Map();
    for (const b of blocks) { for (const n of new Set(b.next)) preds.get(n).push(b); for (const h of b.hs) (covers.get(h.at) ?? covers.set(h.at, new Set()).get(h.at)).add(b); }
    const phis = new Map(), work = [];
    const entry = (b, slot) => { const k = `${b.id}:${slot}`; let n = phis.get(k); if (n === undefined) { phis.set(k, n = node({ slot })); work.push([b, slot, n]); } return n; };
    for (const b of blocks) {
      const cur = b.out = new Map(); b.exc = new Map(); let thrown = false; b.early = new Set();
      for (const x of b.ins) {
        const a = x.acc = access(x, jvm);
        x.un = a.u.map(s => { let n = cur.get(s); if (n === undefined) cur.set(s, n = entry(b, s)); return n; });
        if (x.throws) { thrown = true; for (const [s, n] of cur) (b.exc.get(s) ?? b.exc.set(s, new Set()).get(s)).add(n); }
        if (a.d >= 0) { if (!thrown) b.early.add(a.d); cur.set(a.d, x.dn = node({ slot: a.d, at: x.at, x, cat: a.c })); }
      }
      b.thrown = thrown;
    }
    while (work.length) {
      const [b, slot, n] = work.pop();
      if (b.id === 0 && args.has(slot)) union(n, args.get(slot));
      for (const p of preds.get(b.id)) union(n, p.out.get(slot) ?? entry(p, slot));
      for (const p of covers.get(b.id) ?? []) { for (const d of p.exc.get(slot) ?? []) union(n, d); if (p.thrown && !p.early.has(slot) || !p.thrown) union(n, entry(p, slot)); }
    }
    // Names from debug data. Two definitions under one name in one slot are the same variable of the source.
    const named = code.vars.filter(v => v.name && v.name !== 'this').map(v => ({ ...v, nodes: [] }));
    const nameAt = (slot, at) => named.find(v => v.slot === slot && at >= v.from && at < v.to);
    for (const p of this.params) if (p.hint && !jvm) { const first = named.filter(v => v.slot === p.slot).sort((a, b) => a.from - b.from)[0]; named.push({ from: 0, to: first && first.name !== p.hint ? first.from : first?.from ?? Infinity, slot: p.slot, name: p.hint, desc: p.t, nodes: [], param: p }); }
    const hint = new Map();
    const note = (n, slot, at, kind) => { const v = nameAt(slot, at); if (!v || (kind && kind !== '?' && cat(v.desc) !== kind)) return; const r = find(n); if (!hint.has(r)) hint.set(r, v); };
    for (const p of this.params) { const v = nameAt(p.slot, 0); if (v) note(args.get(p.slot), p.slot, 0, cat(p.t)); }
    // D8 lets a name run on where a clean-up handler takes over its register for the exception.
    const foreign = new Set();
    for (const b of blocks) for (const x of b.ins) if (x.op === 'move-exception' && nameAt(x.acc.d, x.end)?.from < x.at) foreign.add(find(x.dn));
    for (const b of blocks) for (const x of b.ins) { if (x.dn !== undefined && !foreign.has(find(x.dn))) note(x.dn, x.acc.d, x.end, x.acc.c ?? '?'); }
    for (const b of blocks) for (const x of b.ins) x.un.forEach((n, i) => { if (!foreign.has(find(n))) note(n, x.acc.u[i], x.at, null); });
    const byName = new Map();
    for (const [r, v] of hint) { if (byName.has(v)) union(byName.get(v), r); else byName.set(v, r); }
    const vars = new Map(), self = args.has(this.thisSlot) && !this.isStatic ? find(args.get(this.thisSlot)) : -1, defs = new Map();
    for (const b of blocks) for (const x of b.ins) if (x.dn !== undefined) { const r = find(x.dn); defs.set(r, (defs.get(r) ?? 0) + 1); }
    for (const p of this.params) vars.set(find(args.get(p.slot)), p);
    for (const [v, r0] of byName) { const r = find(r0); let x = vars.get(r); if (!x) vars.set(r, x = this.newVar('local', null)); if (x.kind === 'local') { x.hint = v.name; x.fixed = v.desc; x.sig = v.sig ?? null; } }
    const get = n => { const r = find(n); if (r === self && !defs.has(r)) return null; let v = vars.get(r); if (!v) vars.set(r, v = this.newVar(jvm ? 'local' : 'tmp', r === self ? this.selfType : null)); if (r === self) v.fromThis = true; return v; };
    for (const b of blocks) { for (const x of b.ins) { x.uv = x.un.map(get); if (x.dn !== undefined) x.dv = get(x.dn); x.un = null; } b.out = b.exc = b.early = null; }
    const sv = self >= 0 ? vars.get(self) : null;
    this.selfVar = sv ?? null; // someone wrote to the register of `this`
  },

  // ------------------------------------------------------------------------------------------ Java bytecode
  simulate() {
    this.force ??= new Set();
    for (let round = 0; ; round++) {
      for (const b of this.blocks.values()) { b.entry = null; b.phis = null; b.stmts = []; b.end = null; }
      this.again = false;
      this.simulateOnce();
      if (!this.again) return;
      if (round > 50) throw new Unsupported('the values on the stack do not settle');
    }
  },
  simulateOnce() {
    const fan = new Map(), work = [];
    for (const b of this.blocks.values()) for (const n of b.next) fan.set(n, (fan.get(n) ?? 0) + 1);
    fan.set(0, (fan.get(0) ?? 0) + 1);
    const enter = (id, stack) => { const b = this.blocks.get(id); b.entry = stack; work.push(b); };
    enter(0, []);
    for (const h of this.handlers.values()) { if (fan.has(h.at)) throw new Unsupported('an exception handler that is also reached by a jump'); enter(h.at, [V(h.exc)]); }
    const flow = (b, id, st) => {
      const to = this.blocks.get(id), solid = e => e.k === 'newraw' || e.k === 'this';
      if (to.entry && to.entry.length !== st.length) throw new Unsupported('the stack has a different height on two paths');
      if (!st.length || (fan.get(id) === 1 && !to.entry)) { if (!to.entry) enter(id, st.slice()); return; }
      if (!to.entry) { to.phis = st.map((e, i) => (solid(e) && !this.force.has(`${id}:${i}`) ? null : this.newVar('phi', null))); enter(id, st.map((e, i) => (to.phis[i] ? V(to.phis[i]) : e))); }
      st.forEach((e, i) => { const p = to.phis?.[i]; if (p) { if (e.k === 'newraw') throw new Unsupported('an object that is not constructed yet on two paths'); b.stmts.push(set(V(p), e)); } else if (e.k !== to.entry[i].k || e.id !== to.entry[i].id) { if (e.k === 'newraw' || to.entry[i].k === 'newraw') throw new Unsupported('an object that is not constructed yet on two paths'); this.force.add(`${id}:${i}`); this.again = true; } });
    };
    while (work.length) { const b = work.pop(), st = this.runBlock(b); if (this.again) return; for (const id of b.next) flow(b, id, st); }
  },
  /** Puts an expression with an effect in the block, after pinning what is still on the stack and could notice it. */
  emit(b, st, e) {
    const w = effects(e);
    st.forEach((x, i) => { if (['const', 'this', 'newraw'].includes(x.k)) return; if (clash(effects(x), w)) st[i] = this.pin(b, x); });
    b.stmts.push({ s: 'expr', e });
  },
  pin(b, e) { const v = this.newVar('tmp', null); b.stmts.push(set(V(v), e)); return V(v); },
  runBlock(b) {
    const st = b.entry.slice(), ty = e => this.typeOf(e);
    const pop = () => { if (!st.length) throw new Unsupported('the stack is empty where a value is needed'); return st.pop(); };
    const popN = n => { const out = []; while (n--) out.unshift(pop()); return out; };
    const cheap = e => ['const', 'this', 'newraw'].includes(e.k) || (e.k === 'var' && e.v.kind !== 'local' && e.v.kind !== 'arg');
    // A value used twice is computed once.
    const share = n => { const from = st.length - n; for (let i = from; i < st.length; i++) if (!cheap(st[i]) && st[i].k !== 'var') { for (let j = 0; j < i; j++) if (!cheap(st[j]) && clash(effects(st[j]), effects(st[i]))) st[j] = this.pin(b, st[j]); st[i] = this.pin(b, st[i]); } return st.slice(from); };
    const wide = e => isWide(ty(e));
    const units = n => { let k = 0, w = 0; while (w < n) { const e = st[st.length - 1 - k]; if (!e) throw new Unsupported('the stack is empty where a value is needed'); w += wide(e) ? 2 : 1; k++; } return k; };
    const local = (x, i = 0) => (x.uv[i] ? V(x.uv[i]) : { k: 'this' });
    for (const x of b.ins) {
      const { op, a } = x; let m;
      if ((m = /^([ilfd])(add|sub|mul|div|rem|and|or|xor|shl|shr|ushr)$/.exec(op))) { const [l, r] = popN(2); st.push(bin(ARITH[m[2]], l, r, KINDS[m[1]])); continue; }
      if ((m = /^([ilfda])load$/.exec(op))) { st.push(local(x)); continue; }
      if ((m = /^([ilfda])store$/.exec(op))) { this.emit(b, st, { k: 'assign', l: V(x.dv), r: pop() }); continue; }
      if ((m = /^([ilfdabcs])aload$/.exec(op))) { const [arr, i] = popN(2); st.push({ k: 'idx', a: arr, i, hint: KINDS[m[1]] }); continue; }
      if ((m = /^([ilfdabcs])astore$/.exec(op))) { const [arr, i, v] = popN(3); this.emit(b, st, { k: 'assign', l: { k: 'idx', a: arr, i, hint: KINDS[m[1]] }, r: v }); continue; }
      if ((m = /^([ilfd])2([ilfdbcs])$/.exec(op))) { st.push({ k: 'cast', a: pop(), t: KINDS[m[2]], from: KINDS[m[1]] }); continue; }
      if ((m = /^if_[ia]cmp(..)$/.exec(op))) { const [l, r] = popN(2); b.end = { k: 'if', c: this.compare(COND[m[1]], l, r), t: a, f: x.end }; continue; }
      if ((m = /^if(eq|ne|lt|ge|gt|le)$/.exec(op))) { b.end = { k: 'if', c: this.compare(COND[m[1]], pop(), C(0)), t: a, f: x.end }; continue; }
      switch (op) {
        case 'nop': break;
        case 'aconst_null': st.push(NULL); break;
        case 'iconst_m1': st.push(C(-1)); break;
        case 'bipush': case 'sipush': st.push(C(a)); break;
        case 'lconst_0': st.push(C(0n, 'J')); break; case 'lconst_1': st.push(C(1n, 'J')); break;
        case 'fconst_0': case 'fconst_1': case 'fconst_2': st.push(C(+op[7], 'F')); break;
        case 'dconst_0': case 'dconst_1': st.push(C(+op[7], 'D')); break;
        case 'ldc': if (['handle', 'mtype', 'dynamic'].includes(a.t)) throw new Unsupported('a dynamic constant'); st.push(C(a.v, a.t)); break;
        case 'pop': case 'pop2': for (let k = op === 'pop' ? 1 : units(2); k--;) { const e = pop(); if (hasEffect(e)) this.emit(b, st, e); else if (effects(e).throws && !cheap(e)) this.pin(b, e); } break;
        case 'dup': st.push(...share(1)); break;
        case 'dup_x1': { const [v] = share(1); st.splice(st.length - 2, 0, v); break; }
        case 'dup_x2': { const [v] = share(1), k = wide(st[st.length - 2] ?? NULL) ? 2 : 3; st.splice(st.length - k, 0, v); break; }
        case 'dup2': { st.push(...share(units(2))); break; }
        case 'dup2_x1': { const vs = share(units(2)); st.splice(st.length - vs.length - 1, 0, ...vs); break; }
        case 'dup2_x2': { const n = units(2), vs = share(n), under = st[st.length - n - 1]; st.splice(st.length - n - (under && wide(under) ? 1 : 2), 0, ...vs); break; }
        case 'swap': { const [l, r] = popN(2); const p = cheap(l) || cheap(r) ? [l, r] : [this.pin(b, l), r]; st.push(p[1], p[0]); break; }
        case 'ineg': case 'lneg': case 'fneg': case 'dneg': st.push({ k: 'un', op: '-', a: pop(), t: KINDS[op[0]] }); break;
        case 'iinc': { const v = x.dv; this.emit(b, st, { k: 'assign', l: V(v), r: bin('+', local(x), C(x.b), 'I') }); break; }
        case 'lcmp': case 'fcmpl': case 'fcmpg': case 'dcmpl': case 'dcmpg': { const [l, r] = popN(2); st.push({ k: 'cmp3', a: l, b: r, ct: KINDS[op[0]], nan: op === 'lcmp' ? 0 : op.endsWith('l') ? -1 : 1 }); break; }
        case 'ifnull': case 'ifnonnull': b.end = { k: 'if', c: bin(op === 'ifnull' ? '==' : '!=', pop(), NULL, 'Z'), t: a, f: x.end }; break;
        case 'goto': b.end = { k: 'goto', to: a }; break;
        case 'tableswitch': case 'lookupswitch': b.end = this.switchOf(pop(), x); break;
        case 'ireturn': case 'lreturn': case 'freturn': case 'dreturn': case 'areturn': b.stmts.push({ s: 'ret', e: pop() }); b.end = { k: 'stop' }; break;
        case 'return': b.stmts.push({ s: 'ret', e: null }); b.end = { k: 'stop' }; break;
        case 'getstatic': st.push(this.field(null, a)); break;
        case 'getfield': st.push(this.field(pop(), a)); break;
        case 'putstatic': this.emit(b, st, { k: 'assign', l: this.field(null, a), r: pop() }); break;
        case 'putfield': { const [o, v] = popN(2); this.emit(b, st, { k: 'assign', l: this.field(o, a), r: v }); break; }
        case 'invokevirtual': case 'invokespecial': case 'invokestatic': case 'invokeinterface': {
          const args = popN(parseDesc(a.desc).params.length), obj = op === 'invokestatic' ? null : pop();
          if (a.name === '<init>') {
            if (obj.k === 'this') { this.emit(b, st, { k: 'ctorcall', own: a.own, desc: a.desc, args, sup: a.own !== this.cls.name }); break; }
            if (obj.k !== 'newraw') throw new Unsupported('a constructor called on a value that is not new');
            const e = { k: 'new', own: a.own, desc: a.desc, args }, held = st.filter(y => y.k === 'newraw' && y.id === obj.id).length;
            if (!held) this.emit(b, st, e); else if (held === 1 && st[st.length - 1].k === 'newraw' && st[st.length - 1].id === obj.id) st[st.length - 1] = e;
            else { const v = this.newVar('tmp', null); st.forEach((y, i) => { if (y.k === 'newraw' && y.id === obj.id) st[i] = V(v); }); this.emit(b, st, { k: 'assign', l: V(v), r: e }); }
            break;
          }
          const e = this.invoke(op.slice(6), a, obj, args);
          if (e.t === 'V') this.emit(b, st, e); else st.push(e);
          break;
        }
        case 'invokedynamic': { const args = popN(parseDesc(a.desc).params.length), e = this.dynamic(a, args); st.push(e); break; }
        case 'new': st.push({ k: 'newraw', id: x.at, t: a }); break;
        case 'newarray': case 'anewarray': st.push({ k: 'newarr', t: `[${a}`, dims: [pop()], init: null }); break;
        case 'multianewarray': st.push({ k: 'newarr', t: a, dims: popN(x.b), init: null }); break;
        case 'arraylength': st.push({ k: 'len', a: pop() }); break;
        case 'athrow': b.stmts.push({ s: 'throw', e: pop() }); b.end = { k: 'stop' }; break;
        case 'checkcast': st.push({ k: 'cast', a: pop(), t: a }); break;
        case 'instanceof': st.push({ k: 'instof', a: pop(), of: a }); break;
        case 'monitorenter': case 'monitorexit': this.emit(b, st, { k: 'monitor', how: op.slice(7), a: pop() }); break;
        default: { const n = /^iconst_(\d)$/.exec(op); if (!n) throw new Unsupported(`instruction ${op}`); st.push(C(+n[1])); }
      }
    }
    b.end ??= { k: 'goto', to: b.next[0] };
    if (b.end.k !== 'stop' && st.length) for (let i = 0; i < st.length; i++) if (!cheap(st[i])) st[i] = this.pin(b, st[i]);
    return st;
  },

  // ------------------------------------------------------------------------------------------ Dalvik
  translate() {
    for (const h of this.handlers.values()) if ([...this.blocks.values()].some(b => b.next.includes(h.at))) h.jumped = true;
    for (const b of this.blocks.values()) {
      const out = b.stmts, raw = b.ins;
      for (let i = 0; i < raw.length; i++) {
        const x = raw[i], { op, a } = x, u = k => (x.uv[k] ? V(x.uv[k]) : { k: 'this' }), put = e => { out.push(set(V(x.dv), e)); };
        let m;
        const result = e => { // the value of a call is fetched by the next instruction
          const n = raw[i + 1] ?? (b.next.length === 1 && [...this.blocks.values()].filter(o => o.next.includes(b.next[0])).length === 1 ? this.blocks.get(b.next[0]).ins[0] : null);
          if (n && n.op.startsWith('move-result')) { out.push(set(V(n.dv), e)); n.taken = true; } else out.push({ s: 'expr', e });
        };
        if ((m = /^(add|sub|mul|div|rem|and|or|xor|shl|shr|ushr|rsub)-(int|long|float|double)$/.exec(op))) {
          const t = WORD[m[2]], l = u(0), r = x.lit !== undefined ? C(x.lit) : u(1);
          put(m[1] === 'rsub' ? bin('-', r, l, t) : m[1] === 'add' && x.lit < 0 && x.lit !== -2147483648 ? bin('-', l, C(-x.lit), t) : bin(ARITH[m[1]], l, r, t)); continue;
        }
        if ((m = /^(neg|not)-(int|long|float|double)$/.exec(op))) { put({ k: 'un', op: m[1] === 'neg' ? '-' : '~', a: u(0), t: WORD[m[2]] }); continue; }
        if ((m = /^(\w+)-to-(\w+)$/.exec(op))) { put({ k: 'cast', a: u(0), t: WORD[m[2]], from: WORD[m[1]] }); continue; }
        if ((m = /^if-(..)(z?)$/.exec(op))) { b.end = { k: 'if', c: this.compare(COND[m[1]], u(0), m[2] ? C(0, '?') : u(1)), t: a, f: x.end }; continue; }
        if ((m = /^aget(-.*)?$/.exec(op))) { put({ k: 'idx', a: u(0), i: u(1), hint: arrayHint(m[1]) }); continue; }
        if ((m = /^aput(-.*)?$/.exec(op))) { out.push(set({ k: 'idx', a: u(1), i: u(2), hint: arrayHint(m[1]) }, u(0))); continue; }
        if (op.startsWith('iget')) { put(this.field(u(0), a)); continue; }
        if (op.startsWith('iput')) { out.push(set(this.field(u(1), a), u(0))); continue; }
        if (op.startsWith('sget')) { put(this.field(null, a)); continue; }
        if (op.startsWith('sput')) { out.push(set(this.field(null, a), u(0))); continue; }
        switch (op) {
          case 'nop': break;
          case 'move': case 'move-wide': case 'move-object': put(u(0)); break;
          case 'move-result': case 'move-result-wide': case 'move-result-object': if (!x.taken) throw new Unsupported('a call result that is fetched somewhere else'); break;
          case 'move-exception': { const h = this.handlers.get(b.id); if (!h || i) throw new Unsupported('move-exception outside a handler'); put(V(h.exc)); break; }
          case 'return-void': out.push({ s: 'ret', e: null }); b.end = { k: 'stop' }; break;
          case 'return': case 'return-wide': case 'return-object': out.push({ s: 'ret', e: u(0) }); b.end = { k: 'stop' }; break;
          case 'const': put(C(a, '?')); break;
          case 'const-wide': put(C(a, 'W')); break;
          case 'const-string': put(C(a, STRING)); break;
          case 'const-class': put(C(a, 'class')); break;
          case 'const-method-handle': case 'const-method-type': throw new Unsupported('method handles');
          case 'monitor-enter': case 'monitor-exit': out.push({ s: 'expr', e: { k: 'monitor', how: op.slice(8), a: u(0) } }); break;
          case 'check-cast': put({ k: 'cast', a: u(0), t: a }); break;
          case 'instance-of': put({ k: 'instof', a: u(0), of: a }); break;
          case 'array-length': put({ k: 'len', a: u(0) }); break;
          case 'new-instance': x.dv.raw = a; break; // the object exists for the reader once it is constructed
          case 'new-array': put({ k: 'newarr', t: a, dims: [u(0)], init: null }); break;
          case 'filled-new-array': result({ k: 'newarr', t: a, dims: [C(x.r.length)], init: x.r.map((_, k) => u(k)) }); break;
          case 'fill-array-data': out.push({ s: 'expr', e: { k: 'fill', a: u(0), data: x.data, width: x.width } }); break;
          case 'throw': out.push({ s: 'throw', e: u(0) }); b.end = { k: 'stop' }; break;
          case 'goto': b.end = { k: 'goto', to: a }; break;
          case 'packed-switch': case 'sparse-switch': b.end = this.switchOf(u(0), x); break;
          case 'cmp-long': put({ k: 'cmp3', a: u(0), b: u(1), ct: 'J', nan: 0 }); break;
          case 'cmpl-float': case 'cmpg-float': case 'cmpl-double': case 'cmpg-double': { const [p, q] = [this.pin(b, u(0)), this.pin(b, u(1))]; put({ k: 'cmp3', a: p, b: q, ct: op.endsWith('float') ? 'F' : 'D', nan: op[3] === 'l' ? -1 : 1 }); break; }
          case 'invoke-polymorphic': { const [obj, ...all] = x.uv.map((_, k) => u(k)); result(this.invoke('virtual', { ...a, desc: x.proto }, obj, all)); break; }
          case 'invoke-custom': result(this.dynamic(a, x.uv.map((_, k) => u(k)))); break;
          default: {
            if (!op.startsWith('invoke-')) throw new Unsupported(`instruction ${op}`);
            const how = op.slice(7), all = x.uv.map((_, k) => u(k)), obj = how === 'static' ? null : all.shift();
            if (a.name === '<init>') {
              if (obj.k === 'this' && this.isCtor) { out.push({ s: 'expr', e: { k: 'ctorcall', own: a.own, desc: a.desc, args: all, sup: a.own !== this.cls.name } }); break; }
              if (obj.k !== 'var') throw new Unsupported('a constructor called on a value that is not new');
              out.push(set(obj, { k: 'new', own: a.own, desc: a.desc, args: all })); break;
            }
            result(this.invoke(how === 'direct' ? 'special' : how === 'super' ? 'super' : how, a, obj, all));
          }
        }
      }
      b.end ??= { k: 'goto', to: b.next[0] };
    }
  },

  // ------------------------------------------------------------------------------------------ shared pieces
  field(obj, f) { return { k: 'field', obj, own: f.own, name: f.name, t: f.desc }; },
  invoke(how, m, obj, args) {
    const d = parseDesc(m.desc);
    // invokespecial on another class than this one is super.method()
    if (how === 'special') how = obj?.k === 'this' && m.own !== this.cls.name ? 'super' : 'virtual';
    if (m.own[0] === '[') m = { ...m, own: 'java/lang/Object', array: m.own };
    // What a method handle returns is written as a cast; its declared type is Object.
    if (/^java\/lang\/invoke\/(Var|Method)Handle$/.test(m.own) && /^(get|invoke(Exact)?$|compareAndExchange)/.test(m.name) && ![OBJECT, 'V'].includes(d.ret)) return { k: 'cast', t: d.ret, a: { k: 'call', how, own: m.own, name: m.name, desc: m.desc, obj, args, t: OBJECT } };
    return { k: 'call', how, own: m.own, name: m.name, desc: m.desc, obj, args, t: m.array && m.name === 'clone' ? m.array : d.ret };
  },
  dynamic(site, args) {
    const boot = site.boot?.method, t = parseDesc(site.desc).ret;
    if (boot?.own === 'java/lang/invoke/StringConcatFactory') {
      const parts = [], types = parseDesc(site.desc).params;
      if (boot.name === 'makeConcat') args.forEach((e, i) => parts.push({ e, t: types[i] }));
      else {
        const [recipe, ...consts] = site.boot.args; let text = '', n = 0, c = 0;
        const flush = () => { if (text) parts.push({ e: C(text, STRING), t: STRING }); text = ''; };
        for (const ch of recipe.v) { if (ch === '\u0001') { flush(); parts.push({ e: args[n], t: types[n++] }); } else if (ch === '\u0002') { const k = consts[c++]; text += k.t === STRING ? k.v : String(k.v); } else text += ch; }
        flush();
      }
      return this.concat(parts);
    }
    return { k: 'indy', site, args, t, desc: site.desc };
  },
  /** Parts { e, t } with the type each one is appended as. */
  concat(parts) { if (!parts.length) return C('', STRING); return { k: 'concat', parts: parts.map(p => p.e), types: parts.map(p => p.t), t: STRING }; },
  switchOf(e, x) {
    const by = new Map();
    for (const [v, to] of x.cases) if (to !== x.def) (by.get(to) ?? by.set(to, []).get(to)).push(v);
    return by.size ? { k: 'switch', e, cases: [...by].map(([to, v]) => ({ to, v })), def: x.def } : { k: 'goto', to: x.def };
  },
  compare(op, a, b) {
    if (a.k === 'cmp3' && isC(b, 0)) return this.fromCmp3(op, a);
    return bin(op, a, b, 'Z');
  },
  /** `fcmpg(a, b) >= 0` is `!(a < b)`: the result for NaN decides which of the two forms is right. */
  fromCmp3(op, c) {
    const plain = o => ({ ...bin(o, c.a, c.b, 'Z'), want: c.ct, fp: c.ct !== 'J' });
    if (!c.nan || op === '==' || op === '!=') return plain(op);
    const nanTrue = c.nan < 0 ? op === '<' || op === '<=' : op === '>' || op === '>=';
    return nanTrue ? { k: 'un', op: '!', a: plain({ '<': '>=', '<=': '>', '>': '<=', '>=': '<' }[op]), t: 'Z' } : plain(op);
  },
};
const arrayHint = s => ({ undefined: null, '-wide': null, '-object': OBJECT, '-boolean': 'Z', '-byte': 'B', '-char': 'C', '-short': 'S' })[s];
export { elem };
