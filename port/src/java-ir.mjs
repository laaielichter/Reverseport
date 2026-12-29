// Expressions and statements of the Java decompiler: building, walking and comparing them, and what each one may do.
import { eachStmt } from './structure.mjs';

export const OBJECT = 'Ljava/lang/Object;', STRING = 'Ljava/lang/String;', THROWABLE = 'Ljava/lang/Throwable;', CLASS = 'Ljava/lang/Class;';
export const isRef = t => !!t && (t[0] === 'L' || t[0] === '[' || t === 'N');
export const isInt = t => t === 'I' || t === 'Z' || t === 'B' || t === 'S' || t === 'C';
export const isFloat = t => t === 'F' || t === 'D';
export const isWide = t => t === 'J' || t === 'D' || t === 'W';
export class Unsupported extends Error {}

// Children in evaluation order; a trailing * marks a list.
const KIDS = {
  field: ['obj'], call: ['obj', 'args*'], new: ['outer', 'args*'], ctorcall: ['outer', 'args*'], newarr: ['dims*', 'init*'], idx: ['a', 'i'], len: ['a'], bin: ['a', 'b'], un: ['a'], cast: ['a'], instof: ['a'],
  cond: ['c', 'a', 'b'], assign: ['l', 'r'], compound: ['l', 'r'], incdec: ['l'], cmp3: ['a', 'b'], indy: ['args*'], mref: ['obj'], fill: ['a'], monitor: ['a'], concat: ['parts*'], anon: ['args*'],
};
export const kidsOf = e => { const out = []; for (const key of KIDS[e.k] ?? []) { if (key.endsWith('*')) { for (const x of e[key.slice(0, -1)] ?? []) if (x) out.push(x); } else if (e[key]) out.push(e[key]); } return out; };
/** Statement lists inside an expression: a lambda has one, an anonymous class one per method. */
export const bodiesOf = e => (e.k === 'lambda' ? [e.body] : e.k === 'anon' ? e.unit.bodies() : []);

export function visit(e, fn) {
  if (!e) return;
  fn(e);
  for (const x of kidsOf(e)) visit(x, fn);
  for (const b of bodiesOf(e)) visitList(b, fn);
}
export function visitList(list, fn) { eachStmt(list, s => { for (const [o, k] of slots(s)) visit(o[k], fn); if (s.s === 'localclass') for (const b of s.unit.bodies()) visitList(b, fn); }); }
export function mapE(e, fn) {
  if (!e) return e;
  let out = e;
  for (const key of KIDS[e.k] ?? []) {
    if (key.endsWith('*')) {
      const k = key.slice(0, -1), old = e[k];
      if (!old) continue;
      let nu = null;
      for (let i = 0; i < old.length; i++) { const x = mapE(old[i], fn); if (x !== old[i]) { nu ??= old.slice(); nu[i] = x; } }
      if (nu) { if (out === e) out = { ...e }; out[k] = nu; }
    } else { const x = mapE(e[key], fn); if (x !== e[key]) { if (out === e) out = { ...e }; out[key] = x; } }
  }
  for (const b of bodiesOf(e)) mapList(b, fn);
  return fn(out);
}
export function mapList(list, fn) { eachStmt(list, s => { for (const [o, k] of slots(s)) o[k] = mapE(o[k], fn); if (s.s === 'localclass') for (const b of s.unit.bodies()) mapList(b, fn); }); return list; }
/** Expressions held directly by a statement, as [object, key]. */
export function slots(x) {
  switch (x.s) {
    case 'expr': case 'ret': case 'throw': case 'switch': case 'lock': case 'foreach': case 'decl': case 'yield': return x.e ? [[x, 'e']] : [];
    case 'if': case 'while': case 'do': return x.c ? [[x, 'c']] : [];
    case 'for': return [...(x.init ? [[x, 'init']] : []), ...(x.c ? [[x, 'c']] : []), ...(x.step ? [[x, 'step']] : [])];
    case 'assert': return [[x, 'e'], ...(x.m ? [[x, 'm']] : [])];
    case 'try': return x.res ? [[x.res, 'e']] : [];
    default: return [];
  }
}

export const C = (v, t = 'I') => ({ k: 'const', v, t });
export const NULL = C(null, 'N');
export const V = v => ({ k: 'var', v });
export const isC = (e, v) => e?.k === 'const' && (v === undefined || e.v === v);
export const isV = (e, v) => e?.k === 'var' && (v === undefined || e.v === v);
export const bin = (op, a, b, t) => ({ k: 'bin', op, a, b, t });
export const set = (l, r) => ({ s: 'expr', e: { k: 'assign', l, r } });
export const isZero = e => e?.k === 'const' && (e.v === 0 || e.v === null || e.v === 0n || e.v === false);
export const CMP = new Set(['==', '!=', '<', '>', '<=', '>=']);
export const NEG = { '==': '!=', '!=': '==', '<': '>=', '>=': '<', '>': '<=', '<=': '>' };
const easy = e => (e.k === 'un' && e.op === '!') || (e.k === 'bin' && CMP.has(e.op) && (e.op === '==' || e.op === '!=' || !e.fp));
const deep = e => easy(e) || (e.k === 'bin' && (e.op === '&&' || e.op === '||') && deep(e.a) && deep(e.b));
/** The opposite of a condition. `a < b` on floats only turns into `!(a < b)`, because of NaN. */
export function not(e) {
  if (e.k === 'const') return C(!e.v, 'Z');
  if (e.k === 'un' && e.op === '!') return e.a;
  if (e.k === 'bin' && easy(e)) return { ...e, op: NEG[e.op] };
  if (e.k === 'bin' && (e.op === '&&' || e.op === '||') && deep(e)) return { ...e, op: e.op === '&&' ? '||' : '&&', a: not(e.a), b: not(e.b) };
  return { k: 'un', op: '!', a: e, t: 'Z' };
}

const ids = new WeakMap(); let count = 0;
const idOf = o => { let n = ids.get(o); if (!n) ids.set(o, n = ++count); return n; };
/** Structural key: two expressions with the same key are the same text. name() may give variables a neutral name. */
export function key(e, name = v => `v${idOf(v)}`) {
  if (!e) return '-';
  const k = x => key(x, name), all = l => l.map(k).join();
  switch (e.k) {
    case 'const': return `#${e.t === 'class' ? 'c' : typeof e.v}:${String(e.v)}`;
    case 'var': return name(e.v);
    case 'this': return `this:${e.of ?? ''}`;
    case 'field': return `${e.obj ? k(e.obj) : e.own}.${e.name}`;
    case 'idx': return `${k(e.a)}[${k(e.i)}]`;
    case 'len': return `${k(e.a)}.length`;
    case 'bin': return `(${k(e.a)}${e.op}${k(e.b)})`;
    case 'un': return `${e.op}${k(e.a)}`;
    case 'cast': return `(${e.t})${k(e.a)}`;
    case 'call': return `${e.obj ? k(e.obj) : e.own}.${e.name}${e.desc}(${all(e.args)})`;
    case 'new': return `new ${e.own}${e.desc}(${all(e.args)})`;
    case 'cond': return `(${k(e.c)}?${k(e.a)}:${k(e.b)})`;
    case 'assign': return `(${k(e.l)}=${k(e.r)})`;
    case 'instof': return `(${k(e.a)}instanceof${e.of})`;
    case 'cmp3': return `cmp${e.nan}(${k(e.a)},${k(e.b)})`;
    case 'monitor': return `${e.how}(${k(e.a)})`;
    case 'newarr': return `new[]${e.t}(${all(e.dims)};${e.init ? all(e.init) : ''})`;
    default: return `?${idOf(e)}`;
  }
}

const IMPURE = new Set(['call', 'new', 'ctorcall', 'assign', 'compound', 'incdec', 'indy', 'fill', 'monitor', 'anon']);
/** What running an expression may do, so a value is only moved when nobody can tell. */
export function effects(e) {
  const r = { impure: false, reads: false, throws: false, vars: new Set(), writes: new Set() };
  visit(e, x => {
    if (IMPURE.has(x.k)) { const pure = x.k === 'assign' && x.l.k === 'var'; if (!pure) r.impure = true; if (['assign', 'compound', 'incdec'].includes(x.k) && x.l.k === 'var') r.writes.add(x.l.v); }
    if (x.k === 'field' || x.k === 'idx') { r.reads = true; if (x.k === 'idx' || x.obj && x.obj.k !== 'this') r.throws = true; }
    if (x.k === 'len' || x.k === 'cast' || x.k === 'newarr' || (x.k === 'bin' && (x.op === '/' || x.op === '%') && !isFloat(x.t))) r.throws = true;
    if (x.k === 'var') r.vars.add(x.v);
  });
  return r;
}
export const hasEffect = e => { const x = effects(e); return x.impure || x.writes.size > 0; };

/** May `r`, computed first, be computed after everything in `w` instead? */
const clash = (fx, w) => (fx.impure && (w.impure || w.reads || w.throws)) || (w.impure && (fx.reads || fx.throws)) || [...fx.vars].some(v => w.writes.has(v)) || [...w.vars].some(v => fx.writes.has(v));

/** Puts r in the place of the one use of v below o[k], when the order of evaluation stays the same. */
export function inlineInto([o, k], v, r) {
  const fx = effects(r), stable = !fx.impure && !fx.reads && !fx.throws && !fx.writes.size;
  let state = 0, blocked = false;
  const before = e => { if (!stable || fx.vars.size) { const w = own(e); if (clash(fx, w)) blocked = true; } };
  // The effect of one node without its children, which were walked already.
  const own = e => { const bare = { ...e }; for (const key of KIDS[e.k] ?? []) { if (key.endsWith('*')) bare[key.slice(0, -1)] = []; else bare[key] = null; } const w = effects(bare.k === 'assign' || bare.k === 'compound' || bare.k === 'incdec' ? { k: 'const' } : bare); if (['assign', 'compound', 'incdec'].includes(e.k)) { if (e.l.k === 'var') w.writes.add(e.l.v); else w.impure = true; } return w; };
  const walk = (e, maybe) => {
    if (!e || state || blocked) return;
    if (isV(e, v)) { if (maybe && !stable) blocked = true; else state = 1; return; }
    if (bodiesOf(e).length) { let hit = false; for (const b of bodiesOf(e)) visitList(b, x => { if (isV(x, v)) hit = true; }); if (hit) { blocked = true; return; } }
    if (e.k === 'assign' || e.k === 'compound' || e.k === 'incdec') {
      if (e.l.k !== 'var') for (const x of kidsOf(e.l)) walk(x, maybe); else if (e.k !== 'assign' && isV(e.l, v)) { blocked = true; return; }
      if (e.r) walk(e.r, maybe);
    } else if (e.k === 'cond') { walk(e.c, maybe); walk(e.a, true); walk(e.b, true); } else if (e.k === 'bin' && (e.op === '&&' || e.op === '||')) { walk(e.a, maybe); walk(e.b, true); } else for (const x of kidsOf(e)) walk(x, maybe);
    if (!state && !blocked) before(e);
  };
  walk(o[k], false);
  if (!state || blocked) return false;
  let done = false;
  const put = e => {
    if (!e || done) return e;
    if (isV(e, v)) { done = true; return r; }
    let out = e;
    for (const key of KIDS[e.k] ?? []) {
      if (done) break;
      if (key.endsWith('*')) { const name = key.slice(0, -1), old = e[name]; if (!old) continue; const nu = old.map(put); if (done) out = { ...out, [name]: nu }; } else { const x = put(e[key]); if (x !== e[key]) out = { ...out, [key]: x }; }
    }
    return out;
  };
  o[k] = put(o[k]);
  return done;
}
export { clash };
