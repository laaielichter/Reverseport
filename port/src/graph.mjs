// Dependency graph across a whole project: imports/includes/requires, Godot res:// loads and scene
// resources, Unity script/prefab GUIDs, and type references for languages without file imports (C#,
// GDScript class_name, Java…). Gives cycles, entry points, orphans and a port order (dependencies first).
import fs from 'node:fs/promises';
import path from 'node:path';
import { RPError, requireDir, statOrNull, walk, isText } from './util.mjs';
import { languageOf, fileSymbols, stripComments, identifiers, CODE_LANGUAGES } from './symbols.mjs';
import { unityGuidMap } from './scene.mjs';
import { detectEngines } from './scan.mjs';
import { workspacePackages, packageCandidates, splitSpecifier, tsconfigAliases, importMaps, externalPackage } from './jsworkspace.mjs';
import { closest } from './agent.mjs';

const JS_EXT = ['.ts', '.tsx', '.mts', '.js', '.mjs', '.cjs', '.jsx', '.vue', '.svelte', '.json'];
const TYPE_INDEX_LANGS = new Set(['csharp', 'java', 'kotlin', 'gdscript', 'swift', 'haxe', 'dart', 'scala']);
const SCENE_LANGS = new Set(['godot-scene', 'godot-resource', 'unity-scene', 'unity-prefab']);

export async function buildGraph(dir, { maxFiles = 30000 } = {}) {
  const root = await requireDir(dir, 'project folder');
  const { files, truncated, unreadable } = await walk(root, { maxFiles });
  const byRel = new Map(files.map(f => [f.rel, f]));
  const lowerRel = new Map(files.map(f => [f.rel.toLowerCase(), f.rel]));
  const exists = rel => (byRel.has(rel) ? rel : lowerRel.get(rel.toLowerCase()) ?? null);
  const engines = await detectEngines(root, files);
  const godotRoots = engines.filter(e => e.id === 'godot').map(e => e.root).sort((a, b) => b.length - a.length);
  const unityRoots = engines.filter(e => e.id === 'unity').map(e => e.root);
  const godotRootOf = rel => godotRoots.find(r => !r || rel.startsWith(`${r}/`)) ?? '';
  const nodes = new Map();
  const externals = new Map();
  const edges = [];
  const edgeSet = new Set();
  const addEdge = (from, to, kind) => { if (!to || from === to) return; const k = `${from}\0${to}`; if (edgeSet.has(k)) return; edgeSet.add(k); edges.push({ from, to, kind }); };
  const external = spec => externals.set(spec, (externals.get(spec) ?? 0) + 1);

  // Header index for C/C++ includes; package dirs for Go
  const headers = new Map();
  for (const f of files) if (/\.(h|hh|hpp|hxx|inl|h\.in)$/i.test(f.rel)) { const b = path.posix.basename(f.rel).toLowerCase(); headers.set(b, [...(headers.get(b) ?? []), f.rel]); }
  let goModule = null;
  if (byRel.has('go.mod')) goModule = (await fs.readFile(byRel.get('go.mod').abs, 'utf8')).match(/^module\s+(\S+)/m)?.[1] ?? null;

  // PHP: class index (namespace + class, as Java does with its package) and composer.json PSR-4 prefixes.
  const phpClasses = new Map();      // fully-qualified name -> file
  const phpClassNames = new Map();   // bare class name -> [files] (fallback)
  const phpPsr4 = [];
  for (const f of files) if (/(^|\/)composer\.json$/.test(f.rel)) {
    // A malformed composer.json must not break the whole graph scan (even for a non-PHP project
    // that happens to ship one): ignore its PSR-4 rules and carry on.
    let j = {};
    try { j = JSON.parse((await fs.readFile(f.abs, 'utf8').catch(() => '')) || '{}'); } catch { /* invalid JSON: no PSR-4 rules */ }
    const rules = j?.autoload?.['psr-4'] ?? {};
    for (const [prefix, dirs] of Object.entries(rules)) {
      const baseDir = path.posix.dirname(f.rel);
      for (const d of (Array.isArray(dirs) ? dirs : [dirs])) {
        if (typeof d === 'string') phpPsr4.push({ prefix: prefix.replace(/\\+$/, ''), dir: path.posix.normalize(baseDir ? `${baseDir}/${d}` : d).replace(/^\.\//, '') });
      }
    }
  }
  phpPsr4.sort((a, b) => b.prefix.length - a.prefix.length);

  const typeIndex = new Map();
  const identCache = new Map();
  for (const e of engines.filter(x => x.id === 'godot')) for (const a of e.details.autoload) {
    const rel = exists((e.root ? `${e.root}/` : '') + a.path.replace(/^res:\/\//, ''));
    if (rel && /^[A-Z_]\w{2,}$/.test(a.name)) typeIndex.set(a.name, [rel]);
  }
  for (const f of files) {
    const language = languageOf(f.rel);
    if (!language || (!CODE_LANGUAGES.has(language) && !SCENE_LANGS.has(language))) continue;
    if (f.size > 4 * 1024 * 1024) { nodes.set(f.rel, { file: f.rel, language, size: f.size, skipped: 'too large' }); continue; }
    if (SCENE_LANGS.has(language)) { nodes.set(f.rel, { file: f.rel, language, size: f.size, kind: 'scene' }); continue; }
    const sym = await fileSymbols(f.abs, language);
    if (!sym) continue;
    nodes.set(f.rel, { file: f.rel, language, size: f.size, lines: sym.lines, sym });
    if (TYPE_INDEX_LANGS.has(language)) {
      for (const c of sym.classes) if (c.name && !c.inner && c.name.length >= 3) typeIndex.set(c.name, [...(typeIndex.get(c.name) ?? []), f.rel]);
      const text = await fs.readFile(f.abs, 'utf8');
      identCache.set(f.rel, identifiers(stripComments(text, language)));
    }
    if (language === 'php') {
      const ns = sym.namespace ?? '';
      for (const c of sym.classes) if (c.name) {
        const fq = ns ? `${ns}\\${c.name}` : c.name;
        if (!phpClasses.has(fq)) phpClasses.set(fq, f.rel);
        phpClassNames.set(c.name, [...(phpClassNames.get(c.name) ?? []), f.rel]);
      }
    }
  }

  const resolveRes = (from, spec) => {
    if (/^(uid|user):\/\//.test(spec)) return null;
    if (spec.startsWith('res://')) { const r = godotRootOf(from); return exists(path.posix.normalize((r ? `${r}/` : '') + spec.slice(6))); }
    return exists(path.posix.normalize(path.posix.join(path.posix.dirname(from), spec)));
  };
  // Monorepos: workspace packages by name and tsconfig "paths" aliases resolve to files in this folder.
  const hasJs = files.some(f => /\.(m?[jt]sx?|cjs|cts)$/.test(f.rel));
  const wsPackages = hasJs ? await workspacePackages(files) : new Map();
  const aliasOf = hasJs ? await tsconfigAliases(files, byRel) : () => [];
  const mappedOf = hasJs ? await importMaps(files, byRel) : () => null;
  const jsFile = (base, from) => {
    const stem = base.replace(/\.(m?js|cjs|jsx)$/, '');
    for (const c of [base, ...JS_EXT.map(e => stem + e), ...JS_EXT.map(e => `${base}/index${e}`)]) { const hit = exists(c); if (hit && hit !== from && nodes.has(hit)) return hit; }
    for (const c of [base, ...JS_EXT.map(e => stem + e), ...JS_EXT.map(e => `${base}/index${e}`)]) { const hit = exists(c); if (hit && hit !== from) return hit; }
    return null;
  };
  let workspaceEdges = 0, aliasEdges = 0, importMapEdges = 0;
  // Where an unresolved bare import really comes from, after import maps (`#x` → a package, `std/` → jsr:@std/).
  const externalOf = (from, spec) => externalPackage(mappedOf(from, spec)?.remote ?? spec);
  const resolveJs = (from, spec, depth = 0) => {
    if (/^\.{1,2}\//.test(spec) || spec.startsWith('/')) {
      return jsFile(spec.startsWith('/') ? spec.slice(1) : path.posix.normalize(path.posix.join(path.posix.dirname(from), spec)), from);
    }
    const mapped = depth < 4 ? mappedOf(from, spec) : null;
    if (mapped) {
      for (const c of mapped.local) { const hit = jsFile(c, from); if (hit) { importMapEdges++; return hit; } }
      if (mapped.remote && !mapped.remote.startsWith('#')) { const again = resolveJs(from, mapped.remote, depth + 1); if (again) return again; }
    }
    for (const c of aliasOf(from, spec)) { const hit = jsFile(c, from); if (hit) { aliasEdges++; return hit; } }
    const { name, sub } = splitSpecifier(spec);
    const ws = wsPackages.get(name);
    if (ws) for (const c of packageCandidates(ws, sub)) { const hit = jsFile(c, from); if (hit) { workspaceEdges++; return hit; } }
    return null;
  };
  const dartPackages = [];
  for (const f of files.filter(f => /(^|\/)pubspec\.yaml$/.test(f.rel))) {
    const name = (await fs.readFile(f.abs, 'utf8')).match(/^name:[ \t]*['"]?([\w-]+)/m)?.[1];
    if (name) dartPackages.push({ name, dir: path.posix.dirname(f.rel) });
  }
  dartPackages.sort((a, b) => b.dir.length - a.dir.length);
  const resolveDart = (from, spec) => {
    if (spec.startsWith('dart:')) return null;
    if (spec.startsWith('package:')) {
      const match = spec.match(/^package:([^/]+)\/(.+)$/);
      const pkg = dartPackages.find(p => p.dir === '.' || from.startsWith(`${p.dir}/`));
      return match && pkg?.name === match[1] ? exists(path.posix.normalize(path.posix.join(pkg.dir, 'lib', match[2]))) : null;
    }
    if (/^[\w+.-]+:/.test(spec)) return null;
    return exists(path.posix.normalize(path.posix.join(path.posix.dirname(from), spec)));
  };
  const resolvePy = (from, spec) => {
    const dots = spec.match(/^\.*/)[0].length;
    const mod = spec.slice(dots).replace(/\./g, '/');
    const bases = dots ? [path.posix.join(path.posix.dirname(from), ...Array(Math.max(0, dots - 1)).fill('..'))] : ['', 'src', path.posix.dirname(from)];
    for (const b of bases) for (const c of [mod ? `${mod}.py` : '__init__.py', mod ? `${mod}/__init__.py` : null]) { if (!c) continue; const hit = exists(path.posix.normalize(b ? `${b}/${c}` : c)); if (hit) return hit; }
    return null;
  };
  const resolveInclude = (from, spec) => {
    const direct = exists(path.posix.normalize(path.posix.join(path.posix.dirname(from), spec))) ?? exists(spec);
    if (direct) return direct;
    const cands = (headers.get(path.posix.basename(spec).toLowerCase()) ?? []).filter(h => h.toLowerCase().endsWith(spec.toLowerCase()));
    if (cands.length <= 1) return cands[0] ?? null;
    const dirFrom = path.posix.dirname(from);
    return cands.sort((a, b) => commonPrefix(b, dirFrom) - commonPrefix(a, dirFrom))[0];
  };
  const resolveLua = (from, spec) => {
    const p = spec.replace(/\./g, '/');
    for (const b of ['', path.posix.dirname(from)]) for (const c of [`${p}.lua`, `${p}/init.lua`]) { const hit = exists(path.posix.normalize(b ? `${b}/${c}` : c)); if (hit) return hit; }
    return null;
  };
  // Ruby: require_relative is relative to the requesting file; require/load/autoload use the gem load
  // path (project root and lib/). A name that resolves to no file is reported as an external by the caller.
  const resolveRuby = (from, spec, kind) => {
    const p = spec.replace(/\.rb$/, '');
    const bases = kind === 'require_relative' ? [path.posix.dirname(from)] : ['', 'lib', path.posix.dirname(from)];
    for (const b of bases) for (const c of [`${p}.rb`, `${p}/index.rb`]) {
      const hit = exists(path.posix.normalize(b ? `${b}/${c}` : c));
      if (hit) return hit;
    }
    return null;
  };

  // PHP: `use` resolves to the file declaring that class (namespace + class from re_symbols, or a
  // composer.json autoload.psr-4 prefix); a vendor name that resolves to no file is external. require/include
  // literals (including __DIR__ concatenations) resolve against the file's directory, root and lib/.
  const resolvePhp = (from, spec, kind) => {
    if (kind === 'use') {
      if (phpClasses.has(spec)) return phpClasses.get(spec);
      for (const { prefix, dir } of phpPsr4) {
        // An empty prefix is PSR-4's fallback rule: it matches any class name. Earlier entries are
        // longer prefixes, so a specific mapping wins; keep scanning so every directory listed for
        // a prefix (and the empty fallback) gets a chance to resolve the name.
        if (prefix === '' || spec === prefix || spec.startsWith(`${prefix}\\`)) {
          const rest = spec.slice(prefix.length).replace(/^\\/, '').replace(/\\/g, '/');
          for (const c of [`${dir}/${rest}.php`, `${dir}/${rest}/index.php`]) {
            const hit = exists(path.posix.normalize(c)); if (hit) return hit;
          }
        }
      }
      // Only an unqualified name may use the bare-class fallback. A qualified name such as
      // Vendor\Missing\Thing must stay external rather than collide with a local App\Thing.
      if (spec.includes('\\')) return null;
      const bare = phpClassNames.get(spec) ?? [];
      return bare.length === 1 ? bare[0] : null;
    }
    const p = spec.replace(/^\/+/, '').replace(/^\.\//, '').replace(/\.php$/, '');
    for (const b of [path.posix.dirname(from), '', 'lib']) {
      for (const c of [`${p}.php`, `${p}/index.php`]) {
        const hit = exists(path.posix.normalize(b ? `${b}/${c}` : c));
        if (hit) return hit;
      }
    }
    return null;
  };
  // Rust: a file's child modules live in `<stem>/` (or next to mod.rs/lib.rs/main.rs); `crate::` starts at the
  // crate's src/, and a workspace crate is reachable by its package name (`-` reads as `_`).
  const rustModuleDir = from => { const dir = path.posix.dirname(from), stem = path.posix.basename(from, '.rs'); return ['mod', 'main', 'lib'].includes(stem) ? dir : path.posix.join(dir, stem); };
  const rustModuleFile = dir => exists(`${dir}.rs`) ?? exists(`${dir}/mod.rs`) ?? exists(`${dir}/lib.rs`) ?? exists(`${dir}/main.rs`);
  const resolveRustMod = (from, name) => { const base = rustModuleDir(from); return exists(path.posix.normalize(`${base}/${name}.rs`)) ?? exists(path.posix.normalize(`${base}/${name}/mod.rs`)); };
  const rustCrates = new Map();
  for (const f of files) if (/(^|\/)Cargo\.toml$/.test(f.rel)) {
    const name = (await fs.readFile(f.abs, 'utf8').catch(() => '')).match(/^\[package\][^[]*?^\s*name\s*=\s*"([^"]+)"/ms)?.[1];
    if (name) rustCrates.set(name.replace(/-/g, '_'), path.posix.join(path.posix.dirname(f.rel), 'src').replace(/^\.\//, ''));
  }
  const rustCrateSrc = from => { let dir = path.posix.dirname(from); while (dir && dir !== '.') { if (path.posix.basename(dir) === 'src' && exists(path.posix.join(path.posix.dirname(dir), 'Cargo.toml'))) return dir; dir = path.posix.dirname(dir); } return null; };
  const resolveRustUse = (from, spec) => {
    const segs = spec.split('::').filter(Boolean);
    let base;
    if (segs[0] === 'crate') { base = rustCrateSrc(from); segs.shift(); }
    else if (segs[0] === 'self') { base = rustModuleDir(from); segs.shift(); }
    else if (segs[0] === 'super') { base = rustModuleDir(from); while (segs[0] === 'super') { segs.shift(); base = path.posix.dirname(base); } }
    else if (rustCrates.has(segs[0])) base = rustCrates.get(segs.shift());
    if (!base || base === '.') return null;
    for (let i = segs.length; i >= 1; i--) { const p = `${base}/${segs.slice(0, i).join('/')}`; const hit = exists(`${p}.rs`) ?? exists(`${p}/mod.rs`); if (hit) return hit; }
    return rustModuleFile(base);
  };

  for (const n of nodes.values()) {
    if (n.kind === 'scene') {
      const text = await fs.readFile(byRel.get(n.file).abs, 'utf8').catch(() => '');
      if (n.language.startsWith('godot')) {
        for (const m of text.matchAll(/\[ext_resource[^\]]*?path="([^"]+)"/g)) { const hit = resolveRes(n.file, m[1]); if (hit) addEdge(n.file, hit, 'resource'); }
      } else {
        const uroot = unityRoots.find(r => !r || n.file.startsWith(`${r}/`));
        const guids = await unityGuidMap(path.join(root, uroot ?? ''));
        for (const g of new Set([...text.matchAll(/guid:\s*([0-9a-f]{32})/g)].map(m => m[1]))) {
          const asset = guids.get(g);
          const rel = asset && exists((uroot ? `${uroot}/` : '') + asset);
          if (rel && (rel.endsWith('.cs') || /\.(prefab|unity|asset)$/.test(rel))) addEdge(n.file, rel, rel.endsWith('.cs') ? 'script' : 'asset');
        }
      }
      continue;
    }
    if (!n.sym) continue;
    for (const d of n.sym.deps) {
      let hit = null;
      switch (n.language) {
        case 'gdscript': case 'shader': hit = resolveRes(n.file, d.spec); break;
        case 'javascript': case 'typescript': hit = resolveJs(n.file, d.spec); if (!hit && !/^[./]/.test(d.spec) && !wsPackages.has(splitSpecifier(d.spec).name)) external(externalOf(n.file, d.spec)); break;
        case 'python': hit = resolvePy(n.file, d.spec); if (!hit && !d.spec.startsWith('.')) external(d.spec.split('.')[0]); break;
        case 'c': case 'c-header': case 'cpp': case 'objc': if (d.kind === 'system') external(`<${d.spec}>`); else { hit = resolveInclude(n.file, d.spec); if (!hit) external(`"${d.spec}"`); } break;
        case 'ruby': hit = resolveRuby(n.file, d.spec, d.kind); if (!hit) external(d.spec); break;
        case 'php': hit = resolvePhp(n.file, d.spec, d.kind); if (!hit) external(d.spec); break;
        case 'lua': hit = resolveLua(n.file, d.spec); if (!hit) external(d.spec); break;
        case 'dart':
          hit = resolveDart(n.file, d.spec);
          if (!hit && /^(dart|package):/.test(d.spec)) external(d.spec.startsWith('package:') ? d.spec.slice(8).split('/')[0] : d.spec);
          break;
        case 'nim': {
          const spec = d.spec.replace(/\.nim$/, '');
          hit = exists(path.posix.normalize(path.posix.join(path.posix.dirname(n.file), `${spec}.nim`))) ?? exists(`${spec}.nim`);
          if (!hit) external(d.spec);
          break;
        }
        case 'zig':
          if (d.spec.endsWith('.zig')) hit = exists(path.posix.normalize(path.posix.join(path.posix.dirname(n.file), d.spec)));
          else external(d.spec);
          break;
        case 'rust': if (d.kind === 'mod') hit = resolveRustMod(n.file, d.spec); else { hit = resolveRustUse(n.file, d.spec); if (!hit && !/^(crate|self|super)(::|$)/.test(d.spec)) external(d.spec.split('::')[0]); } break;
        case 'go':
          if (goModule && d.spec.startsWith(`${goModule}/`)) {
            const pkgDir = d.spec.slice(goModule.length + 1);
            for (const f of files) if (path.posix.dirname(f.rel) === pkgDir && f.rel.endsWith('.go') && !f.rel.endsWith('_test.go')) addEdge(n.file, f.rel, 'import');
          } else external(d.spec);
          break;
        case 'java': case 'kotlin': case 'scala': {
          const cls = d.spec.split('.').pop();
          const cands = (typeIndex.get(cls) ?? []).filter(f => f.replace(/\.(java|kt|scala)$/, '').endsWith(d.spec.replace(/\./g, '/')));
          if (cands[0]) hit = cands[0]; else if (cls !== '*') external(d.spec.split('.').slice(0, 2).join('.'));
          break;
        }
        case 'csharp': external(d.spec.split('.').slice(0, 2).join('.')); break;
        default: break;
      }
      if (hit) addEdge(n.file, hit, d.kind ?? 'import');
    }
  }
  // Type references (C#, GDScript class_name, Java/Kotlin same-package, Swift…)
  for (const [file, ids] of identCache) {
    for (const id of ids) {
      const owners = typeIndex.get(id);
      if (!owners || owners.length > 3) continue;
      for (const o of owners) if (o !== file) addEdge(file, o, 'type');
    }
  }

  // Entry points
  const entry = new Set();
  for (const e of engines) {
    if (e.id === 'godot') {
      const base = e.root ? `${e.root}/` : '';
      if (e.details.mainScene) { const r = exists(base + e.details.mainScene.replace(/^res:\/\//, '')); if (r) entry.add(r); }
      for (const a of e.details.autoload) { const r = exists(base + a.path.replace(/^res:\/\//, '')); if (r) entry.add(r); }
    }
    if (e.id === 'unity') for (const s of e.details.buildScenes) { const r = exists((e.root ? `${e.root}/` : '') + s); if (r) entry.add(r); }
    if (e.id === 'node') for (const m of [e.details.main, ...(e.details.starts ?? [])].filter(Boolean)) { const r = exists(path.posix.normalize((e.root ? `${e.root}/` : '') + m)); if (r) entry.add(r); }
  }
  for (const n of nodes.values()) if (n.sym?.entry || /(^|\/)(main\.(rs|go|py|c|cpp|cc|lua)|__main__\.py|Program\.cs)$/.test(n.file)) entry.add(n.file);

  const out = new Map([...nodes.keys()].map(k => [k, []]));
  const inc = new Map([...nodes.keys()].map(k => [k, 0]));
  for (const e of edges) { if (!out.has(e.from) || !nodes.has(e.to)) continue; out.get(e.from).push(e.to); inc.set(e.to, inc.get(e.to) + 1); }
  const { sccs, order } = tarjanOrder([...nodes.keys()], out);
  const cycles = sccs.filter(c => c.length > 1).sort((a, b) => b.length - a.length);
  const orphans = [...nodes.keys()].filter(k => !inc.get(k) && !entry.has(k) && nodes.get(k).kind !== 'scene' && !(out.get(k).length));
  let workspace = null;
  if (wsPackages.size > 1 || aliasEdges || importMapEdges) {
    // Package-level view: which workspace package uses which (counts of file imports across packages).
    const dirs = [...wsPackages.entries()].map(([name, w]) => ({ name, dir: w.dir })).sort((a, b) => b.dir.length - a.dir.length);
    const pkgOf = rel => dirs.find(d => !d.dir || rel === d.dir || rel.startsWith(`${d.dir}/`))?.name ?? null;
    const files = new Map(), links = new Map();
    for (const k of nodes.keys()) { const p = pkgOf(k); if (p) files.set(p, (files.get(p) ?? 0) + 1); }
    for (const e of edges) {
      const a = pkgOf(e.from), b = pkgOf(e.to);
      if (!a || !b || a === b) continue;
      const key = `${a}\0${b}`; links.set(key, (links.get(key) ?? 0) + 1);
    }
    workspace = {
      packages: wsPackages.size, workspaceEdges, aliasEdges, importMapEdges,
      packageList: dirs.map(d => ({ name: d.name, dir: d.dir || '.', files: files.get(d.name) ?? 0 })).sort((a, b) => b.files - a.files),
      packageEdges: [...links.entries()].map(([k, uses]) => { const [from, to] = k.split('\0'); return { from, to, uses }; }).sort((a, b) => b.uses - a.uses),
    };
  }
  return { root, truncated, unreadable, engines, godotRoots, workspace, nodes, edges: edges.filter(e => nodes.has(e.to)), externals, cycles, order, entryPoints: [...entry], orphans, inDegree: inc, outEdges: out };
}

function commonPrefix(a, b) { let i = 0; while (i < a.length && i < b.length && a[i] === b[i]) i++; return i; }

/** Strongly connected components (iterative Tarjan) + an order where dependencies come before dependents. */
export function tarjanOrder(keys, out) {
  let index = 0;
  const idx = new Map(), low = new Map(), onStack = new Set(), stack = [], sccs = [];
  for (const start of keys) {
    if (idx.has(start)) continue;
    const work = [[start, 0]];
    idx.set(start, index); low.set(start, index); index++; stack.push(start); onStack.add(start);
    while (work.length) {
      const top = work[work.length - 1];
      const [v, i] = top;
      const next = out.get(v) ?? [];
      if (i < next.length) {
        top[1]++;
        const w = next[i];
        if (!out.has(w)) continue;
        if (!idx.has(w)) { idx.set(w, index); low.set(w, index); index++; stack.push(w); onStack.add(w); work.push([w, 0]); }
        else if (onStack.has(w)) low.set(v, Math.min(low.get(v), idx.get(w)));
      } else {
        work.pop();
        if (work.length) { const u = work[work.length - 1][0]; low.set(u, Math.min(low.get(u), low.get(v))); }
        if (low.get(v) === idx.get(v)) {
          const comp = [];
          let w;
          do { w = stack.pop(); onStack.delete(w); comp.push(w); } while (w !== v);
          sccs.push(comp.sort());
        }
      }
    }
  }
  // Tarjan emits SCCs in reverse topological order of the condensation: a component comes after the ones
  // it depends on. With edges pointing from user to dependency, that is exactly "dependencies first".
  return { sccs, order: sccs.flat() };
}

/** Test files: under a test folder, or named *.test.*, *.spec.*, *_test.*, test_*. */
export const isTestFile = rel => /(^|\/)(tests?|__tests__|specs?|testing)\//.test(rel) || /(\.(test|spec)\.\w+|_tests?\.\w+)$/.test(rel) || /(^|\/)test_[^/]+$/.test(rel);

export function graphMermaid(graph, max = 60, only = null) {
  let keep;
  if (only) keep = [...new Set(only)].filter(k => graph.nodes.has(k));
  else {
    const score = k => (graph.inDegree.get(k) ?? 0) + (graph.outEdges.get(k)?.length ?? 0);
    // Tests depend on many files, so by degree alone they would crowd out the modules a reader wants to see.
    const ranked = [...graph.nodes.keys()].sort((a, b) => score(b) - score(a));
    keep = [...ranked.filter(k => !isTestFile(k)), ...ranked.filter(isTestFile)].slice(0, max);
  }
  const id = new Map(keep.map((k, i) => [k, `f${i}`]));
  const lines = ['graph LR'];
  for (const k of keep) lines.push(`  ${id.get(k)}["${path.posix.basename(k).replace(/"/g, "'")}"]`);
  let shown = 0;
  for (const e of graph.edges) {
    if (!id.has(e.from) || !id.has(e.to)) continue;
    lines.push(`  ${id.get(e.from)} --> ${id.get(e.to)}`);
    if (++shown > 250) break;
  }
  return lines.join('\n');
}

/**
 * What a set of files needs to move as a whole: every file they import, transitively, over the full edge list (not the
 * capped one a listing returns). Grouped by top folder, so "can this module be lifted out as-is" is one answer: the
 * files outside the starting folders are the coupling to cut or bring along.
 */
export function closureOf(g, starts) {
  const list = (Array.isArray(starts) ? starts : [starts]).map(s => String(s).replace(/\\/g, '/').replace(/^\.\//, '')).filter(Boolean);
  const keys = [...g.nodes.keys()];
  const found = [], missing = [];
  for (const s of list) {
    if (g.nodes.has(s)) { found.push(s); continue; }
    // a folder means every file in it; otherwise the closest file name
    const inDir = keys.filter(k => k.startsWith(`${s.replace(/\/$/, '')}/`));
    if (inDir.length) { found.push(...inDir); continue; }
    const near = closest(s, keys, 6);
    missing.push(near ? { file: s, didYouMean: near } : { file: s });
  }
  const seen = new Set(found), queue = [...found];
  while (queue.length) for (const t of g.outEdges.get(queue.pop()) ?? []) if (!seen.has(t)) { seen.add(t); queue.push(t); }
  const top = f => (f.includes('/') ? f.slice(0, f.indexOf('/')) : '.');
  const areas = new Set(found.map(top));
  const lines = f => g.nodes.get(f)?.lines ?? 0;
  const outside = new Map();
  for (const f of seen) if (!areas.has(top(f))) outside.set(top(f), [...(outside.get(top(f)) ?? []), f]);
  const total = [...seen].reduce((a, f) => a + lines(f), 0);
  const out = [...outside.entries()].map(([folder, files]) => ({ folder, files: files.sort(), lines: files.reduce((a, f) => a + lines(f), 0) })).sort((a, b) => b.lines - a.lines);
  return {
    starts: found.length > 12 ? [...found.slice(0, 12), `+${found.length - 12} more`] : found,
    files: seen.size, lines: total,
    // Never claim it when a start was not found or the project was only partly read.
    selfContained: found.length > 0 && out.length === 0 && !missing.length && !g.truncated,
    outside: out,
    ...(missing.length ? { missing } : {}),
    verdict: !found.length ? 'none of the starting files are in the graph'
      : out.length === 0 && (missing.length || g.truncated) ? `unknown: ${missing.length ? `${missing.length} starting file(s) not found` : 'the project was only partly read'}; no outside files seen so far`
      : out.length === 0 ? `self-contained: ${seen.size} file(s), ${total} lines, all under ${[...areas].join(', ')}; it can move as a whole`
        : `needs ${out.reduce((a, o) => a + o.files.length, 0)} file(s) outside ${[...areas].join(', ')} (${out.map(o => `${o.folder} ${o.lines} lines`).join(', ')}): cut that coupling or bring those files along`,
  };
}

async function resolveFocus(g, raw) {
  const keys = [...g.nodes.keys()];
  const input = String(raw).trim();
  const norm = s => path.posix.normalize(s.replace(/\\/g, '/')).replace(/^\.\//, '');
  const insideRoot = rel => rel && !rel.startsWith('..') && !path.isAbsolute(rel);
  const candidates = [];

  if (path.isAbsolute(input)) {
    const rel = path.relative(g.root, path.resolve(input));
    if (insideRoot(rel)) candidates.push(norm(rel));
  } else if (/^res:\/\//i.test(input)) {
    const sub = input.slice(6);
    for (const r of (g.godotRoots?.length ? g.godotRoots : [''])) candidates.push(norm(r ? `${r}/${sub}` : sub));
  } else {
    const c = norm(input);
    if (insideRoot(c)) candidates.push(c);
  }

  const pick = hits => {
    if (hits.length === 1) return hits[0];
    if (hits.length > 1) throw new RPError('INVALID_ARGUMENT', `Ambiguous focus "${raw}": matches ${hits.join(', ')}.`, { candidates: hits });
    return null;
  };

  const exact = pick([...new Set(candidates)].filter(c => g.nodes.has(c)));
  if (exact) return exact;
  for (const c of candidates) {
    const lc = c.toLowerCase();
    const hit = pick(keys.filter(k => k.toLowerCase() === lc));
    if (hit) return hit;
  }

  const q = candidates[0] ?? norm(input);
  const ql = q.toLowerCase();
  const suffixHit =
    pick(keys.filter(k => k === q || k.endsWith(`/${q}`))) ??
    pick(keys.filter(k => k.toLowerCase() === ql || k.toLowerCase().endsWith(`/${ql}`)));
  if (suffixHit) return suffixHit;

  // Report existing non-code/non-scene files (like images) instead of saying "not found".
  for (const c of candidates) {
    const target = path.resolve(g.root, c);
    if (!insideRoot(path.relative(g.root, target))) continue;
    const st = await statOrNull(target);
    if (st?.isFile()) throw new RPError('INVALID_ARGUMENT', `Focus file "${raw}" exists, but is not a code or scene node in the dependency graph.`);
  }

  const near = closest(q, keys, 6) ?? (!q.includes('/') ? closest(q, keys.map(k => path.posix.basename(k)), 6) : null);
  throw new RPError(
    'INVALID_ARGUMENT',
    `Focus file "${raw}" was not found in the dependency graph.${near ? ` Did you mean "${near}"?` : ''}`,
    near ? { didYouMean: near } : undefined,
  );
}

function bfsNeighbors(start, adj, maxDepth) {
  const seen = new Set([start]);
  const out = [];
  let frontier = [start];
  for (let d = 1; d <= maxDepth && frontier.length; d++) {
    const next = [];
    for (const cur of frontier) {
      const neighbors = [...(adj.get(cur) ?? [])].sort((a, b) => a.file.localeCompare(b.file));
      for (const n of neighbors) {
        if (seen.has(n.file)) continue;
        seen.add(n.file);
        out.push(d === 1 ? { file: n.file, depth: d, kind: n.kind } : { file: n.file, depth: d });
        next.push(n.file);
      }
    }
    frontier = next.sort((a, b) => a.localeCompare(b));
  }
  return out;
}

export async function graphTool({ path: dir, limit, format = 'json', closure, focus, depth = 2 } = {}) {
  const hasText = v => (typeof v === 'string' ? v.trim() !== '' : v !== undefined && v !== null && v !== '');
  const hasClosure = Array.isArray(closure) ? closure.some(hasText) : hasText(closure);
  const hasFocus = hasText(focus);
  if (hasClosure && hasFocus) throw new RPError('INVALID_ARGUMENT', 'Use either closure or focus, not both.');
  const g = await buildGraph(dir);
  if (hasClosure) {
    const c = closureOf(g, closure);
    return { root: g.root, truncated: g.truncated, fileCount: g.nodes.size, edgeCount: g.edges.length, closure: c,
      next: `Whole graph: re_graph ${JSON.stringify({ path: g.root })}. The files of one area: re_symbols ${JSON.stringify({ path: g.root, match: '<name>' })}.` };
  }
  if (hasFocus) {
    const file = await resolveFocus(g, focus);
    const parsedDepth = Number(depth ?? 2);
    const maxDepth = Number.isFinite(parsedDepth) ? Math.max(1, Math.min(10, Math.trunc(parsedDepth))) : 2;
    const cap = limit === undefined ? 50 : Math.max(1, Math.min(5000, limit));
    const fwd = new Map(), rev = new Map();
    for (const e of g.edges) {
      if (!fwd.has(e.from)) fwd.set(e.from, []);
      fwd.get(e.from).push({ file: e.to, kind: e.kind });
      if (!rev.has(e.to)) rev.set(e.to, []);
      rev.get(e.to).push({ file: e.from, kind: e.kind });
    }
    const deps = bfsNeighbors(file, fwd, maxDepth);
    const users = bfsNeighbors(file, rev, maxDepth);
    const depSet = new Set(deps.map(d => d.file));
    const portFirst = g.order.filter(f => depSet.has(f));
    const cycle = g.cycles.find(c => c.includes(file)) ?? [];
    const mermaidNodes = new Set([file, ...deps.map(d => d.file), ...users.map(u => u.file)]);
    return {
      root: g.root, truncated: g.truncated,
      ...(g.unreadable?.length ? { unreadable: g.unreadable, warnings: [`${g.unreadable.length} folder(s) could not be read; the graph does not cover them.`] } : {}),
      fileCount: g.nodes.size, edgeCount: g.edges.length,
      focus: {
        file, depth: maxDepth,
        dependsOn: deps.slice(0, cap), ...(deps.length > cap ? { dependsOnTruncated: true } : {}),
        usedBy: users.slice(0, cap), ...(users.length > cap ? { usedByTruncated: true } : {}),
        cycle,
        portFirst: portFirst.slice(0, cap), ...(portFirst.length > cap ? { portFirstTruncated: true } : {}),
      },
      ...(format === 'mermaid' || format === 'both' ? { mermaid: graphMermaid(g, undefined, mermaidNodes) } : {}),
      next: `Symbols: re_symbols ${JSON.stringify({ path: path.join(g.root, file) })}. To port: port_plan ${JSON.stringify({ source: g.root, to: '<engine>' })}.`,
    };
  }
  // Small by default (portOrder and mostUsed already summarise the edges); an explicit limit asks for more.
  const small = limit === undefined;
  const max = small ? 30 : Math.max(10, Math.min(5000, limit));
  const edgeMax = small ? 15 : max * 3;
  const listMax = small ? 20 : max; // entry points, orphans and externals
  const cycleMax = small ? 5 : 20;
  const files = [...g.nodes.values()].map(n => ({ file: n.file, language: n.language, ...(n.lines != null ? { lines: n.lines } : {}), dependsOn: g.outEdges.get(n.file).length, usedBy: g.inDegree.get(n.file) }));
  files.sort((a, b) => b.usedBy - a.usedBy || b.dependsOn - a.dependsOn);
  const ext = [...g.externals.entries()].sort((a, b) => b[1] - a[1]).slice(0, listMax).map(([name, uses]) => ({ name, uses }));
  return {
    root: g.root, truncated: g.truncated, ...(g.unreadable?.length ? { unreadable: g.unreadable, warnings: [`${g.unreadable.length} folder(s) could not be read; the graph does not cover them.`] } : {}), fileCount: g.nodes.size, edgeCount: g.edges.length,
    entryPoints: g.entryPoints.slice(0, listMax), ...(g.entryPoints.length > listMax ? { entryPointCount: g.entryPoints.length } : {}),
    cycles: g.cycles.slice(0, cycleMax).map(c => c.slice(0, small ? 10 : 30)), ...(g.cycles.length > cycleMax ? { cycleCount: g.cycles.length } : {}),
    orphans: g.orphans.slice(0, listMax), ...(g.orphans.length > listMax ? { orphanCount: g.orphans.length } : {}),
    ...(g.workspace ? { workspace: { packages: g.workspace.packages, resolvedByPackageName: g.workspace.workspaceEdges, resolvedByTsconfigPaths: g.workspace.aliasEdges, resolvedByImportMaps: g.workspace.importMapEdges, packageList: g.workspace.packageList.slice(0, max), packageEdges: g.workspace.packageEdges.slice(0, edgeMax) } } : {}),
    mostUsed: files.slice(0, small ? 12 : 25), externals: ext, ...(g.externals.size > ext.length ? { externalCount: g.externals.size } : {}),
    portOrder: g.order.slice(0, max), portOrderTruncated: g.order.length > max,
    edges: g.edges.slice(0, edgeMax), edgesTruncated: g.edges.length > edgeMax,
    ...(format === 'mermaid' || format === 'both' ? { mermaid: graphMermaid(g) } : {}),
    next: g.edges.length > edgeMax || g.order.length > max
      ? `Showing ${Math.min(edgeMax, g.edges.length)} of ${g.edges.length} edges and ${Math.min(max, g.order.length)} of ${g.order.length} files in portOrder (lists are short by default). More: re_graph ${JSON.stringify({ path: g.root, limit: Math.min(5000, Math.max(max * 2, 400)) })}. One area: re_symbols ${JSON.stringify({ path: g.root, match: '<name>' })}. To port: port_plan ${JSON.stringify({ source: g.root, to: '<engine>' })}.`
      : `One area: re_symbols ${JSON.stringify({ path: g.root, match: '<name>' })}. To port: port_plan ${JSON.stringify({ source: g.root, to: '<engine>' })}.`,
  };
}

export async function symbolsTool({ path: target, match, limit = 25 } = {}) {
  const st = await fs.stat(path.resolve(target ?? '')).catch(() => null);
  if (st?.isFile()) {
    const abs = path.resolve(target);
    const buf = await fs.readFile(abs);
    if (!isText(buf)) return { file: abs, error: 'binary file — use re_binary' };
    const sym = await fileSymbols(abs);
    if (!sym) return { file: abs, language: languageOf(abs), note: 'Not a recognised code file. Scenes: re_scene.' };
    return { file: abs, ...sym };
  }
  const g = await buildGraph(target);
  const want = match ? new RegExp(match.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*'), 'i') : null;
  const out = [];
  let classes = 0, functions = 0;
  for (const n of g.nodes.values()) {
    if (!n.sym) continue;
    classes += n.sym.classes.length; functions += n.sym.functions.length;
    const cls = n.sym.classes.filter(c => !want || want.test(c.name ?? '')).map(c => c.name ?? `(script extends ${c.extends})`);
    const fns = n.sym.functions.filter(f => !want || want.test(f.name)).map(f => f.name);
    if (want && !cls.length && !fns.length && !want.test(n.file)) continue;
    if (!want && !cls.length && !fns.length && !n.sym.signals?.length) continue; // nothing to show for this file
    const fnMax = want ? 120 : 40; // a match already narrows; without one, keep each file short
    out.push({ file: n.file, language: n.language, lines: n.lines, classes: cls.slice(0, 50), functions: fns.slice(0, fnMax), ...(fns.length > fnMax ? { functionCount: fns.length } : {}), ...(n.sym.signals?.length ? { signals: n.sym.signals.map(s => s.name) } : {}), ...(n.sym.exports?.length ? { exported: n.sym.exports.slice(0, 50) } : {}), ...(n.sym.unreal ? { unreal: n.sym.unreal } : {}) });
  }
  const max = Math.max(1, Math.min(5000, limit));
  const truncated = out.length > max;
  return {
    root: g.root, files: out.length, totalFiles: g.nodes.size, totalClasses: classes, totalFunctions: functions, ...(want ? { match } : {}),
    items: out.slice(0, max), truncated,
    ...(truncated || !out.length ? { next: !out.length ? `Nothing matched. Try a broader match, or re_graph ${JSON.stringify({ path: g.root })} for the structure.` : `Showing ${max} of ${out.length} files. Narrow it: re_symbols ${JSON.stringify({ path: g.root, match: '<name or *pattern*>' })} or point path at a subfolder.` } : {}),
  };
}
