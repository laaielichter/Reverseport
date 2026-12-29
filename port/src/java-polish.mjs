// Statement patterns of the Java compilers back to what was written: loops, synchronized, finally, try with resources,
// assert, x += 1. A pattern that does not fit completely leaves the code as it is, which is longer but means the same.
import { eachStmt, lists, ends } from './structure.mjs';
import { C, V, bin, set, visit, visitList, mapE, mapList, slots, not, key, effects, hasEffect, isC, isV, isZero, isRef, isWide, OBJECT, THROWABLE } from './java-ir.mjs';

const isSet = s => s?.s === 'expr' && s.e.k === 'assign';
const isSetVar = s => isSet(s) && s.e.l.k === 'var';
const call = (e, name, n = 0) => e?.k === 'call' && e.name === name && e.args.length === n;
const bare = e => { while (e?.k === 'cast') e = e.a; return e; };

export function polish(body, list) {
  shape(list);
  const p = new Polish(body, list);
  p.leaves(list, body.ret === 'V');
  p.each(l => p.monitors(l));
  p.each(l => p.resources(l));
  p.each(l => p.finallys(l));
  p.each(l => p.simple(l));
  p.each(l => p.loops(l));
  p.each(l => p.simple(l));
  mapList(list, e => compound(e));
  p.each(l => p.valid(l));
  mapList(list, e => body.dec.expand(body, e));
  if (body.retSig) eachStmt(list, s => { if (s.s === 'ret' && s.e) s.e = body.dec.conform(body, s.e, body.retSig); });
  const last = list[list.length - 1];
  if (last?.s === 'ret' && !last.e) list.pop();
  declare(body, list);
  return list;
}

/** `return;` where the method ends anyway. */
export function tails(l) {
  for (;;) {
    const s = l[l.length - 1];
    if (s?.s === 'ret' && !s.e && l.length > 1) { l.pop(); continue; }
    if (s?.s === 'if') { tails(s.a); tails(s.b); if (s.b.length === 1 && s.b[0].s === 'ret' && !s.b[0].e) s.b = []; } else if (s?.s === 'lock' || s?.s === 'block') tails(s.body); else if (s?.s === 'try' && !s.fin) { tails(s.body); for (const c of s.catches) { tails(c.body); if (c.body.length === 1 && c.body[0].s === 'ret' && !c.body[0].e) c.body = []; } }
    return;
  }
}

/** `while (true)` with a test at its start or end becomes while or do-while. */
function shape(list) {
  for (const x of list) {
    for (const l of lists(x)) shape(l);
    if (x.s !== 'loop') continue;
    const b = x.body, first = b[0], last = b[b.length - 1], only = (l, s) => l?.length === 1 && l[0].s === s && !l[0].label;
    x.s = 'while';
    if (first?.s === 'if' && only(first.a, 'break') && !first.b.length) { x.c = not(first.c); b.shift(); } else if (first?.s === 'if' && b.length === 1 && only(first.b, 'break')) { x.c = first.c; x.body = first.a; } else if (last?.s === 'if' && !last.b.length && only(last.a, 'break') && !continues(x)) { x.s = 'do'; x.c = not(last.c); b.pop(); } else if (last?.s === 'break' && !last.label && b.length > 1 && b[b.length - 2].s === 'if' && !b[b.length - 2].b.length && only(b[b.length - 2].a, 'continue') && !continues({ ...x, body: b.slice(0, -2), self: x })) { x.s = 'do'; x.c = b[b.length - 2].c; b.length -= 2; } else x.c = null;
  }
}
const LOOPS = new Set(['loop', 'while', 'do', 'for', 'foreach']);
/** Does something jump to the test of this loop? */
function continues(loop) {
  let hit = false; const me = loop.self ?? loop;
  const go = (l, deep) => { for (const x of l) { if (x.s === 'continue' && (x.of ? x.of === me : !deep)) hit = true; for (const y of lists(x)) go(y, deep || LOOPS.has(x.s)); } };
  go(loop.body, false);
  return hit;
}

class Polish {
  constructor(body, list) { this.body = body; this.list = list; }
  /** Runs a pass on every statement list, the inner ones first. */
  each(fn) { const go = l => { for (let i = 0; i < l.length; i++) for (const y of lists(l[i])) go(y); fn(l); }; go(this.list); }
  uses(v) { let n = 0; visitList(this.list, x => { if (isV(x, v)) n++; }); return n; }

  /** `L: { … break L; … } return x;` → `… return x; …`: a jump to a way out is that way out. */
  leaves(l, end) {
    for (let i = 0; i < l.length; i++) {
      const s = l[i];
      for (const y of lists(s)) this.leaves(y, false);
      if (s.s === 'try' && !s.fin && i === l.length - 2 && ['ret', 'throw'].includes(l[i + 1].s) && l[i + 1].e?.k === 'var' && ends(s.body)) { const open = s.catches.filter(c => !ends(c.body)); if (open.length === 1) open[0].body.push(l.pop()); continue; }
      if (s.s !== 'block' || !s.label) continue;
      const rest = l.slice(i + 1), last = rest[rest.length - 1], exit = x => x.s === 'expr' && x.e.k === 'monitor' && x.e.how === 'exit';
      const out = ['ret', 'throw'].includes(last?.s) && (!last.e || ['var', 'const', 'this'].includes(last.e.k)) ? rest : end && rest.every(exit) ? [...rest, { s: 'ret', e: null }] : null;
      if (!out || !out.slice(0, -1).every(exit)) continue;
      const at = [], find = (z, own) => z.forEach((x, n) => { if (x.s === 'break' && x.label === s.label) at.push([z, x]); void n; void own; for (const y of lists(x)) find(y); });
      find(s.body);
      if (at.length > (out.length > 1 || out[0].e ? 3 : 12)) continue;
      for (const [z, x] of at) z.splice(z.indexOf(x), 1, ...out.map(copy));
      l.splice(i, ends(s.body) ? l.length - i : 1, ...s.body);
      i--;
    }
  }
  // ---------------------------------------------------------------------------------------- synchronized
  monitors(l) {
    for (let i = 0; i < l.length; i++) {
      const e = l[i].s === 'expr' && l[i].e.k === 'monitor' && l[i].e.how === 'enter' ? l[i].e : null;
      if (!e) continue;
      let lock = e.a, value = null, from = i;
      if (lock.k === 'assign' && lock.l.k === 'var') { value = lock.r; lock = lock.l; } else if (lock.k === 'var' && isSetVar(l[i - 1]) && isV(l[i - 1].e.l, lock.v) && !lock.v.hint) { value = l[i - 1].e.r; from = i - 1; } else if (isSetVar(l[i - 1]) && !l[i - 1].e.l.v.hint && key(l[i - 1].e.r) === key(lock) && !key(lock).includes('?')) { value = lock; lock = l[i - 1].e.l; from = i - 1; }
      if (l[i + 1]?.s === 'expr' && l[i + 1].e.k === 'monitor' && l[i + 1].e.how === 'exit' && [key(lock), value && key(value)].includes(key(l[i + 1].e.a))) { l.splice(from, i + 2 - from, { s: 'lock', e: value ?? lock, body: [] }); i = from; continue; }
      const k = key(lock), exits = s => s?.s === 'expr' && s.e.k === 'monitor' && s.e.how === 'exit' && key(s.e.a) === k;
      let at = i + 1; while (isSet(l[at]) && !hasEffect(l[at].e.r) && l[at].e.l.k === 'var' && l[at + 1]) at++;
      let t = l[at];
      // A way out that does not come from the end of the body: `L: { try { …break L… } catch … ; release; return; } release;`
      if (t?.s === 'block' && t.body[0]?.s === 'try' && !t.body[0].fin && !t.body[0].catches.some(c => c.body.some(s => s.s === 'break')) && t.body.slice(1).every(s => exits(s) || (['ret', 'break', 'continue'].includes(s.s) && !(s.e && effects(s.e).impure)))) {
        const T = t.body[0]; T.body = [{ s: 'block', label: t.label, body: [...T.body, ...t.body.slice(1)] }]; t = l[at] = T;
      }
      let body, end = at + 1;
      if (t?.s === 'try' && !t.fin) {
        const c = t.catches[t.catches.length - 1], b = c?.body ?? [];
        if (t.catches.length !== 1 || c.types[0] !== THROWABLE || !b.some(exits) || b[b.length - 1].s !== 'throw' || b.some(s => !exits(s) && s.s !== 'throw' && !isSetVar(s))) continue;
        body = t.body; if (exits(l[at + 1])) end = at + 2;
      } else continue;
      const plan = [], tail = end === at + 2;
      const strip = (list, last) => list.every((s, j) => {
        if (exits(s)) { const n = list[j + 1]; const ok = !n ? last || tail : ['ret', 'break', 'continue', 'throw'].includes(n.s) && (!n.e || !effects(n.e).impure && !effects(n.e).reads); if (ok) plan.push([list, s]); return ok; }
        return lists(s).every(x => strip(x, last && j === list.length - 1));
      });
      if (!strip(body, true)) continue;
      for (const [list, s] of plan) list.splice(list.indexOf(s), 1);
      const inner = l.slice(i + 1, at);
      l.splice(from, end - from, { s: 'lock', e: value ?? lock, body: [...inner, ...body] });
      if (value && this.uses(lock.v)) l.splice(from, 0, set(lock, value)), l[from + 1].e = lock;
      i = from;
      this.returns(body);
    }
  }
  /** `x = value; return x` → `return value`. */
  returns(list) {
    const go = l => { for (let i = 1; i < l.length; i++) { const p = l[i - 1], s = l[i]; if (s.s === 'ret' && s.e?.k === 'var' && isSetVar(p) && isV(p.e.l, s.e.v) && !s.e.v.hint && s.e.v.kind !== 'arg') { s.e = p.e.r; l.splice(--i, 1); } } for (const s of l) for (const y of lists(s)) go(y); };
    go(list);
  }

  // ---------------------------------------------------------------------------------------- finally
  finallys(l) {
    for (let i = 0; i < l.length; i++) {
      const t = l[i];
      if (t.s !== 'try' || t.fin || !t.catches.length) continue;
      const c = t.catches[t.catches.length - 1], b = c.body, last = b[b.length - 1];
      if (c.types[0] !== THROWABLE || last?.s !== 'throw') continue;
      let F = b.slice(0, -1), v = c.v;
      if (isSetVar(F[0]) && isV(F[0].e.r, c.v)) { v = F[0].e.l.v; F = F.slice(1); }
      if (!F.length || !(isV(last.e, v) || isV(last.e, c.v)) || mentions(F, v) || mentions(F, c.v)) continue;
      if (this.leave(l, i, t, F, t.catches.length > 1)) { t.catches.pop(); t.fin = F; this.returns(t.body); for (const x of t.catches) this.returns(x.body); this.flatten(t); }
    }
  }
  /** Every way out of the try statement runs a copy of F first: takes the copies out, or says no. */
  leave(l, i, t, F) {
    const plan = [], n = F.length;
    const copyAt = (list, j) => { if (j < 0 || j + n > list.length) return false; const seg = list.slice(j, j + n); return same(F, seg); };
    const go = (list, out) => {
      for (let j = 0; j < list.length; j++) {
        const s = list[j];
        const leaves = s.s === 'ret' || (s.s === 'break' && (s.label ? !out.has(s.label) : !out.brk)) || (s.s === 'continue' && (s.label ? !out.has(s.label) : !out.cont));
        if (leaves) { if (!copyAt(list, j - n) || (s.e && (effects(s.e).impure || effects(s.e).reads || writes(F, s.e)))) return false; plan.push([list, j - n]); continue; }
        const inner = new Set(out); inner.brk = out.brk; inner.cont = out.cont;
        if (s.label) inner.add(s.label);
        if (LOOPS.has(s.s)) inner.brk = inner.cont = true; else if (s.s === 'switch') inner.brk = true;
        for (const y of lists(s)) if (!go(y, inner)) return false;
      }
      return true;
    };
    const parts = [t.body, ...t.catches.slice(0, -1).map(c => c.body)];
    for (const p of parts) if (!go(p, new Set())) return false;
    if (parts.some(p => !ends(p))) { if (!copyAt(l, i + 1)) return false; plan.push([l, i + 1]); }
    if (!plan.length) return parts.every(ends);
    for (const [list, j] of plan.sort((a, b) => b[1] - a[1])) list.splice(j, n);
    return true;
  }
  flatten(t) { const x = t.body[0]; if (t.body.length === 1 && x.s === 'try' && !t.catches.length && !x.fin && !t.res) { t.body = x.body; t.catches = x.catches; if (x.res) t.res = x.res; } }
  resources(l) {
    for (let i = 1; i < l.length; i++) {
      const t = l[i], p = l[i - 1];
      if (t.s !== 'try' || t.fin || t.catches.length !== 1 || t.catches[0].types[0] !== THROWABLE) continue;
      const c = t.catches[0], b = c.body.slice(), last = b.pop();
      if (last?.s !== 'throw' || !isV(last.e, c.v) || b.length !== 1) continue;
      let s = b[0], guarded = false, r = null;
      if (s.s === 'if' && !s.b.length && s.a.length === 1 && s.c.k === 'bin' && s.c.op === '!=' && isC(s.c.b, null) && s.c.a.k === 'var') { guarded = true; r = s.c.a.v; s = s.a[0]; }
      if (s.s !== 'try' || s.body.length !== 1 || s.catches.length !== 1 || s.fin) continue;
      const close = s.body[0], add = s.catches[0].body[0];
      if (close.s !== 'expr' || !call(close.e, 'close') || close.e.obj?.k !== 'var' || (r && close.e.obj.v !== r) || s.catches[0].body.length !== 1 || !call(add.e, 'addSuppressed', 1)) continue;
      r = close.e.obj.v;
      if (!isSetVar(p) || !isV(p.e.l, r) || r.kind === 'arg') continue;
      const F1 = [close], F2 = [{ s: 'if', c: bin('!=', V(r), C(null, 'N'), 'Z'), a: [close], b: [] }];
      if (!this.leave(l, i, t, guarded ? F2 : F1) && !this.leave(l, i, t, guarded ? F1 : F2)) continue;
      t.catches = []; t.res = { v: r, e: p.e.r }; r.declared = true;
      l.splice(i - 1, 1); i--; this.returns(t.body);
    }
    for (const t of l) if (t.s === 'try' && !t.res && !t.fin && t.body.length === 1 && t.body[0].s === 'try' && t.body[0].res && !t.body[0].catches.length && !t.body[0].fin) { const x = t.body[0]; t.res = x.res; t.body = x.body; }
  }

  // ---------------------------------------------------------------------------------------- small statements
  simple(l) {
    for (let i = 0; i < l.length; i++) {
      const s = l[i];
      if (s.s === 'if' && !s.b.length && s.a.length === 1 && s.a[0].s === 'throw' && s.a[0].e.k === 'new' && s.a[0].e.own === 'java/lang/AssertionError' && s.a[0].e.args.length < 2) {
        // `!($assertionsDisabled || x)` and `!$assertionsDisabled && !x` are the same test
        if (s.c.k === 'un' && s.c.op === '!' && s.c.a.k === 'bin' && s.c.a.op === '||') { const spread = e => (e.k === 'bin' && e.op === '||' ? bin('&&', spread(e.a), spread(e.b), 'Z') : not(e)); s.c = spread(s.c.a); }
        const off = e => e.k === 'un' && e.op === '!' && e.a.k === 'field' && e.a.name === '$assertionsDisabled';
        const take = e => (off(e) ? C(true, 'Z') : e.k === 'bin' && e.op === '&&' ? (off(e.a) ? e.b : (() => { const a = take(e.a); return a && { ...e, a }; })()) : null), rest = take(s.c);
        if (rest) l[i] = { s: 'assert', e: not(rest), m: s.a[0].e.args[0] && bare(s.a[0].e.args[0]) };
      }
      // Two copies of the same way out read better as one condition.
      const n = l[i + 1];
      if (s.s === 'if' && !s.b.length && ends(s.a) && n?.s === 'if' && !n.b.length && s.a.length === 1 && same(s.a, n.a, true) && s.a[0].s !== 'throw' && !hasEffect(n.c)) { l[i] = { s: 'if', c: bin('||', s.c, n.c, 'Z'), a: n.a, b: [] }; l.splice(i + 1, 1); i--; }
    }
  }
  // ---------------------------------------------------------------------------------------- loops
  loops(l) {
    for (let i = 0; i < l.length; i++) {
      const w = l[i];
      if (w.s !== 'while' || !w.c) continue;
      const b = w.body, prev = l[i - 1];
      // for (T x : iterable)
      if (call(w.c, 'hasNext') && w.c.obj.k === 'var' && isSetVar(prev) && isV(prev.e.l, w.c.obj.v) && call(prev.e.r, 'iterator') && !w.c.obj.v.hint && this.uses(w.c.obj.v) === 3) {
        const it = w.c.obj.v, next = e => call(e, 'next') && isV(e.obj, it), src = prev.e.r.obj ?? { k: 'this' }, first = b[0], has = this.body.dec.elementOf(this.body, src);
        let v = null, cast = null;
        if (isSetVar(first) && next(bare(first.e.r)) && first.e.l.v.kind !== 'arg' && !outside(this.list, w, first.e.l.v)) { v = first.e.l.v; cast = first.e.r.k === 'cast' ? first.e.r.t : OBJECT; if (cast !== OBJECT && has !== cast) { const o = this.body.newVar('tmp', OBJECT, { hint: 'next' }); first.e.r = { ...first.e.r, a: V(o) }; v = o; } else b.shift(); } else if (first && slots(first).length) {
          const [o, k] = slots(first)[0]; let n = 0, t = OBJECT, clean = true, seen = false;
          visit(o[k], e => { if (next(e)) { n++; seen = true; } else if (!seen && ['call', 'new', 'incdec', 'compound'].includes(e.k) && !contains(e, next)) clean = false; if (e.k === 'cast' && next(e.a)) t = e.t; });
          if (n !== 1 || !clean) continue;
          const direct = t !== OBJECT && has === t; v = this.body.newVar('tmp', direct ? t : OBJECT, direct ? {} : { hint: 'next' });
          o[k] = mapE(o[k], e => (direct && e.k === 'cast' && next(e.a) ? V(v) : next(e) ? V(v) : e));
        }
        if (!v) continue;
        v.declared = true; if (has && v.t === has) v.sig = this.body.dec.elementSig(this.body, src);
        l[i] = Object.assign(w, { s: 'foreach', v, e: src }); l.splice(i - 1, 1); i--; continue;
      }
      // the counter of a for loop: the last statement, unless something jumps past it
      const step = b[b.length - 1];
      let v = null, inner = null;
      if (isSetVar(step) && step.e.r.k === 'bin' && '+-*/<<>>>'.includes(step.e.r.op) && isV(step.e.r.a, step.e.l.v)) v = step.e.l.v;
      if (!v || !mentionsE(w.c, v) || continues(w)) continue;
      let at = -1;
      for (let j = i - 1; j >= 0 && j >= i - 4; j--) { if (isSetVar(l[j]) && isV(l[j].e.l, v)) { at = j; break; } if (mentions([l[j]], v) || !isSetVar(l[j]) || (j < i - 1 && hasEffect(l[j].e.r) && false)) break; }
      if (at >= 0 && at < i - 1 && l.slice(at + 1, i).some(s => mentionsAny(s, l[at].e.r))) at = -1;
      const blk = b.length === 2 && b[0].s === 'block' ? b[0] : null;
      if (blk) { inner = blk.body; swapBreaks(inner, blk.label, w); } else inner = b.slice(0, -1);
      // for (T x : array)
      if (at >= 0 && isC(l[at].e.r, 0) && isOne(step.e.r.b) && step.e.r.op === '+' && w.c.k === 'bin' && w.c.op === '<' && isV(w.c.a, v) && !v.hint) {
        const lim = w.c.b, first = inner[0], e = isSetVar(first) ? first.e.r : null;
        const arr = e?.k === 'idx' && isV(e.i, v) && e.a.k === 'var' ? e.a.v : null;
        const lenVar = lim.k === 'var' ? lim.v : null, lenAt = lenVar ? l.findIndex((s, j) => j >= i - 4 && j < i && isSetVar(s) && isV(s.e.l, lenVar)) : -1, len = lenVar ? l[lenAt]?.e.r : lim;
        if (arr && len?.k === 'len' && isV(len.a, arr) && this.uses(v) === 5 && (!lenVar || this.uses(lenVar) === 2 && !lenVar.hint) && first.e.l.v.kind !== 'arg' && !outside(this.list, w, first.e.l.v)) {
          const arrAt = l.findIndex((s, j) => j >= i - 5 && j < i && isSetVar(s) && isV(s.e.l, arr)), own = arrAt >= 0 && !arr.hint && this.uses(arr) === 3;
          if (own || !assigns(inner, arr)) {
            const src = own ? l[arrAt].e.r : V(arr), drop = new Set([l[at], ...(lenVar ? [l[lenAt]] : []), ...(own ? [l[arrAt]] : [])]);
            first.e.l.v.declared = true;
            Object.assign(w, { s: 'foreach', v: first.e.l.v, e: src, body: inner.slice(1), c: undefined });
            for (let j = l.length - 1; j >= 0; j--) if (drop.has(l[j])) { l.splice(j, 1); if (j < i) i--; }
            continue;
          }
        }
      }
      if (at < 0 && !blk && v.hint === null) { continue; }
      const init = at >= 0 ? l.splice(at, 1)[0].e : null;
      if (at >= 0) i--;
      Object.assign(w, { s: 'for', init, step: step.e, body: inner });
    }
  }
  /** An expression alone is only a statement when it does something. */
  valid(l) {
    for (let i = 0; i < l.length; i++) {
      const s = l[i];
      if (s.s !== 'expr' || ['assign', 'compound', 'incdec', 'call', 'new', 'ctorcall', 'fill', 'monitor'].includes(s.e.k)) continue;
      if (!hasEffect(s.e) && !effects(s.e).throws && s.e.k !== 'indy') { l.splice(i--, 1); continue; }
      const t = this.body.typeOf(s.e), v = this.body.newVar('tmp', !t || t === 'N' ? OBJECT : t, { hint: 'unused' });
      l[i] = set(V(v), s.e);
    }
  }
}
const isOne = e => e.k === 'const' && (e.v === 1 || e.v === 1n);
function contains(e, test) { let hit = false; visit(e, x => { if (test(x)) hit = true; }); return hit; }
const mentionsE = (e, v) => contains(e, x => isV(x, v));
function mentions(list, v) { let hit = false; visitList(list, x => { if (isV(x, v)) hit = true; }); return hit; }
/** Does statement s write a variable that e reads? */
const mentionsAny = (s, e) => { const w = effects(s.e).writes, r = effects(e); return r.impure || r.reads || [...r.vars].some(v => w.has(v)); };
function assigns(list, v) { let hit = false; visitList(list, x => { if (['assign', 'compound', 'incdec'].includes(x.k) && isV(x.l, v)) hit = true; }); return hit; }
const writes = (F, e) => { const vars = effects(e).vars; return [...vars].some(v => assigns(F, v)); };
function outside(root, loop, v) { let all = 0, inn = 0; visitList(root, x => { if (isV(x, v)) all++; }); visitList(loop.body, x => { if (isV(x, v)) inn++; }); return all !== inn; }
function swapBreaks(list, label, loop) {
  const go = (l, deep) => { for (let i = 0; i < l.length; i++) { const x = l[i]; if (x.s === 'break' && x.label === label) { if (deep) loop.label ??= label; l[i] = deep ? { s: 'continue', label: loop.label, of: loop } : { s: 'continue' }; } else for (const y of lists(x)) go(y, deep || LOOPS.has(x.s)); } };
  go(list, false);
  // At the very end a continue says nothing.
  const tail = l => { const x = l[l.length - 1]; if (x?.s === 'continue' && (!x.label || x.of === loop)) l.pop(); else if (x?.s === 'if') { tail(x.a); tail(x.b); } };
  tail(list);
}
/** Are two statement lists the same code? Variables that only live inside may have other names. */
const copy = s => ({ ...s, ...(s.e ? { e: { ...s.e, ...(s.e.a ? { a: { ...s.e.a } } : {}) } } : {}) });
export function same(a, b, exact = false) {
  const map = new Map(), back = new Map(), own = new Set();
  visitList(a, x => { if (!exact && x.k === 'assign' && x.l.k === 'var') own.add(x.l.v); });
  const va = v => (own.has(v) ? `~${map.get(v) ?? (map.set(v, map.size), map.get(v))}` : null), ids = new Map(), id = v => ids.get(v) ?? (ids.set(v, ids.size), ids.get(v));
  const ka = v => va(v) ?? `v${id(v)}`;
  const partner = new Set();
  visitList(b, x => { if (!exact && x.k === 'assign' && x.l.k === 'var') partner.add(x.l.v); });
  const kb = v => (partner.has(v) && !own.has(v) ? `~${back.get(v) ?? (back.set(v, back.size), back.get(v))}` : own.has(v) ? `~${back.get(v) ?? (back.set(v, back.size), back.get(v))}` : `v${id(v)}`);
  const eq = (x, y) => { const p = key(x, ka), q = key(y, kb); return p === q && !p.includes('?') || (!x && !y); };
  const go = (p, q) => p.length === q.length && p.every((x, i) => {
    const y = q[i];
    if (x.s !== y.s || x.label !== y.label && !(x.s === 'block' || LOOPS.has(x.s))) return false;
    const sx = slots(x), sy = slots(y);
    if (sx.length !== sy.length || !sx.every(([o, k], n) => eq(o[k], sy[n][0][sy[n][1]]))) return false;
    if (x.s === 'try') { if (x.catches.length !== y.catches.length || x.catches.some((c, n) => c.types.join() !== y.catches[n].types.join())) return false; x.catches.forEach((c, n) => { own.add(c.v); partner.add(y.catches[n].v); }); }
    if (x.s === 'foreach') { own.add(x.v); partner.add(y.v); }
    if (x.s === 'switch' && x.cases.some((c, n) => String(c.v) !== String(y.cases[n]?.v))) return false;
    const lx = lists(x), ly = lists(y);
    return lx.length === ly.length && lx.every((m, n) => go(m, ly[n]));
  });
  return go(a, b);
}

/** `x = x + 1` → `x += 1` or `x++`. */
export function compound(e) {
  if (e.k !== 'assign' || hasEffect(e.l)) return e;
  const k = key(e.l); let r = e.r;
  if (k.includes('?')) return e;
  if (r.k === 'cast' && !isRef(r.t) && r.a.k === 'bin' && ['B', 'S', 'C'].includes(r.t) && !r.sig) r = r.a;
  if (r.k === 'bin' && !['&&', '||', '==', '!=', '<', '>', '<=', '>='].includes(r.op) && key(r.a) === k) {
    if ((r.op === '+' || r.op === '-') && r.b.k === 'const' && (r.b.v === 1 || r.b.v === 1n)) return { k: 'incdec', l: e.l, op: r.op, post: false };
    if ((r.op === '+' || r.op === '-') && r.b.k === 'const' && typeof r.b.v !== 'boolean' && r.b.v < 0 && r.t !== 'F' && r.t !== 'D' && r.b.v !== -2147483648) return { k: 'compound', op: r.op === '+' ? '-' : '+', l: e.l, r: { ...r.b, v: -r.b.v } };
    return { k: 'compound', op: r.op, l: e.l, r: r.b };
  }
  if (r.k === 'concat' && r.types[0] === 'Ljava/lang/String;' && r.parts.length > 1 && key(r.parts[0]) === k) return { k: 'compound', op: '+', l: e.l, r: r.parts.length === 2 ? r.parts[1] : { ...r, parts: r.parts.slice(1), types: r.types.slice(1) } };
  return e;
}

// ------------------------------------------------------------------------------------------------ declarations
/** Puts each declaration as deep as its uses allow, together with the first assignment where that comes first. */
function declare(body, root) {
  const mine = new Set(body.vars.filter(v => v.kind !== 'arg' && !v.declared));
  // catch parameters are declared by their clause
  eachStmt(root, s => { if (s.s === 'try') for (const c of s.catches) { const f = c.body[0]; if (isSetVar(f) && isV(f.e.r, c.v) && f.e.l.v.kind !== 'arg' && !usedOutside(root, c.body, f.e.l.v) && !assigns(c.body.slice(1), f.e.l.v)) { f.e.l.v.t = c.v.t; c.v = f.e.l.v; c.body.shift(); } mine.delete(c.v); } });
  const holds = new Map(); // statement → variables somewhere in it
  const scan = l => { const all = new Set(); for (const s of l) { const h = new Set(); for (const [o, k] of slots(s)) visit(o[k], x => { if (x.k === 'var' && mine.has(x.v)) h.add(x.v); }); if (s.s === 'localclass') for (const b of s.unit.bodies()) visitList(b, x => { if (x.k === 'var' && mine.has(x.v)) h.add(x.v); }); for (const y of lists(s)) for (const v of scan(y)) h.add(v); holds.set(s, h); for (const v of h) all.add(v); } return all; };
  scan(root);
  const place = (l, wanted) => {
    const plan = [];
    for (const v of wanted) {
      const at = []; l.forEach((s, i) => { if (holds.get(s).has(v)) at.push(i); });
      if (!at.length) continue;
      const s = l[at[0]];
      if (at.length === 1) {
        const direct = slots(s).some(([o, k]) => mentionsE(o[k], v)), subs = lists(s).filter(y => y.some(z => holds.get(z)?.has(v)));
        if (s.s === 'for' && s.init?.k === 'assign' && isV(s.init.l, v) && !mentionsE(s.init.r, v)) { s.decl = v; continue; }
        // The parts of a dispatch loop run in any order, so what they share lives outside it.
        if (s.dispatch) { plan.push([s, v, false, at[0]]); continue; }
        if (!direct && subs.length === 1 && s.s !== 'switch') { (s.inner ??= []).push([subs[0], v]); continue; }
        if (!direct && s.s === 'switch' && subs.length === 1) { (s.inner ??= []).push([subs[0], v]); continue; }
      }
      if (isSetVar(s) && isV(s.e.l, v) && !mentionsE(s.e.r, v)) { plan.push([s, v, true]); continue; }
      plan.push([s, v, false, at[0]]);
    }
    for (const [s, v, direct] of plan.sort((a, b) => a[2] - b[2])) {
      const i = l.indexOf(s);
      if (direct) { l[i] = { s: 'decl', v, e: s.e.r }; holds.set(l[i], holds.get(s)); if (s.inner) l[i].inner = s.inner; } else { const d = { s: 'decl', v, e: assignedFirst(l.slice(i), v) ? null : zero(v.t) }; l.splice(i, 0, d); holds.set(d, new Set([v])); }
    }
    for (const s of l) { if (!s.inner) continue; const by = new Map(); for (const [y, v] of s.inner) (by.get(y) ?? by.set(y, []).get(y)).push(v); delete s.inner; for (const [y, vs] of by) place(y, vs); }
  };
  const all = new Set(); for (const s of root) for (const v of holds.get(s)) all.add(v);
  place(root, all);
}
const zero = t => (isRef(t) ? C(null, 'N') : t === 'Z' ? C(false, 'Z') : t === 'J' ? C(0n, 'J') : t === 'F' || t === 'D' ? C(0, t) : C(0, 'I'));
function usedOutside(root, part, v) { let all = 0, inn = 0; visitList(root, x => { if (isV(x, v)) all++; }); visitList(part, x => { if (isV(x, v)) inn++; }); return all !== inn; }

/** Will javac agree that v has a value wherever it is read? Says no when it is not sure. */
function assignedFirst(list, v) {
  let bad = false;
  const DEAD = 'dead';
  const and = (a, b) => (a === DEAD ? b : b === DEAD ? a : a && b);
  // expression: state in → state out
  const ex = (e, st) => {
    if (!e || st === DEAD) return st;
    if (isV(e, v)) { if (!st) bad = true; return st; }
    if (e.k === 'assign' && isV(e.l, v)) { ex(e.r, st); return true; }
    if (e.k === 'cond') { st = ex(e.c, st); const a = ex(e.a, st), b = ex(e.b, st); return a && b; }
    if (e.k === 'bin' && (e.op === '&&' || e.op === '||')) { st = ex(e.a, st); ex(e.b, st); return st; }
    if (e.k === 'lambda' || e.k === 'anon') { if (!st && mentionsE(e, v)) bad = true; return st; }
    for (const key of ['outer', 'obj', 'l', 'a', 'i', 'r', 'b']) if (e[key]?.k) st = ex(e[key], st);
    for (const key of ['args', 'dims', 'init', 'parts']) for (const x of Array.isArray(e[key]) ? e[key] : []) st = ex(x, st);
    return st;
  };
  const outs = new Map(); // label or loop → states at its breaks
  const go = (l, st, brk) => {
    for (const s of l) {
      if (st === DEAD) return DEAD;
      switch (s.s) {
        case 'ret': case 'throw': ex(s.e, st); return DEAD;
        case 'break': { const k = s.label ?? brk; outs.set(k, and(outs.get(k) ?? DEAD, st)); return DEAD; }
        case 'continue': return DEAD;
        case 'if': { const c = ex(s.c, st), t = isC(s.c, true); const a = go(s.a, c, brk), b = t ? DEAD : go(s.b, c, brk); st = and(a, b); break; }
        case 'while': case 'loop': { const c = ex(s.c, st); go(s.body, c, s); st = s.c && !isC(s.c, true) ? c : DEAD; st = and(st, outs.get(s) ?? DEAD); break; }
        case 'do': { const b = go(s.body, st, s); st = ex(s.c, b === DEAD ? st : b); st = and(st, outs.get(s) ?? DEAD); break; }
        case 'for': { st = ex(s.init, st); const c = ex(s.c, st), b = go(s.body, c, s); if (b !== DEAD) ex(s.step, b); st = and(c, outs.get(s) ?? DEAD); break; }
        case 'foreach': st = ex(s.e, st); go(s.body, st, s); break;
        case 'switch': { const c = ex(s.e, st); let fall = DEAD, end = DEAD; for (const x of s.cases) { fall = go(x.body, fall === DEAD ? c : and(fall, c), s); } end = fall; if (s.def?.length) end = go(s.def, fall === DEAD ? c : and(fall, c), s); else end = and(end, c); st = and(end, outs.get(s) ?? DEAD); break; }
        case 'try': { const start = st; if (s.res) st = ex(s.res.e, st); let end = go(s.body, st, brk); for (const x of s.catches) end = and(end, go(x.body, start, brk)); if (s.fin) { const f = go(s.fin, start, brk); end = f === DEAD ? DEAD : end === DEAD ? DEAD : end || f; } st = end; break; }
        case 'lock': st = go(s.body, ex(s.e, st), brk); break;
        case 'block': st = go(s.body, st, brk); break;
        case 'localclass': if (!st) for (const b of s.unit.bodies()) if (mentions(b, v)) bad = true; break;
        default: for (const [o, k] of slots(s)) st = ex(o[k], st);
      }
      if (s.label) { st = and(st, outs.get(s.label) ?? DEAD); outs.delete(s.label); }
    }
    return st;
  };
  go(list, false, null);
  void isWide; void isZero;
  return !bad;
}
