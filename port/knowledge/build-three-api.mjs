// Builds apis/three.json: names and lifetimes of the three.js API, read from the published npm packages.
// Not used at run time. Usage: node port/knowledge/build-three-api.mjs <folder with r125/ r126/ ... package folders>
// Each package folder holds build/, src/ and examples/jsm/ of one release (npm pack three@0.<n>, unpacked).
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const root = path.resolve(process.argv[2] ?? '');
const releases = fs.readdirSync(root).map(d => Number(/^r(\d+)$/.exec(d)?.[1])).filter(Boolean).sort((a, b) => a - b);
if (releases.length < 2) throw new Error('Give a folder with at least two releases, named r125, r126, ...');
const latest = releases.at(-1);

const files = (dir, out = []) => { for (const e of fs.existsSync(dir) ? fs.readdirSync(dir, { withFileTypes: true }) : []) { const f = path.join(dir, e.name); if (e.isDirectory()) files(f, out); else if (e.name.endsWith('.js')) out.push(f); } return out; };

/** Members per class, read from the class bodies: methods, accessors and everything assigned to `this`. */
function classesOf(dir) {
  const found = new Map();
  for (const file of files(path.join(dir, 'src')).filter(f => !/[\\/](?:nodes|renderers[\\/](?:webgpu|webgl-fallback|common))[\\/]/.test(f))) {
    const code = fs.readFileSync(file, 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    for (const m of code.matchAll(/^(?:export\s+)?class\s+(\w+)(?:\s+extends\s+(\w+))?\s*\{([\s\S]*?)^\}/gm)) {
      const names = new Set();
      for (const k of m[3].matchAll(/^\t(?:static\s+)?(?:async\s+)?(?:\*\s*)?(?:get\s+|set\s+)?(\w+)\s*\([^)]*\)\s*\{/gm)) names.add(k[1]);
      // `const _this = this;` and then `_this.shadowMap = …`, as WebGLRenderer does.
      const self = ['this', ...[...m[3].matchAll(/\b(?:const|let|var)\s+(\w+)\s*=\s*this\s*;/g)].map(k => k[1])].join('|');
      for (const k of m[3].matchAll(new RegExp(`\\b(?:${self})\\.(\\w+)\\s*=(?!=)`, 'g'))) names.add(k[1]);
      for (const k of m[3].matchAll(/defineProperty\(\s*this,\s*'(\w+)'/g)) names.add(k[1]);
      for (const block of m[3].matchAll(/defineProperties\(\s*this,\s*\{([\s\S]*?)\n\t\t\}\s*\)/g)) for (const k of block[1].matchAll(/^\t\t\t(\w+):\s*\{/gm)) names.add(k[1]);
      names.delete('constructor');
      found.set(m[1], { base: m[2] ?? null, names: new Set([...names].filter(n => !n.startsWith('_'))) });
    }
    // Until about r150 many classes were functions with a prototype.
    for (const m of code.matchAll(/^function\s+([A-Z]\w+)\s*\([^)]*\)\s*\{([\s\S]*?)^\}/gm)) {
      const names = new Set([...m[2].matchAll(/\b(?:_?this|scope)\.(\w+)\s*=(?!=)/g)].map(k => k[1]));
      const base = new RegExp(`^${m[1]}\\.prototype\\s*=\\s*Object\\.(?:assign\\(\\s*)?(?:Object\\.)?create\\(\\s*(\\w+)\\.prototype`, 'm').exec(code)?.[1] ?? null;
      if (!found.has(m[1])) found.set(m[1], { base, names: new Set([...names].filter(n => !n.startsWith('_'))) });
    }
    for (const m of code.matchAll(/^(\w+)\.prototype\s*=\s*Object\.assign\(\s*Object\.create\([^)]*\),\s*\{([\s\S]*?)^\}\s*\)/gm)) for (const k of m[2].matchAll(/^\t(\w+)\s*(?::|\()/gm)) if (k[1] !== 'constructor') found.get(m[1])?.names.add(k[1]);
    // Older releases add members outside the class body.
    for (const m of code.matchAll(/^([A-Z]\w*)\.(\w+)\s*=(?!=)/gm)) if (m[2] !== 'prototype') found.get(m[1])?.names.add(m[2]);
    for (const m of code.matchAll(/^(\w+)\.prototype\.(\w+)\s*=/gm)) found.get(m[1])?.names.add(m[2]);
    for (const m of code.matchAll(/Object\.(?:assign|defineProperties)\(\s*(\w+)\.prototype,\s*\{([\s\S]*?)^\}\s*\)/gm)) for (const k of m[2].matchAll(/^\t(\w+)\s*(?::|\()/gm)) if (k[1] !== 'constructor') found.get(m[1])?.names.add(k[1]);
  }
  // Names added in Three.Legacy.js belong to classes from other files.
  const legacy = path.join(dir, 'src', 'Three.Legacy.js');
  if (fs.existsSync(legacy)) {
    const code = fs.readFileSync(legacy, 'utf8');
    for (const m of code.matchAll(/^(\w+)\.prototype\.(\w+)\s*=/gm)) found.get(m[1])?.names.add(m[2]);
    for (const m of code.matchAll(/Object\.(?:assign|defineProperties)\(\s*(\w+)\.prototype,\s*\{([\s\S]*?)^\}\s*\)/gm)) for (const k of m[2].matchAll(/^\t(\w+)\s*(?::|\()/gm)) if (k[1] !== 'constructor') found.get(m[1])?.names.add(k[1]);
  }
  return found;
}
const full = (classes, name, seen = new Set()) => { const c = classes.get(name); if (!c || seen.has(name)) return new Set(); seen.add(name); return new Set([...full(classes, c.base, seen), ...c.names]); };

/** What three.js tells its own users when they call an old name. */
const useInstead = {};
let deprecated = new Set();
function readAdvice(dir) {
  deprecated = new Set();
  for (const file of files(path.join(dir, 'src'))) for (const m of fs.readFileSync(file, 'utf8').matchAll(/(['"`])((?:THREE\.)?(\w+)(?::|\.)?\s[^'"`\n]{0,200}?|THREE\.(\w+)[:.][^'"`\n]{5,200})\1/g)) {
    const text = m[2];
    const said = /^(?:THREE\.)?([A-Z]\w+)(?:\s*:|\.(?=\w+\()|(?=\s+has\b|\s+is\b))\s*(?:Property\s+|Method\s+|Option\s+)?[."]?(\w+)?(?:\(\s*\))?"?\s*(?:has been|has moved|is now|was|is deprecated|parameter|constructor)?[^.]*?(?:\.|,)?\s*(?:renamed to|Please use|Use|replaced by|is now|moved to)\s+(.+?)(?:\s+instead)?\.?\s*$/i.exec(text);
    if (!said) continue;
    const use = said[3].replace(/\s+instead\b.*$/, '').replace(/^THREE\./, '').trim();
    if (!use || use.length > 90 || /^(?:required|optional|a |an |the |no longer|in )/i.test(use) || !/^[.\w/]/.test(use)) continue;
    const key = said[2] && !/^(?:has|is|was|constructor|the|now|this|module)$/i.test(said[2]) ? `${said[1]}.${said[2]}` : said[1];
    useInstead[key] = use;
    if (/deprecated/i.test(text)) deprecated.add(key);
  }
}

/** What an object of the class really has, for the classes that can be made without arguments or a browser. */
function runtimeMembers(Class) {
  const names = new Set();
  for (let p = Class?.prototype; p && p !== Object.prototype; p = Object.getPrototypeOf(p)) for (const n of Object.getOwnPropertyNames(p)) names.add(n);
  const quiet = { warn: console.warn, error: console.error, log: console.log };
  console.warn = console.error = console.log = () => {};
  try { for (const n of Object.getOwnPropertyNames(new Class())) names.add(n); } catch { /* needs arguments or a browser */ } finally { Object.assign(console, quiet); }
  return [...names].filter(n => /^[A-Za-z]\w*$/.test(n) && n !== 'constructor');
}

const exportsAt = new Map(), webgpuAt = new Map(), membersAt = new Map(), addonsAt = new Map();
let current;
for (const release of releases) {
  const dir = path.join(root, `r${release}`);
  const loaded = await import(pathToFileURL(path.join(dir, 'build', 'three.module.js')));
  const note = (map, key) => { const seen = map.get(key); if (seen) seen[1] = release; else map.set(key, [release, release]); };
  for (const name of Object.keys(loaded)) note(exportsAt, name);
  // Some names are only in the WebGPU build. It cannot always be loaded without a browser, so its export list is read.
  const webgpu = path.join(dir, 'build', 'three.webgpu.js');
  if (fs.existsSync(webgpu)) for (const m of fs.readFileSync(webgpu, 'utf8').matchAll(/^export\s*\{([^}]*)\}/gm)) for (const part of m[1].split(',')) { const name = part.trim().split(/\s+as\s+/).at(-1); if (name && !(name in loaded)) note(webgpuAt, name); }
  const classes = classesOf(dir);
  for (const name of Object.keys(loaded)) if (classes.has(name)) {
    const real = runtimeMembers(loaded[name]), read = full(classes, name);
    for (const member of real) if (!read.has(member)) classes.get(name).names.add(member);
    for (const member of new Set([...read, ...real])) if (member !== 'constructor' && !member.startsWith('_')) note(membersAt, `${name}.${member}`);
  }
  for (const file of files(path.join(dir, 'examples', 'jsm'))) { const rel = path.relative(path.join(dir, 'examples', 'jsm'), file).split(path.sep).join('/'); note(addonsAt, rel); }
  readAdvice(dir);
  if (release === latest) current = { loaded, classes };
}

const life = map => Object.fromEntries([...map].sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, [from, to]]) => [k, to === latest ? (from === releases[0] ? 0 : from) : [from === releases[0] ? 0 : from, to]]));
const members = {};
for (const name of Object.keys(current.loaded).sort()) {
  const c = current.classes.get(name);
  if (!c) continue;
  // A base class that is not exported is folded into the class itself.
  let base = c.base;
  const names = new Set(c.names);
  while (base && !(base in current.loaded)) { const b = current.classes.get(base); for (const n of b?.names ?? []) names.add(n); base = b?.base ?? null; }
  members[name] = { ...(base ? { extends: base } : {}), names: [...names].sort() };
}
// Before r152 not every class could be read completely, so an earlier first release of a member says nothing.
for (const seen of membersAt.values()) if (seen[0] < 152) seen[0] = releases[0];
// Only members whose lifetime is not "always", or differs from the same member on an ancestor. Readers walk up the
// classes and stop at the first entry, so a class that always had a member its ancestor got later is listed with 0.
const lives = life(membersAt);
const above = key => { const [cls, member] = key.split('.'); for (let c = members[cls]?.extends; c; c = members[c]?.extends) if (`${c}.${member}` in lives) return lives[`${c}.${member}`]; return undefined; };
const changed = Object.fromEntries(Object.entries(lives).filter(([key, v]) => { if (!members[key.split('.')[0]]) return false; const base = above(key); return base === undefined ? v !== 0 : String(v) !== String(base); }));
// A name that still works only gets advice when three.js calls the whole export deprecated.
const known = key => (key.includes('.') ? Array.isArray(changed[key]) : exportsAt.has(key) && (exportsAt.get(key)[1] !== latest || deprecated.has(key)));
const advice = Object.fromEntries(Object.entries(useInstead).filter(([key]) => known(key)).sort(([a], [b]) => (a < b ? -1 : 1)));

const out = {
  about: 'Names and lifetimes of the three.js API, read from the npm packages by port/knowledge/build-three-api.mjs. Names only. 0: in every release read. A number: first release. [first, last]: gone after last (first 0: in the oldest release read).',
  first: releases[0], latest, license: 'three.js is MIT, copyright three.js authors',
  exports: life(exportsAt), webgpu: life(webgpuAt), members, changed, addons: life(addonsAt), useInstead: advice,
};
const target = fileURLToPath(new URL('./apis/three.json', import.meta.url));
fs.writeFileSync(target, JSON.stringify(out) + '\n');
console.log(`r${releases[0]} to r${latest}: ${exportsAt.size} exports, ${Object.keys(members).length} classes, ${Object.keys(changed).length} changed members, ${addonsAt.size} addons, ${Object.keys(advice).length} replacements, ${(fs.statSync(target).size / 1024).toFixed(0)} KB`);
