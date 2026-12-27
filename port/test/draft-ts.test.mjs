// GDScript → TypeScript for three.js. The heart of this file is a comparison with the real engine: Godot 4.8 recorded
// what the scripts in fixtures/gdscript-parity compute, and the ported scripts have to compute the same.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { tempDir } from './helpers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const dir = await tempDir();
process.env.REVERSEPORT_HOME = path.join(dir, 'home');
const { callTool } = await import('../src/tools.mjs');
const { draftTypescript, VALUES, STRING_METHODS, ARRAY_METHODS, DICT_METHODS, ENGINE, SINGLETONS, GLOBALS, isKeyConstant } = await import('../src/draft-ts.mjs');
const { snapshot, resolveVersion } = await import('../src/apicheck.mjs');
const apiConstants = () => snapshot(resolveVersion('4')).global_enums;
const { parseExpression, parseGdscript } = await import('../src/gdparse.mjs');
const { projectSetup, keyCodes } = await import('../src/three-registry.mjs');
const { PROJECT, RUNTIME, portProject, runCases, compareValue } = await import('./parity.mjs');

const load = file => import(pathToFileURL(file).href);
const gd = await load(RUNTIME);
const draft = (text, opts = {}) => draftTypescript(text.replace(/^\n/, ''), { source: 'thing.gd', ...opts });
const body = text => draft(`extends Node\n${text}`);
const notes = r => r.markers.map(m => m.note).join('\n');

// ------------------------------------------------------------------------------------------------ parser
const show = e => ({ num: () => e.v, name: () => e.v, bin: () => `(${show(e.a)} ${e.op} ${show(e.b)})`, un: () => `(${e.op} ${show(e.e)})`, tern: () => `(${show(e.a)} if ${show(e.c)} else ${show(e.b)})`, as: () => `(${show(e.e)} as ${e.type})`, is: () => `(${show(e.e)} is${e.negate ? ' not' : ''} ${e.type})`, await: () => `(await ${show(e.e)})`, call: () => `${show(e.f)}()`, attr: () => `${show(e.e)}.${e.name}` })[e.k]();
test('parser: precedence and associativity are those of GDScript', () => {
  for (const [text, tree] of [
    ['-x ** 2', '(- (x ** 2))'], ['-2 ** 2', '(-2 ** 2)'], ['2 ** 2 ** 3', '((2 ** 2) ** 3)'], ['a - 2', '(a - 2)'], ['a + b as int', '((a + b) as int)'], ['a as Node != null', '((a as Node) != null)'],
    ['not x in y', '(not (x in y))'], ['x not in y', '(x not in y)'], ['a if b else c if d else e', '(a if b else (c if d else e))'], ['x is not Node and y', '((x is not Node) and y)'],
    ['a & b == c', '((a & b) == c)'], ['a || b && !c', '(a or (b and (not c)))'], ['await foo().bar', '(await foo().bar)'], ['1 << 2 + 3', '(1 << (2 + 3))'],
  ]) assert.equal(show(parseExpression(text)), tree, text);
});

test('parser: a node path may have spaces around its slashes, as in scripts decoded from an export', () => {
  assert.deepEqual([parseExpression('$Arm / Hook').path, parseExpression('$Arm/Hook').path, parseExpression('$%Hud / Score').path], ['Arm/Hook', 'Arm/Hook', '%Hud/Score']);
  assert.equal(show(parseExpression('a / b')), '(a / b)');
  assert.equal(parseExpression('$Arm.size / 2').op, '/');
});

test('parser: lambdas over several lines, accessors, match arms and semicolons', () => {
  const { body: tree, errors } = parseGdscript(`
@export
var a: int = 1:
	set(v):
		a = v
	get: return a
var b := 2.0: set = _s, get = _g
func f() -> void:
	btn.pressed.connect(
			func() -> void:
				print(1)
				if x: y()
				)
	arr.map(func(x): return x * 2).filter(func(y):
		return y > 1)
	if a: b(); c();
	match z:
		1, 2: pass
		[1, var q, ..] when q > 1:
			foo()
		{"a": var w, "b"}: pass
		_: pass
	last()
`);
  assert.deepEqual(errors, []);
  assert.deepEqual(tree.map(n => n.k), ['var', 'var', 'func']);
  assert.ok(tree[0].set.body && tree[0].get.body && tree[0].annotations[0].name === 'export');
  assert.deepEqual([tree[1].set.fn, tree[1].get.fn], ['_s', '_g']);
  assert.deepEqual(tree[2].body.map(n => n.k), ['expr', 'expr', 'if', 'match', 'expr']);
  assert.equal(tree[2].body[2].arms[0].body.length, 2);
  assert.equal(tree[2].body[3].arms.length, 4);
});

test('a line that cannot be read stays in the draft, and the rest is translated', () => {
  const r = body('func f():\n\tone two three\n\tprint(1)\n');
  assert.match(r.content, /\/\/ one two three/);
  assert.match(r.content, /gd\.print\(1\);/);
  assert.match(notes(r), /could not read this line/);
  const broken = draft('var x = "never closed\n');
  assert.match(broken.content, /\/\/ var x = "never closed/);
  assert.equal(broken.markers.length, 1);
});

// ------------------------------------------------------------------------------------------------ against Godot 4.8
const out = path.join(dir, 'parity');
const drafts = await portProject(out);
const run = await runCases(out);

test('ported scripts compute what Godot 4.8 computed', () => {
  assert.match(run.godot, /^4\.8/);
  for (const r of run.results) assert.deepEqual(r.different, [], `${r.name}: ${r.different.slice(0, 3).join(' | ')}`);
  const total = run.results.reduce((s, r) => s + r.checks, 0), exact = run.results.reduce((s, r) => s + r.same, 0);
  assert.ok(total >= 1160, `${total} checks`);
  // Everything is bit for bit the same, except where sin() and cos() round their last bit differently.
  assert.ok(exact / total > 0.9, `${exact} of ${total} exact`);
  // The steep curves of a tween add up more of that: Godot works them out in 32 bits, step by step.
  for (const r of run.results) assert.ok(r.worst < (r.name === 'tweens' ? 1e-5 : 1e-6), `${r.name}: ${r.worst}`);
  for (const name of ['ints', 'floats', 'text', 'collections', 'random', 'language', 'world', 'frames', 'generated', 'input_events']) assert.equal(run.results.find(r => r.name === name).near, 0, name);
});

test('the comparison notices a wrong port: each of these faults is found', async () => {
  const faults = {
    'int division keeps its fraction': ['? Math.trunc(a / b) + 0 :', '? a / b :'],
    'vectors keep 64 bits': ['constructor(x = 0, y = 0, z = 0) { this.x = f32(x); this.y = f32(y); this.z = f32(z); }', 'constructor(x = 0, y = 0, z = 0) { this.x = x; this.y = y; this.z = z; }'],
    'ints wrap at 32 bits': ['fit(BigInt(a) * BigInt(b)); }', 'Math.imul(Number(a), Number(b)); }'],
    'modulo is always positive': ["return small(a, b) ? a % b + 0", 'return small(a, b) ? ((a % b) + b) % b'],
    'halves round up': ['x < 0 ? -Math.floor(-x + 0.5) : Math.floor(x + 0.5)', 'Math.floor(x + 0.5)'],
    'parents are ready first': ['for (const c of this.$children.slice()) if (c.$first || c.$children.length) c.$makeReady();\n    if (!this.$first) return;', 'if (!this.$first) return;\n    queueMicrotask(() => { for (const c of this.$children) c.$makeReady(); });'],
    'await continues later': ['(...a) => this.step(a.length === 0', '(...a) => call_later(() => this.step(a.length === 0'],
    'timers fire one frame early': ['if (t.time_left <= 0)', 'if (t.time_left <= delta)'],
    'sort is stable': ['sort_custom(f: Callable): void { sortLikeGodot(this.items, (a, b) => truthy(f.call(a, b))); }', 'sort_custom(f: Callable): void { this.items.sort((a, b) => (truthy(f.call(a, b)) ? -1 : truthy(f.call(b, a)) ? 1 : 0)); }'],
    'another random increment': ['1442695040888963407n << 1n | 1n) & 0xffffffffn', '1442695040888963409n << 1n | 1n) & 0xffffffffn'],
    'one-shot connections stay': ['if (s.flags & CONNECT_ONE_SHOT) this.slots', 'if (false) this.slots'],
    'queue_free is immediate': ['this.$queued = true; this.$tree.$deleted.push(this); }', 'this.$queued = true; this.free(); }'],
    'rotation order is XYZ': ['return y.mul(x).mul(z) as Basis;', 'return x.mul(y).mul(z) as Basis;'],
    'floats print without .0': ['return `${BigInt(x)}.0`;', 'return `${BigInt(x)}`;'],
    'just pressed lasts two frames': ['return a.pressed && a.frame[i] === this.now[i];', 'return a.pressed && this.now[i]! - a.frame[i]! < 2;'],
    'a tween starts a step with the time of the last one unused': ['left = used;', 'left = busy ? used : 0;'],
    'in and out are swapped': ['e[kind as 0 | 1 | 2](t, d)', 'e[([1, 0, 2] as const)[kind as 0 | 1 | 2]](t, d)'],
    'relative tweens are absolute': ['this.final = this.relative ? add(this.initial, this.goal) : this.goal;', 'this.final = this.goal;'],
    'events reach the first node first': ["this.$nodes(false).slice().reverse()", 'this.$nodes(false).slice()'],
    'a held key counts as pressed again': ['this.is_pressed() && (allow_echo || !this.is_echo())', 'this.is_pressed()'],
    'events arrive at once': ['parse_input_event(e: InputEvent): void { this.queue.push(e); }', 'parse_input_event(e: InputEvent): void { this.queue.push(e); this.$flush(x => current!.input(x)); }'],
    'arrays compare by identity': ["equals(o: any): boolean { return o instanceof GDArray && o.items.length === this.items.length && this.items.every((v, i) => eq(v, o.items[i])); }", 'equals(o: any): boolean { return o === this; }'],
  };
  const source = await fs.readFile(RUNTIME, 'utf8'), missed = [];
  for (const [name, [from, to]] of Object.entries(faults)) {
    assert.ok(source.includes(from), `the runtime no longer has the code for "${name}"`);
    const place = path.join(dir, `fault-${name.replace(/\W+/g, '-')}`);
    await fs.cp(out, place, { recursive: true });
    let text = source.replace(from, to);
    if (to.includes('call_later')) text = `${text.replace(': new GDArray(a))), CONNECT_ONE_SHOT', ': new GDArray(a)))), CONNECT_ONE_SHOT')}\nconst call_later = (f: () => void) => { deferred.push(f); };\n`;
    await fs.writeFile(path.join(place, 'godot.ts'), text);
    if ((await runCases(place)).results.every(r => !r.different.length)) missed.push(name);
  }
  assert.deepEqual(missed, []);
});

test('compareValue tells types and values apart', () => {
  const differs = (want, got) => compareValue(gd, want, got).bad.length > 0;
  assert.equal(differs('i5', 5), false);
  assert.ok(differs('i5', 5.5) && differs('i5', '5') && differs('s5', 5) && differs(null, 0) && differs(false, null));
  assert.ok(differs(['Vector3', '3ff0000000000000', '0000000000000000', '0000000000000000'], new gd.Vector3(1, 0, 0.1)));
  assert.ok(differs(['Vector2', '3ff0000000000000', '0000000000000000'], new gd.Vector3(1, 0, 0)));
  assert.ok(differs({ array: ['i1'] }, new gd.GDArray([1, 2])));
  assert.ok(differs({ dictionary: [['sa', 'i1'], ['sb', 'i2']] }, new gd.GDDictionary([['b', 2], ['a', 1]])), 'order counts');
});

// ------------------------------------------------------------------------------------------------ the whole way: plan, scripts, scenes, three.js
/** Just enough of three.js for the generated scenes. REVERSEPORT_THREE=/path/to/three runs this test on the real one. */
const STAND_IN = `
export const REVISION = 'stand-in';
class V { constructor(...v) { this.v = v; } set(...v) { this.v = v; return this; } get x() { return this.v[0]; } get y() { return this.v[1]; } get z() { return this.v[2]; } get w() { return this.v[3]; } }
class Matrix4 { constructor() { this.elements = [1,0,0,0, 0,1,0,0, 0,0,1,0, 0,0,0,1]; }
  set(a,b,c,d,e,f,g,h,i,j,k,l,m,n,o,p) { this.elements = [a,e,i,m, b,f,j,n, c,g,k,o, d,h,l,p]; return this; }
  decompose() { return this; }
  multiplyMatrices(A, B) { const a = A.elements, b = B.elements; this.elements = b.map((_, n) => { const r = n % 4, c = n - r; return a[r] * b[c] + a[r + 4] * b[c + 1] + a[r + 8] * b[c + 2] + a[r + 12] * b[c + 3]; }); return this; } }
export class Object3D { name = ''; children = []; parent = null; userData = {}; visible = true; position = new V(0, 0, 0); quaternion = new V(0, 0, 0, 1); scale = new V(1, 1, 1); matrix = new Matrix4(); matrixWorld = new Matrix4();
  add(o) { o.removeFromParent(); o.parent = this; this.children.push(o); return this; }
  removeFromParent() { if (this.parent) this.parent.children = this.parent.children.filter(c => c !== this); this.parent = null; return this; }
  updateMatrixWorld() { if (this.parent) this.matrixWorld.multiplyMatrices(this.parent.matrixWorld, this.matrix); else this.matrixWorld.elements = this.matrix.elements.slice(); for (const c of this.children) c.updateMatrixWorld(); } }
export class Group extends Object3D {} export class Scene extends Object3D {} export class Mesh extends Object3D {} export class PerspectiveCamera extends Object3D {}
export class DirectionalLight extends Object3D { target = new Object3D(); }
export class BoxGeometry {} export class MeshStandardMaterial {}
`;
test('a scene ported through a plan moves in three.js as it moved in Godot', async () => {
  const web = path.join(dir, 'yard');
  const plan = await callTool('port_plan', { source: PROJECT, to: 'threejs', output: web });
  const drafted = await callTool('port_draft', { planId: plan.planId, all: true });
  assert.deepEqual(drafted.failed, undefined);
  assert.equal(drafted.units.find(u => u.source === 'yard/crane.gd').portMarkers, 0, 'the plan registers crate.tscn');
  for (const unit of ['yard/crate.tscn', 'yard/crane.tscn', 'yard/yard.tscn']) await callTool('port_scene', { planId: plan.planId, unit });
  const registry = await fs.readFile(path.join(web, 'src', 'scripts.ts'), 'utf8');
  assert.match(registry, /"res:\/\/yard\/crane\.gd": Crane,/);
  assert.match(registry, /"res:\/\/yard\/crate\.tscn": buildCrate,/);
  assert.match(registry, /autoloads: \[\["Score", Score\]\]/);
  assert.match(await fs.readFile(path.join(web, 'src', 'main.ts'), 'utf8'), /godot\.play\(world\);/);

  const modules = path.join(web, 'node_modules', 'three');
  await fs.mkdir(modules, { recursive: true });
  await fs.writeFile(path.join(modules, 'package.json'), '{ "name": "three", "type": "module", "exports": "./index.js" }');
  await fs.writeFile(path.join(modules, 'index.js'), process.env.REVERSEPORT_THREE ? `export * from ${JSON.stringify(pathToFileURL(path.join(process.env.REVERSEPORT_THREE, 'build', 'three.module.js')).href)};` : STAND_IN);
  // A bundler finds ./crane without its extension, Node does not.
  for (const f of ['yard', 'crane', 'crate']) { const file = path.join(web, 'src', 'scenes', 'yard', `${f}.ts`); await fs.writeFile(file, (await fs.readFile(file, 'utf8')).replace(/from "(\.[^"]*?)(?:\.ts)?";/g, 'from "$1.ts";')); }

  const THREE = await load(path.join(modules, 'index.js')), rt = await load(path.join(web, 'src', 'engine', 'godot.ts'));
  const { GodotBridge } = await load(path.join(web, 'src', 'engine', 'godot-three.ts'));
  const bridge = new GodotBridge(new THREE.Scene(), (await load(path.join(web, 'src', 'scripts.ts'))).registry);
  const world = (await load(path.join(web, 'src', 'scenes', 'yard', 'yard.ts'))).buildYard();
  bridge.scene.add(world);
  const root = bridge.play(world);
  assert.equal(root.get_node('Crane').speed, 1.4, 'the value of the scene, not of the script');
  assert.equal(root.get_node('Small').speed, 0.5);
  const golden = JSON.parse(await fs.readFile(path.join(PROJECT, 'golden.json'), 'utf8')).cases.yard;
  let compared = 0;
  for (let frame = 1, next = 0; next < golden.length; frame++) {
    bridge.advance(1 / 60);
    if (golden[next][0] !== `frame ${frame}`) continue;
    const want = golden[next++][1].array, rows = [];
    bridge.scene.updateMatrixWorld(true);
    const visit = (n, p) => { rows.push([p, n]); for (const c of n.$children) visit(c, `${p}/${c.name.startsWith('@') ? '@' : c.name}`); };
    visit(root, '');
    assert.deepEqual(rows.map(r => r[0]), want.map(w => w[0]), `nodes in frame ${frame}`);
    want.forEach(([where, transform], i) => {
      const node = rows[i][1];
      assert.deepEqual(compareValue(rt, transform, node.global_transform).bad, [], `frame ${frame} ${where}`);
      const { basis: b, origin: o } = node.global_transform, e = bridge.objectOf(node).matrixWorld.elements;
      [b.x.x, b.x.y, b.x.z, 0, b.y.x, b.y.y, b.y.z, 0, b.z.x, b.z.y, b.z.z, 0, o.x, o.y, o.z, 1].forEach((v, k) => assert.ok(Math.abs(v - e[k]) < 1e-5, `three.js matrix of ${where} in frame ${frame}`));
      compared++;
    });
  }
  assert.ok(compared > 200, `${compared} transforms`);
  // The browser's keys and buttons arrive as Godot events in the next frame, and nothing stays pressed without focus.
  const handlers = {}, page = { addEventListener: (n, f) => { handlers[n] = f; }, removeEventListener: n => { delete handlers[n]; }, document: { querySelector: () => null } };
  const stop = bridge.listen(page), seen = [], ear = new rt.Node();
  ear._input = e => seen.push(e);
  ear.$input = true;
  bridge.tree.root.add_child(ear);
  handlers.keydown({ code: 'Space', key: ' ', repeat: false });
  handlers.keydown({ code: 'KeyQ', key: 'a', repeat: false, shiftKey: true });
  handlers.mousedown({ button: 0, buttons: 1, clientX: 5, clientY: 6, detail: 1 });
  handlers.mousemove({ buttons: 1, clientX: 7, clientY: 8, movementX: 2, movementY: 2 });
  assert.equal(rt.Input.is_action_pressed('jump'), false, 'not before the frame');
  bridge.advance(1 / 60);
  assert.ok(rt.Input.is_action_pressed('jump') && rt.Input.is_action_pressed('fire'));
  assert.deepEqual(seen.map(e => e.constructor.name), ['InputEventKey', 'InputEventKey', 'InputEventMouseButton', 'InputEventMouseMotion']);
  assert.deepEqual([seen[1].keycode, seen[1].physical_keycode, seen[1].shift_pressed], [65, 81, true], 'keycode is the letter, physical_keycode the place');
  assert.ok(seen[2].position.equals(new rt.Vector2(5, 6)) && seen[3].relative.equals(new rt.Vector2(2, 2)));
  handlers.blur();
  bridge.advance(1 / 60);
  assert.ok(!rt.Input.is_action_pressed('jump') && !rt.Input.is_action_pressed('fire') && !rt.Input.is_key_pressed(65));
  stop();
  assert.deepEqual(handlers, {});

  // A freed crate also leaves the picture.
  const crates = () => { let n = 0; const count = o => { if (o.userData.script === 'res://yard/crate.gd') n++; o.children.forEach(count); }; count(bridge.scene); return n; };
  assert.equal(crates(), bridge.tree.get_nodes_in_group('crates').size());

  const verify = await callTool('port_verify', { planId: plan.planId });
  assert.equal(verify.leftovers, 0, 'names the runtime has are not left-over Godot API');
  assert.equal(verify.progress.done, 3, 'drafts stay partial until someone has reviewed them');
});

test('the registry is generated, and a hand-written file of that name is left alone', async () => {
  const web = path.join(dir, 'own-registry');
  const plan = await callTool('port_plan', { source: PROJECT, to: 'threejs', output: web });
  await fs.writeFile(path.join(web, 'src', 'scripts.ts'), '// mine\n');
  await callTool('port_draft', { planId: plan.planId, unit: 'score.gd' });
  assert.equal(await fs.readFile(path.join(web, 'src', 'scripts.ts'), 'utf8'), '// mine\n');
});

test('project settings: keys become KeyboardEvent codes, other events are counted', () => {
  const key = (physical, code = 0) => `Object(InputEventKey,"resource_name":"","device":-1,"keycode":${code},"physical_keycode":${physical},"script":null)`;
  const { actions, autoloads, otherEvents } = projectSetup(`config_version=5\n[autoload]\nA="*res://a.gd"\nB="res://b.tscn"\n[input]\ngo={\n"deadzone": 0.35,\n"events": [${key(87)}, ${key(4194320)}\n, Object(InputEventMouseButton,"device":-1,"position":Vector2(0, 0),"button_index":1,"script":null), Object(InputEventJoypadButton,"device":-1,"button_index":0,"script":null)]\n}\nrun={\n"deadzone": 0.2,\n"events": [${key(0, 4194325)}]\n}\n`);
  assert.deepEqual(actions.go, { deadzone: 0.35, keys: ['KeyW', 'ArrowUp'], buttons: [1] });
  assert.deepEqual(actions.run.keys, ['ShiftLeft', 'ShiftRight']);
  assert.deepEqual(actions.ui_cancel.keys, ['Escape']);
  assert.deepEqual(autoloads, [{ name: 'A', path: 'res://a.gd' }, { name: 'B', path: 'res://b.tscn' }]);
  assert.equal(otherEvents, 1);
  assert.deepEqual([keyCodes(32), keyCodes(4194332), keyCodes(4194438), keyCodes(9999999)], [['Space'], ['F1'], ['Numpad0'], []]);
});

// ------------------------------------------------------------------------------------------------ what the draft says
test('the translator only promises what the runtime has', () => {
  const missing = [];
  const need = (o, name, where) => { if (o == null || !(name in o)) missing.push(`${where}.${name}`); };
  const samples = { Vector2: new gd.Vector2(), Vector3: new gd.Vector3(), Vector2i: new gd.Vector2i(), Vector3i: new gd.Vector3i(), Color: new gd.Color(), Quaternion: new gd.Quaternion(), Basis: new gd.Basis(), Transform3D: new gd.Transform3D() };
  for (const [t, v] of Object.entries(VALUES)) { for (const n of [...v.props.keys(), ...v.methods.keys()]) need(samples[t], n, t); for (const n of v.consts.keys()) need(gd[t], n, t); }
  for (const n of STRING_METHODS.keys()) need(gd.S, n, 'String');
  for (const n of ARRAY_METHODS.keys()) need(new gd.GDArray(), n, 'Array');
  for (const n of DICT_METHODS.keys()) need(new gd.GDDictionary(), n, 'Dictionary');
  for (const n of GLOBALS.keys()) need(gd, n, 'gd');
  for (const n of apiConstants().filter(isKeyConstant)) { const [, group, name] = /^(KEY|MOUSE_BUTTON)_(\w+)$/.exec(n); need(gd[group], name, group); }
  for (const [t, s] of Object.entries(SINGLETONS)) for (const n of [...s.props.keys(), ...s.methods.keys(), ...s.consts.keys()]) need(gd[t], n, t);
  for (const [t, c] of Object.entries(ENGINE)) {
    const cls = gd[c.ts ?? t];
    assert.ok(cls, t);
    const o = new cls();
    for (const n of [...c.props.keys(), ...c.methods.keys(), ...c.signals.keys()]) need(o, n, t);
    for (const n of c.signals.keys()) assert.ok(o[n] instanceof gd.Signal, `${t}.${n}`);
    for (const n of c.consts.keys()) need(cls, n, t);
    if (c.base) assert.ok(o instanceof gd[ENGINE[c.base].ts ?? c.base], `${t} extends ${c.base}`);
  }
  assert.deepEqual(missing, []);
});

test('types decide the operators', () => {
  const r = body(`
var a := 7
var f := 2.5
var v := Vector3.ZERO
var free
func calc(n: int, x):
	a = n / 2
	f = n / 2.0
	a += f
	v.x += f
	v = v * 2 + Vector3.UP
	free = x / 2
	free = x * f
	return a == n and v == Vector3.ZERO and x == null
`);
  for (const line of ['this.a = gd.idiv(n, 2);', 'this.f = n / 2.0;', 'this.a = gd.toInt(this.a + this.f);', "this.v = this.v.with('x', this.v.x + this.f);", 'this.v = this.v.mul(2).add(Vector3.UP);', 'this.free = gd.mul(x, this.f);', 'return this.a === n && gd.eq(this.v, Vector3.ZERO) && gd.isNull(x);']) assert.ok(r.content.includes(line), `${line}\n${r.content}`);
  assert.equal(r.markers.length, 1, notes(r));
  assert.match(notes(r), /division: the types are not known here/);
});

test('API the runtime does not have is marked where it stands and fails loudly when reached', () => {
  const r = draft(`
extends CharacterBody3D
@onready var label: Label = $Label
func _physics_process(delta):
	velocity += get_gravity() * delta
	move_and_slide()
	label.text = "x"
	OS.alert("no")
	var t = get_multiplayer_authority()
`);
  for (const api of ['CharacterBody3D.get_gravity()', 'CharacterBody3D.move_and_slide()', 'Label.text', 'OS', 'CharacterBody3D.get_multiplayer_authority()']) assert.ok(notes(r).includes(`Godot API ${api} is not in the runtime`), `${api}\n${notes(r)}`);
  assert.equal(r.content.match(/\/\/ PORT:/g).length, 5);
  assert.throws(() => gd.missing('OS'), /OS is not in the ported runtime/);
  assert.throws(() => gd.getField(new gd.Node(), 'fov'), /does not have it/);
  const base = draft('extends Control\n');
  assert.match(base.content, /export class Thing extends Node \{ \/\/ PORT: extends Control/);
});

test('names: set_x() and get_x() are the property, JavaScript words are renamed, digits do not start a class', () => {
  const r = draft('extends Node3D\nfunc f():\n\tset_position(Vector3.ONE)\n\tvar new = get_position()\n\tvar default := is_visible()\n\tprint(new, default)\n', { source: 'levels/3d_view.gd' });
  assert.match(r.content, /export class _3dView extends Node3D/);
  assert.match(r.content, /this\.position = Vector3\.ONE;/);
  assert.match(r.content, /const new_ = this\.position;/);
  assert.match(r.content, /const default_ = this\.visible;/);
  assert.equal(r.markers.length, 0, notes(r));
});

test('after "is" a value has that type, and a tween of an int says so', () => {
  const r = draft(`
extends Node3D
var hp := 10
var energy := 1.5
func _input(event):
	if event is InputEventMouseMotion and event.relative.x > 2.0:
		rotation.y -= event.relative.x / 2
	elif event is InputEventKey:
		if event.pressed and event.keycode == KEY_ESCAPE or event.keycode == KEY_1:
			hp = event.keycode / 2
	print(event.relative)
func hurt():
	var tween := create_tween().set_trans(Tween.TRANS_BACK)
	tween.tween_property(self, "hp", 0, 0.5)
	tween.tween_property(self, "energy", 0, 0.5)
`);
  assert.match(r.content, /event instanceof InputEventMouseMotion && event\.relative\.x > 2\.0/);
  assert.match(r.content, /event\.pressed && event\.keycode === gd\.KEY\.ESCAPE \|\| event\.keycode === gd\.KEY\["1"\]/);
  assert.match(r.content, /this\.hp = gd\.idiv\(event\.keycode, 2\);/);
  assert.match(r.content, /set_trans\(Tween\.TRANS_BACK\)/);
  assert.match(r.content, /"hp", 0, 0\.5, true\)/);
  assert.match(r.content, /"energy", 0, 0\.5\)/);
  assert.match(r.content, /gd\.print\(gd\.getField\(event, "relative"\)\);/, 'outside the check it is any event');
  assert.equal(r.markers.length, 0, notes(r));
  const again = draft('extends Node\nvar half\nfunc f(n):\n\tif n is Node3D:\n\t\tn = 5\n\t\thalf = n / 2\n').content;
  assert.match(again, /this\.half = gd\.div\(n, 2\);/, 'a name that is filled again no longer has the checked type');
});

test('comments keep their place and long blocks keep their shape', () => {
  const { content } = draft('# top\nextends Node\n\n## Speed in m/s.\n@export_range(0, 10) var speed := 1.0 # fast\n\nfunc f():\n\t# first\n\tif speed > 1: # check\n\t\tpass\n\t# last\n');
  assert.match(content, /\/\/ Speed in m\/s\.\n {2}\/\*\* @export_range\(0, 10\) \*\/ \/\/ fast\n {2}speed: number = 1\.0;/);
  assert.match(content, /\/\/ first\n {4}if \(this\.speed > 1\) \{ \/\/ check/);
  assert.match(content, /\/\/ last/);
});

test('port_draft writes one file with the runtime next to it', async () => {
  const file = path.join(dir, 'single', 'mover.gd'), dest = path.join(dir, 'single', 'out', 'mover.ts');
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, 'class_name Mover\nextends Node3D\nfunc _process(delta: float) -> void:\n\tposition.x += 3 * delta\n');
  const r = await callTool('port_draft', { file, to: 'threejs', out: dest });
  assert.equal(r.portMarkers, 0);
  assert.equal(r.target, 'threejs');
  assert.equal(r.runtime, path.join(path.dirname(dest), 'godot.ts'));
  await fs.writeFile(path.join(path.dirname(dest), 'package.json'), '{ "type": "module" }');
  const { Mover } = await load(dest), rt = await load(r.runtime);
  const tree = new rt.SceneTree(), m = rt.create(Mover);
  tree.root.add_child(m);
  tree.process_step(0.5);
  assert.equal(m.position.x, 1.5);
});

test('the runtime and every ported case pass the strict TypeScript compiler', async t => {
  const tsc = path.join(HERE, '..', '..', 'node_modules', 'typescript', 'bin', 'tsc');
  if (!(await fs.stat(tsc).catch(() => null))) return t.skip('typescript is not installed (npm ci)');
  await fs.writeFile(path.join(out, 'tsconfig.json'), JSON.stringify({ compilerOptions: { target: 'ES2022', module: 'ESNext', moduleResolution: 'Bundler', strict: true, noEmit: true, lib: ['ES2022', 'DOM'], allowImportingTsExtensions: true, types: [] }, include: ['**/*.ts'] }));
  try { execFileSync(process.execPath, [tsc, '-p', out], { encoding: 'utf8', stdio: 'pipe' }); } catch (e) { assert.fail(e.stdout); }
  assert.ok(drafts.size > 12);
});
