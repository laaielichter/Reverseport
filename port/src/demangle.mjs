// re_classes: C++ names and the class tree of a native binary, without a disassembler.
//   demangle(name)   Itanium C++ ABI (_Z…) and MSVC (?name@Class@@…, .?AVClass@@) names → readable text
//   classesTool      RTTI scan: MSVC type descriptors (+ PE32/PE32+ COL → hierarchy → base class array) and
//                    Itanium typeinfo names (+ ELF64 __class/__si_class/__vmi_class_type_info records)
// Nothing is executed or disassembled; only names and the compiler's own RTTI records are read.
import fs from 'node:fs/promises';
import { RPError, requireFile, readAt, compileMatcher, hex } from './util.mjs';

class Stop extends Error {}
const MAX_DEPTH = 48, MAX_STEPS = 20000, MAX_NAME = 4096;
// Substitutions and back-references can double the text at each use: stop once any piece of output passes this length.
const MAX_OUT = 16384;
const cut = (s, n = 300) => (s.length > n ? `${s.slice(0, n)}…` : s);

// ------------------------------------------------------------------------------------------------ Itanium
// <builtin-type> one-letter codes (Itanium C++ ABI 5.1.5).
const BUILTIN = { v: 'void', w: 'wchar_t', b: 'bool', c: 'char', a: 'signed char', h: 'unsigned char', s: 'short', t: 'unsigned short', i: 'int', j: 'unsigned int', l: 'long', m: 'unsigned long', x: 'long long', y: 'unsigned long long', n: '__int128', o: 'unsigned __int128', f: 'float', d: 'double', e: 'long double', g: '__float128', z: '...' };
const BUILTIN_D = { n: 'decltype(nullptr)', i: 'char32_t', s: 'char16_t', u: 'char8_t', a: 'auto', c: 'decltype(auto)', h: 'half', f: 'decimal32', d: 'decimal64', e: 'decimal128' };
// <operator-name> two-letter codes.
const OPERATORS = { nw: ' new', na: ' new[]', dl: ' delete', da: ' delete[]', aw: ' co_await', ps: '+', ng: '-', ad: '&', de: '*', co: '~', pl: '+', mi: '-', ml: '*', dv: '/', rm: '%', an: '&', or: '|', eo: '^', aS: '=', pL: '+=', mI: '-=', mL: '*=', dV: '/=', rM: '%=', aN: '&=', oR: '|=', eO: '^=', ls: '<<', rs: '>>', lS: '<<=', rS: '>>=', eq: '==', ne: '!=', lt: '<', gt: '>', le: '<=', ge: '>=', ss: '<=>', nt: '!', aa: '&&', oo: '||', pp: '++', mm: '--', cm: ',', pm: '->*', pt: '->', cl: '()', ix: '[]', qu: '?' };
// Abbreviations St, Sa, Sb, Ss, Si, So, Sd; `b` is the class's own name (what a constructor is called).
const STD_SUBS = { a: { t: 'std::allocator', b: 'allocator' }, b: { t: 'std::basic_string', b: 'basic_string' }, s: { t: 'std::string', b: 'basic_string' }, i: { t: 'std::istream', b: 'basic_istream' }, o: { t: 'std::ostream', b: 'basic_ostream' }, d: { t: 'std::iostream', b: 'basic_iostream' } };
const LITERAL_SUFFIX = { int: '', 'unsigned int': 'u', long: 'l', 'unsigned long': 'ul', 'long long': 'll', 'unsigned long long': 'ull' };
// A type under construction keeps one HOLE where a declarator would go: `int (HOLE)()` is a function type,
// `int (*HOLE)()` a pointer to it. fin() removes the hole for display.
const HOLE = '\u0001';
const fin = t => t.replace(`(${HOLE})`, '').replace(HOLE, '');
const bind = (t, suffix) => (t.includes(HOLE) ? t.replace(HOLE, suffix + HOLE) : t + suffix);
const templateText = args => `<${args.join(', ')}>`;
const withArgs = (name, args) => name + (name.endsWith('<') ? ' ' : '') + templateText(args);

class Itanium {
  constructor(s, strict = false) { this.s = s; this.p = 0; this.subs = []; this.tmpl = null; this.depth = 0; this.steps = 0; this.inType = 0; this.strict = strict; this.prefix = ''; this.best = ''; this.kind = null; this.className = null; }
  fail() { throw new Stop(); }
  peek(n = 0) { return this.s[this.p + n]; }
  eat(str) { if (this.s.startsWith(str, this.p)) { this.p += str.length; return true; } return false; }
  need(str) { if (!this.eat(str)) this.fail(); }
  enter() { if (++this.depth > MAX_DEPTH || ++this.steps > MAX_STEPS) this.fail(); }
  add(entry) { this.grow(entry.t); this.subs.push(entry); }
  grow(t) { if (t.length > MAX_OUT) this.fail(); return t; }
  digits() {
    let n = 0, any = false;
    for (let c; (c = this.s.charCodeAt(this.p)) >= 48 && c <= 57; this.p++) { n = n * 10 + c - 48; any = true; if (n > 1e9) this.fail(); }
    return any ? n : null;
  }

  /** <source-name> ::= <length> <identifier> */
  sourceName() {
    const n = this.digits();
    if (n === null || n === 0 || this.p + n > this.s.length) this.fail();
    const id = this.s.slice(this.p, this.p + n); this.p += n;
    if (id.startsWith('_GLOBAL__N')) return '(anonymous namespace)';
    if (this.strict && !/^[A-Za-z_][A-Za-z0-9_]*$/.test(id)) this.fail();
    return id;
  }

  /** After `S`: `_` is the first substitution, `<base-36 digits>_` is number + 1; lower-case letters are the std abbreviations. */
  substitution() {
    this.need('S');
    const c = this.peek();
    if (c === 't') { this.p++; return { t: 'std', b: 'std' }; }
    if (STD_SUBS[c]) { this.p++; return STD_SUBS[c]; }
    let index = 0;
    if (!this.eat('_')) {
      let n = 0, any = false;
      for (let ch; /[0-9A-Z]/.test(ch = this.peek() ?? ''); this.p++) { n = n * 36 + parseInt(ch, 36); any = true; if (n > 1e6) this.fail(); }
      if (!any) this.fail();
      this.need('_'); index = n + 1;
    }
    return this.subs[index] ?? this.fail();
  }

  /** <template-param> ::= T_ | T <number> _ */
  templateParam() {
    this.need('T');
    let index = 0;
    if (!this.eat('_')) { const n = this.digits(); if (n === null) this.fail(); this.need('_'); index = n + 1; }
    const arg = this.tmpl?.[index] ?? this.fail();
    this.lastPack = arg.pack;
    return arg.t;
  }

  templateArgs() {
    this.need('I'); this.enter();
    const args = []; // { t, pack }: a pack (J … E) is one argument that T_ names as a whole
    let total = 0;
    const take = t => { total += t.length + 2; if (total > MAX_OUT) this.fail(); return t; };
    while (!this.eat('E')) {
      if (this.p >= this.s.length || args.length > 256) this.fail();
      if (this.peek() === 'J') {
        this.p++;
        const items = [];
        while (!this.eat('E')) { if (this.p >= this.s.length || items.length > 256) this.fail(); items.push(take(this.templateArg())); }
        args.push({ t: items.join(', '), pack: true });
      } else args.push({ t: take(this.templateArg()), pack: false });
    }
    this.depth--;
    if (this.inType === 0) this.tmpl = args;
    return args.filter(a => a.t || !a.pack).map(a => a.t);
  }

  templateArg() {
    const c = this.peek();
    if (c === 'L') return this.literal();
    if (c === 'X') this.fail(); // expressions are not read
    return fin(this.type());
  }

  /** <expr-primary> ::= L <type> <value> E | L _Z <encoding> E */
  literal() {
    this.need('L');
    if (this.eat('_Z')) { const e = this.encoding(); this.need('E'); return `&${e}`; }
    const t = fin(this.type());
    const negative = this.eat('n');
    const start = this.p;
    while (this.p < this.s.length && this.peek() !== 'E') this.p++;
    const v = this.s.slice(start, this.p);
    this.need('E');
    if (t === 'decltype(nullptr)' && !v) return 'nullptr';
    if (!/^[0-9]+$/.test(v)) this.fail(); // floating literals are hex bit patterns: not rendered
    const text = (negative ? '-' : '') + v;
    if (t === 'bool') return v === '0' ? 'false' : v === '1' ? 'true' : this.fail();
    return t in LITERAL_SUFFIX ? text + LITERAL_SUFFIX[t] : `(${t})${text}`;
  }

  type() {
    this.enter(); this.inType++;
    const t = this.typeInner();
    this.inType--; this.depth--;
    return t;
  }

  typeInner() {
    const c = this.peek();
    if (c === undefined) this.fail();
    if (c === 'D') {
      const d = this.peek(1);
      if (BUILTIN_D[d]) { this.p += 2; return BUILTIN_D[d]; }
      if (d === 'p') { // pack expansion: `DpT_` is the pack itself; other patterns over a known pack are not expanded here
        this.p += 2; this.lastPack = false;
        const start = this.p, inner = fin(this.type());
        if (this.lastPack && !/^T\d*_$/.test(this.s.slice(start, this.p))) this.fail();
        const t = this.lastPack ? inner : `${inner}...`;
        this.add({ t }); return t;
      }
      if (d === 'o') { this.p += 2; return this.type(); } // noexcept function type
      this.fail(); // decltype, vector types
    }
    if (c === 'r' || c === 'V' || c === 'K') {
      let run = '';
      while ('rVK'.includes(this.peek() ?? '!')) run += this.s[this.p++];
      let t = this.type();
      const words = (run.includes('K') ? ' const' : '') + (run.includes('V') ? ' volatile' : '') + (run.includes('r') ? ' restrict' : '');
      if (t.includes(`(${HOLE})(`)) t += words; // cv-qualified function type
      else if (t.includes(`(${HOLE})[`)) t = t.replace(` (${HOLE})[`, `${words} (${HOLE})[`); // array of cv elements
      else t = bind(t, words);
      this.add({ t }); return t;
    }
    if (c === 'P' || c === 'R' || c === 'O') {
      this.p++;
      const inner = this.type();
      const head = inner.includes(HOLE) ? inner.slice(0, inner.indexOf(HOLE)) : inner;
      const innerRef = c === 'P' ? '' : head.endsWith('&&') ? '&&' : head.endsWith('&') ? '&' : '';
      let t;
      if (!innerRef) t = bind(inner, c === 'P' ? '*' : c === 'R' ? '&' : '&&');
      else if (innerRef === '&' || c === 'O') t = inner; // reference collapsing: & & = &, && & = &, & && = &, && && = &&
      else t = head.slice(0, -2) + '&' + inner.slice(head.length); // && then & collapses to &
      this.add({ t }); return t;
    }
    if (c === 'C' || c === 'G') { this.p++; const t = `${fin(this.type())} ${c === 'C' ? '_Complex' : '_Imaginary'}`; this.add({ t }); return t; }
    if (c === 'F') { // <function-type> ::= F [Y] <return type> <parameter types> [R|O] E
      this.p++; this.eat('Y');
      const ret = fin(this.type());
      const t = `${ret} (${HOLE})(${this.parameters('E')})`;
      this.need('E'); this.add({ t }); return t;
    }
    if (c === 'A') { // <array-type> ::= A <dimension number> _ <element type>
      this.p++;
      const n = this.digits();
      if (n === null && this.peek() !== '_') this.fail(); // dimension is an expression
      this.need('_');
      const el = this.type(), dim = n === null ? '' : String(n);
      let t;
      if (el.includes(`(${HOLE})[`)) t = el.replace(`(${HOLE})[`, `(${HOLE})[${dim}][`);
      else if (el.includes(HOLE)) this.fail(); // array of function pointers: declarator not rendered
      else t = `${el} (${HOLE})[${dim}]`;
      this.add({ t }); return t;
    }
    if (c === 'M') { // <pointer-to-member-type> ::= M <class type> <member type>
      this.p++;
      const cls = fin(this.type()), member = this.type();
      const t = member.includes(`(${HOLE})(`) ? member.replace(HOLE, `${cls}::*${HOLE}`) : bind(member, ` ${cls}::*`);
      this.add({ t }); return t;
    }
    if (c === 'T') {
      let t = this.templateParam(); this.add({ t });
      if (this.peek() === 'I') { t = withArgs(t, this.templateArgs()); this.add({ t }); }
      return t;
    }
    if (c === 'S' && this.peek(1) !== 't') {
      const e = this.substitution();
      if (this.peek() !== 'I') return e.t;
      const t = withArgs(e.t, this.templateArgs()); this.add({ t, b: e.b }); return t;
    }
    if (c === 'U') { // vendor qualifier
      this.p++;
      const q = this.sourceName();
      if (this.peek() === 'I') this.templateArgs();
      const t = `${fin(this.type())} ${q}`; this.add({ t }); return t;
    }
    if (c === 'u') { this.p++; const t = this.sourceName(); this.add({ t }); return t; }
    if (c === 'N' || c === 'Z' || c === 'S' || (c >= '0' && c <= '9')) { const n = this.name(); this.add({ t: n.text, b: n.base }); return n.text; }
    if (BUILTIN[c]) { this.p++; return BUILTIN[c]; }
    return this.fail();
  }

  /** Parameter types up to `end` (not consumed); a lone `v` is an empty list. */
  parameters(end) {
    const list = [];
    let empty = 0, total = 0;
    while (this.p < this.s.length && this.peek() !== end && this.peek() !== '.') {
      if ((this.peek() === 'R' || this.peek() === 'O') && this.peek(1) === end) { this.p++; break; } // ref-qualifier of a function type
      if (list.length > 256) this.fail();
      const t = fin(this.type());
      total += t.length + 2;
      if (total > MAX_OUT) this.fail();
      if (t) list.push(t); // an empty pack expands to nothing
      else if (++empty > 256) this.fail();
    }
    if (!list.length && !empty) this.fail();
    return list.length === 1 && list[0] === 'void' ? '' : list.join(', ');
  }

  /** <name> → { text, base (last identifier, for constructors), isTemplate, noReturn, cv } */
  name() {
    this.enter();
    const c = this.peek();
    let out;
    if (c === 'N') out = this.nested();
    else if (c === 'Z') out = this.local();
    else if (c === 'S' && this.peek(1) !== 't') {
      const e = this.substitution();
      if (this.peek() !== 'I') this.fail();
      out = { text: withArgs(e.t, this.templateArgs()), base: e.b, isTemplate: true };
    } else {
      const std = this.eat('St');
      const u = this.unqualified(null);
      out = { text: (std ? 'std::' : '') + u.text, base: u.base, noReturn: u.noReturn };
      if (this.peek() === 'I') { this.add({ t: out.text, b: out.base }); out.text = withArgs(out.text, this.templateArgs()); out.isTemplate = true; }
    }
    this.depth--;
    return out;
  }

  /** <unqualified-name>: source name, operator, constructor/destructor, unnamed type or lambda. */
  unqualified(classBase) {
    if (this.peek() === 'L' && /[0-9]/.test(this.peek(1) ?? '')) this.p++; // internal-linkage marker
    const c = this.peek();
    let out;
    if (c >= '0' && c <= '9') { const id = this.sourceName(); out = { text: id, base: id }; }
    else if (c === 'C' || c === 'D') {
      // C1 complete, C2 base, C3 allocating constructor; D0 deleting, D1 complete, D2 base destructor (C4/C5, D4/D5: GCC unified/comdat).
      const k = this.peek(1);
      if (classBase === null || classBase === undefined || !(c === 'C' ? '12345' : '01245').includes(k ?? '!')) this.fail();
      this.p += 2;
      out = { text: (c === 'D' ? '~' : '') + classBase, base: classBase, noReturn: true };
    } else if (c === 'U') {
      const k = this.peek(1);
      this.p += 2;
      if (k === 't') { const n = this.digits(); this.need('_'); out = { text: `{unnamed type#${n === null ? 1 : n + 2}}`, base: 'unnamed' }; }
      else if (k === 'l') { const params = this.parameters('E'); this.need('E'); const n = this.digits(); this.need('_'); out = { text: `{lambda(${params})#${n === null ? 1 : n + 2}}`, base: 'lambda' }; }
      else this.fail();
    } else if (c >= 'a' && c <= 'z') {
      const code = this.s.slice(this.p, this.p + 2);
      this.p += 2;
      if (code === 'cv') out = { text: `operator ${fin(this.type())}`, base: 'operator', noReturn: true };
      else if (code === 'li') out = { text: `operator"" ${this.sourceName()}`, base: 'operator' };
      else if (OPERATORS[code]) out = { text: `operator${OPERATORS[code]}`, base: 'operator' };
      else this.fail();
    } else this.fail();
    while (this.peek() === 'B' && /[0-9]/.test(this.peek(1) ?? '')) { this.p++; out.text += `[abi:${this.sourceName()}]`; }
    return out;
  }

  /** <nested-name> ::= N [<CV-qualifiers>] [<ref-qualifier>] <prefix> <unqualified-name> E */
  nested() {
    this.need('N');
    let run = '';
    while ('rVK'.includes(this.peek() ?? '!')) run += this.s[this.p++];
    const ref = this.eat('R') ? ' &' : this.eat('O') ? ' &&' : '';
    const cv = (run.includes('K') ? ' const' : '') + (run.includes('V') ? ' volatile' : '') + ref;
    let cur = null, isTemplate = false, noReturn = false, parts = 0;
    while (!this.eat('E')) {
      if (this.p >= this.s.length || ++parts > 128) this.fail();
      const c = this.peek();
      if (c === 'S') { if (cur) this.fail(); const e = this.substitution(); cur = { t: e.t, b: e.b }; isTemplate = false; }
      else if (c === 'T') { const t = this.templateParam(); cur = { t, b: t }; this.add(cur); isTemplate = false; }
      else if (c === 'I') {
        if (!cur) this.fail();
        cur = { t: withArgs(cur.t, this.templateArgs()), b: cur.b }; isTemplate = true;
        if (this.peek() !== 'E') this.add(cur);
      } else if (c === 'M') this.p++; // data-member prefix (lambda in a member initialiser)
      else {
        const u = this.unqualified(cur ? cur.b : null);
        cur = { t: cur ? `${cur.t}::${u.text}` : u.text, b: u.base }; isTemplate = false; noReturn = !!u.noReturn;
        if (this.peek() !== 'E') this.add(cur);
      }
    }
    if (!cur) this.fail();
    return { text: cur.t, base: cur.b, isTemplate, noReturn, cv };
  }

  /** <local-name> ::= Z <function encoding> E <entity name> [<discriminator>] | Z <encoding> E s [<discriminator>] */
  local() {
    this.need('Z');
    const scope = this.encoding();
    this.need('E');
    const discriminator = () => { if (this.eat('__')) { this.digits(); this.need('_'); } else if (this.peek() === '_' && /[0-9]/.test(this.peek(1) ?? '')) this.p += 2; };
    if (this.eat('s')) { discriminator(); return { text: `${scope}::{string literal}`, base: 'string' }; }
    if (this.eat('d')) { this.digits(); this.need('_'); } // default-argument scope
    const n = this.name();
    discriminator();
    return { ...n, text: `${scope}::${n.text}` };
  }

  /** <encoding> ::= <function name> <bare-function-type> | <data name> | <special-name> */
  encoding() {
    this.enter();
    const top = this.depth === 1;
    const two = this.s.slice(this.p, this.p + 2);
    if ((this.peek() === 'T' || this.peek() === 'G') && /^(T[VTISHWChvc]|G[VR])$/.test(two)) { const t = this.special(two); this.depth--; return t; }
    const n = this.name();
    this.grow(n.text);
    if (top || this.prefix) this.best = this.prefix + n.text;
    let text = n.text;
    if (this.p < this.s.length && this.peek() !== 'E' && this.peek() !== '.') {
      // A template function's signature starts with its return type; constructors, destructors and conversions have none.
      const ret = n.isTemplate && !n.noReturn ? `${fin(this.type())} ` : '';
      text = this.grow(`${ret}${n.text}(${this.parameters('E')})${n.cv ?? ''}`);
      if (top) this.kind ??= 'function';
    } else if (top) this.kind ??= 'data';
    this.depth--;
    return text;
  }

  special(two) {
    this.p += 2;
    const callOffset = kind => { this.eat('n'); if (this.digits() === null) this.fail(); this.need('_'); if (kind === 'v') { this.eat('n'); if (this.digits() === null) this.fail(); this.need('_'); } };
    const ofType = (label, kind) => { const t = fin(this.type()); this.kind = kind; this.className = t; return `${label} for ${t}`; };
    const thunk = label => { this.kind = 'thunk'; this.prefix += label; return label + this.encoding(); };
    switch (two) {
      case 'TV': return ofType('vtable', 'vtable');
      case 'TT': return ofType('VTT', 'vtt');
      case 'TI': return ofType('typeinfo', 'typeinfo');
      case 'TS': return ofType('typeinfo name', 'typeinfo-name');
      case 'Th': callOffset('h'); return thunk('non-virtual thunk to ');
      case 'Tv': callOffset('v'); return thunk('virtual thunk to ');
      case 'Tc': { for (let i = 0; i < 2; i++) { const k = this.peek(); if (k !== 'h' && k !== 'v') this.fail(); this.p++; callOffset(k); } return thunk('covariant return thunk to '); }
      case 'TC': { const derived = fin(this.type()); if (this.digits() === null) this.fail(); this.need('_'); this.kind = 'vtable'; return `construction vtable for ${fin(this.type())}-in-${derived}`; }
      case 'TH': this.kind = 'tls'; return `TLS init function for ${this.name().text}`;
      case 'TW': this.kind = 'tls'; return `TLS wrapper function for ${this.name().text}`;
      case 'GV': this.kind = 'guard'; return `guard variable for ${this.name().text}`;
      default: { this.kind = 'data'; const t = `reference temporary for ${this.name().text}`; while (/[0-9A-Z]/.test(this.peek() ?? '')) this.p++; this.eat('_'); return t; }
    }
  }
}

function demangleItanium(name) {
  const at = name.indexOf('_Z');
  const versionAt = name.indexOf('@'); // ELF symbol version suffix (name@@GLIBCXX_3.4)
  const body = versionAt > 0 ? name.slice(at, versionAt) : name.slice(at);
  const d = new Itanium(body);
  d.p = 2;
  const out = { name, scheme: 'itanium' };
  try {
    let text = d.encoding();
    const rest = body.slice(d.p);
    if (rest.startsWith('.')) text += ` [clone ${rest}]`; // .cold, .isra.0, .constprop.0, .part.0
    else if (rest) return { ...out, demangled: d.best || name, partial: true };
    return { ...out, demangled: text, kind: d.kind ?? 'data', ...(d.className ? { className: d.className } : {}) };
  } catch (e) {
    if (!(e instanceof Stop) && !(e instanceof RangeError)) throw e;
    return { ...out, demangled: d.best || name, partial: true };
  }
}

/** A typeinfo name string (`N3foo3BarE`, `3Foo`, `St9exception`) → class name, or null when it is not one. */
function typeinfoClassName(text, { structural = false } = {}) {
  // A name found by scanning strings needs a minimum length to tell it from noise; a name a typeinfo record points at
  // (its vptr is one of the __cxxabiv1 typeinfo vtables) is a class name whatever its length (struct A, class Ab).
  if (text.length < (structural ? 2 : 4) || text.length > 1024 || !/^(N|St|[1-9])/.test(text)) return null;
  const d = new Itanium(text, true);
  try {
    if (!structural && /^[1-9]/.test(text)) { const save = d.p, n = d.digits(); d.p = save; if (n < 3) return null; } // too short to tell from noise
    const t = fin(d.type());
    return d.p === text.length ? t : null;
  } catch (e) {
    if (e instanceof Stop || e instanceof RangeError) return null;
    throw e;
  }
}

// ------------------------------------------------------------------------------------------------ MSVC
// Special names after `??` (operator codes of the Microsoft name decoration).
const MS_OPERATORS = { 2: ' new', 3: ' delete', 4: '=', 5: '>>', 6: '<<', 7: '!', 8: '==', 9: '!=', A: '[]', C: '->', D: '*', E: '++', F: '--', G: '-', H: '+', I: '&', J: '->*', K: '/', L: '%', M: '<', N: '<=', O: '>', P: '>=', Q: ',', R: '()', S: '~', T: '^', U: '|', V: '&&', W: '||', X: '*=', Y: '+=', Z: '-=', _0: '/=', _1: '%=', _2: '>>=', _3: '<<=', _4: '&=', _5: '|=', _6: '^=', _U: ' new[]', _V: ' delete[]', __M: '<=>', __L: ' co_await' };
const MS_SPECIAL = { _7: "`vftable'", _8: "`vbtable'", _9: "`vcall'", _B: "`local static guard'", _D: "`vbase destructor'", _E: "`vector deleting destructor'", _F: "`default constructor closure'", _G: "`scalar deleting destructor'", _H: "`vector constructor iterator'", _I: "`vector destructor iterator'", _O: "`copy constructor closure'", _R2: "`RTTI Base Class Array'", _R3: "`RTTI Class Hierarchy Descriptor'", _R4: "`RTTI Complete Object Locator'", _S: "`local vftable'" };
const MS_TYPES = { X: 'void', D: 'char', C: 'signed char', E: 'unsigned char', F: 'short', G: 'unsigned short', H: 'int', I: 'unsigned int', J: 'long', K: 'unsigned long', M: 'float', N: 'double', O: 'long double' };
const MS_TYPES_EXT = { N: 'bool', J: '__int64', K: 'unsigned __int64', W: 'wchar_t', S: 'char16_t', U: 'char32_t', Q: 'char8_t' };
const MS_CV = { A: '', B: 'const ', C: 'volatile ', D: 'const volatile ' };
const MS_CALL = { A: '__cdecl', B: '__cdecl', C: '__pascal', D: '__pascal', E: '__thiscall', F: '__thiscall', G: '__stdcall', H: '__stdcall', I: '__fastcall', J: '__fastcall', Q: '__vectorcall' };
const MS_TAG = { V: 'class', U: 'struct', T: 'union', W: 'enum' };

class Msvc {
  constructor(s) { this.s = s; this.p = 0; this.names = []; this.types = []; this.depth = 0; this.steps = 0; this.scope = []; this.pending = null; }
  fail() { throw new Stop(); }
  peek(n = 0) { return this.s[this.p + n]; }
  eat(str) { if (this.s.startsWith(str, this.p)) { this.p += str.length; return true; } return false; }
  enter() { if (++this.depth > MAX_DEPTH || ++this.steps > MAX_STEPS) this.fail(); }
  remember(n) { if (n.length > MAX_OUT) this.fail(); if (this.names.length < 10 && !this.names.includes(n)) this.names.push(n); } // back-reference table: first 10 distinct names
  grow(t) { if (t.length > MAX_OUT) this.fail(); return t; }

  /** Encoded number: `0`–`9` are 1–10; otherwise hex digits written A–P and closed by `@`; a leading `?` negates. */
  number() {
    const negative = this.eat('?');
    const c = this.peek();
    let v;
    if (c >= '0' && c <= '9') { this.p++; v = c.charCodeAt(0) - 47; }
    else {
      v = 0; let n = 0;
      for (let ch; (ch = this.peek()) >= 'A' && ch <= 'P'; this.p++) { v = v * 16 + ch.charCodeAt(0) - 65; if (++n > 13) this.fail(); }
      if (!this.eat('@')) this.fail();
    }
    return negative ? -v : v;
  }

  identifier() {
    const end = this.s.indexOf('@', this.p);
    if (end <= this.p || end - this.p > 1024) this.fail();
    const id = this.s.slice(this.p, end);
    if (!/^[A-Za-z_$<>][A-Za-z0-9_$<>-]*$/.test(id)) this.fail();
    this.p = end + 1;
    return id;
  }

  /** One name fragment: identifier@, digit back-reference, ?$template@args@ or ?A0x…@ (anonymous namespace). */
  fragment(isSymbolName = false) {
    this.enter();
    const c = this.peek();
    let out;
    if (c >= '0' && c <= '9') { this.p++; out = this.names[Number(c)] ?? this.fail(); }
    else if (c === '?' && this.peek(1) === '$') {
      this.p += 2;
      const outer = { names: this.names, types: this.types };
      this.names = []; this.types = []; // a template name has its own back-reference tables
      let id = '';
      try {
        id = this.identifier(); this.remember(id);
        out = `${id}<${this.templateArgs()}>`;
      } catch (e) {
        if (e instanceof Stop && id) this.pending ??= `${id}<?>`;
        throw e;
      } finally { this.names = outer.names; this.types = outer.types; }
      if (!isSymbolName) this.remember(out);
    } else if (c === '?' && this.peek(1) === 'A') { this.p++; const id = this.identifier(); this.remember(id); out = "`anonymous namespace'"; }
    else if (c === '?' || c === undefined) this.fail(); // locally scoped names (?1??func@@…) are not read
    else { out = this.identifier(); this.remember(out); }
    this.depth--;
    return out;
  }

  /** Fragments up to the closing `@`, innermost first; pushed to `into` as they are read so a partial answer keeps them. */
  qualified(into = [], allowEmpty = false) {
    let total = into.reduce((n, x) => n + x.length + 2, 0);
    while (!this.eat('@')) {
      if (this.p >= this.s.length || into.length > 64) this.fail();
      const f = this.fragment();
      total += f.length + 2;
      if (total > MAX_OUT) this.fail();
      into.push(f);
    }
    if (!into.length && !allowEmpty) this.fail();
    return into;
  }

  templateArgs() {
    const args = [];
    while (!this.eat('@')) {
      if (this.p >= this.s.length || args.length > 64) this.fail();
      if (this.eat('$0')) args.push(String(this.number())); // integer constant
      else if (this.eat('$$V') || this.eat('$$Z') || this.eat('$S')) continue; // empty pack / pack separator
      else if (this.peek() === '$' && this.peek(1) !== '$') this.fail(); // address, member pointer and float arguments
      else args.push(this.type(false));
    }
    return this.grow(args.join(', '));
  }

  type(allowBackref = true) {
    this.enter();
    const t = this.typeInner(allowBackref);
    this.depth--;
    return t;
  }

  typeInner(allowBackref) {
    const c = this.peek();
    if (c === undefined) this.fail();
    if (c >= '0' && c <= '9') { if (!allowBackref) this.fail(); this.p++; return this.types[Number(c)] ?? this.fail(); }
    if (this.eat('$$T')) return 'std::nullptr_t';
    if (this.eat('$$C')) { const cv = MS_CV[this.peek()] ?? this.fail(); this.p++; return cv + this.type(false); }
    let pointer = null;
    if (this.eat('$$Q')) pointer = { mark: '&&', self: '' };
    else if ('PQRS'.includes(c)) { this.p++; pointer = { mark: '*', self: { P: '', Q: ' const', R: ' volatile', S: ' const volatile' }[c] }; }
    else if (c === 'A' || c === 'B') { this.p++; pointer = { mark: '&', self: c === 'B' ? ' volatile' : '' }; }
    if (pointer) {
      while ('EFI'.includes(this.peek() ?? '!')) this.p++; // __ptr64, __unaligned, __restrict
      const cv = MS_CV[this.peek()] ?? this.fail(); // 6–9 and Q–T are function and member pointers: not read
      this.p++;
      return `${cv}${this.type(false)} ${pointer.mark}${pointer.self}`;
    }
    if (c === 'V' || c === 'U' || c === 'T') { this.p++; return this.qualified().reverse().join('::'); }
    if (c === 'W') { this.p++; if (!this.eat('4')) this.fail(); return this.qualified().reverse().join('::'); } // W4 = enum with int base
    if (c === '_') { const t = MS_TYPES_EXT[this.peek(1)] ?? this.fail(); this.p += 2; return t; }
    if (MS_TYPES[c]) { this.p++; return MS_TYPES[c]; }
    return this.fail(); // arrays (Y), function types ($$A6) and the rest
  }

  /** Access letter, this-qualifiers, calling convention, return type, parameters, `Z`. */
  functionType(name, { noReturn = false, conversion = false } = {}) {
    const index = this.peek().charCodeAt(0) - 65;
    this.p++;
    const member = index < 24, group = index & 7;
    if (member && group >= 6) this.fail(); // adjustor thunks carry an extra offset: not read
    const access = member ? ['private', 'protected', 'public'][index >> 3] : null;
    const storage = member && (group === 2 || group === 3) ? 'static ' : member && group >= 4 ? 'virtual ' : '';
    let thisCv = '';
    if (member && !storage.startsWith('static')) {
      while ('EFIGH'.includes(this.peek() ?? '!')) this.p++; // __ptr64, __unaligned, __restrict, & and && qualifiers
      const cv = MS_CV[this.peek()] ?? this.fail();
      this.p++; thisCv = cv ? ` ${cv.trim()}` : '';
    }
    const call = MS_CALL[this.peek()] ?? this.fail();
    this.p++;
    let ret = '';
    if (this.eat('@')) ret = ''; // constructors and destructors have no return type
    else if (this.eat('?')) { const cv = MS_CV[this.peek()] ?? this.fail(); this.p++; ret = cv + this.type(false); }
    else ret = this.type(false);
    const params = [];
    let paramTotal = 0;
    if (!this.eat('X')) {
      while (!this.eat('@')) {
        if (this.p >= this.s.length || params.length > 256) this.fail();
        if (this.peek() === 'Z') { this.p++; params.push('...'); break; }
        const start = this.p;
        const t = this.type(true);
        paramTotal += t.length + 2;
        if (paramTotal > MAX_OUT) this.fail();
        if (this.p - start > 1 && this.types.length < 10 && !this.types.includes(t)) this.types.push(t); // only multi-character types are back-referenced
        params.push(t);
      }
    }
    const complete = this.eat('Z') && this.p === this.s.length;
    const shown = conversion ? `${name} ${ret}` : name;
    const text = `${access ? `${access}: ` : ''}${storage}${ret && !noReturn && !conversion ? `${ret} ` : ''}${call} ${shown}(${params.join(', ')})${thisCv}`;
    return { text, complete };
  }

  symbol() {
    this.p = 1;
    let special = null, prefixNumbers = null;
    if (this.peek() === '?' && this.peek(1) !== '$') {
      this.p++;
      const code = this.peek() === '_' ? (this.peek(1) === '_' ? this.s.slice(this.p, this.p + 3) : this.peek(1) === 'R' ? this.s.slice(this.p, this.p + 3) : this.s.slice(this.p, this.p + 2)) : this.peek();
      if (code === undefined) this.fail();
      this.p += code.length;
      if (code === '0' || code === '1') special = { ctor: code === '0' ? '' : '~' };
      else if (code === 'B') special = { conversion: true, text: 'operator' };
      else if (MS_OPERATORS[code]) special = { text: `operator${MS_OPERATORS[code]}` };
      else if (code === '_C') return { text: "`string'", kind: 'string', complete: true };
      else if (code === '_R0') {
        if (!this.eat('?')) this.fail();
        if (MS_CV[this.peek()] === undefined) this.fail();
        this.p++;
        const t = this.type(false);
        return { text: `${t} \`RTTI Type Descriptor'`, kind: 'rtti', className: t, complete: this.s.slice(this.p) === '@8' };
      } else if (code === '_R1') { prefixNumbers = [this.number(), this.number(), this.number(), this.number()]; special = { text: `\`RTTI Base Class Descriptor at (${prefixNumbers.join(', ')})'`, data: 'rtti' }; }
      else if (MS_SPECIAL[code]) special = { text: MS_SPECIAL[code], data: code.startsWith('_R') ? 'rtti' : code === '_7' || code === '_8' ? 'vtable' : null };
      else this.fail();
    } else this.scope.push(this.fragment(true));
    this.qualified(this.scope, !!special?.text && !special.data); // global operators (??3@YAXPEAX@Z) have no scope
    const parts = [...this.scope].reverse();
    let name;
    if (special?.ctor !== undefined) name = `${parts.join('::')}::${special.ctor}${this.scope[0]}`;
    else if (special) name = [...parts, special.text].join('::');
    else name = parts.join('::');
    this.done = name;
    const className = special ? parts.join('::') : parts.slice(0, -1).join('::') || undefined;
    const c = this.peek();
    if (special?.data) {
      // `6B@` = const vftable; names between B and @ say which base's table this is. RTTI records end in `8`.
      if (special.data === 'rtti' && this.s.slice(this.p) === '8') return { text: name, kind: 'rtti', className, complete: true };
      if ((c === '6' || c === '7') && MS_CV[this.peek(1)] !== undefined) {
        const cv = MS_CV[this.peek(1)];
        this.p += 2;
        let forBase = '';
        if (!this.eat('@')) { forBase = `{for \`${this.qualified().reverse().join('::')}'}`; if (!this.eat('@')) this.fail(); }
        return { text: `${cv}${name}${forBase}`, kind: special.data, className, complete: this.p === this.s.length };
      }
      this.fail();
    }
    if (c === undefined) this.fail();
    if (c >= '0' && c <= '3') { // 0–2 static member (private, protected, public), 3 global variable
      this.p++;
      const t = this.type(false);
      const access = c === '3' ? '' : `${['private', 'protected', 'public'][Number(c)]}: static `;
      while ('EFI'.includes(this.peek() ?? '!')) this.p++;
      const complete = MS_CV[this.peek()] !== undefined && this.p + 1 === this.s.length;
      return { text: `${access}${t} ${name}`, kind: 'data', className, complete };
    }
    if (c >= 'A' && c <= 'Z') {
      const f = this.functionType(name, { noReturn: special?.ctor !== undefined, conversion: !!special?.conversion });
      return { ...f, kind: 'function', className };
    }
    return this.fail();
  }

  /** RTTI type descriptor name: `.?AVClass@ns@@`, `.?AUStruct@@`, `.?AW4Enum@@`. */
  descriptor() {
    this.p = 1;
    if (!this.eat('?') || MS_CV[this.peek()] === undefined) this.fail();
    this.p++;
    const tag = MS_TAG[this.peek()] ?? this.fail();
    const t = this.type(false);
    this.done = t;
    return { text: `${tag} ${t}`, kind: 'rtti-descriptor', className: t, classKind: tag, complete: this.p === this.s.length };
  }
}

function demangleMsvc(name) {
  const d = new Msvc(name);
  const out = { name, scheme: 'msvc' };
  try {
    const { text, complete, ...rest } = name.startsWith('.') ? d.descriptor() : d.symbol();
    for (const k of Object.keys(rest)) if (rest[k] === undefined || rest[k] === null) delete rest[k];
    return { ...out, demangled: text, ...rest, ...(complete ? {} : { partial: true }) };
  } catch (e) {
    if (!(e instanceof Stop) && !(e instanceof RangeError)) throw e;
    const scope = [...d.scope, ...(d.pending ? [d.pending] : [])].reverse().join('::');
    return { ...out, demangled: d.done ?? (scope || name), partial: true };
  }
}

/**
 * Demangle one C++ symbol name. Returns { name, scheme: 'itanium' | 'msvc' | null, demangled, kind?, className?, partial? }.
 * partial:true means the name was not fully understood and `demangled` is only the part that was.
 */
export function demangle(name) {
  if (typeof name !== 'string') throw new RPError('INVALID_ARGUMENT', 'demangle needs a string: a mangled C++ name such as _ZN3foo3BarC1Ev or ?get@Bar@foo@@QEBAHXZ.');
  const s = name.trim();
  if (!s) return { name, scheme: null, demangled: name };
  if (s.length > MAX_NAME) return { name: cut(s), scheme: /^_{1,4}Z/.test(s) ? 'itanium' : /^\.?\?/.test(s) ? 'msvc' : null, demangled: cut(s), partial: true };
  if (/^_{1,4}Z[A-Za-z0-9]/.test(s)) return demangleItanium(s);
  if (s.startsWith('?') || s.startsWith('.?A')) return demangleMsvc(s);
  return { name: s, scheme: null, demangled: s };
}

// ------------------------------------------------------------------------------------------------ binary containers
const u32 = (b, o) => (o >= 0 && o + 4 <= b.length ? b.readUInt32LE(o) : -1);
const u64 = (b, o) => (o >= 0 && o + 8 <= b.length ? b.readUInt32LE(o) + b.readUInt32LE(o + 4) * 4294967296 : -1); // exact below 2^53

/** Just enough PE: machine width, image base and the section table. */
function parsePe(buf) {
  if (buf.length < 0x40 || buf.readUInt16LE(0) !== 0x5a4d) return null;
  const pe = buf.readUInt32LE(0x3c);
  if (pe + 24 > buf.length || buf.readUInt32LE(pe) !== 0x4550) return null;
  const count = buf.readUInt16LE(pe + 6), optSize = buf.readUInt16LE(pe + 20), opt = pe + 24;
  if (opt + optSize > buf.length || optSize < 96) return null;
  const magic = buf.readUInt16LE(opt);
  if (magic !== 0x10b && magic !== 0x20b) return null;
  const is64 = magic === 0x20b;
  const imageBase = is64 ? u64(buf, opt + 24) : buf.readUInt32LE(opt + 28); // ImageBase: PE32 at +28 (u32), PE32+ at +24 (u64)
  const sections = [];
  for (let i = 0, o = opt + optSize; i < Math.min(count, 96) && o + 40 <= buf.length; i++, o += 40) {
    const rawSize = buf.readUInt32LE(o + 16), raw = buf.readUInt32LE(o + 20);
    if (!rawSize || raw >= buf.length) continue;
    sections.push({ name: buf.toString('latin1', o, o + 8).replace(/\0.*$/, ''), va: buf.readUInt32LE(o + 12), raw, rawSize: Math.min(rawSize, buf.length - raw), exec: (buf.readUInt32LE(o + 36) & 0x20000000) !== 0 });
  }
  if (!sections.length || imageBase < 0) return null;
  const rvaToOff = rva => { for (const s of sections) if (rva >= s.va && rva - s.va < s.rawSize) return s.raw + (rva - s.va); return -1; };
  const offToRva = off => { for (const s of sections) if (off >= s.raw && off - s.raw < s.rawSize) return s.va + (off - s.raw); return -1; };
  return { is64, imageBase, sections, rvaToOff, offToRva };
}

/** ELF64 little-endian section table (the only ELF flavour whose typeinfo records are read). */
function parseElf(buf) {
  if (buf.length < 64 || buf.readUInt32BE(0) !== 0x7f454c46) return null;
  const info = { is64: buf[4] === 2, le: buf[5] === 1, type: 0, machine: 0, sections: [] };
  if (!info.le) return info;
  info.type = buf.readUInt16LE(16); info.machine = buf.readUInt16LE(18);
  if (!info.is64) return info;
  const shoff = u64(buf, 40), shentsize = buf.readUInt16LE(58), shnum = buf.readUInt16LE(60), shstrndx = buf.readUInt16LE(62);
  if (shoff <= 0 || shentsize < 64 || shoff + shnum * shentsize > buf.length) return info;
  for (let i = 0; i < shnum; i++) {
    const h = shoff + i * shentsize;
    info.sections.push({ nameOff: buf.readUInt32LE(h), type: buf.readUInt32LE(h + 4), flags: buf.readUInt32LE(h + 8), addr: u64(buf, h + 16), off: u64(buf, h + 24), size: u64(buf, h + 32), link: buf.readUInt32LE(h + 40), name: '' });
  }
  const str = info.sections[shstrndx];
  for (const s of info.sections) {
    if (s.type !== 8 && (s.off + s.size > buf.length)) s.size = Math.max(0, buf.length - s.off); // clamp truncated sections (NOBITS has no file bytes)
    if (str && str.off + s.nameOff < buf.length) { const from = str.off + s.nameOff; const end = buf.indexOf(0, from); s.name = buf.toString('latin1', from, Math.min(end < 0 ? from : end, from + 64)); }
  }
  return info;
}

function fileFormat(buf) {
  if (buf.length >= 4) {
    const m = buf.readUInt32BE(0);
    if (m === 0x7f454c46) return 'elf';
    if ([0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe, 0xbebafeca].includes(m)) return 'macho';
    if (buf.readUInt16LE(0) === 0x5a4d) return 'pe';
  }
  return 'unknown';
}

/** NUL-terminated ASCII string at a file offset (printable characters only), or null. */
function cString(buf, off, max = 1024) {
  if (off < 0 || off >= buf.length) return null;
  let end = off;
  while (end < buf.length && end - off <= max && buf[end] > 0x20 && buf[end] < 0x7f) end++;
  if (end === off || end >= buf.length || buf[end] !== 0) return null;
  return buf.toString('latin1', off, end);
}

// ------------------------------------------------------------------------------------------------ MSVC RTTI
const MAX_CLASSES = 200000;

/** `.?AV…@@` / `.?AU…@@` type descriptor names anywhere in the file → class records keyed by decorated name. */
function scanMsvcDescriptors(buf, warnings) {
  const classes = new Map();
  for (let at = buf.indexOf('.?A'); at >= 0; at = buf.indexOf('.?A', at + 3)) {
    const tag = buf[at + 3];
    if (tag !== 0x56 && tag !== 0x55) continue; // V class, U struct
    const text = cString(buf, at, 2048);
    if (!text || !text.endsWith('@@') || classes.has(text)) continue;
    const d = demangle(text);
    if (d.partial && !d.demangled.includes('<?>')) continue; // not a descriptor name after all
    if (classes.size >= MAX_CLASSES) { warnings.push(`More than ${MAX_CLASSES} type descriptors: the rest are not listed.`); break; }
    classes.set(text, { name: cut(d.demangled.replace(/^(class|struct|union|enum) /, '')), kind: tag === 0x56 ? 'class' : 'struct', bases: [], vtable: null, source: 'rtti', offset: at, ...(d.partial ? { partial: true } : {}) });
  }
  return classes;
}

/**
 * Follow RTTICompleteObjectLocator → RTTIClassHierarchyDescriptor → base class array.
 * PE32+: COL signature 1, fields are image-relative RVAs and COL+20 is the COL's own RVA.
 * PE32:  COL signature 0, fields are absolute VAs. The type descriptor starts 2 pointers before its name.
 */
function readMsvcHierarchy(buf, pe, classes, warnings) {
  const ptr = pe.is64 ? 8 : 4, base = pe.is64 ? 0 : pe.imageBase; // 32-bit records hold VAs: subtract the image base to get RVAs
  const byRva = new Map();
  for (const cls of classes.values()) { const rva = pe.offToRva(cls.offset - 2 * ptr); if (rva >= 0) byRva.set(rva, cls); }
  if (!byRva.size) { warnings.push('Type descriptor names are not inside a mapped section: class names only, no hierarchy.'); return 0; }
  const ref = o => { const v = u32(buf, o); return v < base ? -1 : v - base; }; // record field → RVA
  const nameAt = rva => byRva.get(rva)?.name ?? (() => { const s = cString(buf, pe.rvaToOff(rva) + 2 * ptr, 2048); return s ? cut(demangle(s).demangled.replace(/^(class|struct|union|enum) /, '')) : null; })();
  const locators = new Map(); // COL RVA → { cls, offset }
  let found = 0;
  for (const s of pe.sections) {
    if (s.exec) continue;
    for (let o = s.raw, end = s.raw + s.rawSize - 24; o <= end; o += 4) {
      if (buf.readUInt32LE(o) !== (pe.is64 ? 1 : 0)) continue;
      const cls = byRva.get(ref(o + 12));
      if (!cls) continue;
      const rva = s.va + (o - s.raw);
      if (pe.is64 && buf.readUInt32LE(o + 20) !== rva) continue;
      const chd = pe.rvaToOff(ref(o + 16));
      // RTTIClassHierarchyDescriptor: signature (0), attributes, numBaseClasses, pBaseClassArray
      const count = u32(buf, chd + 8), array = pe.rvaToOff(ref(chd + 12));
      if (chd < 0 || u32(buf, chd) !== 0 || count < 1 || count > 4096 || array < 0 || array + count * 4 > buf.length) continue;
      const entries = [];
      for (let i = 0; i < count; i++) {
        const bcd = pe.rvaToOff(ref(array + i * 4)); // RTTIBaseClassDescriptor: pTypeDescriptor, numContainedBases, …
        if (bcd < 0 || bcd + 8 > buf.length) { entries.length = 0; break; }
        entries.push({ td: ref(bcd), contained: buf.readUInt32LE(bcd + 4) });
      }
      if (!entries.length || byRva.get(entries[0].td) !== cls) continue; // the first entry is the class itself
      locators.set(rva, { cls, offset: buf.readUInt32LE(o + 4) });
      if (cls.hierarchy) continue;
      cls.hierarchy = true; found++;
      // The array lists every base depth-first; a direct base is followed by its own numContainedBases entries.
      for (let i = 1; i < entries.length; i += 1 + Math.min(entries[i].contained, entries.length)) { const n = nameAt(entries[i].td); if (n && !cls.bases.includes(n)) cls.bases.push(n); }
      cls.allBases = entries.length - 1;
    }
  }
  // The vtable's slot -1 holds the COL address; the table itself starts right after it.
  for (const s of pe.sections) {
    if (s.exec || !locators.size) continue;
    for (let o = s.raw, end = s.raw + s.rawSize - ptr; o <= end; o += ptr) {
      const v = pe.is64 ? u64(buf, o) - pe.imageBase : ref(o);
      const col = locators.get(v);
      if (!col) continue;
      const va = pe.imageBase + s.va + (o - s.raw) + ptr;
      if (col.offset === 0) col.cls.vtable ??= hex(va); else col.cls.secondaryVtables = (col.cls.secondaryVtables ?? 0) + 1;
    }
  }
  for (const cls of classes.values()) delete cls.hierarchy;
  if (!found) warnings.push('No RTTI complete object locators matched the type descriptors: class names only, no hierarchy.');
  return found;
}

// ------------------------------------------------------------------------------------------------ Itanium RTTI
const isClassTypeName = body => /^(N|St|S[absiod]I|[1-9])/.test(body);

/** `_ZTS…`, `_ZTI…`, `_ZTV…` names in symbol and string tables → class names (source: symbol). */
function scanItaniumSymbols(buf, classes, warnings) {
  let hits = 0;
  for (let at = buf.indexOf('_ZT'); at >= 0; at = buf.indexOf('_ZT', at + 3)) {
    const k = buf[at + 3];
    if (k !== 0x53 && k !== 0x49 && k !== 0x56) continue; // S, I, V
    let end = at + 4;
    while (end < buf.length && end - at < 2048 && ((buf[end] >= 0x30 && buf[end] <= 0x39) || (buf[end] >= 0x41 && buf[end] <= 0x5a) || (buf[end] >= 0x61 && buf[end] <= 0x7a) || buf[end] === 0x5f)) end++;
    const text = buf.toString('latin1', at, end);
    if (!isClassTypeName(text.slice(4))) continue;
    const d = demangle(text);
    if (d.partial || !d.className || d.className.startsWith('__cxxabiv1::')) continue;
    hits++;
    const name = cut(d.className);
    if (!classes.has(name)) {
      if (classes.size >= MAX_CLASSES) { warnings.push(`More than ${MAX_CLASSES} classes: the rest are not listed.`); break; }
      classes.set(name, { name, bases: [], vtable: null, source: 'symbol', offset: at });
    }
  }
  return hits;
}

/** Typeinfo name strings between NULs anywhere in the file (`N3foo3BarE`, `3Foo`). */
function scanTypeinfoStrings(buf, classes) {
  const ok = new Uint8Array(256);
  for (const c of 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789_') ok[c.charCodeAt(0)] = 1;
  let start = -1, found = 0;
  for (let i = 0; i < buf.length; i++) {
    const c = buf[i];
    if (ok[c]) { if (start < 0) start = i; continue; }
    if (c === 0 && start >= 0 && i - start >= 4 && i - start <= 512 && (start === 0 || buf[start - 1] === 0 || buf[start - 1] === 0x2a)) {
      const first = buf[start];
      if (first === 0x4e || first === 0x53 || (first >= 0x31 && first <= 0x39)) {
        const name = typeinfoClassName(buf.toString('latin1', start, i));
        if (name && !name.startsWith('__cxxabiv1::') && classes.size < MAX_CLASSES) {
          found++;
          const known = classes.get(cut(name));
          if (known) { known.source = 'rtti'; known.offset = start; } else classes.set(cut(name), { name: cut(name), bases: [], vtable: null, source: 'rtti', offset: start });
        }
      }
    }
    start = -1;
  }
  return found;
}

const TYPEINFO_KINDS = { _ZTVN10__cxxabiv117__class_type_infoE: 'class', _ZTVN10__cxxabiv120__si_class_type_infoE: 'si', _ZTVN10__cxxabiv121__vmi_class_type_infoE: 'vmi' };
const MAX_RELOCATIONS = 8000000;

/**
 * ELF64: find typeinfo objects { vtable pointer, name pointer, … } in data sections and read their bases.
 * __class_type_info has no base, __si_class_type_info one base pointer at +16, __vmi_class_type_info
 * flags u32 + base count u32 at +16 and then { base pointer, offset_flags } pairs.
 * Returns { records, withKind, reason } and fills `classes`.
 */
function readElfTypeinfo(buf, elf, classes, warnings) {
  const alloc = elf.sections.filter(s => (s.flags & 2) && s.type !== 8 && s.size > 0 && s.addr > 0);
  if (!alloc.length) return { records: 0, reason: 'the ELF has no mapped sections (section headers stripped)' };
  const vaToOff = va => { for (const s of alloc) if (va >= s.addr && va - s.addr < s.size) return s.off + (va - s.addr); return -1; };
  const relative = elf.machine === 62 ? 8 : elf.machine === 183 ? 1027 : -1; // R_X86_64_RELATIVE, R_AARCH64_RELATIVE
  const abs64 = elf.machine === 62 ? 1 : elf.machine === 183 ? 257 : -1; // R_X86_64_64, R_AARCH64_ABS64
  // Symbols: addresses of the three typeinfo vtables and of _ZTV… class vtables.
  const kindByVptr = new Map(), vtableOf = new Map();
  const symbolName = (table, index) => {
    const strtab = elf.sections[table.link], o = table.off + index * 24;
    if (!strtab || o + 24 > table.off + table.size) return null;
    return cString(buf, strtab.off + buf.readUInt32LE(o), 2048);
  };
  for (const table of elf.sections) {
    if (table.type !== 2 && table.type !== 11) continue; // SHT_SYMTAB, SHT_DYNSYM; Elf64_Sym is 24 bytes
    const strtab = elf.sections[table.link];
    if (!strtab) continue;
    for (let o = table.off, end = table.off + table.size - 24, n = 0; o <= end && n < 4000000; o += 24, n++) {
      const value = u64(buf, o + 8);
      if (value <= 0) continue;
      const nameAt = strtab.off + buf.readUInt32LE(o);
      if (nameAt + 4 > buf.length || buf[nameAt] !== 0x5f || buf[nameAt + 1] !== 0x5a || buf[nameAt + 2] !== 0x54 || buf[nameAt + 3] !== 0x56) continue; // _ZTV
      const name = cString(buf, nameAt, 2048);
      if (!name) continue;
      if (TYPEINFO_KINDS[name]) kindByVptr.set(value + 16, TYPEINFO_KINDS[name]); // objects point 2 words into the vtable (past offset-to-top and typeinfo)
      else { const d = demangle(name); if (!d.partial && d.className) vtableOf.set(d.className, value); }
    }
  }
  // Relocations with an explicit addend: the value the loader stores at each slot.
  const relValue = new Map(), relSymbol = new Map();
  let relocations = 0, packed = false;
  for (const s of elf.sections) {
    if (s.type === 19 || /^\.relr\.dyn$|^\.rela?\.dyn$/.test(s.name) && s.type >= 0x60000000) packed = true; // SHT_RELR / Android packed
    if (s.type !== 4) continue; // SHT_RELA: Elf64_Rela { offset u64, info u64 (symbol << 32 | type), addend i64 }
    const symtab = elf.sections[s.link];
    for (let o = s.off, end = s.off + s.size - 24; o <= end; o += 24) {
      if (++relocations > MAX_RELOCATIONS) break;
      const type = buf.readUInt32LE(o + 8);
      if (type === relative) relValue.set(u64(buf, o), u64(buf, o + 16));
      else if (type === abs64 && symtab) {
        const index = buf.readUInt32LE(o + 12), name = symbolName(symtab, index);
        if (!name?.startsWith('_ZT')) continue;
        relSymbol.set(u64(buf, o), name);
        const value = u64(buf, symtab.off + index * 24 + 8); // defined in this file (interposable in a shared library): S + A
        if (value > 0) relValue.set(u64(buf, o), value + u64(buf, o + 16));
      }
    }
  }
  if (relocations > MAX_RELOCATIONS) warnings.push(`More than ${MAX_RELOCATIONS} relocations: the rest were not applied.`);
  const pointer = va => relValue.get(va) ?? u64(buf, vaToOff(va));
  const lowest = Math.min(...alloc.map(s => s.addr)), highest = Math.max(...alloc.map(s => s.addr + s.size));
  const nameCache = new Map();
  const typeName = (va, structural) => {
    if (!(va >= lowest && va < highest)) return null;
    const key = structural ? -va - 1 : va;
    if (nameCache.has(key)) return nameCache.get(key);
    let s = cString(buf, vaToOff(va), 1024);
    if (s?.startsWith('*')) s = s.slice(1); // GCC marks names of internal-linkage types with *
    const name = s ? typeinfoClassName(s, { structural }) : null;
    nameCache.set(key, name);
    return name;
  };
  const records = new Map(); // typeinfo VA → { name, kind, va }
  for (const s of alloc) {
    if ((s.flags & 4) || s.type !== 1 || s.size < 16) continue; // data only: PROGBITS, not executable
    for (let va = Math.ceil(s.addr / 8) * 8, end = s.addr + s.size - 16; va <= end; va += 8) {
      const o = s.off + (va - s.addr);
      const namePtr = relValue.size ? relValue.get(va + 8) ?? u64(buf, o + 8) : u64(buf, o + 8);
      if (namePtr < lowest || namePtr >= highest) continue;
      const symbol = relSymbol.get(va);
      const kind = symbol ? TYPEINFO_KINDS[symbol] ?? null : kindByVptr.get(pointer(va)) ?? null;
      if (symbol && !kind) continue; // relocated against something that is not a typeinfo vtable
      const name = typeName(namePtr, !!kind);
      if (!name || name.startsWith('__cxxabiv1::')) continue;
      if (records.size >= MAX_CLASSES) break;
      records.set(va, { name: cut(name), kind, va, offset: o });
    }
  }
  let withKind = 0, unresolved = 0;
  const baseName = slot => {
    const rec = records.get(pointer(slot));
    if (rec) return rec.name;
    const symbol = relSymbol.get(slot); // base class defined in another library
    const d = symbol?.startsWith('_ZTI') ? demangle(symbol) : null;
    if (d && !d.partial && d.className) return cut(d.className);
    unresolved++; return null;
  };
  for (const rec of records.values()) {
    const cls = classes.get(rec.name) ?? { name: rec.name, bases: [], vtable: null };
    cls.source = 'rtti'; cls.offset = rec.offset;
    classes.set(rec.name, cls);
    if (!rec.kind) continue;
    withKind++;
    const bases = [];
    if (rec.kind === 'si') bases.push(baseName(rec.va + 16));
    else if (rec.kind === 'vmi') {
      const o = vaToOff(rec.va + 16), count = u32(buf, o + 4);
      if (count < 0 || count > 1024) { unresolved++; continue; }
      for (let i = 0; i < count; i++) bases.push(baseName(rec.va + 24 + i * 16));
    }
    cls.bases = [...new Set(bases.filter(Boolean))];
  }
  for (const [name, value] of vtableOf) { const cls = classes.get(cut(name)); if (cls) cls.vtable = hex(value); }
  if (unresolved) warnings.push(`${unresolved} base class pointer(s) did not lead to a typeinfo record in this file.`);
  let reason = null;
  if (records.size && !withKind) reason = 'the typeinfo vtable pointers could not be identified (no __class_type_info symbols or relocations to tell single from multiple inheritance)';
  else if (!records.size) reason = elf.type === 3 && packed ? 'the binary is position-independent and its relocations are packed (RELR/Android), so typeinfo pointers could not be followed' : 'no typeinfo records were found in the data sections';
  return { records: records.size, withKind, reason };
}

// ------------------------------------------------------------------------------------------------ summary
const SYSTEM_WORDS = ['Player', 'Weapon', 'Inventory', 'Network', 'Enemy', 'Camera', 'Physics', 'Render', 'Audio', 'Sound', 'Input', 'Save', 'Level', 'World', 'Scene', 'Entity', 'Component', 'Actor', 'Character', 'Animation', 'Item', 'Quest', 'Menu', 'Hud', 'HUD', 'Script', 'Vehicle', 'Projectile', 'Particle', 'Shader', 'Texture', 'Mesh', 'Game'];
const SYSTEM_RE = new RegExp(`(${SYSTEM_WORDS.join('|')})`);

/** `a::b::Class<x::y>` → ['a::b', 'Class<x::y>'] (the split ignores `::` inside template brackets). */
function splitName(name) {
  let depth = 0, last = -1;
  for (let i = 0; i < name.length - 1; i++) {
    const c = name[i];
    if (c === '<' || c === '(') depth++; else if (c === '>' || c === ')') depth--;
    else if (c === ':' && name[i + 1] === ':' && depth === 0) { last = i; i++; }
  }
  return last < 0 ? ['', name] : [name.slice(0, last), name.slice(last + 2)];
}

function summarise(list) {
  const namespaces = new Map(), children = new Map(), known = new Set(list.map(c => c.name));
  for (const c of list) {
    const ns = splitName(c.name)[0] || '(global)';
    namespaces.set(ns, (namespaces.get(ns) ?? 0) + 1);
    for (const b of c.bases) { if (!children.has(b)) children.set(b, []); children.get(b).push(c.name); }
  }
  const hasBase = new Set(list.filter(c => c.bases.length).map(c => c.name));
  const descendants = root => {
    const seen = new Set([root]), stack = [root];
    while (stack.length) for (const k of children.get(stack.pop()) ?? []) if (!seen.has(k)) { seen.add(k); stack.push(k); }
    return seen.size - 1;
  };
  const roots = [...children.keys()].filter(n => !hasBase.has(n)).map(n => ({ root: n, descendants: descendants(n), ...(known.has(n) ? {} : { external: true }) }));
  roots.sort((a, b) => b.descendants - a.descendants || a.root.localeCompare(b.root));
  const systems = new Map();
  let systemCount = 0;
  for (const c of list) {
    const [ns, leaf] = splitName(c.name);
    if (ns.startsWith('std') || !SYSTEM_RE.test(leaf.replace(/<.*$/, ''))) continue;
    systemCount++;
    const key = ns || '(global)';
    if (!systems.has(key)) systems.set(key, []);
    systems.get(key).push(c.name);
  }
  const sorted = [...namespaces.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  return {
    namespaces: Object.fromEntries(sorted.slice(0, 20)), namespaceCount: sorted.length,
    hierarchies: roots.slice(0, 10),
    engineSystems: { total: systemCount, byNamespace: Object.fromEntries([...systems.entries()].sort((a, b) => b[1].length - a[1].length).slice(0, 12).map(([ns, names]) => [ns, { count: names.length, classes: names.slice(0, 12) }])) },
  };
}

function page(items, limit, offset) {
  const max = Number.isFinite(limit) ? Math.min(500, Math.max(1, Math.floor(limit))) : 50;
  const from = Number.isFinite(offset) ? Math.max(0, Math.floor(offset)) : 0;
  const shown = items.slice(from, from + max);
  return { total: items.length, shown: shown.length, offset: from, ...(from + shown.length < items.length ? { truncated: true } : {}), items: shown };
}

/** Mangled names stored as strings in the file (symbol tables, export tables), for action "demangle". */
function scanMangledNames(buf, cap = 100000) {
  const names = new Map();
  const collect = (needle, accept) => {
    for (let at = buf.indexOf(needle); at >= 0 && names.size < cap; at = buf.indexOf(needle, at + 1)) {
      if (at > 0 && buf[at - 1] !== 0 && buf[at - 1] !== 0x5f) continue; // start of a string (or the extra Mach-O underscore)
      const text = cString(buf, at, 2048);
      if (text && accept(text) && !names.has(text)) names.set(text, at);
    }
  };
  collect('_Z', t => /^_Z[A-Za-z0-9_.$]+$/.test(t) && t.length > 3);
  collect('?', t => /^\?[A-Za-z0-9_?$@<>-]+$/.test(t) && t.includes('@@'));
  return [...names.entries()].map(([name, offset]) => ({ name, offset }));
}

const MAX_WHOLE = 512 * 1024 * 1024;
const ACTIONS = ['summary', 'classes', 'demangle'];

/** re_classes: demangle names, or list the C++ classes (and their bases) a native binary's RTTI describes. */
export async function classesTool({ file, names, action, match, limit, offset } = {}) {
  if (action !== undefined && !ACTIONS.includes(action)) throw new RPError('INVALID_ARGUMENT', `action must be one of ${ACTIONS.join(', ')}.`);
  const matches = compileMatcher(match);
  if (names !== undefined) {
    if (!Array.isArray(names) || names.some(n => typeof n !== 'string')) throw new RPError('INVALID_ARGUMENT', 'names must be an array of mangled name strings.');
    if (names.length > 5000) throw new RPError('TOO_LARGE', 'Give at most 5000 names per call.');
    const rows = names.map(n => demangle(n)).map(d => ({ ...d, name: cut(d.name), demangled: cut(d.demangled, 600) })).filter(d => matches(d.demangled) || matches(d.name));
    const p = page(rows, limit, offset);
    const { items, ...counts } = p;
    return { kind: 'cpp-demangle', ...counts, partial: rows.filter(r => r.partial).length, notMangled: rows.filter(r => r.scheme === null).length, names: items, ...(match ? { match } : {}), next: 'Give re_classes a file to list the classes its RTTI describes; re_binary lists the imports and exports these names come from.' };
  }
  if (!file) throw new RPError('INVALID_ARGUMENT', 'Give file (a PE, ELF or Mach-O binary) or names (an array of mangled C++ names to demangle).');
  const { abs, size } = await requireFile(file);
  if (size > MAX_WHOLE) throw new RPError('TOO_LARGE', 'Files over 512 MiB are not read whole; run re_classes on the individual module instead.');
  if (size < 4) throw new RPError('BAD_FORMAT', 'The file is too small to be a native binary. Give a PE (.exe/.dll), ELF (.so) or Mach-O file.');
  const head = await readAt(abs, 0, 4);
  const container = fileFormat(head);
  if (container === 'unknown') throw new RPError('BAD_FORMAT', 'Not a PE, ELF or Mach-O file (no MZ, \\x7fELF or Mach-O magic). Use re_scan to identify it, or pass names to demangle.');
  const buf = await fs.readFile(abs);
  const warnings = [];
  const answer = { file: abs, size, kind: 'cpp-classes' };

  if ((action ?? 'summary') === 'demangle') {
    const found = scanMangledNames(buf);
    const rows = found.map(f => { const d = demangle(f.name); return { name: cut(f.name), demangled: cut(d.demangled, 600), scheme: d.scheme, ...(d.kind ? { kind: d.kind } : {}), ...(d.partial ? { partial: true } : {}), offset: f.offset }; }).filter(r => matches(r.demangled) || matches(r.name));
    const { items, ...counts } = page(rows, limit, offset);
    return { ...answer, kind: 'cpp-demangle', format: container, ...counts, partial: rows.filter(r => r.partial).length, names: items, ...(match ? { match } : {}), next: 'Use match to narrow to one class or namespace; action "classes" lists the class tree from RTTI.' };
  }

  // MSVC first: its descriptor names cannot be confused with anything else.
  let format = container, compiler = null, hierarchy = 0;
  const pe = container === 'pe' ? parsePe(buf) : null;
  const elf = container === 'elf' ? parseElf(buf) : null;
  if (container === 'pe' && !pe) warnings.push('The PE headers are damaged or truncated: sections could not be mapped, so only names are listed.');
  if (pe) format = pe.is64 ? 'pe64' : 'pe32';
  if (elf) format = `elf${elf.is64 ? 64 : 32}${elf.le ? '' : '-be'}`;
  let classes = scanMsvcDescriptors(buf, warnings);
  if (classes.size) {
    compiler = 'msvc (Microsoft C++ ABI RTTI)';
    if (pe) hierarchy = readMsvcHierarchy(buf, pe, classes, warnings);
    else warnings.push('MSVC type descriptors found, but the file is not a readable PE: class names only, no hierarchy.');
    classes = new Map([...classes.values()].map(c => [c.name, c]));
  } else {
    classes = new Map();
    const symbolHits = scanItaniumSymbols(buf, classes, warnings);
    let structural = null;
    if (elf?.is64 && elf.le && elf.sections.length) structural = readElfTypeinfo(buf, elf, classes, warnings);
    if (structural?.withKind) hierarchy = structural.withKind;
    else {
      const strings = structural?.records ? 0 : scanTypeinfoStrings(buf, classes);
      if (classes.size) {
        const why = structural?.reason ?? (container === 'elf' ? (elf && elf.is64 && elf.le ? 'the ELF has no section headers to map addresses with' : 'only 64-bit little-endian ELF typeinfo records are read') : container === 'macho' ? 'Mach-O typeinfo records are bound at load time and are not followed' : 'Itanium typeinfo records in PE files (MinGW) are not followed');
        warnings.push(`Class names only, no hierarchy: ${why}.`);
      }
      if (!symbolHits && !strings && !classes.size) warnings.push('No C++ RTTI was found: the binary may be built with RTTI off (-fno-rtti, /GR-), be plain C, or be packed/encrypted.');
    }
    if (classes.size) {
      const has = text => buf.indexOf(text) >= 0;
      compiler = container === 'pe' ? 'gcc/clang for Windows (Itanium C++ ABI, e.g. MinGW)' : container === 'macho' ? 'clang (Itanium C++ ABI)' : has('clang version ') ? 'clang (Itanium C++ ABI)' : has('GCC: (') ? 'gcc (Itanium C++ ABI)' : 'gcc or clang (Itanium C++ ABI)';
    }
  }

  const all = [...classes.values()].sort((a, b) => a.name.localeCompare(b.name));
  const counts = { classes: all.length, withBases: all.filter(c => c.bases.length).length, withVtable: all.filter(c => c.vtable).length, hierarchyRecords: hierarchy };
  Object.assign(answer, { format, compiler, counts });
  if ((action ?? 'summary') === 'classes') {
    const rows = all.filter(c => matches(c.name) || c.bases.some(b => matches(b)));
    const { items, ...paging } = page(rows, limit, offset);
    Object.assign(answer, paging, { classes: items.map(c => ({ name: c.name, ...(c.kind ? { kind: c.kind } : {}), bases: c.bases, vtable: c.vtable, source: c.source, offset: c.offset, ...(c.allBases > c.bases.length ? { allBases: c.allBases } : {}), ...(c.secondaryVtables ? { secondaryVtables: c.secondaryVtables } : {}), ...(c.partial ? { partial: true } : {}) })), ...(match ? { match } : {}) });
  } else Object.assign(answer, summarise(all));
  if (warnings.length) answer.warnings = warnings.slice(0, 20);
  answer.next = !all.length ? 'Run re_binary on this file for imports, exports and strings; RTTI is not available here.'
    : (action ?? 'summary') === 'classes' ? 'Use match to follow one hierarchy; re_binary gives the imports and strings around these classes, re_struct can lay out a vtable at the given address.'
      : 'Call re_classes with action "classes" and match set to a namespace or root class to page through the tree.';
  return answer;
}
