// re_investigate end to end on builds made in code: the plan follows what is really there, the budget stops it,
// a second call resumes it, findings keep their provenance, and the dossier names the route to a port.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { tempDir, buildPck, buildPe, buildDotNetDll, buildZip, buildAsar, buildWasmWithNames, buildIl2cppMetadata } from './helpers.mjs';

process.env.REVERSEPORT_HOME = await tempDir('rp-investigate-home-');
const { callTool, tools } = await import('../src/tools.mjs');
const { FINDING_KINDS, ACTIONS } = await import('../src/investigate.mjs');

const investigate = args => callTool('re_investigate', args);
const rejectsWith = (promise, code, pattern) => assert.rejects(promise, e => { assert.equal(e.code, code, e.message); if (pattern) assert.match(e.message, pattern); return true; });

async function tree(files, prefix = 'rp-investigate-') {
  const root = await tempDir(prefix);
  for (const [rel, data] of Object.entries(files)) { const abs = path.join(root, rel); await fs.mkdir(path.dirname(abs), { recursive: true }); await fs.writeFile(abs, data); }
  return root;
}

/** A small exported game that mixes what real builds mix: a Godot pack, a native launcher, a .NET assembly, a
 * WebAssembly module, a web bundle with its source map, a zip, an Electron archive and a config with a key. */
const mixedBuild = () => tree({
  'Tiny.exe': buildPe({ imports: { 'KERNEL32.dll': ['CreateFileW', 'VirtualProtect'], 'WS2_32.dll': ['connect'] } }),
  'Tiny.pck': buildPck({
    'res://project.godot': '[application]\nconfig/name="Tiny"\nrun/main_scene="res://main.tscn"\n',
    'res://main.gd': 'extends Node\nconst Player = preload("res://player.gd")\nfunc _ready():\n\tprint("hi")\n',
    'res://player.gd': 'extends Node2D\nvar speed = 200\nfunc move(delta):\n\tposition.x += speed * delta\n',
    'res://main.tscn': '[gd_scene load_steps=2 format=3]\n[ext_resource type="Script" path="res://main.gd" id="1"]\n[node name="Main" type="Node"]\nscript = ExtResource("1")\n',
  }),
  'Managed/Game.dll': buildDotNetDll(),
  'web/app.wasm': buildWasmWithNames(),
  'web/app.js': 'console.log(1)\n//# sourceMappingURL=app.js.map\n',
  'web/app.js.map': JSON.stringify({ version: 3, file: 'app.js', sources: ['src/app.ts'], sourcesContent: ['export function start(): number { return 1; }\n'], names: [], mappings: 'AAAA' }),
  'extras.zip': buildZip({ 'notes/readme.txt': 'hello', 'main.lua': 'function love.load()\n  print(1)\nend\n' }),
  'resources/app.asar': buildAsar({ 'package.json': '{"name":"launcher","main":"main.js"}', 'main.js': 'console.log(1)\n' }),
  'config.json': JSON.stringify({ endpoint: 'https://telemetry.example.org/ingest', key: 'AKIAIOSFODNN7EXAMPLE' }),
});

test('the tool is listed with a strict schema and every door can describe it', () => {
  const tool = tools.find(t => t.name === 're_investigate');
  assert.ok(tool);
  assert.equal(tool.inputSchema.additionalProperties, false);
  assert.deepEqual(tool.inputSchema.properties.action.enum, ACTIONS);
  assert.deepEqual(tool.inputSchema.properties.kind.enum, FINDING_KINDS);
  assert.equal(tool.annotations.readOnlyHint, false, 'it writes a notebook into the workspace');
  assert.equal(tool.annotations.destructiveHint, false);
});

test('a budget stops the run, and the next call resumes where it stopped', async () => {
  const root = await mixedBuild();
  const first = await investigate({ path: root, maxSteps: 3 });
  assert.equal(first.status, 'partial');
  assert.equal(first.budget.stepsRun, 3);
  assert.equal(first.budget.stoppedBy, 'steps');
  assert.ok(first.budget.pending > 0);
  assert.equal(first.ran[0].tool, 're_scan', 'identification comes first');
  assert.deepEqual(first.nextCall, { tool: 're_investigate', arguments: { id: first.id } });
  assert.ok(first.resumed === undefined);
  // The plan is on disk, so status works without anything in memory.
  const mid = await investigate({ id: first.id, action: 'status' });
  assert.equal(mid.status, 'partial');
  assert.equal(mid.steps.byStatus.done, 3);
  assert.ok(mid.steps.items.some(s => s.status === 'pending' && s.why));
  assert.match(await fs.readFile(first.dossier, 'utf8'), /## Still planned/);

  // Resume by path: the same investigation, no step is run twice.
  const second = await investigate({ path: root, maxSteps: 200 });
  assert.equal(second.id, first.id);
  assert.equal(second.resumed, true);
  assert.equal(second.status, 'complete');
  assert.equal(second.budget.stoppedBy, 'done');
  const firstSteps = new Set(first.ran.map(r => r.step));
  assert.ok(second.ran.every(r => !firstSteps.has(r.step)));
  const third = await investigate({ id: first.id });
  assert.equal(third.budget.stepsRun, 0, 'a finished investigation runs nothing again');
  assert.equal(third.status, 'complete');
});

test('the plan follows the build: packs are unpacked and their contents investigated', async () => {
  const root = await mixedBuild();
  const r = await investigate({ path: root, maxSteps: 200, goal: 'port', to: 'unity' });
  assert.equal(r.status, 'complete');
  const state = JSON.parse(await fs.readFile(path.join(r.folder, 'investigation.json'), 'utf8'));
  const ran = state.steps.filter(s => s.status === 'done').map(s => `${s.tool} ${s.scope.label}${s.args.action ?? ''}`);
  for (const expected of ['re_scan ', 're_binary ', 're_archive ', 're_archive extract', 're_wasm ', 're_sourcemap ', 're_secrets ', 're_rules ', 're_sbom ', 're_scan Tiny.pck!', 're_graph Tiny.pck!', 're_symbols Tiny.pck!', 're_scan extras.zip!', 're_scan resources/app.asar!', 're_scan sourcemap!']) {
    assert.ok(ran.includes(expected), `expected a step "${expected}" in ${ran.join(' | ')}`);
  }
  assert.equal(state.steps.filter(s => s.status === 'failed').length, 0);
  // Nothing was written into the target; unpacked files live in the investigation folder.
  assert.deepEqual((await fs.readdir(root)).sort(), ['Managed', 'Tiny.exe', 'Tiny.pck', 'config.json', 'extras.zip', 'resources', 'web']);
  const unpack = state.steps.find(s => s.tool === 're_archive' && s.args.action === 'extract');
  assert.ok(unpack.args.out.startsWith(path.join(r.folder, 'unpacked')));

  // The stack: Godot, seen by three tools and therefore corroborated, with the version from the pack header.
  const godot = r.stack.engines.find(e => e.name === 'godot');
  assert.equal(godot.version, '4.3.0');
  assert.equal(godot.corroborated, true);
  assert.ok(r.stack.runtimes.some(x => x.name === '.net'));

  // The route: the unpacked Godot project is the source to port, with the exact call.
  const dossier = JSON.parse(await fs.readFile(path.join(r.folder, 'dossier.json'), 'utf8'));
  const first = dossier.route[0];
  assert.equal(first.call.tool, 'port_plan');
  assert.equal(first.call.arguments.to, 'unity');
  assert.equal(first.call.arguments.source, unpack.args.out);
  assert.ok(dossier.route.some(x => x.call?.tool === 'port_map' && x.call.arguments.from === 'godot'));
  const md = await fs.readFile(r.dossier, 'utf8');
  for (const heading of ['## Stack', '## Code', '## Packs, archives and data', '## Network and credentials', '## Route to a port or rebuild', '## Not covered', '## Steps']) assert.ok(md.includes(heading), heading);
  assert.ok(!md.includes('AKIAIOSFODNN7EXAMPLE'), 'credential values never reach the dossier');
  assert.ok(!JSON.stringify(state.findings).includes('AKIAIOSFODNN7EXAMPLE'), 'nor the notebook');
  // That plan really works on the unpacked tree.
  const planned = await callTool('port_plan', { ...first.call.arguments, output: path.join(await tempDir('rp-investigate-out-'), 'port') });
  assert.ok(planned.planId);
});

test('every finding names the step, tool and place it rests on; duplicates merge', async () => {
  const root = await mixedBuild();
  const r = await investigate({ path: root, maxSteps: 200 });
  const all = await investigate({ id: r.id, action: 'findings', limit: 500 });
  assert.equal(all.total, r.findings.total);
  assert.equal(all.findings.length, all.total);
  const ids = new Set();
  for (const f of all.findings) {
    assert.match(f.id, /^F\d{3,}$/); assert.ok(!ids.has(f.id)); ids.add(f.id);
    assert.ok(FINDING_KINDS.includes(f.kind));
    assert.ok(['observed', 'inferred'].includes(f.confidence));
    assert.match(f.source.step, /^S\d{3}$/);
    assert.match(f.source.tool, /^(re|port)_/);
    assert.equal(f.key, undefined, 'the dedup key is internal');
  }
  // One engine finding for Godot although re_scan (twice), re_archive and re_rules all reported it.
  const engines = await investigate({ id: r.id, action: 'findings', kind: 'engine', match: 'godot' });
  assert.equal(engines.total, 1);
  const g = engines.findings[0];
  assert.ok(g.seen >= 3);
  assert.ok(new Set([g.source.tool, ...g.also.map(s => s.tool)]).size >= 3);
  assert.ok(g.also.some(s => s.tool === 're_archive' && s.offset === 0 && s.locator === 'pack header'));

  // A credential: kind, file and offset, never the value.
  const creds = await investigate({ id: r.id, action: 'findings', kind: 'credential' });
  assert.equal(creds.total, 1);
  assert.equal(creds.findings[0].source.file, 'config.json');
  assert.equal(creds.findings[0].source.offset, JSON.stringify({ endpoint: 'https://telemetry.example.org/ingest', key: '' }).indexOf('""') + 1);
  // Files inside a pack are named pack!inner.
  const entry = await investigate({ id: r.id, action: 'findings', kind: 'entry-point', match: 'main.tscn' });
  assert.equal(entry.findings[0].source.file, 'Tiny.pck!main.tscn');

  // The step behind a finding: its full tool result is on disk and comes back whole.
  const step = await investigate({ id: r.id, action: 'step', step: g.also.find(s => s.tool === 're_archive').step });
  assert.equal(step.step.tool, 're_archive');
  assert.equal(step.result.format, 'godot-pck');
  assert.equal(step.result.totalEntries, 4);
  assert.ok(step.findings.length >= 1);
  const onDisk = JSON.parse(await fs.readFile(step.resultFile, 'utf8'));
  assert.deepEqual(onDisk.result, step.result);
  assert.deepEqual(onDisk.arguments, step.step.args);

  // Paging.
  const page1 = await investigate({ id: r.id, action: 'findings', limit: 5 });
  const page2 = await investigate({ id: r.id, action: 'findings', limit: 5, offset: 5 });
  assert.equal(page1.shown, 5);
  assert.match(page1.next, /"offset":5/);
  assert.ok(page1.findings.every(a => page2.findings.every(b => a.id !== b.id)));
});

test('goal sets the order: an audit looks at credentials and components before unpacking', async () => {
  const root = await mixedBuild();
  const r = await investigate({ path: root, goal: 'audit', maxSteps: 6 });
  const toolsRun = r.ran.map(x => x.tool);
  assert.equal(toolsRun[0], 're_scan');
  for (const t of ['re_secrets', 're_rules', 're_sbom']) assert.ok(toolsRun.includes(t), `${t} in the first six steps of an audit: ${toolsRun}`);
  assert.ok(!r.ran.some(x => x.tool === 're_wasm'));
  const other = await investigate({ path: await mixedBuild(), goal: 'port', maxSteps: 6 });
  assert.ok(!other.ran.some(x => x.tool === 're_sbom'), 'a port looks at code first');
});

test('more files of one kind than a run examines are deferred, and deep:true runs them', async () => {
  const files = { 'main.exe': buildPe({}) };
  for (let i = 0; i < 7; i++) files[`plugins/p${i}.dll`] = buildPe({ imports: { 'KERNEL32.dll': [`Fn${i}`] } });
  const root = await tree(files);
  const r = await investigate({ path: root, maxSteps: 200 });
  assert.equal(r.status, 'complete');
  assert.equal(r.budget.deferred, 4);
  assert.equal(r.ran.filter(x => x.tool === 're_binary').length, 4);
  assert.equal(r.ran.find(x => x.tool === 're_binary').on, 'main.exe', 'the executable at the top of the tree first');
  assert.ok(r.limitations.some(l => /4 planned steps deferred/.test(l.statement)));
  assert.match(r.nextSteps.join('\n'), /"deep":true/);
  const deep = await investigate({ id: r.id, deep: true, maxSteps: 200 });
  assert.equal(deep.budget.deferred, 0);
  assert.equal(deep.ran.filter(x => x.tool === 're_binary').length, 4);
});

test('Unity IL2CPP build: the metadata is read and the route is a rebuild from the skeleton', async () => {
  const root = await tree({
    'Game.exe': buildPe({}),
    'GameAssembly.dll': buildPe({}),
    'Game_Data/il2cpp_data/Metadata/global-metadata.dat': buildIl2cppMetadata(),
  });
  const r = await investigate({ path: root, maxSteps: 200 });
  assert.equal(r.status, 'complete');
  assert.ok(r.ran.some(x => x.tool === 're_il2cpp' && x.status === 'done'));
  const code = await investigate({ id: r.id, action: 'findings', kind: 'code-inventory' });
  assert.ok(code.findings.some(f => /IL2CPP metadata v\d+: \d+ types/.test(f.statement) && f.source.file === 'Game_Data/il2cpp_data/Metadata/global-metadata.dat'));
  assert.ok(r.stack.engines.some(e => e.name === 'unity'));
  const dossier = JSON.parse(await fs.readFile(path.join(r.folder, 'dossier.json'), 'utf8'));
  assert.ok(dossier.route.some(x => x.call?.tool === 're_blueprint' && /IL2CPP/.test(x.why)));
});

test('a single file is a target too, and a tool that does not apply is not a failure', async () => {
  // Bytes that look like nothing: a hash chain, the same on every run.
  const noise = []; let h = Buffer.from('seed');
  for (let i = 0; i < 300; i++) { h = crypto.createHash('sha256').update(h).digest(); noise.push(h); }
  const root = await tree({ 'blob.dat': Buffer.concat([Buffer.from([0x01, 0xf3, 0x9c, 0xe2]), ...noise]), 'save.db': Buffer.alloc(8192, 1) });
  const one = await investigate({ path: path.join(root, 'blob.dat') });
  assert.equal(one.status, 'complete');
  assert.equal(one.ran[0].tool, 're_probe');
  const unknown = await investigate({ id: one.id, action: 'findings', kind: 'unknown' });
  assert.equal(unknown.total, 1);
  assert.match(unknown.findings[0].statement, /blob\.dat: no known signature/);
  // In a folder: the file named like a database is not SQLite; the step is marked not-applicable, nothing fails.
  const all = await investigate({ path: root, maxSteps: 200 });
  const status = await investigate({ id: all.id, action: 'status', limit: 100 });
  const db = status.steps.items.find(s => s.tool === 're_sqlite');
  assert.equal(db.status, 'not-applicable');
  assert.equal(db.error.code, 'BAD_FORMAT');
  assert.equal(status.steps.byStatus.failed, undefined);
});

test('an encrypted pack is reported as protection, never unpacked', async () => {
  const root = await tree({ 'Game.pck': buildPck({ 'res://project.godot': 'x', 'res://secret.gd': 'y' }, { version: 2, entryFlags: { 'res://secret.gd': 1 } }) });
  const r = await investigate({ path: root, maxSteps: 200 });
  const prot = await investigate({ id: r.id, action: 'findings', kind: 'protection' });
  assert.ok(prot.total >= 1, JSON.stringify(r.ran));
  assert.match(prot.findings[0].statement, /encrypted/i);
  assert.ok(r.limitations.some(l => /encrypted/i.test(l.statement)));
  assert.match(await fs.readFile(r.dossier, 'utf8'), /never bypassed/);
});

test('notes survive in the notebook; report can file the evidence in a proof case', async () => {
  const root = await mixedBuild();
  const r = await investigate({ path: root, maxSteps: 200 });
  const noted = await investigate({ id: r.id, action: 'note', statement: 'player.gd moves the player 200 px per second', step: 'S001', file: 'Tiny.pck!player.gd', locator: 'line 2' });
  assert.equal(noted.finding.kind, 'note');
  assert.equal(noted.finding.confidence, 'inferred');
  assert.equal(noted.finding.source.tool, 'agent');
  await rejectsWith(investigate({ id: r.id, action: 'note', statement: 'player.gd moves the player 200 px per second' }), 'INVALID_ARGUMENT', /already/);
  await rejectsWith(investigate({ id: r.id, action: 'note', statement: 'short' }), 'INVALID_ARGUMENT');
  await rejectsWith(investigate({ id: r.id, action: 'note', statement: 'a note about a step that does not exist', step: 'S999' }), 'INVALID_ARGUMENT');
  assert.match(await fs.readFile(r.dossier, 'utf8'), /## Notes added by agents\n\n- player\.gd moves the player/);

  const rep = await investigate({ id: r.id, action: 'report', case: true });
  assert.ok(rep.caseId);
  const state = JSON.parse(await fs.readFile(path.join(r.folder, 'investigation.json'), 'utf8'));
  assert.equal(rep.evidence, state.steps.filter(s => s.status === 'done').length);
  const shown = await callTool('re_case', { action: 'check', caseId: rep.caseId });
  assert.ok(JSON.stringify(shown).includes('E001') || shown.evidence !== 0);
  const again = await investigate({ id: r.id, action: 'report', case: true });
  assert.equal(again.caseId, rep.caseId, 'one proof case per investigation');
  assert.equal(again.evidence, undefined);
});

test('a changed target is noticed on resume; fresh:true starts again', async () => {
  const root = await mixedBuild();
  const first = await investigate({ path: root, maxSteps: 2 });
  await fs.writeFile(path.join(root, 'added.txt'), 'new file');
  const second = await investigate({ id: first.id, maxSteps: 1 });
  assert.match(second.warnings[0], /target changed/);
  const fresh = await investigate({ path: root, fresh: true, maxSteps: 1 });
  assert.equal(fresh.id, first.id);
  assert.equal(fresh.resumed, undefined);
  assert.equal(fresh.budget.stepsRun, 1);
  assert.equal(fresh.ran[0].step, 'S001');
  const listed = await investigate({ action: 'list' });
  assert.ok(listed.investigations.some(i => i.id === first.id && i.status === 'partial'));
});

test('honest errors: unknown ids, missing targets, bad arguments', async () => {
  await rejectsWith(investigate({}), 'INVALID_ARGUMENT', /path .* or id/);
  await rejectsWith(investigate({ id: 'no-such-investigation', action: 'status' }), 'UNKNOWN_INVESTIGATION');
  await rejectsWith(investigate({ id: '../escape', action: 'status' }), 'INVALID_ARGUMENT');
  await rejectsWith(investigate({ path: path.join(await tempDir('rp-investigate-none-'), 'missing') }), 'NOT_FOUND');
  await rejectsWith(investigate({ path: await tempDir('rp-investigate-nostart-'), action: 'findings' }), 'UNKNOWN_INVESTIGATION');
  await rejectsWith(investigate({ path: '.', nope: true }), 'INVALID_ARGUMENT', /Unknown argument/);
  await rejectsWith(investigate({ path: '.', goal: 'world-domination' }), 'INVALID_ARGUMENT');
  const r = await investigate({ path: await tree({ 'a.txt': 'hello' }) });
  await rejectsWith(investigate({ id: r.id, action: 'step' }), 'INVALID_ARGUMENT', /needs step/);
  await rejectsWith(investigate({ id: r.id, action: 'step', step: 'S777' }), 'INVALID_ARGUMENT', /No step/);
  // An empty-ish folder still gives an honest, complete answer.
  assert.equal(r.status, 'complete');
  assert.equal(r.stack.engines.length, 0);
});

test('maxSeconds stops between steps and the run can go on', async () => {
  const root = await mixedBuild();
  const { investigateTool } = await import('../src/investigate.mjs');
  // A slow tool door: every step takes 30 ms, the budget is one second out of a thousand.
  let calls = 0;
  const slow = { call: async (name, args) => { calls++; await new Promise(r => setTimeout(r, 30)); return callTool(name, args); } };
  const r = await investigateTool({ path: root, maxSteps: 200, maxSeconds: 0.02 }, slow);
  assert.equal(r.budget.stoppedBy, 'seconds');
  assert.equal(calls, 1, 'one step always runs, so a call makes progress');
  assert.equal(r.status, 'partial');
});
