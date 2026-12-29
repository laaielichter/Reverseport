// Statements, expressions and classes of the Java decompiler as text: names, imports, brackets, literals.
import { parseSig, typeSig, varsOf, parseDesc } from './java-world.mjs';
import { visit, visitList, isRef, isInt, Unsupported, OBJECT, STRING } from './java-ir.mjs';
import { eachStmt, lists } from './structure.mjs';

const KEYWORDS = new Set('abstract assert boolean break byte case catch char class const continue default do double else enum extends false final finally float for goto if implements import instanceof int interface long native new null package private protected public return short static strictfp super switch synchronized this throw throws transient true try void volatile while _'.split(' '));
const PRIM = { V: 'void', Z: 'boolean', B: 'byte', C: 'char', S: 'short', I: 'int', J: 'long', F: 'float', D: 'double', '?': 'int', W: 'long' };
const BINP = { '*': 13, '/': 13, '%': 13, '+': 12, '-': 12, '<<': 11, '>>': 11, '>>>': 11, '<': 10, '>': 10, '<=': 10, '>=': 10, '==': 9, '!=': 9, '&': 8, '^': 7, '|': 6, '&&': 5, '||': 4 };
const HEADER_LIMIT = 400;
export const ident = n => {
  if (/^[A-Za-z_$][\w$]*$/.test(n) && !KEYWORDS.has(n)) return n;
  let s = ''; for (const ch of String(n)) s += /[\p{L}\p{Nl}\p{Nd}_$]/u.test(ch) ? ch : `_u${ch.codePointAt(0).toString(16)}`;
  if (!s || /^\p{Nd}/u.test(s)) s = `_${s}`;
  return KEYWORDS.has(s) ? `${s}_` : s;
};
const escape = (s, q) => { let o = ''; for (let i = 0; i < s.length; i++) { const ch = s[i], c = s.charCodeAt(i); o += ch === q || ch === '\\' ? `\\${ch}` : c === 10 ? '\\n' : c === 13 ? '\\r' : c === 9 ? '\\t' : c === 8 ? '\\b' : c === 12 ? '\\f' : c < 32 || (c >= 0x7f && c < 0xa0) || (c >= 0xd800 && c < 0xe000 && !paired(s, i)) || (c >= 0x2000 && c < 0x2070) || c >= 0xfff0 || c === 0xfeff || c === 0xad ? `\\u${c.toString(16).padStart(4, '0')}` : ch; } return o; };
const paired = (s, i) => { const c = s.charCodeAt(i); return c < 0xdc00 ? (s.charCodeAt(i + 1) & 0xfc00) === 0xdc00 : (s.charCodeAt(i - 1) & 0xfc00) === 0xd800; };
const real = (v, single) => {
  if (Number.isNaN(v)) return single ? 'Float.NaN' : 'Double.NaN';
  if (!Number.isFinite(v)) return `${single ? 'Float' : 'Double'}.${v > 0 ? 'POSITIVE' : 'NEGATIVE'}_INFINITY`;
  let s = Object.is(v, -0) ? '-0' : String(v);
  if (single) for (let p = 1; p <= 9; p++) { const t = String(Number(v.toPrecision(p))); if (Math.fround(Number(t)) === v) { s = t; break; } }
  s = s.replace('e+', 'e'); if (!/[.e]/.test(s)) s += '.0';
  return single ? `${s}f` : s;
};
const lower = s => { const m = /^([A-Z]+)(?=[A-Z][a-z]|\d|$)/.exec(s); return m ? m[1].toLowerCase() + s.slice(m[1].length) : s.charAt(0).toLowerCase() + s.slice(1); };

export function print(dec, u, opts) { return new Printer(dec, u).run(opts); }

class Printer {
  constructor(dec, u) {
    this.dec = dec; this.w = dec.world; this.u = u; this.pkg = u.name.includes('/') ? u.name.slice(0, u.name.lastIndexOf('/')) : '';
    this.simple = new Map(); this.imports = new Set(); this.out = []; this.depth = 0; this.classes = []; this.body = null; this.names = new Set();
    this.stats = { methods: 0, failed: 0 }; this.failures = [];
    // Names of the classes in this file always win from an import.
    const own = x => { this.simple.set(this.short(x.name), x.name); for (const i of x.inner) own(i); };
    own(u);
  }
  short(name) { const p = this.dec.place(name); return ident(p.simple); }
  line(s) { this.out.push(s ? '    '.repeat(this.depth) + s : ''); }
  run({ only } = {}) {
    if (only) { this.classes.push(this.u); this.pick(this.u, only); } else this.type_(this.u);
    const body = this.out; this.out = [];
    if (this.pkg) { this.line(`package ${this.pkg.split('/').map(ident).join('.')};`); this.line(''); }
    const list = [...this.imports].sort();
    for (const i of list) this.line(`import ${i};`);
    if (list.length) this.line('');
    if (this.dec.kotlin) this.line('// Written in Kotlin. The null checks its compiler adds are left out.');
    return { text: `${[...(only ? [] : this.out), ...body].join('\n')}\n`, stats: this.stats, failures: this.failures, ...(only ? { found: this.found ?? 0 } : {}) };
  }
  pick(u, only) {
    for (const x of u.methods) if (x.m.name === only || (only === this.short(u.name) && x.m.name === '<init>')) { this.found = (this.found ?? 0) + 1; if (this.out.length) this.line(''); this.line(`// ${this.dotted(u.name)}`); this.method(u, x); }
    for (const i of u.inner) { this.classes.push(i); this.pick(i, only); this.classes.pop(); }
  }
  dotted(name) { const p = this.dec.place(name); return p.outer ? `${this.dotted(p.outer)}.${ident(p.simple)}` : name.split('/').map(ident).join('.'); }

  // ---------------------------------------------------------------------------------------------- type names
  cls(name) {
    if (this.dec.anonymous(name)) { const c = this.w.get(name); return this.cls(c.ifs[0] ?? c.sup ?? 'java/lang/Object'); }
    const p = this.dec.place(name);
    if (p.outer) { if (this.classes.some(u => u.name === p.outer || this.around(u.name, p.outer)) && this.simple.get(ident(p.simple)) === name) return ident(p.simple); return `${this.cls(p.outer)}.${ident(p.simple)}`; }
    const s = ident(p.simple), pkg = name.includes('/') ? name.slice(0, name.lastIndexOf('/')) : '', full = name.split('/').map(ident).join('.');
    const have = this.simple.get(s);
    if (have === name) return s;
    if (have !== undefined) return full;
    if (pkg === 'java/lang' && this.pkg !== pkg && this.w.get(this.pkg ? `${this.pkg}/${p.simple}` : p.simple)) return full;
    if (!pkg && this.pkg) return s; // a class without a package cannot be imported
    this.simple.set(s, name);
    if (pkg !== this.pkg && pkg !== 'java/lang') this.imports.add(full);
    return s;
  }
  around(name, outer) { for (let n = this.dec.place(name).outer, i = 0; n && i < 40; i++) { if (n === outer) return true; n = this.dec.place(n).outer; } return false; }
  desc(d) {
    if (!d || d === 'N') return this.cls('java/lang/Object');
    if (d[0] === '[') return `${this.desc(d.slice(1))}[]`;
    return d[0] === 'L' ? this.cls(d.slice(1, -1)) : PRIM[d] ?? 'Object';
  }
  type(t) {
    if (t.k === 'prim') return PRIM[t.d];
    if (t.k === 'arr') return `${this.type(t.e)}[]`;
    if (t.k === 'var') return ident(t.n);
    if (this.dec.anonymous(t.n)) return this.cls(t.n);
    const args = t.args.length ? `<${t.args.map(a => (a.w === '*' ? '?' : `${a.w === '+' ? '? extends ' : a.w === '-' ? '? super ' : ''}${this.type(a.t)}`)).join(', ')}>` : '';
    if (t.outer?.args.length || t.outer?.outer) return `${this.type(t.outer)}.${ident(this.dec.place(t.n).simple)}${args}`;
    return `${this.cls(t.n)}${args}`;
  }
  varType(v) { const t = v.sig && typeSig(v.sig); return t ? this.type(t) : this.desc(v.t); }
  params(list) { return list.length ? `<${list.map(p => { const b = p.bounds.filter(x => x.n !== 'java/lang/Object' || x.k !== 'cls'); return ident(p.n) + (b.length ? ` extends ${b.map(x => this.type(x)).join(' & ')}` : ''); }).join(', ')}>` : ''; }

  // ---------------------------------------------------------------------------------------------- classes
  type_(u) {
    const { c } = u, p = u.place, flags = p.kind === 'top' ? c.flags : p.flags, itf = !!(c.flags & 0x200), note = !!(c.flags & 0x2000), isEnum = !!u.consts;
    this.annotations(c.annotations);
    let sig = null; if (c.sig) try { sig = parseSig(c.sig); } catch (e) { if (!(e instanceof RangeError)) throw e; }
    const named = p.kind === 'anon' || p.kind === 'local', mods = [];
    if (!named) { if (flags & 1) mods.push('public'); else if (flags & 4) mods.push('protected'); else if (flags & 2) mods.push('private'); }
    if (named || (flags & 8 && !isEnum && !itf && !u.record && p.kind === 'member')) mods.push('static');
    if (c.flags & 0x400 && !itf && !isEnum) mods.push('abstract');
    if (c.flags & 0x10 && !isEnum && !u.record) mods.push('final');
    if (c.permitted?.length && !isEnum) mods.push('sealed');
    const sup = sig?.supers[0] ?? null, ifs = sig?.supers.slice(1) ?? null;
    let head = `${mods.join(' ')}${mods.length ? ' ' : ''}${note ? '@interface' : itf ? 'interface' : isEnum ? 'enum' : u.record ? 'record' : 'class'} ${this.short(u.name)}${sig ? this.params(sig.params) : ''}`;
    if (u.record) head += `(${u.record.map(r => `${this.sigOr(r.sig, r.desc)} ${ident(r.name)}`).join(', ')})`;
    if (!itf && !isEnum && !u.record && c.sup && c.sup !== 'java/lang/Object') head += ` extends ${sup ? this.type(sup) : this.cls(c.sup)}`;
    const list = (ifs?.length === c.ifs.length ? ifs.map(t => this.type(t)) : c.ifs.map(n => this.cls(n))).filter((_, i) => !(note && c.ifs[i] === 'java/lang/annotation/Annotation'));
    if (list.length) head += ` ${itf ? 'extends' : 'implements'} ${list.join(', ')}`;
    if (c.permitted?.length && !isEnum && !c.permitted.every(n => this.dec.top(n) === this.dec.top(u.name))) head += ` permits ${c.permitted.map(n => this.cls(n)).join(', ')}`;
    this.line(`${head} {`); this.depth++; this.classes.push(u);
    this.members(u);
    this.depth--; this.line('}');
    this.classes.pop();
  }
  members(u) {
    const { c } = u, start = this.out.length;
    if (u.consts) {
      u.consts.forEach((k, i) => {
        const end = i === u.consts.length - 1 ? ';' : ',', v = k.value, f = c.fields.find(x => x.name === k.field);
        if (f) this.annotations(f.annotations);
        this.enter(null, null);
        const args = (v.k === 'anon' ? v.args : v.args.slice(2)), text = args.length ? `(${args.map(a => this.e(a)).join(', ')})` : '';
        if (v.k === 'anon' && this.filled(v.unit)) { this.line(`${ident(k.field)}${text} {`); this.depth++; this.classes.push(v.unit); this.members(v.unit); this.classes.pop(); this.depth--; this.line(`}${end}`); } else this.line(`${ident(k.field)}${text}${end}`);
      });
      if (!u.consts.length) this.line(';');
    }
    const later = new Set(u.fields.filter(x => x.f.flags & 8).map(x => x.f.name));
    for (const x of u.fields) { this.later = later; this.field(u, x); later.delete(x.f.name); }
    this.later = null;
    if (u.init.length) { this.gap(start); this.line('{'); this.inside({ b: u.methods[0]?.b ?? null, list: u.init, u }); this.line('}'); }
    const ctors = u.methods.filter(x => x.m.name === '<init>');
    for (const x of u.methods) {
      if (x.m.name === '<clinit>') continue;
      const key = `${c.name}.${x.m.name}${x.m.desc}`;
      if (this.dec.hidden.has(key) && !this.dec.needed.has(key)) continue;
      if (x.m.name === '<init>' && ctors.length === 1 && this.plainCtor(u, x)) continue;
      this.gap(start); this.method(u, x);
    }
    const st = u.methods.find(x => x.m.name === '<clinit>');
    if (st) { this.gap(start); this.method(u, st); }
    for (const i of u.inner) { this.gap(start); this.type_(i); }
  }
  filled(u) { return u.fields.length || u.methods.length || u.init.length; }
  gap(start) { if (this.out.length > start) this.line(''); }
  /** The constructor every class gets when it writes none. */
  plainCtor(u, x) {
    if (!x.list || x.m.annotations.length || x.m.throws.length) return false;
    const real = x.list.filter(s => !(s.s === 'expr' && s.e.k === 'ctorcall' && s.e.sup && !s.e.args.length));
    if (real.length || x.b.params.length - (x.shown ?? 0)) return false;
    const vis = (u.place.kind === 'top' ? u.c.flags : u.place.flags) & 7;
    return !!u.consts || (x.m.flags & 7) === vis;
  }
  sigOr(sig, d) { const t = sig && typeSig(sig); return t ? this.type(t) : this.desc(d); }
  field(u, { f, init }) {
    const itf = u.c.flags & 0x200, mods = [];
    this.annotations(f.annotations);
    if (!itf) { if (f.flags & 1) mods.push('public'); if (f.flags & 2) mods.push('private'); if (f.flags & 4) mods.push('protected'); if (f.flags & 8) mods.push('static'); if (f.flags & 0x10) mods.push('final'); if (f.flags & 0x80) mods.push('transient'); if (f.flags & 0x40) mods.push('volatile'); }
    this.enter(null, null);
    let value = '';
    if (init) { this.nameAll([], [init]); try { value = ` = ${this.value(init.e, f.desc)}`; } catch (e) {
      if (!(e instanceof Unsupported) && !(e instanceof RangeError)) throw e;
      this.stats.failed++; this.stats.methods++; this.failures.push({ method: `${this.dotted(u.name)}.${f.name}`, reason: e.message });
      this.line(`// ReversePort could not rebuild the first value of this field: ${e.message}.`);
    } } else if (f.value && (f.flags & 0x10 || !isBlank(f.value))) value = ` = ${this.constant(f.value, f.desc)}`;
    this.line(`${mods.join(' ')}${mods.length ? ' ' : ''}${this.sigOr(f.sig, f.desc)} ${this.fieldName(u.c.name, f.name, f.desc)}${value};`);
  }
  constant(v, d) { return v.v === null ? 'null' : this.lit(d === 'Z' ? !!v.v : v.v, d === 'Z' ? 'Z' : isRef(d) ? STRING : d); }
  annotations(list, inline = false) {
    const out = [];
    for (const a of list ?? []) {
      if (a.type === 'Lkotlin/Metadata;') { this.dec.kotlin = true; continue; }
      if (/^L(kotlin\/coroutines\/jvm\/internal\/DebugMetadata|dalvik\/annotation\/)/.test(a.type)) continue;
      const vals = a.values, args = vals.length === 1 && vals[0][0] === 'value' ? `(${this.annValue(vals[0][1])})` : vals.length ? `(${vals.map(([k, v]) => `${ident(k)} = ${this.annValue(v)}`).join(', ')})` : '';
      const text = `@${this.desc(a.type)}${args}`;
      if (inline) out.push(text); else this.line(text);
    }
    return out;
  }
  annValue(v) {
    if (v.t === 's') return `"${escape(v.v, '"')}"`;
    if (v.t === 'e') return `${this.desc(v.own)}.${ident(v.v)}`;
    if (v.t === 'c') return `${this.desc(v.v)}.class`;
    if (v.t === '@') { const [t] = this.annotations([v.v], true); return t; }
    if (v.t === '[') return v.v.length === 1 ? this.annValue(v.v[0]) : `{${v.v.map(x => this.annValue(x)).join(', ')}}`;
    return this.lit(v.t === 'Z' ? !!v.v : v.v, v.t);
  }

  // ---------------------------------------------------------------------------------------------- methods
  overrides(u, m) {
    if (m.flags & 10 || m.name[0] === '<') return false;
    for (const n of [u.c.sup, ...u.c.ifs]) { const d = n && this.w.method(n, m.name, m.desc); if (d && !d.c.known && !(d.m.flags & 10)) return true; }
    return /^(toString\(\)Ljava\/lang\/String;|hashCode\(\)I|equals\(Ljava\/lang\/Object;\)Z)$/.test(m.name + m.desc);
  }
  method(u, x) {
    const { m, list, error, b } = x, itf = u.c.flags & 0x200, hasCode = !!m.codeAt;
    if (hasCode) this.stats.methods++;
    if (m.name === '<clinit>') { this.line('static {'); const at = this.out.length; if (error || !this.attempt(u, x, at)) this.failed(u, x, x.error, true); this.line('}'); return; }
    this.annotations(m.annotations);
    if (this.overrides(u, m)) this.line('@Override');
    const mods = [], f = m.flags, ctor = m.name === '<init>';
    if (!(ctor && u.consts)) { if (f & 1 && !itf) mods.push('public'); if (f & 2) mods.push('private'); if (f & 4) mods.push('protected'); }
    if (f & 0x400 && !itf) mods.push('abstract');
    if (itf && !(f & 0x40a)) mods.push('default');
    if (f & 8) mods.push('static'); if (f & 0x10) mods.push('final'); if (f & 0x20) mods.push('synchronized'); if (f & 0x100) mods.push('native');
    const types = parseDesc(m.desc), hide = ctor ? this.dec.shift(u.name) : 0; let sig = null;
    if (m.sig) try { sig = parseSig(m.sig); } catch (e) { if (!(e instanceof RangeError)) throw e; }
    const n = types.params.length;
    this.enter(b, u); if (b) this.nameAll(b.params.slice(hide), list ? [{ s: 'block', body: list }] : []); else { this.scope = new Set(); }
    const names = b ? b.params.map(v => v.name) : types.params.map((_, i) => ident(m.paramNames?.[i] ?? `p${i}`));
    const ps = [];
    for (let i = hide; i < n; i++) {
      const t = sig && sig.types.length >= n - hide ? sig.types[i - (n - sig.types.length)] : sig ? sig.types[i - (n - sig.types.length)] : null, an = this.annotations(m.paramAnnotations?.[i - (n - m.paramAnnotations.length)], true);
      let text = t ? this.type(t) : this.desc(types.params[i]);
      if (f & 0x80 && i === n - 1 && text.endsWith('[]')) text = `${text.slice(0, -2)}...`;
      ps.push(`${an.map(a => `${a} `).join('')}${text} ${names[i]}`);
    }
    const thrown = sig?.throws.length ? sig.throws.map(t => this.type(t)) : m.throws.map(t => this.cls(t));
    const generic = sig ? this.params(sig.params) : '';
    const head = `${mods.join(' ')}${mods.length ? ' ' : ''}${generic}${generic ? ' ' : ''}${ctor ? this.short(u.name) : `${sig ? this.type(sig.ret) : this.desc(types.ret)} ${this.methodName(u.c.name, m.name, m.desc)}`}(${ps.join(', ')})${thrown.length ? ` throws ${thrown.join(', ')}` : ''}`;
    if (!hasCode) { this.line(`${head}${m.dflt ? ` default ${this.annValue(m.dflt)}` : ''};`); return; }
    this.line(`${head} {`);
    if (error || !this.attempt(u, x, this.out.length)) this.failed(u, x, x.error, false);
    this.line('}');
  }
  /** Prints the body; when an expression turns out to have no Java form, nothing of it stays. */
  attempt(u, x, at) {
    const imports = new Set(this.imports), simple = new Map(this.simple), depth = this.depth, classes = this.classes.slice();
    try { if (x.m.name === '<clinit>') { if (leavesEarly(x.list)) { const go = l => { for (let i = 0; i < l.length; i++) { if (l[i].s === 'ret') l[i] = { s: 'break', label: 'init' }; else for (const y of lists(l[i])) go(y); } }; go(x.list); x.list = [{ s: 'block', label: 'init', body: x.list }]; }
      this.enter(x.b, u); this.nameAll([], [{ s: 'block', body: x.list }]); } this.inside({ b: x.b, list: x.list, u }, true); return true; } catch (e) {
      if (!(e instanceof Unsupported) && !(e instanceof RangeError) && !(e instanceof TypeError && !this.dec.strict)) throw e;
      this.out.length = at; this.imports = imports; this.simple = simple; this.depth = depth; this.classes = classes; x.error = e instanceof TypeError ? `internal: ${e.message}` : e.message; return false;
    }
  }
  failed(u, x, why, quiet) {
    this.stats.failed++; this.failures.push({ method: `${this.dotted(u.name)}.${x.m.name}`, reason: why });
    this.depth++;
    this.line(`// ReversePort could not rebuild this method: ${why}. Its bytecode:`);
    let code = null; try { code = x.m.code(); } catch { /* the bytecode itself is damaged */ }
    const all = code?.insns ?? [];
    for (const i of all.slice(0, HEADER_LIMIT)) this.line(`//   ${i.at}: ${listing(i)}`);
    if (all.length > HEADER_LIMIT) this.line(`//   … ${all.length - HEADER_LIMIT} more instructions`);
    if (!quiet) this.line('throw new UnsupportedOperationException("not rebuilt");');
    this.depth--;
  }
  enter(b, u) { this.body = b; void u; }
  inside({ b, list }, named = false) { this.body = b ?? this.body; if (!named) this.nameAll([], [{ s: 'block', body: list }]); this.depth++; this.stmts(list); this.depth--; }

  // ---------------------------------------------------------------------------------------------- names of locals
  /** Names every variable; a name comes back once the block that held it is over. */
  nameAll(params, list) {
    const seen = this.names = new Set();
    const base = t => {
      if (!t || t === 'N') return 'obj';
      if (t[0] === '[') { const x = base(t.slice(1)); return x.endsWith('Arr') ? x : `${x}Arr`; }
      if (t[0] !== 'L') return { I: 'i', J: 'j', Z: 'z', B: 'b', C: 'c', S: 's', F: 'f', D: 'd' }[t] ?? 'i';
      if (t === STRING) return 'str'; if (t === OBJECT) return 'obj'; if (t === 'Ljava/lang/Class;') return 'cls';
      let n = t.slice(1, -1); if (this.dec.anonymous(n)) { const c = this.w.get(n); n = c.ifs[0] ?? c.sup; }
      const s = lower(ident(this.dec.place(n).simple).replace(/^.*\$(?=[A-Za-z])/, '')); return s.length < 3 ? `${s}Var` : s;
    };
    const from = e => { // a name that the value itself suggests
      while (e?.k === 'cast') e = e.a;
      if (e?.k === 'call') { const m = /^(?:get|create|make|find|read|load|open|parse|new)([A-Z]\w{2,})$/.exec(e.name); return m ? lower(m[1]) : null; }
      if (e?.k === 'field' && e.name.length > 2 && !/^[A-Z_\d]+$/.test(e.name)) return e.name.replace(/^m(?=[A-Z])/, '').replace(/^_+/, '');
      if (e?.k === 'len') return 'length';
      return null;
    };
    const give = (v, scope, e) => {
      if (v.name && scope.has(v.name) && v.named === seen) return;
      const plain = v.hint && !/^\$i\$|^\$this\$/.test(v.hint) ? ident(v.hint) : null;
      let n = plain ?? from(e) ?? base(v.t); n = ident(n); if (/^[A-Z]/.test(n) && !plain) n = lower(n);
      let x = n; for (let k = 2; scope.has(x) || (this.simple.has(x) && !plain); k++) x = `${n}${k}`;
      v.name = x; v.named = seen; scope.add(x); seen.add(x);
    };
    const ex = (e, scope) => {
      visitOwn(e, x => {
        if (x.k === 'lambda') { const s = new Set(scope); x.params.forEach(p => give(p, s)); go(x.body, s); } else if (x.k === 'anon') { for (const m of x.unit.methods) if (m.b) { const s = new Set(scope); m.b.params.forEach(p => give(p, s)); if (m.list) go(m.list, s); } go(x.unit.init, new Set(scope)); for (const f of x.unit.fields) if (f.init) ex(f.init.e, new Set(scope)); }
      });
    };
    const go = (l, scope) => {
      for (const s of l) {
        switch (s.s) {
          case 'decl': ex(s.e, scope); give(s.v, scope, s.e); break;
          case 'if': ex(s.c, scope); go(s.a, new Set(scope)); go(s.b, new Set(scope)); break;
          case 'for': { const t = new Set(scope); ex(s.init, t); if (s.decl) give(s.decl, t, s.decl.t === 'I' ? null : s.init?.r); ex(s.c, t); ex(s.step, t); go(s.body, new Set(t)); break; }
          case 'foreach': { ex(s.e, scope); const t = new Set(scope); give(s.v, t); go(s.body, t); break; }
          case 'while': case 'do': case 'block': case 'lock': ex(s.c ?? s.e, scope); go(s.body, new Set(scope)); break;
          case 'switch': { ex(s.e, scope); const t = new Set(scope); for (const c of s.cases) go(c.body, t); if (s.def) go(s.def, t); break; }
          case 'try': { const t = new Set(scope); if (s.res) { ex(s.res.e, scope); give(s.res.v, t, s.res.e); } go(s.body, t); for (const c of s.catches) { const r = new Set(scope); c.v.hint ??= 'e'; give(c.v, r); go(c.body, r); } if (s.fin) go(s.fin, new Set(scope)); break; }
          case 'assert': ex(s.e, scope); ex(s.m, scope); break;
          default: ex(s.e, scope);
        }
      }
    };
    const top = new Set(); for (const p of params) give(p, top);
    go(list, top);
    // Whatever is left was never declared; it still needs a name to show up in the text.
    visitList(list, x => { if (x.k === 'var' && !x.v.name) give(x.v, new Set(seen)); });
  }
  fieldName(own, name) { return ident(name); }
  methodName(own, name) { return ident(name); }

  // ---------------------------------------------------------------------------------------------- statements
  block(list) { this.depth++; this.stmts(list); this.depth--; }
  stmts(list) { for (const s of list) this.stmt(s); }
  stmt(s) {
    const label = s.label && !['break', 'continue'].includes(s.s) ? `${s.label}: ` : '';
    switch (s.s) {
      case 'expr': if (!(s.e.k === 'ctorcall' && s.e.sup && !s.e.args.length)) this.line(`${this.e(s.e)};`); break;
      case 'ret': this.line(s.e ? `return ${this.value(s.e, this.body?.ret)};` : 'return;'); break;
      case 'throw': this.line(`throw ${this.e(s.e)};`); break;
      case 'note': this.line(`// ${s.text}`); break;
      case 'break': this.line(`break${s.label ? ` ${s.label}` : ''};`); break;
      case 'continue': this.line(`continue${s.label ? ` ${s.label}` : ''};`); break;
      case 'decl': this.line(`${this.varType(s.v)} ${s.v.name}${s.e ? ` = ${this.value(s.e, s.v.t)}` : ''};`); break;
      case 'if': {
        this.line(`if (${this.e(s.c)}) {`); this.block(s.a);
        let b = s.b;
        while (b.length === 1 && b[0].s === 'if') { this.line(`} else if (${this.e(b[0].c)}) {`); this.block(b[0].a); b = b[0].b; }
        if (b.length) { this.line('} else {'); this.block(b); }
        this.line('}'); break;
      }
      case 'while': this.line(`${label}while (${s.c ? this.e(s.c) : 'true'}) {`); this.block(s.body); this.line('}'); break;
      case 'do': this.line(`${label}do {`); this.block(s.body); this.line(`} while (${this.e(s.c)});`); break;
      case 'for': this.line(`${label}for (${s.init ? (s.decl ? `${this.varType(s.decl)} ${s.decl.name} = ${this.value(s.init.r, s.decl.t)}` : this.e(s.init)) : ''}; ${s.c ? this.e(s.c) : ''}; ${s.step ? this.e(s.step) : ''}) {`); this.block(s.body); this.line('}'); break;
      case 'foreach': this.line(`${label}for (${this.varType(s.v)} ${s.v.name} : ${this.e(s.e)}) {`); this.block(s.body); this.line('}'); break;
      case 'lock': this.line(`synchronized (${this.e(s.e)}) {`); this.block(s.body); this.line('}'); break;
      case 'block': this.line(`${label}{`); this.block(s.body); this.line('}'); break;
      case 'assert': this.line(`assert ${this.e(s.e)}${s.m ? ` : ${this.e(s.m)}` : ''};`); break;
      case 'switch': {
        const chars = this.body && this.body.typeOf(s.e) === 'C';
        this.line(`${label}switch (${this.e(s.e)}) {`); this.depth++;
        for (const c of s.cases) { c.v.forEach(v => this.line(`case ${typeof v === 'object' ? ident(v.enum) : typeof v === 'string' ? `"${escape(v, '"')}"` : chars ? this.lit(v, 'C') : this.lit(v, 'I')}:`)); this.block(c.body); }
        if (s.def?.length && !(s.def.length === 1 && s.def[0].s === 'break' && !s.def[0].label)) { this.line('default:'); this.block(s.def); }
        this.depth--; this.line('}'); break;
      }
      case 'try':
        this.line(s.res ? `try (${this.varType(s.res.v)} ${s.res.v.name} = ${this.e(s.res.e)}) {` : 'try {'); this.block(s.body);
        for (const c of s.catches) { this.line(`} catch (${c.types.map(t => this.desc(t)).join(' | ')} ${c.v.name}) {`); this.block(c.body); }
        if (s.fin) { this.line('} finally {'); this.block(s.fin); }
        this.line('}'); break;
      default: throw new Unsupported(`statement ${s.s}`);
    }
  }

  // ---------------------------------------------------------------------------------------------- expressions
  /** In a place of type `want`: a lambda needs to know which interface it is. */
  value(e, want) { const t = this.e(e); return (e.k === 'lambda' || e.k === 'mref') && want !== e.t ? `(${this.target(e)}) ${t}` : t; }
  e(e) { return this.x(e)[0]; }
  /** With brackets when it binds weaker than p. */
  p(e, p) { const [t, q] = this.x(e); return q < p ? `(${t})` : t; }
  lit(v, t) {
    if (typeof v === 'string') return `"${escape(v, '"')}"`;
    if (v === null) return 'null';
    if (t === 'Z' || typeof v === 'boolean') return String(!!v);
    if (t === 'C') return `'${v === 39 ? "\\'" : v === 34 ? '"' : escape(String.fromCharCode(v), "'")}'`;
    if (t === 'J' || t === 'W') return `${v}L`;
    if (t === 'F' || t === 'D') return real(Number(v), t === 'F');
    if (this.dec.resource && v >>> 24 >= 0x7f && v >>> 24 < 0x80) { const n = this.dec.resource(v >>> 0); if (n) return `0x${(v >>> 0).toString(16)} /* ${n} */`; }
    return String(v);
  }
  own(name) { return this.cls(name); }
  x(e) {
    switch (e.k) {
      case 'const': { if (e.t === 'class') return [`${this.desc(e.v)}.class`, 16]; const t = this.lit(e.v, e.t); return [t, t[0] === '-' ? 14 : 16]; }
      case 'var': return [e.v.name ?? '?', 16];
      case 'this': if (e.of && e.of !== this.classes[this.classes.length - 1]?.name && this.dec.anonymous(e.of)) throw new Unsupported('the object of an anonymous class, used from a class inside it'); return [e.of && e.of !== this.classes[this.classes.length - 1]?.name ? `${this.cls(e.of)}.this` : 'this', 16];
      case 'field': {
        const n = this.fieldName(e.own, e.name, e.t);
        if (e.obj?.k === 'this' && e.obj.of && e.obj.of !== this.classes[this.classes.length - 1]?.name && this.dec.anonymous(e.obj.of) && !this.names.has(n)) return [n, 16];
        if (e.obj) return [`${this.p(e.obj, 15)}.${n}`, 16];
        return [e.own === this.classes[this.classes.length - 1]?.name && !this.names.has(n) && !this.later?.has(e.name) ? n : `${this.own(e.own)}.${n}`, 16];
      }
      case 'idx': return [`${this.p(e.a, e.a.k === 'newarr' ? 17 : 15)}[${this.e(e.i)}]`, 16];
      case 'len': return [`${this.p(e.a, 15)}.length`, 16];
      case 'un': { const t = this.p(e.a, 14); return [`${e.op}${t[0] === e.op ? ' ' : ''}${t}`, 14]; }
      case 'bin': { const p = BINP[e.op]; return [`${this.p(e.a, p)} ${e.op} ${this.p(e.b, p + (e.op === '&&' || e.op === '||' ? 0 : 1))}`, p]; }
      case 'cast': {
        if (e.soft) return this.x(e.a);
        const t = e.sig ? this.type(typeSig(e.sig)) : this.desc(e.t), a = this.p(e.a, 14);
        return [`(${t}) ${isRef(e.t) && /^[-+]/.test(a) ? `(${a})` : a}`, 14];
      }
      case 'instof': return [`${this.p(e.a, 10)} instanceof ${this.desc(e.of)}`, 10];
      case 'cond': return [`${this.p(e.c, 4)} ? ${this.value2(e.a, e)} : ${this.value2(e.b, e)}`, 3];
      case 'assign': return [`${this.e(e.l)} = ${this.value(e.r, this.body ? this.body.typeOf(e.l) : null)}`, 2];
      case 'compound': return [`${this.e(e.l)} ${e.op}= ${this.e(e.r)}`, 2];
      case 'incdec': return e.post ? [`${this.p(e.l, 15)}${e.op}${e.op}`, 15] : [`${e.op}${e.op}${this.p(e.l, 14)}`, 14];
      case 'cmp3': {
        if (e.ct === 'J') return [`${this.cls('java/lang/Long')}.compare(${this.e(e.a)}, ${this.e(e.b)})`, 16];
        let pure = true; for (const x of [e.a, e.b]) visit(x, y => { if (!['var', 'const', 'field', 'this', 'cast', 'bin', 'un'].includes(y.k)) pure = false; });
        if (!pure) throw new Unsupported('a comparison of floating point numbers as a number');
        const a = this.p(e.a, 11), b = this.p(e.b, 11);
        return [e.nan < 0 ? `${a} > ${b} ? 1 : ${a} == ${b} ? 0 : -1` : `${a} < ${b} ? -1 : ${a} == ${b} ? 0 : 1`, 3];
      }
      case 'concat': {
        const texty = (x, t) => t === STRING || (this.body && this.body.typeOf(x) === STRING), { parts, types } = e, out = parts.map((x, i) => this.p(x, i ? 13 : 12));
        if (!texty(parts[0], types[0]) && !(parts.length > 1 && texty(parts[1], types[1]))) out.unshift('""'); else if (parts.length === 1) out.unshift('""');
        return [out.join(' + '), 12];
      }
      case 'call': return [this.call(e), 16];
      case 'new': {
        const n = this.dec.shift(e.own), hide = n === 2 ? 2 : e.shown ?? 0, args = n === 2 ? e.args.slice(2) : e.args, generic = !e.bare && this.w.typeParams(e.own).length ? '<>' : '';
        const list = this.args(e.own, '<init>', e.desc, args, hide);
        if (e.outer && e.outer.k !== 'this') return [`${this.p(e.outer, 15)}.new ${ident(this.dec.place(e.own).simple)}${generic}(${list})`, 16];
        return [`new ${this.cls(e.own)}${generic}(${list})`, 16];
      }
      case 'ctorcall': return [`${e.sup ? 'super' : 'this'}(${this.args(e.own, '<init>', e.desc, e.args, e.shown ?? 0)})`, 16];
      case 'newarr': {
        let t = e.t, n = 0; while (t[0] === '[') { t = t.slice(1); n++; }
        if (e.init) { const el = e.t.slice(1); return [`new ${this.desc(e.t)}{${e.init.map(x => this.value(x, el)).join(', ')}}`, 16]; }
        return [`new ${this.desc(t)}${e.dims.map(d => `[${this.e(d)}]`).join('')}${'[]'.repeat(n - e.dims.length)}`, 16];
      }
      case 'mref': return [`${e.obj ? this.p(e.obj, 15) : e.own[0] === '[' ? this.desc(e.own) : this.cls(e.own)}::${e.name === 'new' ? 'new' : this.methodName(e.own, e.name, e.desc)}`, 2];
      case 'lambda': return [this.lambda(e), 2];
      case 'anon': return [this.anon(e), 16];
      default: throw new Unsupported(e.k === 'monitor' ? 'a lock that does not follow the shape of a synchronized block' : e.k === 'fill' ? 'array data that is filled in twice' : e.k === 'newraw' ? 'an object that is used before it is constructed' : `expression ${e.k}`);
    }
  }
  value2(x, e) { return x.k === 'lambda' || x.k === 'mref' ? this.e(x) : this.p(x, x === e.b ? 3 : 4); }
  /** The interface of a lambda, with its type arguments when they are known. */
  target(e) { const t = e.sig && typeSig(e.sig); return t?.k === 'cls' && `L${t.n};` === e.t && ![...varsOf(t)].some(n => !this.body?.scope?.has(n)) ? this.type(t) : this.desc(e.t); }
  call(e) {
    const n = this.methodName(e.own, e.name, e.desc), args = this.args(e.own, e.name, e.desc, e.args, 0), me = this.classes[this.classes.length - 1]?.name;
    if (e.how === 'super') return `${this.w.isInterface(e.own) && e.own !== this.classes[this.classes.length - 1]?.c.sup ? `${this.cls(e.own)}.` : ''}super.${n}(${args})`;
    if (!e.obj) return `${e.own === me ? '' : `${this.own(e.own)}.`}${n}(${args})`;
    if (e.obj.k === 'this' && (!e.obj.of || e.obj.of === me || this.dec.anonymous(e.obj.of))) return `${n}(${args})`;
    const o = e.obj.k === 'lambda' || e.obj.k === 'mref' ? `((${this.target(e.obj)}) ${this.e(e.obj)})` : this.p(e.obj, e.obj.k === 'newarr' ? 15 : 15);
    return `${o}.${n}(${args})`;
  }
  /** Arguments; where another method of that name would take them as well, the type is written out. */
  args(own, name, desc, args, skip) {
    if (!args.length) return '';
    const types = parseDesc(desc).params.slice(skip), have = a => (this.body ? this.body.typeOf(a) : null), { all, varargs } = this.overloads(own, name, desc, skip), others = all.filter(p => p.length === args.length);
    const rival = others.filter(o => args.every((a, i) => { const h = have(a); return a.k === 'const' && a.v === null ? isRef(o[i]) : isRef(o[i]) === isRef(h) && (isRef(h) ? this.w.fits(h, o[i]) !== false : h === o[i] || (a.k === 'const' && isInt(h) === isInt(o[i]))); }) && !types.every((t, i) => t === o[i] || (isRef(t) && this.w.fits(t, o[i]) === true)));
    let list = args.map((a, i) => ({ a, t: types[i] }));
    const last = args[args.length - 1];
    const head = args.slice(0, -1), prefix = o => head.every((a, i) => i >= o.length || (isRef(o[i]) ? this.w.fits(have(a), o[i]) !== false : !isRef(have(a)))), roomy = o => { const n = last.init.length, tail = last.t.slice(1), at = o[o.length - 1]; return o.length === head.length + n && (n === 0 || o.slice(head.length).every(t => isRef(t) === isRef(tail))) || (at?.[0] === '[' && isRef(at.slice(1)) === isRef(tail)); };
    if (varargs && last.k === 'newarr' && last.init && (own.startsWith('java/') || !all.some(o => prefix(o) && roomy(o))) && last.t === types[types.length - 1] && !(last.init.length === 1 && (last.init[0].k === 'const' && last.init[0].v === null || have(last.init[0])?.[0] === '['))) list = [...list.slice(0, -1), ...last.init.map(a => ({ a, t: last.t.slice(1), free: true }))];
    return list.map(({ a, t, free }) => {
      if (a.k === 'lambda' || a.k === 'mref') return a.force || t !== a.t || others.some(o => this.shaped(o[types.indexOf(t)], a) && o.every((x, i) => args[i].k === 'lambda' || args[i].k === 'mref' || isRef(x) === isRef(types[i]) && (!isRef(x) || this.w.fits(have(args[i]), x) !== false))) ? `(${this.target(a)}) ${this.e(a)}` : this.e(a);
      if (a.k === 'const' && a.v === null) return !free && others.some(o => o.some((x, i) => x !== types[i] && isRef(x))) ? `(${this.desc(t)}) null` : 'null';
      if (a.k === 'cast' && a.soft) return rival.length || others.length || own.startsWith('java/') ? `(${this.desc(a.t)}) ${this.p(a.a, 14)}` : this.e(a.a);
      const h = have(a);
      if (!free && rival.length && isRef(t) && h !== t && rival.some(o => args.length !== 1 || o[0] !== t)) return `(${this.desc(t)}) ${this.p(a, 14)}`;
      return this.e(a);
    }).join(', ');
  }
  /** Could this lambda stand for interface t as well? */
  shaped(t, a) { if (t?.[0] !== 'L') return false; if (this.w.isInterface(t.slice(1, -1)) === false) return false; const s = this.w.sam(t.slice(1, -1)); if (!s) return !this.w.info(t.slice(1, -1)); const n = parseDesc(s.slice(s.indexOf('('))); return a.k === 'mref' || n.params.length === a.params.length && ((n.ret === 'V') === (a.ret === 'V') || a.body.length === 1); }
  overloads(own, name, desc, skip) {
    const k = `${own}.${name}${desc}${skip}`; this.over ??= new Map();
    let r = this.over.get(k);
    if (r) return r;
    const all = [], seen = new Set([desc]); let varargs = false;
    for (let n = own, i = 0; n && i < 40; i++) {
      const c = this.w.info(n); if (!c) break;
      for (const m of c.known ? c.methods.values() : c.methods) {
        if (m.name !== name) continue;
        if (m.desc === desc) { if (c.known ? m.varargs : m.flags & 0x80) varargs = true; continue; }
        if (c.known || seen.has(m.desc) || m.flags & 0x1040) continue;
        seen.add(m.desc); all.push(parseDesc(m.desc).params.slice(skip));
      }
      if (name === '<init>') break;
      n = c.sup;
    }
    r = { all, varargs };
    this.over.set(k, r);
    return r;
  }
  lambda(e) {
    const ps = e.params.map(p => p.name), head = ps.length === 1 ? ps[0] : `(${ps.join(', ')})`, s = e.body.length === 1 ? e.body[0] : null, was = this.body;
    if (s && (s.s === 'ret' && s.e || (s.s === 'expr' && e.ret === 'V' && ['call', 'new', 'assign', 'compound', 'incdec'].includes(s.e.k)))) return `${head} -> ${s.e.k === 'lambda' ? this.lambda(s.e) : s.s === 'ret' ? this.value(s.e, e.ret) : this.e(s.e)}`;
    if (!e.body.length) return `${head} -> {}`;
    const text = this.nested(() => this.stmts(e.body));
    this.body = was;
    return `${head} -> {\n${text}\n${'    '.repeat(this.depth)}}`;
  }
  /** Lines written inside an expression. */
  nested(fn) { const out = this.out; this.out = []; this.depth++; try { fn(); return this.out.join('\n'); } finally { this.out = out; this.depth--; } }
  anon(e) {
    const base = e.sig ? this.type(typeSig(e.sig)) : this.cls(e.base), args = e.args.length ? e.args.map(a => this.value(a, null)).join(', ') : '', was = this.body, names = this.names;
    if (!this.filled(e.unit)) return `new ${base}(${args}) {}`;
    this.classes.push(e.unit);
    const text = this.nested(() => this.inner(e.unit));
    this.classes.pop(); this.body = was; this.names = names;
    return `new ${base}(${args}) {\n${text}\n${'    '.repeat(this.depth)}}`;
  }
  /** Members of an anonymous class. Its variables were named together with the method around it. */
  inner(u) { const keep = this.nameAll; this.nameAll = () => {}; try { this.members(u); } finally { delete this.nameAll; void keep; } }
}
/** `return` cannot stand in a static block; leaving a labelled block can. */
const leavesEarly = list => { let hit = false; eachStmt(list, s => { if (s.s === 'ret') hit = true; }); return hit; };
const isBlank = v => v.v === 0 || v.v === 0n || v.v === null || v.v === false;
function visitOwn(e, fn) { if (!e) return; const go = x => { fn(x); if (x.k === 'lambda') return; for (const y of kids(x)) go(y); }; go(e); }
const kids = x => { const out = []; for (const k of ['obj', 'outer', 'l', 'r', 'c', 'a', 'b', 'i']) if (x[k]?.k) out.push(x[k]); for (const k of ['args', 'dims', 'init', 'parts']) if (Array.isArray(x[k])) for (const y of x[k]) if (y?.k) out.push(y); return out; };
function listing(x) {
  const a = x.a, ref = a === null || a === undefined ? '' : typeof a === 'object' && a.name ? `${a.own ?? 'dynamic'}.${a.name}${a.desc}` : typeof a === 'object' && 't' in a ? (typeof a.v === 'string' ? JSON.stringify(a.v.slice(0, 120)) : String(a.v)) : typeof a === 'string' ? JSON.stringify(a.slice(0, 120)) : String(a);
  return [x.op, x.r?.map(r => `v${r}`).join(', '), ref, x.lit ?? '', x.cases ? `{${x.cases.slice(0, 40).map(([v, to]) => `${v}: ${to}`).join(', ')}, default: ${x.def}}` : ''].filter(s => s !== '' && s !== undefined).join(' ').replace(/[\r\n]/g, ' ');
}
