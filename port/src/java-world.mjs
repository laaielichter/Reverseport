// The classes a Java decompiler can look at: those of the file at hand plus what is known of the Java and Android
// libraries (knowledge/java-types-*.txt). Answers what fits where, and what a generic call returns.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseDesc } from './javaclass.mjs';
import { isRef, OBJECT, STRING, CLASS } from './java-ir.mjs';

let library = null;
/** Lines of java-types-*.txt by class: { flags, sup, ifs, sig, methods: Map name+desc → { sig, varargs } }. */
function known() {
  if (library) return library;
  library = new Map();
  const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'knowledge'), text = fs.readdirSync(dir).filter(n => /^java-types-\d+\.txt$/.test(n)).map(n => fs.readFileSync(path.join(dir, n), 'utf8')).join('');
  let cur = null;
  for (const line of text.split('\n')) {
    if (!line) continue;
    if (line[0] === ' ') { const [, name, desc, sig, v] = line.split(' '); cur.methods.set(name + desc, { name, desc, sig: sig === '-' ? null : sig, varargs: v === 'v' }); continue; }
    const [name, flags = '-', sup = '-', ifs = '-', sig = '-', sam] = line.split(' ');
    library.set(name, cur = { name, flags: (flags.includes('i') ? 0x200 : 0) | (flags.includes('f') ? 0x10 : 0) | 1, sup: sup === '-' ? 'java/lang/Object' : sup, ifs: ifs === '-' ? [] : ifs.split(','), sig: sig === '-' ? null : sig, methods: new Map(), sam: sam ?? null, known: true });
  }
  library.get('java/lang/Object').sup = null;
  return library;
}

// ------------------------------------------------------------------------------------------------ signatures
// { k:'prim', d } | { k:'arr', e } | { k:'var', n } | { k:'cls', n, args:[{ w:'+'|'-'|'*'|null, t }], outer }
const sigCache = new Map();
export function parseSig(text) {
  let hit = sigCache.get(text);
  if (hit) return hit;
  let i = 0;
  const type = () => {
    const c = text[i];
    if (c === '[') { i++; return { k: 'arr', e: type() }; }
    if (c === 'T') { const e = text.indexOf(';', i), n = text.slice(i + 1, e); if (e <= i + 1) throw new RangeError('a generic signature is cut off'); i = e + 1; return { k: 'var', n }; }
    if (c !== 'L') { if (!c || !'BCDFIJSZV'.includes(c)) throw new RangeError('a generic signature is damaged'); i++; return { k: 'prim', d: c }; }
    i++;
    let n = '', cur = null;
    for (;;) {
      const from = i; while (i < text.length && !'<;.'.includes(text[i])) i++;
      n += text.slice(from, i);
      cur = { k: 'cls', n, args: [], outer: cur };
      if (text[i] === '<') { i++; while (text[i] !== '>') { if (text[i] === '*') { i++; cur.args.push({ w: '*', t: null }); } else if (text[i] === '+' || text[i] === '-') { const w = text[i++]; cur.args.push({ w, t: type() }); } else cur.args.push({ w: null, t: type() }); if (i >= text.length) throw new RangeError('a generic signature is cut off'); } i++; }
      if (text[i] === '.') { i++; n += '$'; continue; }
      i++;
      if (cur.outer && !cur.outer.args.length && !cur.outer.outer) cur.outer = null;
      return cur;
    }
  };
  const out = { params: [], types: [], ret: null, throws: [], supers: [] };
  if (text[0] === '<') { i = 1; while (text[i] !== '>') { const c = text.indexOf(':', i), n = text.slice(i, c), bounds = []; if (c < 0) throw new RangeError('a generic signature is cut off'); i = c; while (text[i] === ':') { i++; if (text[i] === ':') continue; bounds.push(type()); } out.params.push({ n, bounds }); if (i >= text.length) throw new RangeError('a generic signature is cut off'); } i++; }
  if (text[i] === '(') { i++; while (text[i] !== ')') { out.types.push(type()); if (i > text.length) throw new RangeError('a generic signature is cut off'); } i++; out.ret = type(); while (text[i] === '^') { i++; out.throws.push(type()); } } else while (i < text.length) out.supers.push(type());
  if (sigCache.size > 50000) sigCache.clear();
  sigCache.set(text, out);
  return out;
}
export const typeSig = text => { try { return parseSig(text).supers[0] ?? null; } catch (e) { if (e instanceof RangeError) return null; throw e; } };
export function sigText(t) {
  if (t.k === 'prim') return t.d;
  if (t.k === 'arr') return `[${sigText(t.e)}`;
  if (t.k === 'var') return `T${t.n};`;
  const args = t.args.length ? `<${t.args.map(a => (a.w === '*' ? '*' : `${a.w ?? ''}${sigText(a.t)}`)).join('')}>` : '';
  if (t.outer) return `${sigText(t.outer).slice(0, -1)}.${t.n.slice(t.outer.n.length + 1)}${args};`;
  return `L${t.n}${args};`;
}
/** Every type variable a type mentions. */
export const varsOf = (t, out = new Set()) => { if (t.k === 'var') out.add(t.n); else if (t.k === 'arr') varsOf(t.e, out); else if (t.k === 'cls') { for (const a of t.args) if (a.t) varsOf(a.t, out); if (t.outer) varsOf(t.outer, out); } return out; };
/** The type with its variables filled in; null when one of them is unknown. A variable may stand for a wildcard. */
export function subst(t, map) {
  if (t.k === 'var') { const x = map.get(t.n); return !x ? null : x.w !== undefined ? x.t && x.w === '+' ? x.t : x.b ?? OBJ : x; }
  if (t.k === 'arr') { const e = subst(t.e, map); return e && { k: 'arr', e }; }
  if (t.k !== 'cls' || (!t.args.length && !t.outer)) return t;
  const args = [];
  for (const a of t.args) { if (!a.t) { args.push(a); continue; } const v = a.t.k === 'var' ? map.get(a.t.n) : null; if (v?.w !== undefined) { args.push(!a.w || a.w === v.w ? v : { w: '*', t: null }); continue; } const x = subst(a.t, map); if (!x) return null; args.push({ w: a.w, t: x }); }
  const outer = t.outer ? subst(t.outer, map) : null;
  if (t.outer && !outer) return null;
  return { ...t, args, outer };
}
const bound = a => (a.w === '+' || a.w === null ? a.t : { k: 'cls', n: 'java/lang/Object', args: [], outer: null });
const OBJ = { k: 'cls', n: 'java/lang/Object', args: [], outer: null };
const plain = n => ({ k: 'cls', n, args: [], outer: null });

export class World {
  /** find(name) → ClassDef of the file or null. */
  constructor(find) { this.find = find; this.cache = new Map(); this.sub = new Map(); }
  get(name) {
    let c = this.cache.get(name);
    if (c === undefined) {
      this.cache.set(name, c = this.find(name) ?? null);
      // Generic signatures are only a hint for compilers, and some tools damage them on purpose. Java ignores those too.
      if (c) for (const x of [c, ...c.fields, ...c.methods]) if (x.sig) try { parseSig(x.sig); } catch (e) { if (!(e instanceof RangeError)) throw e; x.sig = null; }
    }
    return c;
  }
  /** The class of the file, or what the library table says about it. */
  info(name) { return this.get(name) ?? known().get(name) ?? null; }
  /** true, false, or undefined when a class on the way is not known. */
  isSub(a, b) {
    if (a === b || b === 'java/lang/Object') return true;
    const k = `${a} ${b}`; let r = this.sub.get(k);
    if (r !== undefined || this.sub.has(k)) return r;
    r = false; const seen = new Set(), work = [a];
    while (work.length) { const n = work.pop(); if (seen.has(n) || n === 'java/lang/Object') continue; seen.add(n); if (n === b) { r = true; break; } const c = this.info(n); if (!c) { r = undefined; continue; } if (c.sup) work.push(c.sup); work.push(...c.ifs); }
    this.sub.set(k, r);
    return r;
  }
  isInterface(n) { const c = this.info(n); return c ? !!(c.flags & 0x200) : undefined; }
  /** Can a value of type `have` be used where `want` is needed, without a cast? */
  fits(have, want) {
    if (!have || !want) return undefined;
    if (have === want || (have === 'N' && isRef(want)) || (want === OBJECT && isRef(have))) return true;
    if (!isRef(have) || !isRef(want)) return false;
    if (have[0] === '[') { if (want[0] !== '[') return want === 'Ljava/lang/Cloneable;' || want === 'Ljava/io/Serializable;'; const a = have.slice(1), b = want.slice(1); return isRef(a) && isRef(b) ? this.fits(a, b) : a === b; }
    if (want[0] === '[') return false;
    return this.isSub(have.slice(1, -1), want.slice(1, -1));
  }
  /** The narrowest type both have. sure: nothing on the way was unknown. */
  common(a, b, fallback = OBJECT) {
    if (a === b) return { t: a, sure: true };
    if (this.fits(a, b)) return { t: b, sure: true };
    if (this.fits(b, a)) return { t: a, sure: true };
    if (a?.[0] === '[' || b?.[0] === '[') return { t: a?.[0] === '[' && b?.[0] === '[' && isRef(a.slice(1)) && isRef(b.slice(1)) ? `[${this.common(a.slice(1), b.slice(1)).t}` : OBJECT, sure: true };
    let sure = true; const up = n => { const out = [n]; for (let c = this.info(n), i = 0; i < 64; i++) { if (!c) { sure = false; break; } if (!c.sup) break; out.push(c.sup); c = this.info(c.sup); } return out; };
    const A = up(a.slice(1, -1)), hit = A.find(n => n !== 'java/lang/Object' && this.isSub(b.slice(1, -1), n) === true);
    if (hit) return { t: `L${hit};`, sure: true };
    const all = new Set(), work = [a.slice(1, -1)];
    while (work.length) { const c = this.info(work.pop()); if (!c) { sure = false; continue; } for (const i of c.ifs) if (!all.has(i)) { all.add(i); work.push(i); } if (c.sup) work.push(c.sup); }
    let shared = [...all].filter(i => this.isSub(b.slice(1, -1), i) === true && !/^java\/(io\/Serializable|lang\/(Cloneable|constant\/\w+))$/.test(i));
    shared = shared.filter(i => !shared.some(j => j !== i && this.isSub(j, i)));
    if (shared.length === 1) return { t: `L${shared[0]};`, sure: true };
    return { t: fallback, sure: sure && !shared.length };
  }

  // ---------------------------------------------------------------------------------------------- generics
  /** Type parameters of a class with their bounds. */
  typeParams(n) { const c = this.info(n); if (!c?.sig) return []; try { return parseSig(c.sig).params; } catch (e) { if (e instanceof RangeError) return []; throw e; } }
  /** Type `t` seen as its supertype `n`: ArrayList<String> as Iterable → Iterable<String>. */
  as(t, n, depth = 0) {
    if (!t || t.k !== 'cls' || depth > 24) return null;
    if (t.n === n) return t;
    const c = this.info(t.n);
    if (!c) return null;
    let supers, map = new Map();
    if (c.sig) { const s = parseSig(c.sig); if (s.params.length && s.params.length !== t.args.length) return this.isSub(t.n, n) ? plain(n) : null; s.params.forEach((p, i) => map.set(p.n, t.args[i].w ? { b: ground(p), ...t.args[i] } : t.args[i].t)); supers = s.supers; } else supers = [c.sup, ...c.ifs].filter(Boolean).map(plain);
    for (const s of supers) { if (this.isSub(s.n, n) !== true) continue; const x = subst(s, map); if (x) { const r = this.as(x, n, depth + 1); if (r) return r; } }
    return null;
  }
  /** Name and descriptor of the one method a lambda for this interface implements, or null. */
  sam(n) {
    const c = this.info(n);
    if (!c || c.known) return c?.sam ?? null;
    const open = new Map(), done = new Set(), go = (x, d) => {
      const i = this.info(x); if (!i || d > 20) return;
      if (i.known) { if (i.sam) { const k = i.sam.slice(0, i.sam.indexOf(')')); if (!done.has(k)) { done.add(k); open.set(k, i.sam); } } return; }
      for (const m of i.methods) { const k = m.name + m.desc.slice(0, m.desc.indexOf(')')); if (m.flags & 8 || done.has(k)) continue; done.add(k); if (m.flags & 0x400) open.set(k, m.name + m.desc); }
      for (const s of i.ifs) go(s, d + 1);
    };
    go(n, 0);
    return open.size === 1 ? [...open.values()][0] : null;
  }
  /** Declaration of a method, walking up: { m, own } with own the class that has it. */
  method(own, name, desc) {
    const seen = new Set(), work = [own];
    while (work.length) { const n = work.shift(); if (!n || seen.has(n)) continue; seen.add(n); const c = this.info(n); if (!c) continue; const m = c.known ? c.methods.get(name + desc) : c.methods.find(x => x.name === name && x.desc === desc); if (m) return { m, own: n, c }; work.push(c.sup, ...c.ifs); }
    return null;
  }
  fieldDecl(own, name, desc) {
    const seen = new Set(), work = [own];
    while (work.length) { const n = work.shift(); if (!n || seen.has(n)) continue; seen.add(n); const c = this.get(n); if (!c) continue; const f = c.fields.find(x => x.name === name && x.desc === desc); if (f) return { f, own: n, c }; work.push(c.sup, ...c.ifs); }
    return null;
  }
  /** Substitution for the type parameters of class `own`, for a receiver of type `t`. */
  receiver(t, own) {
    const params = this.typeParams(own), map = new Map();
    if (!params.length) return map;
    const at = t && this.as(t, own);
    if (at && at.args.length === params.length) params.forEach((p, i) => { const a = at.args[i]; map.set(p.n, a.w ? { b: ground(p), ...a } : a.t); });
    return map;
  }
  /** Works out type variables from an argument: formal List<T> with List<String> gives T = String. */
  unify(formal, actual, map, free) {
    if (!formal || !actual) return;
    if (formal.k === 'var') { if (free.has(formal.n) && !map.has(formal.n) && actual.k !== 'prim') map.set(formal.n, actual); return; }
    if (formal.k === 'arr') { if (actual.k === 'arr') this.unify(formal.e, actual.e, map, free); return; }
    if (formal.k !== 'cls' || !formal.args.length || actual.k !== 'cls') return;
    const at = this.as(actual, formal.n);
    if (at && at.args.length === formal.args.length) formal.args.forEach((a, i) => { const x = at.args[i]; if (a.t?.k === 'var' && x.w && !a.w) { if (free.has(a.t.n) && !map.has(a.t.n)) map.set(a.t.n, x); } else if (a.t && x.t) this.unify(a.t, x.t, map, free); });
  }
  /** Is a value of type `a` accepted where `b` is needed? undefined: nobody can tell. Raw types pass. */
  conforms(a, b, scope) {
    if (!a || !b) return undefined;
    if (b.k === 'prim' || a.k === 'prim') return undefined;
    if (b.k === 'var') return a.k === 'var' && a.n === b.n ? true : a.k === 'var' && scope.has(a.n) && scope.get(a.n).k === 'var' ? this.conforms(scope.get(a.n), b, scope) : false;
    if (a.k === 'var') return scope.has(a.n) ? this.conforms(scope.get(a.n), b, scope) : undefined;
    if (b.k === 'arr') return a.k === 'arr' ? (a.e.k === 'prim' ? undefined : this.conforms(a.e, b.e, scope)) : undefined;
    if (a.k !== 'cls' || !b.args.length) return this.isSub(a.n ?? 'java/lang/Object', b.n);
    const at = this.as(a, b.n);
    if (!at) return undefined;
    if (!at.args.length) return true;
    if (at.args.length !== b.args.length) return undefined;
    let sure = true;
    for (let i = 0; i < b.args.length; i++) {
      const x = at.args[i], y = b.args[i];
      if (y.w === '*') continue;
      const s = x.t && sigText(x.t) === sigText(y.t);
      if (y.w === null) { if (x.w || !s) return false; continue; }
      if (s && (!x.w || x.w === y.w)) continue;
      if (y.w === '+') { const r = x.w && x.w !== '+' ? sigText(y.t) === OBJECT : this.conforms(x.t, y.t, scope); if (r === false) return false; if (r === undefined) sure = undefined; continue; }
      if (x.w === '+' || x.w === '*') return false;
      const r = this.conforms(y.t, x.t, scope); if (r === false) return false; if (r === undefined) sure = undefined;
    }
    return sure;
  }
  /** Erased descriptor of a generic type. */
  erase(t, bounds = new Map()) {
    if (t.k === 'prim') return t.d;
    if (t.k === 'arr') return `[${this.erase(t.e, bounds)}`;
    if (t.k === 'var') { const b = bounds.get(t.n); return b ? this.erase(b, new Map([...bounds].filter(([n]) => n !== t.n))) : OBJECT; }
    return `L${t.n};`;
  }
  /** A descriptor as a type, when nothing generic got lost in it. */
  exact(desc) {
    if (!desc || desc === 'N' || desc === '?' || desc === 'W' || desc === 'V') return null;
    if (desc[0] === '[') { const e = this.exact(desc.slice(1)); return e && { k: 'arr', e }; }
    if (desc[0] !== 'L') return { k: 'prim', d: desc };
    const n = desc.slice(1, -1), c = this.info(n);
    return !c || this.typeParams(n).length ? null : plain(n);
  }
}
/** What is certain about a type parameter: its first bound, when that names no other parameter. */
const ground = p => (p.bounds[0] && !varsOf(p.bounds[0]).size ? p.bounds[0] : OBJ);
export { parseDesc, plain, bound, STRING, CLASS };
