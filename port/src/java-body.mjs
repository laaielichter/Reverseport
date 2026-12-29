// One method body → a tree of Java statements: values move into the expressions that use them, branches become
// if/while/for/switch/try (structure.mjs), and types are worked out from how each value is made and used.
import { parseDesc } from './javaclass.mjs';
import { structure, tidy, eachStmt, ends } from './structure.mjs';
import { lift } from './java-lift.mjs';
import { polish } from './java-polish.mjs';
import { C, NULL, V, bin, set, visit, visitList, mapE, slots, not, key, effects, hasEffect, clash, inlineInto, isC, isV, isZero, isRef, isInt, isFloat, isWide, CMP, Unsupported, OBJECT, STRING, THROWABLE, CLASS } from './java-ir.mjs';

const RANGE = { B: [-128, 127], S: [-32768, 32767], C: [0, 65535] };
const WIDENS = { B: 'SIJFD', S: 'IJFD', C: 'IJFD', I: 'JFD', J: 'FD', F: 'D' };
const f32 = Buffer.alloc(8);
const asFloat = n => { f32.writeInt32LE(n | 0, 0); return f32.readFloatLE(0); };
const asDouble = n => { f32.writeBigInt64LE(BigInt.asIntN(64, BigInt(n)), 0); return f32.readDoubleLE(0); };
const MAX_INSTRUCTIONS = 60000;

export class Body {
  /** dec: Decompiler (java.mjs). cls and m: the class and method from the parsers. parent: the body around a lambda. */
  constructor(dec, cls, m, { parent = null } = {}) {
    this.dec = dec; this.cls = cls; this.m = m; this.parent = parent;
    this.selfType = `L${cls.name};`; this.isStatic = !!(m.flags & 8); this.isCtor = m.name === '<init>';
    const d = parseDesc(m.desc);
    this.ret = d.ret; this.notes = [];
    this.vars = [];
    this.params = d.params.map((t, i) => this.newVar('arg', t, { index: i, fixed: t }));
  }
  newVar(kind, t, more = {}) { const v = { kind, t, hint: null, name: null, ...more }; this.vars.push(v); return v; }

  /** Statements of the method, or null when it has no code. */
  run() {
    const code = this.code = this.m.code();
    if (!code) return null;
    if (code.insns.length > MAX_INSTRUCTIONS) throw new Unsupported(`more than ${MAX_INSTRUCTIONS} instructions`);
    const jvm = code.kind === 'jvm';
    let slot = jvm ? 0 : code.registers - code.ins;
    this.thisSlot = slot; if (!this.isStatic) slot++;
    this.params.forEach((p, i) => { p.slot = slot; slot += isWide(p.t) ? 2 : 1; const n = code.params?.[i]; if (n) p.hint = n; });
    this.paramNames();
    this.split(); this.webs();
    if (jvm) this.simulate(); else this.translate();
    this.entry = 0;
    if (this.selfVar || [...this.blocks.values()].some(b => b.next.includes(0))) { this.blocks.set(-1, { id: -1, stmts: this.selfVar ? [set(V(this.selfVar), { k: 'this' })] : [], end: { k: 'goto', to: 0 }, hs: [], clean: true }); this.entry = -1; }
    this.releases();
    for (const b of this.blocks.values()) { b.ins = b.un = b.next = null; b.cov = b.hs.map(h => `${h.at}:${h.type}`).join('|'); }
    this.constants();
    this.reduce(); this.settle(); this.dec.switches(this); this.reduce();
    this.rewrite(e => this.dec.idioms(this, e)); this.reduce();
    this.solve();
    this.rewriteTop();
    const list = this.build();
    return polish(this, list);
  }
  /** Parameter names: debug data, the MethodParameters attribute, or the null checks of the Kotlin compiler. */
  paramNames() {
    const { m } = this, code = this.code;
    if (code.kind === 'jvm') for (const p of this.params) { const v = code.vars.find(x => x.slot === p.slot && x.from === 0); if (v) { p.hint = v.name; p.sig = v.sig ?? null; } }
    if (m.paramNames?.length === this.params.length) this.params.forEach((p, i) => { p.hint ??= m.paramNames[i]; });
  }

  // ------------------------------------------------------------------------------------------ the graph
  succs(b) { const e = b.end; return e.k === 'goto' ? [e.to] : e.k === 'if' ? [e.t, e.f] : e.k === 'switch' ? [...new Set([e.def, ...e.cases.map(c => c.to)])] : []; }
  preds() {
    const p = new Map([...this.blocks.keys()].map(k => [k, []]));
    for (const b of this.blocks.values()) { for (const s of new Set(this.succs(b))) p.get(s)?.push(b.id); }
    return p;
  }
  prune() {
    const seen = new Set(), work = [this.entry];
    while (work.length) { const id = work.pop(); if (seen.has(id)) continue; const b = this.blocks.get(id); if (!b) continue; seen.add(id); work.push(...this.succs(b), ...b.hs.map(h => h.at)); }
    for (const id of [...this.blocks.keys()]) if (!seen.has(id)) this.blocks.delete(id);
  }
  /** All expression places: [holder, key]. */
  *places() { for (const b of this.blocks.values()) { for (const s of b.stmts) yield* slots(s); if (b.end.c) yield [b.end, 'c']; if (b.end.e) yield [b.end, 'e']; } }
  rewrite(fn) { for (const [o, k] of this.places()) o[k] = mapE(o[k], fn); }
  count() {
    const uses = new Map(), defs = new Map(), bump = (m, v, n = 1) => m.set(v, (m.get(v) ?? 0) + n);
    for (const [o, k] of this.places()) visit(o[k], x => { if (x.k === 'var') bump(uses, x.v); if (x.k === 'assign' && x.l.k === 'var') { bump(defs, x.l.v); bump(uses, x.l.v, -1); } });
    return { uses, defs };
  }
  /** Constants and copies that a register held only for the next instruction go to where they are used. */
  constants() {
    for (let round = 0; round < 6; round++) {
      const { defs } = this.count(), known = new Map();
      for (const b of this.blocks.values()) for (const s of b.stmts) {
        if (s.s !== 'expr' || s.e.k !== 'assign' || s.e.l.k !== 'var') continue;
        const v = s.e.l.v, r = s.e.r;
        if (v.kind !== 'tmp' || v.hint || defs.get(v) !== 1) continue;
        if (r.k === 'const' || r.k === 'this') known.set(v, r);
        else if (r.k === 'cmp3' && [r.a, r.b].every(x => x.k === 'const' || (x.k === 'var' && x.v.kind === 'tmp' && defs.get(x.v) === 1))) known.set(v, r); // the result of a comparison may be tested more than once
        else if (r.k === 'var' && r.v !== v && (r.v.kind === 'arg' ? !defs.get(r.v) : defs.get(r.v) === 1 && r.v.kind !== 'exc')) known.set(v, r);
      }
      if (!known.size) return;
      for (const b of this.blocks.values()) b.stmts = b.stmts.filter(s => !(s.s === 'expr' && s.e.k === 'assign' && s.e.l.k === 'var' && known.has(s.e.l.v)));
      const get = x => { for (let i = 0; x.k === 'var' && known.has(x.v) && i < 100; i++) x = known.get(x.v); return x; };
      this.rewrite(x => (x.k === 'var' && known.has(x.v) ? { ...get(x) } : x.k === 'bin' && x.a.k === 'cmp3' && CMP.has(x.op) && isC(x.b, 0) ? this.fromCmp3(x.op, x.a) : x));
    }
  }
  reduce() {
    this.returns();
    for (let round = 0; round < 80; round++) { const a = this.inlineAll(), b = this.mergeStraight(), c = this.foldConditions(); if (!a && !b && !c) break; }
  }
  /** `x = value; goto L; … L: return x` → `return value`. */
  returns() {
    for (let round = 0; round < 3; round++) {
      let changed = false;
      for (const b of this.blocks.values()) {
        if (b.end.k !== 'goto') continue;
        const t = this.blocks.get(b.end.to);
        if (!t || t === b || t.end.k !== 'stop' || t.stmts.length !== 1 || t.stmts[0].s !== 'ret' || (t.cov !== b.cov && !(b.clean || t.clean))) continue;
        const r = t.stmts[0].e;
        if (r && r.k !== 'var' && r.k !== 'const') continue;
        b.stmts.push({ s: 'ret', e: r && { ...r } }); b.end = { k: 'stop' }; changed = true;
      }
      if (!changed) break;
      this.prune();
    }
    const { uses } = this.count();
    for (const b of this.blocks.values()) {
      const n = b.stmts.length, last = b.stmts[n - 1], prev = b.stmts[n - 2];
      if (last?.s === 'ret' && last.e?.k === 'var' && last.e.v.kind !== 'arg' && prev?.s === 'expr' && prev.e.k === 'assign' && isV(prev.e.l, last.e.v) && (!last.e.v.hint || uses.get(last.e.v) === 1)) { last.e = prev.e.r; b.stmts.splice(n - 2, 1); }
    }
  }
  /** Releasing a lock after an exception is itself protected, by a handler that does the same once more. That loop says
      nothing about the source, and two handlers with the same content are one. */
  releases() {
    const only = b => b && b.stmts.some(s => s.s === 'expr' && s.e.k === 'monitor' && s.e.how === 'exit') && b.stmts.every(s => s.s === 'throw' || (s.s === 'expr' && (s.e.k === 'monitor' ? s.e.how === 'exit' : s.e.k === 'assign' && s.e.l.k === 'var' && s.e.r.k === 'var')));
    const cleans = at => { for (let b = this.blocks.get(at), n = 0; b && n < 4; n++) { if (only(b)) { if (b.stmts.some(s => s.s === 'throw')) return true; } if (b.end.k !== 'goto' || !(only(b) || b.stmts.every(s => s.s === 'expr' && s.e.k === 'assign' && s.e.r.k === 'var'))) return false; b = this.blocks.get(b.end.to); } return false; };
    for (const b of this.blocks.values()) if (only(b) && b.hs.some(h => h.type === null && cleans(h.at)) && !b.stmts.some(s => s.s === 'ret')) { if (b.end.k === 'stop' || [...this.handlers.keys()].includes(b.id)) b.hs = b.hs.filter(h => !(h.type === null && cleans(h.at))); }
    const by = new Map(), text = at => { const b = this.blocks.get(at), exc = this.handlers.get(at).exc; return `${b.end.k}:${b.end.to ?? ''}|${b.stmts.map(s => `${s.s}${slots(s).map(([o, k]) => key(o[k], v => (v === exc ? 'exc' : v.id ??= `v${++this.ids}`))).join()}`).join(';')}|${b.hs.map(h => `${h.at}:${h.type}`).join()}`; };
    this.ids = 0;
    for (const at of [...this.handlers.keys()]) { const b = this.blocks.get(at); if (!b || b.end.k === 'if' || b.end.k === 'switch') continue; const t = text(at); if (t.includes('?') || !t.includes('exc')) continue; const first = by.get(t); if (first === undefined) { by.set(t, at); continue; } for (const x of this.blocks.values()) x.hs = x.hs.map(h => (h.at === at ? { ...h, at: first } : h)); this.handlers.delete(at); }
    // Every way out of a synchronized block releases the lock first. Those releases belong to the block, whatever the
    // exception table says, and what follows them does not.
    const exit = s => (s.s === 'expr' && s.e.k === 'monitor' && s.e.how === 'exit' ? key(s.e.a) : null), locks = new Map();
    for (const at of this.handlers.keys()) if (cleans(at)) { let k = null; for (let b = this.blocks.get(at), n = 0; b && !k && n < 4; n++) { k = b.stmts.map(exit).find(Boolean) ?? null; b = b.end.k === 'goto' ? this.blocks.get(b.end.to) : null; } if (k) locks.set(at, k); }
    for (const [at, k] of locks) {
      const chain = new Set(); for (let b = this.blocks.get(at), n = 0; b && n < 4; n++) { chain.add(b.id); b = b.end.k === 'goto' ? this.blocks.get(b.end.to) : null; }
      const hot = new Set(); for (const b of this.blocks.values()) if (b.hs.some(h => h.at === at)) { for (const s of this.succs(b)) hot.add(s); for (const h of b.hs) hot.add(h.at); }
      // through the tests that need no protection of their own
      for (const s of hot) { const b = this.blocks.get(s); if (b?.clean && !b.hs.length && !chain.has(s) && !b.stmts.some(exit)) for (const n of this.succs(b)) hot.add(n); }
      for (const b of [...this.blocks.values()]) {
        const i = b.stmts.findIndex(s => exit(s) === k), inside = b.hs.some(h => h.at === at);
        if (i < 0 || chain.has(b.id) || (!inside && (!hot.has(b.id) || b.stmts.slice(0, i).some(s => s.s !== 'expr' || hasEffect(s.e.k === 'assign' && s.e.l.k === 'var' ? s.e.r : s.e) || effects(s.e).throws)))) continue;
        if (!inside) b.hs = [...b.hs.filter(h => h.type !== null), { at, type: null }];
        if (i + 1 < b.stmts.length ? b.stmts[i + 1].s === 'ret' && inside : b.end.k === 'goto') continue;
        const rest = { id: b.id + 0.5, stmts: b.stmts.splice(i + 1), end: b.end, hs: b.hs.filter(h => h.at !== at), clean: b.clean, apart: true };
        if (b.end.k !== 'stop' || rest.stmts.length) { this.blocks.set(rest.id, rest); b.end = { k: 'goto', to: rest.id }; }
      }
    }
    this.prune();
  }
  /** The tests split off in front of protected ranges: those that no range needs go back to the block they came from. */
  settle() {
    const kept = [...this.blocks.values()].filter(b => b.keep);
    if (!kept.length) return;
    const all = this.regions([...this.blocks.keys()].sort((a, b) => a - b)), preds = this.preds();
    for (const b of kept) if (!all.some(d => d.set.has(b.id) && !preds.get(b.id).some(p => d.set.has(p)))) b.keep = false;
    if (kept.some(b => !b.keep)) this.reduce();
  }
  mergeStraight() {
    let changed = false;
    const preds = this.preds(), heads = new Set([this.entry, ...[...this.blocks.values()].flatMap(b => b.hs.map(h => h.at))]);
    for (const id of [...this.blocks.keys()]) {
      const b = this.blocks.get(id);
      if (!b) continue;
      for (;;) {
        if (b.end.k === 'if' && b.end.t === b.end.f) { const c = b.end.c; if (hasEffect(c) || effects(c).throws) b.stmts.push({ s: 'expr', e: c }); b.end = { k: 'goto', to: b.end.t }; changed = true; }
        if (b.end.k === 'if' && b.end.c.k === 'const') { b.end = { k: 'goto', to: b.end.c.v ? b.end.t : b.end.f }; changed = this.cut = true; }
        if (b.end.k !== 'goto') break;
        const t = this.blocks.get(b.end.to);
        if (!t || t === b || heads.has(t.id) || preds.get(t.id).length !== 1 || (t.cov !== b.cov && !t.clean && !(b.clean && !b.cov && !b.stmts.length))) break;
        if (t.cov !== b.cov && !t.clean) { b.cov = t.cov; b.hs = t.hs; }
        if (t.cov !== b.cov && t.clean && t.end.k !== 'stop' && b.cov && !this.succs(t).some(s => this.blocks.get(s)?.cov === b.cov)) { if (t.stmts.length) break; }
        if (t.keep || (t.cov !== b.cov && (t.apart || (t.end.k === 'if' && b.stmts[b.stmts.length - 1]?.e?.how === 'exit')))) break;
        // A test at the start of a protected range stays in it: outside, the range would have two ways in.
        if (t.cov !== b.cov && t.cov && t.end.k !== 'goto' && t.end.k !== 'stop' && this.succs(t).filter(s => this.blocks.get(s)?.hs.some(h => t.hs.some(g => g.at === h.at) && !b.hs.some(g => g.at === h.at))).length > 1) break;
        for (const s of t.stmts) b.stmts.push(s);
        b.end = t.end; b.clean = b.clean && t.clean; this.blocks.delete(t.id);
        for (const s of this.succs(b)) { const p = preds.get(s); if (p) { const i = p.indexOf(t.id); if (i >= 0) p[i] = b.id; } }
        changed = true;
      }
    }
    // Jumps to an empty block that only jumps on go straight to where it leads.
    const skip = (id, from) => { for (let n = 0; n < 50; n++) { const t = this.blocks.get(id); if (!t || t.id === from || t.stmts.length || t.end.k !== 'goto' || heads.has(t.id) || t.end.to === t.id) break; id = t.end.to; } return id; };
    for (const b of this.blocks.values()) {
      const e = b.end, to = x => { const n = skip(x, b.id); if (n !== x) changed = true; return n; };
      if (e.k === 'goto') e.to = to(e.to); else if (e.k === 'if') { e.t = to(e.t); e.f = to(e.f); } else if (e.k === 'switch') { e.def = to(e.def); const by = new Map(); for (const c of e.cases) { const t = to(c.to); if (t !== e.def) by.set(t, [...(by.get(t) ?? []), ...c.v]); } e.cases = [...by].map(([t, v]) => ({ to: t, v })); if (!e.cases.length) { if (hasEffect(e.e)) b.stmts.push({ s: 'expr', e: e.e }); b.end = { k: 'goto', to: e.def }; } }
    }
    if (changed || this.cut) { this.cut = false; this.prune(); }
    return changed;
  }
  inlineAll() {
    let changed = false;
    const { uses, defs } = this.count();
    for (const b of this.blocks.values()) if (this.inlineBlock(b, uses, defs)) changed = true;
    return changed;
  }
  /** A value kept for one use moves into the expression that uses it, when nobody can see the difference. */
  inlineBlock(b, uses, defs) {
    const list = b.stmts, end = b.end;
    let changed = false;
    const holder = i => (i < list.length ? slots(list[i])[0] : end.k === 'if' ? [end, 'c'] : end.k === 'switch' ? [end, 'e'] : null);
    for (let i = list.length - 1; i >= 0; i--) {
      const s = list[i];
      if (this.dec.nullCheck(list, i, holder)) { visit(s.e, x => { if (x.k === 'var') uses.set(x.v, uses.get(x.v) - 1); }); list.splice(i, 1); changed = true; continue; }
      if (s?.s !== 'expr' || s.e.k !== 'assign') continue;
      if (this.dec.gather(this, list, i, uses)) { changed = true; i++; continue; }
      if (s.e.l.k !== 'var') continue;
      const v = s.e.l.v, r = s.e.r, u = uses.get(v) ?? 0, d = defs.get(v) ?? 0, temp = v.kind === 'phi' || (v.kind === 'tmp' && !v.hint);
      if (isV(r, v)) { list.splice(i, 1); changed = true; continue; }
      if (u === 0 && (temp || v.kind === 'local')) {
        const last = !v.hint || d > 1;
        if (hasEffect(r)) { if (temp || !v.hint) { list[i] = { s: 'expr', e: r }; defs.set(v, d - 1); changed = true; } } else if (temp && !effects(r).throws) { list.splice(i, 1); defs.set(v, d - 1); changed = true; } else if (last && v.kind === 'local' && !v.hint && r.k === 'const') { list.splice(i, 1); changed = true; }
        continue;
      }
      if (d !== 1) {
        // `t = c ? a : b` for a join is written once per path; the join itself is folded in foldConditions.
        continue;
      }
      if (temp && r.k === 'var' && r.v.kind !== 'exc' && (r.v.kind === 'arg' ? !defs.get(r.v) : defs.get(r.v) === 1)) { this.rewrite(x => (isV(x, v) ? V(r.v) : x)); list.splice(i, 1); uses.set(r.v, (uses.get(r.v) ?? 0) + u - 1); changed = true; continue; }
      const h = holder(i + 1);
      if (temp && u >= 2 && i + 1 < list.length) {
        const n = list[i + 1], h2 = holder(i + 2);
        // `t = value; x = t; use(t)` → `use(x = value)`, and with more uses the variable x takes over.
        if (n.s === 'expr' && n.e.k === 'assign' && isV(n.e.r, v)) {
          if (u === 2 && h2 && (n.e.l.k === 'var' || !hasEffect(n.e.l))) { const probe = [{ x: h2[0][h2[1]] }, 'x']; if (inlineInto(probe, v, { k: 'assign', l: n.e.l, r })) { h2[0][h2[1]] = probe[0].x; list.splice(i, 2); uses.set(v, 0); defs.set(v, 0); changed = true; continue; } }
          if (n.e.l.k === 'var' && this.only(v, n.e.l.v, list, i + 2, end, u - 1)) { const w = n.e.l.v, sub = e => mapE(e, x => (isV(x, v) ? V(w) : x)); for (let j = i + 2; j < list.length; j++) for (const [o, k] of slots(list[j])) o[k] = sub(o[k]); if (end.c) end.c = sub(end.c); if (end.e) end.e = sub(end.e); list[i + 1] = set(V(w), r); list.splice(i, 1); uses.set(w, (uses.get(w) ?? 0) + u - 1); uses.set(v, 0); changed = true; continue; }
        }
        // `t = x; x = t + 1; use(t)` → `use(x++)`
        if (n.s === 'expr' && n.e.k === 'assign' && u === 2 && h2 && n.e.r.k === 'bin' && (n.e.r.op === '+' || n.e.r.op === '-') && isV(n.e.r.a, v) && isOne(n.e.r.b) && key(n.e.l) === key(r)) {
          const probe = [{ x: h2[0][h2[1]] }, 'x'];
          if (inlineInto(probe, v, { k: 'incdec', l: n.e.l, op: n.e.r.op, post: true })) { h2[0][h2[1]] = probe[0].x; list.splice(i, 2); uses.set(v, 0); defs.set(v, 0); changed = true; continue; }
        }
      }
      // `t = i; i = i + 1; use(t)` → `use(i++)`
      if (temp && u === 1 && i + 1 < list.length) {
        const n = list[i + 1], h2 = holder(i + 2);
        if (h2 && n.s === 'expr' && n.e.k === 'assign' && n.e.r.k === 'bin' && (n.e.r.op === '+' || n.e.r.op === '-') && isOne(n.e.r.b) && key(n.e.r.a) === key(r) && key(n.e.l) === key(r) && !key(r).includes('?')) {
          const probe = [{ x: h2[0][h2[1]] }, 'x'];
          if (inlineInto(probe, v, { k: 'incdec', l: n.e.l, op: n.e.r.op, post: true })) { h2[0][h2[1]] = probe[0].x; list.splice(i, 2); uses.set(v, 0); defs.set(v, 0); changed = true; continue; }
        }
      }
      if (u !== 1 || !h) continue;
      if (!temp) {
        // A variable of the source goes only where compilers put it in between: right before `return x`.
        if (v.hint || v.kind !== 'local' || !(list[i + 1]?.s === 'ret' && isV(list[i + 1].e, v))) continue;
      }
      if (r.k !== 'const' && r.k !== 'this' && r.k !== 'var' && this.dec.captures(h, v)) continue;
      if (inlineInto(h, v, r)) { list.splice(i, 1); uses.set(v, 0); defs.set(v, 0); changed = true; continue; }
      if (!temp) continue;
      const fx = effects(r);
      if (fx.impure || fx.writes.size) continue;
      // A value that nothing in between can change may pass over statements.
      for (let j = i + 1; j <= list.length; j++) {
        const hj = holder(j);
        if (!hj || (r.k !== 'const' && r.k !== 'this' && r.k !== 'var' && this.dec.captures(hj, v))) break;
        if (inlineInto(hj, v, r)) { list.splice(i, 1); uses.set(v, 0); defs.set(v, 0); changed = true; break; }
        const w = effects(hj[0][hj[1]]);
        if (w.vars.has(v) || clash(fx, w) || (fx.throws && (w.throws || w.writes.size))) break;
      }
    }
    return changed;
  }
  /** Are all other uses of v in this block from `from` on, while w keeps its value? */
  only(v, w, list, from, end, want) {
    let n = 0, ok = true;
    const scan = e => visit(e, x => { if (isV(x, v)) n++; if (['assign', 'compound', 'incdec'].includes(x.k) && isV(x.l, w) && n < want) ok = false; });
    for (let j = from; j < list.length; j++) for (const [o, k] of slots(list[j])) scan(o[k]);
    if (end.c) scan(end.c); if (end.e) scan(end.e);
    return ok && n === want;
  }

  /** Chains of tests become && and ||; two assignments on two paths become a conditional value. */
  foldConditions() {
    let changed = false;
    const preds = this.preds(), heads = new Set([this.entry, ...[...this.blocks.values()].flatMap(b => b.hs.map(h => h.at))]);
    const lone = (id, p) => { const n = this.blocks.get(id); return n && !heads.has(id) && preds.get(id).length === 1 && n !== p && (n.cov === p.cov || n.clean) ? n : null; };
    const { uses, defs } = this.count();
    for (const b of [...this.blocks.values()]) {
      if (!this.blocks.has(b.id) || b.end.k !== 'if') continue;
      const e = b.end;
      for (const [side, other] of [['f', 't'], ['t', 'f']]) {
        const n = lone(e[side], b);
        if (!n || n.end.k !== 'if' || n.stmts.length || e[side] === e[other]) continue;
        const m = n.end, hit = m.t === e[other] ? 't' : m.f === e[other] ? 'f' : null;
        if (!hit) continue;
        // b jumps to X, or falls into n which jumps to X as well.
        const c1 = other === 't' ? e.c : not(e.c), c2 = hit === 't' ? m.c : not(m.c), rest = m[hit === 't' ? 'f' : 't'];
        b.end = { k: 'if', c: bin('||', c1, c2, 'Z'), t: e[other], f: rest };
        if (other === 'f') b.end = { k: 'if', c: not(b.end.c), t: b.end.f, f: b.end.t };
        this.blocks.delete(n.id); for (const s of [m.t, m.f]) { const p = preds.get(s); if (p) { const i = p.indexOf(n.id); if (i >= 0) p[i] = b.id; } }
        changed = true; break;
      }
      if (b.end !== e) continue;
      const T = lone(e.t, b), F = lone(e.f, b);
      const one = n => (n?.stmts.length === 1 && n.end.k === 'goto' && n.stmts[0].s === 'expr' && n.stmts[0].e.k === 'assign' && n.stmts[0].e.l.k === 'var' ? n.stmts[0].e : null);
      const x = one(T), y = one(F);
      if (x && y && T.end.to === F.end.to && x.l.v === y.l.v && this.joins(x.l.v, x.r, y.r)) { b.stmts.push(set(V(x.l.v), { k: 'cond', c: e.c, a: x.r, b: y.r })); b.end = { k: 'goto', to: T.end.to }; b.clean = b.clean && T.clean && F.clean; this.blocks.delete(T.id); this.blocks.delete(F.id); defs.set(x.l.v, defs.get(x.l.v) - 1); changed = true; continue; }
      // several values on the stack, of which only one depends on the condition
      const many = (T && F && T.end.k === 'goto' && F.end.k === 'goto' && T.end.to === F.end.to && T.stmts.length > 1 && T.stmts.length === F.stmts.length) ? T.stmts.map((s, i) => { const p = s.s === 'expr' && s.e.k === 'assign' && s.e.l.k === 'var' && s.e.l.v.kind === 'phi' ? s.e : null, o = F.stmts[i], q = o.s === 'expr' && o.e.k === 'assign' && p && isV(o.e.l, p.l.v) ? o.e : null; return p && q ? { v: p.l.v, a: p.r, b: q.r, same: key(p.r) === key(q.r) && !key(p.r).includes('?') } : null; }) : null;
      if (many?.every(Boolean) && many.filter(m => !m.same).length <= 1 && many.every(m => !m.same || ['var', 'const', 'this'].includes(m.a.k) && !(m.a.k === 'var' && effects(e.c).writes.has(m.a.v)))) {
        for (const m of many) { b.stmts.push(set(V(m.v), m.same ? m.a : { k: 'cond', c: e.c, a: m.a, b: m.b })); defs.set(m.v, defs.get(m.v) - 1); }
        b.end = { k: 'goto', to: T.end.to }; b.clean = b.clean && T.clean && F.clean; this.blocks.delete(T.id); this.blocks.delete(F.id); changed = true; continue;
      }
      // `x = a; if (c) x = b;` on a register that only carries the result
      const half = x && T.end.to === e.f ? [x, T, e.c] : y && F.end.to === e.t ? [y, F, not(e.c)] : null;
      if (half) {
        const [a, n, c] = half, last = b.stmts[b.stmts.length - 1], v = a.l.v;
        if (last?.s === 'expr' && last.e.k === 'assign' && isV(last.e.l, v) && this.joins(v, a.r, last.e.r) && !effects(e.c).vars.has(v) && !effects(a.r).vars.has(v) && !hasEffect(last.e.r) && !clash(effects(last.e.r), effects(e.c)) && !effects(last.e.r).throws) { last.e = { k: 'assign', l: last.e.l, r: { k: 'cond', c, a: a.r, b: last.e.r } }; b.end = { k: 'goto', to: n.end.to }; b.clean = b.clean && n.clean; this.blocks.delete(n.id); changed = true; continue; }
      }
      // both paths return
      const ret = n => (n?.stmts.length === 1 && n.stmts[0].s === 'ret' && n.stmts[0].e ? n.stmts[0].e : null), p = ret(T), q = ret(F);
      if (p && q && this.ret === 'Z' && [p, q].every(z => z.k === 'const')) { b.stmts.push({ s: 'ret', e: isZero(p) === isZero(q) ? p : { k: 'cond', c: e.c, a: p, b: q } }); b.end = { k: 'stop' }; this.blocks.delete(T.id); this.blocks.delete(F.id); changed = true; continue; }
      if (p && q && this.ret === 'Z' && [p, q].some(z => z.k === 'const') && T.clean === F.clean && this.code.kind !== 'jvm') { b.stmts.push({ s: 'ret', e: { k: 'cond', c: e.c, a: p, b: q } }); b.end = { k: 'stop' }; this.blocks.delete(T.id); this.blocks.delete(F.id); changed = true; }
    }
    if (changed) { this.prune(); }
    void uses;
    return changed;
  }
  /** Values that met on the stack always were one expression; registers only when it reads well. */
  joins(v, a, b) {
    if (v.kind === 'phi') return true;
    if (v.kind !== 'tmp' || v.hint) return false;
    const small = e => { let n = 0; visit(e, () => { n++; }); return n; };
    return small(a) + small(b) < 24 && ![a, b].some(e => e.k === 'cond' && ![a, b].every(z => z.k === 'cond' || z.k === 'const'));
  }

  // ------------------------------------------------------------------------------------------ types
  typeOf(e) {
    switch (e?.k) {
      case 'const': return e.t === 'class' ? CLASS : e.t;
      case 'var': return e.v.t;
      case 'this': return e.of ? `L${e.of};` : this.selfType;
      case 'field': case 'call': case 'newarr': case 'cast': case 'concat': case 'indy': case 'lambda': case 'mref': return e.t;
      case 'newraw': return e.t;
      case 'new': return `L${e.own};`;
      case 'anon': return e.t;
      case 'idx': { const t = this.typeOf(e.a); return t?.[0] === '[' ? t.slice(1) : e.hint; }
      case 'len': case 'cmp3': return 'I';
      case 'instof': return 'Z';
      case 'un': return e.op === '!' ? 'Z' : e.t;
      case 'bin': if (CMP.has(e.op) || e.op === '&&' || e.op === '||') return 'Z'; if (e.t === 'I' && '&|^'.includes(e.op) && this.bool(e.a) && this.bool(e.b) && (this.typeOf(e.a) === 'Z' || this.typeOf(e.b) === 'Z')) return 'Z'; return e.t;
      case 'assign': case 'compound': case 'incdec': return this.typeOf(e.l);
      case 'cond': { const a = this.typeOf(e.a), b = this.typeOf(e.b); return this.join([a, b], [e.a, e.b]).t; }
      default: return 'V';
    }
  }
  /** Can this be written as a boolean? */
  bool(e) { return this.typeOf(e) === 'Z' || (e.k === 'const' && (e.v === 0 || e.v === 1 || typeof e.v === 'boolean')) || (e.k === 'cond' && this.bool(e.a) && this.bool(e.b)) || (e.k === 'var' && e.v.maybe); }
  /** The type several values agree on. weak: nobody could prove that the parts fit. */
  join(types, exprs = []) {
    let t = null, weak = false, flex = 0, max = 0, min = 0;
    types.forEach((x, i) => {
      const e = exprs[i];
      if (!x || x === 'N') return;
      if (e?.k === 'const' && typeof e.v === 'number' && !isFloat(x)) { flex++; max = Math.max(max, e.v); min = Math.min(min, e.v); return; }
      if (x === '?' || x === 'W') { flex++; return; }
      if (!t || t === x) { t = x; return; }
      if (isInt(t) && isInt(x)) { t = (t === 'B' && x === 'S') || (t === 'S' && x === 'B') ? 'S' : 'I'; return; }
      if (isRef(t) && isRef(x)) { const c = this.dec.common(t, x); weak ||= !c.sure; t = c.t; }
    });
    if (flex && t && isInt(t) && t !== 'I') { const r = t === 'Z' ? [0, 1] : RANGE[t]; if (min < r[0] || max > r[1]) t = 'I'; }
    if (!t) t = flex ? types.find((x, i) => x && x !== 'N' && exprs[i]?.k === 'const') ?? null : types.includes('N') ? 'N' : null;
    return { t, weak };
  }
  /** Works out a type for every variable from its definitions, and from its uses where those say nothing. */
  solve() {
    const defs = new Map();
    for (const [o, k] of this.places()) visit(o[k], x => { if (x.k === 'assign' && x.l.k === 'var') (defs.get(x.l.v) ?? defs.set(x.l.v, []).get(x.l.v)).push(x.r); });
    for (const h of this.handlers.values()) { const types = new Set(); for (const b of this.blocks.values()) for (const x of b.hs) if (x.at === h.at) types.add(x.type ? `L${x.type};` : THROWABLE); h.types = [...types]; h.exc.t = h.exc.fixed = types.size ? h.types.reduce((a, x) => (a === x ? a : this.dec.common(a, x, THROWABLE).t)) : THROWABLE; }
    const vars = [...defs.keys()].filter(v => v.kind !== 'exc');
    for (const v of vars) if (!v.fixed && v.kind !== 'arg') { v.t = null; v.maybe = defs.get(v).every(e => e.k === 'const' && (e.v === 0 || e.v === 1)); }
    for (let round = 0; round < 12; round++) {
      this.demand = new Map(); this.asking = true;
      for (const b of this.blocks.values()) this.typeBlock(b);
      this.asking = false;
      let changed = false;
      for (const v of vars) {
        if (v.fixed) { if (v.t !== v.fixed) { v.t = v.fixed; changed = true; } continue; }
        const rs = defs.get(v), flat = rs.flatMap(function un(e) { return e.k === 'cond' ? [...un(e.a), ...un(e.b)] : [e]; }), want = this.demand.get(v) ?? new Set();
        let { t, weak } = this.join(flat.map(e => (isV(e, v) ? null : this.typeOf(e))), flat);
        const vague = !t || t === '?' || t === 'W' || t === 'N' || (t === 'I' && flat.every(e => e.k === 'const' || isV(e, v)));
        if (vague) {
          const refs = [...want].filter(isRef), wide = flat.some(e => isWide(this.typeOf(e))), consts = flat.filter(e => e.k === 'const').map(e => e.v);
          const zero = consts.every(n => n === 0 || n === null);
          if (zero && refs.length && t !== 'I') { t = refs.find(x => x !== OBJECT) ?? OBJECT; weak = refs.length > 1; } else if (t === 'N') t = OBJECT;
          else if (wide || t === 'W') t = want.has('D') && !want.has('J') ? 'D' : 'J';
          else if (want.has('F') && t !== 'I') t = 'F';
          else { const ints = [...want].filter(isInt), only = ints.length === 1 ? ints[0] : null; t = only && only !== 'I' && consts.every(n => (only === 'Z' ? n === 0 || n === 1 : n >= RANGE[only][0] && n <= RANGE[only][1])) ? only : t || consts.length || ints.length ? 'I' : null; }
        } else if (weak && isRef(t)) { const refs = [...want].filter(x => isRef(x) && x !== OBJECT); if (refs.length === 1 && flat.every(e => this.dec.fits(this.typeOf(e), refs[0]) !== false)) t = refs[0]; }
        if (t && t !== v.t) { v.t = t; changed = true; }
        v.weak = !!weak;
      }
      if (!changed && round) break;
    }
    for (const v of vars) { v.t ??= OBJECT; v.maybe = false; }
    for (const v of this.vars) if (v.kind === 'exc') v.t ??= THROWABLE;
    for (const b of this.blocks.values()) this.typeBlock(b);
  }
  typeBlock(b) {
    for (const s of b.stmts) this.typeStmt(s);
    if (b.end.c) { const c = this.to(b.end.c, 'Z'); if (!this.asking) b.end.c = c; }
    if (b.end.e) { const t = b.end.strings ? STRING : b.end.enums ? null : 'I', e = this.to(b.end.e, t && this.typeOf(b.end.e) === 'C' ? 'C' : t); if (!this.asking) b.end.e = e; }
  }
  typeStmt(s) {
    const e = s.s === 'expr' ? this.to(s.e, null) : s.s === 'ret' ? s.e && this.result(this.to(s.e, this.ret)) : s.s === 'throw' ? this.to(s.e, THROWABLE) : s.e;
    if (!this.asking) s.e = e;
  }
  /** Generic methods return a type variable, which needs a cast that the bytecode does not show. */
  result(e) { return !this.asking && this.retVar && !isC(e, null) && this.dec.generic(this, e) !== this.retVar ? { k: 'cast', a: e, t: this.ret, sig: this.retVar } : e; }
  /** The same expression with the conversions Java wants to see, where `want` is the type its place needs. */
  to(e, want, how = 'assign') {
    if (!e) return e;
    if (e.k === 'const') return this.literal(e, want, how);
    if (this.asking && want && want !== 'V') { if (e.k === 'var') (this.demand.get(e.v) ?? this.demand.set(e.v, new Set()).get(e.v)).add(want); }
    if (e.k === 'cond') { const t = want ?? this.typeOf(e); return { ...e, c: this.to(e.c, 'Z'), a: this.to(e.a, t, how), b: this.to(e.b, t, how) }; }
    const x = this.inner(e, want), have = this.typeOf(x);
    if (!want || want === have || want === 'V' || this.asking || !have) return x;
    if (want === 'Z') { if (x.k === 'bin' && '&|^'.includes(x.op) && this.bool(x.a) && this.bool(x.b)) return { ...x, a: this.to(x.a, 'Z'), b: this.to(x.b, 'Z') }; return isInt(have) || have === '?' ? bin('!=', x, C(0), 'Z') : isRef(have) ? bin('!=', x, NULL, 'Z') : x; }
    if (have === 'Z' && !isRef(want)) return { k: 'cond', c: x, a: this.literal(C(1), want), b: this.literal(C(0), want) };
    if (!isRef(want) && !isRef(have)) { if (WIDENS[have]?.includes(want)) return how === 'arg' ? { k: 'cast', a: x, t: want, soft: true } : x; return { k: 'cast', a: x, t: want }; }
    if (isRef(want) && isRef(have)) {
      if (want === OBJECT) return x;
      if (have === OBJECT || (x.k === 'var' && x.v.weak) || x.k === 'cond') return this.dec.fits(have, want) ? x : { k: 'cast', a: x, t: want };
      if (this.dec.fits(have, want) === false) return { k: 'cast', a: { k: 'cast', a: x, t: OBJECT }, t: want };
    }
    return x;
  }
  literal(e, want, how) {
    const { v, t } = e;
    if (!want || want === t || typeof v === 'string' || t === 'class') return t === '?' && !want ? C(v, 'I') : t === 'W' && !want ? C(v, 'J') : e;
    if (isRef(want)) return t === 'N' ? (how === 'arg' ? { ...NULL, want } : NULL) : v === 0 ? (how === 'arg' ? { ...NULL, want } : NULL) : e;
    if (t === 'W') return want === 'D' ? C(asDouble(v), 'D') : C(v, 'J');
    if (t === 'J' || isFloat(t)) return e;
    if (typeof v === 'boolean') return want === 'Z' ? e : C(v ? 1 : 0, 'I');
    if (want === 'F') return C(t === '?' ? asFloat(v) : v, 'F');
    if (want === 'D') return C(v, 'D');
    if (want === 'J') return C(BigInt(v), 'J');
    if (want === 'Z') return C(v !== 0, 'Z');
    if (want === 'C') return v >= 0 && v < 65536 ? C(v, 'C') : { k: 'cast', a: C(v, 'I'), t: 'C' };
    if ((want === 'B' || want === 'S') && how === 'arg') return { k: 'cast', a: C(v, 'I'), t: want };
    return C(v, 'I');
  }
  /** Conversions inside an expression, by what each operand must be. */
  inner(e, want) {
    const same = l => (l === undefined ? null : l);
    switch (e.k) {
      case 'field': return e.obj ? { ...e, obj: this.owner(e.obj, e.own) } : e;
      case 'call': { const p = parseDesc(e.desc).params; return { ...e, obj: e.obj && (e.how === 'super' ? e.obj : this.owner(e.obj, e.own)), args: this.args(e, p) }; }
      case 'new': case 'ctorcall': return { ...e, args: this.args(e, parseDesc(e.desc).params) };
      case 'indy': return { ...e, args: this.args(e, parseDesc(e.desc).params) };
      case 'newarr': { const el = e.t.slice(1); return { ...e, dims: e.dims.map(d => this.to(d, 'I')), init: e.init && e.init.map(x => this.to(x, el)) }; }
      case 'idx': return { ...e, a: this.to(e.a, null), i: this.to(e.i, 'I') };
      case 'len': return { ...e, a: this.to(e.a, null) };
      case 'instof': return { ...e, a: this.to(e.a, OBJECT) };
      case 'monitor': return { ...e, a: this.to(e.a, OBJECT) };
      case 'fill': return { ...e, a: this.to(e.a, null) };
      case 'cast': { const from = isRef(e.t) ? OBJECT : e.from ?? null, a = this.to(e.a, from); if (isRef(e.t) && a.k !== 'const' && this.dec.fits(this.typeOf(a), e.t) === false && !this.asking) return { ...e, a: { k: 'cast', a, t: OBJECT } }; return { ...e, a }; }
      case 'un': return e.op === '!' ? { ...e, a: this.to(e.a, 'Z') } : { ...e, a: this.to(e.a, e.t) };
      case 'concat': return { ...e, parts: e.parts.map((p, i) => this.to(p, e.types[i], 'arg')) };
      case 'assign': { const l = this.inner(e.l), t = this.typeOf(l); if (this.asking && !isRef(t) && t) this.to(e.l, null); return { ...e, l, r: this.assigned(l, this.to(e.r, t ?? (this.asking ? null : this.typeOf(e.r)))) }; }
      case 'incdec': return { ...e, l: this.inner(e.l) };
      case 'cmp3': return { ...e, a: this.to(e.a, e.ct), b: this.to(e.b, e.ct) };
      case 'bin': return this.binary(e, same(want));
      case 'cond': return this.to(e, want);
      default: return e;
    }
  }
  assigned(l, r) { if (this.asking || isC(r, null)) return r; const g = l.k === 'field' || l.k === 'var' ? this.dec.generic(this, l) : null; return g && /^\[*T[^;]*;$/.test(g) && this.dec.generic(this, r) !== g ? { k: 'cast', a: r, t: this.typeOf(l), sig: g } : r; }
  owner(obj, own) { const x = this.to(obj, own === 'java/lang/Object' ? OBJECT : `L${own};`); return x.k === 'const' && x.v === null ? { k: 'cast', a: NULL, t: `L${own};` } : x; }
  args(e, types) { return e.args.map((a, i) => this.to(a, types[i], 'arg')); }
  binary(e, want) {
    const { op } = e;
    if (op === '&&' || op === '||') return { ...e, a: this.to(e.a, 'Z'), b: this.to(e.b, 'Z') };
    if (CMP.has(op)) {
      if (e.want) return { ...e, a: this.to(e.a, e.want), b: this.to(e.b, e.want) };
      let ta = this.typeOf(e.a), tb = this.typeOf(e.b);
      if (op === '==' || op === '!=') {
        const side = (t, x) => t && t !== '?' && !(x.k === 'const');
        if (ta === 'Z' && this.bool(e.b) || tb === 'Z' && this.bool(e.a)) {
          const a = this.to(e.a, 'Z'), b = this.to(e.b, 'Z');
          if (b.k === 'const' && !this.asking) return (b.v === true) === (op === '==') ? a : not(a);
          return { ...e, a, b };
        }
        if (side(ta, e.a) && isRef(ta) || side(tb, e.b) && isRef(tb) || isC(e.b, null) || isC(e.a, null)) { const a = this.to(e.a, isC(e.a) ? OBJECT : null), b = this.to(e.b, isC(e.b) ? OBJECT : null); if (this.asking) { if (e.a.k === 'var' && !ta) this.to(e.a, isRef(tb) && tb !== 'N' ? tb : OBJECT); if (e.b.k === 'var' && !tb) this.to(e.b, isRef(ta) && ta !== 'N' ? ta : OBJECT); return e; } const x = this.typeOf(a), y = this.typeOf(b); return isRef(x) && isRef(y) && x !== 'N' && y !== 'N' && this.dec.fits(x, y) === false && this.dec.fits(y, x) === false ? { ...e, a: { k: 'cast', a, t: OBJECT }, b } : { ...e, a, b }; }
      }
      if (ta === 'C' && e.b.k === 'const' && e.b.v >= 32) return { ...e, a: this.to(e.a, 'C'), b: this.to(e.b, 'C') };
      if (tb === 'C' && e.a.k === 'const' && e.a.v >= 32) return { ...e, a: this.to(e.a, 'C'), b: this.to(e.b, 'C') };
      if (this.asking && (!ta || !tb)) { this.to(e.a, null); this.to(e.b, null); return e; }
      ta = isInt(ta) && ta !== 'Z' ? null : 'I'; tb = isInt(tb) && tb !== 'Z' ? null : 'I';
      return { ...e, a: this.to(e.a, isC(e.a) ? 'I' : ta), b: this.to(e.b, isC(e.b) ? 'I' : tb) };
    }
    if (e.t === 'I') {
      if ('&|^'.includes(op) && this.bool(e.a) && this.bool(e.b) && (want === 'Z' || this.typeOf(e.a) === 'Z' || this.typeOf(e.b) === 'Z')) return { ...e, a: this.to(e.a, 'Z'), b: this.to(e.b, 'Z') };
      const num = x => (isC(x) ? this.to(x, this.typeOf(op && x === e.b ? e.a : e.b) === 'C' && '+-'.includes(op) && x.v >= 48 && x.v < 127 && op === '-' ? 'C' : 'I') : this.to(x, isInt(this.typeOf(x)) && this.typeOf(x) !== 'Z' ? this.typeOf(x) : 'I'));
      return { ...e, a: num(e.a), b: num(e.b) };
    }
    const shift = op === '<<' || op === '>>' || op === '>>>';
    return { ...e, a: this.to(e.a, e.t), b: this.to(e.b, shift ? 'I' : e.t) };
  }
  rewriteTop() { for (const [o, k] of this.places()) o[k] = mapE(o[k], x => this.dec.simplify(this, x)); }

  // ------------------------------------------------------------------------------------------ the tree
  build() {
    this.prune();
    try {
      for (const cases of [true, false]) {
        const list = this.layout(cases);
        tidy(list, { not });
        if (!cases || fallThrough(list)) return labels(list);
      }
    } catch (e) { if (!(e instanceof Unsupported)) throw e; }
    return this.dispatch();
  }
  /** Any graph as Java: a loop around a switch, with the number of the next block in a variable. For the state machines of
      coroutines and for obfuscated code, whose jumps no combination of Java statements can make. */
  dispatch() {
    if ([...this.blocks.values()].some(b => b.stmts.some(s => s.s === 'expr' && s.e.k === 'monitor'))) throw new Unsupported('a lock that does not follow the shape of a synchronized block');
    const ids = [...this.blocks.keys()].sort((a, b) => a - b), num = new Map(ids.map((id, i) => [id, i])), next = this.newVar('tmp', 'I', { hint: 'next' });
    const go = to => set(V(next), C(num.get(to)));
    const cases = ids.map(id => {
      const b = this.blocks.get(id), e = b.end; let body = b.stmts.slice();
      if (e.k === 'goto') body.push(go(e.to)); else if (e.k === 'if') body.push({ s: 'if', c: e.c, a: [go(e.t)], b: [go(e.f)] }); else if (e.k === 'switch') body.push({ s: 'switch', e: e.e, cases: e.cases.map(c => ({ v: c.v, body: [go(c.to), { s: 'break' }] })), def: [go(e.def), { s: 'break' }] });
      if (b.hs.length) { const hs = b.hs.slice(0, b.hs.findIndex(h => h.type === null) + 1 || b.hs.length); body = [{ s: 'try', body, fin: null, catches: hs.map(h => { const t = h.type ? `L${h.type};` : THROWABLE, v = this.newVar('exc', t); return { types: [t], v, body: [set(V(this.handlers.get(h.at).exc), V(v)), go(h.at)] }; }) }]; }
      if (!ends(body)) body.push({ s: 'break' });
      return { v: [num.get(id)], body };
    });
    for (const h of this.handlers.values()) h.exc.kind = 'local';
    return [{ s: 'note', text: 'The jumps of this method have no form in Java statements: `next` says which part runs.' }, go(this.entry), { s: 'loop', dispatch: true, body: [{ s: 'switch', e: V(next), cases, def: null }] }];
  }
  /** Protected ranges are single-entry parts of the graph; each becomes one node with a try statement in it. */
  layout(goCase) {
    const ids = [...this.blocks.keys()].sort((a, b) => a - b), order = new Map(ids.map((id, i) => [id, i]));
    const tries = this.regions(ids);
    let count = 0;
    const jump = to => ({ s: 'goto', to });
    const level = (set, entry, inside) => {
      const own = inside.filter(d => !inside.some(o => o !== d && o.set.size >= d.set.size && [...d.set].every(x => o.set.has(x)) && (o.set.size > d.set.size || o.rank > d.rank)));
      const nodes = new Map(), at = new Map();
      for (const d of own) {
        const id = `T${count++}`, st = { s: 'try', body: level(d.set, d.entry, inside.filter(o => o !== d && [...o.set].every(x => d.set.has(x)))), catches: [], fin: null };
        for (const c of d.catches) { const v = this.newVar('exc', null); v.t = c.types.length === 1 ? c.types[0] : c.types.reduce((a, x) => this.dec.common(a, x, THROWABLE).t); st.catches.push({ types: c.types, v, h: c.at, body: [assignTo(V(this.handlers.get(c.at).exc), V(v)), jump(c.at)] }); }
        for (const x of d.set) at.set(x, id);
        nodes.set(id, { id, order: order.get(d.entry), stmts: [st], end: { k: 'multi', to: [] }, st, first: d.entry });
      }
      const node = x => at.get(x) ?? `L${x}`, fix = e => (e.k === 'goto' ? { k: 'goto', to: go(e.to) } : e.k === 'if' ? { ...e, t: go(e.t), f: go(e.f) } : e.k === 'switch' ? { ...e, cases: e.cases.map(c => ({ ...c, to: go(c.to) })), def: go(e.def) } : e);
      const go = x => (set.has(x) ? node(x) : x);
      for (const x of set) if (!at.has(x)) { const b = this.blocks.get(x); nodes.set(`L${x}`, { id: `L${x}`, order: order.get(x), stmts: b.stmts.slice(), end: fix(b.end) }); }
      const targets = n => { if (!n.st) return n.end.k === 'goto' ? [n.end.to] : n.end.k === 'if' ? [n.end.t, n.end.f] : n.end.k === 'switch' ? [n.end.def, ...n.end.cases.map(c => c.to)] : []; const to = new Set(); eachStmt([n.st], x => { if (x.s === 'goto') to.add(x.to); }); return [...to]; };
      for (const n of nodes.values()) if (n.st) { eachStmt([n.st], x => { if (x.s === 'goto' && typeof x.to === 'number') x.to = go(x.to); }); n.end.to = targets(n).filter(t => nodes.has(t)); }
      const start = node(entry);
      // A handler that only this try leads to goes into its catch clause, with everything that hangs off it.
      for (const T of [...nodes.values()].filter(n => n.st).sort((a, b) => b.order - a.order)) for (const c of T.st.catches) {
        const h = go(c.h);
        if (!nodes.has(h) || T.st.catches.some(o => o !== c && o.h === c.h)) continue;
        const preds = [...nodes.values()].filter(n => targets(n).includes(h));
        let n = 0; eachStmt([T.st], x => { if (x.s === 'goto' && x.to === h) n++; });
        if (preds.length !== 1 || preds[0] !== T || n !== 1 || h === start) continue;
        // Everything that cannot be reached any more once the handler is gone hangs off it.
        const reach = new Set([h]), work = [start]; while (work.length) { const x = work.pop(); if (reach.has(x) || !nodes.has(x)) continue; reach.add(x); work.push(...targets(nodes.get(x))); }
        const sub = new Map([...nodes].filter(([id]) => id === h || !reach.has(id)));
        const live = new Set([h]), todo = targets(nodes.get(h)).slice(); while (todo.length) { const x = todo.pop(); if (live.has(x) || !sub.has(x)) continue; live.add(x); todo.push(...targets(nodes.get(x))); }
        for (const id of [...sub.keys()]) { if (!live.has(id)) sub.delete(id); nodes.delete(id); }
        const exc = this.handlers.get(c.h).exc; c.v = exc;
        c.body = structure(sub, h, { not, goCase }); T.end.to = targets(T).filter(t => nodes.has(t));
      }
      return structure(nodes, start, { not, goCase });
    };
    return level(new Set(ids), this.entry, tries);
  }
  regions(ids) {
    const handlers = new Map();
    for (const id of ids) for (const h of this.blocks.get(id).hs) { const x = handlers.get(h.at) ?? handlers.set(h.at, { at: h.at, types: new Set(), cover: new Set(), rank: 0 }).get(h.at); x.types.add(h.type ? `L${h.type};` : THROWABLE); x.cover.add(id); x.rank = Math.max(x.rank, this.blocks.get(id).hs.indexOf(h)); }
    if (!handlers.size) return [];
    const succ = id => { const b = this.blocks.get(id); return [...this.succs(b), ...b.hs.map(h => h.at)]; };
    const dom = dominators(ids, this.entry, succ), preds = new Map(ids.map(id => [id, []]));
    for (const id of ids) for (const s of new Set(succ(id))) preds.get(s).push(id);
    const catchAll = t => t.has(THROWABLE);
    for (const h of handlers.values()) for (const id of [...h.cover]) if (dom.over(h.at, id)) h.cover.delete(id); // a handler does not protect itself
    // Handlers with the same cover belong to one try statement.
    const groups = new Map();
    for (const h of handlers.values()) { if (!h.cover.size) continue; const k = [...h.cover].sort((a, b) => a - b).join(); (groups.get(k) ?? groups.set(k, []).get(k)).push(h); }
    let out = [];
    const make = (cover, hs) => {
      const catches = hs.slice().sort((a, b) => a.rank - b.rank || catchAll(a.types) - catchAll(b.types)).map(h => ({ at: h.at, types: catchAll(h.types) ? [THROWABLE] : [...h.types] }));
      const rank = Math.max(...hs.map(h => h.rank)), add = (c, parts) => {
        let entry = null; for (const x of c) entry = entry === null ? x : dom.meet(entry, x);
        const set = new Set([entry]), work = [...c];
        while (work.length) { const x = work.pop(); if (set.has(x)) continue; set.add(x); work.push(...preds.get(x)); }
        const bad = hs.some(h => set.has(h.at)) || [...set].some(x => !c.has(x) && !this.blocks.get(x).clean && !this.blocks.get(x).hs.some(h => h.type === null || hs.some(g => g.at === h.at))); // what an inner try catches completely never gets here
        if (!bad) { out.push({ set, entry, catches, rank }); return; }
        if (parts || c.size === 1) { if (c.size > 1) throw new Unsupported('protected ranges that cannot be written as try statements'); out.push({ set: new Set(c), entry: [...c][0], catches, rank }); return; }
        // Not one single-entry piece: grow pieces from their first block, each with its own try.
        const left = new Set([...c].sort((a, b) => dom.num(a) - dom.num(b)));
        while (left.size) {
          const [p] = left, piece = new Set([p]);
          for (let grew = true; grew;) { grew = false; for (const x of ids) if (!piece.has(x) && !hs.some(h => h.at === x) && (left.has(x) || this.blocks.get(x).clean && !c.has(x)) && preds.get(x).length && preds.get(x).every(q => piece.has(q))) { piece.add(x); grew = true; } }
          const real = new Set([...piece].filter(x => left.has(x)));
          for (const x of real) left.delete(x);
          add(real, true);
        }
      };
      add(cover, false);
    };
    for (const hs of groups.values()) make(hs[0].cover, hs);
    // Statements nest, so ranges that only overlap are cut at the edge of the larger one.
    for (let round = 0; round < 40; round++) {
      let hit = null;
      for (const a of out) for (const b of out) if (a !== b && !hit && b.set.size >= a.set.size) { const n = [...a.set].filter(x => b.set.has(x)).length; if (n && n < a.set.size) hit = [a, b, n]; }
      if (!hit) break;
      const [a, b] = hit, hs = a.catches.map(c => handlers.get(c.at)), inA = [...a.set].filter(x => hs.every(h => h.cover.has(x)));
      out = out.filter(x => x !== a);
      const parts = [new Set(inA.filter(x => b.set.has(x))), new Set(inA.filter(x => !b.set.has(x)))].filter(p => p.size);
      if (round > 30) throw new Unsupported('protected ranges that overlap');
      for (const p of parts) make(p, hs);
    }
    return out;
  }
}
Object.assign(Body.prototype, lift);

const assignTo = set;
const isOne = e => e.k === 'const' && (e.v === 1 || e.v === 1n);

function dominators(ids, entry, succ) {
  const rpo = [], seen = new Set([entry]), stack = [[entry, succ(entry), 0]];
  while (stack.length) { const top = stack[stack.length - 1]; if (top[2] < top[1].length) { const s = top[1][top[2]++]; if (!seen.has(s)) { seen.add(s); stack.push([s, succ(s), 0]); } } else { rpo.push(top[0]); stack.pop(); } }
  rpo.reverse();
  const num = new Map(rpo.map((id, i) => [id, i])), preds = new Map(rpo.map(id => [id, []])), idom = new Map([[entry, entry]]);
  for (const id of rpo) for (const s of succ(id)) preds.get(s).push(id);
  const meet = (a, b) => { while (a !== b) { while (num.get(a) > num.get(b)) a = idom.get(a); while (num.get(b) > num.get(a)) b = idom.get(b); } return a; };
  for (let changed = true; changed;) { changed = false; for (const id of rpo) { if (id === entry) continue; let d = null; for (const p of preds.get(id)) if (idom.has(p)) d = d === null ? p : meet(p, d); if (d !== null && idom.get(id) !== d) { idom.set(id, d); changed = true; } } }
  return { meet, num: id => num.get(id), over: (a, b) => { while (num.get(b) > num.get(a)) b = idom.get(b); return a === b; } };
}

/** Java has no `goto case`: it only works when the case jumped to comes right after. */
function fallThrough(list) {
  let ok = true;
  eachStmt(list, x => {
    if (x.s !== 'switch') return;
    const all = [...x.cases];
    all.forEach((c, i) => { const last = c.body[c.body.length - 1]; if (last?.s === 'gotocase' && last.c === all[i + 1]) { c.body.pop(); c.falls = true; } });
  });
  eachStmt(list, x => { if (x.s === 'gotocase') ok = false; });
  return ok;
}

/** What is left of goto becomes `continue label` or `break label`. */
function labels(list) {
  let n = 0;
  const loops = [];
  const rename = (l, to, make) => { let hits = 0; const go = xs => { for (let i = 0; i < xs.length; i++) { const x = xs[i]; if (x.s === 'goto' && x.to === to) { xs[i] = make(); hits++; } else for (const y of parts(x)) go(y); } }; go(l); return hits; };
  const parts = x => (x.s === 'if' ? [x.a, x.b] : x.s === 'try' ? [x.body, ...x.catches.map(c => c.body)] : x.s === 'switch' ? [...x.cases.map(c => c.body), ...(x.def ? [x.def] : [])] : x.body ? [x.body] : []);
  const go = l => {
    for (const x of l) { if (x.s === 'loop') { const name = `loop${loops.length + 1}`; if (rename(x.body, x.head, () => ({ s: 'continue', label: name, of: x }))) { x.label = name; loops.push(x); } } for (const y of parts(x)) go(y); }
    for (let j = 0; j < l.length; j++) {
      if (l[j].s !== 'label') continue;
      const id = l[j].id; let from = -1;
      for (let i = 0; i < j && from < 0; i++) { let hit = false; eachStmt([l[i]], x => { if (x.s === 'goto' && x.to === id) hit = true; }); if (hit) from = i; }
      if (from < 0) { l.splice(j--, 1); continue; }
      const body = l.slice(from, j), only = body.length === 1 && ['loop', 'switch'].includes(body[0].s) ? body[0] : null, name = only?.label ?? `label${++n}`;
      rename(body, id, () => ({ s: 'break', label: name }));
      if (only) { only.label = name; l.splice(j, 1); j--; } else { l.splice(from, j - from + 1, { s: 'block', label: name, body }); j = from; }
    }
  };
  go(list);
  eachStmt(list, x => { if (x.s === 'goto') throw new Unsupported('jumps that Java cannot express (irreducible control flow)'); });
  void visitList;
  return list;
}
