import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { callTool } from '../src/tools.mjs';

async function temp(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rp-assist-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

async function pair(t, left, right, options = {}, rates = [60, 60]) {
  const dir = await temp(t);
  const [a, b] = await Promise.all([left, right].map(async (ticks, i) => {
    const file = path.join(dir, i + '.json');
    await fs.writeFile(file, JSON.stringify({ ticks, tickRate: rates[i] }));
    return file;
  }));
  return callTool('port_trace', { action: 'compare', a, b, ...options });
}

test('discrete resampling and per-field tolerance do not loosen other fields', async t => {
  const rows = states => states.map(state => ({ state, x: 1 }));
  const a = rows([0, 0, 1, 1]), b = rows([0, 0, 1, 1, 1, 1]);
  b[0].x += 0.1;
  assert.deepEqual((await pair(t, a, b, {}, [2, 3])).failing, ['state', 'x']);
  const rules = [{ property: 'state', mode: 'step' }, { property: 'x', tolerance: 0.2 }];
  assert.equal((await pair(t, a, b, { rules }, [2, 3])).passed, true);
  await assert.rejects(pair(t, a, b, { rules: [...rules, rules[0]] }), /duplicate/);
});

test('windows include recovery, peak and final sample, with a bounded preview', async t => {
  const diff = values => pair(t, values.map(() => ({ x: 0 })), values.map(x => ({ x })));
  const x = (await diff([1, 3, 0, 2])).properties.x;
  assert.deepEqual(x.windows, [{ start: 0, end: 1, peak: 1, error: 3 }, { start: 3, end: 3, peak: 3, error: 2 }]);
  const many = (await diff(Array.from({ length: 25 }, (_, i) => i % 2))).properties.x;
  assert.equal(many.windows.length, 10);
  assert.equal(many.windowCount, 12);
});

test('lag estimates are directional and cannot override a failure or invent a unique offset', async t => {
  const rows = values => values.map(x => ({ x: [x, 0], constant: 4 }));
  const a = rows([0, 1, 4, 2, 0, 0]), b = rows([0, 0, 1, 4, 2, 0]);
  const r = await pair(t, a, b, { maxLag: 1 });
  assert.equal(r.passed, false);
  assert.equal(r.properties.x.lag.ticks, 1);
  assert.equal(r.properties.x.lag.best, 0);
  assert.equal(r.properties.constant.lag.reason, 'ambiguous shift');
  assert.equal((await pair(t, b, a, { maxLag: 1 })).properties.x.lag.ticks, -1);
  assert.equal((await pair(t, b, a, { maxLag: 2 })).properties.x.lag.reason, 'insufficient overlap');
});

test('missing, malformed and late fields cannot silently pass', async t => {
  const a = [{ x: [1, 0] }, { x: null, late: 2 }];
  const b = [{ x: [1] }, { x: 0 }];
  const r = await pair(t, a, b, { rules: [{ property: 'absent' }], maxLag: 1 });
  assert.deepEqual(r.failing, ['absent', 'x', 'late']);
  assert.equal(r.properties.x.missing, 2);
  assert.equal(r.properties.x.lag.reason, 'incomplete coverage');
  await assert.rejects(pair(t, [], b));
  await assert.rejects(pair(t, a, b, {}, [0, 60]));
  await assert.rejects(pair(t, [{ t: 3, x: 1 }], b));
});

test('agent views follow the plan graph, page and leave existing work untouched', async t => {
  const dir = await temp(t);
  const old = process.env.REVERSEPORT_HOME;
  process.env.REVERSEPORT_HOME = dir;
  t.after(() => { if (old === undefined) delete process.env.REVERSEPORT_HOME; else process.env.REVERSEPORT_HOME = old; });
  const planId = 'demo', folder = path.join(dir, 'ports', planId);
  await fs.mkdir(folder, { recursive: true });
  const unit = (id, dependsOn, status = 'pending', kind = 'script') =>
    ({ id, dependsOn, status, kind, source: id + '.gd', target: id + '.cs', action: kind === 'asset' ? 'copy' : 'translate' });
  const units = [unit('level', ['player', 'art']), unit('player', ['art', 'art']), unit('art', [], 'pending', 'asset'),
    unit('other', []), unit('busy', [], 'in_progress'), unit('old', ['level'], 'done'), unit('a', ['b']), unit('b', ['a'])];
  const file = path.join(folder, 'plan.json');
  const data = JSON.stringify({ id: planId, units });
  await fs.writeFile(file, data);
  const view = (view, options) => callTool('port_status', { planId, view, ...options });
  const route = await view('route', { unit: 'level.gd' });
  assert.deepEqual(route.items.map(i => i.unit), ['art', 'player', 'level']);
  assert.deepEqual(route.items[0].nextCall, { tool: 'port_write', arguments: { planId, unit: 'art', copy: true } });
  assert.equal(route.items[1].nextCall, undefined);
  const ready = await view('ready', { limit: 1 });
  assert.equal(ready.total, 2);
  assert.equal(ready.inProgress, 1);
  const page = await callTool(ready.nextPage.tool, ready.nextPage.arguments);
  assert.equal(page.items[0].nextCall.arguments.unit, 'other');
  const impact = await view('impact', { unit: 'art.cs' });
  assert.equal(impact.completedToRecheck, 1);
  assert.equal(impact.total, 3);
  assert.equal(impact.items[2].via, 'level');
  assert.equal((await view('route', { unit: 'a' })).stalled, 2);
  assert.equal((await view('impact', { unit: 'b' })).total, 1);
  await assert.rejects(view('route'));
  await assert.rejects(view('ready', { unit: 'a' }));
  assert.equal(await fs.readFile(file, 'utf8'), data);
  assert.deepEqual(await fs.readdir(folder), ['plan.json']);
});

test('strict coverage cannot pass a missed transient, an unmatched tail or a snapshot', async t => {
  const pulse = [{ x: 0 }, { x: 8 }, { x: 0 }], flat = [{ x: 0 }, { x: 0 }];
  const rates = [60, 30];
  assert.equal((await pair(t, pulse, flat, {}, rates)).passed, true);
  const strict = { strict: true };
  const skipped = await pair(t, pulse, flat, strict, rates);
  assert.equal(skipped.coverage.fullDuration, true);
  assert.deepEqual(skipped.coverage.blockers, ['RATE_MISMATCH', 'LENGTH_MISMATCH']);
  assert.equal(skipped.passed, false);
  assert.equal(skipped.firstFailure, null);
  const short = await pair(t, pulse, pulse.slice(0, 2), strict);
  assert.equal(short.passed, false);
  assert.deepEqual(short.coverage.blockers, ['LENGTH_MISMATCH']);
  assert.equal((await pair(t, flat, flat, strict, rates)).passed, false);
  assert.equal((await pair(t, [pulse[0]], [pulse[0]], strict)).passed, false);
  assert.equal((await pair(t, pulse, pulse, strict)).passed, true);
  await assert.rejects(pair(t, flat, flat, { strict: 'maybe' }), /true or false/);
});

test('first failure includes earlier gaps across properties and never passes missing data', async t => {
  const a = [{ x: 0, hp: 2 }, { x: 1, hp: 1 }];
  const r = await pair(t, a, [{ x: 0 }, { x: 2, hp: 1 }], { strict: true });
  assert.equal(r.passed, false);
  assert.deepEqual(r.firstFailure, { property: 'hp', tick: 0, seconds: 0, reason: 'MISSING_OR_INCOMPATIBLE' });
});

test('strict replay requires declared rates and preserves the gate in the pinned request', async t => {
  const dir = await temp(t);
  const baseline = path.join(dir, 'base.json'), candidate = path.join(dir, 'candidate.json');
  const ticks = [{ hp: 1 }, { hp: 2 }];
  await fs.writeFile(candidate, JSON.stringify({ ticks }));
  await fs.writeFile(baseline, JSON.stringify({ tickRate: 60, ticks }));
  const r = await callTool('port_testgen', { baseline, strict: true });
  assert.equal(r.replay.arguments.strict, true);
  const result = await callTool('port_testgen', { ...r.replay.arguments, candidate });
  assert.equal(result.passed, false);
  assert.deepEqual(result.report.coverage.blockers, ['UNDECLARED_RATE']);
  await assert.rejects(callTool('port_testgen', { baseline: candidate, strict: true }), /tickRate/);
});
