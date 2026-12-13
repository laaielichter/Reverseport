import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { callTool, tools } from '../src/tools.mjs';
import { loadPlan } from '../src/plan.mjs';
import { encodePng } from '../src/texture.mjs';

const call = (op, args) => callTool('port_' + op, args);
const unity = fileURLToPath(new URL('./fixtures/unity-anim', import.meta.url));

async function setup(t, files = { 'math.py': 'def twice(x):\n    return x * 2\n' }) {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'rp-agent-'));
  const source = path.join(temp, 'source');
  const old = process.env.REVERSEPORT_HOME;
  process.env.REVERSEPORT_HOME = path.join(temp, 'home');
  t.after(async () => {
    if (old === undefined) delete process.env.REVERSEPORT_HOME;
    else process.env.REVERSEPORT_HOME = old;
    await fs.rm(temp, { recursive: true, force: true });
  });
  await fs.mkdir(source);
  for (const [file, text] of Object.entries(files)) await fs.writeFile(path.join(source, file), text);
  return { temp, source, to: 'javascript' };
}
async function project(t, files) {
  const { source, to } = await setup(t, files);
  const { planId } = await call('plan', { source, to });
  const plan = await loadPlan(planId);
  const u = plan.units[0];
  return { plan, args: { planId, unit: u.id }, file: path.join(plan.output, u.target) };
}

test('simulate and preview use the real planner without scaffolding', async t => {
  await setup(t);
  const options = { source: unity, to: 'godot' };
  const estimate = await call('simulate', options);
  assert.equal(estimate.units, 7);
  assert.equal(estimate.copies, 2);
  assert.equal(estimate.conversions, 5);
  assert.deepEqual((await call('autopilot', options)).simulation, estimate);
  await assert.rejects(fs.stat(process.env.REVERSEPORT_HOME), { code: 'ENOENT' });
  assert.equal(tools.find(t => t.name === 'port_checkpoint').annotations.destructiveHint, true);
});

test('memory survives reload and context prefers focused lines within budget without claiming', async t => {
  const { args } = await project(t, { 'move.py': '# comment\n'.repeat(100) + 'def twice(x):\n    return x * 2\n' });
  await call('memory', { ...args, kind: 'failure', text: 'Wrong axis' });
  const notes = await call('memory', { planId: args.planId, query: 'AXIS' });
  assert.equal(notes.total, 1);
  const r = await call('context', { ...args, focus: 'return', budget: 100 });
  assert.equal(r.memory[0].kind, 'failure');
  assert.ok(r.excerpts.some(e => e.line === 102 && e.text.includes('return')));
  assert.ok(r.excerpts.reduce((n, e) => n + e.text.length, 0) <= 100);
  assert.equal((await loadPlan(args.planId)).units[0].status, 'pending');
});

test('claims block conflicting unit, alias and cross-unit writes and serialize simultaneous claims', async t => {
  const { args, plan } = await project(t, { 'a.py': 'a = 1', 'b.py': 'b = 2' });
  const claim = agent => call('coordinate', { ...args, agent, action: 'claim' });
  const winners = (await Promise.allSettled([claim('alpha'), claim('beta')])).filter(x => x.status === 'fulfilled');
  assert.equal(winners.length, 1);
  const agent = winners[0].value.agent;
  await assert.rejects(call('write', { ...args, unit: plan.units[0].source, content: 'bad' }), /reserved/);
  await assert.rejects(call('write', { ...args, unit: 'u002', files: [{ path: './' + plan.units[0].target, content: 'bad' }] }), /reserved/);
  const other = await call('coordinate', { planId: args.planId, action: 'claim', agent: 'gamma' });
  assert.equal(other.unit, 'u002');
  await call('write', { ...args, agent, content: 'const a = 1;' });
  await call('coordinate', { ...args, agent, action: 'release' });
  await call('write', { ...args, content: 'const a = 2;' });
});

test('checkpoint restores output and status, preview is inert and undo restores newly created files', async t => {
  const { args, file } = await project(t);
  const { id } = await call('checkpoint', args);
  await call('write', { ...args, content: 'const x = 1;' });
  const restore = { ...args, id, action: 'restore' };
  assert.equal((await call('checkpoint', restore)).restored, false);
  assert.equal(await fs.readFile(file, 'utf8'), 'const x = 1;');
  const { undo } = await call('checkpoint', { ...restore, apply: true });
  await assert.rejects(fs.stat(file), { code: 'ENOENT' });
  assert.equal((await loadPlan(args.planId)).units[0].status, 'pending');
  await call('checkpoint', { ...restore, id: undo, apply: true });
  assert.equal(await fs.readFile(file, 'utf8'), 'const x = 1;');
  assert.equal((await loadPlan(args.planId)).units[0].status, 'done');
  await assert.rejects(call('checkpoint', { ...restore, id: '../' }), /checkpoint id/);
});

test('checkpoint refuses linked outputs', { skip: process.platform === 'win32' }, async t => {
  const { args, file, plan } = await project(t);
  await fs.symlink(path.join(plan.source, 'math.py'), file);
  await assert.rejects(call('checkpoint', args), /unlinked/);
});

test('repair tries candidates, rejects stale content and only compiles JS without evaluating', async t => {
  const { args, file } = await project(t);
  const content = 'throw Error("do not run"); function twice(x) { return x * ; }';
  await call('write', { ...args, content });
  const edits = { ...args, candidates: [{ before: 'x * ;', after: 'x * /;' }, { before: 'x * ;', after: 'x * 2;' }] };
  const r = await call('repair', edits);
  assert.equal(r.attempts.length, 2);
  assert.equal(r.valid, true);
  assert.equal(await fs.readFile(file, 'utf8'), content);
  await assert.rejects(call('repair', { ...edits, expectedHash: 'changed', apply: true }), /changed/);
  const applied = await call('repair', { ...edits, expectedHash: r.expectedHash, apply: true });
  assert.ok(applied.checkpoint.id);
  assert.match(await fs.readFile(file, 'utf8'), /x \* 2/);
  assert.equal((await loadPlan(args.planId)).units[0].status, 'partial');
});

test('learn checks real snippets and carries examples to another plan for the same pair', async t => {
  const { args, plan } = await project(t);
  const record = { ...args, action: 'record', before: 'def twice', after: 'function twice', evidence: 'twice(2) = 4' };
  await assert.rejects(call('learn', record), /completed/);
  await call('write', { ...args, content: 'function twice(x) { return x * 2; }' });
  await assert.rejects(call('learn', { ...record, after: 'absent' }), /snippets/);
  const saved = await call('learn', record);
  const { planId } = await call('plan', { source: plan.source, to: plan.to });
  const c = await call('context', { planId, unit: args.unit });
  assert.equal(c.examples[0].targetHash, saved.targetHash);
});

test('generated replay pins the baseline, checks exact discrete values and rejects truncated recordings', async t => {
  const { temp } = await setup(t);
  const baseline = path.join(temp, 'base.json'), candidate = path.join(temp, 'port.json');
  const save = (f, values) => fs.writeFile(f, JSON.stringify({ ticks: values.map(hp => ({ hp })) }));
  await save(baseline, [1, 2, 1]);
  const spec = await call('testgen', { baseline, tolerance: 2 });
  assert.equal(spec.rules[0].mode, 'step');
  const run = () => call('testgen', { ...spec.replay.arguments, candidate });
  await save(candidate, [1, 2, 1]);
  assert.equal((await run()).passed, true);
  await save(candidate, [1, 1, 1]);
  assert.equal((await run()).passed, false);
  await save(candidate, [1, 2]);
  assert.equal((await run()).fullDuration, false);
  await save(baseline, [2, 2]);
  await assert.rejects(run(), /Baseline changed/);
});

test('visual reports exact localized changes, threshold, dimension mismatch and bad CRC', async t => {
  const { temp } = await setup(t);
  const a = path.join(temp, 'a.png'), b = path.join(temp, 'b.png');
  const raw = Buffer.alloc(70 * 2 * 4, 255);
  await fs.writeFile(a, encodePng(raw, 70, 2));
  raw[4 * 137] = 245;
  await fs.writeFile(b, encodePng(raw, 70, 2));
  const diff = await call('visual', { a, b });
  assert.deepEqual(diff.bounds, { left: 67, right: 67, top: 1, bottom: 1 });
  assert.equal(diff.hotspots[0].x, 64);
  assert.equal(diff.passed, false);
  assert.equal((await call('visual', { a, b, tolerance: 10 })).passed, true);
  const small = encodePng(raw, 2, 2);
  await fs.writeFile(b, small);
  assert.equal((await call('visual', { a, b })).reason, 'dimensions differ');
  small[30] ^= 1;
  await fs.writeFile(b, small);
  await assert.rejects(call('visual', { a, b }), /PNG/);
});

test('autopilot resumes from a step limit and surfaces unresolved animation and scene markers', async t => {
  await setup(t);
  const first = await call('autopilot', { source: unity, to: 'godot', apply: true, limit: 1 });
  assert.equal(first.stop, 'step limit');
  assert.ok(first.steps[0].checkpoint);
  const next = await call('autopilot', { planId: first.planId, apply: true });
  assert.equal(next.steps.length, 6);
  assert.equal(next.remaining, 0);
  assert.equal(next.passed, false);
  assert.ok(next.verification.markers >= 3);
});

test('autopilot handles manual work and syntax repair without marking partial code complete', async t => {
  const { args } = await project(t);
  const settings = { planId: args.planId, apply: true, autoRepair: true };
  assert.equal((await call('autopilot', settings)).nextCall.tool, 'port_context');
  await call('write', { ...args, content: 'function twice(x) { return x*2;' });
  const result = await call('autopilot', settings);
  assert.equal(result.stop, 'repair needs review');
  assert.equal(result.repair.valid, true);
  assert.equal(result.passed, false);
});

test('C# fixes require a matching build diagnostic and an explicit preview hash', async t => {
  const { source } = await setup(t);
  const { planId } = await call('plan', { source, to: 'csharp' });
  const unit = (await loadPlan(planId)).units[0];
  const args = { planId, unit: unit.id, diagnostic: unit.target + '(2,11): error CS1002: ; expected' };
  await call('write', { planId, unit: unit.id, content: 'class Math {\nint x = 1 \n}' });
  const preview = await call('repair', args);
  assert.equal(preview.valid, null);
  assert.ok(preview.proposal.after.endsWith(';'));
  await assert.rejects(call('repair', { ...args, apply: true }), /expectedHash/);
  const applied = await call('repair', { ...args, expectedHash: preview.expectedHash, apply: true });
  assert.equal(applied.applied, true);
  assert.equal(applied.valid, null);
});

test('agent autopilot leaves reserved work alone and stops for GDScript draft review', async t => {
  await setup(t);
  const source = fileURLToPath(new URL('./fixtures/godot-mini', import.meta.url));
  const { planId } = await call('plan', { source, to: 'unity' });
  const claim = await call('coordinate', { planId, agent: 'a', action: 'claim' });
  const r = await call('autopilot', { planId, apply: true, agent: 'b' });
  assert.ok(!r.steps.some(s => s.unit === claim.unit));
  await call('coordinate', { planId, agent: 'a', action: 'release', unit: claim.unit });
  const resumed = await call('autopilot', { planId, apply: true });
  assert.ok([...r.steps, ...resumed.steps].some(s => s.tool === 'port_draft'));
  assert.equal(resumed.passed, false);
});
