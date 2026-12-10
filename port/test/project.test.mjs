import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const F = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');
const { scanProject } = await import('../src/scan.mjs');
const { graphTool, symbolsTool } = await import('../src/graph.mjs');
const { extractSymbols, stripComments } = await import('../src/symbols.mjs');
const { tempDir } = await import('./helpers.mjs');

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

// Python game libraries: named from a declared dependency (requirements.txt or
// pyproject.toml) or from an import, and never from a package that merely starts
// with the name.

async function pyProject(files) {
  const root = await tempDir();
  for (const [rel, content] of Object.entries(files)) {
    await fs.mkdir(path.join(root, path.dirname(rel)), { recursive: true });
    await fs.writeFile(path.join(root, rel), content);
  }
  return scanProject({ path: root });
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
