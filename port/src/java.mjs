// Java classes and Android DEX code back to Java: what the compiler took apart goes together again. Lambdas, anonymous
// and inner classes, enums, records, switches on text and enums, field initialisers and access methods return to the
// place they were written. java-body.mjs rebuilds one method, java-print.mjs writes the text.
//
// A method that cannot be rebuilt keeps its bytecode as a comment and is reported; it is never silently wrong.
import { World, parseSig, typeSig, sigText, subst, varsOf, bound, plain, parseDesc } from './java-world.mjs';
import { Body } from './java-body.mjs';
import { same, compound, tails } from './java-polish.mjs';
import { eachStmt } from './structure.mjs';
import { print } from './java-print.mjs';
import { C, V, NULL, visit, visitList, mapE, mapList, key, effects, hasEffect, isC, isV, isRef, Unsupported, OBJECT, STRING } from './java-ir.mjs';

const SYNTHETIC = 0x1000, BRIDGE = 0x40, STATIC = 8, INTERFACE = 0x200, ENUM = 0x4000;
const SWITCH_MAP = /^\$(SwitchMap|EnumSwitchMapping)\$/;
export const D8_LAMBDA = /\$\$ExternalSyntheticLambda\d+$|(^|\/)-\$\$Lambda\$/;
const BOX = { Z: 'Boolean', B: 'Byte', C: 'Character', S: 'Short', I: 'Integer', J: 'Long', F: 'Float', D: 'Double' };
const ACCESS = /^access\$|^-\$\$Nest\$/;
const simple = e => e.k === 'var' || e.k === 'this' || e.k === 'const';
const unsoft = e => { while (e?.k === 'cast' && (e.soft || isRef(e.t))) e = e.a; return e; };
const id = (c, m) => `${c.name}.${m.name}${m.desc}`;
const call = (e, own, name) => e?.k === 'call' && e.name === name && (own === null || e.own === own);

export class Decompiler {
  /** find(name) → ClassDef or null; resource(id) → "R.string.app_name" for an Android resource id. */
  constructor(find, { resource = null } = {}) {
    this.world = new World(find); this.resource = resource;
    this.named = new Set(); this.kinds = new Map(); this.maps = new Map(); this.enums = new Map(); this.shifts = new Map(); this.templates = new Map();
    this.active = new Set(); this.hidden = new Set(); this.needed = new Set(); this.topName = null; this.again = false;
  }
  common(a, b, fallback) { return this.world.common(a, b, fallback); }
  fits(a, b) { return this.world.fits(a, b); }

  // ---------------------------------------------------------------------------------------------- where a class lives
  /** { kind: 'top'|'member'|'anon'|'local', outer, simple, flags } */
  place(name) {
    let p = this.kinds.get(name);
    if (p) return p;
    const c = this.world.get(name);
    p = { kind: 'top', outer: null, simple: name.slice(name.lastIndexOf('/') + 1), flags: c?.flags ?? 1 };
    if (c) {
      const own = c.inner.find(i => i.name === name), outer = own?.outer ?? c.enclosing?.own ?? null;
      if (outer && outer !== name && this.world.get(outer)) {
        if (own && !own.simple || !own && /\$\d+$/.test(name)) p = { ...p, kind: 'anon', outer, flags: own?.flags ?? c.flags };
        else if (own) p = { kind: own.outer ? 'member' : 'local', outer, simple: own.outer ? own.simple : p.simple, flags: own.flags };
      }
      // An outer class cannot stand in its own inner class; damaged files say so.
      for (let o = p.outer, i = 0; o; o = this.kinds.get(o)?.outer ?? null) if (o === name || i++ > 40) { p = { kind: 'top', outer: null, simple: name.slice(name.lastIndexOf('/') + 1), flags: c.flags }; break; }
    } else if (/[^/$]\$[^/]*$/.test(name)) {
      const at = name.lastIndexOf('$'), s = name.slice(at + 1);
      if (s && !/^\d/.test(s) && (this.world.info(name) || /^(java|javax|android|androidx|kotlin|kotlinx|com\/google)\//.test(name))) p = { kind: 'member', outer: name.slice(0, at), simple: s, flags: 9 };
    }
    this.kinds.set(name, p);
    return p;
  }
  /** Anonymous here means: written at its `new`. */
  anonymous(name) { return this.place(name).kind === 'anon' && !this.named.has(name); }
  top(name) { for (let i = 0; i < 40; i++) { const p = this.place(name); if (!p.outer || !this.world.get(p.outer)) return name; name = p.outer; } return name; }
  /** Constructor parameters the compiler added in front: the outer object, or name and number of an enum constant. */
  shift(name) {
    let n = this.shifts.get(name);
    if (n !== undefined) return n;
    n = 0;
    if (name === 'java/lang/Enum') return 2;
    const c = this.world.get(name);
    if (c) {
      const p = this.place(name), ctors = c.methods.filter(m => m.name === '<init>');
      if (this.isEnum(c)) n = 2;
      else if (p.kind === 'member' && !(p.flags & (STATIC | INTERFACE)) && !(c.flags & INTERFACE) && ctors.length && ctors.every(m => parseDesc(m.desc).params[0] === `L${p.outer};`)) n = 1;
    }
    this.shifts.set(name, n);
    return n;
  }
  isEnum(c) { return !!(c.flags & ENUM) && c.sup === 'java/lang/Enum' && !!this.constants(c); }

  // ---------------------------------------------------------------------------------------------- bodies
  /** Rebuilds a method: { b, list }. Throws Unsupported or RangeError when that does not work out. */
  body(c, m, { parent = null, captured = null, given = null } = {}) {
    if ((this.depth ?? 0) > 24) throw new Unsupported('lambdas nested too deep');
    const b = new Body(this, c, m, { parent });
    b.captured = captured ?? parent?.captured ?? null;
    b.scope = new Map(parent?.scope ?? []);
    for (let n = c.name, i = 0; n && i < 40; i++) { for (const p of this.world.typeParams(n)) if (!b.scope.has(p.n)) b.scope.set(p.n, p.bounds[0] ?? plain('java/lang/Object')); const at = this.place(n); if (at.flags & STATIC && at.kind === 'member') break; n = at.outer; }
    if (m.sig) {
      try {
        const s = parseSig(m.sig), n = b.params.length - s.types.length;
        for (const p of s.params) b.scope.set(p.n, p.bounds[0] ?? plain('java/lang/Object'));
        if (n >= 0) s.types.forEach((t, i) => { const p = b.params[i + n]; if (this.world.erase(t, b.scope) === p.t) p.sig = sigText(t); });
        if (/^\[*T/.test(sigText(s.ret))) b.retVar = sigText(s.ret); else if ((s.ret.k === 'cls' && s.ret.args.length) || s.ret.k === 'arr') b.retSig = s.ret;
      } catch (e) { if (!(e instanceof RangeError)) throw e; }
    }
    given?.forEach((a, i) => { const p = b.params[i], t = p && !p.sig && this.type(parent, a); if (t && this.world.erase(t, b.scope) === p.t) p.sig = sigText(t); });
    this.depth = (this.depth ?? 0) + 1;
    // The lock of a synchronized method is written out in DEX code.
    try { let list = b.run(); if (list?.length === 1 && list[0].s === 'lock' && m.flags & 0x20 && b.code.kind === 'dalvik') list = list[0].body; if (list && b.ret === 'V') tails(list); return { b, list }; } finally { this.depth--; }
  }
  try(c, m, opts) { try { return this.body(c, m, opts); } catch (e) { if (e instanceof Unsupported || e instanceof RangeError || e instanceof TypeError && !this.strict) return { error: e instanceof TypeError ? `internal: ${e.message}` : e.message }; throw e; } }

  /** The same, only to look at: classes are not put in place. */
  peek(c, m) { const was = this.looking; this.looking = true; try { return this.try(c, m); } finally { this.looking = was; } }

  // ---------------------------------------------------------------------------------------------- switches
  /** n → name of the enum constant, from the table javac and kotlinc keep in a helper class. */
  switchMap(own, field) {
    let all = this.maps.get(own);
    if (!all) {
      this.maps.set(own, all = new Map());
      const c = this.world.get(own), m = c?.methods.find(x => x.name === '<clinit>'), r = m && this.peek(c, m), alias = new Map();
      if (r?.list) visitList(r.list, e => {
        if (e.k !== 'assign') return;
        if (e.l.k === 'field' && e.r.k === 'var') alias.set(e.r.v, e.l.name);
        if (e.l.k === 'idx' && call(e.l.i, null, 'ordinal') && e.l.i.obj.k === 'field' && e.r.k === 'const') { const k = e.l.a.k === 'field' ? e.l.a.name : e.l.a.v; (all.get(k) ?? all.set(k, new Map()).get(k)).set(e.r.v, e.l.i.obj); }
      });
      for (const [v, name] of alias) if (all.has(v)) all.set(name, all.get(v));
    }
    return all.get(field) ?? null;
  }
  /** Constants of an enum in order: [{ field, own, args, ctor }], or null when the class was not built like one. */
  constants(c) {
    if (this.enums.has(c.name)) return this.enums.get(c.name);
    this.enums.set(c.name, null);
    const m = c.methods.find(x => x.name === '<clinit>'), r = m && this.peek(c, m);
    if (!r?.list) return null;
    const out = [], held = new Map();
    for (const s of r.list) {
      const e = s.s === 'decl' && s.e ? { k: 'assign', l: V(s.v), r: s.e } : s.s === 'expr' ? s.e : null;
      if (e?.k !== 'assign') continue;
      let to = [e.l], v = e.r; while (v.k === 'assign') { to.push(v.l); v = v.r; }
      if (v.k === 'var' && held.has(v.v)) v = held.get(v.v);
      if (v.k !== 'new' || v.args.length < 2 || v.args[0].k !== 'const' || typeof v.args[0].v !== 'string' || v.args[1].k !== 'const' || v.args[1].v !== out.length && !held.has(e.r.v)) continue;
      for (const l of to) if (l.k === 'var') held.set(l.v, v); else if (l.k === 'field' && l.own === c.name && c.fields.some(f => f.name === l.name && f.flags & ENUM) && !out.some(x => x.field === l.name)) out.push({ field: l.name, value: v, constant: v.args[0].v });
    }
    const n = c.fields.filter(f => f.flags & ENUM).length, list = n === out.length ? out : null;
    this.enums.set(c.name, list); this.shifts.delete(c.name);
    return list;
  }
  enumCase(own, name) { return { enum: name, own, toString: () => `enum ${name}` }; }

  /** Switches on enums and text: the numbers in between go. */
  switches(body) {
    for (const b of body.blocks.values()) {
      const e = b.end;
      if (e.k !== 'switch') continue;
      const s = unsoft(e.e);
      if (s.k === 'idx' && s.a.k === 'field' && SWITCH_MAP.test(s.a.name) && call(s.i, null, 'ordinal')) {
        const map = this.switchMap(s.a.own, s.a.name);
        if (map && e.cases.every(c => c.v.every(n => map.has(n)))) { for (const c of e.cases) c.v = c.v.map(n => this.enumCase(map.get(n).own, map.get(n).name)); e.e = s.i.obj; e.enums = true; }
      } else if (call(s, null, 'ordinal') && s.args.length === 0) {
        const c = this.world.get(body.typeOf(s.obj)?.slice(1, -1) ?? s.own) ?? this.world.get(s.own), list = c && c.flags & ENUM && this.constants(c);
        if (list && e.cases.every(x => x.v.every(n => list[n]))) { for (const x of e.cases) x.v = x.v.map(n => this.enumCase(c.name, list[n].field)); e.e = s.obj; e.enums = true; }
      } else if (call(s, 'java/lang/String', 'hashCode') && s.obj.k === 'var') this.stringSwitch(body, b, s.obj.v);
    }
  }
  stringSwitch(body, b, v) {
    const e = b.end, targets = [], gone = [], preds = body.preds();
    let fallback = e.def, tail = null;
    // hash → a chain of equals tests, one per text
    for (const c of e.cases) {
      let at = c.to;
      for (let n = 0; ; n++) {
        const x = body.blocks.get(at), t = x && !x.stmts.length && x.end.k === 'if' ? x.end : null, test = t && equalsTest(t.c, v);
        if (!test || n > 200) { if (!n || (at !== fallback && body.blocks.get(at) && !leadsTo(body, at, fallback))) return; break; }
        gone.push(at);
        targets.push({ v: test.text, to: test.yes ? t.t : t.f }); at = test.yes ? t.f : t.t;
      }
    }
    if (gone.some(g => preds.get(g).some(p => p !== b.id && !gone.includes(p)))) return;
    // javac: each text sets a number and a second switch on that number does the work
    const nums = targets.map(t => { const x = body.blocks.get(t.to), s = x?.stmts; return s?.length === 1 && s[0].s === 'expr' && s[0].e.k === 'assign' && s[0].e.l.k === 'var' && s[0].e.r.k === 'const' && x.end.k === 'goto' ? { v: s[0].e.l.v, n: s[0].e.r.v, to: x.end.to } : null; });
    const first = nums[0], init = first && [...b.stmts].reverse().find(s => s.s === 'expr' && s.e.k === 'assign' && isV(s.e.l, first.v));
    if (first && nums.every(n => n && n.v === first.v && n.to === first.to) && (init?.e.r.k === 'const')) {
      tail = body.blocks.get(first.to);
      const go = n => { for (let x = tail, i = 0; x && !x.stmts.length && i < 200; i++) { const y = x.end, c = unsoft(y.e ?? y.c); if (y.k === 'switch' && isV(c, first.v)) return y.cases.find(z => z.v.includes(n))?.to ?? y.def; if (y.k === 'if' && c.k === 'bin' && isV(c.a, first.v) && c.b.k === 'const' && (c.op === '==' || c.op === '!=')) { const to = (c.b.v === n) === (c.op === '==') ? y.t : y.f, z = body.blocks.get(to); if (z && !z.stmts.length && z.end.k === 'if' && isV(unsoft(z.end.c).a ?? null, first.v)) { x = z; continue; } return to; } return null; } return null; };
      const all = [...targets.map((t, i) => go(nums[i].n)), go(init.e.r.v)];
      let uses = 0; for (const [o, k] of body.places()) visit(o[k], x => { if (isV(x, first.v)) uses++; });
      if (all.every(x => x !== null) && follows(body, fallback, tail.id)) { targets.forEach((t, i) => { t.to = all[i]; }); fallback = all[all.length - 1]; b.stmts.splice(b.stmts.indexOf(init), 1); }
    }
    const by = new Map();
    for (const t of targets) if (t.to !== fallback) (by.get(t.to) ?? by.set(t.to, []).get(t.to)).push(t.v);
    b.end = { k: 'switch', e: V(v), strings: true, cases: [...by].map(([to, x]) => ({ to, v: x })), def: fallback };
    if (v.kind === 'local' && !v.hint) v.kind = 'tmp';
    body.prune();
  }

  // ---------------------------------------------------------------------------------------------- expressions
  /** Before types are known: string building, null checks of the Kotlin compiler. */
  idioms(body, e) {
    if (e.k !== 'call') {
      if (e.k === 'bin' && (e.op === '==' || e.op === '!=') && e.b.k === 'const') { const s = unsoft(e.a); if (s.k === 'idx' && s.a.k === 'field' && SWITCH_MAP.test(s.a.name) && call(s.i, null, 'ordinal')) { const hit = this.switchMap(s.a.own, s.a.name)?.get(e.b.v); if (hit) return { ...e, a: s.i, b: { ...s.i, obj: hit } }; } }
      return e;
    }
    if (e.own === 'kotlin/jvm/internal/Intrinsics') {
      if (/^check(NotNullParameter|ParameterIsNotNull)$/.test(e.name) && e.args[0]?.k === 'var' && e.args[1]?.k === 'const') { e.args[0].v.hint ??= String(e.args[1].v); this.kotlin = true; return C(0); }
      if (/^check(NotNullExpressionValue|ExpressionValueIsNotNull)$/.test(e.name) && !hasEffect(e.args[0])) { this.kotlin = true; return C(0); }
    }
    if (call(e, 'java/lang/StringBuilder', 'toString') || call(e, 'java/lang/StringBuffer', 'toString')) {
      const parts = []; let x = e.obj;
      while (call(x, e.own, 'append') && x.args.length === 1) { const t = parseDesc(x.desc).params[0]; if (t === '[C') return e; parts.unshift({ e: x.args[0], t }); x = x.obj; }
      if (x?.k !== 'new' || x.own !== e.own || !parts.length) return e;
      const d = parseDesc(x.desc).params;
      if (d.length && d[0] === STRING && (x.args[0].k === 'const' && typeof x.args[0].v === 'string' || call(x.args[0], 'java/lang/String', 'valueOf') || x.args[0].k === 'concat')) parts.unshift({ e: x.args[0], t: STRING }); else if (d.length && d[0] !== 'I') return e;
      return body.concat(parts);
    }
    return e;
  }
  /** `a = new int[2]; a[0] = 1; a[1] = 2` → `a = { 1, 2 }`, and appends to a builder nobody named into one chain. */
  gather(body, list, i, uses) {
    const { l, r } = list[i].e;
    if (l.k !== 'var') return false;
    const v = l.v, take = n => { uses.set(v, (uses.get(v) ?? 0) - n); list.splice(i + 1, n); return true; };
    if (r.k === 'newarr' && !r.init && r.dims.length === 1 && r.dims[0].k === 'const' && r.dims[0].v > 0) {
      const n = r.dims[0].v, next = list[i + 1]?.s === 'expr' ? list[i + 1].e : null;
      if (next?.k === 'fill' && isV(next.a, v)) { const init = filled(next, r.t.slice(1)); if (!init || init.length !== n) return false; list[i].e = { ...list[i].e, r: { ...r, init } }; return take(1); }
      const vals = []; let j = i + 1;
      for (; j < list.length; j++) { const e = list[j].s === 'expr' ? list[j].e : null; if (e?.k !== 'assign' || e.l.k !== 'idx' || !isV(e.l.a, v) || e.l.i.k !== 'const' || e.l.i.v < vals.length || e.l.i.v >= n) break; let own = false; visit(e.r, x => { if (isV(x, v)) own = true; }); if (own) break; while (vals.length < e.l.i.v) vals.push(null); vals.push(e.r); }
      const got = j - i - 1, after = list[j]?.s === 'expr' && list[j].e.k === 'assign' && list[j].e.l.k === 'var' && list[j].e.l.v.kind !== 'local';
      if (!got || (got < n && (after || got * 2 < n)) || n > 20000) return false;
      while (vals.length < n) vals.push(null);
      const t = r.t.slice(1), none = isRef(t) ? NULL : t === 'J' ? C(0n, 'J') : t === 'F' || t === 'D' ? C(0, t) : C(0);
      list[i].e = { ...list[i].e, r: { ...r, init: vals.map(x => x ?? none) } };
      return take(got);
    }
    if (v.hint || v.kind === 'arg') return false;
    const root = x => { while (call(x, null, 'append')) x = x.obj; return x; }, start = root(r);
    if (start?.k !== 'new' || !/^java\/lang\/String(Builder|Buffer)$/.test(start.own)) return false;
    const n = list[i + 1]?.s === 'expr' ? list[i + 1].e : null;
    if (!call(n, start.own, 'append') || !isV(root(n), v)) return false;
    let own = 0; visit(n, x => { if (isV(x, v)) own++; });
    if (own !== 1) return false;
    const put = x => (isV(x, v) ? r : { ...x, obj: put(x.obj) });
    list[i].e = { ...list[i].e, r: put(n) };
    return take(1);
  }
  /** Would moving v into this place put a computation inside a lambda or an anonymous class? */
  captures([o, k], v) {
    let hit = false;
    visit(o[k], e => {
      if (e.k === 'indy' && e.args.some(a => isV(unsoft(a), v))) { const h = e.site.boot?.args?.[1]?.v; if (this.isLambda(h)) hit = true; }
      if (e.k === 'new' && (D8_LAMBDA.test(e.own) || this.anonymous(e.own)) && e.args.some(a => isV(unsoft(a), v))) hit = true;
    });
    return hit;
  }
  isLambda(h) { const m = h?.own && this.world.get(h.own)?.methods.find(x => x.name === h.name && x.desc === h.desc); return !!m && (!!(m.flags & SYNTHETIC) || /^lambda\$/.test(m.name)) && !ACCESS.test(m.name); }
  /** Types are known: give locals the generic type of what they hold. */
  simplify(body, e) {
    if (!body.typed) {
      body.typed = true;
      const defs = new Map();
      for (const [o, k] of body.places()) visit(o[k], x => { if (x.k === 'assign' && x.l.k === 'var') (defs.get(x.l.v) ?? defs.set(x.l.v, []).get(x.l.v)).push(x.r); });
      for (let round = 0; round < 4; round++) {
        let changed = false;
        for (const [v, rs] of defs) {
          if (v.sig || v.kind === 'arg' || !isRef(v.t) || v.t === OBJECT && !rs.length) continue;
          const real = rs.filter(r => !isC(r, null)), types = real.map(r => this.type(body, r));
          if (!types.length || types.some(t => !t)) continue;
          const s = sigText(types[0]);
          if (types.some(t => sigText(t) !== s) || [...varsOf(types[0])].some(n => !body.scope.has(n))) continue;
          const t = this.world.erase(types[0], body.scope);
          if (t !== v.t && !(this.fits(t, v.t) && !v.fixed)) continue;
          if (s === v.t && t === v.t) continue;
          v.sig = s; v.t = t; changed = true;
        }
        if (!changed) break;
      }
    }
    return e;
  }

  // ---------------------------------------------------------------------------------------------- generic types
  /** Generic type of an expression, or null when it is not certain. */
  type(body, e) {
    const w = this.world;
    switch (e?.k) {
      case 'var': { if (e.v.sig) return typeSig(e.v.sig); return e.v.kind === 'exc' || e.v.t ? w.exact(e.v.t) : null; }
      case 'const': { if (e.t === STRING) return plain('java/lang/String'); if (e.t !== 'class') return null; const t = e.v.length === 1 ? plain(`java/lang/${{ Z: 'Boolean', B: 'Byte', C: 'Character', S: 'Short', I: 'Integer', J: 'Long', F: 'Float', D: 'Double', V: 'Void' }[e.v]}`) : typeSig(e.v); return { k: 'cls', n: 'java/lang/Class', args: [{ w: null, t }], outer: null }; }
      case 'anon': return e.sig ? typeSig(e.sig) : w.exact(`L${e.base};`);
      case 'concat': return plain('java/lang/String');
      case 'this': { const n = e.of ?? body.cls.name, ps = w.typeParams(n); return { k: 'cls', n, args: ps.map(p => ({ w: null, t: { k: 'var', n: p.n } })), outer: null }; }
      case 'field': {
        const d = w.fieldDecl(e.own, e.name, e.t);
        if (!d?.f.sig) return w.exact(e.t);
        const t = typeSig(d.f.sig);
        return t && (d.f.flags & STATIC || !varsOf(t).size ? t : e.obj ? subst(t, w.receiver(this.type(body, e.obj), d.own)) : null);
      }
      case 'call': {
        if (e.name === 'getClass' && !e.args.length && e.obj) { const t = body.typeOf(e.obj); return { k: 'cls', n: 'java/lang/Class', args: [{ w: '+', t: isRef(t) && t[0] === 'L' ? plain(t.slice(1, -1)) : plain('java/lang/Object') }], outer: null }; }
        const d = w.method(e.own, e.name, e.desc);
        if (!d) return null;
        if (!d.m.sig) return w.exact(e.t);
        let s; try { s = parseSig(d.m.sig); } catch (x) { if (x instanceof RangeError) return null; throw x; }
        const map = d.m.flags & STATIC || !e.obj ? new Map() : w.receiver(this.type(body, e.obj), d.own), free = new Set(s.params.map(p => p.n));
        for (const n of free) map.delete(n);
        if (free.size && s.types.length === e.args.length) s.types.forEach((t, i) => { if (varsOf(t).size) w.unify(t, this.type(body, e.args[i]), map, free); });
        return subst(s.ret, map);
      }
      case 'new': return w.exact(`L${e.own};`);
      case 'newarr': return w.exact(e.t);
      case 'cast': return e.sig ? typeSig(e.sig) : w.exact(e.t);
      case 'idx': { const a = this.type(body, e.a); return a?.k === 'arr' ? a.e : null; }
      case 'assign': return this.type(body, e.l);
      case 'cond': { const a = isC(e.a, null) ? null : this.type(body, e.a), b = isC(e.b, null) ? null : this.type(body, e.b); if (isC(e.a, null)) return b; if (isC(e.b, null)) return a; return a && b && sigText(a) === sigText(b) ? a : null; }
      default: return null;
    }
  }
  generic(body, e) { const t = this.type(body, e); return t && sigText(t); }
  element(body, e) { const t = this.type(body, e); if (t?.k === 'arr') return t.e; const it = t && this.world.as(t, 'java/lang/Iterable'); return it?.args.length === 1 ? (it.args[0].w === '*' ? plain('java/lang/Object') : bound(it.args[0])) : null; }
  elementOf(body, e) { const t = this.element(body, e); return t && this.world.erase(t, body.scope); }
  elementSig(body, e) { const t = this.element(body, e); return t && [...varsOf(t)].every(n => body.scope.has(n)) ? sigText(t) : null; }

  // ---------------------------------------------------------------------------------------------- lambdas and classes in place
  expand(body, e) {
    switch (e.k) {
      case 'field': {
        const own = e.obj?.k === 'this' && (!e.obj.of || e.obj.of === e.own);
        if (own) for (let b = body; b; b = b.parent) if (b.cls.name === e.own && b.captured?.has(e.name)) return b.captured.get(e.name);
        if (e.obj?.k === 'this' && /^this\$\d+$/.test(e.name) && this.shift(e.own) === 1) return { k: 'this', of: e.t.slice(1, -1) };
        if (!e.obj && e.name === '$VALUES') { const c = this.world.get(e.own); if (c && this.isEnum(c)) return { k: 'call', how: 'static', own: e.own, name: 'values', desc: `()${e.t}`, obj: null, args: [], t: e.t }; }
        return e;
      }
      case 'cast': return this.cast(body, e);
      case 'indy': return this.lambda(body, e);
      case 'new': return this.create(body, this.formal(body, this.opened(e)));
      case 'ctorcall': { e = this.opened(e); e = this.formal(body, e); const n = this.shift(e.own); return n ? { ...e, args: e.args.slice(n), shown: n } : e; }
      case 'call': return e.how === 'static' && ACCESS.test(e.name) ? this.access(body, e) : this.formal(body, e);
      case 'assign': { if (e.r.inst && e.l.k === 'var' && !e.l.v.sig && e.l.v.t === e.r.t) e.l.v.sig = sigText(e.r.inst); const t = this.type(body, e.l), r = t ? this.conform(body, e.r, t) : e.r; return r === e.r ? e : { ...e, r }; }
      default: return e;
    }
  }
  /** A cast where the generic types do not agree. The class file has no trace of the one the author wrote. */
  conform(body, e, t) {
    if (e.k === 'cond') { const a = this.conform(body, e.a, t), b = this.conform(body, e.b, t); return a === e.a && b === e.b ? e : { ...e, a, b }; }
    if (e.k === 'lambda' || e.k === 'mref') { if (!e.sig) e.sig = sigText(t); return e; }
    if (t.k === 'var' && e.k === 'cast' && !e.sig && e.t !== OBJECT && e.t === this.world.erase(t, body.scope) && body.scope.has(t.n)) return { ...e, sig: sigText(t) };
    if ((e.k === 'const' && e.t !== 'class') || (t.k === 'cls' && !t.args.length)) return e;
    if (this.world.conforms(this.type(body, e), t, body.scope) !== false) return e;
    const free = t.k === 'var' || (t.k === 'arr' && varsOf(t).size > 0);
    if (free && [...varsOf(t)].some(n => !body.scope.has(n))) return e;
    return { k: 'cast', a: e, t: this.world.erase(t, body.scope), ...(free ? { sig: sigText(t) } : { raw: true }) };
  }
  formal(body, e) {
    if (!e.args.length) return e;
    const w = this.world, d = e.k === 'call' ? w.method(e.own, e.name, e.desc) : w.get(e.own) && w.method(e.own, '<init>', e.desc);
    if (!d?.m.sig || !d.m.sig.includes('(')) return e;
    let s; try { s = parseSig(d.m.sig); } catch (x) { if (x instanceof RangeError) return e; throw x; }
    const skip = e.args.length - s.types.length, params = e.k === 'new' ? w.typeParams(e.own) : [];
    if (skip < 0) return e;
    const map = e.k === 'ctorcall' ? (e.sup ? w.receiver(this.type(body, { k: 'this' }), e.own) : new Map([...body.scope].map(([n]) => [n, { k: 'var', n }]))) : e.k === 'new' || d.m.flags & STATIC || !e.obj ? new Map() : w.receiver(this.type(body, e.obj), d.own), free = new Set([...s.params, ...params].map(p => p.n));
    for (const n of free) map.delete(n);
    s.types.forEach((t, i) => { if (varsOf(t).size) w.unify(t, this.type(body, e.args[i + skip]), map, free); });
    let args = null, bare = false;
    s.types.forEach((t, i) => {
      const a = e.args[i + skip], open = [...varsOf(t)].some(n => free.has(n)), f = subst(t, map);
      if (a.k === 'lambda' || a.k === 'mref') { // Of a generic class only the raw name is in the file, and Function<Entry, String> does not fit where the compiler
        // knows Function<Entry<K, V>, String>. It knows no more than this decompiler when the rest is plain variables.
        const plain = () => { const rest = [e.k === 'call' && !(d.m.flags & STATIC) ? e.obj : null, ...e.args].filter(x => x && x !== a && x.k !== 'const'); return rest.length && rest.every(x => x.k === 'var' && !x.v.sig); };
        if (this.open(a, f, free, map) && (!a.inst.raw || plain())) { a.sig = sigText(a.inst); a.force = true; } else if (f) this.conform(body, a, f); return; }
      if (!f) return;
      if (open) { if (params.length && [...varsOf(t)].some(n => map.get(n)?.w !== undefined || !map.has(n)) || w.conforms(this.type(body, a), f, body.scope) === false) bare = true; return; }
      const x = this.conform(body, a, f); if (x !== a) { args ??= e.args.slice(); args[i + skip] = x; }
    });
    return args || (bare && params.length) ? { ...e, ...(args ? { args } : {}), ...(bare && params.length ? { bare } : {}) } : e;
  }
  /** A private constructor used by a neighbour got an extra parameter from old compilers, always null. */
  opened(e) {
    const c = this.world.get(e.own), m = c?.methods.find(x => x.name === '<init>' && x.desc === e.desc), ps = m && m.flags & SYNTHETIC ? parseDesc(e.desc).params : [];
    if (!/\$\d+;$/.test(ps[ps.length - 1] ?? '') || !e.args.length || !isC(unsoft(e.args[e.args.length - 1]), null)) return e;
    this.hidden.add(id(c, m));
    return { ...e, desc: `(${ps.slice(0, -1).join('')})V`, args: e.args.slice(0, -1) };
  }
  /** `Objects.requireNonNull(x)` in front of `x::method` or `x.new Inner()` belongs to that expression. */
  nullCheck(list, i, holder) {
    const e = list[i]?.s === 'expr' ? list[i].e : null, x = call(e, 'java/util/Objects', 'requireNonNull') && e.args.length === 1 ? e.args[0] : call(e, null, 'getClass') && !e.args.length ? e.obj : null, h = x && holder(i + 1);
    if (!h || !simple(x) && x.k !== 'field') return false;
    const k = key(x); let hit = false;
    visit(h[0][h[1]], y => { if (y.k === 'indy' && y.args.length && key(y.args[0]) === k && !this.isLambda(y.site.boot?.args?.[1]?.v) || y.k === 'new' && this.shift(y.own) === 1 && key(y.args[0]) === k) hit = true; });
    return hit;
  }
  /** Casts that say nothing new go. */
  cast(body, e) {
    if (!isRef(e.t) || e.soft) return e;
    let a = e.a;
    if (e.sig) return this.generic(body, a) === e.sig ? a : e;
    if (a.k === 'cast' && a.t === OBJECT && !a.sig) { const have = body.typeOf(a.a); if (this.fits(have, e.t) || this.fits(e.t, have) || this.loose(have, e.t)) a = a.a; }
    if (a.k === 'const') return { ...e, a };
    const have = body.typeOf(a);
    if (have !== OBJECT && this.fits(have, e.t) === true) return a;
    const g = this.type(body, a);
    if (g && this.fits(this.world.erase(g, body.scope), e.t) === true) return a;
    return a === e.a ? e : { ...e, a };
  }
  /** May Java cast from a to b directly? Between a class that can have subclasses and an interface it always may. */
  loose(a, b) { const x = a?.[0] === 'L' && this.world.info(a.slice(1, -1)), y = b?.[0] === 'L' && this.world.info(b.slice(1, -1)); return !!x && !!y && ((x.flags & INTERFACE && !(y.flags & 0x10)) || (y.flags & INTERFACE && !(x.flags & 0x10))) !== 0 && !!((x.flags | y.flags) & INTERFACE); }

  lambda(body, e) {
    const { site, args } = e, boot = site.boot?.method;
    if (boot?.own !== 'java/lang/invoke/LambdaMetafactory') throw new Unsupported(`invokedynamic with ${boot ? `${boot.own.replace(/\//g, '.')}.${boot.name}` : 'an unknown bootstrap method'}`);
    const more = site.boot.args, h = more[1].v, flags = boot.name === 'altMetafactory' ? more[3]?.v ?? 0 : 0, extra = { t: e.t, sam: site.name, inst: this.instance(e.t, site.name, more[2]?.v), ...(flags & 1 ? { serial: true } : {}) };
    if (this.isLambda(h)) {
      const c = this.world.get(h.own), m = c.methods.find(x => x.name === h.name && x.desc === h.desc), given = args.slice();
      const self = m.flags & STATIC ? null : given.shift();
      return { ...this.inlineLambda(body, c, m, given, self), ...extra };
    }
    const kind = h.kind;
    if (h.name === '<init>') return { k: 'mref', own: h.own, name: 'new', obj: null, ...extra };
    return { k: 'mref', own: h.own, name: h.name, desc: h.desc, obj: kind !== 6 && args.length ? args[0] : null, ...extra };
  }
  /** The interface with the types this lambda was compiled for: Function and (Box)String → Function<Box, String>. */
  instance(t, name, desc) {
    if (!desc || t[0] !== 'L') return null;
    const n = t.slice(1, -1), w = this.world, ps = w.typeParams(n), sam = w.sam(n), at = sam?.indexOf('('), d = parseDesc(desc);
    if (!ps.length || !sam || sam.slice(0, at) !== name) return null;
    const m = w.method(n, name, sam.slice(at)); let s; try { s = m?.m.sig && m.own === n ? parseSig(m.m.sig) : null; } catch (e) { if (!(e instanceof RangeError)) throw e; }
    if (!s || s.types.length !== d.params.length) return null;
    const map = new Map(), take = (g, x) => { if (g.k === 'var' && x !== 'V' && !map.has(g.n)) map.set(g.n, typeSig(x.length === 1 ? `Ljava/lang/${BOX[x]};` : x)); };
    s.types.forEach((g, i) => take(g, d.params[i])); take(s.ret, d.ret);
    return ps.every(p => map.has(p.n)) ? { k: 'cls', n, args: ps.map(p => ({ w: null, t: map.get(p.n) })), outer: null, raw: [...map.values()].some(x => x && w.typeParams(x.k === 'arr' ? x.e.n ?? '' : x.n).length > 0) } : null;
  }
  /** Can the compiler work out the parameters of a lambda in a place of type f? */
  open(a, f, free, map) {
    if (!a.inst || (a.k === 'lambda' && a.params.every(p => p.t === OBJECT))) return false;
    if (!f || f.k !== 'cls' || f.n !== a.inst.n) return !f;
    const sam = this.world.sam(f.n), at = sam.indexOf('('), used = parseSig(this.world.method(f.n, sam.slice(0, at), sam.slice(at)).m.sig).types.flatMap(t => [...varsOf(t)]);
    return this.world.typeParams(f.n).some((p, i) => used.includes(p.n) && (!f.args[i] || (f.args[i].t && [...varsOf(f.args[i].t)].some(n => free.has(n) && !map.has(n)))));
  }
  /** The body of a lambda method with the captured values in place. */
  inlineLambda(body, c, m, given, self) {
    const r = this.body(c, m, { parent: body, given: given.map(unsoft) });
    if (!r.list) throw new Unsupported('a lambda without code');
    const map = new Map(), copies = [];
    given.forEach((a, i) => { a = unsoft(a); const p = r.b.params[i]; if (simple(a) && changes(r.list, p)) { p.kind = 'local'; copies.push({ s: 'decl', v: p, e: a }); return; } if (!simple(a)) throw new Unsupported('a lambda that captures a computation'); map.set(r.b.params[i], a); });
    if (self) self = unsoft(self);
    this.place1(r.list, map, self && !(self.k === 'this' && !self.of) ? self : null);
    r.list.unshift(...copies);
    this.hidden.add(id(c, m));
    return { k: 'lambda', params: r.b.params.slice(given.length), body: r.list, ret: r.b.ret };
  }
  /** Puts values in the place of parameters, and self in the place of `this`. */
  place1(list, map, self) {
    if (!map.size && !self) return;
    for (const p of map.keys()) if (changes(list, p)) throw new Unsupported('a captured value that changes');
    mapList(list, x => (x.k === 'var' && map.has(x.v) ? map.get(x.v) : self && x.k === 'this' && !x.of ? self : x));
  }
  /** `new` of a class that was written at that place. */
  create(body, e) {
    if (this.looking) return e;
    if (D8_LAMBDA.test(e.own)) { const x = this.d8Lambda(body, e); if (x) return x; }
    if (this.anonymous(e.own)) {
      const c = this.world.get(e.own);
      if (this.active.has(e.own) || this.top(e.own) !== this.topName && this.topName) { this.named.add(e.own); this.again = true; return e; }
      const x = this.anon(body, e, c);
      if (x) return x;
      this.named.add(e.own); this.again = true;
      return e;
    }
    const n = this.shift(e.own);
    if (n === 1) return { ...e, outer: e.args[0], args: e.args.slice(1), shown: 1 };
    return e;
  }
  anon(body, e, c) {
    this.active.add(c.name);
    try {
      const m = c.methods.find(x => x.name === '<init>' && x.desc === e.desc), r = m && this.try(c, m, { parent: body });
      if (!r?.list) return null;
      const args = e.args.map(unsoft), captured = new Map(), map = new Map(), rest = [], outer = x => (x.k === 'this' && !x.of ? { k: 'this', of: body.cls.name } : x);
      r.b.params.forEach((p, i) => map.set(p, outer(args[i])));
      let sup = null;
      for (const s of r.list) {
        const x = s.s === 'expr' ? s.e : null;
        if (x?.k === 'assign' && x.l.k === 'field' && x.l.obj?.k === 'this' && x.r.k === 'var' && map.has(x.r.v) && c.fields.some(f => f.name === x.l.name && (f.flags & SYNTHETIC || /^(val|this)\$/.test(f.name)))) { const a = map.get(x.r.v); if (!simple(a)) return null; captured.set(x.l.name, a); continue; }
        if (x?.k === 'ctorcall' && !sup) { sup = x; continue; }
        rest.push(s);
      }
      if (!sup) return null;
      const base = c.ifs.length ? c.ifs[0] : c.sup;
      if (c.ifs.length > 1 || (c.ifs.length && c.sup !== 'java/lang/Object')) return null;
      const used = new Map(), count = l => visitList(l, x => { if (x.k === 'var' && map.has(x.v)) used.set(x.v, (used.get(x.v) ?? 0) + 1); });
      count([{ s: 'expr', e: sup }]);
      const first = [...used].every(([, n]) => n === 1); count(rest);
      for (const [v] of used) if (!simple(map.get(v)) && (!first || used.get(v) !== 1 || rest.length)) return null;
      const put = x => (x.k === 'var' && map.has(x.v) ? map.get(x.v) : x);
      const superArgs = sup.args.map(a => mapE(a, put));
      mapList(rest, put);
      mapList(rest, x => (x.k === 'field' && x.obj?.k === 'this' && !x.obj.of && captured.has(x.name) ? captured.get(x.name) : x));
      const unit = this.unit(c, { captured, parent: body, init: rest });
      let sig = null; if (c.sig) { const all = parseSig(c.sig).supers, s = all[c.ifs.length ? 1 : 0]; if (s && s.args.length && [...varsOf(s)].every(n => body.scope.has(n))) sig = sigText(s); }
      return { k: 'anon', own: c.name, t: e.t ?? `L${c.name};`, base, sig, args: superArgs, outer: sup.outer ?? null, unit, raw: e.args };
    } finally { this.active.delete(c.name); }
  }
  /** Android builds turn each lambda into a class of its own. */
  d8Lambda(body, e) {
    const c = this.world.get(e.own);
    if (!c || c.ifs.length !== 1) return null;
    const ctor = c.methods.find(m => m.name === '<init>' && m.desc === e.desc), run = c.methods.filter(m => m.name !== '<init>' && m.name !== '<clinit>' && !(m.flags & (STATIC | BRIDGE)));
    if (!ctor || run.length !== 1) return null;
    const r = this.try(c, ctor);
    if (!r.list) return null;
    const captured = new Map(), args = e.args.map(unsoft), index = new Map(r.b.params.map((p, i) => [p, i]));
    for (const s of r.list) { const x = s.s === 'expr' ? s.e : null; if (x?.k === 'ctorcall') continue; if (x?.k !== 'assign' || x.l.k !== 'field' || x.l.obj?.k !== 'this' || unsoft(x.r).k !== 'var') return null; const a = args[index.get(unsoft(x.r).v)]; if (!a || !simple(a)) return null; captured.set(x.l.name, a.k === 'this' && !a.of ? { k: 'this', of: body.cls.name, here: true } : a); }
    const f = this.body(c, run[0], { parent: body, captured }), extra = { t: `L${c.ifs[0]};`, sam: run[0].name }, plainThis = l => { mapList(l, x => (x.k === 'this' && x.here ? { k: 'this' } : x)); return l; };
    const s = f.list.length === 1 && (f.list[0].s === 'ret' || f.list[0].s === 'expr') ? f.list[0] : null, x = s?.e && unsoft(s.e);
    if (x?.k === 'call' && this.isLambda(x)) {
      const target = this.world.get(x.own), m = target.methods.find(y => y.name === x.name && y.desc === x.desc), t = this.body(target, m, { parent: body }), params = f.b.params.slice(), map = new Map();
      if (t.list && (t.b.ret !== 'V') === (s.s === 'ret') && x.args.every((a, i) => { a = unsoft(a); const p = t.b.params[i], j = f.b.params.indexOf(a.v); if (a.k === 'var' && j >= 0) { params[j] = p; return true; } if (!simple(a)) return false; map.set(p, a.here ? { k: 'this' } : a); return true; })) {
        let self = x.obj && unsoft(x.obj);
        if (!self || simple(self)) {
          if (self?.k === 'this' && (self.here || self.of === body.cls.name)) self = null;
          const copies = []; for (const [p, x] of map) if (changes(t.list, p)) { map.delete(p); p.kind = 'local'; copies.push({ s: 'decl', v: p, e: x }); }
          this.place1(t.list, map, self); t.list.unshift(...copies); this.hidden.add(id(target, m));
          return { k: 'lambda', params, body: t.list, ret: t.b.ret, ...extra, inst: this.instance(extra.t, extra.sam, `(${params.map(p => p.t).join('')})${t.b.ret}`) };
        }
      }
    }
    return { k: 'lambda', params: f.b.params, body: plainThis(f.list), ret: f.b.ret, ...extra };
  }
  /** access$000(x) → what that method does. */
  access(body, e) {
    const c = this.world.get(e.own), m = c?.methods.find(x => x.name === e.name && x.desc === e.desc);
    if (!m || !(m.flags & SYNTHETIC)) return e;
    const k = id(c, m); let t = this.templates.get(k);
    if (t === undefined) {
      this.templates.set(k, null); t = null;
      const r = this.try(c, m), l = r.list;
      const one = s => (s?.s === 'expr' || s?.s === 'ret' ? s.e : null);
      if (l?.length === 1 && one(l[0])) t = { params: r.b.params, e: one(l[0]) };
      else if (l?.length === 2 && l[1].s === 'ret' && l[1].e && one(l[0])?.k === 'assign' && key(one(l[0]).r) === key(l[1].e)) t = { params: r.b.params, e: one(l[0]) };
      this.templates.set(k, t);
    }
    if (t) {
      const order = []; visit(t.e, x => { if (x.k === 'var') order.push(x.v); });
      const args = new Map(t.params.map((p, i) => [p, e.args[i]])), known = order.every(v => args.has(v));
      if (known && (e.args.every(a => simple(unsoft(a))) || (order.length === t.params.length && order.every((v, i) => v === t.params[i])))) { this.hidden.add(k); return compound(mapE(t.e, x => (x.k === 'var' ? args.get(x.v) : x))); }
    }
    this.needed.add(k);
    return e;
  }

  // ---------------------------------------------------------------------------------------------- classes
  /** Everything of one class that is printed: { c, fields, methods, inner, … }. */
  unit(c, { captured = null, parent = null, init = null } = {}) {
    const u = { bodies() { return [...this.methods.flatMap(x => (x.list ? [x.list] : [])), this.init, ...this.fields.flatMap(x => (x.init ? [[x.init]] : []))]; }, c, name: c.name, place: this.place(c.name), captured, inner: [], fields: [], methods: [], statics: [], init: [], consts: null, order: new Map() };
    const n = this.shift(c.name), opts = { captured, parent }, isEnum = n === 2 && this.isEnum(c);
    if (isEnum) u.consts = this.constants(c).map(x => ({ ...x }));
    const record = c.record && c.sup === 'java/lang/Record' ? c.record : null;
    u.record = record;
    for (const m of c.methods) {
      if (m.flags & BRIDGE || isEnum && (m.name === '$values' || (m.name === 'values' && m.desc.startsWith('()')) || (m.name === 'valueOf' && m.desc.startsWith('(Ljava/lang/String;)')))) continue;
      if (captured && m.name === '<init>') continue;
      if (record && /^(toString|hashCode|equals)$/.test(m.name) && m.code()?.insns.some(x => x.op === 'invokedynamic' && x.a.boot.method.own === 'java/lang/runtime/ObjectMethods')) continue;
      const x = { m, ...this.try(c, m, opts) };
      if (x.list && m.name === '<init>' && n) this.innerCtor(c, x, n);
      u.methods.push(x);
    }
    this.initialisers(u, init);
    for (const f of c.fields) {
      if (u.consts?.some(x => x.field === f.name) || f.name === '$VALUES' && isEnum || f.name === '$assertionsDisabled' && u.noAssert || captured?.has(f.name) || (n === 1 && /^this\$\d+$/.test(f.name) && f.flags & SYNTHETIC) || SWITCH_MAP.test(f.name) || record?.some(r => r.name === f.name)) continue;
      u.fields.push({ f, init: u.order.get(f.name + f.desc) ?? null });
    }
    // DEX sorts fields by name; the order in which they get their values is the order of the source.
    const at = x => u.order.get(x.f.name + x.f.desc)?.n;
    const sorted = u.fields.filter(x => at(x) !== undefined).sort((a, b) => at(a) - at(b)); let k = 0;
    u.fields = u.fields.map(x => (at(x) !== undefined ? sorted[k++] : x));
    if (record) this.compact(u, record);
    return u;
  }
  /** Constructor of an inner class or an enum: the parameters of the compiler go. */
  innerCtor(c, x, n) {
    const hidden = x.b.params.slice(0, n), outer = this.place(c.name).outer;
    if (n === 1) {
      const p = hidden[0], f = s => s.s === 'expr' && s.e.k === 'assign' && s.e.l.k === 'field' && /^this\$\d+$/.test(s.e.l.name) && isV(s.e.r, p);
      x.list = x.list.filter(s => !f(s) && !(s.s === 'expr' && s.e.k === 'assign' && s.e.l.k === 'this' && isV(s.e.r, p)));
      mapList(x.list, e => (isV(e, p) ? { k: 'this', of: outer } : e));
    }
    x.shown = n;
  }
  /** Values that constructors and the class initialiser give to fields right away go to the field. */
  initialisers(u, init) {
    const { c } = u, own = (e, isStatic) => e?.k === 'assign' && e.l.k === 'field' && e.l.own === c.name && (isStatic ? !e.l.obj : e.l.obj?.k === 'this' && !e.l.obj.of) && c.fields.find(f => f.name === e.l.name && f.desc === e.l.t);
    const local = e => { let hit = false; visit(e, x => { if (x.k === 'var' && !declaredIn(e, x.v)) hit = true; }); return hit; };
    let n = 0; const give = (f, e) => { u.order.set(f.name + f.desc, { s: 'expr', e, n: n++ }); };
    const st = u.methods.find(x => x.m.name === '<clinit>');
    if (st?.list) {
      let l = st.list;
      if (u.consts) { // the constants themselves
        const vals = new Set(u.consts.map(x => x.field));
        l = l.filter(s => { const e = s.s === 'expr' ? s.e : s.s === 'decl' ? { k: 'assign', l: V(s.v), r: s.e } : null; if (e?.k !== 'assign') return true; let r = e.r; while (r?.k === 'assign') r = r.r; if (e.l.k === 'field' && e.l.own === c.name && (vals.has(e.l.name) || e.l.name === '$VALUES') || e.l.k === 'call' && e.l.name === 'values') { const x = u.consts.find(y => y.field === e.l.name); if (x && (r.k === 'new' || r.k === 'anon')) x.value = r; return false; } if (s.s === 'decl' && (r?.k === 'new' || r?.k === 'anon') && r.own && (r.own === c.name || this.world.get(r.own)?.sup === c.name) && u.consts.some(y => key(y.value) === key(r) || y.constant === (r.raw ?? r.args)[0]?.v)) { const x = u.consts.find(y => y.constant === (r.raw ?? r.args)[0]?.v); if (x) x.value = r; return false; } return true; });
      }
      let i = 0;
      for (; i < l.length; i++) {
        const e = l[i].s === 'expr' ? l[i].e : null, f = own(e, true);
        if (!f || u.order.has(f.name + f.desc) || local(e.r)) break;
        if (f.name === '$assertionsDisabled') { u.noAssert = true; continue; }
        if (c.flags & INTERFACE || !(f.value && !isC(e.r))) give(f, e.r); else break;
      }
      st.list = l.slice(i);
      if (!st.list.length) u.methods.splice(u.methods.indexOf(st), 1);
    }
    // instance fields: what every constructor that calls super(…) does first
    if (init) { let i = 0; for (; i < init.length; i++) { const e = init[i].s === 'expr' ? init[i].e : null, f = own(e, false); if (!f || u.order.has(f.name + f.desc) || local(e.r) && !u.captured) break; give(f, e.r); } u.init = init.slice(i); return; }
    const ctors = u.methods.filter(x => x.m.name === '<init>');
    if (!ctors.length || ctors.some(x => !x.list)) return;
    const main = ctors.filter(x => !x.list.some(s => s.s === 'expr' && s.e.k === 'ctorcall' && !s.e.sup)), at = x => x.list.findIndex(s => s.s === 'expr' && s.e.k === 'ctorcall');
    if (!main.length || main.some(x => at(x) !== 0) || u.record) return;
    for (;;) {
      const s = main[0].list[1], e = s?.s === 'expr' ? s.e : null, f = own(e, false);
      if (!f || u.order.has(f.name + f.desc) || local(e.r) || !main.every(x => x.list[1] && (x === main[0] || same([s], [x.list[1]])))) break;
      give(f, e.r);
      for (const x of main) x.list.splice(1, 1);
    }
  }
  /** A record writes its fields, constructor and getters in one line. */
  compact(u, record) {
    const c = u.c, desc = `(${record.map(r => r.desc).join('')})V`;
    u.methods = u.methods.filter(x => {
      if (!x.list) return true;
      if (x.m.name === '<init>' && x.m.desc === desc) { const l = x.list.filter(s => !(s.s === 'expr' && s.e.k === 'ctorcall')); return !(l.length === record.length && l.every((s, i) => s.s === 'expr' && s.e.k === 'assign' && s.e.l.k === 'field' && s.e.l.name === record[i].name && isV(s.e.r, x.b.params[i]))); }
      const r = record.find(y => y.name === x.m.name && x.m.desc === `()${y.desc}`);
      return !(r && !x.m.annotations.length && x.list.length === 1 && x.list[0].s === 'ret' && x.list[0].e?.k === 'field' && x.list[0].e.name === r.name && x.list[0].e.own === c.name);
    });
  }
  /** Is this a helper class of the compiler, whose content is already where it belongs? */
  helper(c) { return D8_LAMBDA.test(c.name) || (c.fields.length > 0 && c.fields.every(f => SWITCH_MAP.test(f.name)) && c.methods.every(m => m.name === '<clinit>' || m.name === '<init>')); }
  tree(name) {
    const c = this.world.get(name), u = this.unit(c);
    for (const n of this.children(name)) { const p = this.place(n), x = this.world.get(n); if (p.kind === 'anon' && !this.named.has(n) || this.helper(x)) continue; u.inner.push(this.tree(n)); }
    return u;
  }
  /** Classes written inside this one, in the order of the file. */
  children(name) {
    if (!this.kids) { this.kids = new Map(); for (const n of this.names ?? []) { const p = this.place(n); if (p.outer) (this.kids.get(p.outer) ?? this.kids.set(p.outer, []).get(p.outer)).push(n); } }
    return this.kids.get(name) ?? [];
  }

  /** Java source of a top-level class: { text, stats: { methods, failed }, failures }. */
  source(name, { only = null } = {}) {
    let u;
    for (let round = 0; ; round++) {
      this.topName = name; this.active = new Set(); this.hidden = new Set(); this.needed = new Set(); this.again = false; this.kotlin = false; this.templates.clear();
      u = this.tree(name);
      if (!this.again || round > 12) break;
    }
    const lost = this.children(name).length ? this.orphans(u) : [];
    for (const n of lost) this.named.add(n);
    if (lost.length) return this.source(name, { only });
    return print(this, u, { only });
  }
  /** Anonymous classes that no `new` in this file led to: they are printed under their own name, not dropped. */
  orphans(u) {
    const seen = new Set(), look = x => { const lists = [...x.bodies(), ...(x.consts ?? []).map(k => [{ s: 'expr', e: k.value }])]; for (const l of lists) visitList(l, e => { if (e.k === 'anon') { seen.add(e.own); look(e.unit); } }); for (const i of x.inner) look(i); };
    look(u);
    const out = [], go = n => { for (const k of this.children(n)) { const c = this.world.get(k); if (this.anonymous(k) && !seen.has(k) && !this.helper(c)) out.push(k); go(k); } };
    go(u.name);
    return out;
  }
}

function changes(list, v) { let hit = false; visitList(list, x => { if (['assign', 'compound', 'incdec'].includes(x.k) && isV(x.l, v)) hit = true; }); return hit; }
function equalsTest(c, v) {
  let yes = true;
  while (c.k === 'un' && c.op === '!') { yes = !yes; c = c.a; }
  if (c.k === 'bin' && (c.op === '==' || c.op === '!=') && c.b.k === 'const' && !c.b.v) { if (c.op === '==') yes = !yes; c = c.a; }
  return call(c, 'java/lang/String', 'equals') && isV(c.obj, v) && c.args[0].k === 'const' && typeof c.args[0].v === 'string' ? { text: c.args[0].v, yes } : null;
}
const follows = (body, from, to) => { for (let i = 0; i < 20; i++) { if (from === to) return true; const b = body.blocks.get(from); if (!b || b.stmts.length || b.end.k !== 'goto') return false; from = b.end.to; } return false; };
const leadsTo = (body, a, b) => follows(body, a, b) || follows(body, b, a);
/** Is v declared by a lambda or a class inside this expression? */
function declaredIn(e, v) { let hit = false; visit(e, x => { if (x.k === 'lambda') { if (x.params.includes(v)) hit = true; eachStmt(x.body, s => { if (declares(s, v)) hit = true; }); } if (x.k === 'anon') { for (const m of x.unit.methods) if (m.b?.params.includes(v)) hit = true; for (const l of x.unit.bodies()) eachStmt(l, s => { if (declares(s, v)) hit = true; }); } }); return hit; }
const declares = (s, v) => s.v === v || s.decl === v || s.res?.v === v || (s.s === 'try' && s.catches.some(c => c.v === v));
/** The table of fill-array-data as values of the element type. */
function filled(e, t) {
  const { data: d, width: w } = e, out = [];
  if (!isPrim(t) || { Z: 1, B: 1, S: 2, C: 2, I: 4, F: 4, J: 8, D: 8 }[t] !== w) return null;
  for (let p = 0; p + w <= d.length; p += w) out.push(t === 'F' ? C(d.readFloatLE(p), 'F') : t === 'D' ? C(d.readDoubleLE(p), 'D') : t === 'J' ? C(d.readBigInt64LE(p), 'J') : t === 'C' ? C(d.readUInt16LE(p), 'I') : C(w === 1 ? d.readInt8(p) : w === 2 ? d.readInt16LE(p) : d.readInt32LE(p)));
  return out;
}
const isPrim = t => t.length === 1;
