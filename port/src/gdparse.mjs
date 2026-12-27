// A GDScript 4 parser: source text → syntax tree for a whole file, with multi-line lambdas, property accessors,
// match patterns and annotations. Precedence and associativity follow the GDScript reference ("as" binds loosest,
// "**" is left-associative, "is" binds tighter than arithmetic). Used by draft-ts.mjs.
// A statement that cannot be read becomes a { k: 'bad' } node with its source text, so the rest of the file still
// parses and nothing disappears.

export class GdSyntaxError extends Error {
  constructor(message, line) { super(message); this.line = line; }
}

const OPS = ['**=', '<<=', '>>=', '...', '**', '<<', '>>', '==', '!=', '<=', '>=', '&&', '||', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', ':=', '->', '..',
  '+', '-', '*', '/', '%', '=', '<', '>', '!', '&', '|', '^', '~', '(', ')', '[', ']', '{', '}', ',', ':', '.', ';', '@'];
const ASSIGN = new Set(['=', '+=', '-=', '*=', '/=', '%=', '**=', '&=', '|=', '^=', '<<=', '>>=']);
const OPERAND_WORDS = new Set(['and', 'or', 'not', 'in', 'is', 'as', 'if', 'else', 'elif', 'while', 'return', 'await', 'match', 'when']);
const RESERVED = new Set(['if', 'elif', 'else', 'for', 'while', 'match', 'break', 'continue', 'pass', 'return', 'class', 'class_name', 'extends', 'is', 'in', 'as', 'and', 'or', 'not', 'signal', 'func', 'static', 'const', 'enum', 'var']);
const ESCAPES = { n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', f: '\f', v: '\v', '"': '"', "'": "'", '\\': '\\' };

function unescape(body, line) {
  return body.replace(/\\(u[0-9a-fA-F]{4}|U[0-9a-fA-F]{6}|\r?\n|[\s\S])/g, (_, e) => {
    if (e[0] === 'u' && e.length === 5 || e[0] === 'U' && e.length === 7) return String.fromCodePoint(parseInt(e.slice(1), 16));
    if (e.endsWith('\n')) return '';
    if (e in ESCAPES) return ESCAPES[e];
    throw new GdSyntaxError(`unknown escape \\${e}`, line);
  });
}

/** Tokens carry their line, the indentation of that line, and `nl` when they start a new (not continued) line. */
export function lex(source) {
  const src = source.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const tokens = [], comments = [];
  let i = 0, line = 1, indent = 0, fresh = true, joined = false;
  const push = (t, v, extra) => { tokens.push({ t, v, line, indent, nl: fresh && !joined, at: i, ...extra }); fresh = false; joined = false; };
  while (i < src.length) {
    const c = src[i];
    if (c === '\n') { i++; line++; indent = 0; fresh = true; continue; }
    if (c === ' ' || c === '\t') { if (fresh && !joined) indent += c === '\t' ? 4 : 1; i++; continue; }
    if (c === '\\' && /^\\[ \t]*\n/.test(src.slice(i, i + 80))) { i = src.indexOf('\n', i) + 1; line++; joined = true; continue; }
    if (c === '#') {
      const end = src.indexOf('\n', i) === -1 ? src.length : src.indexOf('\n', i);
      comments.push({ line, indent, text: src.slice(i, end), own: fresh });
      i = end;
      continue;
    }
    const prefix = /[&^r]/.test(c) && (src[i + 1] === '"' || src[i + 1] === "'") ? c : c === '$' && (src[i + 1] === '"' || src[i + 1] === "'") ? '$' : '';
    if (prefix || c === '"' || c === "'") {
      const from = i + prefix.length, q = src[from], triple = src.startsWith(q.repeat(3), from), open = triple ? 3 : 1;
      let j = from + open;
      while (j < src.length && !src.startsWith(q.repeat(open), j)) { if (src[j] === '\\') j++; else if (src[j] === '\n' && !triple) break; j++; }
      if (!src.startsWith(q.repeat(open), j) || j >= src.length) throw new GdSyntaxError('unterminated string', line);
      const body = src.slice(from + open, j);
      const value = prefix === 'r' ? body : unescape(body, line);
      push(prefix === '$' ? 'node' : 'str', value, prefix && prefix !== '$' ? { prefix } : {});
      line += (src.slice(i, j).match(/\n/g) ?? []).length;
      i = j + open;
      continue;
    }
    const prev = tokens.at(-1);
    const operand = !prev || fresh || (prev.t === 'op' && ![')', ']', '}'].includes(prev.v)) || (prev.t === 'id' && OPERAND_WORDS.has(prev.v));
    let m;
    if (c === '$' || (c === '%' && operand)) {
      m = /^(\$)?(%?[A-Za-z_][\w]*|\.\.|\.)(?:\/(?:%?[A-Za-z_]\w*|\.\.))*/.exec(src.slice(i, i + 2000));
      if (!m) throw new GdSyntaxError('bad node path', line);
      // After "$" a slash always goes on with the path, also with spaces around it: $Arm / Hook (exported scripts read so).
      const more = c === '$' ? /^(?:[ \t]*\/[ \t]*(?:%?[A-Za-z_]\w*|\.\.))*/.exec(src.slice(i + m[0].length, i + 4000))[0] : '';
      push('node', (m[0] + more).replace(/^\$/, '').replace(/[ \t]/g, ''));
      i += m[0].length + more.length;
      continue;
    }
    // A minus right before a number is part of it where a value is expected: -2 ** 2 is 4, but -x ** 2 is -(x ** 2).
    const signed = c === '-' && operand && /[0-9.]/.test(src[i + 1] ?? '') && /^-\.?\d/.test(src.slice(i, i + 3));
    if (signed || /[0-9]/.test(c) || (c === '.' && /[0-9]/.test(src[i + 1] ?? ''))) {
      m = /^-?(?:0[xX][0-9a-fA-F_]+|0[bB][01_]+|(?:\d[\d_]*(?:\.(?!\.)[\d_]*)?|\.\d[\d_]*)(?:[eE][-+]?\d[\d_]*)?)/.exec(src.slice(i, i + 400));
      const text = m[0].replace(/_/g, '');
      push('num', text, { float: !/^-?0[xXbB]/.test(text) && /[.eE]/.test(text) });
      i += m[0].length;
      continue;
    }
    if ((m = /^[\p{L}_][\p{L}\p{N}_]*/u.exec(src.slice(i, i + 400)))) { push('id', m[0]); i += m[0].length; continue; }
    const op = OPS.find(o => src.startsWith(o, i));
    if (!op) throw new GdSyntaxError(`unexpected character ${c}`, line);
    push('op', op);
    i += op.length;
  }
  return { tokens, comments, src };
}

const BIN = Object.assign(Object.create(null), { or: 3, '||': 3, and: 4, '&&': 4, in: 6, 'not in': 6, '==': 7, '!=': 7, '<': 7, '>': 7, '<=': 7, '>=': 7,
  '|': 8, '^': 9, '&': 10, '<<': 11, '>>': 11, '+': 12, '-': 12, '*': 13, '/': 13, '%': 13, '**': 16, is: 17 });
const P_NOT = 5, P_SIGN = 14, P_INVERT = 15, P_AWAIT = 18;

class Parser {
  constructor({ tokens, src }) { this.t = tokens; this.src = src; this.i = 0; this.depth = 0; }
  get cur() { return this.t[this.i]; }
  fail(message) { throw new GdSyntaxError(message, this.cur?.line ?? this.t.at(-1)?.line ?? 1); }
  /** The next token when it still belongs to this statement: inside brackets a new line does not end it. */
  here(o = 0) { const p = this.t[this.i + o]; return p && (this.depth > 0 || !p.nl) ? p : undefined; }
  is(v, o = 0) { const p = this.here(o); return !!p && (p.t === 'op' || p.t === 'id') && p.v === v; }
  eat(v) { if (!this.is(v)) this.fail(`expected ${v}`); return this.t[this.i++]; }
  opt(v) { if (this.is(v)) { this.i++; return true; } return false; }
  id() { const p = this.here(); if (!p || p.t !== 'id') this.fail('expected a name'); this.i++; return p.v; }
  bracket(fn) { this.depth++; try { return fn(); } finally { this.depth--; } }

  // ---------------------------------------------------------------------------------------------- expressions
  /** cast → ternary → binary operators. */
  expr() {
    let e = this.ternary();
    // "as" takes everything on its left; what follows goes on with the result: a as Node2D != null.
    while (this.is('as')) { this.i++; e = this.ternaryRest(this.binRest({ k: 'as', e, type: this.type() }, 3)); }
    return e;
  }
  ternary() { return this.ternaryRest(this.bin(3)); }
  ternaryRest(a) {
    if (!this.is('if')) return a;
    this.i++;
    const c = this.bin(3);
    this.eat('else');
    return { k: 'tern', c, a, b: this.ternary() };
  }
  bin(min) { return this.binRest(this.unary(), min); }
  binRest(left, min) {
    for (;;) {
      const p = this.here();
      if (!p || (p.t !== 'op' && p.t !== 'id')) return left;
      let op = p.v, width = 1;
      if (op === 'not' && this.is('in', 1)) { op = 'not in'; width = 2; }
      const prec = BIN[op];
      if (!prec || prec < min) return left;
      this.i += width;
      if (op === 'is') { const negate = this.opt('not'); left = { k: 'is', e: left, type: this.type(), negate, line: p.line }; continue; }
      op = { '&&': 'and', '||': 'or' }[op] ?? op;
      left = { k: 'bin', op, a: left, b: this.bin(prec + 1), line: p.line };
    }
  }
  unary() {
    const line = this.here()?.line;
    if (this.is('not') || this.is('!')) { this.i++; return { k: 'un', op: 'not', e: this.bin(P_NOT), line }; }
    if (this.is('-') || this.is('+')) { const op = this.t[this.i++].v; return { k: 'un', op, e: this.bin(P_SIGN), line }; }
    if (this.is('~')) { this.i++; return { k: 'un', op: '~', e: this.bin(P_INVERT), line }; }
    if (this.is('await')) { this.i++; return { k: 'await', e: this.bin(P_AWAIT), line }; }
    return this.postfix(this.primary());
  }
  list(close) {
    return this.bracket(() => {
      const out = [];
      while (!this.is(close)) {
        if (!this.cur) this.fail(`missing ${close}`);
        out.push(this.expr());
        if (!this.opt(',') && !this.is(close)) this.fail(`expected , or ${close}`);
      }
      this.i++;
      return out;
    });
  }
  postfix(e) {
    for (;;) {
      const line = this.here()?.line;
      if (this.opt('.')) e = { k: 'attr', e, name: this.id(), line };
      else if (this.opt('(')) e = { k: 'call', f: e, args: this.list(')'), line };
      else if (this.is('[')) { this.i++; const idx = this.bracket(() => { const x = this.expr(); this.eat(']'); return x; }); e = { k: 'index', e, idx, line }; }
      else return e;
    }
  }
  primary() {
    const p = this.here();
    if (!p) this.fail('unexpected end of line');
    this.i++;
    if (p.t === 'num') return { k: 'num', v: p.v, float: p.float };
    if (p.t === 'str') return { k: 'str', v: p.v, prefix: p.prefix };
    if (p.t === 'node') return { k: 'node', path: p.v, line: p.line };
    if (p.t === 'id') {
      if (p.v === 'func') return this.lambda(p);
      if (RESERVED.has(p.v)) { this.i--; this.fail(`unexpected ${p.v}`); }
      return { k: 'name', v: p.v, line: p.line };
    }
    if (p.v === '(') return this.bracket(() => { const e = this.expr(); this.eat(')'); return { k: 'paren', e }; });
    if (p.v === '[') return { k: 'array', items: this.list(']'), line: p.line };
    if (p.v === '{') return this.bracket(() => {
      const pairs = [];
      while (!this.is('}')) {
        if (!this.cur) this.fail('missing }');
        let key = this.expr();
        if (this.opt('=')) { if (key.k !== 'name') this.fail('bad dictionary key'); key = { k: 'str', v: key.v }; } else this.eat(':');
        pairs.push([key, this.expr()]);
        if (!this.opt(',') && !this.is('}')) this.fail('expected , or }');
      }
      this.i++;
      return { k: 'dict', pairs, line: p.line };
    });
    this.i--;
    this.fail(`unexpected ${p.v}`);
  }
  type() {
    let name = this.id();
    while (this.is('.')) { this.i++; name += `.${this.id()}`; }
    if (this.is('[')) {
      this.i++;
      const args = this.bracket(() => { const out = []; while (!this.is(']')) { out.push(this.type()); if (!this.opt(',') && !this.is(']')) this.fail('expected ]'); } this.i++; return out; });
      name += `[${args.join(', ')}]`;
    }
    return name;
  }
  params() {
    this.eat('(');
    return this.bracket(() => {
      const out = [];
      while (!this.is(')')) {
        const rest = this.opt('...');
        const p = { name: this.id(), type: null, init: null, infer: false, rest };
        if (this.opt(':=')) { p.infer = true; p.init = this.expr(); }
        else { if (this.opt(':')) { if (this.is('=')) p.infer = true; else p.type = this.type(); } if (this.opt('=')) p.init = this.expr(); }
        out.push(p);
        if (!this.opt(',') && !this.is(')')) this.fail('expected , or )');
      }
      this.i++;
      return out;
    });
  }
  lambda(start) {
    const name = this.here()?.t === 'id' ? this.id() : null;
    const params = this.params();
    const returns = this.opt('->') ? this.type() : null;
    this.eatAnywhere(':');
    // A lambda body is made of statements, also when the lambda itself sits inside brackets.
    const depth = this.depth;
    this.depth = 0;
    const outer = this.inLambda;
    this.inLambda = true;
    try { return { k: 'lambda', name, params, returns, body: this.suite(this.lineIndent(start)), line: start.line }; } finally { this.depth = depth; this.inLambda = outer; }
  }
  eatAnywhere(v) { const p = this.cur; if (!p || p.v !== v) this.fail(`expected ${v}`); this.i++; }
  lineIndent(tok) { return tok.indent; }

  // ---------------------------------------------------------------------------------------------- statements
  /** After a header's colon: either statements on the same line or an indented block. */
  suite(parentIndent) {
    if (!this.cur) return [];
    if (!this.cur.nl) {
      const out = [];
      do { if (this.atEnd()) break; out.push(this.statement()); } while (this.opt(';'));
      return out;
    }
    if (this.cur.indent <= parentIndent) return [];
    return this.block(this.cur.indent);
  }
  atEnd() { const p = this.cur; return !p || p.nl || (this.inLambda && p.t === 'op' && [')', ']', '}', ','].includes(p.v)); }
  block(indent) {
    const out = [];
    while (this.cur && this.cur.nl && this.cur.indent >= indent && !(this.inLambda && this.cur.t === 'op' && [')', ']', '}', ','].includes(this.cur.v))) {
      out.push(this.guarded(indent));
      while (this.opt(';')) { if (this.atEnd()) break; out.push(this.guarded(indent)); }
      if (this.inLambda && this.cur && !this.cur.nl) break;
    }
    return out;
  }
  /** One statement; on a syntax error keep its source text and go on with the next line of the same or lower indent. */
  guarded(indent) {
    const at = this.i, start = this.cur;
    try {
      const s = this.statement();
      if (!this.atEnd() && !this.is(';')) this.fail(`unexpected ${this.cur.v}`);
      return s;
    } catch (err) {
      if (!(err instanceof GdSyntaxError) || this.inLambda) throw err;
      this.i = at + 1;
      while (this.cur && !(this.cur.nl && this.cur.indent <= indent)) this.i++;
      const end = this.cur ? this.cur.at : this.src.length;
      return { k: 'bad', line: start.line, last: this.t[this.i - 1].line, error: err.message, text: this.src.slice(start.at, end).trimEnd() };
    }
  }
  statement() {
    const start = this.cur, line = start.line;
    const node = this.statementBody(start);
    node.line = line;
    node.last = this.t[this.i - 1].line;
    return node;
  }
  statementBody(start) {
    const annotations = [];
    while (this.cur?.t === 'op' && this.cur.v === '@') {
      this.i++;
      const name = this.id();
      annotations.push({ name, args: this.is('(') ? (this.i++, this.list(')')) : [] });
      if (['tool', 'icon', 'static_unload', 'export_group', 'export_subgroup', 'export_category', 'warning_ignore_start', 'warning_ignore_restore'].includes(name)) return { k: 'annotation', annotations };
    }
    if (!this.cur) return { k: 'annotation', annotations };
    // An annotation may stand on its own line above the declaration.
    const word = this.cur.t === 'id' ? this.cur.v : null;
    this.cur.nl = false;
    const node = this.plain(word, start.indent);
    if (annotations.length) node.annotations = annotations;
    return node;
  }
  plain(word, indent) {
    const head = () => { this.i++; };
    switch (word) {
      case 'pass': case 'break': case 'continue': case 'breakpoint': head(); return { k: word };
      case 'return': head(); return { k: 'return', e: this.atEnd() || this.is(';') ? null : this.expr() };
      case 'if': {
        const arms = [];
        let otherwise = null;
        head();
        const arm = () => { const c = this.expr(); this.eat(':'); arms.push({ c, body: this.suite(indent) }); };
        arm();
        while (this.cur?.nl && this.cur.indent === indent && this.cur.t === 'id' && (this.cur.v === 'elif' || this.cur.v === 'else')) {
          const w = this.cur.v;
          this.cur.nl = false;
          head();
          if (w === 'elif') arm(); else { this.eat(':'); otherwise = this.suite(indent); break; }
        }
        return { k: 'if', arms, otherwise };
      }
      case 'while': { head(); const c = this.expr(); this.eat(':'); return { k: 'while', c, body: this.suite(indent) }; }
      case 'for': {
        head();
        const name = this.id(), type = this.opt(':') ? this.type() : null;
        this.eat('in');
        const it = this.expr();
        this.eat(':');
        return { k: 'for', name, type, it, body: this.suite(indent) };
      }
      case 'match': {
        // `match` is also a String method name; as a statement it is followed by an expression and a colon.
        head();
        const e = this.expr();
        this.eat(':');
        const arms = [];
        const inner = this.cur?.nl ? this.cur.indent : -1;
        while (this.cur?.nl && this.cur.indent === inner && inner > indent) {
          const line = this.cur.line;
          this.cur.nl = false;
          const patterns = [this.pattern()];
          while (this.opt(',')) patterns.push(this.pattern());
          const guard = this.opt('when') ? this.expr() : null;
          this.eat(':');
          arms.push({ patterns, guard, body: this.suite(inner), line });
        }
        return { k: 'match', e, arms };
      }
      case 'static': { head(); const n = this.plain(this.cur?.v, indent); n.static = true; return n; }
      case 'var': case 'const': {
        head();
        const n = { k: word, name: this.id(), type: null, infer: false, init: null };
        if (this.opt(':=')) { n.infer = true; n.init = this.expr(); }
        else {
          if (this.is(':') && !(this.t[this.i + 1]?.nl ?? true) && !['set', 'get'].includes(this.t[this.i + 1].v)) { this.i++; if (this.is('=')) n.infer = true; else n.type = this.type(); }
          if (this.opt('=')) n.init = this.expr();
        }
        if (word === 'var' && this.opt(':')) this.accessors(n, indent);
        return n;
      }
      case 'signal': { head(); return { k: 'signal', name: this.id(), params: this.is('(') ? this.params() : [] }; }
      case 'enum': {
        head();
        const n = { k: 'enum', name: this.is('{') ? null : this.id(), items: [] };
        this.bracket(() => {
          this.eat('{');
          while (!this.is('}')) { n.items.push({ name: this.id(), value: this.opt('=') ? this.expr() : null }); if (!this.opt(',') && !this.is('}')) this.fail('expected , or }'); }
          this.i++;
        });
        return n;
      }
      case 'func': {
        head();
        const n = { k: 'func', name: this.id(), params: this.params(), returns: null };
        if (this.opt('->')) n.returns = this.type();
        // An @abstract function has no body.
        if (this.atEnd()) return { ...n, body: [], abstract: true };
        this.eat(':');
        n.body = this.suite(indent);
        return n;
      }
      case 'class': { head(); const n = { k: 'class', name: this.id(), base: this.opt('extends') ? this.base() : null }; this.eat(':'); n.body = this.suite(indent); return n; }
      case 'class_name': { head(); const n = { k: 'class_name', name: this.id() }; if (this.opt('extends')) n.base = this.base(); return n; }
      case 'extends': head(); return { k: 'extends', base: this.base() };
      default: {
        const target = this.expr();
        const p = this.here();
        if (p?.t === 'op' && ASSIGN.has(p.v)) { this.i++; return { k: 'assign', op: p.v, target, value: this.expr() }; }
        return { k: 'expr', e: target };
      }
    }
  }
  base() { const p = this.here(); if (p?.t === 'str') { this.i++; return { path: p.v }; } return { name: this.type() }; }
  accessors(n, indent) {
    const one = own => {
      const line = this.cur.line, word = this.id();
      if (word !== 'set' && word !== 'get') this.fail(`unexpected ${word}`);
      if (this.opt('=')) { n[word] = { fn: this.id(), line }; return; }
      let param = null;
      if (this.opt('(')) { if (word === 'set') { param = this.id(); if (this.opt(':')) this.type(); } this.eat(')'); }
      this.eat(':');
      n[word] = { param, body: this.suite(own), line };
    };
    if (this.cur && !this.cur.nl) { one(indent); while (this.opt(',')) { if (this.cur?.nl) this.cur.nl = false; one(indent); } return; }
    const inner = this.cur?.indent ?? 0;
    if (inner <= indent) this.fail('expected set or get');
    while (this.cur?.nl && this.cur.indent === inner) { this.cur.nl = false; one(inner); this.opt(','); }
  }
  pattern() {
    if (this.is('var')) { this.i++; return { k: 'bind', name: this.id() }; }
    if (this.is('_')) { this.i++; return { k: 'any' }; }
    if (this.is('[')) {
      this.i++;
      return this.bracket(() => {
        const p = { k: 'parray', items: [], rest: false };
        while (!this.is(']')) { if (this.opt('..')) p.rest = true; else p.items.push(this.pattern()); if (!this.opt(',') && !this.is(']')) this.fail('expected ]'); }
        this.i++;
        return p;
      });
    }
    if (this.is('{')) {
      this.i++;
      return this.bracket(() => {
        const p = { k: 'pdict', pairs: [], rest: false };
        while (!this.is('}')) {
          if (this.opt('..')) p.rest = true;
          else { const key = this.expr(); p.pairs.push([key, this.opt(':') ? this.pattern() : null]); }
          if (!this.opt(',') && !this.is('}')) this.fail('expected }');
        }
        this.i++;
        return p;
      });
    }
    return { k: 'pexpr', e: this.ternary() };
  }
}

/** Parse a whole file. Returns { body, comments, errors }. */
export function parseGdscript(source) {
  const lexed = lex(source);
  const p = new Parser(lexed);
  const body = lexed.tokens.length ? p.block(0) : [];
  const errors = [];
  walkTree(body, n => { if (n.k === 'bad') errors.push({ line: n.line, error: n.error, text: n.text }); });
  return { body, comments: lexed.comments, errors };
}

export function parseExpression(source) {
  const p = new Parser(lex(source));
  if (p.cur) p.cur.nl = false;
  const e = p.expr();
  if (p.cur) p.fail(`unexpected ${p.cur.v}`);
  return e;
}

/** Visit every node of a tree. `visit` may return false to skip a node's children. */
export function walkTree(node, visit) {
  if (Array.isArray(node)) { for (const n of node) walkTree(n, visit); return; }
  if (!node || typeof node !== 'object') return;
  if (node.k && visit(node) === false) return;
  for (const v of Object.values(node)) if (v && typeof v === 'object') walkTree(v, visit);
}
