// Runs the GDScript cases of fixtures/gdscript-parity as ported TypeScript and compares every value with what Godot
// 4.8 recorded in golden.json. Used by draft-ts.test.mjs; also a command: node port/test/parity.mjs
import fs from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { draftTypescript, projectScripts, targetPath } from '../src/draft-ts.mjs';
import { projectFacts } from '../src/draft.mjs';
import { pascalCase } from '../src/util.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PROJECT = path.join(HERE, 'fixtures', 'gdscript-parity');
export const RUNTIME = path.join(HERE, '..', 'templates', 'threejs', 'godot.ts');

const view = new DataView(new ArrayBuffer(8));
const toFloat = hex => { view.setBigUint64(0, BigInt(`0x${hex}`)); return view.getFloat64(0); };
const order = x => { view.setFloat64(0, x + 0); const b = view.getBigInt64(0); return b < 0n ? -(b & 0x7fffffffffffffffn) : b; };
/** How far two floats are apart, in steps of the format they have in Godot (64 bits, or 32 inside a vector). */
function steps(want, got, single) {
  if (want === got || (Number.isNaN(want) && Number.isNaN(got))) return 0;
  if (typeof got !== 'number') return Infinity;
  const d = order(want) - order(got), n = Number(d < 0n ? -d : d);
  return single ? n / 2 ** 29 : n;
}

/** Compare one recorded value with a ported one. Returns { same, worst, near } where near counts values within a rounding step. */
export function compareValue(gd, want, got, stat = { worst: 0, near: 0, bad: [] }, at = '', single64 = false) {
  const no = why => { stat.bad.push(`${at || 'value'}: ${why}`); return stat; };
  // Functions like sin() may round the last bit differently; the error is measured against the size of the value.
  const float = (a, b, single, size) => {
    const s = steps(a, b, single);
    if (s === 0) return;
    const off = Math.abs(a - b) / Math.max(Math.abs(a), size, 1e-12);
    if (typeof b !== 'number' || !(off <= (single ? 1e-5 : 1e-12))) no(`${a} in Godot, ${b} in the port`); else { stat.near++; stat.worst = Math.max(stat.worst, off); }
  };
  if (want === null || typeof want === 'boolean') return want === (got ?? null) ? stat : no(`${want} in Godot, ${gd.str(got)} in the port`);
  if (typeof want === 'string') {
    const v = want.slice(1);
    if (want[0] === 'i') return (typeof got === 'number' && Number.isInteger(got)) || typeof got === 'bigint' ? (String(BigInt(got)) === v ? stat : no(`${v} in Godot, ${got} in the port`)) : no(`int ${v} in Godot, ${gd.str(got)} in the port`);
    if (want[0] === 'f') { float(toFloat(v), got, single64, 0); return stat; }
    return v === got ? stat : no(`${JSON.stringify(v)} in Godot, ${JSON.stringify(got)} in the port`);
  }
  if (Array.isArray(want)) {
    const [type, ...parts] = want, fields = { Vector2: 'xy', Vector3: 'xyz', Vector2i: 'xy', Vector3i: 'xyz', Color: 'rgba', Quaternion: 'xyzw', Basis: 'xyz' }[type];
    if (got?.constructor?.name !== type) return no(`a ${type} in Godot, ${gd.str(got)} in the port`);
    if (type === 'Transform3D') { compareValue(gd, parts[0], got.basis, stat, `${at}.basis`); return compareValue(gd, parts[1], got.origin, stat, `${at}.origin`); }
    if (type === 'Basis' || type.endsWith('i')) { parts.forEach((p, i) => compareValue(gd, p, got[fields[i]], stat, `${at}.${fields[i]}`)); return stat; }
    const size = Math.max(...parts.map(p => Math.abs(toFloat(p))).filter(Number.isFinite), 0);
    parts.forEach((p, i) => float(toFloat(p), got[fields[i]], true, size));
    return stat;
  }
  if (want.array) {
    const items = got instanceof gd.GDArray ? got.items : null;
    if (!items || items.length !== want.array.length) return no(`${want.array.length} items in Godot, ${gd.str(got)} in the port`);
    want.array.forEach((x, i) => compareValue(gd, x, items[i], stat, `${at}[${i}]`, single64));
    return stat;
  }
  const pairs = got instanceof gd.GDDictionary ? [...got.entries()] : null;
  if (!pairs || pairs.length !== want.dictionary.length) return no(`${want.dictionary.length} keys in Godot, ${gd.str(got)} in the port`);
  want.dictionary.forEach(([k, v], i) => { compareValue(gd, k, pairs[i][0], stat, `${at} key ${i}`); compareValue(gd, v, pairs[i][1], stat, `${at}[${gd.str(pairs[i][0])}]`); });
  return stat;
}

/** Draft every script of the project into `out`, next to the runtime. */
export async function portProject(out, project = PROJECT) {
  const index = await projectScripts(project), drafts = new Map();
  await fs.mkdir(out, { recursive: true });
  await fs.writeFile(path.join(out, 'package.json'), '{ "type": "module" }\n');
  await fs.copyFile(RUNTIME, path.join(out, 'godot.ts'));
  for (const file of index.byFile.keys()) {
    if (file === 'record.gd') continue;
    const abs = path.join(project, file);
    const r = draftTypescript(await fs.readFile(abs, 'utf8'), { facts: await projectFacts(abs), index, source: file });
    const dest = path.join(out, targetPath(file));
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.writeFile(dest, r.content);
    drafts.set(file, r);
  }
  return drafts;
}

/** Run the ported cases the way record.gd ran the originals. */
export async function runCases(out, only) {
  const golden = JSON.parse(await fs.readFile(path.join(PROJECT, 'golden.json'), 'utf8'));
  const load = file => import(pathToFileURL(path.join(out, targetPath(file))).href);
  const gd = await import(pathToFileURL(path.join(out, 'godot.ts')).href);
  const results = [];
  for (const [name, want] of Object.entries(golden.cases)) {
    // The yard is a scene: draft-ts.test.mjs ports it through a plan and compares it there.
    if (name === 'yard' || (only && name !== only)) continue;
    const got = [], result = { name, checks: want.length, same: 0, near: 0, worst: 0, different: [] };
    const freeze = v => (v instanceof gd.GDArray || v instanceof gd.GDDictionary ? v.duplicate(true) : v);
    const t = { check: (label, value) => got.push([label, freeze(value)]) };
    try {
      const cls = Object.values(await load(`cases/${name}.gd`)).at(-1), all = Object.values(await load(`cases/${name}.gd`));
      const Case = all.find(c => c.name === pascalCase(name)) ?? cls;
      const made = gd.create(Case);
      if (made instanceof gd.Node) {
        const tree = new gd.SceneTree();
        // The actions of project.godot, with the codes of their keys instead of the browser's names.
        for (const a of ['left', 'right', 'up', 'down']) gd.Input.add_action(a, 0.2);
        gd.Input.add_action('jump', 0.2, [gd.KEY.SPACE]);
        gd.Input.add_action('fire', 0.2, [], [gd.MOUSE_BUTTON.LEFT]);
        const score = gd.create((await load('score.gd')).Score);
        score.name = 'Score';
        tree.root.add_child(score);
        made.t = t;
        made.name = 'Case';
        tree.root.add_child(made);
        for (let i = 0; i < 40; i++) tree.frame(1 / 60);
        made.free();
      } else made.run(t);
    } catch (e) { result.different.push(`stopped after ${got.length} checks: ${e.stack?.split('\n').slice(0, 3).join(' | ')}`); }
    want.forEach(([label, value], i) => {
      if (i >= got.length) { if (i === got.length) result.different.push(`missing from "${label}" on`); return; }
      if (got[i][0] !== label) { if (!result.off) result.different.push(`check ${i} is "${label}" in Godot and "${got[i][0]}" in the port`); result.off = true; return; }
      // Godot works out the curve of a tween with 32-bit floats, also for a 64-bit value.
      const s = compareValue(gd, value, got[i][1], undefined, '', name === 'tweens');
      if (s.bad.length) result.different.push(`${label}: ${s.bad.slice(0, 3).join('; ')}`); else if (s.near) { result.near++; result.worst = Math.max(result.worst, s.worst); } else result.same++;
    });
    if (got.length > want.length) result.different.push(`${got.length - want.length} extra checks, first "${got[want.length][0]}"`);
    results.push(result);
  }
  return { godot: golden.godot, results };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const out = await fs.mkdtemp(path.join(os.tmpdir(), 'rp-parity-'));
  const drafts = await portProject(out);
  for (const [file, r] of drafts) for (const m of r.markers) console.log(`PORT ${file}:${m.line} ${m.note}`);
  const { godot, results } = await runCases(out, process.argv[2]);
  console.log(`Godot ${godot} against the ported TypeScript (${out})`);
  for (const r of results) { console.log(`${r.different.length ? 'DIFFERENT' : 'ok       '} ${r.name.padEnd(12)} ${r.same} exact, ${r.near} within rounding (worst ${r.worst.toExponential(1)}), of ${r.checks}`); for (const d of r.different.slice(0, 12)) console.log(`    ${d}`); }
  if (results.some(r => r.different.length)) process.exitCode = 1;
}
