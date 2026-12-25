// Project and build reconnaissance: what is in this folder, which engine/framework made it, which
// languages, where it starts. Works on source projects and on exported games (Godot, Unity, Unreal…).
import fs from 'node:fs/promises';
import path from 'node:path';
import { RPError, requireDir, walk, readAt, countLines, isText, MiB, nextFields } from './util.mjs';
import { LANGUAGE_BY_EXT, CODE_LANGUAGES } from './symbols.mjs';
import { parseGodotProject } from './scene.mjs';
import { workspaceTooling, pnpmWorkspaceGlobs } from './jsworkspace.mjs';

const CATEGORY_BY_EXT = {};
const cat = (name, exts) => exts.split(' ').forEach(e => { CATEGORY_BY_EXT[`.${e}`] = name; });
cat('scene', 'tscn scn unity prefab umap');
cat('resource', 'rxdata rvdata rvdata2 ldb lmt lmu tres res asset mat anim controller overrideController uasset physicmaterial mask playable lighting');
cat('image', 'png jpg jpeg tga bmp gif webp psd exr hdr dds ktx ktx2 pvr astc qoi svg tif tiff ico basis');
cat('audio', 'wav ogg mp3 flac aif aiff opus wem bnk bank fsb xm it mod s3m mid midi');
cat('model', 'fbx obj gltf glb blend dae 3ds max ma mb ply stl usd usda usdc usdz vox');
cat('font', 'ttf otf woff woff2 fnt');
cat('video', 'mp4 webm ogv mov avi mkv bik bk2 usm');
cat('config', 'json yaml yml toml ini cfg xml plist properties godot import meta csproj sln vcxproj uproject uplugin gradle cmake lock editorconfig gitignore gitattributes');
cat('build-binary', 'rgssad rgss2a rgss3a exe dll so dylib pck pak mpq cpk bsa ba2 ucas utoc bundle assets ress resource apk aab ipa jar class dex wasm pdb lib a o x86_64 x86_32 arm64 node');
cat('docs', 'md txt rst pdf html htm');

// npm dependency → framework name, for "what is this built with" in JS/TS projects.
const JS_FRAMEWORKS = [['three', 'three.js'], ['phaser', 'Phaser'], ['@babylonjs/core', 'Babylon.js'], ['babylonjs', 'Babylon.js'], ['pixi.js', 'PixiJS'], ['playcanvas', 'PlayCanvas'], ['excalibur', 'Excalibur'], ['kaboom', 'Kaboom'], ['kaplay', 'KAPLAY'], ['melonjs', 'melonJS'], ['kontra', 'Kontra'], ['@react-three/fiber', 'React Three Fiber'],
  ['matter-js', 'Matter.js'], ['@dimforge/rapier3d', 'Rapier'], ['@dimforge/rapier3d-compat', 'Rapier'], ['@dimforge/rapier2d', 'Rapier'], ['@dimforge/rapier2d-compat', 'Rapier'], ['cannon-es', 'cannon-es'], ['planck', 'Planck.js'], ['howler', 'Howler.js'], ['tone', 'Tone.js'],
  ['electron', 'Electron'], ['electron-vite', 'Electron'], ['electron-builder', 'Electron'], ['@tauri-apps/api', 'Tauri'], ['@capacitor/core', 'Capacitor'], ['react-native', 'React Native'], ['expo', 'Expo'],
  ['react', 'React'], ['vue', 'Vue'], ['svelte', 'Svelte'], ['solid-js', 'SolidJS'], ['preact', 'Preact'], ['@angular/core', 'Angular'], ['lit', 'Lit'],
  ['next', 'Next.js'], ['nuxt', 'Nuxt'], ['@sveltejs/kit', 'SvelteKit'], ['@solidjs/start', 'SolidStart'], ['astro', 'Astro'], ['@remix-run/react', 'Remix'], ['react-router', 'React Router'],
  ['vite', 'Vite'], ['webpack', 'webpack'], ['esbuild', 'esbuild'],
  ['express', 'Express'], ['fastify', 'Fastify'], ['hono', 'Hono'], ['koa', 'Koa'], ['@nestjs/core', 'NestJS'], ['elysia', 'Elysia'],
  ['effect', 'Effect'], ['drizzle-orm', 'Drizzle ORM'], ['@prisma/client', 'Prisma'], ['@trpc/server', 'tRPC'],
  ['@modelcontextprotocol/sdk', 'MCP SDK'], ['ai', 'Vercel AI SDK'], ['@opentui/core', 'OpenTUI'], ['ink', 'Ink (terminal UI)'], ['sst', 'SST']];

/** The file a package script starts (`node x.js`, `tsx src/a.ts`, `bun run --cwd pkg src/index.ts`). A leading \0 marks a path relative to --cwd's target, already joined. */
function scriptEntry(cmd) {
  if (typeof cmd !== 'string') return null;
  for (const part of cmd.split(/&&|\|\||;|\|/)) {
    const t = part.trim().split(/\s+/);
    const i = t.findIndex(x => /^(node|tsx|ts-node|bun|deno|esno|vite-node)$/.test(x));
    if (i < 0) continue;
    let cwd = null;
    for (let j = i + 1; j < t.length; j++) {
      const x = t[j];
      if (x === 'run' || x === 'x') continue;
      if (x === '--cwd' && t[j + 1]) { cwd = t[++j]; continue; }
      if (x.startsWith('--cwd=')) { cwd = x.slice(6); continue; }
      if (x.startsWith('-')) continue;
      if (/\.[cm]?[jt]sx?$/.test(x)) return cwd ? `\0${path.posix.normalize(path.posix.join(cwd, x))}` : x;
    }
  }
  return null;
}

function categoryOf(f) {
  const lang = LANGUAGE_BY_EXT[f.ext];
  if (lang && CODE_LANGUAGES.has(lang)) return 'code';
  if (lang === 'godot-scene' || lang === 'unity-scene' || lang === 'unity-prefab') return 'scene';
  if (lang === 'godot-resource') return 'resource';
  const base = path.basename(f.rel).toLowerCase();
  if (['makefile', 'cmakelists.txt', 'dockerfile', 'project.godot'].includes(base)) return 'config';
  return CATEGORY_BY_EXT[f.ext] ?? 'other';
}

async function readText(file, max = 256 * 1024) {
  try { const b = await readAt(file, 0, max); return isText(b) ? b.toString('utf8') : ''; } catch { return ''; }
}

const UNITY_VERSION = /\b(\d{4}\.\d+\.\d+[abfpx]\d+)\b/;

export async function detectEngines(root, files) {
  const engines = [];
  const rels = files.map(f => f.rel);
  const lower = new Map(files.map(f => [f.rel.toLowerCase(), f]));
  const has = rel => lower.has(rel.toLowerCase());
  const find = re => files.filter(f => re.test(f.rel));
  const add = e => engines.push(e);
  const depth = rel => rel.split('/').length;

  // Godot projects (shallowest project.godot first)
  for (const f of find(/(^|\/)project\.godot$/).sort((a, b) => depth(a.rel) - depth(b.rel)).slice(0, 5)) {
    const p = parseGodotProject(await readText(f.abs));
    add({ id: 'godot', name: `Godot ${p.version ?? (p.godotMajor ? `${p.godotMajor}.x` : '')}`.trim(), kind: 'project', root: path.posix.dirname(f.rel) === '.' ? '' : path.posix.dirname(f.rel), version: p.version, details: p, evidence: [f.rel] });
  }
  // Exported Godot games
  const pcks = find(/\.pck$/i);
  if (pcks.length) add({ id: 'godot-build', name: 'Godot exported game', kind: 'build', evidence: pcks.slice(0, 10).map(f => f.rel), details: { packs: pcks.map(f => ({ file: f.rel, size: f.size })) } });
  const exes = find(/\.(exe|x86_64|x86_32|arm64|app)$/i).filter(f => f.size > 1024 * 1024);
  for (const f of exes.slice(0, 20)) {
    const tail = await readAt(f.abs, f.size - 4, 4).catch(() => Buffer.alloc(0));
    if (tail.toString('latin1') === 'GDPC') add({ id: 'godot-build', name: 'Godot exported game (pack embedded in executable)', kind: 'build', evidence: [f.rel], details: { embeddedIn: f.rel } });
  }
  // Unity projects
  for (const f of find(/(^|\/)ProjectSettings\/ProjectVersion\.txt$/)) {
    const text = await readText(f.abs);
    const prefix = f.rel.replace(/ProjectSettings\/ProjectVersion\.txt$/, '');
    const manifest = await readText(path.join(root, prefix, 'Packages', 'manifest.json'));
    const pipeline = /render-pipelines\.high-definition/.test(manifest) ? 'HDRP' : /render-pipelines\.universal/.test(manifest) ? 'URP' : 'Built-in';
    const buildScenes = [...(await readText(path.join(root, prefix, 'ProjectSettings', 'EditorBuildSettings.asset'))).matchAll(/path: (Assets\/[^\n]+\.unity)/g)].map(m => m[1].trim());
    add({ id: 'unity', name: `Unity ${text.match(/m_EditorVersion:\s*(\S+)/)?.[1] ?? ''}`.trim(), kind: 'project', root: prefix.replace(/\/$/, ''), version: text.match(/m_EditorVersion:\s*(\S+)/)?.[1] ?? null, evidence: [f.rel], details: { renderPipeline: pipeline, inputSystem: /com\.unity\.inputsystem/.test(manifest), buildScenes, textSerialization: null } });
  }
  // Unity builds
  const ggm = find(/(^|\/)[^/]*_Data\/globalgamemanagers$|(^|\/)Data\/globalgamemanagers$/);
  if (ggm.length || rels.some(r => /(^|\/)UnityPlayer\.(dll|so|dylib)$/i.test(r))) {
    let version = null;
    if (ggm[0]) version = (await readAt(ggm[0].abs, 0, 256)).toString('latin1').match(UNITY_VERSION)?.[1] ?? null;
    const il2cpp = rels.some(r => /GameAssembly\.(dll|so|dylib)$/i.test(r) || /il2cpp_data\//.test(r));
    const managed = find(/_Data\/Managed\/Assembly-CSharp\.dll$/);
    // Serialized assets (scenes, shared assets, the compressed data.unity3d) and asset bundles, for re_archive.
    const assetFiles = find(/(^|\/)([^/]*_Data|Data)\/(data\.unity3d|level\d+|sharedassets\d+\.assets|resources\.assets|globalgamemanagers(\.assets)?)$/).map(f => f.rel)
      .sort((a, b) => Number(!/data\.unity3d$/.test(a)) - Number(!/data\.unity3d$/.test(b)) || a.localeCompare(b, 'en', { numeric: true }));
    const bundles = find(/StreamingAssets\/.+\.(bundle|unity3d|ab|assetbundle)$/i).map(f => f.rel);
    add({ id: 'unity-build', name: `Unity game build${version ? ` (${version})` : ''}`, kind: 'build', version, evidence: [...ggm.map(f => f.rel), ...rels.filter(r => /UnityPlayer\./.test(r))].slice(0, 5), details: { scriptingBackend: il2cpp ? 'IL2CPP' : managed.length ? 'Mono' : 'unknown', gameAssemblies: managed.map(f => f.rel), ...(assetFiles.length ? { assetFiles: assetFiles.slice(0, 12), ...(assetFiles.length > 12 ? { assetFileCount: assetFiles.length } : {}) } : {}), ...(bundles.length ? { assetBundles: bundles.slice(0, 8), assetBundleCount: bundles.length } : {}) } });
  }
  // Unreal
  for (const f of find(/\.uproject$/i)) {
    let json = {};
    try { json = JSON.parse(await readText(f.abs)); } catch { /* damaged */ }
    add({ id: 'unreal', name: `Unreal Engine ${json.EngineAssociation ?? ''}`.trim(), kind: 'project', root: path.posix.dirname(f.rel) === '.' ? '' : path.posix.dirname(f.rel), version: json.EngineAssociation ?? null, evidence: [f.rel], details: { modules: (json.Modules ?? []).map(m => m.Name), plugins: (json.Plugins ?? []).filter(p => p.Enabled).map(p => p.Name) } });
  }
  const paks = find(/Content\/Paks\/[^/]+\.pak$/i);
  if (paks.length) add({ id: 'unreal-build', name: 'Unreal Engine game build', kind: 'build', evidence: paks.slice(0, 5).map(f => f.rel), details: { paks: paks.map(f => f.rel), ioStore: rels.some(r => /\.utoc$/i.test(r)) } });
  // Other engines and frameworks
  if (find(/\.yyp$/i).length) add({ id: 'gamemaker', name: 'GameMaker project', kind: 'project', evidence: find(/\.yyp$/i).map(f => f.rel) });
  // GameMaker data files share the FORM format on every platform: data.win (Windows),
  // game.unx (Linux), game.ios (macOS) and game.droid (Android) — re_archive reads them all.
  const gmData = find(/(^|\/)(data\.win|game\.unx|game\.ios|game\.droid)$/i);
  if (gmData.length) add({ id: 'gamemaker-build', name: 'GameMaker game build', kind: 'build', evidence: gmData.map(f => f.rel) });
  const rpg = find(/(^|\/)js\/(rpg_core|rmmz_core)\.js$/);
  if (rpg.length) add({ id: 'rpgmaker', name: rpg[0].rel.includes('rmmz') ? 'RPG Maker MZ' : 'RPG Maker MV', kind: 'project', evidence: rpg.map(f => f.rel) });
  for (const [id, name, projectExt, archiveExt] of [['rpgmaker-xp', 'RPG Maker XP', 'rxproj', 'rgssad'], ['rpgmaker-vx', 'RPG Maker VX', 'rvproj', 'rgss2a'], ['rpgmaker-vxace', 'RPG Maker VX Ace', 'rvproj2', 'rgss3a']]) {
    const projects = find(new RegExp(`\\.${projectExt}$`, 'i'));
    const builds = find(new RegExp(`\\.${archiveExt}$`, 'i'));
    if (projects.length || builds.length) add({ id, name, kind: projects.length ? 'project' : 'build', evidence: [...projects, ...builds].slice(0, 5).map(f => f.rel) });
  }
  const oldRpg = find(/(^|\/)RPG_RT\.ldb$/i).filter(f => has(f.rel.replace(/\.ldb$/i, '.lmt')));
  if (oldRpg.length) add({ id: 'rpgmaker-2000', name: 'RPG Maker 2000/2003', kind: 'project', evidence: oldRpg.flatMap(f => [f.rel, lower.get(f.rel.replace(/\.ldb$/i, '.lmt').toLowerCase()).rel]).slice(0, 10) });
  if (find(/\.rpy$/).length || find(/\.rpa$/).length) add({ id: 'renpy', name: "Ren'Py", kind: find(/\.rpy$/).length ? 'project' : 'build', evidence: [...find(/\.rpy$/), ...find(/\.rpa$/)].slice(0, 5).map(f => f.rel) });
  // Rojo (Roblox): a default.project.json with a `tree` maps folder paths into the game.
  const rojo = find(/(^|\/)default\.project\.json$/i).slice(0, 5);
  for (const f of rojo) {
    let json;
    try { json = JSON.parse(await readText(f.abs)); } catch { continue; }
    if (!json || typeof json.tree !== 'object' || json.tree === null) continue;
    const paths = [];
    // Iterative walk: a Rojo tree is untrusted project data, and a deeply nested
    // (but valid) tree must not exhaust the JS call stack. Explicit stack, one pass.
    const stack = [json.tree];
    while (stack.length) {
      const node = stack.pop();
      if (!node || typeof node !== 'object') continue;
      if (typeof node.$path === 'string' && node.$path) paths.push(node.$path.replace(/\\/g, '/'));
      for (const [key, value] of Object.entries(node)) {
        if (key !== '$path' && value && typeof value === 'object') stack.push(value);
      }
    }
    add({ id: 'roblox', name: 'Roblox (Rojo)', kind: 'project', evidence: [f.rel], details: { paths: [...new Set(paths)].sort() } });
  }
  if (has('main.lua') && has('conf.lua')) add({ id: 'love2d', name: 'LÖVE (Love2D)', kind: 'project', evidence: ['main.lua', 'conf.lua'] });
  if (has('main.lua') && has('build.settings')) add({ id: 'solar2d', name: 'Solar2D (Corona)', kind: 'project', evidence: ['main.lua', 'build.settings'] });
  if (has('game.project')) add({ id: 'defold', name: 'Defold', kind: 'project', evidence: ['game.project'] });
  if (find(/\.c3proj$/i).length) add({ id: 'construct', name: 'Construct 3', kind: 'project', evidence: find(/\.c3proj$/i).map(f => f.rel) });
  // Cocos Creator 2.x: project.json carries the engine id ("cocos-creator-js") and version.
  // A project.json without that engine key is not a Cocos project.
  for (const f of find(/(^|\/)project\.json$/).slice(0, 5)) {
    let json = {};
    try { json = JSON.parse(await readText(f.abs)); } catch { continue; }
    if (!json || typeof json !== 'object' || typeof json.engine !== 'string' || !json.engine.startsWith('cocos-creator')) continue;
    const version = typeof json.version === 'string' ? json.version : null;
    add({ id: 'cocos-creator', name: `Cocos Creator${version ? ` ${version}` : ''}`, kind: 'project', root: path.posix.dirname(f.rel) === '.' ? '' : path.posix.dirname(f.rel), version, evidence: [f.rel], details: { engine: json.engine } });
  }
  // GDevelop: game.json carries a gdVersion key. A game.json without it is not a GDevelop project.
  for (const f of find(/(^|\/)game\.json$/).slice(0, 5)) {
    let json = {};
    try { json = JSON.parse(await readText(f.abs)); } catch { continue; }
    if (!json || typeof json !== 'object') continue;
    const gd = json.gdVersion;
    if (!gd || typeof gd !== 'object') continue;
    const version = typeof gd.major === 'number' ? `${gd.major}${typeof gd.minor === 'number' ? `.${gd.minor}` : ''}` : null;
    add({ id: 'gdevelop', name: `GDevelop${version ? ` ${version}` : ''}`, kind: 'project', root: path.posix.dirname(f.rel) === '.' ? '' : path.posix.dirname(f.rel), version, evidence: [f.rel], details: { gdVersion: gd } });
  }
  // Haxe: a *.hxml build file, or a Lime/OpenFL project.xml (the NMML format, which
  // declares its libraries with <haxelib name="...">). One entry per project folder.
  const HAXE_FRAMEWORKS = { flixel: 'HaxeFlixel', heaps: 'Heaps', openfl: 'OpenFL', ceramic: 'Ceramic' };
  const haxeDirs = new Map();
  const haxeHit = (dir, file, frameworks) => {
    const hit = haxeDirs.get(dir) ?? { evidence: [], frameworks: [] };
    hit.evidence.push(file);
    for (const fw of frameworks) if (fw && !hit.frameworks.includes(fw)) hit.frameworks.push(fw);
    haxeDirs.set(dir, hit);
  };
  for (const f of find(/\.hxml$/i)) {
    const libs = [...(await readText(f.abs)).matchAll(/^\s*-lib\s+(\S+)/gm)].map(m => m[1].toLowerCase());
    haxeHit(path.posix.dirname(f.rel) === '.' ? '' : path.posix.dirname(f.rel), f.rel, libs.map(l => HAXE_FRAMEWORKS[l]));
  }
  for (const f of find(/(^|\/)project\.xml$/)) {
    const t = await readText(f.abs);
    const libs = [...t.matchAll(/<haxelib\s+name\s*=\s*["']([^"']+)["']/gi)].map(m => m[1].toLowerCase());
    // A <haxelib> tag only appears in Lime/OpenFL project files; a bare <project> root
    // needs a Lime/OpenFL mention to count, so unrelated project.xml files stay out.
    if (!libs.length && !(/<project[\s>]/.test(t) && /\b(lime|openfl)\b/i.test(t))) continue;
    haxeHit(path.posix.dirname(f.rel) === '.' ? '' : path.posix.dirname(f.rel), f.rel, libs.map(l => HAXE_FRAMEWORKS[l]));
  }
  for (const [dir, hit] of haxeDirs) {
    const framework = hit.frameworks[0] ?? null;
    add({ id: 'haxe', name: `Haxe${framework ? ` (${framework})` : ''}`, kind: 'project', root: dir, evidence: hit.evidence.slice(0, 5), details: { ...(framework ? { framework } : {}) } });
  }
  for (const f of find(/(^|\/)Cargo\.toml$/).slice(0, 5)) {
    const t = await readText(f.abs);
    // Only dependency tables count: a description, comment or similarly named crate is not evidence.
    const deps = new Set();
    let dependencyTable = false;
    for (const raw of t.split('\n')) {
      const line = raw.replace(/#.*$/, '').trim();
      const section = line.match(/^\[([^\]]+)\]$/)?.[1];
      if (section) {
        dependencyTable = /(?:^|\.)(?:dependencies|dev-dependencies|build-dependencies)$/.test(section);
        const tableCrate = section.match(/(?:^|\.)(?:dependencies|dev-dependencies|build-dependencies)\.([\w-]+)$/)?.[1];
        if (tableCrate) deps.add(tableCrate);
      } else if (dependencyTable) {
        const name = line.match(/^["']?([\w-]+)["']?\s*=/)?.[1];
        if (name) deps.add(name);
      }
    }
    const libs = [['bevy', 'Bevy (Rust)'], ['macroquad', 'macroquad (Rust)'], ['ggez', 'ggez (Rust)'], ['fyrox', 'Fyrox (Rust)'], ['notan', 'Notan (Rust)'], ['raylib', 'raylib (Rust)']];
    const matched = libs.filter(([id]) => deps.has(id));
    for (const [id, name] of matched) add({ id, name, kind: 'project', evidence: [f.rel] });
    if (!matched.length && /^\s*\[package\]/m.test(t)) add({ id: 'rust', name: 'Rust crate', kind: 'project', evidence: [f.rel] });
  }
  for (const f of find(/(^|\/)go\.mod$/).slice(0, 5)) {
    const modules = new Set();
    let block = false;
    for (const raw of (await readText(f.abs)).split('\n')) {
      const line = raw.replace(/\/\/.*$/, '').trim();
      if (/^require\s*\($/.test(line)) { block = true; continue; }
      if (line === ')') { block = false; continue; }
      const spec = (block ? line : line.replace(/^require\s+/, '')).match(/^(\S+)\s+v\d[^\s]*$/)?.[1];
      if (spec && (block || /^require\s+/.test(line))) modules.add(spec);
    }
    const libs = [['ebitengine', 'Ebitengine', 'github.com/hajimehoshi/ebiten'], ['raylib-go', 'raylib-go', 'github.com/gen2brain/raylib-go'], ['pixel', 'Pixel', 'github.com/gopxl/pixel']];
    for (const [id, name, mod] of libs) if ([...modules].some(m => m === mod || /^\/v(?:[2-9]|[1-9][0-9]+)$/.test(m.slice(mod.length)) && m.startsWith(mod) || (id === 'raylib-go' && m === `${mod}/raylib`))) add({ id, name, kind: 'project', evidence: [f.rel] });
  }
  for (const f of find(/\.csproj$/i).slice(0, 20)) {
    const t = await readText(f.abs);
    if (/MonoGame\.Framework/i.test(t)) add({ id: 'monogame', name: 'MonoGame', kind: 'project', evidence: [f.rel] });
    else if (/\bFNA\b/.test(t)) add({ id: 'fna', name: 'FNA', kind: 'project', evidence: [f.rel] });
    else if (/Godot\.NET\.Sdk/i.test(t)) { /* part of a Godot .NET project */ }
  }
  // JVM game libraries, named by their Maven group in a build file (root and sub-projects)
  const JVM_GAME_LIBS = [
    ['libgdx', 'libGDX', /(?<![\w.-])com\.badlogicgames\.gdx(?![\w])/],
    ['lwjgl', 'LWJGL', /(?<![\w.-])org\.lwjgl(?![\w])/],
    ['jmonkeyengine', 'jMonkeyEngine', /(?<![\w.-])org\.jmonkeyengine(?![\w])/],
  ];
  const jvmFound = new Map();
  for (const f of find(/(^|\/)(build\.gradle(\.kts)?|pom\.xml|libs\.versions\.toml)$/i).sort((a, b) => depth(a.rel) - depth(b.rel)).slice(0, 20)) {
    const t = await readText(f.abs);
    for (const [id, , re] of JVM_GAME_LIBS) if (re.test(t)) jvmFound.set(id, [...(jvmFound.get(id) ?? []), f.rel]);
  }
  // libGDX's desktop backend pulls LWJGL in, so LWJGL is only named when libGDX was not found
  if (jvmFound.has('libgdx')) jvmFound.delete('lwjgl');
  for (const [id, name] of JVM_GAME_LIBS) if (jvmFound.has(id)) add({ id, name, kind: 'project', evidence: jvmFound.get(id).slice(0, 5) });
  const pkgFiles = find(/(^|\/)package\.json$/).filter(f => !f.rel.includes('node_modules')).sort((a, b) => a.rel.split('/').length - b.rel.split('/').length);
  const PKG_MAX = 60;
  for (const f of pkgFiles.slice(0, PKG_MAX)) {
    let pkg = {};
    try { pkg = JSON.parse(await readText(f.abs)); } catch { continue; }
    const deps = { ...pkg.dependencies, ...pkg.devDependencies };
    const found = JS_FRAMEWORKS.filter(([d]) => deps[d]).map(([, n]) => n);
    const pkgDir = path.posix.dirname(f.rel) === '.' ? '' : path.posix.dirname(f.rel);
    // Cocos Creator 3.x: package.json carries a creator key holding the engine version.
    if (pkg.creator && typeof pkg.creator === 'object' && typeof pkg.creator.version === 'string' && !engines.some(e => e.id === 'cocos-creator' && e.root === pkgDir)) {
      add({ id: 'cocos-creator', name: `Cocos Creator ${pkg.creator.version}`, kind: 'project', root: pkgDir, version: pkg.creator.version, evidence: [f.rel], details: { engine: 'cocos-creator' } });
    }
    const starts = [...(typeof pkg.bin === 'string' ? [pkg.bin] : Object.values(pkg.bin ?? {})), ...['start', 'dev', 'serve'].map(k => scriptEntry(pkg.scripts?.[k])).filter(Boolean)];
    // `bun run --cwd packages/cli src/index.ts` at the root starts a file in another package.
    for (let i = 0; i < starts.length; i++) if (typeof starts[i] === 'string' && starts[i].startsWith('\0')) starts[i] = path.posix.relative(pkgDir || '.', starts[i].slice(1)) || starts[i].slice(1);
    add({ id: 'node', name: `Node.js package${found.length ? ` (${[...new Set(found)].join(', ')})` : ''}`, kind: 'project', root: path.posix.dirname(f.rel) === '.' ? '' : path.posix.dirname(f.rel), evidence: [f.rel], details: { name: pkg.name, main: pkg.main, bin: pkg.bin, starts: [...new Set(starts)], ...packageScripts(pkg.scripts), frameworks: [...new Set(found)] } });
  }
  if (pkgFiles.length > 1 || rels.some(r => /^(turbo|nx|lerna|rush)\.json$|^pnpm-workspace\.yaml$/.test(r))) {
    let rootPkg = {};
    if (has('package.json')) { try { rootPkg = JSON.parse(await readText(path.join(root, 'package.json'))); } catch { /* damaged */ } }
    const { manager, tools } = workspaceTooling(rels, rootPkg);
    let declared = Array.isArray(rootPkg.workspaces) ? rootPkg.workspaces : rootPkg.workspaces?.packages ?? [];
    // pnpm ignores the workspaces field and reads its package globs from pnpm-workspace.yaml.
    if (!declared.length && has('pnpm-workspace.yaml')) declared = pnpmWorkspaceGlobs(await readText(path.join(root, 'pnpm-workspace.yaml')));
    if (declared.length || tools.length || pkgFiles.length > 2) {
      add({ id: 'js-monorepo', name: `JavaScript/TypeScript monorepo (${[manager, ...tools].filter(Boolean).join(', ') || 'workspaces'})`, kind: 'project', evidence: ['package.json', ...rels.filter(r => /^(turbo|nx|lerna|rush)\.json$|^pnpm-workspace\.yaml$|^bun\.lockb?$/.test(r))].filter(r => rels.includes(r)), details: { packageManager: manager, tools, workspaces: declared, packages: pkgFiles.length, packagesListed: Math.min(pkgFiles.length, PKG_MAX) } });
    }
  }
  if (rels.some(r => /(^|\/)resources\/app\.asar$/i.test(r))) add({ id: 'electron-build', name: 'Electron app build', kind: 'build', evidence: rels.filter(r => /app\.asar$/i.test(r)).slice(0, 3) });
  if (find(/(^|\/)pubspec\.yaml$/).length) add({ id: 'flutter', name: 'Flutter / Dart', kind: 'project', evidence: find(/(^|\/)pubspec\.yaml$/).map(f => f.rel) });
  const depthOfRel = r => r.split('/').length;
  const manifests = find(/(^|\/)AndroidManifest\.xml$/).map(f => f.rel).sort((a, b) => depthOfRel(a) - depthOfRel(b));
  if (manifests.length) {
    // The project root is the folder above src/main (and above app/ for a Gradle app module).
    const root = path.posix.dirname(manifests[0]).replace(/(^|\/)src\/main$/, '').replace(/(^|\/)app$/, '');
    add({ id: 'android', name: 'Android app', kind: 'project', root: root === '.' ? '' : root, evidence: manifests.slice(0, 3) });
  }
  if (find(/\.xcodeproj\//).length) add({ id: 'xcode', name: 'Xcode project (Apple)', kind: 'project', evidence: [...new Set(find(/\.xcodeproj\//).map(f => f.rel.split('.xcodeproj/')[0] + '.xcodeproj'))].slice(0, 3) });
  if (find(/\.sln$/i).length && !engines.some(e => ['unity', 'godot'].includes(e.id))) add({ id: 'dotnet', name: '.NET solution', kind: 'project', evidence: find(/\.sln$/i).map(f => f.rel).slice(0, 3) });
  for (const [file, id, name] of [['go.mod', 'go', 'Go module'], ['CMakeLists.txt', 'cmake', 'CMake (C/C++)'], ['pyproject.toml', 'python', 'Python project'], ['setup.py', 'python', 'Python project'], ['requirements.txt', 'python', 'Python project'], ['pom.xml', 'maven', 'Maven (Java)'], ['build.gradle', 'gradle', 'Gradle (JVM)'], ['build.gradle.kts', 'gradle', 'Gradle (JVM)'], ['Makefile', 'make', 'Makefile build']]) {
    if (has(file) && !engines.some(e => e.id === id)) add({ id, name, kind: 'project', evidence: [file] });
  }
  if (engines.some(e => e.id === 'python')) {
    // Python game libraries: a declared dependency (requirements.txt or pyproject.toml) or a
    // real `import` in a .py file.
    //
    // Only actual dependency declarations count. Searching the whole file text - the obvious
    // first thing to do - matches `name = "arcade"` in [project], a `# pygame` comment, or a
    // string in an unrelated field. So each manifest is parsed for the place its dependencies
    // live, and comments are stripped before anything is matched.
    const PY_GAME_LIBS = [
      ['pygame-ce', 'Pygame', 'pygame'],
      ['pygame', 'Pygame', 'pygame'],
      ['pyglet', 'pyglet', 'pyglet'],
      ['arcade', 'Arcade', 'arcade'],
      ['panda3d', 'Panda3D', 'panda3d'],
      ['ursina', 'Ursina', 'ursina'],
      ['pyxel', 'Pyxel', 'pyxel'],
    ];
    // Requirements lines: `name`, `name==1.0`, `name[extra]>=2`, `name @ url`. Drop comments
    // and the `-r`/`--option` lines, then take the distribution name before any specifier.
    const requirementNames = (text) => text
      .split(/\r?\n/)
      .map((l) => l.replace(/(^|\s)#.*$/, '').trim())
      .filter((l) => l && !l.startsWith('-'))
      .map((l) => (l.match(/^([A-Za-z0-9][A-Za-z0-9._-]*)/) ?? [])[1])
      .filter(Boolean)
      .map((n) => n.toLowerCase().replace(/[._]+/g, '-'));

    // pyproject.toml: keep only the dependency declarations - PEP 621's `dependencies = [...]`,
    // its optional groups, and poetry's dependency tables - so a project whose *name* is "arcade"
    // is not mistaken for one that depends on it.
    const pyprojectRequirementNames = (text) => {
      const names = [];
      const pushQuoted = (s) => {
        for (const q of s.matchAll(/"([^"]+)"|'([^']+)'/g)) names.push(q[1] ?? q[2]);
      };
      // Strip TOML comments only outside quoted strings.
      text = text.split(/\r?\n/).map(line => { let quote = null, escaped = false; for (let i = 0; i < line.length; i++) { const c = line[i]; if (escaped) { escaped = false; continue; } if (quote === '"' && c === '\\') { escaped = true; continue; } if (quote && c === quote) { quote = null; continue; } if (!quote && (c === '"' || c === "'")) { quote = c; continue; } if (!quote && c === '#') return line.slice(0, i); } return line; }).join('\n');
      // Split into `[table]` sections first: everything is then matched per section, with no
      // lookahead needed. Taking a section body with a `^\[` lookahead is fragile - it ends the
      // body at the first line that starts with `[`, which a multi-line array can do.
      const sections = [];
      let current = { name: '', body: '' };
      for (const line of text.split(/\r?\n/)) {
        const header = line.match(/^\s*\[([^\]]+)\]/);
        if (header) {
          if (current.name || current.body.trim()) sections.push(current);
          current = { name: header[1].trim(), body: '' };
        } else {
          current.body += line + '\n';
        }
      }
      sections.push(current);

      for (const { name, body } of sections) {
        if (name === 'project') {
          // dependencies = [...] (PEP 621, may span lines)
          for (const m of body.matchAll(/^\s*dependencies\s*=\s*\[((?:[^\]\"']|\"[^\"]*\"|'[^']*')*)\]/gm)) pushQuoted(m[1]);
        } else if (name === 'project.optional-dependencies') {
          for (const m of body.matchAll(/^\s*[\w-]+\s*=\s*\[((?:[^\]\"']|\"[^\"]*\"|'[^']*')*)\]/gm)) pushQuoted(m[1]);
        } else if (/^tool\.poetry(\..+)?\.dependencies$/.test(name) || name === 'tool.poetry.dependencies') {
          // Poetry: `name = "^1.0"` per line
          for (const m of body.matchAll(/^\s*([A-Za-z0-9][A-Za-z0-9._-]*)\s*=/gm)) names.push(m[1]);
        }
      }

      return names
        .map((n) => (n ?? '').match(/^([A-Za-z0-9][A-Za-z0-9._-]*)/)?.[1]) // "pyglet>=2.0" -> "pyglet"
        .filter((n) => n && n.toLowerCase() !== 'python')
        .map((n) => n.toLowerCase().replace(/[._]+/g, '-'));
    };

    const reqs = await readText(path.join(root, 'requirements.txt'));
    const pyproject = has('pyproject.toml') ? await readText(path.join(root, 'pyproject.toml')) : '';
    const reqNames = new Set(requirementNames(reqs)), projectNames = new Set(pyprojectRequirementNames(pyproject));

    // Imports: strip comments (a `# import pygame` must not count), then match `import x` /
    // `from x import` at the start of a logical line.
    const pyFiles = find(/\.py$/).slice(0, 200);
    const imports = await Promise.all(pyFiles.map((f) => readText(f.abs, 16384)));
    const importedModules = new Map();
    for (const [index, text] of imports.entries()) {
      for (const line of text.split(/\r?\n/)) {
        const code = line.replace(/(^|\s)#.*$/, '').trim();
        const m = code.match(/^(?:from\s+([A-Za-z_][\w.]*)\s+import\b|import\s+([A-Za-z_][\w.]*))/);
        if (!m) continue;
        const mod = (m[1] ?? m[2]).split('.')[0].toLowerCase();
        if (mod && !importedModules.has(mod)) importedModules.set(mod, pyFiles[index].rel);
      }
    }

    const pyFound = new Map();
    for (const [pkg, name, module] of PY_GAME_LIBS) {
      const evidence = [];
      if (reqNames.has(pkg)) evidence.push(`requirements.txt: ${pkg}`);
      if (projectNames.has(pkg)) evidence.push(`pyproject.toml: ${pkg}`);
      if (importedModules.has(module)) evidence.push(`${importedModules.get(module)}: import ${module}`);
      if (!evidence.length) continue;
      // pygame-ce is the maintained fork; name it once and do not add a second "Pygame".
      if (pkg === 'pygame' && pyFound.has('pygame-ce')) continue;
      pyFound.set(pkg, { name, evidence });
    }
    for (const [, { name, evidence }] of pyFound) {
      const id = name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
      if (!engines.some(e => e.id === id)) add({ id, name, kind: 'project', evidence });
    }
  }
  return engines;
}

export async function scanProject({ path: dir, maxFiles = 50000 } = {}) {
  let abs;
  try { abs = await requireDir(dir, 'project folder'); }
  catch (e) { if (e.code === 'NOT_A_FOLDER') throw new RPError('NOT_A_FOLDER', `${path.resolve(dir)} is a file. Use re_binary for executables/libraries, re_archive for packs and archives, re_probe for unknown formats.`); throw e; }
  const { files, truncated, skippedDirs, unreadable } = await walk(abs, { maxFiles: Math.min(Math.max(100, maxFiles), 500000) });
  const categories = {}, languages = {};
  let codeRead = 0;
  for (const f of files) {
    f.category = categoryOf(f);
    const c = (categories[f.category] ??= { files: 0, bytes: 0 });
    c.files++; c.bytes += f.size;
    const lang = LANGUAGE_BY_EXT[f.ext];
    if (f.category === 'code') {
      const l = (languages[lang] ??= { files: 0, lines: 0, bytes: 0 });
      l.files++; l.bytes += f.size;
      if (codeRead < 20000 && f.size < 4 * MiB) { codeRead++; l.lines += countLines(await fs.readFile(f.abs, 'utf8').catch(() => '')); }
    }
  }
  const engines = await detectEngines(abs, files);
  const depthOf = e => (e.root ? e.root.split('/').length : 0);
  const primary = engines.filter(e => e.kind === 'project').sort((a, b) => depthOf(a) - depthOf(b) || (b.id === 'js-monorepo') - (a.id === 'js-monorepo'))[0] ?? engines[0] ?? null;
  const entryPoints = [];
  for (const e of engines) {
    if (e.id === 'godot') {
      const base = e.root ? `${e.root}/` : '';
      if (e.details.mainScene) entryPoints.push({ file: base + e.details.mainScene.replace(/^res:\/\//, ''), why: 'Godot main scene (run/main_scene)' });
      for (const a of e.details.autoload) entryPoints.push({ file: base + a.path.replace(/^res:\/\//, ''), why: `Godot autoload "${a.name}"` });
    }
    if (e.id === 'unity') for (const s of e.details.buildScenes) entryPoints.push({ file: (e.root ? `${e.root}/` : '') + s, why: 'Unity scene in build settings' });
    if (e.id === 'node') {
      const base = e.root ? `${e.root}/` : '';
      if (e.details.main) entryPoints.push({ file: path.posix.normalize(base + e.details.main), why: 'package.json main' });
      for (const s of e.details.starts ?? []) entryPoints.push({ file: path.posix.normalize(base + s), why: 'package.json bin/start script' });
    }
    if (e.id === 'love2d' || e.id === 'solar2d') entryPoints.push({ file: 'main.lua', why: `${e.name} entry` });
    if (e.id === 'roblox') {
      for (const f of files.filter(f => /\.(lua|luau)$/i.test(f.rel) && /(^|\/)init\.(server|client)\.(lua|luau)$|[.(](server|client)\.(lua|luau)$/.test(f.rel)).slice(0, 20)) {
        const server = /server\.(lua|luau)$/i.test(f.rel);
        entryPoints.push({ file: f.rel, why: server ? 'Roblox server script' : 'Roblox client script' });
      }
    }
  }
  for (const f of files.filter(f => /(^|\/)(main\.(rs|go|py|c|cpp|cc)|__main__\.py|Program\.cs|index\.(html|js|ts))$/.test(f.rel)).slice(0, 10)) if (!entryPoints.some(p => p.file === f.rel)) entryPoints.push({ file: f.rel, why: 'conventional entry file name' });
  const biggest = [...files].sort((a, b) => b.size - a.size).slice(0, 12).map(f => ({ file: f.rel, size: f.size, category: f.category }));
  const binaries = files.filter(f => f.category === 'build-binary').slice(0, 50).map(f => ({ file: f.rel, size: f.size }));
  const sortObj = o => Object.fromEntries(Object.entries(o).sort((a, b) => b[1].bytes - a[1].bytes));
  return {
    root: abs, files: files.length, truncated, totalBytes: files.reduce((s, f) => s + f.size, 0), skippedDirs: skippedDirs.slice(0, 40), ...(unreadable.length ? { unreadable, warnings: [`${unreadable.length} folder(s) could not be read; results do not cover them.`] } : {}),
    primary: primary ? { id: primary.id, name: primary.name, kind: primary.kind } : null, engines, languages: sortObj(languages), categories: sortObj(categories),
    entryPoints, biggest, binaries,
    ...nextFields([...nextSteps(engines, binaries, abs), ...formatSteps(files, abs)]),
  };
}

/** The scripts an agent runs first (start, dev, build, test…), then the rest, at most 20; the total is kept. */
function packageScripts(scripts = {}) {
  const names = Object.keys(scripts ?? {});
  const key = /^(start|dev|build|test|serve|preview|lint|typecheck|check|format)(?::|$)/;
  const ordered = [...names.filter(n => key.test(n)), ...names.filter(n => !key.test(n))];
  return { scripts: ordered.slice(0, 20), ...(names.length > 20 ? { scriptCount: names.length } : {}) };
}

/** Follow-up tools for file formats seen in the tree (by name only; listed after the engine's own steps). */
function formatSteps(files, root) {
  const steps = [];
  const j = v => JSON.stringify(v);
  const first = test => files.find(f => test.test(f.rel));
  const at = f => `${root}/${f.rel}`;
  if (first(/\.(js|mjs|cjs|css)\.map$/i)) steps.push(`re_sourcemap ${j({ path: root })} rebuilds the original source tree from the source maps`);
  const catalog = first(/(^|\/)aa\/(catalog[^/]*\.json|settings\.json)$/i);
  if (catalog) steps.push(`re_addressables ${j({ path: at(catalog) })} maps Addressables keys to assets and bundles`);
  const wasm = first(/\.wasm$/i);
  if (wasm) steps.push(`re_wasm ${j({ file: at(wasm) })} for the WebAssembly module's functions and strings`);
  const db = first(/\.(sqlite3?|db)$/i);
  if (db) steps.push(`re_sqlite ${j({ file: at(db) })} for the schema and rows, when it is a SQLite database`);
  const lua = first(/\.(luac|ljbc)$/i);
  if (lua) steps.push(`re_lua ${j({ file: at(lua) })} for compiled Lua`);
  return steps;
}

function nextSteps(engines, binaries, root) {
  const steps = [];
  const j = v => JSON.stringify(v);
  if (engines.some(e => e.kind === 'project')) steps.push(`re_graph ${j({ path: root })} for the dependency graph and porting order`, `re_symbols ${j({ path: root, match: '<name>' })} for classes and functions`, `port_plan ${j({ source: root, to: '<unity|godot|godot-csharp|unreal|threejs|language>' })} to start a port`);
  if (engines.some(e => e.id === 'godot-build')) { const pck = binaries.find(b => /\.pck$/i.test(b.file ?? b.rel ?? b)); steps.push(`re_archive ${j({ file: pck ? `${root}/${pck.file ?? pck.rel ?? pck}` : `${root}/<game>.pck` })} to list the packed project`); }
  const unityBuild = engines.find(e => e.id === 'unity-build');
  if (unityBuild) {
    const assets = unityBuild.details.assetFiles ?? [];
    const packed = assets.find(a => /data\.unity3d$/.test(a));
    // Loose builds keep objects in level*/sharedassets* and only managers (with the scene list) in globalgamemanagers.
    const pick = packed ?? assets.find(a => /\/level0$/.test(a)) ?? assets.find(a => /sharedassets0\.assets$/.test(a)) ?? assets[0];
    if (pick) steps.push(`re_archive ${j({ file: `${root}/${pick}` })} lists ${packed ? 'the build\'s' : 'this file\'s'} objects and the C# scripts they use; action:"extract" writes textures as PNG, audio, TextAssets and objects${packed ? '' : '. Run it on each level*/sharedassets* file; globalgamemanagers holds the scene list'}`);
    if (unityBuild.details.assetBundles?.length) steps.push(`re_archive ${j({ file: `${root}/${unityBuild.details.assetBundles[0]}` })} unpacks an asset bundle the same way`);
    if (unityBuild.details.scriptingBackend !== 'IL2CPP') steps.push(`re_binary ${j({ file: `${root}/<Game>_Data/Managed/Assembly-CSharp.dll` })} lists the game classes (Mono builds)`);
  }
  const gmBuild = engines.find(e => e.id === 'gamemaker-build');
  if (gmBuild?.evidence?.length) steps.push(`re_archive ${j({ file: `${root}/${gmBuild.evidence[0]}` })} to list the packed game data`);
  const renpy = engines.find(e => e.id === 'renpy');
  const rpa = renpy?.evidence?.find(f => /\.rpa$/i.test(f));
  if (rpa) steps.push(`re_archive ${j({ file: `${root}/${rpa}` })} to list the archive's scripts, images and audio`);
  const electronBuild = engines.find(e => e.id === 'electron-build');
  if (electronBuild?.evidence?.length) steps.push(`re_archive ${j({ file: `${root}/${electronBuild.evidence[0]}` })} to list the app's packed files`);
  const unrealBuild = engines.find(e => e.id === 'unreal-build');
  if (unrealBuild?.details?.paks?.length) steps.push(`re_archive ${j({ file: `${root}/${unrealBuild.details.paks[0]}` })} to list the pak's cooked assets`);
  // Unity serialized files are read by re_archive (above), not re_binary.
  // Packs and archives are read by re_archive too: re_binary never names one.
  const PACK_EXT = /\.(pck|pak|utoc|ucas|bundle|assets|ress|resource)$/i;
  const exe = binaries.filter(b => { const f = b.file ?? b.rel ?? b; return !PACK_EXT.test(f) && !(unityBuild && /(\/level\d+|globalgamemanagers|data\.unity3d)$/.test(f)); });
  if (exe.length) { const b = exe[0]; steps.push(`re_binary ${j({ file: `${root}/${b.file ?? b.rel ?? b}` })} for executables and libraries`); }
  return steps;
}

export { categoryOf };
