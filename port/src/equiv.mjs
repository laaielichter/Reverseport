// port_equiv: does the ported function give the same results as the original?
// Code that compiles, and even code that passes its tests, can still behave differently after a port. Three steps:
//   traps    lines whose operation gives another result in the target language (knowledge/semantics.json)
//   inputs   test inputs taken from the constants in the function, plus a small runner for both languages
//   compare  the two result files, with the smallest failing input and the likely cause
// ReversePort writes the runners and reads their results. It never runs them itself.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { RPError, requireFile, sha256, toPosix, walk } from './util.mjs';
import { stripComments, languageOf } from './symbols.mjs';
import { workspaceDir } from './workspace.mjs';

const KNOWLEDGE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'knowledge', 'semantics.json');
let table = null;
export const semantics = () => (table ??= JSON.parse(fs.readFileSync(KNOWLEDGE, 'utf8')).traps);

/** The replacement for one language pair. Some depend on what the original did. */
const fixFor = (trap, from, to) => { const fix = trap?.fix[to]; return (fix && typeof fix === 'object' ? fix[trap.behaviour[from]] : fix) ?? null; };

export const DIALECTS = ['gdscript', 'godot-csharp', 'unity', 'javascript', 'python', 'cpp'];
const ALIASES = { godot: 'gdscript', gd: 'gdscript', csharp: 'unity', 'c#': 'unity', threejs: 'javascript', 'three.js': 'javascript', typescript: 'javascript', ts: 'javascript', js: 'javascript', web: 'javascript', py: 'python', unreal: 'cpp', 'c++': 'cpp', c: 'cpp' };
const LANGUAGE = { gdscript: 'gdscript', 'godot-csharp': 'csharp', unity: 'csharp', javascript: 'javascript', python: 'python', cpp: 'cpp' };
const MAX_SOURCE = 2 * 1024 * 1024;

export function dialect(value, what = 'to') {
  const key = String(value ?? '').trim().toLowerCase().replace(/@.*$/, '');
  const found = DIALECTS.includes(key) ? key : ALIASES[key];
  if (!found) throw new RPError('INVALID_ARGUMENT', `Unknown ${what} "${value}". Use one of: ${DIALECTS.join(', ')} (or godot, threejs, typescript, unreal).`);
  return found;
}

/** The dialect of a file. C# is Godot C# when it names Godot, otherwise Unity. */
function dialectOfFile(file, text) {
  const language = languageOf(file);
  if (language === 'csharp') return /\busing\s+Godot\b|\bGodot\./.test(text) ? 'godot-csharp' : 'unity';
  return { gdscript: 'gdscript', javascript: 'javascript', typescript: 'javascript', python: 'python', cpp: 'cpp', c: 'cpp' }[language] ?? null;
}

// ---------------------------------------------------------------------------------------------------- traps
/** Names that hold whole numbers, containers or vectors, as far as declarations show it. */
function names(code, d) {
  const ints = new Set(), lists = new Set(), numbers = new Set();
  const each = (re, set) => { for (const m of code.matchAll(re)) set.add(m[1]); };
  if (d === 'gdscript') {
    each(/\b(\w+)\s*:\s*int\b/g, ints);
    each(/\b(?:var|const)\s+(\w+)\s*:?=\s*-?\d+\s*(?:$|[;#])/gm, ints);
    each(/\bfor\s+(\w+)\s+in\s+(?:range\s*\(|\d+\s*:|\w+\.size\(\))/g, ints);
    each(/\b(?:var|const)\s+(\w+)\s*(?::\s*(?:Array|Dictionary|Packed\w+Array)[^=\n]*)?(?::?=\s*[[{]|:\s*(?:Array|Dictionary|Packed\w+Array)\b)/g, lists);
    each(/\b(\w+)\s*:\s*(?:Array|Dictionary|Packed\w+Array)\b/g, lists);
    each(/\b(\w+)\s*:\s*float\b/g, numbers);
  } else if (d === 'python') {
    each(/\b(\w+)\s*:\s*int\b/g, ints);
    each(/^\s*(\w+)\s*=\s*-?\d+\s*$/gm, ints);
    each(/\bfor\s+(\w+)\s+in\s+range\s*\(/g, ints);
    each(/^\s*(\w+)\s*(?::[^=\n]+)?=\s*[[{]/gm, lists);
    each(/\b(\w+)\s*:\s*(?:list|dict|List|Dict)\b/g, lists);
  } else if (d === 'javascript') {
    each(/\b(?:let|const|var)\s+(\w+)\s*=\s*-?\d+\s*[;,\n]/g, ints);
    each(/\b(?:let|const|var)\s+(\w+)\s*(?::[^=\n]+)?=\s*(?:\[|new (?:Array|Map|Set)\b)/g, lists);
  } else {
    each(/\b(?:int|uint|long|short|byte|int32_t|int64_t|size_t|int32)\s+(\w+)\s*(?=[=;,)])/g, ints);
    each(/\b(?:List|Dictionary|HashSet|std::vector|std::map|TArray|TMap)<[^;=(){}]*>\s*&?\s*(\w+)/g, lists);
    each(/\b(?:float|double)\s+(\w+)\s*(?=[=;,)])/g, numbers);
  }
  for (const name of numbers) ints.delete(name);
  return { ints, lists };
}

const OPERAND = String.raw`(?:[A-Za-z_]\w*(?:\.\w+)*(?:\(\s*\))?|\d+(?:\.\d+)?f?)`;
const isInt = (word, known) => /^\d+$/.test(word) || known.has(word) || /(?:\.size\(\)|\.length(?:\(\))?|\.Count|\.Length|\.size)$/.test(word);
const VECTOR_MEMBER = String.raw`(?:\w+\.)*(?:position|global_position|velocity|linear_velocity|scale|global_transform\.origin|transform\.origin|localPosition|localScale|eulerAngles|direction)`;

/** Per trap: how the operation looks in each source language. A function gets (line, facts) and returns true on a hit. */
export const DETECT = {
  'int-division': {
    '*': (line, { ints }) => [...line.matchAll(new RegExp(`(${OPERAND})\\s*(?<![/*])/(?![/=*])\\s*(${OPERAND})`, 'g'))].some(m => isInt(m[1], ints) && isInt(m[2], ints)),
    // Rounding down afterwards gives the same as integer division; rounding up or to the nearest does not.
    javascript: (line, { ints }) => !/\|\s*0\b|Math\.(?:floor|trunc)\(/.test(line) && [...line.matchAll(new RegExp(`(${OPERAND})\\s*(?<![/*])/(?![/=*])\\s*(${OPERAND})`, 'g'))].some(m => isInt(m[1], ints) && isInt(m[2], ints)),
    python: (line, { ints }) => [...line.matchAll(new RegExp(`(${OPERAND})\\s*(?<!/)/(?![/=])\\s*(${OPERAND})`, 'g'))].some(m => isInt(m[1], ints) && isInt(m[2], ints)),
  },
  'floor-division': { python: line => /[\w)\]]\s*\/\/\s*[\w(]/.test(line) },
  'modulo-sign': { '*': line => /[\w)\]]\s*%\s*(?:-?\d|[A-Za-z_(])/.test(line) && !/["']\s*%/.test(line) },
  'round-half': { gdscript: line => /(?<![\w.])round[fi]?\s*\(/.test(line), 'godot-csharp': line => /\b(?:Mathf?|MathF)\.Round(?:ToInt)?\s*\((?![^)]*MidpointRounding)/.test(line), unity: line => /\b(?:Mathf?|MathF)\.Round(?:ToInt)?\s*\((?![^)]*MidpointRounding)/.test(line), javascript: line => /\bMath\.round\s*\(/.test(line), python: line => /(?<![\w.])round\s*\(/.test(line), cpp: line => /(?<![\w.])(?:std::)?l?round[fl]?\s*\(/.test(line) },
  'sign-of-zero': { gdscript: line => /(?<![\w.])sign[fi]?\s*\(/.test(line), 'godot-csharp': line => /\bMathf\.Sign\s*\(/.test(line), unity: line => /\bMathf\.Sign\s*\(/.test(line), javascript: line => /\bMath\.sign\s*\(/.test(line) },
  'lerp-range': { gdscript: line => /(?<![\w.])lerpf?\s*\(|\.lerp\s*\(/.test(line), 'godot-csharp': line => /\bMathf\.Lerp\s*\(|\.Lerp\s*\(/.test(line), unity: line => /\b(?:Mathf|Vector[234]|Color)\.Lerp\s*\(/.test(line), javascript: line => /\bMathUtils\.lerp\s*\(|\.lerp(?:Vectors)?\s*\(/.test(line) },
  'inverse-lerp-range': { gdscript: line => /(?<![\w.])inverse_lerp\s*\(/.test(line), 'godot-csharp': line => /\.InverseLerp\s*\(/.test(line), unity: line => /\bMathf\.InverseLerp\s*\(/.test(line), javascript: line => /\binverseLerp\s*\(/.test(line) },
  'smoothstep-arguments': { gdscript: line => /(?<![\w.])smoothstep\s*\(/.test(line), 'godot-csharp': line => /\.SmoothStep\s*\(/.test(line), unity: line => /\bMathf\.SmoothStep\s*\(/.test(line), javascript: line => /\bMathUtils\.smoothstep\s*\(/.test(line) },
  'random-int-end': { gdscript: line => /\brandi_range\s*\(/.test(line), 'godot-csharp': line => /\bGD\.RandRange\s*\(|\.RandiRange\s*\(/.test(line), unity: (line, { ints }) => { const m = /\bRandom\.Range\s*\(\s*([^,]+),\s*([^)]+)\)/.exec(line); return !!m && !/\d\.\d|\d\.?f\b/.test(m[0]) && [m[1], m[2]].every(x => /^-?\d+$/.test(x.trim()) || ints.has(x.trim()) || /\.(?:Count|Length)$/.test(x.trim())); }, javascript: line => /\bMathUtils\.randInt\s*\(/.test(line), python: line => /\brandint\s*\(/.test(line) },
  'integer-size': { '*': line => /<<\s*(?:3[1-9]|[4-6]\d)\b/.test(line) || [...line.matchAll(/(?<![\w.])(\d{10,}|0[xX][0-9a-fA-F]{8,})(?![\w.])/g)].some(m => Number(m[1]) > 2147483647) || /\bget_ticks_usec\s*\(|(?<![\w.])hash\s*\(|(?<![\w.])randi\s*\(\s*\)/.test(line) },
  'empty-container': { gdscript: (line, { lists }) => condition(line, /\b(?:if|elif|while)\s+(?:not\s+|!)?(\w+)\s*(?::|\band\b|\bor\b)/g, lists), python: (line, { lists }) => condition(line, /\b(?:if|elif|while)\s+(?:not\s+)?(\w+)\s*(?::|\band\b|\bor\b)/g, lists), javascript: (line, { lists }) => condition(line, /\b(?:if|while)\s*\(\s*!?\s*(\w+)\s*(?:\)|&&|\|\|)/g, lists) },
  'container-equality': { '*': (line, { lists }) => [...line.matchAll(/(\w+)\s*(?:===?|!==?)\s*(\w+)/g)].some(m => lists.has(m[1]) && lists.has(m[2])) },
  'vector-alias': { gdscript: line => new RegExp(`\\bvar\\s+\\w+\\s*(?::\\s*\\w+\\s*)?:?=\\s*${VECTOR_MEMBER}\\s*$`).test(line), 'godot-csharp': line => new RegExp(`\\b(?:var|Vector[234]I?)\\s+\\w+\\s*=\\s*(?:\\w+\\.)*(?:Position|GlobalPosition|Velocity|Scale|LinearVelocity)\\s*;`).test(line), unity: line => new RegExp(`\\b(?:var|Vector[234])\\s+\\w+\\s*=\\s*${VECTOR_MEMBER}\\s*;`).test(line), cpp: () => false, javascript: line => new RegExp(`\\b(?:let|const|var)\\s+\\w+\\s*=\\s*${VECTOR_MEMBER}\\s*;?\\s*$`).test(line) },
  'or-returns': { javascript: line => /(?:=(?![=>])|\breturn\b|\(|,)\s*[^=()&|{}]*?[\w)\]]\s*\|\|\s*(?:\d|["'`[{]|[A-Za-z_])/.test(line) && !/^\s*\|\||\b(?:if|while|for)\s*\(|\.(?:startsWith|endsWith|includes|has|test|some|every)\(|[<>]=?|===?|!==?/.test(line.replace(/=>/g, '')), python: line => /(?:=(?!=)|\breturn\b)\s*[\w.()[\]"']+\s+or\s+\S/.test(line) && !/\b(?:if|while|not|and|in|is)\b|[<>]=?|==|!=/.test(line) },
  'lambda-capture': { javascript: (line, { outer }) => /=>|\bfunction\s*\(/.test(line) && changesOuter(line.slice(line.search(/=>|\bfunction\s*\(/)), outer), 'godot-csharp': (line, { outer }) => /=>/.test(line) && changesOuter(line.slice(line.indexOf('=>')), outer), unity: (line, { outer }) => /=>/.test(line) && changesOuter(line.slice(line.indexOf('=>')), outer), gdscript: (line, { outer }) => /\bfunc\s*\(/.test(line) && changesOuter(line.slice(line.search(/\bfunc\s*\(/)), outer) },
  'sort-as-text': { gdscript: line => /\.sort\s*\(\s*\)/.test(line), 'godot-csharp': line => /\.Sort\s*\(\s*\)/.test(line), unity: line => /\.Sort\s*\(\s*\)/.test(line), python: line => /\.sort\s*\(\s*\)|(?<![\w.])sorted\s*\(\s*\w+\s*\)/.test(line), javascript: line => /\.(?:sort|toSorted)\s*\(\s*\)/.test(line) },
  'sort-order-of-equals': { javascript: line => /\.(?:sort|toSorted)\s*\(\s*[^)\s]/.test(line), python: line => /\.sort\s*\(\s*key|(?<![\w.])sorted\s*\([^)]*key\s*=/.test(line) },
  'substring-arguments': { gdscript: line => /\.substr\s*\([^,()]+,/.test(line), 'godot-csharp': line => /\.Substr(?:ing)?\s*\([^,()]+,/.test(line), unity: line => /\.Substring\s*\([^,()]+,/.test(line), cpp: line => /\.substr\s*\([^,()]+,/.test(line), javascript: line => /\.substring\s*\([^,()]+,/.test(line) },
  'number-to-text': { gdscript: line => /(?<![\w.])str\s*\(\s*[\w.]*(?:\d\.\d|time|speed|ratio|percent|delta|scale|float)/i.test(line), javascript: line => /\.toFixed\s*\(/.test(line), python: line => /:\.\d+f\}|%\.\d+f/.test(line) },
};
const condition = (line, re, lists) => [...line.matchAll(re)].some(m => lists.has(m[1]));
/** The body of the lambda that starts at `=>` or `func(`, on this line. */
function lambdaBody(rest) {
  let start = rest.startsWith('=>') ? 2 : 0, depth = 0, i = start;
  for (; i < rest.length; i += 1) {
    if ('([{'.includes(rest[i])) depth += 1;
    else if (')]}'.includes(rest[i])) { depth -= 1; if (depth < 0) break; } else if (!depth && start === 2 && (rest[i] === ',' || rest[i] === ';')) break;
  }
  return rest.slice(start, i);
}
const changesOuter = (rest, outer, body = lambdaBody(rest)) => [...body.matchAll(/(?<![\w.])(\w+)\s*(?:\+\+|--|[-+*/]?=(?![=>]))/g)].some(m => outer.has(m[1]) && !new RegExp(`\\b(?:let|const|var|int|float|bool|string)\\s+${m[1]}\\b`).test(body));

/** Lines of `text` that would silently behave differently in `to`. */
export function findTraps(text, from, to, { max = 5 } = {}) {
  const code = stripComments(text, LANGUAGE[from]);
  const lines = code.split('\n'), shown = text.split('\n');
  const facts = { ...names(code, from), outer: new Set([...code.matchAll(/\b(?:let|var|int|float|bool|string|double|long)\s+(\w+)\s*(?::[^=\n]+)?:?=/g)].map(m => m[1])) };
  const out = [];
  for (const trap of semantics()) {
    const here = trap.behaviour[from], there = trap.behaviour[to];
    if (!here || !there || here === there) continue;
    const detect = DETECT[trap.id]?.[from] ?? DETECT[trap.id]?.['*'];
    if (!detect) continue;
    const hits = [];
    // Text between quotes is not code; keep its length so columns stay right.
    lines.forEach((line, i) => { if (line.length < 400 && detect(line.replace(/"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, q => (q.length > 2 ? '"' + '_'.repeat(q.length - 2) + '"' : q)), facts)) hits.push(i); });
    if (hits.length) out.push({ id: trap.id, title: trap.title, level: trap.level, [from]: here, [to]: there, use: fixFor(trap, from, to), count: hits.length, lines: hits.slice(0, max).map(i => ({ line: i + 1, code: shown[i].trim().slice(0, 140) })) });
  }
  return out;
}

/** Short form for port_unit: what to watch for in this file. Empty for languages without facts. */
export function trapsForUnit(file, text, to, max = 8) {
  let from, goal;
  try { from = dialectOfFile(file, text); goal = dialect(to); } catch { return []; }
  if (!from || from === goal || text.length > MAX_SOURCE) return [];
  return findTraps(text, from, goal, { max: 12 }).sort((a, b) => (b.level === 'high') - (a.level === 'high')).slice(0, max).map(t => ({ what: t.title, source: t[from], target: t[goal], use: t.use, lines: t.lines.map(l => l.line) }));
}

async function trapsAction({ path: target, content, from, to, limit = 5 }) {
  if (!to) throw new RPError('INVALID_ARGUMENT', `Missing to: the language or engine you port to (${DIALECTS.join(', ')}).`);
  const goal = dialect(to);
  if (content) {
    if (!from) throw new RPError('INVALID_ARGUMENT', 'Give from together with content.');
    const source = dialect(from, 'from');
    return report([{ file: '(content)', traps: findTraps(content, source, goal, { max: limit }) }], source, goal, 1);
  }
  if (!target) throw new RPError('INVALID_ARGUMENT', 'Give path (file or folder) or content.');
  const abs = path.resolve(target);
  const stat = await fsp.stat(abs).catch(() => null);
  if (!stat) throw new RPError('NOT_FOUND', `not found: ${abs}`);
  const files = stat.isDirectory() ? (await walk(abs, { maxFiles: 20000 })).files.map(f => ({ abs: f.abs, rel: f.rel })) : [{ abs, rel: path.basename(abs) }];
  const wanted = from ? dialect(from, 'from') : null;
  const found = [];
  let checked = 0, source = wanted;
  for (const f of files) {
    if (!languageOf(f.abs)) continue;
    const text = await fsp.readFile(f.abs, 'utf8').catch(() => null);
    if (text === null || text.length > MAX_SOURCE) continue;
    const own = dialectOfFile(f.abs, text);
    if (!own || (wanted && LANGUAGE[own] !== LANGUAGE[wanted])) continue;
    checked += 1;
    source ??= own;
    const traps = findTraps(text, wanted ?? own, goal, { max: limit });
    if (traps.length) found.push({ file: toPosix(f.rel), traps });
  }
  if (!checked) throw new RPError('UNSUPPORTED', `No source in a supported language in ${abs}. Supported: GDScript, C#, JavaScript, TypeScript, Python, C++.`);
  return report(found, source, goal, checked);
}

function report(files, from, to, checked) {
  const byTrap = {};
  for (const f of files) for (const t of f.traps) byTrap[t.id] = (byTrap[t.id] ?? 0) + t.count;
  files.sort((a, b) => b.traps.length - a.traps.length || (a.file < b.file ? -1 : 1));
  const total = Object.values(byTrap).reduce((n, x) => n + x, 0);
  return { from, to, filesChecked: checked, found: total, byTrap, files: files.slice(0, 40), ...(files.length > 40 ? { moreFiles: files.length - 40 } : {}),
    scope: `Looks for ${semantics().filter(t => t.behaviour[from] && t.behaviour[to] && t.behaviour[from] !== t.behaviour[to]).length} known differences between ${from} and ${to}, by pattern. An empty list does not mean equal behaviour.`,
    next: total ? 'Use the replacement in "use" while porting these lines, then prove the function with port_equiv {action:"inputs", path, function, to}.' : 'Prove the functions that matter with port_equiv {action:"inputs", path, function, to}.' };
}

// ---------------------------------------------------------------------------------------------------- inputs
const KINDS = ['int', 'float', 'bool', 'string', 'vec2', 'vec3'];
const TYPE_KIND = { int: 'int', long: 'int', short: 'int', byte: 'int', int32: 'int', int64_t: 'int', int32_t: 'int', float: 'float', double: 'float', real: 'float', number: 'float', bool: 'bool', boolean: 'bool', str: 'string', string: 'string', fstring: 'string', vector2: 'vec2', vector2f: 'vec2', vector3: 'vec3', fvector: 'vec3', fvector2d: 'vec2' };

/** Reads the header and the body of one function. */
export function readFunction(text, from, name) {
  const code = stripComments(text, LANGUAGE[from]);
  const word = name.replace(/[^\w$]/g, '');
  const heads = from === 'gdscript' ? [`(?:^|\\n)([ \\t]*)(static\\s+)?func\\s+${word}\\s*\\(`]
    : from === 'python' ? [`(?:^|\\n)([ \\t]*)(?:async\\s+)?def\\s+${word}\\s*\\(`]
      : from === 'javascript' ? [`(?:^|\\n)([ \\t]*)(?:export\\s+)?(?:default\\s+)?(?:async\\s+)?function\\s+${word}\\s*\\(`, `(?:^|\\n)([ \\t]*)(?:export\\s+)?(?:const|let|var)\\s+${word}\\s*=\\s*(?:async\\s*)?(?:function\\s*)?\\(`, `(?:^|\\n)([ \\t]*)(?:static\\s+|public\\s+|private\\s+)*${word}\\s*\\(`]
        : [`(?:^|\\n)([ \\t]*)(?:[\\w<>\\[\\],.:*&]+\\s+)+(?:\\w+::)?${word}\\s*\\(`];
  let match = null;
  for (const head of heads) if ((match = new RegExp(head).exec(code))) break;
  if (!match) throw new RPError('NOT_FOUND', `No function ${name} in this source. re_symbols lists the functions of a file.`);
  let at = match.index + match[0].length, depth = 1;
  const start = at;
  while (at < code.length && depth) { if ('([{<'.includes(code[at]) && code[at] !== '<') depth += 1; else if (')]}'.includes(code[at])) depth -= 1; at += 1; }
  const header = code.slice(start, at - 1);
  const indent = match[1].length;
  let body = '';
  if (from === 'gdscript' || from === 'python') {
    const rest = code.slice(at).split('\n');
    body = rest[0];
    for (const line of rest.slice(1)) { if (line.trim() && line.match(/^[ \t]*/)[0].length <= indent) break; body += '\n' + line; }
  } else {
    let level = 0, end = at, opened = false;
    for (; end < code.length; end += 1) { if (code[end] === '{') { level += 1; opened = true; } else if (code[end] === '}') { level -= 1; if (opened && !level) break; } else if (!opened && code[end] === ';') break; }
    body = code.slice(at, end + 1);
  }
  const head = match[0];
  return { params: splitParams(header).map(p => readParam(p, from)), body, isStatic: /\bstatic\b/.test(head), exported: /\bexport\b/.test(head), indented: indent > 0 };
}

function splitParams(header) {
  const parts = [];
  let depth = 0, current = '';
  for (const c of header) { if ('([{<'.includes(c)) depth += 1; if (')]}>'.includes(c)) depth -= 1; if (c === ',' && !depth) { parts.push(current); current = ''; } else current += c; }
  parts.push(current);
  return parts.map(p => p.trim()).filter(p => p && p !== 'self' && p !== 'void' && p !== '/' && p !== '*');
}

function readParam(source, from) {
  const [declared, fallback] = source.split(/:?=(.*)/s).map(x => x?.trim());
  let name, type;
  if (['gdscript', 'python', 'javascript'].includes(from)) { const m = /^(?:\.\.\.)?([\w$]+)\??\s*(?::\s*(.+))?$/.exec(declared); name = m?.[1]; type = m?.[2]; } else { const m = /^(?:(?:const|ref|in|out|params|this)\s+)*([\w.:<>[\]]+(?:\s*[*&])?)\s+(\w+)$/.exec(declared); type = m?.[1]; name = m?.[2]; }
  let kind = TYPE_KIND[String(type ?? '').replace(/^std::/, '').replace(/[\s*&?]+$/, '').toLowerCase()] ?? null;
  if (!type && fallback) kind = /^-?\d+$/.test(fallback) ? 'int' : /^-?\d*\.\d+f?$/.test(fallback) ? 'float' : /^(?:true|false)$/i.test(fallback) ? 'bool' : /^["']/.test(fallback) ? 'string' : null;
  return { name: name ?? declared, type: type ?? null, kind };
}

/** Values worth trying for one parameter: the edges of its type, and both sides of every constant in the function. */
function candidates(kind, body) {
  const constants = [...new Set([...body.matchAll(/(?<![\w.])(\d+(?:\.\d+)?)(?:f\b)?(?![\w.])/g)].map(m => Number(m[1])))].filter(n => n <= 1e12).slice(0, 12);
  const texts = [...new Set([...body.matchAll(/"((?:\\.|[^"\\\n]){0,60})"|'((?:\\.|[^'\\\n]){0,60})'/g)].map(m => m[1] ?? m[2]))].filter(t => !t.includes('\\')).slice(0, 8);
  if (kind === 'bool') return [true, false];
  if (kind === 'string') return [...new Set(['', 'a', 'Abc', ' x ', '0', '12', 'é', '👍ok', ...texts, ...texts.map(t => t.toUpperCase())])];
  if (kind === 'int') return [...new Set([0, 1, -1, 2, -2, 3, -3, 7, -7, 10, 100, ...constants.filter(Number.isInteger).flatMap(n => [n, n - 1, n + 1, -n]), 2147483647, -2147483648])].filter(Number.isSafeInteger);
  const floats = [0, 1, -1, 0.5, -0.5, 1.5, 2.5, -2.5, 0.25, 100, ...constants.flatMap(n => [n, n - 0.5, n + 0.5, -n]), 0.001, 12345.678];
  return [...new Set(floats)];
}

/** Small deterministic generator, so the same request gives the same cases on every computer. */
function random(seed) {
  let a = seed >>> 0;
  return () => { a = (a + 0x6d2b79f5) >>> 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
}

export function makeCases(params, body, { limit = 200, seed = 1, values = {} } = {}) {
  const next = random(seed);
  const pick = list => list[Math.floor(next() * list.length)];
  const vector = n => { const pool = candidates('float', body); return Array.from({ length: n }, () => pick(pool)); };
  const pools = params.map(p => {
    if (values[p.name]) return values[p.name];
    if (p.kind === 'vec2' || p.kind === 'vec3') { const n = p.kind === 'vec2' ? 2 : 3; const axes = Array.from({ length: n }, (_, i) => Array.from({ length: n }, (__, j) => Number(i === j))); return [Array(n).fill(0), Array(n).fill(1), ...axes, ...axes.map(a => a.map(x => -x)), ...Array.from({ length: 10 }, () => vector(n))]; }
    return candidates(p.kind, body);
  });
  const seen = new Set(), cases = [];
  const add = args => { const key = JSON.stringify(args); if (!seen.has(key) && cases.length < limit) { seen.add(key); cases.push(args); } };
  if (!params.length) return [[]];
  const all = pools.reduce((n, pool) => n * pool.length, 1);
  if (all <= limit) { const walkAll = (i, args) => (i === pools.length ? add(args) : pools[i].forEach(v => walkAll(i + 1, [...args, v]))); walkAll(0, []); return cases; }
  // One parameter at a time around a plain starting point, then mixtures.
  const base = pools.map(pool => pool[Math.min(1, pool.length - 1)]);
  add(base);
  const share = Math.floor(limit / 2);
  for (let k = 0; cases.length < share && k < Math.max(...pools.map(p => p.length)); k += 1) pools.forEach((pool, i) => { if (k < pool.length && cases.length < share) add(base.map((v, j) => (j === i ? pool[k] : v))); });
  for (let tries = 0; cases.length < limit && tries < limit * 20; tries += 1) add(pools.map(pick));
  return cases;
}

// Literals keep whole numbers and decimals apart in every language.
const decimal = n => (Number.isInteger(n) ? n.toFixed(1) : String(n));
/** A string literal that is right in JavaScript, Python, GDScript and C#. Some line separators end a string in C#. */
const quoted = (text, d) => JSON.stringify(text).replace(LANGUAGE[d] === 'csharp' ? /[<>\u007f-\uffff]/g : /[<>\u007f-\u009f\u2028\u2029]/g, c => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
function literal(value, kind, d) {
  if (kind === 'vec2' || kind === 'vec3') {
    const parts = value.map(v => (d === 'unity' || d === 'godot-csharp' ? `${decimal(v)}f` : decimal(v))).join(', ');
    const name = kind === 'vec2' ? 'Vector2' : 'Vector3';
    return d === 'gdscript' ? `${name}(${parts})` : LANGUAGE[d] === 'csharp' ? `new ${name}(${parts})` : d === 'javascript' ? `vec(${parts})` : `vec(${parts})`;
  }
  if (typeof value === 'boolean') return d === 'python' ? (value ? 'True' : 'False') : String(value);
  if (typeof value === 'string') return quoted(value, d);
  if (kind === 'float') return LANGUAGE[d] === 'csharp' ? `${decimal(value)}f` : decimal(value);
  return String(value);
}
const valueIn = (value, kind, d) => (Array.isArray(value) && !kind?.startsWith('vec') ? `[${value.map(v => valueIn(v, null, d)).join(', ')}]` : literal(value, kind, d));

function runner(d, { id, fn, params, cases, subject, out }) {
  const row = args => args.map((v, i) => valueIn(v, params[i].kind, d)).join(', ');
  const head = quoted(JSON.stringify({ equiv: id, function: fn, dialect: d }), d);
  if (d === 'javascript') return { file: `run-${d}.mjs`, command: `node run-${d}.mjs`, text: `// Written by port_equiv. Calls ${fn} with ${cases.length} inputs and writes the results as JSON lines.
import { writeFileSync } from 'node:fs';
import * as subject from ${quoted(subject.module, d)};
// For three.js: const vec = (...n) => new THREE[n.length === 2 ? 'Vector2' : 'Vector3'](...n);
const vec = (...n) => (n.length === 2 ? { x: n[0], y: n[1] } : { x: n[0], y: n[1], z: n[2] });
const plain = v => (typeof v === 'number' && !Number.isFinite(v) ? String(v) : typeof v === 'bigint' ? Number(v) : Array.isArray(v) ? v.map(plain) : v && typeof v === 'object' ? (typeof v.x === 'number' ? [v.x, v.y, v.z, v.w].filter(n => typeof n === 'number').map(plain) : Object.fromEntries(Object.entries(v).map(([k, x]) => [k, plain(x)]))) : v === undefined ? null : v);
const cases = [
${cases.map(c => `  [${row(c)}],`).join('\n')}
];
const lines = [${head}];
for (const [i, args] of cases.entries()) {
  try { lines.push(JSON.stringify({ i, r: plain(await subject.${fn}(...args)) })); } catch (e) { lines.push(JSON.stringify({ i, e: String(e?.message ?? e) })); }
}
writeFileSync(${quoted(out, d)}, lines.join('\\n') + '\\n');
` };
  if (d === 'python') return { file: `run_${d}.py`, command: `python3 run_${d}.py`, text: `# Written by port_equiv. Calls ${fn} with ${cases.length} inputs and writes the results as JSON lines.
import importlib.util, json, math

spec = importlib.util.spec_from_file_location("subject", ${quoted(subject.module, d)})
subject = importlib.util.module_from_spec(spec)
spec.loader.exec_module(subject)


def vec(*n):
    return list(n)


def plain(v):
    if isinstance(v, float) and not math.isfinite(v):
        return "NaN" if math.isnan(v) else ("Infinity" if v > 0 else "-Infinity")
    if isinstance(v, (list, tuple)):
        return [plain(x) for x in v]
    if isinstance(v, dict):
        return {str(k): plain(x) for k, x in v.items()}
    if v is None or isinstance(v, (bool, int, float, str)):
        return v
    if hasattr(v, "x") and hasattr(v, "y"):
        return [plain(getattr(v, k)) for k in "xyzw" if hasattr(v, k)]
    return str(v)


CASES = [
${cases.map(c => `    [${row(c)}],`).join('\n')}
]
with open(${quoted(out, d)}, "w", encoding="utf-8") as f:
    f.write(${head} + "\\n")
    for i, args in enumerate(CASES):
        try:
            f.write(json.dumps({"i": i, "r": plain(subject.${fn}(*args))}) + "\\n")
        except Exception as e:
            f.write(json.dumps({"i": i, "e": f"{type(e).__name__}: {e}"}) + "\\n")
` };
  if (d === 'gdscript') return { file: `run_${d}.gd`, command: `godot --headless --path <your project> -s <this file, inside the project>`, text: `# Written by port_equiv. Calls ${fn} with ${cases.length} inputs and writes the results as JSON lines.
# A script error inside ${fn} does not stop this runner: Godot prints it, and the result is null.
extends SceneTree

const CASES := [
${cases.map(c => `\t[${row(c)}],`).join('\n')}
]


func _init() -> void:
	var subject = load(${quoted(subject.module, d)}).new()
	var out := FileAccess.open(${quoted(out, d)}, FileAccess.WRITE)
	out.store_line(${head})
	for i in CASES.size():
		var result = subject.callv(${quoted(fn, d)}, CASES[i])
		out.store_line(JSON.stringify({"i": i, "r": _plain(result)}, "", true, true))
	out.close()
	if subject is Node:
		subject.free()
	quit()


func _plain(v):
	match typeof(v):
		TYPE_FLOAT:
			if is_nan(v):
				return "NaN"
			if is_inf(v):
				return "Infinity" if v > 0.0 else "-Infinity"
			return v
		TYPE_VECTOR2, TYPE_VECTOR2I:
			return [v.x, v.y]
		TYPE_VECTOR3, TYPE_VECTOR3I:
			return [v.x, v.y, v.z]
		TYPE_ARRAY, TYPE_PACKED_INT32_ARRAY, TYPE_PACKED_INT64_ARRAY, TYPE_PACKED_FLOAT32_ARRAY, TYPE_PACKED_FLOAT64_ARRAY, TYPE_PACKED_STRING_ARRAY:
			var list := []
			for item in v:
				list.append(_plain(item))
			return list
		TYPE_DICTIONARY:
			var dict := {}
			for key in v:
				dict[str(key)] = _plain(v[key])
			return dict
		TYPE_NIL, TYPE_BOOL, TYPE_INT, TYPE_STRING:
			return v
	return str(v)
` };
  if (LANGUAGE[d] === 'csharp') return { file: 'PortEquiv.cs', command: d === 'unity' ? 'Put the file in Assets/Editor and choose Tools > PortEquiv in the Unity menu.' : 'Add the file to the project and call PortEquiv.Run() once, for example from _Ready() of a test scene.', text: `// Written by port_equiv. Calls ${fn} with ${cases.length} inputs and writes the results as JSON lines.
using System;
using System.Collections;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Text;
using ${d === 'unity' ? 'UnityEngine' : 'Godot'};

public static class PortEquiv
{
    static readonly Func<object>[] Cases =
    {
${cases.map(c => `        () => ${subject.instance}.${fn}(${row(c)}),`).join('\n')}
    };
${d === 'unity' ? '\n    [UnityEditor.MenuItem("Tools/PortEquiv")]' : ''}
    public static void Run()
    {
        var lines = new List<string> { ${head} };
        for (int i = 0; i < Cases.Length; i++)
        {
            try { lines.Add("{\\"i\\":" + i + ",\\"r\\":" + Plain(Cases[i]()) + "}"); }
            catch (Exception e) { lines.Add("{\\"i\\":" + i + ",\\"e\\":" + Text(e.GetType().Name + ": " + e.Message) + "}"); }
        }
        File.WriteAllLines(${quoted(out, d)}, lines);
    }

    static string Number(double v) => double.IsNaN(v) ? "\\"NaN\\"" : double.IsInfinity(v) ? (v > 0 ? "\\"Infinity\\"" : "\\"-Infinity\\"") : v.ToString("R", CultureInfo.InvariantCulture);

    static string Plain(object v)
    {
        switch (v)
        {
            case null: return "null";
            case bool b: return b ? "true" : "false";
            case float f: return Number(f);
            case double d: return Number(d);
            case string s: return Text(s);
            case Vector2 p: return "[" + Number(p.${d === 'unity' ? 'x' : 'X'}) + "," + Number(p.${d === 'unity' ? 'y' : 'Y'}) + "]";
            case Vector3 p: return "[" + Number(p.${d === 'unity' ? 'x' : 'X'}) + "," + Number(p.${d === 'unity' ? 'y' : 'Y'}) + "," + Number(p.${d === 'unity' ? 'z' : 'Z'}) + "]";
            case IDictionary map:
                var pairs = new List<string>();
                foreach (DictionaryEntry e in map) pairs.Add(Text(Convert.ToString(e.Key, CultureInfo.InvariantCulture)) + ":" + Plain(e.Value));
                return "{" + string.Join(",", pairs) + "}";
            case IEnumerable list:
                var items = new List<string>();
                foreach (var item in list) items.Add(Plain(item));
                return "[" + string.Join(",", items) + "]";
            case IConvertible n when n.GetTypeCode() >= TypeCode.SByte && n.GetTypeCode() <= TypeCode.Decimal: return n.ToString(CultureInfo.InvariantCulture);
            default: return Text(v.ToString());
        }
    }

    static string Text(string s)
    {
        var b = new StringBuilder("\\"");
        foreach (char c in s) { if (c == '"' || c == '\\\\') b.Append('\\\\').Append(c); else if (c < 32 || c > 126) b.Append("\\\\u").Append(((int)c).ToString("x4")); else b.Append(c); }
        return b.Append('"').ToString();
    }
}
` };
  return null;
}

async function inputsAction({ path: file, function: fn, from, to, target, targetFunction, params: given, limit = 200, seed = 1 }) {
  if (!file || !fn) throw new RPError('INVALID_ARGUMENT', 'inputs needs path (the original source file) and function (its name).');
  // The names go into the runners as code.
  for (const [key, name] of [['function', fn], ['targetFunction', targetFunction]]) if (name !== undefined && !/^[A-Za-z_$][\w$]*$/.test(name)) throw new RPError('INVALID_ARGUMENT', `${key} must be one plain name, such as get_damage.`);
  const { abs } = await requireFile(file);
  const source = await fsp.readFile(abs, 'utf8');
  const origin = from ? dialect(from, 'from') : dialectOfFile(abs, source);
  if (!origin) throw new RPError('UNSUPPORTED', `Cannot tell the language of ${path.basename(abs)}. Give from: ${DIALECTS.join(', ')}.`);
  const goal = to ? dialect(to) : null;
  const read = readFunction(source, origin, fn);
  const values = {};
  for (const [name, spec] of Object.entries(given ?? {})) {
    const param = read.params.find(p => p.name === name);
    if (!param) throw new RPError('INVALID_ARGUMENT', `${fn} has no parameter ${name}. It has: ${read.params.map(p => p.name).join(', ') || 'none'}.`);
    if (Array.isArray(spec)) { if (!spec.length) throw new RPError('INVALID_ARGUMENT', `params.${name} is an empty list.`); values[name] = spec; param.kind ??= typeof spec[0] === 'number' ? (spec.every(Number.isInteger) ? 'int' : 'float') : typeof spec[0] === 'boolean' ? 'bool' : 'string'; } else if (KINDS.includes(spec)) param.kind = spec; else throw new RPError('INVALID_ARGUMENT', `params.${name} must be a list of values or one of: ${KINDS.join(', ')}.`);
  }
  const unknown = read.params.filter(p => !p.kind);
  if (unknown.length) throw new RPError('INVALID_ARGUMENT', `The type of ${unknown.map(p => p.name).join(', ')} is not declared. Pass params, for example {"${unknown[0].name}":"float"} (${KINDS.join(', ')}) or a list of values.`);
  const cases = makeCases(read.params, read.body, { limit, seed, values });
  const id = sha256(JSON.stringify([fn, read.params, cases])).slice(0, 12);
  const dir = await workspaceDir('equiv', id);
  const traps = goal ? findTraps(read.body, origin, goal, { max: 3 }).map(({ lines: _, ...t }) => t) : [];
  await fsp.writeFile(path.join(dir, 'cases.json'), JSON.stringify({ id, function: fn, source: abs, from: origin, to: goal, params: read.params, seed, cases, traps: traps.map(t => t.id), divisors: [...new Set([...read.body.matchAll(/%\s*(\d+(?:\.\d+)?)/g)].map(m => Number(m[1])))].filter(Boolean) }, null, 1));
  const runners = [];
  const write = async (d, role, where, name) => {
    const out = path.join(dir, `${role}.jsonl`);
    const moduleDefault = { gdscript: 'res://path/to/script.gd', javascript: './path/to/module.mjs', python: 'path/to/module.py' }[d];
    const cls = where ? path.basename(where).replace(/\..*$/, '') : 'YourClass';
    const made = runner(d, { id, fn: name, params: read.params, cases, out: toPosix(out), subject: { module: where ? (d === 'gdscript' ? resPath(where) ?? moduleDefault : d === 'javascript' ? pathToFileURL(where).href : toPosix(where)) : moduleDefault, instance: role === 'original' && !read.isStatic ? `new ${safeIdentifier(cls)}()` : safeIdentifier(cls) } });
    if (!made) { runners.push({ role, dialect: d, runner: null, note: `No runner for ${d}. Call ${name} with the inputs in cases.json and write one line {"i":0,"r":<result>} for each.` }); return; }
    const place = path.join(dir, `${role}-${made.file}`);
    await fsp.writeFile(place, made.text);
    runners.push({ role, dialect: d, runner: place, run: made.command.replace(made.file, path.basename(place)), results: out, ...(where ? {} : { edit: `Set the path or class of the ported ${name} at the top.` }) });
  };
  await write(origin, 'original', abs, fn);
  if (goal) await write(goal, 'port', target ? path.resolve(target) : null, targetFunction ?? fn);
  if (origin === 'javascript' && !read.exported) runners[0].edit = `${fn} is not exported: export it, or point the runner at a module that does.`;
  return { id, function: fn, from: origin, to: goal, params: read.params.map(p => ({ name: p.name, kind: p.kind })), cases: cases.length, seed, folder: dir, runners, traps,
    note: 'ReversePort does not run these files. Check them, then run them yourself; they call your code.',
    next: `Run both runners, then port_equiv {action:"compare", id:"${id}"}.` };
}
const safeIdentifier = s => s.replace(/[^\w]/g, '_').replace(/^(\d)/, '_$1');
function resPath(file) {
  for (let dir = path.dirname(file); ; dir = path.dirname(dir)) { if (fs.existsSync(path.join(dir, 'project.godot'))) return `res://${toPosix(path.relative(dir, file))}`; if (path.dirname(dir) === dir) return null; }
}

// ---------------------------------------------------------------------------------------------------- compare
async function readResults(file, id) {
  const { abs } = await requireFile(file, 'result file');
  const rows = new Map();
  let head = null;
  for (const [n, line] of (await fsp.readFile(abs, 'utf8')).split('\n').entries()) {
    if (!line.trim()) continue;
    let row;
    try { row = JSON.parse(line); } catch { throw new RPError('BAD_FORMAT', `${path.basename(abs)} line ${n + 1} is not JSON. Run the runner again.`); }
    if (row.equiv) head = row; else if (Number.isInteger(row.i)) rows.set(row.i, row);
  }
  if (head && head.equiv !== id) throw new RPError('INVALID_ARGUMENT', `${path.basename(abs)} holds results for other inputs (${head.equiv}). Run the runners of ${id} again.`);
  return rows;
}

const asNumber = v => (typeof v === 'number' ? v : v === 'NaN' ? NaN : v === 'Infinity' ? Infinity : v === '-Infinity' ? -Infinity : null);
function same(a, b, abs, rel) {
  const x = asNumber(a), y = asNumber(b);
  if (x !== null && y !== null) return Object.is(x, y) || x === y || (Number.isNaN(x) && Number.isNaN(y)) || Math.abs(x - y) <= Math.max(abs, rel * Math.max(Math.abs(x), Math.abs(y)));
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((v, i) => same(v, b[i], abs, rel));
  if (a && b && typeof a === 'object' && typeof b === 'object') { const keys = Object.keys(a); return keys.length === Object.keys(b).length && keys.every(k => Object.hasOwn(b, k) && same(a[k], b[k], abs, rel)); }
  return a === b;
}

const close = (a, b) => Math.abs(a - b) <= 1e-6 * Math.max(1, Math.abs(a), Math.abs(b));
/** What each trap does to a result. `f` holds the numbers of one failing case. Only shapes that a trap really leaves. */
const SHAPES = [
  ['int-division', 'One side keeps the fraction and the other drops it.', f => f.x !== f.y && ((Number.isInteger(f.x) && !Number.isInteger(f.y) && Math.trunc(f.y) === f.x) || (Number.isInteger(f.y) && !Number.isInteger(f.x) && Math.trunc(f.x) === f.y))],
  ['modulo-sign', 'The results differ by exactly one divisor.', f => f.args.some(n => n < 0) && f.args.some(n => n && close(Math.abs(f.x - f.y), Math.abs(n))) || f.divisors.some(n => close(Math.abs(f.x - f.y), n))],
  ['floor-division', 'The results are one apart and an input is negative: one side rounds down, the other towards zero.', f => Number.isInteger(f.x) && Number.isInteger(f.y) && Math.abs(f.x - f.y) === 1 && f.args.some(n => n < 0) && !f.args.some(half)],
  ['round-half', 'The results are one apart and an input ends in .5.', f => Number.isInteger(f.x) && Number.isInteger(f.y) && Math.abs(f.x - f.y) === 1 && f.args.some(half)],
  ['sign-of-zero', 'An input is zero; one side gives 0 and the other 1.', f => f.args.includes(0) && ((f.x === 0 && f.y === 1) || (f.x === 1 && f.y === 0))],
  ['integer-size', 'The results differ by a multiple of 2^32.', f => f.x !== f.y && Number.isInteger(f.x) && Number.isInteger(f.y) && (f.x - f.y) % 4294967296 === 0],
  ['degrees-or-radians', 'The results differ by a factor of 57.29578.', f => f.y !== 0 && f.x !== 0 && (close(f.x / f.y, 180 / Math.PI) || close(f.y / f.x, 180 / Math.PI))],
  ['metres-or-centimetres', 'The results differ by a factor of 100.', f => f.y !== 0 && f.x !== 0 && (close(f.x / f.y, 100) || close(f.y / f.x, 100))],
  ['flipped-sign', 'The results have opposite signs.', f => f.x !== 0 && close(f.x, -f.y)],
  ['lerp-range', 'One result is stuck at an input value while the other goes past it.', f => f.args.length >= 2 && f.args.some(n => (close(f.y, n) && outside(f.x, f.args)) || (close(f.x, n) && outside(f.y, f.args)))],
  ['float-precision', 'The results agree to six digits: one side uses 32-bit numbers.', f => f.x !== 0 && Math.abs(f.x - f.y) / Math.abs(f.x) < 2e-6],
];
const half = n => Math.abs(Math.abs(n % 1) - 0.5) < 1e-9;
const outside = (v, args) => v > Math.max(...args) || v < Math.min(...args);

const flat = v => (typeof v === 'number' ? [v] : Array.isArray(v) ? v.flatMap(flat) : v && typeof v === 'object' ? Object.values(v).flatMap(flat) : []);
const size = args => args.reduce((n, v) => n + (typeof v === 'string' ? v.length : typeof v === 'boolean' ? 0 : flat(v).reduce((s, x) => s + Math.abs(x) + (Number.isInteger(x) ? 0 : 0.1), 0)), 0);

/** A plain rule on one input that holds for the failing cases and for few passing ones. */
function separator(failing, passing, params) {
  let best = null;
  params.forEach((p, i) => {
    const tests = [[`${p.name} < 0`, v => v < 0], [`${p.name} is 0`, v => v === 0], [`${p.name} > 0`, v => v > 0], [`${p.name} is not a whole number`, v => typeof v === 'number' && !Number.isInteger(v)], [`${p.name} ends in .5`, v => typeof v === 'number' && half(v)], [`${p.name} is above 2^31`, v => Math.abs(v) >= 2147483648], [`${p.name} is empty`, v => v === ''], [`${p.name} has letters outside ASCII`, v => typeof v === 'string' && /[^\x00-\x7f]/.test(v)], [`${p.name} is true`, v => v === true], [`${p.name} is false`, v => v === false]];
    for (const [rule, test] of tests) {
      const hit = failing.filter(c => test(c.args[i])).length, wrong = passing.filter(c => test(c.args[i])).length;
      const score = hit / failing.length - wrong / Math.max(1, passing.length);
      if (hit && (!best || score > best.score)) best = { rule, score, failing: hit, passing: wrong };
    }
  });
  return best && best.score >= 0.5 ? { rule: best.rule, holdsFor: `${best.failing} of ${failing.length} failing and ${best.passing} of ${passing.length} passing cases` } : null;
}

async function compareAction({ id, a, b, tolerance = 1e-6, relative = 1e-6, limit = 5 }) {
  if (!/^[0-9a-f]{12}$/.test(id ?? '')) throw new RPError('INVALID_ARGUMENT', 'compare needs the id that port_equiv {action:"inputs"} returned.');
  const dir = await workspaceDir('equiv', id);
  const plan = await fsp.readFile(path.join(dir, 'cases.json'), 'utf8').then(JSON.parse, () => null);
  if (!plan) throw new RPError('NOT_FOUND', `No inputs saved under ${id}. Run port_equiv {action:"inputs"} first.`);
  const [left, right] = [await readResults(a ?? path.join(dir, 'original.jsonl'), id), await readResults(b ?? path.join(dir, 'port.jsonl'), id)];
  const failing = [], passing = [], missing = [];
  let bothFailed = 0;
  plan.cases.forEach((args, i) => {
    const x = left.get(i), y = right.get(i);
    if (!x || !y) { missing.push(i); return; }
    if (x.e !== undefined && y.e !== undefined) { bothFailed += 1; passing.push({ i, args }); return; }
    if (x.e === undefined && y.e === undefined && same(x.r, y.r, tolerance, relative)) passing.push({ i, args }); else failing.push({ i, args, original: x.e === undefined ? x.r : { error: x.e }, port: y.e === undefined ? y.r : { error: y.e } });
  });
  const compared = failing.length + passing.length;
  const nullBoth = plan.cases.filter((_, i) => left.get(i)?.r === null && right.get(i)?.r === null).length;
  const out = { id, function: plan.function, from: plan.from, to: plan.to, verdict: missing.length ? 'incomplete' : failing.length ? 'different' : 'same_for_these_inputs', compared, same: passing.length, different: failing.length, missing: missing.length, tolerance: { absolute: tolerance, relative } };
  if (bothFailed) out.bothFailed = bothFailed;
  if (compared && nullBoth === compared) out.warning = 'Both sides returned null for every input. Check that the runners reach the function.';
  if (failing.length) {
    failing.sort((p, q) => size(p.args) - size(q.args) || p.i - q.i);
    const named = c => ({ input: Object.fromEntries(plan.params.map((p, i) => [p.name, c.args[i]])), original: c.original, port: c.port });
    out.smallest = named(failing[0]);
    out.examples = failing.slice(1, limit).map(named);
    const rule = separator(failing, passing, plan.params);
    if (rule) out.pattern = rule;
    const causes = SHAPES.map(([trap, why, test]) => {
      const hits = failing.filter(c => { const xs = flat(c.original), ys = flat(c.port); return xs.length > 0 && xs.length === ys.length && xs.some((x, k) => !close(x, ys[k]) || x !== ys[k]) && xs.every((x, k) => x === ys[k] || test({ x, y: ys[k], args: c.args.flatMap(flat), divisors: plan.divisors ?? [] })); }).length;
      return { cause: trap, explains: hits, of: failing.length, why, seenInSource: plan.traps.includes(trap), use: fixFor(semantics().find(t => t.id === trap), plan.from, plan.to) };
      // A shape without a matching line in the source is often chance; it must explain at least half of the failures.
    }).filter(c => c.explains && (c.seenInSource || c.explains * 2 >= failing.length)).sort((p, q) => Number(q.seenInSource) - Number(p.seenInSource) || q.explains - p.explains).slice(0, 3);
    if (causes.length) out.likelyCauses = causes;
    const errors = failing.filter(c => c.port?.error !== undefined && c.original?.error === undefined).length;
    if (errors) out.portFailsWhereOriginalWorks = errors;
  }
  out.limits = 'Covers this function with these inputs only: no engine state, timing or random numbers. A likely cause fits the numbers; it is not proof.';
  out.next = missing.length ? `${missing.length} result(s) are missing. Run both runners to the end and compare again.` : failing.length ? 'Fix the port, run its runner again and compare again. Keep the id: the inputs stay the same.' : 'Record this with re_case evidence, and use port_trace for behaviour over time.';
  return out;
}

export async function equivTool({ action = 'traps', ...args } = {}) {
  if (action === 'traps') return trapsAction(args);
  if (action === 'inputs') return inputsAction(args);
  if (action === 'compare') return compareAction(args);
  throw new RPError('INVALID_ARGUMENT', 'action must be traps, inputs or compare.');
}
