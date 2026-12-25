// port_equiv: traps, generated inputs, runners that really run (Node, Python when present) and the comparison.
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { callTool } from '../src/tools.mjs';
import { DETECT, DIALECTS, findTraps, makeCases, readFunction, semantics } from '../src/equiv.mjs';
import { tempDir } from './helpers.mjs';

process.env.REVERSEPORT_HOME = await tempDir('rp-equiv-home-');
const python = ['python3', 'python'].find(name => spawnSync(name, ['-c', 'import sys; sys.exit(sys.version_info < (3, 8))']).status === 0);
const node = (file, cwd) => spawnSync(process.execPath, [file], { cwd, encoding: 'utf8' });
const ids = traps => traps.map(t => t.id);

test('the table names every trap once, with a source and a replacement for each pair that differs', () => {
  const traps = semantics();
  assert.equal(new Set(ids(traps)).size, traps.length);
  for (const t of traps) {
    assert.ok(t.source.every(u => u.startsWith('https://')), t.id);
    assert.ok(Object.keys(t.behaviour).every(d => DIALECTS.includes(d)), t.id);
  }
  for (const t of traps) for (const from of DIALECTS) for (const to of DIALECTS) {
    const here = t.behaviour[from], there = t.behaviour[to];
    if (!here || !there || here === there || !(DETECT[t.id]?.[from] ?? DETECT[t.id]?.['*'])) continue;
    const fix = t.fix[to];
    assert.ok(typeof fix === 'object' ? fix[here] : fix, `${t.id}: what to write in ${to} when the original is ${from}`);
  }
});

// The claims about JavaScript and Python are run, so the table cannot drift from the languages.
const says = (id, d) => semantics().find(t => t.id === id).behaviour[d];
test('JavaScript behaves as the table says', () => {
  assert.equal(-7 / 2, -3.5); assert.equal(says('int-division', 'javascript'), 'keeps the fraction');
  assert.equal(-7 % 3, -1); assert.equal(says('modulo-sign', 'javascript'), 'takes the sign of the left side');
  assert.deepEqual([Math.round(2.5), Math.round(-2.5)], [3, -2]); assert.equal(says('round-half', 'javascript'), 'up');
  assert.equal(1 << 33, 2); assert.equal(Math.sign(0), 0);
  assert.ok(![] === false); assert.equal(says('empty-container', 'javascript'), 'counts as true');
  assert.deepEqual([10, 2, 1].sort(), [1, 10, 2]); assert.equal('abcdef'.substring(2, 4), 'cd'); assert.equal(0 || 5, 5);
  const away = x => Math.sign(x) * Math.round(Math.abs(x)), even = x => (Math.abs(x % 1) === 0.5 ? 2 * Math.round(x / 2) : Math.round(x));
  assert.deepEqual([-2.5, 2.5, 3.5, 2.4, -0.6].map(away), [-3, 3, 4, 2, -1]);
  assert.deepEqual([-2.5, 2.5, 3.5, 2.4, -0.6, 0.5].map(x => even(x) + 0), [-2, 2, 4, 2, -1, 0]);
});

test('Python behaves as the table says', { skip: !python }, () => {
  const out = spawnSync(python, ['-c', 'import json,math\naway=lambda x: math.copysign(math.floor(abs(x)+0.5),x)\nprint(json.dumps([-7/2,-7//2,-7%3,round(2.5),round(3.5),1<<40,bool([]),[]==[],0 or 5,away(-2.5),away(2.5),math.fmod(-7,3),int(-7/2)]))'], { encoding: 'utf8' });
  assert.deepEqual(JSON.parse(out.stdout), [-3.5, -4, 2, 2, 4, 2 ** 40, false, true, 5, -3, 3, -1, -3]);
});

const GD = `extends Node2D
var items: Array = []
func damage(base: int, crit: float) -> int:
	var cut := base / 3
	var share := crit / 3
	print("50 % 7 / 2")  # base / 3
	return roundi(crit * base) + cut
func aim(t: float) -> void:
	var p := position
	p.x += sign(t) * lerp(0.0, 1.0, t)
	if items:
		items.sort()
`;
test('traps depend on the target, and text or comments are no code', async () => {
  const web = await callTool('port_equiv', { content: GD, from: 'godot', to: 'threejs' });
  assert.deepEqual(web.byTrap, { 'int-division': 1, 'round-half': 1, 'empty-container': 1, 'vector-alias': 1, 'sort-as-text': 1 });
  assert.equal(web.files[0].traps[0].lines[0].line, 4);
  const unity = await callTool('port_equiv', { content: GD, from: 'gdscript', to: 'unity' });
  assert.deepEqual(unity.byTrap, { 'round-half': 1, 'sign-of-zero': 1, 'lerp-range': 1 });
  assert.equal((await callTool('port_equiv', { content: 'func f():\n\tpass\n', from: 'godot', to: 'unity' })).found, 0);
});

test('traps from C# and JavaScript', () => {
  const cs = 'using UnityEngine;\nclass A { int n; void F() { var a = Mathf.Lerp(0f, 1f, 2f); int r = Random.Range(0, 5); float q = Random.Range(0f, 5f); Vector3 p = transform.position; } }';
  assert.deepEqual(ids(findTraps(cs, 'unity', 'gdscript')), ['lerp-range', 'random-int-end']);
  assert.deepEqual(ids(findTraps(cs, 'unity', 'javascript')), ['lerp-range', 'random-int-end', 'vector-alias']);
  const js = 'let hits = 0;\nlist.forEach(x => { hits += x; });\nconst name = title || "none";\nif (a || b) go();\nconst n = Math.ceil(items.length / 4);\nsome(x => x.ok); hits = 3;\n';
  const found = findTraps(js, 'javascript', 'gdscript');
  assert.deepEqual(found.map(t => [t.id, t.lines.map(l => l.line)]), [['int-division', [5]], ['or-returns', [3]], ['lambda-capture', [2]]]);
});

test('a folder is read per language and reports where the traps are', async () => {
  const dir = await tempDir();
  await fs.writeFile(path.join(dir, 'a.gd'), GD);
  await fs.writeFile(path.join(dir, 'b.gd'), 'func f():\n\tpass\n');
  const r = await callTool('port_equiv', { path: dir, to: 'unity' });
  assert.deepEqual([r.from, r.filesChecked, r.files.map(f => f.file)], ['gdscript', 2, ['a.gd']]);
  await assert.rejects(callTool('port_equiv', { path: dir }), e => e.code === 'INVALID_ARGUMENT' && /to/.test(e.message));
  await assert.rejects(callTool('port_equiv', { path: dir, to: 'cobol' }), e => e.code === 'INVALID_ARGUMENT' && /gdscript/.test(e.message));
});

test('functions are read in every language', () => {
  const read = (text, from, name = 'f') => { const r = readFunction(text, from, name); return [r.params.map(p => `${p.name}:${p.kind}`).join(' '), r.body.includes('42'), r.body.includes('99')]; };
  assert.deepEqual(read('static func f(a: int, b := 0.5, c: Vector2 = Vector2(1, 2)) -> int:\n\treturn 42\nfunc g():\n\treturn 99\n', 'gdscript'), ['a:int b:float c:vec2', true, false]);
  assert.deepEqual(read('def f(self, a: int, name="x", *, flag: bool = True) -> int:\n    return 42\n\ndef g():\n    return 99\n', 'python'), ['a:int name:string flag:bool', true, false]);
  assert.deepEqual(read('export const f = (a: number, b = "x") => { return 42; };\nfunction g() { return 99; }', 'javascript'), ['a:float b:string', true, false]);
  assert.deepEqual(read('class A { public static int f(int a, float b = 1f, Vector3 v) { if (a > 1) { return 42; } return 1; } int g() { return 99; } }'.replace(/\{ public/, '{\n public'), 'unity'), ['a:int b:float v:vec3', true, false]);
  assert.throws(() => readFunction('func g():\n\tpass', 'gdscript', 'f'), e => e.code === 'NOT_FOUND');
});

test('inputs sit on both sides of the constants, are unique and repeat exactly', () => {
  const params = [{ name: 'hp', kind: 'int' }, { name: 'k', kind: 'float' }, { name: 'mode', kind: 'string' }];
  const body = 'if hp > 250 and mode == "boss": return k * 0.75';
  const cases = makeCases(params, body, { limit: 300 });
  assert.equal(cases.length, 300);
  assert.equal(new Set(cases.map(c => JSON.stringify(c))).size, 300);
  for (const n of [249, 250, 251]) assert.ok(cases.some(c => c[0] === n), String(n));
  assert.ok(cases.some(c => c[1] === 0.75) && cases.some(c => c[2] === 'boss'));
  assert.deepEqual(cases, makeCases(params, body, { limit: 300 }));
  assert.notDeepEqual(cases, makeCases(params, body, { limit: 300, seed: 2 }));
});

async function loop({ source, port, fn, ext = 'mjs', to = 'javascript', params }) {
  const dir = await tempDir();
  const a = path.join(dir, `original.${ext}`), b = path.join(dir, 'ported.mjs');
  await fs.writeFile(a, source);
  await fs.writeFile(b, port);
  const made = await callTool('port_equiv', { action: 'inputs', path: a, function: fn, to, target: b, ...(params ? { params } : {}) });
  const run = async () => {
    for (const r of made.runners) { const done = r.dialect === 'python' ? spawnSync(python, [r.runner], { encoding: 'utf8' }) : node(r.runner, made.folder); assert.equal(done.status, 0, done.stderr); }
    return callTool('port_equiv', { action: 'compare', id: made.id });
  };
  return { made, run, b };
}

test('a wrong port is caught with the smallest input and its cause; the corrected port passes on the same inputs', async () => {
  const source = 'export function wrap(a, n) { return n ? ((a % n) + n) % n : 0; }\n'.replace('(a, n)', '(a = 0, n = 0)');
  const { made, run, b } = await loop({ source, port: 'export const wrap = (a, n) => (n ? a % n : 0);\n', fn: 'wrap' });
  const wrong = await run();
  assert.equal(wrong.verdict, 'different');
  assert.deepEqual(wrong.smallest.input, { a: 1, n: -2 });
  assert.equal(wrong.likelyCauses[0].cause, 'modulo-sign');
  assert.equal(wrong.likelyCauses[0].explains, wrong.different);
  await fs.writeFile(b, source);
  const right = await run();
  assert.deepEqual([right.verdict, right.same, right.id], ['same_for_these_inputs', made.cases, made.id]);
});

test('Python to JavaScript, run for real', { skip: !python }, async () => {
  const source = 'def score(base: int, crit: float) -> int:\n    return base // 3 + round(crit)\n';
  const { made, run, b } = await loop({ source, ext: 'py', port: 'export const score = (base, crit) => Math.trunc(base / 3) + Math.round(crit);\n', fn: 'score' });
  assert.deepEqual(ids(made.traps), ['floor-division', 'round-half']);
  const wrong = await run();
  assert.equal(wrong.verdict, 'different');
  assert.deepEqual(wrong.likelyCauses.map(c => [c.cause, c.seenInSource]).sort(), [['floor-division', true], ['round-half', true]]);
  await fs.writeFile(b, 'const even = x => (Math.abs(x % 1) === 0.5 ? 2 * Math.round(x / 2) : Math.round(x));\nexport const score = (base, crit) => Math.floor(base / 3) + even(crit);\n');
  assert.equal((await run()).verdict, 'same_for_these_inputs');
});

test('errors, special numbers, text and vectors are compared', async () => {
  const source = 'export function f(a = 0.5, t = "x") { if (a === 100) throw new Error("no"); return { d: a / 0, v: { x: a, y: -a }, t: t.toUpperCase(), list: [a, null] }; }\n';
  const same = await loop({ source, port: source, fn: 'f' });
  const ok = await same.run();
  assert.equal(ok.verdict, 'same_for_these_inputs');
  assert.ok(ok.bothFailed > 0);
  const other = await (await loop({ source, port: source.replace('throw new Error("no")', 'return 1'), fn: 'f' })).run();
  assert.equal(other.verdict, 'different');
  assert.match(other.smallest.original.error, /no/);
  assert.match(other.pattern?.rule ?? 'a', /a/);
});

test('missing, foreign and damaged results are named, never read as a pass', async () => {
  const source = 'export const f = (a = 1) => a;\n';
  const { made } = await loop({ source, port: source, fn: 'f' });
  await assert.rejects(callTool('port_equiv', { action: 'compare', id: made.id }), e => e.code === 'NOT_FOUND');
  const original = made.runners[0].results;
  await fs.writeFile(original, `{"equiv":"${made.id}"}\n{"i":0,"r":0}\n`);
  await fs.writeFile(made.runners[1].results, `{"equiv":"${made.id}"}\n{"i":0,"r":0}\n`);
  assert.equal((await callTool('port_equiv', { action: 'compare', id: made.id })).verdict, 'incomplete');
  await fs.writeFile(original, '{"equiv":"000000000000"}\n');
  await assert.rejects(callTool('port_equiv', { action: 'compare', id: made.id }), e => /other inputs/.test(e.message));
  await fs.writeFile(original, '{"i":0,');
  await assert.rejects(callTool('port_equiv', { action: 'compare', id: made.id }), e => e.code === 'BAD_FORMAT');
  await assert.rejects(callTool('port_equiv', { action: 'compare', id: '../../etc' }), e => e.code === 'INVALID_ARGUMENT');
});

test('undeclared types are asked for, and given values are used', async () => {
  const dir = await tempDir();
  const file = path.join(dir, 'a.js');
  await fs.writeFile(file, 'export function f(a, mode) { return a; }\n');
  await assert.rejects(callTool('port_equiv', { action: 'inputs', path: file, function: 'f' }), e => e.code === 'INVALID_ARGUMENT' && /"a":"float"/.test(e.message));
  await assert.rejects(callTool('port_equiv', { action: 'inputs', path: file, function: 'f', params: { b: 'int' } }), e => /no parameter b/.test(e.message));
  const made = await callTool('port_equiv', { action: 'inputs', path: file, function: 'f', params: { a: 'int', mode: ['on', 'off'] }, limit: 50 });
  const { cases } = JSON.parse(await fs.readFile(path.join(made.folder, 'cases.json'), 'utf8'));
  assert.deepEqual([...new Set(cases.map(c => c[1]))].sort(), ['off', 'on']);
  assert.equal(made.runners.length, 1);
});

test('GDScript and C# runners keep whole numbers, decimals, text and vectors apart', async () => {
  const dir = await tempDir();
  await fs.writeFile(path.join(dir, 'project.godot'), 'config_version=5\n');
  await fs.mkdir(path.join(dir, 'src'));
  const file = path.join(dir, 'src', 'enemy.gd');
  await fs.writeFile(file, 'extends Node\nfunc hit(hp: int, k: float, who: String, at: Vector2) -> float:\n\treturn hp * k\n');
  const made = await callTool('port_equiv', { action: 'inputs', path: file, function: 'hit', to: 'unity', limit: 40, params: { hp: [3], k: [2, 0.5], who: ['é"\\'], at: 'vec2' } });
  const [gd, cs] = await Promise.all(made.runners.map(r => fs.readFile(r.runner, 'utf8')));
  assert.match(gd, /load\("res:\/\/src\/enemy\.gd"\)\.new\(\)/);
  assert.match(gd, /\t\[3, 2\.0, "é\\"\\\\", Vector2\(0\.0, 0\.0\)\],/);
  assert.match(cs, /\(\) => YourClass\.hit\(3, 2\.0f, "\\u00e9\\"\\\\", new Vector2\(0\.0f, 0\.0f\)\),/);
  assert.match(cs, /MenuItem\("Tools\/PortEquiv"\)/);
  assert.ok(!cs.includes('undefined') && !gd.includes('undefined'));
});

test('port_unit shows the traps of the file it hands out', async () => {
  const mini = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'godot-mini');
  const source = await tempDir('rp-equiv-game-');
  await fs.cp(mini, source, { recursive: true });
  await fs.writeFile(path.join(source, 'score.gd'), 'extends Node\nfunc share(total: int, parts: int) -> int:\n\treturn total / parts\n');
  const plan = await callTool('port_plan', { source, to: 'threejs', output: await tempDir('rp-equiv-out-') + '/web' });
  const unit = await callTool('port_unit', { planId: plan.planId, unit: 'score.gd' });
  assert.deepEqual(unit.traps.map(t => [t.what, t.lines]), [['Division of two integers', [3]]]);
  assert.match(unit.traps[0].use, /Math\.trunc/);
});

test('names and paths cannot become code in a runner', { skip: !python }, async () => {
  const dir = path.join(await tempDir('rp-equiv-odd-'), "it's #1 % \u2028é😀");
  await fs.mkdir(dir);
  const a = path.join(dir, 'a.py'), b = path.join(dir, 'b.mjs');
  await fs.writeFile(a, 'def twice(s: str) -> str:\n    return s + s\n');
  await fs.writeFile(b, 'export const twice = s => s + s;\n');
  for (const bad of [{ function: 'twice; import os' }, { function: 'twice', targetFunction: 'twice(1)); process.exit(1); (' }]) await assert.rejects(callTool('port_equiv', { action: 'inputs', path: a, to: 'javascript', target: b, ...bad }), e => e.code === 'INVALID_ARGUMENT' && /plain name/.test(e.message));
  const made = await callTool('port_equiv', { action: 'inputs', path: a, function: 'twice', to: 'javascript', target: b, params: { s: ['"; x = 1; "', '</script>', '\u2028', '😀é', '\\', "'''"] } });
  for (const r of made.runners) { const run = r.dialect === 'python' ? spawnSync(python, [r.runner], { encoding: 'utf8' }) : node(r.runner, made.folder); assert.equal(run.status, 0, run.stderr); }
  const result = await callTool('port_equiv', { action: 'compare', id: made.id });
  assert.deepEqual([result.verdict, result.compared], ['same_for_these_inputs', 6]);
});
