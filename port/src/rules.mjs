// re_rules: a small YARA-like matcher with a bundled, facts-only rule pack. It answers "which known things are
// in this file": middleware, engines, packers, protection markers (presence only), crypto constants.
// Rules come as JSON or as a practical subset of YARA text. Anything outside the subset is a RULE_SYNTAX error
// with a line number, never a silent mismatch. Files are only read; nothing is unpacked, decrypted or run.
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { RPError, statOrNull, walk, MiB } from './util.mjs';

const BUILTIN_FILE = fileURLToPath(new URL('../knowledge/rules/builtin.json', import.meta.url));
const CHUNK = 16 * MiB;             // files are scanned in pieces of this size
const OVERLAP = 16 * 1024;          // bytes carried over between pieces; no pattern may be longer than half of it
const MAX_PATTERN = 8192;           // longest possible match of one string, in bytes
const MAX_JUMP = 1024;              // largest [n-m] jump in a hex string
const MAX_JUMPS = 16;               // jumps per hex string
const ATOM = 16;                    // bytes of each pattern that go into the multi-pattern automaton
const MAX_STATES = 60000;           // automaton size cap (dense table: 1 KiB per state)
const MAX_REGEX = 512;              // characters in a regular expression
const REGEX_WINDOW = 8 * MiB;       // regular expressions only see this much of the start of a file
const MAX_REGEX_MATCHES = 1000;
const REGEX_TIME_MS = 2000;         // one regular expression on one file; a slower one is stopped and not used again
const REGEX_BUDGET_MS = 30000;      // all regular expressions of one scan together
const MAX_OFFSETS = 1000;           // match offsets remembered per string and file (the count keeps running)
const MAX_RULES = 5000;
const MAX_RULES_FILE = 8 * MiB;
const MAX_FILES = 5000;
const MAX_MATCHES = 20000;
const CAP = 300;

const cap = (s, n = CAP) => (s.length > n ? s.slice(0, n) + '…' : s);
const syntax = (message, line, rule) => new RPError('RULE_SYNTAX', `${line ? `line ${line}: ` : ''}${rule ? `rule ${rule}: ` : ''}${message}`, { ...(line ? { line } : {}), ...(rule ? { rule } : {}) });

function intArg(value, name, fallback, min, max) {
  if (value === undefined || value === null) return fallback;
  if (!Number.isInteger(value) || value < min || value > max) throw new RPError('INVALID_ARGUMENT', `${name} must be a whole number from ${min} to ${max}.`);
  return value;
}

// ================================================================ parsing
const IDENT = /[A-Za-z_][A-Za-z0-9_]*/y;
const STRING_MODIFIERS = new Set(['nocase', 'wide', 'ascii', 'fullword']);
const UNSUPPORTED_MODIFIERS = new Set(['xor', 'base64', 'base64wide', 'private']);
const UNSUPPORTED_WORDS = new Set(['for', 'entrypoint', 'defined', 'contains', 'matches', 'startswith', 'endswith', 'icontains', 'iequals', 'istartswith', 'iendswith']);
const READERS = { uint8: [1, false, false], uint16: [2, false, false], uint32: [4, false, false], uint16be: [2, false, true], uint32be: [4, false, true],
  int8: [1, true, false], int16: [2, true, false], int32: [4, true, false], int16be: [2, true, true], int32be: [4, true, true] };

/** A position in rule text that knows its line, skips blanks and comments, and reads the small pieces. */
class Cursor {
  /** ruleName labels errors; noLines is set for JSON rules, where a line number would mean nothing. */
  constructor(text, line = 1, ruleName = null, noLines = false) { this.s = text; this.i = 0; this.line = line; this.ruleName = ruleName; this.noLines = noLines; }
  fail(message, line = this.line) { return syntax(message, this.noLines ? 0 : line, this.ruleName); }
  get end() { this.skip(); return this.i >= this.s.length; }
  skip() {
    for (;;) {
      const c = this.s[this.i];
      if (c === '\n') { this.line++; this.i++; } else if (c === ' ' || c === '\t' || c === '\r') this.i++;
      else if (c === '/' && this.s[this.i + 1] === '/') { const n = this.s.indexOf('\n', this.i); this.i = n < 0 ? this.s.length : n; }
      else if (c === '/' && this.s[this.i + 1] === '*') {
        const n = this.s.indexOf('*/', this.i + 2);
        if (n < 0) throw this.fail('comment /* is never closed');
        for (let k = this.i; k < n; k++) if (this.s[k] === '\n') this.line++;
        this.i = n + 2;
      } else return;
    }
  }
  peek() { this.skip(); return this.s[this.i]; }
  /** The next word without consuming it. */
  peekWord() { this.skip(); IDENT.lastIndex = this.i; return IDENT.exec(this.s)?.[0] ?? null; }
  word() { const w = this.peekWord(); if (w) this.i += w.length; return w; }
  take(ch) { if (this.peek() === ch) { this.i++; return true; } return false; }
  expect(ch, what) { if (!this.take(ch)) throw this.fail(`expected ${what ?? `"${ch}"`}, found ${this.found()}`); }
  found() { this.skip(); return this.i >= this.s.length ? 'the end of the text' : `"${cap(this.s.slice(this.i, this.i + 20).split('\n')[0], 20)}"`; }
}

/** "text" with the YARA escapes \" \\ \n \r \t \xNN. Returns the bytes. */
function readQuoted(cur) {
  cur.expect('"', 'a quoted string');
  const bytes = [];
  for (;;) {
    const c = cur.s[cur.i];
    if (c === undefined || c === '\n') throw cur.fail('string is never closed with "');
    cur.i++;
    if (c === '"') break;
    if (c !== '\\') { for (const b of Buffer.from(c, c.charCodeAt(0) < 256 ? 'latin1' : 'utf8')) bytes.push(b); continue; }
    const e = cur.s[cur.i++];
    if (e === '"' || e === '\\') bytes.push(e.charCodeAt(0));
    else if (e === 'n') bytes.push(10); else if (e === 'r') bytes.push(13); else if (e === 't') bytes.push(9);
    else if (e === 'x' && /^[0-9A-Fa-f]{2}$/.test(cur.s.slice(cur.i, cur.i + 2))) { bytes.push(parseInt(cur.s.slice(cur.i, cur.i + 2), 16)); cur.i += 2; }
    else throw cur.fail(`unsupported escape \\${e ?? ''} in a string (supported: \\" \\\\ \\n \\r \\t \\xNN)`);
  }
  return Buffer.from(bytes);
}

/** { 4D 5A ?? 4? [2-4] 90 } → tokens: {v, m} for a byte with mask, {min, max} for a jump. */
function readHex(cur) {
  cur.expect('{', '"{" to open a hex string');
  const tokens = [];
  let jumps = 0;
  for (;;) {
    const c = cur.peek();
    if (c === undefined) throw cur.fail('hex string is never closed with }');
    if (c === '}') { cur.i++; break; }
    if (c === '[') {
      const m = /^\[\s*(\d*)\s*(-?)\s*(\d*)\s*\]/.exec(cur.s.slice(cur.i, cur.i + 40));
      if (!m) throw cur.fail('bad jump in a hex string; write [n] or [n-m]');
      if (m[1] === '' || (m[2] && m[3] === '')) throw cur.fail('unbounded jumps ([n-] or [-]) are not supported; give both ends, e.g. [0-64]');
      const min = Number(m[1]), max = m[2] ? Number(m[3]) : min;
      if (max < min) throw cur.fail(`jump [${min}-${max}] has its ends the wrong way round`);
      if (max > MAX_JUMP) throw cur.fail(`jump [${min}-${max}] is too wide; the largest supported jump is ${MAX_JUMP} bytes`);
      if (++jumps > MAX_JUMPS) throw cur.fail(`more than ${MAX_JUMPS} jumps in one hex string are not supported`);
      if (!tokens.length) throw cur.fail('a hex string cannot start with a jump');
      tokens.push({ min, max });
      cur.i += m[0].length;
      continue;
    }
    if (c === '(' || c === '|' || c === ')') throw cur.fail('alternatives ( a | b ) in hex strings are not supported; write one string per alternative');
    if (c === '~') throw cur.fail('the not operator ~ in hex strings is not supported');
    const pair = cur.s.slice(cur.i, cur.i + 2);
    if (!/^[0-9A-Fa-f?]{2}$/.test(pair)) throw cur.fail(`unexpected ${cur.found()} in a hex string; bytes are two hex digits, ?? or a nibble wildcard like 4?`);
    const hi = pair[0] === '?' ? null : parseInt(pair[0], 16), lo = pair[1] === '?' ? null : parseInt(pair[1], 16);
    tokens.push({ v: ((hi ?? 0) << 4) | (lo ?? 0), m: (hi === null ? 0 : 0xf0) | (lo === null ? 0 : 0x0f) });
    cur.i += 2;
  }
  if (!tokens.length) throw cur.fail('empty hex string');
  if (tokens.at(-1).min !== undefined) throw cur.fail('a hex string cannot end with a jump');
  return tokens;
}

/** /regex/flags → { source, flags }; flags i (ignore case) and s (dot matches newline). */
function readRegex(cur) {
  cur.expect('/', '"/" to open a regular expression');
  const start = cur.i;
  let inClass = false;
  for (;; cur.i++) {
    const c = cur.s[cur.i];
    if (c === undefined || c === '\n') throw cur.fail('regular expression is never closed with /');
    if (c === '\\') { cur.i++; continue; }
    if (c === '[') inClass = true; else if (c === ']') inClass = false;
    else if (c === '/' && !inClass) break;
  }
  const source = cur.s.slice(start, cur.i++);
  let flags = '';
  while (/[A-Za-z]/.test(cur.s[cur.i] ?? '')) {
    const f = cur.s[cur.i];
    if (f !== 'i' && f !== 's') throw cur.fail(`regular expression flag "${f}" is not supported (supported: i, s)`);
    if (!flags.includes(f)) flags += f;
    cur.i++;
  }
  return { source, flags };
}

function checkRegex(source, flags, cur) {
  if (!source.length) throw cur.fail('empty regular expression');
  if (source.length > MAX_REGEX) throw cur.fail(`regular expression is ${source.length} characters; the limit is ${MAX_REGEX}`);
  try { return new RegExp(source, `g${flags}`); } catch (e) { throw cur.fail(`regular expression does not compile: ${cap(e.message, 120)}`); }
}

// ---------------------------------------------------------------- condition: tokens → tree
function conditionTokens(cur) {
  const tokens = [];
  for (;;) {
    cur.skip();
    const line = cur.line, c = cur.s[cur.i];
    if (c === undefined || c === '}') break;
    const rest = cur.s.slice(cur.i, cur.i + 80);
    let m;
    if ((m = /^(0x[0-9A-Fa-f]+|\d+)(KB|MB)?/.exec(rest))) {
      if (/^[A-Za-z_.]/.test(rest.slice(m[0].length)) && !rest.slice(m[0].length).startsWith('..')) throw cur.fail(`unsupported number ${cur.found()} (whole numbers, 0x hex, and the KB/MB suffixes are supported)`);
      tokens.push({ t: 'num', v: Number(m[1]) * (m[2] === 'KB' ? 1024 : m[2] === 'MB' ? 1048576 : 1), line });
    } else if ((m = /^([$#])([A-Za-z0-9_]*)(\*?)/.exec(rest))) {
      if (m[1] === '#' && (m[3] || !m[2])) throw cur.fail('write a count as #name, e.g. #a > 2');
      tokens.push({ t: m[1] === '#' ? 'count' : m[3] ? 'wild' : 'str', id: `$${m[2]}`, line });
    } else if ((m = /^(\.\.|==|!=|<=|>=|[()<>,+-])/.exec(rest))) tokens.push({ t: m[1], line });
    else if ((m = /^[A-Za-z_][A-Za-z0-9_]*/.exec(rest))) {
      if (UNSUPPORTED_WORDS.has(m[0])) throw cur.fail(`"${m[0]}" is not supported in conditions`);
      if (rest[m[0].length] === '.' && rest[m[0].length + 1] !== '.') throw cur.fail(`"${m[0]}" is not supported: module fields (pe., elf., math., …) are outside this subset`);
      tokens.push({ t: 'word', w: m[0], line });
    }
    else if (c === '@' || c === '!') throw cur.fail(`match offsets (@a) and lengths (!a) are not supported; use "$a at N" or "$a in (N..M)"`);
    else throw cur.fail(`unsupported ${cur.found()} in a condition`);
    cur.i += m[0].length;
  }
  return tokens;
}

function parseCondition(tokens, stringIds, where) {
  let p = 0;
  const lastLine = tokens.at(-1)?.line ?? where.line;
  const fail = (message, tok = tokens[p]) => where.fail(message, tok?.line ?? lastLine);
  const show = tok => (!tok ? 'the end of the condition' : `"${tok.t === 'word' ? tok.w : tok.t === 'num' ? tok.v : tok.id ?? tok.t}"`);
  const isWord = w => tokens[p]?.t === 'word' && tokens[p].w === w;
  const is = t => tokens[p]?.t === t;
  const eat = (t, what) => { if (!is(t)) throw fail(`expected ${what ?? `"${t}"`}, found ${show(tokens[p])}`); return tokens[p++]; };
  const slot = tok => { const i = stringIds.indexOf(tok.id); if (i < 0) throw fail(`string ${tok.id} is used in the condition but not defined`, tok); return i; };

  function atom() {
    const tok = tokens[p];
    if (is('-')) { p++; return { t: 'sub', a: { t: 'num', v: 0 }, b: atom() }; } // a negative number
    if (is('num')) { p++; return { t: 'num', v: tok.v }; }
    if (is('count')) { p++; return { t: 'count', s: slot(tok) }; }
    if (isWord('filesize')) { p++; return { t: 'filesize' }; }
    if (tok?.t === 'word' && READERS[tok.w]) {
      p++; eat('(', `"(" after ${tok.w}`);
      const a = term();
      eat(')', `")" to close ${tok.w}(`);
      const [size, signed, big] = READERS[tok.w];
      return { t: 'read', size, signed, big, a };
    }
    throw fail(`expected a number, filesize, #count or uintN(offset), found ${show(tok)}${tok?.t === 'word' ? ` ("${tok.w}" is not supported)` : ''}`);
  }
  function term() {
    let left = atom();
    while (is('+') || is('-')) { const op = tokens[p++].t; left = { t: op === '+' ? 'add' : 'sub', a: left, b: atom() }; }
    return left;
  }
  function range() {
    eat('(', '"(" to open a range like (0..1024)');
    const from = term(); eat('..', '".." in a range'); const to = term();
    eat(')', '")" to close the range');
    return [from, to];
  }
  function set() {
    if (isWord('them')) { p++; if (!stringIds.length) throw fail('"them" needs at least one string in the rule'); return stringIds.map((id, i) => i); }
    eat('(', '"them" or a list like ($a, $b*)');
    const picked = new Set();
    for (;;) {
      const tok = tokens[p];
      if (is('str')) { p++; picked.add(slot(tok)); } else if (is('wild')) {
        p++;
        const hits = stringIds.map((id, i) => (id.startsWith(tok.id) ? i : -1)).filter(i => i >= 0);
        if (!hits.length) throw fail(`no string matches ${tok.id}*`, tok);
        for (const i of hits) picked.add(i);
      } else throw fail(`expected a string name like $a or $a*, found ${show(tok)}`);
      if (is(',')) { p++; continue; }
      eat(')', '")" to close the list');
      return [...picked];
    }
  }
  function ofSet(q) {
    eat('word', '"of"');
    const strings = set();
    if (isWord('in') || isWord('at')) throw fail('"… of … in/at" is not supported; test the strings one by one with "$a in (N..M)"');
    return { t: 'of', q, strings };
  }
  function primary() {
    const tok = tokens[p];
    if (!tok) throw fail('the condition ends too early');
    if (is('(')) { p++; const inner = or(); eat(')', '")"'); if (['==', '!=', '<', '<=', '>', '>=', '+', '-'].includes(tokens[p]?.t)) throw fail('arithmetic in parentheses is not supported'); return inner; }
    if (isWord('true') || isWord('false')) { p++; return { t: 'bool', v: tok.w === 'true' }; }
    if ((isWord('any') || isWord('all') || isWord('none')) && tokens[p + 1]?.t === 'word' && tokens[p + 1].w === 'of') { p++; return ofSet(tok.w); }
    if (is('str')) {
      p++;
      const node = { t: 'str', s: slot(tok) };
      if (isWord('at')) { p++; node.at = term(); } else if (isWord('in')) { p++; node.in = range(); }
      return node;
    }
    if (is('wild')) throw fail(`${tok.id}* can only be used in a list: "any of (${tok.id}*)"`);
    const left = term();
    if (isWord('of')) return ofSet(left);
    const op = tokens[p];
    if (!op || !['==', '!=', '<', '<=', '>', '>='].includes(op.t)) throw fail(`expected a comparison (== != < <= > >=) or "of", found ${show(op)}`);
    p++;
    return { t: 'cmp', op: op.t, a: left, b: term() };
  }
  const not = () => (isWord('not') ? (p++, { t: 'not', a: not() }) : primary());
  function and() { let left = not(); while (isWord('and')) { p++; left = { t: 'and', a: left, b: not() }; } return left; }
  function or() { let left = and(); while (isWord('or')) { p++; left = { t: 'or', a: left, b: and() }; } return left; }

  if (!tokens.length) throw fail('the condition is empty');
  const tree = or();
  if (p < tokens.length) throw fail(`unexpected ${show(tokens[p])} after the condition`);
  return tree;
}

// ---------------------------------------------------------------- YARA text
function parseYara(text, pack) {
  const cur = new Cursor(text);
  const rules = [];
  while (!cur.end) {
    cur.ruleName = null;
    const line = (cur.skip(), cur.line);
    const head = cur.word();
    if (head === 'import' || head === 'include') throw cur.fail(`"${head}" is not supported: modules (pe, elf, math, …) and includes are outside this subset`, line);
    if (head === 'private' || head === 'global') throw cur.fail(`"${head}" rules are not supported`, line);
    if (head !== 'rule') throw cur.fail(`expected "rule", found ${head ? `"${head}"` : cur.found()}`, line);
    const name = cur.word();
    if (!name) throw cur.fail(`expected a rule name, found ${cur.found()}`);
    const tags = [];
    if (cur.take(':')) { for (let t; cur.peek() !== '{' && (t = cur.word());) tags.push(t); if (!tags.length) throw cur.fail('expected at least one tag after ":"'); }
    cur.ruleName = name;
    cur.expect('{', '"{" to open the rule body');
    const rule = { name, tags, meta: {}, strings: [], condition: null, conditionText: '', pack, line };
    const section = () => { const w = cur.peekWord(); if (!w) return null; const save = [cur.i, cur.line]; cur.word(); const ok = cur.take(':'); if (!ok) [cur.i, cur.line] = save; return ok ? w : null; };
    let anonymous = 0;
    for (;;) {
      if (cur.take('}')) break;
      const sectionLine = (cur.skip(), cur.line);
      const name2 = section();
      if (name2 === 'meta') {
        for (;;) {
          const w = cur.peekWord();
          if (!w || /^\s*:/.test(cur.s.slice(cur.i + w.length))) break; // the next section starts
          cur.word(); cur.expect('=', `"=" after meta name ${w}`);
          const c = cur.peek();
          if (c === '"') rule.meta[w] = cap(readQuoted(cur).toString('utf8'), 500);
          else { const m = /^(0x[0-9A-Fa-f]+|-?\d+|true|false)\b/.exec(cur.s.slice(cur.i, cur.i + 40)); if (!m) throw cur.fail(`meta value for ${w} must be a quoted string, a whole number, true or false`); rule.meta[w] = m[1] === 'true' ? true : m[1] === 'false' ? false : Number(m[1]); cur.i += m[0].length; }
        }
      } else if (name2 === 'strings') {
        while (cur.peek() === '$') {
          const stringLine = cur.line;
          cur.i++;
          const tail = /^[A-Za-z0-9_]*/.exec(cur.s.slice(cur.i, cur.i + 130))[0];
          cur.i += tail.length;
          const id = tail ? `$${tail}` : `$anonymous_${++anonymous}`; // a bare $ can only be used through "them"
          if (rule.strings.some(s => s.id === id)) throw cur.fail(`string ${id} is defined twice`, stringLine);
          cur.expect('=', `"=" after ${id}`);
          const c = cur.peek();
          const def = { id, line: stringLine };
          if (c === '"') { def.type = 'text'; def.bytes = readQuoted(cur); } else if (c === '{') { def.type = 'hex'; def.tokens = readHex(cur); } else if (c === '/') { def.type = 'regex'; Object.assign(def, readRegex(cur)); } else throw cur.fail(`expected "text", { hex } or /regex/ for ${id}, found ${cur.found()}`);
          for (let w; (w = cur.peekWord()) && !/^\s*:/.test(cur.s.slice(cur.i + w.length));) {
            if (UNSUPPORTED_MODIFIERS.has(w)) throw cur.fail(`string modifier "${w}" is not supported (supported: nocase, wide, ascii, fullword)`);
            if (!STRING_MODIFIERS.has(w)) throw cur.fail(`unexpected "${w}" after string ${id}`);
            cur.word(); def[w] = true;
          }
          rule.strings.push(def);
        }
      } else if (name2 === 'condition') {
        const start = cur.i;
        const tokens = conditionTokens(cur);
        rule.conditionText = text.slice(start, cur.i).replace(/\s+/g, ' ').trim();
        rule.conditionTokens = tokens; rule.conditionLine = sectionLine;
        if (cur.peek() !== '}') throw cur.fail(`expected "}" to close rule ${name}, found ${cur.found()}`);
      } else throw cur.fail(name2 ? `unknown section "${name2}:" (supported: meta, strings, condition)` : `expected meta:, strings:, condition: or "}", found ${cur.found()}`, sectionLine);
    }
    if (!rule.conditionTokens) throw cur.fail(`rule ${name} has no condition`, line);
    rules.push({ rule });
  }
  return rules;
}

// ---------------------------------------------------------------- JSON form
/**
 * JSON rules: { "rules": [ rule, … ] }, an array of rules, or { "packs": { name: { "rules": [ … ] } } }.
 * A rule: { "name", "tags": [], "meta": {}, "strings": { "$a": "text" | { "text", "nocase", "wide", "ascii",
 * "fullword" } | { "hex": "4D 5A ?? [2-4] 90" } | { "regex": "…", "flags": "i" } }, "condition": "any of them" }.
 */
function parseJsonRules(data, pack) {
  const out = [];
  const addList = (list, packName) => {
    if (!Array.isArray(list)) throw syntax('"rules" must be a list of rule objects');
    for (const r of list) {
      const name = r?.name;
      if (!r || typeof r !== 'object' || typeof name !== 'string') throw syntax('every rule needs a "name"');
      const cur = new Cursor('', 1, cap(name, 60), true);
      if (r.tags !== undefined && (!Array.isArray(r.tags) || r.tags.some(t => typeof t !== 'string'))) throw cur.fail('"tags" must be a list of words');
      if (r.meta !== undefined && (!r.meta || typeof r.meta !== 'object' || Array.isArray(r.meta))) throw cur.fail('"meta" must be an object');
      if (r.strings !== undefined && (!r.strings || typeof r.strings !== 'object' || Array.isArray(r.strings))) throw cur.fail('"strings" must be an object of $name → string');
      const rule = { name, tags: [...(r.tags ?? [])], meta: {}, strings: [], pack: packName, line: 0 };
      for (const [k, v] of Object.entries(r.meta ?? {})) if (['string', 'number', 'boolean'].includes(typeof v)) rule.meta[k] = typeof v === 'string' ? cap(v, 500) : v;
      for (const [id, spec] of Object.entries(r.strings ?? {})) {
        if (!/^\$[A-Za-z0-9_]+$/.test(id)) throw cur.fail(`string name "${cap(id, 40)}" must look like $name`);
        const def = { id, line: 0 };
        const s = typeof spec === 'string' ? { text: spec } : spec;
        if (!s || typeof s !== 'object') throw cur.fail(`${id} must be a text or an object with "text", "hex" or "regex"`);
        const known = new Set(['text', 'hex', 'regex', 'flags', ...STRING_MODIFIERS]);
        for (const key of Object.keys(s)) if (!known.has(key)) throw cur.fail(`${id}: "${cap(key, 40)}" is not supported (supported: text, hex, regex, flags, nocase, wide, ascii, fullword)`);
        if (typeof s.text === 'string') { def.type = 'text'; def.bytes = Buffer.from(s.text, [...s.text].every(ch => ch.charCodeAt(0) < 256) ? 'latin1' : 'utf8'); } else if (typeof s.hex === 'string') {
          const inner = new Cursor(`{${s.hex}}`, 1, `${cap(name, 60)}: ${id}`, true);
          def.type = 'hex'; def.tokens = readHex(inner);
        } else if (typeof s.regex === 'string') {
          const flags = s.flags ?? '';
          if (typeof flags !== 'string' || /[^is]/.test(flags)) throw cur.fail(`${id}: regex flags must be "i", "s" or both`);
          def.type = 'regex'; def.source = s.regex; def.flags = flags;
        } else throw cur.fail(`${id} needs "text", "hex" or "regex"`);
        for (const mod of STRING_MODIFIERS) if (s[mod] === true) def[mod] = true;
        rule.strings.push(def);
      }
      const condition = r.condition ?? (rule.strings.length ? 'any of them' : null);
      if (typeof condition !== 'string') throw cur.fail('"condition" must be a text such as "any of them"');
      const condCur = new Cursor(condition, 1, cap(name, 60), true);
      rule.conditionText = condition.replace(/\s+/g, ' ').trim();
      rule.conditionTokens = conditionTokens(condCur);
      if (!condCur.end) throw condCur.fail(`unexpected ${condCur.found()} in the condition`);
      out.push({ rule });
    }
  };
  if (Array.isArray(data)) addList(data, pack);
  else if (data && typeof data === 'object' && data.packs && typeof data.packs === 'object') for (const [name, body] of Object.entries(data.packs)) addList(body?.rules, name);
  else if (data && typeof data === 'object' && 'rules' in data) addList(data.rules, typeof data.pack === 'string' ? data.pack : pack);
  else throw syntax('JSON rules must be {"rules": [...]}, a list of rules, or {"packs": {name: {"rules": [...]}}}');
  return out;
}

// ---------------------------------------------------------------- compile
const FOLD = new Uint8Array(256);
for (let i = 0; i < 256; i++) FOLD[i] = i >= 0x41 && i <= 0x5a ? i + 0x20 : i; // ASCII upper → lower

/** Parsed rules → matcher-ready rules: every string gets a slot, every literal/hex string its patterns. */
function compileRules(parsed) {
  if (parsed.length > MAX_RULES) throw new RPError('TOO_LARGE', `${parsed.length} rules; at most ${MAX_RULES} are loaded at once. Split the file or select packs.`);
  const names = new Set();
  const rules = [], patterns = [], regexes = [];
  let slots = 0;
  for (const { rule } of parsed) {
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(rule.name)) throw syntax(`rule name "${cap(rule.name, 40)}" must be letters, digits and _ (at most 128), not starting with a digit`, rule.line);
    if (names.has(rule.name)) throw syntax(`rule ${rule.name} is defined twice`, rule.line);
    names.add(rule.name);
    const at = line => new Cursor('', line || 1, cap(rule.name, 60), !rule.line);
    for (const def of rule.strings) {
      def.slot = slots++;
      const where = at(def.line);
      if (def.type === 'regex') {
        if (def.wide || def.fullword) throw where.fail(`${def.id}: "wide" and "fullword" are not supported on regular expressions`);
        const flags = def.flags.includes('i') || def.nocase ? `i${def.flags.replace('i', '')}` : def.flags;
        regexes.push({ slot: def.slot, re: checkRegex(def.source, flags, where), rule: rule.name, id: def.id });
        continue;
      }
      if (def.type === 'text') {
        if (def.bytes.length < 2) throw where.fail(`${def.id}: text strings shorter than 2 bytes are not supported`);
        if (def.bytes.length > MAX_PATTERN / 2) throw where.fail(`${def.id}: text strings longer than ${MAX_PATTERN / 2} bytes are not supported`);
        const variants = [];
        if (def.ascii || !def.wide) variants.push([def.bytes, false]);
        if (def.wide) { const w = Buffer.alloc(def.bytes.length * 2); def.bytes.forEach((b, i) => { w[i * 2] = b; }); variants.push([w, true]); } // UTF-16LE of ASCII: a zero after every byte
        for (const [bytes, wide] of variants) {
          // nocase: an ASCII letter matches with bit 5 (0x20, the case bit) ignored
          const tokens = [...bytes].map(b => (def.nocase && ((b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a)) ? { v: b & 0xdf, m: 0xdf } : { v: b, m: 0xff }));
          patterns.push({ slot: def.slot, tokens, atomAt: 0, atom: Buffer.from(bytes.subarray(0, ATOM).map(b => FOLD[b])), fullword: def.fullword ? (wide ? 2 : 1) : 0, wide, maxAfter: bytes.length + 2 });
        }
        continue;
      }
      if (def.nocase || def.wide || def.fullword || def.ascii) throw where.fail(`${def.id}: modifiers are not supported on hex strings`);
      // The automaton looks for the longest run of fully fixed bytes; the rest is checked around each find.
      let best = -1, bestLength = 0, total = 0;
      for (let i = 0; i < def.tokens.length;) {
        const t = def.tokens[i];
        if (t.min !== undefined) { total += t.max; i++; continue; }
        let j = i;
        while (j < def.tokens.length && def.tokens[j].m === 0xff) j++;
        if (j - i > bestLength) { best = i; bestLength = j - i; }
        const stop = Math.max(j, i + 1);
        total += stop - i; i = stop;
      }
      if (bestLength < 2) throw where.fail(`${def.id}: a hex string needs at least 2 fixed bytes in a row (found ${bestLength}); wildcards and jumps alone cannot be searched`);
      if (total > MAX_PATTERN) throw where.fail(`${def.id}: this hex string can span ${total} bytes; the limit is ${MAX_PATTERN}`);
      let maxAfter = 0;
      for (let i = best; i < def.tokens.length; i++) maxAfter += def.tokens[i].max ?? 1;
      const atomLength = Math.min(bestLength, ATOM);
      patterns.push({ slot: def.slot, tokens: def.tokens, atomAt: best, atom: Buffer.from(def.tokens.slice(best, best + atomLength).map(t => FOLD[t.v])), fullword: 0, wide: false, maxAfter });
    }
    const ids = rule.strings.map(s => s.id);
    const tree = parseCondition(rule.conditionTokens, ids, at(rule.conditionLine ?? rule.line));
    // Strings whose position matters: if they overflow MAX_OFFSETS the answer says so.
    const positional = new Set();
    (function visit(n) { if (!n || typeof n !== 'object') return; if (n.t === 'str' && (n.at || n.in)) positional.add(n.s); for (const k of ['a', 'b']) visit(n[k]); })(tree);
    rules.push({ name: rule.name, tags: [...new Set(rule.tags.map(t => String(t)))], meta: rule.meta, pack: rule.pack, strings: rule.strings.map(s => ({ id: s.id, slot: s.slot, type: s.type })), tree, conditionText: rule.conditionText, positional });
  }
  return { rules, patterns, regexes, slots };
}

/**
 * Aho-Corasick over the case-folded atoms, as a dense transition table (one row of 256 per state), so the scan
 * is one table read per input byte whatever the number of rules.
 */
function buildAutomaton(patterns) {
  const atoms = new Map(); // atom bytes → patterns that start their check from it
  for (const p of patterns) { const key = p.atom.toString('latin1'); if (!atoms.has(key)) atoms.set(key, { bytes: p.atom, patterns: [] }); atoms.get(key).patterns.push(p); }
  const list = [...atoms.values()];
  let size = 1;
  for (const a of list) size += a.bytes.length;
  if (size > MAX_STATES) throw new RPError('TOO_LARGE', `These rules need ${size} automaton states; the limit is ${MAX_STATES}. Load fewer rules at once (packs or tags).`);
  const next = new Int32Array(size * 256).fill(-1);
  const terminal = new Int32Array(size).fill(-1); // atom index ending in this state
  let states = 1;
  list.forEach((a, index) => {
    let s = 0;
    for (const b of a.bytes) { const slot = s * 256 + b; if (next[slot] < 0) next[slot] = states++; s = next[slot]; }
    terminal[s] = index;
  });
  const failLink = new Int32Array(states), outLink = new Int32Array(states).fill(-1);
  const hasOut = new Uint8Array(states);
  const queue = new Int32Array(states);
  let head = 0, tail = 0;
  for (let b = 0; b < 256; b++) { const t = next[b]; if (t < 0) next[b] = 0; else queue[tail++] = t; }
  while (head < tail) {
    const s = queue[head++], f = failLink[s];
    outLink[s] = terminal[f] >= 0 ? f : outLink[f];
    hasOut[s] = terminal[s] >= 0 || outLink[s] >= 0 ? 1 : 0;
    for (let b = 0; b < 256; b++) {
      const t = next[s * 256 + b];
      if (t < 0) next[s * 256 + b] = next[f * 256 + b]; else { failLink[t] = next[f * 256 + b]; queue[tail++] = t; }
    }
  }
  return { next, terminal, outLink, hasOut, atoms: list, states };
}

// ---------------------------------------------------------------- matching
// Jumps are tried shortest first. A (token, position) pair that failed once fails again, so it is remembered:
// without that, k jumps of up to n bytes each cost n^k tries.
function forward(buf, tokens, k, pos, failed = new Set()) {
  for (; k < tokens.length; k++) {
    const t = tokens[k];
    if (t.min !== undefined) {
      for (let j = t.min; j <= t.max; j++) {
        const key = (pos + j) * tokens.length + k + 1;
        if (failed.has(key)) continue;
        const r = forward(buf, tokens, k + 1, pos + j, failed);
        if (r >= 0) return r;
        failed.add(key);
      }
      return -1;
    }
    if (pos >= buf.length || (buf[pos] & t.m) !== t.v) return -1;
    pos++;
  }
  return pos;
}
/** Match tokens[k], tokens[k-1], … 0 so that they end just before `pos`; returns the start or -1. */
function backward(buf, tokens, k, pos, failed = new Set()) {
  for (; k >= 0; k--) {
    const t = tokens[k];
    if (t.min !== undefined) {
      for (let j = t.min; j <= t.max; j++) {
        const key = (pos - j) * tokens.length + k; // (token k - 1, position pos - j), offset by one like forward
        if (failed.has(key)) continue;
        const r = backward(buf, tokens, k - 1, pos - j, failed);
        if (r >= 0) return r;
        failed.add(key);
      }
      return -1;
    }
    pos--;
    if (pos < 0 || (buf[pos] & t.m) !== t.v) return -1;
  }
  return pos;
}
const alnum = b => (b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a);

/** Check one pattern around an atom found at `atomStart`; returns [start, end) in the buffer or null. */
function verify(buf, p, atomStart) {
  const end = forward(buf, p.tokens, p.atomAt, atomStart);
  if (end < 0) return null;
  const start = p.atomAt ? backward(buf, p.tokens, p.atomAt - 1, atomStart) : atomStart;
  if (start < 0) return null;
  if (p.fullword === 1 && ((start > 0 && alnum(buf[start - 1])) || (end < buf.length && alnum(buf[end])))) return null;
  if (p.fullword === 2 && ((start > 1 && buf[start - 1] === 0 && alnum(buf[start - 2])) || (end + 1 < buf.length && buf[end + 1] === 0 && alnum(buf[end])))) return null;
  return [start, end];
}

function evaluate(node, ctx) {
  switch (node.t) {
    case 'or': return evaluate(node.a, ctx) || evaluate(node.b, ctx);
    case 'and': return evaluate(node.a, ctx) && evaluate(node.b, ctx);
    case 'not': return !evaluate(node.a, ctx);
    case 'bool': return node.v;
    case 'str': {
      const m = ctx.found(node.s);
      if (!m) return false;
      if (node.at) { const at = number(node.at, ctx); return m.offsets.includes(at); }
      if (node.in) { const lo = number(node.in[0], ctx), hi = number(node.in[1], ctx); return m.offsets.some(o => o >= lo && o <= hi); }
      return true;
    }
    case 'of': {
      let hit = 0;
      for (const s of node.strings) if (ctx.found(s)) hit++;
      if (node.q === 'any') return hit > 0;
      if (node.q === 'all') return hit === node.strings.length;
      if (node.q === 'none') return hit === 0;
      return hit >= number(node.q, ctx);
    }
    case 'cmp': {
      const a = number(node.a, ctx), b = number(node.b, ctx); // NaN (a read past the end) makes every comparison false
      return node.op === '==' ? a === b : node.op === '!=' ? a !== b && a === a && b === b : node.op === '<' ? a < b : node.op === '<=' ? a <= b : node.op === '>' ? a > b : a >= b;
    }
    default: return false;
  }
}
function number(node, ctx) {
  switch (node.t) {
    case 'num': return node.v;
    case 'filesize': return ctx.size;
    case 'count': return ctx.found(node.s)?.count ?? 0;
    case 'add': return number(node.a, ctx) + number(node.b, ctx);
    case 'sub': return number(node.a, ctx) - number(node.b, ctx);
    case 'read': {
      const at = number(node.a, ctx);
      const bytes = Number.isInteger(at) && at >= 0 ? ctx.read(at, node.size) : null;
      if (!bytes) return NaN;
      if (node.size === 1) return node.signed ? bytes.readInt8(0) : bytes[0];
      if (node.size === 2) return node.signed ? (node.big ? bytes.readInt16BE(0) : bytes.readInt16LE(0)) : (node.big ? bytes.readUInt16BE(0) : bytes.readUInt16LE(0));
      return node.signed ? (node.big ? bytes.readInt32BE(0) : bytes.readInt32LE(0)) : (node.big ? bytes.readUInt32BE(0) : bytes.readUInt32LE(0));
    }
    default: return NaN;
  }
}

// A user's /regex/ can backtrack for minutes on the wrong bytes (/(a+)+$/ on 40 a's). JavaScript cannot stop a
// running RegExp, but V8 stops a vm script at its timeout, also inside a regular expression: each one runs there,
// under REGEX_TIME_MS per file and REGEX_BUDGET_MS per scan, so the server keeps answering.
const REGEX_SCRIPT = new vm.Script(`{
  const out = [];
  re.lastIndex = 0;
  for (let m, n = 0; n < max && (m = re.exec(text));) {
    if (!m[0].length) { re.lastIndex++; continue; }
    out.push(m.index, m[0].length); n++;
  }
  out;
}`);
let regexSandbox = null;
/** A fresh per-scan record of the time regular expressions may still use and the ones that were stopped. */
function regexBudget(budgetMs = REGEX_BUDGET_MS, perFileMs = REGEX_TIME_MS) {
  return { budget: budgetMs, left: budgetMs, perFile: perFileMs, stopped: [], skippedFrom: null, file: null };
}
/** Run one regular expression over the text: [index, length, index, length, …]; [] when it was stopped or skipped. */
function runRegex(r, text, state) {
  if (state.stopped.some(s => s.r === r)) return [];
  if (state.left <= 0) { state.skippedFrom ??= state.file; return []; }
  regexSandbox ??= vm.createContext(Object.create(null));
  Object.assign(regexSandbox, { re: r.re, text, max: MAX_REGEX_MATCHES });
  const timeout = Math.max(1, Math.min(state.perFile, Math.ceil(state.left)));
  const t0 = performance.now();
  let timedOut = false;
  try {
    return [...REGEX_SCRIPT.runInContext(regexSandbox, { timeout })];
  } catch (e) {
    if (e?.code !== 'ERR_SCRIPT_EXECUTION_TIMEOUT') throw e;
    timedOut = true;
    state.stopped.push({ r, file: state.file, ms: timeout });
    return [];
  } finally {
    // VM timers may fire a fraction of a millisecond before the wall clock
    // reaches the integer deadline. Charge at least the expired allowance.
    state.left -= Math.max(timedOut ? timeout : 0, performance.now() - t0);
    regexSandbox.text = regexSandbox.re = undefined;
  }
}

/** Scan one file: returns Map(slot → { count, offsets, length, sample, wide, overflow }) and a byte reader. */
function scanFile(abs, size, limitBytes, compiled, automaton, regexState = regexBudget()) {
  const found = new Map();
  const total = Math.min(size, limitBytes);
  const record = (p, start, length, buf, at) => {
    let m = found.get(p.slot);
    if (!m) { m = { count: 0, offsets: [], length, sample: Buffer.from(buf.subarray(at, Math.min(at + Math.min(length, 48), buf.length))), wide: p.wide === true }; found.set(p.slot, m); }
    if (m.offsets.length && m.offsets[m.offsets.length - 1] === start) return; // the same match reached through two atoms
    m.count++;
    if (m.offsets.length < MAX_OFFSETS) m.offsets.push(start); else m.overflow = true;
  };
  const fd = fsSync.openSync(abs, 'r');
  const readInto = (buf, at, position) => { let got = 0; while (got < buf.length - at) { const n = fsSync.readSync(fd, buf, at + got, buf.length - at - got, position + got); if (!n) break; got += n; } return got; };
  const { next, terminal, outLink, hasOut, atoms } = automaton;
  let state = 0, carry = Buffer.alloc(0), pending = [];
  for (let position = 0; ;) {
    const want = Math.min(CHUNK, total - position);
    const buf = Buffer.allocUnsafe(carry.length + want);
    carry.copy(buf, 0);
    const got = readInto(buf, carry.length, position);
    const data = got < want ? buf.subarray(0, carry.length + got) : buf;
    const base = position - carry.length;          // file offset of data[0]
    const last = position + got >= total || got < want;
    const tryAt = (p, atomStart) => {
      if (!last && atomStart + p.maxAfter > data.length) { pending.push([p, base + atomStart]); return; } // needs bytes of the next piece
      const hit = verify(data, p, atomStart);
      if (hit) record(p, base + hit[0], hit[1] - hit[0], data, hit[0]);
    };
    const waiting = pending; pending = [];
    for (const [p, absolute] of waiting) tryAt(p, absolute - base);
    if (position === 0 && compiled.regexes.length) {
      const text = data.latin1Slice(0, Math.min(data.length, REGEX_WINDOW));
      for (const r of compiled.regexes) {
        const hits = runRegex(r, text, regexState);
        for (let k = 0; k < hits.length; k += 2) record(r, hits[k], hits[k + 1], data, hits[k]);
      }
    }
    for (let i = carry.length; i < data.length; i++) {
      state = next[(state << 8) | FOLD[data[i]]];
      if (!hasOut[state]) continue;
      for (let s = state; s >= 0; s = outLink[s]) {
        const index = terminal[s];
        if (index < 0) continue;
        const atom = atoms[index];
        const atomStart = i - atom.bytes.length + 1;
        if (atomStart < 0) continue; // cannot happen: the carry is longer than any atom
        for (const p of atom.patterns) tryAt(p, atomStart);
      }
    }
    if (last) break;
    position += got;
    carry = Buffer.from(data.subarray(Math.max(0, data.length - OVERLAP)));
  }
  const read = (at, length) => {
    if (at + length > size) return null;
    const b = Buffer.alloc(length);
    return readInto(b, 0, at) === length ? b : null;
  };
  return { found, read, close: () => fsSync.closeSync(fd), scanned: total };
}

// ---------------------------------------------------------------- loading
/** Rules text (YARA subset or JSON) → compiled rules. Throws RULE_SYNTAX with a line number where it has one. */
export function compileRuleText(text, pack = 'custom') {
  if (typeof text !== 'string') throw new RPError('INVALID_ARGUMENT', 'rules must be text.');
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const trimmed = body.trimStart();
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    let data;
    try { data = JSON.parse(body); } catch (e) { throw syntax(`the rules look like JSON but do not parse: ${cap(e.message, 160)}`); }
    return parseJsonRules(data, pack);
  }
  return parseYara(body, pack);
}

let builtinCache = null;
async function loadBuiltin() {
  if (builtinCache) return builtinCache;
  let data;
  try { data = JSON.parse(await fs.readFile(BUILTIN_FILE, 'utf8')); } catch (e) { throw new RPError('NOT_FOUND', `The bundled rule pack could not be read (${BUILTIN_FILE}): ${e.message}`); }
  const packs = {};
  for (const [name, body] of Object.entries(data.packs ?? {})) packs[name] = { description: body.description ?? '', rules: body.rules ?? [] };
  return (builtinCache = packs);
}

async function loadRules({ rules, packs, tags }) {
  const parsed = [];
  let source = null;
  const builtin = await loadBuiltin();
  const packNames = Object.keys(builtin);
  if (packs !== undefined && (!Array.isArray(packs) || packs.some(p => typeof p !== 'string'))) throw new RPError('INVALID_ARGUMENT', `packs must be a list with any of: ${packNames.join(', ')}.`);
  for (const p of packs ?? []) if (!builtin[p]) throw new RPError('INVALID_ARGUMENT', `Unknown pack "${cap(p, 40)}". Bundled packs: ${packNames.join(', ')}.`);
  // Bundled packs: all of them by default; with your own rules only the packs you name.
  const usePacks = packs ?? (rules === undefined ? packNames : []);
  for (const name of usePacks) parsed.push(...parseJsonRules({ packs: { [name]: builtin[name] } }, name));
  if (rules !== undefined) {
    if (typeof rules !== 'string' || !rules.trim()) throw new RPError('INVALID_ARGUMENT', 'rules must be the path of a rules file, or the rules text itself.');
    let text = rules;
    if (!/[\n{]/.test(rules)) { // one line without a brace: a path
      const abs = path.resolve(rules);
      const st = await statOrNull(abs);
      if (!st?.isFile()) throw new RPError('NOT_FOUND', `Rules file not found: ${abs}. Give a path, or the rules text itself.`);
      if (st.size > MAX_RULES_FILE) throw new RPError('TOO_LARGE', `Rules file is over ${MAX_RULES_FILE / MiB} MiB: ${abs}`);
      text = await fs.readFile(abs, 'utf8');
      source = abs;
    } else source = 'inline';
    parsed.push(...compileRuleText(text, 'custom'));
  }
  if (tags !== undefined && (!Array.isArray(tags) || !tags.length || tags.some(t => typeof t !== 'string'))) throw new RPError('INVALID_ARGUMENT', 'tags must be a list of tag names.');
  const compiled = compileRules(parsed);
  if (tags) {
    const wanted = new Set(tags.map(t => t.toLowerCase()));
    compiled.rules = compiled.rules.filter(r => r.tags.some(t => wanted.has(t.toLowerCase())) || wanted.has(r.pack.toLowerCase()));
    const slots = new Set(compiled.rules.flatMap(r => r.strings.map(s => s.slot)));
    compiled.patterns = compiled.patterns.filter(p => slots.has(p.slot));
    compiled.regexes = compiled.regexes.filter(p => slots.has(p.slot));
  }
  return { compiled, source, packNames, usedPacks: usePacks };
}

const describe = rule => (typeof rule.meta.description === 'string' ? rule.meta.description : undefined);
function tally(list, keyOf) {
  const counts = {};
  for (const item of list) for (const k of keyOf(item)) counts[k] = (counts[k] ?? 0) + 1;
  return Object.fromEntries(Object.entries(counts).sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)));
}
/** Matched bytes for the answer: text when printable (wide text without its zero bytes), else hex. */
function sampleText(m) {
  let bytes = m.sample;
  if (m.wide) bytes = bytes.filter((b, i) => i % 2 === 0);
  const text = [...bytes].every(b => b >= 0x20 && b <= 0x7e);
  return text ? cap(bytes.toString('latin1'), 60) : `hex:${bytes.subarray(0, 16).toString('hex')}${m.length > 16 ? '…' : ''}`;
}

// ---------------------------------------------------------------- the tool
export async function rulesTool({ path: target, action = 'scan', rules, packs, tags, limit, offset, maxBytes } = {}, { regexTimeMs, regexBudgetMs } = {}) {
  if (!['scan', 'list', 'check'].includes(action)) throw new RPError('INVALID_ARGUMENT', 'action must be "scan", "list" or "check".');
  const max = intArg(limit, 'limit', 50, 1, 1000);
  const skip = intArg(offset, 'offset', 0, 0, 10_000_000);
  const perFile = intArg(maxBytes, 'maxBytes', 512 * MiB, 1024, 64 * 1024 * MiB);

  if (action === 'check') {
    if (rules === undefined) throw new RPError('INVALID_ARGUMENT', 'check needs rules: the path of a rules file, or the rules text itself.');
    const { compiled, source } = await loadRules({ rules, packs: [] });
    buildAutomaton(compiled.patterns);
    return {
      kind: 'rules-check', ok: true, source, counts: { rules: compiled.rules.length, strings: compiled.slots, byTag: tally(compiled.rules, r => r.tags) },
      rules: { total: compiled.rules.length, shown: Math.min(compiled.rules.length, max), ...(compiled.rules.length > max ? { truncated: true } : {}), items: compiled.rules.slice(0, max).map(r => r.name) },
      next: 'The rules are valid for this matcher. Run re_rules with action:"scan", the same rules and a path.',
    };
  }

  const { compiled, source, packNames, usedPacks } = await loadRules({ rules, packs, tags });
  if (action === 'list') {
    const page = compiled.rules.slice(skip, skip + max);
    return {
      kind: 'rules-list', ...(source ? { source } : {}), packs: packNames, usedPacks,
      counts: { rules: compiled.rules.length, byPack: tally(compiled.rules, r => [r.pack]), byTag: tally(compiled.rules, r => r.tags) },
      rules: { total: compiled.rules.length, shown: page.length, offset: skip, ...(skip + page.length < compiled.rules.length ? { truncated: true } : {}),
        items: page.map(r => ({ rule: r.name, pack: r.pack, tags: r.tags, ...(describe(r) ? { description: describe(r) } : {}), strings: r.strings.length, condition: cap(r.conditionText, 200) })) },
      next: 'Run re_rules with action:"scan" and a path; narrow with packs or tags.',
    };
  }

  if (typeof target !== 'string' || !target.trim()) throw new RPError('INVALID_ARGUMENT', 'path is required for a scan: a file or a folder.');
  if (!compiled.rules.length) throw new RPError('INVALID_ARGUMENT', `No rules are selected${tags ? ` by tags ${cap(tags.join(', '), 80)}` : ''}. Use action:"list" to see rules and tags.`);
  const abs = path.resolve(target);
  const st = await statOrNull(abs);
  if (!st) throw new RPError('NOT_FOUND', `Not found: ${abs}`);
  if (!st.isFile() && !st.isDirectory()) throw new RPError('INVALID_ARGUMENT', `Not a file or folder: ${abs}`);
  const automaton = buildAutomaton(compiled.patterns);

  const warnings = [];
  let files;
  if (st.isDirectory()) {
    const tree = await walk(abs, { maxFiles: MAX_FILES });
    files = tree.files.map(f => ({ abs: f.abs, name: f.rel, size: f.size }));
    if (tree.truncated) warnings.push(`The folder holds more than ${MAX_FILES} files; only the first ${MAX_FILES} were scanned. Point at a subfolder for the rest.`);
  } else files = [{ abs, name: abs, size: st.size }];

  const matches = [], partial = [];
  const regexState = regexBudget(regexBudgetMs, regexTimeMs);
  let scannedFiles = 0, bytes = 0, filesWithMatches = 0, dropped = 0;
  for (const f of files) {
    if (!f.size) continue;
    let scan;
    regexState.file = f.name;
    try { scan = scanFile(f.abs, f.size, perFile, compiled, automaton, regexState); } catch (e) { if (warnings.length < 30) warnings.push(`${f.name}: could not be read (${e.code ?? e.message}).`); continue; }
    try {
      scannedFiles++; bytes += scan.scanned;
      if (scan.scanned < f.size && partial.length < 20) partial.push({ file: f.name, size: f.size, scanned: scan.scanned });
      if (f.size > REGEX_WINDOW && compiled.regexes.length && !warnings.some(w => w.startsWith('Regular expressions'))) warnings.push(`Regular expressions only see the first ${REGEX_WINDOW / MiB} MiB of each file; text and hex strings see all of it.`);
      let any = false;
      for (const rule of compiled.rules) {
        const strings = rule.strings.map(s => ({ ...s, m: scan.found.get(s.slot) }));
        // Conditions name strings by their place in the rule; the scan keeps finds by global slot.
        const ctx = { size: f.size, found: index => strings[index].m, read: scan.read };
        if (!evaluate(rule.tree, ctx)) {
          const blind = strings.find(s => s.m?.overflow && rule.positional.has(strings.indexOf(s)));
          if (blind && warnings.length < 30) warnings.push(`${f.name}: rule ${rule.name}: ${blind.id} matched more than ${MAX_OFFSETS} times; "at"/"in" only saw the first ${MAX_OFFSETS}.`);
          continue;
        }
        any = true;
        if (matches.length >= MAX_MATCHES) { dropped++; continue; }
        const hit = strings.filter(s => s.m);
        matches.push({
          rule: rule.name, pack: rule.pack, tags: rule.tags, ...(describe(rule) ? { description: describe(rule) } : {}), file: f.name,
          strings: hit.slice(0, 5).map(s => ({ id: s.id, offset: s.m.offsets[0], length: s.m.length, data: sampleText(s.m), ...(s.m.wide ? { wide: true } : {}), ...(s.m.count > 1 ? { count: s.m.count } : {}) })),
          ...(hit.length > 5 ? { moreStrings: hit.length - 5 } : {}),
        });
      }
      if (any) filesWithMatches++;
    } finally { scan.close(); }
  }
  if (dropped) warnings.push(`${dropped} further matches were dropped (at most ${MAX_MATCHES} per run). Narrow with tags, packs or a subfolder.`);
  for (const s of regexState.stopped.slice(0, 10)) {
    warnings.push(`rule ${s.r.rule}: regular expression ${s.r.id} was stopped after ${s.ms} ms on ${s.file} and not used for the rest of the scan, so the rule may have missed matches. Simplify it (nested repeats such as (a+)+ backtrack without end).`);
  }
  if (regexState.stopped.length > 10) warnings.push(`${regexState.stopped.length - 10} more regular expressions were stopped for taking too long.`);
  if (regexState.skippedFrom !== null) warnings.push(`Regular expressions used up their ${regexState.budget / 1000} s for this scan; from ${regexState.skippedFrom} on they were not run, so rules that need them may have missed matches.`);

  const page = matches.slice(skip, skip + max);
  return {
    kind: 'rules', path: abs, ...(source ? { source } : {}),
    counts: { files: scannedFiles, bytes, rules: compiled.rules.length, matches: matches.length, filesWithMatches },
    byTag: tally(matches, m => m.tags), byRule: Object.fromEntries(Object.entries(tally(matches, m => [m.rule])).slice(0, 40)),
    matches: { total: matches.length, shown: page.length, offset: skip, ...(skip + page.length < matches.length ? { truncated: true } : {}), items: page },
    ...(partial.length ? { partial } : {}),
    ...(warnings.length ? { warnings: warnings.map(w => cap(w)) } : {}),
    note: 'A match says a known marker is present, nothing more; no match does not prove absence (stripped, packed or renamed builds carry fewer markers).',
    next: matches.length
      ? 'Use re_probe on a match\'s file and offset to see the bytes around it; re_binary shows imports and sections that confirm a middleware or packer match.'
      : 'No rule matched. re_binary shows whether the file is packed (which hides markers); re_scan identifies engines from the folder layout.',
  };
}
