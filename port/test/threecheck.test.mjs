// re_apicheck for three.js: names against the lifetimes read from the published packages.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { callTool } from '../src/tools.mjs';
import { checkThree, threeApi, threeRelease, THREE_FIRST, THREE_LATEST } from '../src/threecheck.mjs';

const names = (code, release) => checkThree(code, release).map(f => `${f.kind} ${f.name}`);
const one = (code, release) => { const found = checkThree(code, release); assert.equal(found.length, 1, JSON.stringify(found)); return found[0]; };

test('the table covers the range the tool promises and fits the plugin directory', async () => {
  const api = threeApi();
  assert.deepEqual([api.first, api.latest], [THREE_FIRST, THREE_LATEST]);
  const file = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'knowledge', 'apis', 'three.json');
  assert.ok((await fs.stat(file)).size < 256 * 1024, 'the directory reads files up to 256 KiB');
});

test('reads releases the way people write them', () => {
  for (const [text, release] of [['0.160.1', 160], ['^0.160.0', 160], ['~0.188', 188], ['>=0.150.0', 150], ['r152', 152], ['three@r152', 152], ['three@0.152.2', 152], ['threejs@140', 140], ['latest', null], ['', null], [undefined, null]]) assert.equal(threeRelease(text), release, String(text));
});

test('names that were removed come with their replacement and the release', () => {
  const code = `import * as THREE from 'three';
const renderer = new THREE.WebGLRenderer();
renderer.outputEncoding = THREE.sRGBEncoding;
const g = new THREE.BoxBufferGeometry(1, 1, 1);
const q = new THREE.Quaternion();
q.inverse();
`;
  const found = checkThree(code, 188);
  assert.deepEqual(found.map(f => [f.line, f.kind, f.name]).sort(), [
    [3, 'removed-export', 'THREE.sRGBEncoding'], [3, 'removed-member', 'WebGLRenderer.outputEncoding'], [4, 'removed-export', 'THREE.BoxBufferGeometry'], [6, 'removed-member', 'Quaternion.inverse'],
  ].sort());
  assert.match(found.find(f => f.name === 'WebGLRenderer.outputEncoding').replacement, /outputColorSpace/);
  assert.equal(found.find(f => f.name === 'THREE.BoxBufferGeometry').replacement, 'BoxGeometry');
  assert.deepEqual(names(code, 124).filter(n => !/Quaternion/.test(n)), [], 'the same code is right for r124');
});

test('names that do not exist yet', () => {
  assert.equal(one("import { BatchedMesh } from 'three';\n", 150).kind, 'too-new');
  assert.deepEqual(names("import { BatchedMesh } from 'three';\n", 188), []);
  const r = one("import * as THREE from 'three';\nconst r = new THREE.WebGLRenderer();\nr.outputColorSpace = 'srgb';\n", 140);
  assert.deepEqual([r.kind, r.name], ['too-new', 'WebGLRenderer.outputColorSpace']);
});

test('invented names: exports, members, addon paths and material options', () => {
  const addon = one("import { OrbitControls } from 'three';\n", 188);
  assert.equal(addon.kind, 'unknown-export');
  assert.match(addon.replacement, /three\/addons\/controls\/OrbitControls\.js/);
  assert.equal(one("import { RoundedBoxGeometry } from 'three/addons/geometry/RoundedBoxGeometry.js';\n", 188).replacement, 'three/addons/geometries/RoundedBoxGeometry.js');
  assert.deepEqual(names("import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls';\n", 188), []);
  const option = one("import * as THREE from 'three';\nconst m = new THREE.MeshStandardMaterial({ color: 0xff0000, roughnes: 0.4 });\n", 188);
  assert.deepEqual([option.kind, option.replacement], ['unknown-parameter', 'roughness']);
  assert.equal(one("import * as THREE from 'three';\nconst r = new THREE.WebGLRenderer();\nr.setSizes(1, 1);\n", 188).replacement, 'setSize');
  assert.equal(one("import { WebGPURenderer } from 'three';\n", 188).kind, 'webgpu-only');
});

test('class fields and typed parameters are followed', () => {
  assert.deepEqual(names(`import { Scene, PerspectiveCamera, Quaternion } from 'three';
class Game {
  scene = new Scene();
  private cam: PerspectiveCamera;
  start(q: Quaternion) { this.scene.addChild(this.cam); this.cam.lookAtt(0, 0, 0); q.inverse(); }
}
`, 188), ['unknown-member Scene.addChild', 'unknown-member PerspectiveCamera.lookAtt', 'removed-member Quaternion.inverse']);
});

test('stays quiet when it cannot know', () => {
  const quiet = {
    'your own fields on an object': "import * as THREE from 'three';\nconst mesh = new THREE.Mesh();\nmesh.velocity = 3;\nconsole.log(mesh.velocity);\n",
    'a name that is reused for something else': "import * as THREE from 'three';\nconst v = new THREE.Vector3();\nfunction f(v) { v.push(1); }\n",
    'a variable that gets another value': "import * as THREE from 'three';\nlet c = new THREE.Color();\nc = parse();\nc.alpha();\n",
    'text in a message': "import { Loader } from 'three';\nthrow new Error('THREE.MyLoader: no file');\nconsole.log(`THREE.MyLoader: ${1} files`);\n",
    'a comment': "import * as THREE from 'three';\n// new THREE.Geometry() was the old way\n",
    'code that does not use three.js': 'const x = new Vector3();\nx.nothing();\n',
    'spread options': "import * as THREE from 'three';\nnew THREE.MeshBasicMaterial({ ...options });\n",
  };
  for (const [what, code] of Object.entries(quiet)) assert.deepEqual(names(code, 188), [], what);
});

test('the release comes from the project, and the engine argument wins', async t => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rp-three-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  await fs.writeFile(path.join(dir, 'package.json'), JSON.stringify({ dependencies: { three: '^0.124.0' } }));
  await fs.mkdir(path.join(dir, 'src'));
  await fs.writeFile(path.join(dir, 'src', 'a.js'), "import * as THREE from 'three';\nconst g = new THREE.Geometry();\n");
  await fs.writeFile(path.join(dir, 'src', 'other.js'), 'export const a = 1;\n');
  const fromProject = await callTool('re_apicheck', { path: dir });
  assert.deepEqual([fromProject.engine, fromProject.versionSource, fromProject.passed, fromProject.filesUsingThree], ['three@r124', 'package.json', true, 1]);
  const newer = await callTool('re_apicheck', { path: path.join(dir, 'src', 'a.js'), engine: 'three@0.188' });
  assert.deepEqual([newer.engine, newer.findings, newer.byKind], ['three@r188', 1, { 'removed-export': 1 }]);
  await fs.mkdir(path.join(dir, 'node_modules', 'three'), { recursive: true });
  await fs.writeFile(path.join(dir, 'node_modules', 'three', 'package.json'), JSON.stringify({ version: '0.160.1' }));
  assert.equal((await callTool('re_apicheck', { path: dir })).engine, 'three@r160', 'the installed package wins over the range');
});

test('releases outside the table are said, not guessed', async () => {
  const content = "import * as THREE from 'three';\nnew THREE.Scene();\n";
  assert.match((await callTool('re_apicheck', { content, engine: 'three@0.400' })).note, /ends at r188/);
  await assert.rejects(callTool('re_apicheck', { content, engine: 'three@r90' }), e => e.code === 'INVALID_ARGUMENT' && /r105/.test(e.message));
  await assert.rejects(callTool('re_apicheck', { content: 'x', engine: 'babylon' }), e => /three\.js/.test(e.message));
});

test('Godot code still goes to the Godot check', async () => {
  const r = await callTool('re_apicheck', { content: 'extends KinematicBody2D\n' });
  assert.match(r.engine, /^godot@/);
  assert.equal(r.passed, false);
});

test('a large file with many brackets stays fast', () => {
  const code = `import * as THREE from 'three';\n${'const a = ((((((((((((((((((((((((((1))))))))))))))))))))))))));\n'.repeat(4000)}${'f('.repeat(20000)}`;
  const start = Date.now();
  checkThree(code, 188);
  assert.ok(Date.now() - start < 4000, `${Date.now() - start} ms`);
});
