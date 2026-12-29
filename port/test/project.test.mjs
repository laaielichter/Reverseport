import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const F = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const { scanProject } = await import('../src/scan.mjs');
const { graphTool, symbolsTool } = await import('../src/graph.mjs');
const { extractSymbols, stripComments } = await import('../src/symbols.mjs');

test('scan detects Godot project, version, main scene and autoloads', async () => {
  const s = await scanProject({ path: path.join(F, 'godot-mini') });
  assert.equal(s.primary.id, 'godot');
  assert.equal(s.engines[0].version, '4.3');
  assert.equal(s.languages.gdscript.files, 6);
  assert.deepEqual(s.entryPoints.map(e => e.file), ['main.tscn', 'global.gd']);
});

test('scan detects Unity project, version, pipeline and build scenes', async () => {
  const s = await scanProject({ path: path.join(F, 'unity-mini') });
  assert.equal(s.primary.id, 'unity');
  assert.equal(s.engines[0].version, '2022.3.45f1');
  assert.equal(s.engines[0].details.renderPipeline, 'URP');
  assert.deepEqual(s.engines[0].details.buildScenes, ['Assets/Scenes/Main.unity']);
});

test('graph: Godot loads, scene resources, class_name and autoload references; dependencies first', async () => {
  const g = await graphTool({ path: path.join(F, 'godot-mini') });
  const has = (a, b) => g.edges.some(e => e.from === a && e.to === b);
  assert.ok(has('main.tscn', 'actors/player.tscn'));
  assert.ok(has('actors/player.gd', 'actors/bullet.tscn'));
  assert.ok(has('actors/enemy.gd', 'actors/player.gd'), 'class_name Player');
  assert.ok(has('ui/hud.gd', 'global.gd'), 'autoload Global');
  const pos = f => g.portOrder.indexOf(f);
  for (const e of g.edges) assert.ok(pos(e.to) < pos(e.from), `${e.to} before ${e.from}`);
  assert.deepEqual(g.cycles, []);
});

test('graph focus: dependsOn, usedBy, depth, cycle, portFirst, mermaid and path resolution', async () => {
  const { tempDir } = await import('./helpers.mjs');
  const fs = await import('node:fs/promises');
  const mini = path.join(F, 'godot-mini');
  const full = await graphTool({ path: mini });

  const f1 = await graphTool({ path: mini, focus: 'actors/player.gd', depth: 1 });
  assert.equal(f1.focus.file, 'actors/player.gd');
  assert.equal(f1.focus.depth, 1);
  assert.ok(f1.focus.dependsOn.some(d => d.file === 'actors/bullet.tscn' && d.depth === 1 && d.kind));
  assert.ok(f1.focus.usedBy.some(u => u.file === 'actors/enemy.gd' && u.depth === 1 && u.kind));
  assert.equal(f1.focus.usedBy.some(u => u.file === 'main.tscn'), false);
  assert.deepEqual(f1.focus.cycle, []);
  for (const k of ['mostUsed', 'edges', 'portOrder', 'orphans']) assert.equal(k in f1, false, `${k} omitted`);
  assert.match(f1.next, /re_symbols/);

  const f2 = await graphTool({ path: mini, focus: 'actors/player.gd', depth: 2 });
  assert.ok(f2.focus.usedBy.some(u => u.file === 'main.tscn' && u.depth === 2));
  const pos = f => full.portOrder.indexOf(f);
  for (let i = 1; i < f2.focus.portFirst.length; i++) {
    assert.ok(pos(f2.focus.portFirst[i - 1]) < pos(f2.focus.portFirst[i]));
  }

  for (const variant of ['player.gd', 'res://actors/player.gd', 'ACTORS/PLAYER.GD', path.join(mini, 'actors', 'player.gd')]) {
    const r = await graphTool({ path: mini, focus: variant, depth: 1 });
    assert.equal(r.focus.file, 'actors/player.gd', variant);
  }
  await assert.rejects(
    () => graphTool({ path: mini, focus: 'plyer.gd' }),
    err => err.code === 'INVALID_ARGUMENT' && /did you mean/i.test(err.message),
  );
  await assert.rejects(
    () => graphTool({ path: mini, focus: '../package.json' }),
    err => err.code === 'INVALID_ARGUMENT' && /not found/i.test(err.message),
  );

  const fm = await graphTool({ path: mini, focus: 'actors/player.gd', depth: 1, format: 'mermaid' });
  assert.match(fm.mermaid, /player\.gd/);
  assert.match(fm.mermaid, /bullet\.tscn/);
  assert.match(fm.mermaid, /enemy\.gd/);
  assert.doesNotMatch(fm.mermaid, /hud\.gd/);

  const root = await tempDir();
  const put = async (rel, content) => { await fs.mkdir(path.join(root, path.dirname(rel)), { recursive: true }); await fs.writeFile(path.join(root, rel), content); };
  await put('a/helper.js', 'export const a = 1;\n');
  await put('b/helper.js', 'export const b = 2;\n');
  await put('c/x.js', "import { y } from './y.js'; export const x = y;\n");
  await put('c/y.js', "import { x } from './x.js'; export const y = x;\n");
  await put('c/z.js', "import { x } from './x.js'; export const z = x;\n");
  await put('icon.png', 'not-a-node');

  await assert.rejects(
    () => graphTool({ path: root, focus: 'helper.js' }),
    err => err.code === 'INVALID_ARGUMENT' && err.message.includes('a/helper.js') && err.message.includes('b/helper.js'),
  );
  await assert.rejects(
    () => graphTool({ path: root, focus: 'icon.png' }),
    err => err.code === 'INVALID_ARGUMENT' && /not a code or scene node/i.test(err.message),
  );
  const cyc = await graphTool({ path: root, focus: 'c/x.js', depth: 2 });
  assert.deepEqual(cyc.focus.cycle, ['c/x.js', 'c/y.js']);

  const f0 = await graphTool({ path: mini, focus: 'actors/player.gd', depth: 0 });
  assert.equal(f0.focus.depth, 1);
  const fNull = await graphTool({ path: mini, focus: 'actors/player.gd', depth: null });
  assert.equal(fNull.focus.depth, 2);

  const multi = await tempDir();
  const putMulti = async (rel, content) => { await fs.mkdir(path.join(multi, path.dirname(rel)), { recursive: true }); await fs.writeFile(path.join(multi, rel), content); };
  await putMulti('g1/project.godot', 'config_version=5\n');
  await putMulti('g1/actors/player.gd', 'extends Node\n');
  await putMulti('g2/project.godot', 'config_version=5\n');
  await putMulti('g2/actors/player.gd', 'extends Node\n');
  await assert.rejects(
    () => graphTool({ path: multi, focus: 'res://actors/player.gd' }),
    err => err.code === 'INVALID_ARGUMENT' && err.message.includes('g1/actors/player.gd') && err.message.includes('g2/actors/player.gd'),
  );

  const capped = await graphTool({ path: mini, focus: 'actors/player.gd', depth: 2, limit: 1 });
  assert.equal(capped.focus.usedBy.length, 1);
  assert.equal(capped.focus.usedByTruncated, true);

  for (const both of ['actors/player.gd', ['actors/player.gd']]) {
    await assert.rejects(
      () => graphTool({ path: mini, closure: both, focus: 'actors/player.gd' }),
      err => err.code === 'INVALID_ARGUMENT' && /closure.*focus/i.test(err.message),
    );
  }
  for (const empty of [[], [''], ['  '], '  ']) {
    const res = await graphTool({ path: mini, closure: empty, focus: 'actors/player.gd', depth: 1 });
    assert.equal(res.focus.file, 'actors/player.gd');
  }
  const blankFocus = await graphTool({ path: mini, closure: 'actors/player.gd', focus: '  ' });
  assert.ok(blankFocus.closure);
});

test('graph: Unity GUIDs and C# type references', async () => {
  const g = await graphTool({ path: path.join(F, 'unity-mini') });
  const has = (a, b) => g.edges.some(e => e.from === a && e.to === b);
  assert.ok(has('Assets/Prefabs/Player.prefab', 'Assets/Scripts/PlayerController.cs'));
  assert.ok(has('Assets/Scenes/Main.unity', 'Assets/Prefabs/Player.prefab'));
  assert.ok(has('Assets/Scripts/PlayerController.cs', 'Assets/Scripts/Health.cs'));
  assert.ok(g.externals.some(e => e.name === 'UnityEngine'));
});

test('symbols: GDScript and C# details', async () => {
  const gd = await symbolsTool({ path: path.join(F, 'godot-mini', 'actors', 'player.gd') });
  assert.equal(gd.className, 'Player');
  assert.deepEqual(gd.functions.map(f => [f.name, f.line]), [['_ready', 13], ['_physics_process', 17], ['shoot', 26], ['_on_hit', 32]]);
  assert.deepEqual(gd.signals.map(s => s.name), ['hit']);
  assert.deepEqual(gd.exports, ['speed', 'jump_velocity']);
  const cs = await symbolsTool({ path: path.join(F, 'unity-mini', 'Assets', 'Scripts', 'PlayerController.cs') });
  assert.deepEqual(cs.functions.map(f => f.name), ['Awake', 'Update', 'FixedUpdate', 'Shoot', 'OnTriggerEnter']);
  assert.deepEqual(cs.exports, ['speed', 'muzzle']);
});

test('symbols in other languages and comment stripping', () => {
  const py = extractSymbols('import os\nfrom .util import x\n# def fake():\nclass A(Base):\n    def run(self):\n        s = "# not a comment"\n', 'python');
  assert.deepEqual(py.functions.map(f => f.name), ['run']);
  assert.deepEqual(py.deps.map(d => d.spec), ['os', '.util']);
  const ts = extractSymbols("import * as THREE from 'three';\nexport class Ship extends Base {\n  update(dt: number): void {}\n}\nexport const fly = (x: number) => x;\n", 'typescript');
  assert.deepEqual(ts.classes.map(c => c.name), ['Ship']);
  assert.deepEqual(ts.functions.map(f => f.name).sort(), ['fly', 'update']);
  const cpp = extractSymbols('#include "Heli.h"\n#include <vector>\nUCLASS()\nclass GAME_API AHeli : public APawn\n{\n  GENERATED_BODY()\n};\nvoid AHeli::Tick(float DeltaTime)\n{\n}\n', 'cpp');
  assert.deepEqual(cpp.classes.map(c => [c.name, c.extends]), [['AHeli', 'APawn']]);
  assert.deepEqual(cpp.functions.map(f => f.name), ['Tick']);
  assert.equal(cpp.unreal.uclass, 1);
  const lua = extractSymbols('local M = {}\nfunction M.update(dt) end\nlocal function helper() end\nreturn require("lib.vec")\n', 'lua');
  assert.deepEqual(lua.functions.map(f => f.name), ['update', 'helper']);
  assert.equal(stripComments('a // b\n/* c */d', 'csharp'), 'a     \n       d');
});

test('scan detects Cocos Creator 2.x, 3.x, GDevelop and Haxe projects', async () => {
  const { tempDir } = await import('./helpers.mjs');
  const fs = await import('node:fs/promises');
  const root = await tempDir();
  const put = async (rel, content) => { await fs.mkdir(path.join(root, path.dirname(rel)), { recursive: true }); await fs.writeFile(path.join(root, rel), content); };
  // The three samples from #136, plus the Cocos 3.x marker (package.json creator key).
  await put('cocos2/project.json', '{"engine":"cocos-creator-js","version":"2.4.13"}');
  await put('cocos3/package.json', JSON.stringify({ name: 'x', creator: { version: '3.8.0' } }));
  await put('gdevelop/game.json', '{"gdVersion":{"major":5},"properties":{"name":"x"}}');
  await put('haxe-flixel/build.hxml', '-main Main\n-lib flixel\n');
  await put('haxe-flixel/Main.hx', 'class Main { static function main() {} }');
  await put('haxe-openfl/project.xml', '<?xml version="1.0"?>\n<project>\n<meta title="x"/>\n<haxelib name="openfl"/>\n</project>\n');
  await put('haxe-heaps/build.hxml', '-main Main\n-lib heaps\n');
  const s = await scanProject({ path: root });
  const byId = (id, sub) => s.engines.filter(e => e.id === id && (!sub || e.root === sub));
  const cocos2 = byId('cocos-creator', 'cocos2')[0];
  assert.equal(cocos2.name, 'Cocos Creator 2.4.13');
  assert.equal(cocos2.version, '2.4.13');
  assert.deepEqual(cocos2.evidence, ['cocos2/project.json']);
  const cocos3 = byId('cocos-creator', 'cocos3')[0];
  assert.equal(cocos3.name, 'Cocos Creator 3.8.0');
  assert.equal(cocos3.version, '3.8.0');
  assert.deepEqual(cocos3.evidence, ['cocos3/package.json']);
  const gd = byId('gdevelop', 'gdevelop')[0];
  assert.equal(gd.name, 'GDevelop 5');
  assert.equal(gd.version, '5');
  assert.deepEqual(gd.evidence, ['gdevelop/game.json']);
  const flixel = byId('haxe', 'haxe-flixel')[0];
  assert.equal(flixel.name, 'Haxe (HaxeFlixel)');
  assert.equal(flixel.details.framework, 'HaxeFlixel');
  assert.deepEqual(flixel.evidence, ['haxe-flixel/build.hxml']);
  const openfl = byId('haxe', 'haxe-openfl')[0];
  assert.equal(openfl.name, 'Haxe (OpenFL)');
  assert.equal(openfl.details.framework, 'OpenFL');
  assert.deepEqual(openfl.evidence, ['haxe-openfl/project.xml']);
  const heaps = byId('haxe', 'haxe-heaps')[0];
  assert.equal(heaps.name, 'Haxe (Heaps)');
  assert.equal(s.languages.haxe.files, 1, '.hx counts as Haxe code');
});

test('scan does not report non-engine project.json, game.json or project.xml as engines', async () => {
  const { tempDir } = await import('./helpers.mjs');
  const fs = await import('node:fs/promises');
  const root = await tempDir();
  const put = async (rel, content) => { await fs.mkdir(path.join(root, path.dirname(rel)), { recursive: true }); await fs.writeFile(path.join(root, rel), content); };
  await put('null/project.json', 'null');
  await put('null/game.json', 'null');
  await put('plain/project.json', '{"name":"x","version":"1.0.0"}');
  await put('other-engine/project.json', '{"engine":"cocos2d-x","version":"3.17"}');
  await put('plain/game.json', '{"name":"x","properties":{}}');
  await put('plain/package.json', JSON.stringify({ name: 'x', version: '1.0.0' }));
  await put('plain/project.xml', '<?xml version="1.0"?>\n<project><name>x</name></project>\n');
  const s = await scanProject({ path: root });
  assert.deepEqual(s.engines.filter(e => ['cocos-creator', 'gdevelop', 'haxe'].includes(e.id)), []);
});

test('scan: GameMaker builds on Windows, Linux, macOS and Android point at re_archive', async () => {
  const { tempDir } = await import('./helpers.mjs');
  const fs = await import('node:fs/promises');
  for (const dataFile of ['data.win', 'assets/game.unx', 'game.ios', 'assets/game.droid']) {
    const root = await tempDir();
    await fs.mkdir(path.join(root, path.dirname(dataFile)), { recursive: true });
    await fs.writeFile(path.join(root, dataFile), 'x'.repeat(100));
    const s = await scanProject({ path: root });
    assert.ok(s.engines.some(e => e.id === 'gamemaker-build'), `${dataFile}: ${JSON.stringify(s.engines)}`);
    assert.ok(s.next?.startsWith('re_archive') && s.next.includes(dataFile), `${dataFile}: ${s.next}`);
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("scan: Ren'Py, Electron and Unreal builds point at re_archive, never re_binary", async () => {
  const { tempDir } = await import('./helpers.mjs');
  const fs = await import('node:fs/promises');
  const cases = [
    ['game/archive.rpa', 're_archive', 'game/archive.rpa'],
    ['resources/app.asar', 're_archive', 'resources/app.asar'],
    ['Content/Paks/Game-Windows.pak', 're_archive', 'Content/Paks/Game-Windows.pak'],
  ];
  for (const [file, tool, named] of cases) {
    const root = await tempDir();
    await fs.mkdir(path.join(root, path.dirname(file)), { recursive: true });
    await fs.writeFile(path.join(root, file), 'x'.repeat(100));
    const s = await scanProject({ path: root });
    assert.ok(s.next?.startsWith(tool) && s.next.includes(named), `${file}: ${s.next}`);
    assert.ok(!(s.nextSteps ?? []).some(n => n.startsWith('re_binary')), `${file}: no re_binary step: ${JSON.stringify(s.nextSteps)}`);
    await fs.rm(root, { recursive: true, force: true });
  }
});

test('scan: Linux Godot export points re_binary at the executable, never the pack', async () => {
  const { tempDir } = await import('./helpers.mjs');
  const fs = await import('node:fs/promises');
  const root = await tempDir();
  await fs.writeFile(path.join(root, 'game.pck'), 'x'.repeat(100));
  await fs.writeFile(path.join(root, 'game.x86_64'), 'x'.repeat(100));
  const s = await scanProject({ path: root });
  assert.ok(s.binaries.some(b => b.file === 'game.x86_64'), `x86_64 is a build binary: ${JSON.stringify(s.binaries)}`);
  assert.ok(s.nextSteps.some(n => n.startsWith('re_archive') && n.includes('game.pck')), s.nextSteps.join('\n'));
  const binaryStep = s.nextSteps.find(n => n.startsWith('re_binary'));
  assert.ok(binaryStep?.includes('game.x86_64'), `re_binary names the executable: ${binaryStep}`);
  assert.ok(!s.nextSteps.some(n => n.startsWith('re_binary') && n.includes('.pck')), 're_binary never names the pack');
  await fs.rm(root, { recursive: true, force: true });
});

test('scan: a Wavefront .obj is a model, not a build binary', async () => {
  const { tempDir } = await import('./helpers.mjs');
  const fs = await import('node:fs/promises');
  const root = await tempDir();
  await fs.mkdir(path.join(root, 'models'), { recursive: true });
  await fs.writeFile(path.join(root, 'models/ship.obj'), 'o Ship\nv 0 0 0\n');
  const s = await scanProject({ path: root });
  assert.equal(s.categories.model?.files, 1, JSON.stringify(s.categories));
  assert.deepEqual(s.binaries, []);
  assert.ok(!(s.nextSteps ?? []).some(n => n.startsWith('re_binary')));
  assert.equal(s.next, undefined);
  await fs.rm(root, { recursive: true, force: true });
});

test('scan: in a monorepo the root app wins over nested packages and Android modules', async () => {
  const { tempDir } = await import('./helpers.mjs');
  const fs = await import('node:fs/promises');
  const root = await tempDir();
  const put = async (rel, content) => { await fs.mkdir(path.join(root, path.dirname(rel)), { recursive: true }); await fs.writeFile(path.join(root, rel), content); };
  // More nested packages than the old cap of 10, all sorting before the root package.json.
  for (let i = 0; i < 12; i++) await put(`cloud/apps/svc${i}/package.json`, JSON.stringify({ name: `svc${i}`, main: 'dist/index.js' }));
  await put('mobile/modules/shell/android/src/main/AndroidManifest.xml', '<manifest/>');
  await put('mobile/package.json', JSON.stringify({ name: 'mobile', dependencies: { expo: '1', 'react-native': '1' } }));
  await put('package.json', JSON.stringify({ name: 'desk', main: './out/main/index.js', devDependencies: { 'electron-vite': '1', react: '1' } }));
  const s = await scanProject({ path: root });
  assert.notEqual(s.primary.id, 'android');
  const rootApp = s.engines.find(e => e.id === 'node' && e.root === '');
  assert.ok(rootApp.details.frameworks.includes('Electron'));
  const android = s.engines.find(e => e.id === 'android');
  assert.equal(android.root, 'mobile/modules/shell/android');
  assert.ok(s.engines.some(e => e.id === 'node' && e.details.frameworks.includes('Expo')));
  assert.ok(s.entryPoints.some(e => e.file === 'out/main/index.js'));
});

test('scan: reads Luau files and recognizes a Rojo (Roblox) project', async () => {
  const { tempDir } = await import('./helpers.mjs');
  const fs = await import('node:fs/promises');
  const { languageOf } = await import('../src/symbols.mjs');
  assert.equal(languageOf('src/server/main.server.luau'), 'lua');
  const root = await tempDir();
  const put = async (rel, content) => { await fs.mkdir(path.join(root, path.dirname(rel)), { recursive: true }); await fs.writeFile(path.join(root, rel), content); };
  const tree = JSON.stringify({ tree: {
    '$className': 'DataModel',
    ReplicatedStorage: { '$path': 'src/shared' },
    ServerScriptService: { '$path': 'src/server' },
    StarterPlayerScripts: { '$path': 'src/client' },
  } });
  await put('default.project.json', tree);
  await put('src/server/main.server.luau', 'local function boot()\n  print("boot")\nend\n');
  await put('src/client/input.client.luau', 'local function onInput()\nend\n');
  await put('src/shared/util.luau', 'local function util()\n  return 1\nend\n');
  const s = await scanProject({ path: root });
  const rojo = s.engines.find(e => e.id === 'roblox');
  assert.ok(rojo, JSON.stringify(s.engines));
  assert.equal(rojo.name, 'Roblox (Rojo)');
  assert.equal(rojo.kind, 'project');
  assert.deepEqual(rojo.evidence, ['default.project.json']);
  assert.deepEqual(rojo.details.paths.sort(), ['src/client', 'src/server', 'src/shared']);
  assert.equal(s.languages.lua.files, 3, JSON.stringify(s.languages));
  const why = f => s.entryPoints.find(e => e.file === f)?.why;
  assert.equal(why('src/server/main.server.luau'), 'Roblox server script');
  assert.equal(why('src/client/input.client.luau'), 'Roblox client script');
  const syms = await symbolsTool({ path: path.join(root, 'src/shared/util.luau') });
  assert.ok(syms.functions.some(f => f.name === 'util'), JSON.stringify(syms.functions));
  await fs.rm(root, { recursive: true, force: true });
});

test('scan: a deeply nested Rojo tree does not overflow the stack', async () => {
  const { tempDir } = await import('./helpers.mjs');
  const fs = await import('node:fs/promises');
  const root = await tempDir();
  // 5,000 nested objects with a leaf $path: valid JSON, but recursion would
  // throw RangeError and make re_scan report BAD_FORMAT. Build the string by
  // hand because JSON.stringify itself overflows at this depth.
  const depth = 5000;
  const tree = '{"tree":' + '{"node":'.repeat(depth) + '{"$path":"src/deep"}' + '}'.repeat(depth) + '}';
  JSON.parse(tree); // sanity: the fixture is valid JSON
  await fs.writeFile(path.join(root, 'default.project.json'), tree);
  const s = await scanProject({ path: root });
  const rojo = s.engines.find(e => e.id === 'roblox');
  assert.ok(rojo, JSON.stringify(s.engines));
  assert.deepEqual(rojo.details.paths, ['src/deep']);
  await fs.rm(root, { recursive: true, force: true });
});

test('scan: a default.project.json without a tree is not a Roblox project', async () => {
  const { tempDir } = await import('./helpers.mjs');
  const fs = await import('node:fs/promises');
  const root = await tempDir();
  await fs.writeFile(path.join(root, 'default.project.json'), JSON.stringify({ name: 'not-rojo' }));
  const s = await scanProject({ path: root });
  assert.ok(!s.engines.some(e => e.id === 'roblox'));
  await fs.rm(root, { recursive: true, force: true });
});

test('scan: Rojo entry points also cover .lua suffixes', async () => {
  const { tempDir } = await import('./helpers.mjs');
  const fs = await import('node:fs/promises');
  const root = await tempDir();
  const put = async (rel, content) => { await fs.mkdir(path.join(root, path.dirname(rel)), { recursive: true }); await fs.writeFile(path.join(root, rel), content); };
  await put('default.project.json', JSON.stringify({ tree: { ServerScriptService: { '$path': 'src/server' } } }));
  await put('src/server/main.server.lua', 'local function boot() end\n');
  const s = await scanProject({ path: root });
  assert.equal(s.entryPoints.find(e => e.file === 'src/server/main.server.lua')?.why, 'Roblox server script');
  await fs.rm(root, { recursive: true, force: true });
});

test('Zig symbols and graph follow file imports, retaining package externals', async t => {
  const fs = await import('node:fs/promises');
  const { tempDir } = await import('./helpers.mjs');
  const root = await tempDir();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'src'));
  await fs.writeFile(path.join(root, 'src/main.zig'), `const std = @import("std");
const player = @import("player.zig");
const missing = @import("missing.zig");
// const fake = @import("fake");
pub fn main() void {}
export fn tick() void {}
inline fn helper() void {}
const Player = struct {};
const Mode = enum { play };
const Value = union { x: u32 };
const Handle = opaque {};
`);
  await fs.writeFile(path.join(root, 'src/player.zig'), 'pub fn update() void {}');
  const sym = await symbolsTool({ path: path.join(root, 'src/main.zig') });
  assert.deepEqual(sym.functions.map(f => f.name), ['main', 'tick', 'helper']);
  assert.deepEqual(sym.classes.map(c => [c.name, c.kind]), [['Player', 'struct'], ['Mode', 'enum'], ['Value', 'union'], ['Handle', 'opaque']]);
  const graph = await graphTool({ path: root });
  assert.ok(graph.edges.some(e => e.from === 'src/main.zig' && e.to === 'src/player.zig'));
  assert.deepEqual(graph.externals.map(e => e.name), ['std']);
  assert.ok(graph.portOrder.indexOf('src/player.zig') < graph.portOrder.indexOf('src/main.zig'));
});

test('scan names Rust game libraries and plain crates without matching descriptions', async t => {
  const fs = await import('node:fs/promises');
  const { tempDir } = await import('./helpers.mjs');
  const root = await tempDir();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (const id of ['bevy', 'macroquad', 'ggez', 'fyrox', 'notan', 'raylib']) {
    await fs.writeFile(path.join(root, 'Cargo.toml'), `[package]\nname = "game"\n[dependencies]\n${id} = "0.1"\n`);
    const scan = await scanProject({ path: root });
    assert.equal(scan.primary.id, id);
    assert.deepEqual(scan.engines[0].evidence, ['Cargo.toml']);
  }
  await fs.writeFile(path.join(root, 'Cargo.toml'), '[package]\nname = "game"\ndescription = "bevy = ggez"\n[dependencies]\nggez_extra = "1"\n# fyrox = "1"\n');
  assert.equal((await scanProject({ path: root })).primary.id, 'rust');
  await fs.writeFile(path.join(root, 'Cargo.toml'), '[workspace]\nmembers = []\n');
  assert.equal((await scanProject({ path: root })).primary, null);
  await fs.writeFile(path.join(root, 'Cargo.toml'), '[package]\nname = "game"\n[dependencies.ggez]\nversion = "0.9"\n');
  assert.equal((await scanProject({ path: root })).primary.id, 'ggez');
});

test('scan names Go game libraries in require directives, never comments or replace directives', async t => {
  const fs = await import('node:fs/promises');
  const { tempDir } = await import('./helpers.mjs');
  const root = await tempDir();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (const [mod, id] of [['github.com/hajimehoshi/ebiten/v2', 'ebitengine'], ['github.com/gen2brain/raylib-go/raylib', 'raylib-go'], ['github.com/gopxl/pixel/v2', 'pixel']]) {
    for (const directive of [`require ${mod} v2.0.0`, `require (\n ${mod} v2.0.0 // indirect\n)`]) {
      await fs.writeFile(path.join(root, 'go.mod'), `module example.com/game\n${directive}\n`);
      const scan = await scanProject({ path: root });
      assert.ok(scan.engines.some(e => e.id === id));
      assert.deepEqual(scan.engines.find(e => e.id === id).evidence, ['go.mod']);
    }
  }
  await fs.writeFile(path.join(root, 'go.mod'), 'module example.com/game\n// require github.com/gopxl/pixel v1.0.0\nreplace github.com/gopxl/pixel => ./pixel\nrequire github.com/gopxl/pixel-extra v1.0.0\n');
  assert.deepEqual((await scanProject({ path: root })).engines.map(e => e.id), ['go']);
});

test('Dart graph resolves relative and nearest self-package imports, export and part', async t => {
  const fs = await import('node:fs/promises');
  const { tempDir } = await import('./helpers.mjs');
  const root = await tempDir();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const put = async (file, text) => { await fs.mkdir(path.dirname(path.join(root, file)), { recursive: true }); await fs.writeFile(path.join(root, file), text); };
  await put('pubspec.yaml', 'name: outer\n');
  await put('app/pubspec.yaml', 'name: game\n');
  await put('app/lib/main.dart', `import 'src/player.dart';
import 'package:game/src/enemy.dart';
import 'package:flame/game.dart';
import 'dart:async';
export 'src/shared.dart';
part 'src/part.dart';
// import 'fake.dart';
void main() {}
Future<void> onLoad() async {}
class Game {}
mixin Input {}
enum Mode { play }
extension Position on Game {}
`);
  for (const name of ['player', 'enemy', 'shared', 'part']) await put(`app/lib/src/${name}.dart`, 'class Entity {}');
  const sym = await symbolsTool({ path: path.join(root, 'app/lib/main.dart') });
  assert.deepEqual(sym.functions.map(f => f.name), ['main', 'onLoad']);
  assert.deepEqual(sym.classes.map(c => c.kind), ['class', 'mixin', 'enum', 'extension']);
  const g = await graphTool({ path: root });
  for (const name of ['player', 'enemy', 'shared', 'part']) assert.ok(g.edges.some(e => e.to === `app/lib/src/${name}.dart`));
  assert.deepEqual(g.externals.map(e => e.name).sort(), ['dart:async', 'flame']);
});

test('Nim symbols and graph resolve local modules and retain external modules', async t => {
  const fs = await import('node:fs/promises');
  const { tempDir } = await import('./helpers.mjs');
  const root = await tempDir();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.writeFile(path.join(root, 'main.nim'), `import player, std/strutils
from util import helper
# import fake
proc main*() = discard
func value(): int = 1
method update(self: Player) = discard
iterator values(): int = yield 1
type Player* = ref object
  hp: int
`);
  await fs.writeFile(path.join(root, 'player.nim'), 'proc tick() = discard');
  await fs.writeFile(path.join(root, 'util.nim'), 'proc helper() = discard');
  const sym = await symbolsTool({ path: path.join(root, 'main.nim') });
  assert.deepEqual(sym.functions.map(f => f.name), ['main', 'value', 'update', 'values']);
  assert.deepEqual(sym.classes.map(c => [c.name, c.kind]), [['Player', 'object']]);
  const g = await graphTool({ path: root });
  assert.deepEqual(g.edges.filter(e => e.from === 'main.nim').map(e => e.to).sort(), ['player.nim', 'util.nim']);
  assert.deepEqual(g.externals.map(e => e.name), ['std/strutils']);
});

test('legacy RPG Maker projects, exported archives and resource categories stay distinct from MV/MZ', async t => {
  const fs = await import('node:fs/promises');
  const { tempDir } = await import('./helpers.mjs');
  const root = await tempDir();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (const [ext, archive, data, id] of [['rxproj', 'rgssad', 'rxdata', 'xp'], ['rvproj', 'rgss2a', 'rvdata', 'vx'], ['rvproj2', 'rgss3a', 'rvdata2', 'vxace']]) {
    await fs.writeFile(path.join(root, `Game.${ext}`), '');
    await fs.writeFile(path.join(root, `Scripts.${data}`), 'data');
    let scan = await scanProject({ path: root });
    assert.equal(scan.primary.id, `rpgmaker-${id}`);
    assert.equal(scan.primary.kind, 'project');
    assert.equal(scan.categories.resource.files, 1);
    await fs.rm(path.join(root, `Game.${ext}`));
    await fs.writeFile(path.join(root, `Game.${archive}`), 'RGSSAD');
    scan = await scanProject({ path: root });
    assert.equal(scan.primary.id, `rpgmaker-${id}`);
    assert.equal(scan.primary.kind, 'build');
    assert.equal(scan.categories['build-binary'].files, 1);
    await fs.rm(path.join(root, `Game.${archive}`));
    await fs.rm(path.join(root, `Scripts.${data}`));
  }
  await fs.writeFile(path.join(root, 'RPG_RT.ldb'), '');
  assert.equal((await scanProject({ path: root })).primary, null);
  await fs.writeFile(path.join(root, 'RPG_RT.lmt'), '');
  assert.equal((await scanProject({ path: root })).primary.id, 'rpgmaker-2000');
  await fs.mkdir(path.join(root, 'js'));
  await fs.writeFile(path.join(root, 'js/rmmz_core.js'), '');
  assert.ok((await scanProject({ path: root })).engines.some(e => e.id === 'rpgmaker'));
});

test('symbols: Ruby require/require_relative/load/autoload deps and classes/methods', () => {
  const ruby = extractSymbols("require_relative 'lib/util'\nrequire 'json'\nload 'tasks.rb'\nautoload :Util, 'lib/util'\nclass App\n  def run; end\n  def self.go; end\nend\nmodule Util\nend\n", 'ruby');
  assert.deepEqual(ruby.deps.map(d => [d.spec, d.kind]), [
    ['lib/util', 'require_relative'], ['json', 'require'], ['tasks.rb', 'load'], ['lib/util', 'autoload'],
  ]);
  assert.deepEqual(ruby.classes.map(c => c.name), ['App', 'Util']);
  assert.deepEqual(ruby.functions.map(f => f.name), ['run', 'go']);
  const computed = extractSymbols("require File.join(dir, 'name')\ninclude $file\n", 'ruby');
  assert.deepEqual(computed.deps, []);
});

test('graph: Ruby require_relative/require/load resolve to files, unknown names are externals, dependencies first', async t => {
  const fs = await import('node:fs/promises');
  const { tempDir } = await import('./helpers.mjs');
  const root = await tempDir();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'lib'));
  await fs.writeFile(path.join(root, 'app.rb'),
    "require_relative 'lib/util'\nrequire 'json'\nautoload :Boot, 'boot'\nload 'lib/tasks.rb'\nclass App\n  def run; Util.go; end\nend\n");
  await fs.writeFile(path.join(root, 'lib', 'util.rb'), 'module Util\n  def self.go; end\nend\n');
  await fs.writeFile(path.join(root, 'lib', 'tasks.rb'), '# tasks\n');
  await fs.writeFile(path.join(root, 'boot.rb'), '# boot\n');
  await fs.writeFile(path.join(root, 'dyn.rb'), "require File.join(dir, 'name')\ninclude $file\n");
  const g = await graphTool({ path: root, limit: 100 });
  const has = (a, b) => g.edges.some(e => e.from === a && e.to === b);
  assert.ok(has('app.rb', 'lib/util.rb'), 'require_relative is relative to the requesting file');
  assert.ok(has('app.rb', 'boot.rb'), 'autoload with a basename resolves via the load path');
  assert.ok(has('app.rb', 'lib/tasks.rb'), 'load resolves via lib/');
  assert.ok(g.externals.some(e => e.name === 'json'), 'unresolved require is external');
  assert.ok(g.edges.every(e => e.from !== 'dyn.rb'), 'computed paths produce no edge');
  assert.ok(!g.orphans.includes('lib/util.rb') && !g.orphans.includes('app.rb'));
  const pos = f => g.portOrder.indexOf(f);
  assert.ok(pos('lib/util.rb') < pos('app.rb'), 'dependency precedes dependent');
});


test('symbols: PHP namespace/require/include/use deps and classes/methods', () => {
  const php = extractSymbols("<?php\nnamespace App\\Lib;\nrequire_once __DIR__ . '/lib/util.php';\nrequire 'lib/other.php';\ninclude_once 'conf.php';\nuse Vendor\\Thing;\nclass App {\n  public function run() {}\n}\ntrait T {}\n", 'php');
  assert.equal(php.namespace, 'App\\Lib');
  assert.deepEqual(php.deps.map(d => [d.spec, d.kind]), [
    ['lib/other.php', 'require'], ['conf.php', 'include_once'], ['/lib/util.php', 'require'], ['Vendor\\Thing', 'use'],
  ]);
  assert.deepEqual(php.classes.map(c => c.name), ['App', 'T']);
  assert.deepEqual(php.functions.map(f => f.name), ['run']);
  const computed = extractSymbols("<?php\nrequire $file;\ninclude $dir . '/x.php';\n", 'php');
  assert.deepEqual(computed.deps, []);
});

test('graph: PHP require/include/__DIR__ and use resolve to files, vendor names are externals, dependencies first', async t => {
  const fs = await import('node:fs/promises');
  const { tempDir } = await import('./helpers.mjs');
  const root = await tempDir();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'lib'));
  await fs.writeFile(path.join(root, 'app.php'), "<?php\nrequire_once __DIR__ . '/lib/util.php';\nrequire_once 'lib/other.php';\nuse App\\Lib\\Util;\nuse Vendor\\Missing\\Thing;\nclass App {}\n");
  await fs.writeFile(path.join(root, 'lib', 'util.php'), "<?php\nnamespace App\\Lib;\nclass Util {}\n");
  await fs.writeFile(path.join(root, 'lib', 'other.php'), "<?php\nclass Other {}\n");
  await fs.writeFile(path.join(root, 'dyn.php'), "<?php\nrequire $file;\ninclude $dir . '/x.php';\n");
  const g = await graphTool({ path: root, limit: 100 });
  const has = (a, b) => g.edges.some(e => e.from === a && e.to === b);
  assert.ok(has('app.php', 'lib/util.php'), '__DIR__ concatenation is relative to the requesting file');
  assert.ok(has('app.php', 'lib/other.php'), 'plain literal resolves via the project root');
  assert.ok(g.edges.filter(e => e.from === 'app.php' && e.to === 'lib/util.php').length === 1, 'require and use to the same file count once');
  assert.ok(g.externals.some(e => e.name === 'Vendor\\Missing\\Thing'), 'unresolved vendor use is external');
  assert.ok(g.edges.every(e => e.from !== 'dyn.php'), 'computed paths produce no edge');
  const pos = f => g.portOrder.indexOf(f);
  assert.ok(pos('lib/util.php') < pos('app.php'), 'dependency precedes dependent');
  assert.ok(pos('lib/other.php') < pos('app.php'), 'dependency precedes dependent');
});

test('graph: PHP use resolves via composer.json autoload.psr-4 when the class is not indexed', async t => {
  const fs = await import('node:fs/promises');
  const { tempDir } = await import('./helpers.mjs');
  const root = await tempDir();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'src', 'Service'), { recursive: true });
  await fs.writeFile(path.join(root, 'composer.json'), JSON.stringify({ autoload: { 'psr-4': { 'App\\': 'src/' } } }));
  await fs.writeFile(path.join(root, 'app.php'), "<?php\nuse App\\Service\\Mailer;\nclass App {}\n");
  await fs.writeFile(path.join(root, 'src', 'Service', 'Mailer.php'), "<?php\n// no class declaration; PSR-4 is the only evidence\n");
  const g = await graphTool({ path: root, limit: 100 });
  assert.ok(g.edges.some(e => e.from === 'app.php' && e.to === 'src/Service/Mailer.php'), 'PSR-4 prefix maps a use to its file');
});


test('symbols: PHP __DIR__ concatenation outside require/include is not a dependency', () => {
  const php = extractSymbols("<?php\n$path = __DIR__ . '/data/config.php';\n$other = dirname(__FILE__) . '/notes.txt';\n", 'php');
  assert.deepEqual(php.deps, [], 'standalone concatenations are not imports');
  const mixed = extractSymbols("<?php\n$path = __DIR__ . '/data/config.php';\nrequire_once __DIR__ . '/lib/util.php';\ninclude dirname(__FILE__) . '/boot.php';\n", 'php');
  assert.deepEqual(mixed.deps.map(d => [d.spec, d.kind]), [
    ['/lib/util.php', 'require'], ['/boot.php', 'require'],
  ], 'only require/include arguments are recorded');
});

test('symbols: PHP literal-first concatenation is a computed path, not a literal dependency', () => {
  // A require/include argument such as `require 'lib/' . $file` has no single literal
  // path to follow: the quoted part is only a prefix of a computed expression. Both
  // the plain-literal matcher and the __DIR__ matcher must skip it (negative fixtures),
  // while a whole literal argument still resolves (positive control).
  const computed = extractSymbols("<?php\nrequire 'lib/' . $file;\nrequire_once __DIR__ . '/x.php' . $suffix;\ninclude('conf/' . $name);\n", 'php');
  assert.deepEqual(computed.deps, [], 'a literal followed by . concatenation is not recorded as a dependency');
  const control = extractSymbols("<?php\nrequire 'lib/Util.php';\nrequire_once __DIR__ . '/x.php';\ninclude('conf.php');\n", 'php');
  assert.deepEqual(control.deps.map(d => [d.spec, d.kind]), [
    ['lib/Util.php', 'require'], ['conf.php', 'include'], ['/x.php', 'require'],
  ], 'whole literal arguments are still followed');
});

test('graph: PHP malformed composer.json does not break the scan', async t => {
  const fs = await import('node:fs/promises');
  const { tempDir } = await import('./helpers.mjs');
  const root = await tempDir();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'src'));
  await fs.writeFile(path.join(root, 'composer.json'), '{ this is not valid json ');
  await fs.writeFile(path.join(root, 'index.php'), "<?php\nrequire_once 'src/app.php';\n");
  await fs.writeFile(path.join(root, 'src', 'app.php'), "<?php\nclass App {}\n");
  const g = await graphTool({ path: root, limit: 100 });
  assert.ok(g.edges.some(e => e.from === 'index.php' && e.to === 'src/app.php'), 'a broken composer.json is ignored, the graph still resolves plain requires');
  assert.equal(g.fileCount, 2, 'the scan completes despite the broken composer.json');
});

test('graph: PHP PSR-4 scans every listed directory and supports an empty fallback prefix', async t => {
  const fs = await import('node:fs/promises');
  const { tempDir } = await import('./helpers.mjs');
  const root = await tempDir();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'first'), { recursive: true });
  await fs.mkdir(path.join(root, 'second'), { recursive: true });
  await fs.mkdir(path.join(root, 'fallback'), { recursive: true });
  // Two directories for one prefix: the class lives in the second one.
  await fs.writeFile(path.join(root, 'composer.json'), JSON.stringify({ autoload: { 'psr-4': { 'App\\': ['first/', 'second/'], '': ['fallback/'] } } }));
  await fs.writeFile(path.join(root, 'app.php'), "<?php\nuse App\\Service\\Mailer;\nuse Standalone\\Helper;\n");
  await fs.mkdir(path.join(root, 'second', 'Service'), { recursive: true });
  await fs.mkdir(path.join(root, 'fallback', 'Standalone'), { recursive: true });
  await fs.writeFile(path.join(root, 'second', 'Service', 'Mailer.php'), "<?php\n// declared via psr-4 in the SECOND directory\n");
  await fs.writeFile(path.join(root, 'fallback', 'Standalone', 'Helper.php'), "<?php\n// empty-prefix fallback\n");
  const g = await graphTool({ path: root, limit: 100 });
  assert.ok(g.edges.some(e => e.from === 'app.php' && e.to === 'second/Service/Mailer.php'), 'all directories for a prefix are scanned, not only the first');
  assert.ok(g.edges.some(e => e.from === 'app.php' && e.to === 'fallback/Standalone/Helper.php'), 'the empty fallback prefix matches an otherwise-unprefixed class');
});

test('graph: PHP bare-class fallback does not capture a qualified vendor name', async t => {
  const fs = await import('node:fs/promises');
  const { tempDir } = await import('./helpers.mjs');
  const root = await tempDir();
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  // A local App\Thing exists; a `use Vendor\Missing\Thing;` must NOT bind to it by bare name.
  await fs.writeFile(path.join(root, 'thing.php'), "<?php\nnamespace App;\nclass Thing {}\n");
  await fs.writeFile(path.join(root, 'app.php'), "<?php\nuse Vendor\\Missing\\Thing;\n");
  const g = await graphTool({ path: root, limit: 100 });
  assert.ok(!g.edges.some(e => e.from === 'app.php' && e.to === 'thing.php'), 'a qualified name never falls back to an unrelated local class');
  assert.ok(g.externals.some(e => e.name === 'Vendor\\Missing\\Thing'), 'the unresolved qualified name stays external');
});

async function pyProject(files) {
  const fs = await import('node:fs/promises');
  const {tempDir} = await import('./helpers.mjs');
  const root = await tempDir();
  try {
    for (const [rel,content] of Object.entries(files)) {
      await fs.mkdir(path.join(root,path.dirname(rel)),{recursive:true});
      await fs.writeFile(path.join(root,rel),content);
    }
    return await scanProject({path:root});
  } finally { await fs.rm(root,{recursive:true,force:true}); }
}
const pyIds = s => s.engines.filter(e => e.kind === 'project').map(e => e.id);
test('scan names a Python game library from pyproject.toml with no requirements.txt', async () => {
  const s = await pyProject({
    'pyproject.toml': '[project]\nname = "game"\ndependencies = [\n  "pygame-ce>=2.5",\n]\n',
    'main.py': 'print("hi")\n',
  });
  assert.ok(pyIds(s).includes('pygame'), `expected pygame engine, got ${pyIds(s)}`);
});

test('scan names each Python game library from an import', async () => {
  const cases = [
    ['arcade', 'import arcade\n', 'arcade'],
    ['pyglet', 'import pyglet\n', 'pyglet'],
    ['panda3d', 'import panda3d\n', 'panda3d'],
    ['ursina', 'from ursina import *\n', 'ursina'],
    ['pyxel', 'import pyxel\n', 'pyxel'],
  ];
  for (const [name, source, id] of cases) {
    const s = await pyProject({ 'requirements.txt': '', 'main.py': source });
    assert.ok(pyIds(s).includes(id), `${name}: expected ${id}, got ${pyIds(s)}`);
  }
});

test('scan does not name a library from a longer package that starts with it', async () => {
  const s = await pyProject({
    'requirements.txt': 'ursinanetworking==1.0\narcade-tools==2.0\n',
    'main.py': 'import ursinanetworking\n',
  });
  assert.ok(!pyIds(s).includes('ursina'), `ursina must not match ursinanetworking: ${pyIds(s)}`);
  assert.ok(!pyIds(s).includes('arcade'), `arcade must not match arcade-tools: ${pyIds(s)}`);
});

test('scan still names Pygame from requirements.txt', async () => {
  const s = await pyProject({ 'requirements.txt': 'pygame==2.5.2\n', 'main.py': 'print("hi")\n' });
  assert.ok(pyIds(s).includes('pygame'), `got ${pyIds(s)}`);
});

test('scan names Pygame once when both pygame and pygame-ce are declared', async () => {
  const s = await pyProject({
    'requirements.txt': 'pygame==2.5.2\npygame-ce==2.5.2\n',
    'main.py': 'print("hi")\n',
  });
  const names = s.engines.filter(e => e.name === 'Pygame');
  assert.equal(names.length, 1, `expected exactly one Pygame engine, got ${names.length}`);
});

// Regression: only real dependency declarations count. A project *named* after a library, a
// commented-out import, or a string that happens to mention one must name no engine.

test('scan does not name a library from a project named after it in pyproject.toml', async () => {
  const s = await pyProject({
    'pyproject.toml': '[project]\nname = "arcade"\ndescription = "a pygame helper"\ndependencies = []\n',
    'main.py': 'print("hi")\n',
  });
  assert.ok(!pyIds(s).includes('arcade'), `name field must not count: ${pyIds(s)}`);
  assert.ok(!pyIds(s).includes('pygame'), `description must not count: ${pyIds(s)}`);
});

test('scan does not name a library from a comment in pyproject.toml', async () => {
  const s = await pyProject({
    'pyproject.toml': '[project]\nname = "game"\n# dependencies = ["arcade>=2.6"]\ndependencies = []\n',
    'main.py': 'print("hi")\n',
  });
  assert.ok(!pyIds(s).includes('arcade'), `commented dependency must not count: ${pyIds(s)}`);
});

test('scan does not name a library from a commented import', async () => {
  const s = await pyProject({
    'requirements.txt': '',
    'main.py': '# import pygame\n# from arcade import Window\nprint("hi")\n',
  });
  assert.ok(!pyIds(s).includes('pygame'), `commented import must not count: ${pyIds(s)}`);
  assert.ok(!pyIds(s).includes('arcade'), `commented from-import must not count: ${pyIds(s)}`);
});

test('scan does not name a library from a comment in requirements.txt', async () => {
  const s = await pyProject({
    'requirements.txt': '# pygame==2.5.2\nrequests==2.31.0\n',
    'main.py': 'print("hi")\n',
  });
  assert.ok(!pyIds(s).includes('pygame'), `commented requirement must not count: ${pyIds(s)}`);
});

test('scan keeps the import as evidence when nothing declares the dependency', async () => {
  const s = await pyProject({
    'requirements.txt': '',
    'main.py': 'from ursina import Ursina\n',
  });
  const e = s.engines.find((x) => x.id === 'ursina');
  assert.ok(e, `expected an ursina engine, got ${pyIds(s)}`);
  assert.ok(e.evidence.some((v) => v.includes('ursina')), `evidence should name the import, got ${JSON.stringify(e.evidence)}`);
});

test('scan reads a multi-line dependencies array and optional groups', async () => {
  const s = await pyProject({
    'pyproject.toml': [
      '[project]',
      'name = "game"',
      'dependencies = [',
      '  "numpy>=1.26",',
      '  "pyglet>=2.0",',
      ']',
      '',
      '[project.optional-dependencies]',
      'dev = ["pytest"]',
      'art = ["pyxel"]',
      '',
    ].join('\n'),
    'main.py': 'print("hi")\n',
  });
  assert.ok(pyIds(s).includes('pyglet'), `multi-line dependencies: ${pyIds(s)}`);
  assert.ok(pyIds(s).includes('pyxel'), `optional group: ${pyIds(s)}`);
});

test('Python dependency declarations ignore inline comments and retain source paths and extras', async () => {
  const fs = await import('node:fs/promises');
  const { tempDir } = await import('./helpers.mjs');
  const root = await tempDir();
  await fs.writeFile(path.join(root, 'pyproject.toml'), '[project]\nname = "demo"\ndependencies = ["pygame[extra]>=2", # "arcade"\n "pyglet>=2"]\n');
  await fs.writeFile(path.join(root, 'main.py'), 'import pyxel\n');
  const result = await scanProject({ path: root });
  const find = id => result.engines.find(e => e.id === id);
  assert.ok(find('pygame').evidence.includes('pyproject.toml: pygame'));
  assert.ok(find('pyglet').evidence.includes('pyproject.toml: pyglet'));
  assert.ok(find('pyxel').evidence.includes('main.py: import pyxel'));
  assert.equal(find('arcade'), undefined);
});
