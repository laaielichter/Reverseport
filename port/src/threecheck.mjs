// The three.js half of re_apicheck: does this JavaScript or TypeScript use names that exist in the three.js release
// it targets? Models learned from fifteen years of examples, so they mix releases: Geometry (gone after r124),
// outputEncoding (gone after r161), addon paths that never existed. knowledge/apis/three.json holds the lifetime of
// every export, class member and addon file, read from the published packages. Static: a value whose class is not
// visible in the file is not checked.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RPError } from './util.mjs';
import { stripComments } from './symbols.mjs';
import { closest } from './agent.mjs';

const FILE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'knowledge', 'apis', 'three.json');
// The range of the table, so the tool list does not have to read it. A test keeps these equal to the file.
export const THREE_FIRST = 105, THREE_LATEST = 188;
let table = null;
export function threeApi() {
  if (!table) {
    table = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    table.all = new Map();
  }
  return table;
}

// Not in the library's own messages; from the migration guide, https://github.com/mrdoob/three.js/wiki/Migration-Guide
const GUIDE = {
  Geometry: 'BufferGeometry', Face3: 'BufferGeometry with an index', Math: 'MathUtils', sRGBEncoding: 'SRGBColorSpace', LinearEncoding: 'LinearSRGBColorSpace', GammaEncoding: 'SRGBColorSpace',
  WebGLMultipleRenderTargets: 'WebGLRenderTarget with the option count', 'WebGLRenderer.physicallyCorrectLights': 'nothing: physical light units are always on; raise the light intensities', 'WebGLRenderer.useLegacyLights': 'nothing: physical light units are always on; raise the light intensities',
  'WebGLRenderer.gammaOutput': 'outputColorSpace = SRGBColorSpace', 'WebGLRenderer.gammaFactor': 'outputColorSpace', 'WebGLRenderTarget.encoding': 'texture.colorSpace', 'WebGLRenderer.outputEncoding': 'outputColorSpace = SRGBColorSpace', 'Texture.encoding': 'colorSpace = SRGBColorSpace',
};

/** "0.160.1", "^0.160.0", "r160", "160" → 160. null for "latest" and what cannot be read. */
export function threeRelease(value) {
  const text = String(value ?? '').trim().replace(/^(?:threejs|three(?:\.js)?)\s*@?\s*/i, '');
  const m = /^[\^~>=<\sv]*0\.(\d+)/.exec(text) ?? /^r?(\d{2,3})$/i.exec(text);
  return m ? Number(m[1]) : null;
}

const alive = (life, release) => life === undefined ? null : life === 0 ? true : typeof life === 'number' ? release >= life : release >= life[0] && release <= life[1];
const literally = text => text.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
const gone = life => (Array.isArray(life) ? life[1] : null);
const clean = text => text.replace(/^THREE\./, '').replace(/^\./, '').replace(/\(\s*\)$/, '()');

/** Every member of a class in the newest release read, with inherited ones. */
function membersOf(api, name) {
  if (api.all.has(name)) return api.all.get(name);
  const names = new Set();
  for (let c = name, guard = 0; c && api.members[c] && guard < 20; c = api.members[c].extends, guard += 1) for (const n of api.members[c].names) names.add(n);
  api.all.set(name, names);
  return names;
}
/** The recorded lifetime of a member, on the class or on the ancestor that owns it. */
function lifeOf(api, cls, member) {
  for (let c = cls, guard = 0; c && guard < 20; c = api.members[c]?.extends, guard += 1) if (api.changed[`${c}.${member}`] !== undefined) return { life: api.changed[`${c}.${member}`], owner: c };
  return { life: membersOf(api, cls).has(member) ? 0 : undefined, owner: cls };
}
const adviceFor = (api, key) => { const text = GUIDE[key] ?? api.useInstead[key]; return text ? clean(text) : null; };

/** Keys of the object literal that starts at `{`; null when it uses spread or computed keys. */
function literalKeys(code, open) {
  let depth = 0, i = open, start = open + 1;
  const parts = [];
  for (; i < code.length && i < open + 6000; i += 1) {
    const c = code[i];
    if (c === '"' || c === "'" || c === '`') { const end = code.indexOf(c, i + 1); if (end < 0) return []; i = end; continue; }
    if ('({['.includes(c)) depth += 1;
    else if (')}]'.includes(c)) { depth -= 1; if (!depth) break; } else if (c === ',' && depth === 1) { parts.push([start, code.slice(start, i)]); start = i + 1; }
  }
  parts.push([start, code.slice(start, i)]);
  return parts.map(([at, text]) => { const m = /^\s*(?:(\w+)|['"](\w+)['"])\s*(?::|$)/.exec(text); return m ? { name: m[1] ?? m[2], at: at + text.search(/\S/) } : null; }).filter(Boolean);
}

export function checkThree(text, release) {
  const api = threeApi();
  const bare = stripComments(text, 'javascript');
  // Messages such as 'THREE.GLTFLoader: ...' are text. Import paths are needed, so those are read from `bare`.
  const code = bare.replace(/'(?:\\.|[^'\\\n])*'|"(?:\\.|[^"\\\n])*"|`(?:\\[\s\S]|[^`\\])*`/g, q => (/^.three.$/.test(q) ? q : q[0] === '`' && q.includes('${') ? q.replace(/(^`|\})([^`{}]*)(?=\$\{|`$)/g, (_, edge, words) => edge + words.replace(/[^\n]/g, ' ')) : q[0] + q.slice(1, -1).replace(/[^\n]/g, ' ') + q[0]));
  const findings = [], seen = new Set();
  const lineOf = index => { let n = 1; for (let i = code.indexOf('\n'); i >= 0 && i < index; i = code.indexOf('\n', i + 1)) n += 1; return n; };
  const add = (index, f) => { const line = lineOf(index), key = `${f.kind}|${f.name}|${line}`; if (!seen.has(key)) { seen.add(key); findings.push({ kind: f.kind, name: f.name, line, ...(f.replacement ? { replacement: f.replacement } : {}), detail: f.detail }); } };

  const spaces = new Set(), local = new Map();
  for (const m of code.matchAll(/\bimport\s+\*\s+as\s+(\w+)\s+from\s*['"]three['"]|\b(?:const|let|var)\s+(\w+)\s*=\s*(?:require|await\s+import)\(\s*['"]three['"]\s*\)/g)) spaces.add(m[1] ?? m[2]);
  if (!spaces.size && !/\bfrom\s*['"]three['"]/.test(code) && /\bTHREE\.[A-Z]/.test(code) && !/\b(?:const|let|var|class|function)\s+THREE\b/.test(code)) spaces.add('THREE');

  const exportName = (name, index) => {
    const life = api.exports[name];
    if (alive(life, release)) return true;
    if (life === undefined && alive(api.webgpu[name], release)) add(index, { kind: 'webgpu-only', name: `THREE.${name}`, replacement: `import { ${name} } from 'three/webgpu'`, detail: 'exported by three/webgpu, not by three; fine when the bundler maps three to three/webgpu' });
    else if (life === undefined) {
      const near = closest(name, Object.keys(api.exports).filter(k => alive(api.exports[k], release)), 2);
      const file = Object.keys(api.addons).find(p => path.posix.basename(p, '.js') === name && alive(api.addons[p], release));
      add(index, { kind: 'unknown-export', name: `THREE.${name}`, replacement: file ? `import { ${name} } from 'three/addons/${file}'` : near, detail: file ? `not part of the core of three.js r${release}; it is an addon` : `not in three.js r${release}${near ? `; did you mean ${near}?` : ''}` });
    } else if (gone(life) !== null && release > gone(life)) { const use = adviceFor(api, name); add(index, { kind: 'removed-export', name: `THREE.${name}`, replacement: use, detail: `gone since r${gone(life) + 1}${use ? `; use ${use}` : ''}` }); } else add(index, { kind: 'too-new', name: `THREE.${name}`, detail: `exists from r${Array.isArray(life) ? life[0] : life}; this targets r${release}` });
    return false;
  };

  for (const m of code.matchAll(/\bimport\s*(?:type\s*)?(?:\w+\s*,\s*)?\{([^}]*)\}\s*from\s*['"]three['"]/g)) {
    let at = m.index + m[0].indexOf('{') + 1;
    for (const part of m[1].split(',')) { const n = /^\s*(?:type\s+)?(\w+)(?:\s+as\s+(\w+))?\s*$/.exec(part); if (n) { local.set(n[2] ?? n[1], n[1]); if (!/^\s*type\s/.test(part)) exportName(n[1], at + part.search(/\S/)); } at += part.length + 1; }
  }
  const space = [...spaces].join('|');
  if (space) for (const m of code.matchAll(new RegExp(`(?<![\\w.$])(?:${space})\\.([A-Za-z]\\w*)`, 'g'))) { if (/^(?:default)$/.test(m[1])) continue; exportName(m[1], m.index); }

  for (const m of bare.matchAll(/\b(?:from|import|require\s*\(|import\s*\()\s*['"]three\/(?:addons|examples\/jsm)\/([\w./-]*\w)['"]/g)) {
    if (m[1].includes('...')) continue;
    const life = api.addons[m[1]] ?? api.addons[`${m[1]}.js`];
    if (alive(life, release)) continue;
    const known = Object.keys(api.addons).filter(p => alive(api.addons[p], release));
    const near = known.find(p => path.posix.basename(p).toLowerCase() === path.posix.basename(m[1]).replace(/(?:\.js)?$/, '.js').toLowerCase()) ?? closest(m[1], known, 3);
    const was = gone(life);
    add(m.index, { kind: was !== null && release > was ? 'removed-addon' : typeof life === 'number' ? 'too-new' : 'unknown-addon', name: `three/addons/${m[1]}`, replacement: near ? `three/addons/${near}` : null, detail: was !== null && release > was ? `gone since r${was + 1}` : typeof life === 'number' ? `exists from r${life}; this targets r${release}` : `no such file in three.js r${release}` });
  }

  // Values whose class is visible: const m = new THREE.Mesh(…), renderer: THREE.WebGLRenderer, this.scene = new Scene().
  const CLASS = `(?:${space ? `(?:${space})\\.` : '(?!)'}([A-Z]\\w*)|([A-Z]\\w*))`;
  const nameOf = (a, b) => { const name = a ?? local.get(b); return name && api.members[name] && alive(api.exports[name], release) ? name : null; };
  const env = new Map(), clash = new Set();
  const learn = (variable, name) => { if (!name) return; if (env.has(variable) && env.get(variable) !== name) clash.add(variable); env.set(variable, name); };
  for (const m of code.matchAll(new RegExp(`(?<![\\w$.])((?:this\\.)?#?[\\w$]+)\\s*(?::\\s*[\\w.<>|\\s]+)?=\\s*new\\s+${CLASS}\\s*(?=[(<;])`, 'g'))) learn(m[1], nameOf(m[2], m[3]));
  for (const m of code.matchAll(new RegExp(`(?<![\\w$.])([\\w$]+)\\??\\s*:\\s*${CLASS}\\s*(?=[,)=;])`, 'g'))) learn(m[1], nameOf(m[2], m[3]));
  // Class fields are used as this.name.
  for (const m of code.matchAll(new RegExp(`(?:^|[\\n{;])[ \\t]*(?:(?:private|public|protected|readonly|static|declare)\\s+)*(#?[\\w$]+)[?!]?\\s*(?::\\s*${CLASS}(?:\\s*\\|\\s*(?:null|undefined))*\\s*(?=[=;])|=\\s*new\\s+${CLASS}\\s*(?=[(;]))`, 'g'))) learn(`this.${m[1]}`, nameOf(m[2] ?? m[4], m[3] ?? m[5]));
  // The same name for something else in the same file: too uncertain to judge.
  const params = new Set();
  for (const m of code.matchAll(/(?:\bfunction\b[^(]*|(?<![\w$.])[\w$]+\s*|=\s*(?:async\s*)?|[(,]\s*)\(([^()]*)\)\s*(?::[^{=;]+)?(?:=>|\{)/g)) for (const p of m[1].split(',')) { const n = /^\s*(?:\.\.\.)?([\w$]+)\s*(?:=|$)/.exec(p); if (n) params.add(n[1]); }
  for (const m of code.matchAll(/(?<![\w$.])([\w$]+)\s*=>/g)) params.add(m[1]);
  for (const variable of env.keys()) if (!variable.startsWith('this.') && (params.has(variable) || new RegExp(`\\b(?:const|let|var)\\s+${literally(variable)}\\s*(?:=(?!\\s*new\\s)|\\bof\\b|\\bin\\b)`).test(code))) clash.add(variable);
  for (const variable of env.keys()) if (new RegExp(`(?<![\\w$.])${literally(variable)}\\s*=(?![=>]|\\s*new\\s|\\s*null\\b)`).test(code)) clash.add(variable);
  const own = new Set([...code.matchAll(/(?<![\w$])(?:this\.)?[\w$]+\.(\w+)\s*(?:=(?!=)|\+=|-=)/g)].map(m => m[1]));
  const member = (cls, name, index, assigned) => {
    const { life, owner } = lifeOf(api, cls, name);
    if (alive(life, release)) return;
    if (life === undefined) {
      // Objects can carry your own fields, so an unknown name only counts when the file never sets it.
      if (assigned || own.has(name) || name === 'constructor' || Object.prototype[name] !== undefined) return;
      const near = closest(name, [...membersOf(api, cls)], 2);
      add(index, { kind: 'unknown-member', name: `${cls}.${name}`, replacement: near, detail: `${cls} has no ${name} in three.js r${release}${near ? `; did you mean ${near}?` : ''}` });
    } else if (gone(life) !== null && release > gone(life)) { const use = adviceFor(api, `${owner}.${name}`) ?? adviceFor(api, `${cls}.${name}`); add(index, { kind: 'removed-member', name: `${cls}.${name}`, replacement: use, detail: `gone since r${gone(life) + 1}${use ? `; use ${use}` : ''}` }); } else add(index, { kind: 'too-new', name: `${cls}.${name}`, detail: `exists from r${Array.isArray(life) ? life[0] : life}; this targets r${release}` });
  };
  for (const m of code.matchAll(/(?<![\w$.])((?:this\.)?#?[\w$]+)(?:\?|!)?\.([A-Za-z]\w*)(\s*(?:=(?!=)|\+=|-=|\*=))?/g)) { const cls = !clash.has(m[1]) && env.get(m[1]); if (cls && !m[2].startsWith('_')) member(cls, m[2], m.index, !!m[3]); }

  // Material parameters: three.js ignores an unknown key with only a warning in the console.
  for (const m of code.matchAll(new RegExp(`\\bnew\\s+${CLASS}\\s*\\(\\s*\\{`, 'g'))) {
    const cls = nameOf(m[1], m[2]);
    if (!cls || !/Material$/.test(cls)) continue;
    for (const key of literalKeys(code, m.index + m[0].length - 1)) {
      const { life } = lifeOf(api, cls, key.name);
      if (life === undefined) { const near = closest(key.name, [...membersOf(api, cls)], 2); add(key.at, { kind: 'unknown-parameter', name: `${cls}({ ${key.name} })`, replacement: near, detail: `${cls} has no ${key.name}${near ? `; did you mean ${near}?` : ''}; three.js ignores it with a warning` }); } else member(cls, key.name, key.at, true);
    }
  }
  return findings.sort((a, b) => a.line - b.line);
}

/** The release a project uses: the installed package, else the range in package.json. */
export function detectThree(start) {
  for (let dir = start; ; dir = path.dirname(dir)) {
    const read = file => { try { return JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')); } catch { return null; } };
    const installed = threeRelease(read('node_modules/three/package.json')?.version);
    if (installed) return { release: installed, from: 'node_modules/three' };
    const manifest = read('package.json');
    const range = manifest?.dependencies?.three ?? manifest?.devDependencies?.three ?? manifest?.peerDependencies?.three;
    if (range) return { release: threeRelease(range), from: 'package.json' };
    if (path.dirname(dir) === dir) return null;
  }
}

/** Keeps the release inside what the table knows. */
export function resolveThree(release) {
  const api = threeApi();
  if (release === null || release === undefined) return { release: api.latest };
  if (release < api.first) throw new RPError('INVALID_ARGUMENT', `The three.js table starts at r${api.first}; r${release} is older.`);
  return release > api.latest ? { release: api.latest, note: `The table ends at r${api.latest}; r${release} is newer, so names added since are reported as unknown.` } : { release };
}
