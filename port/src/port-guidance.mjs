import fs from 'node:fs/promises';
import path from 'node:path';
import { workspaceRoot, safeJoin } from './workspace.mjs';
import { isText, writeJson, requireFile } from './util.mjs';
import { extractSymbols, languageOf } from './symbols.mjs';
import { apiHits } from './knowledge.mjs';
import { loadPlan, findUnit, portVerify } from './plan.mjs';
import { readTrace, compareSamples, traceHarness } from './trace.mjs';
import { hash, reject, outputPath } from './port-state.mjs';

export async function readText(file, max = 1024 ** 2) {
  const { abs, size } = await requireFile(file);
  if (size > max) reject('File too large for this operation: ' + abs);
  const bytes = await fs.readFile(abs);
  if (!isText(bytes)) reject('Expected text: ' + abs);
  return bytes.toString('utf8');
}

const mappingDir = plan => path.join(workspaceRoot(), 'learned', hash(JSON.stringify([plan.from, plan.to])));
async function matches(plan, source) {
  const dir = mappingDir(plan);
  const names = await fs.readdir(dir).catch(e => { if (e.code === 'ENOENT') return []; throw e; });
  const result = [];
  for (const name of names.sort()) {
    if (!/^[a-f0-9]{64}\.json$/.test(name)) continue;
    const example = JSON.parse(await readText(path.join(dir, name), 32768));
    if (hash(JSON.stringify(example)) + '.json' !== name) reject('Invalid learned example: ' + name);
    if (!source || source.includes(example.before)) result.push(example);
    if (result.length === 10) break;
  }
  return result;
}

export async function learn({ planId, unit, action = 'search', before, after, evidence }) {
  const plan = await loadPlan(planId);
  const u = unit && findUnit(plan, unit);
  const source = u ? await readText(safeJoin(plan.source, u.source)) : null;
  if (action === 'search') return { examples: await matches(plan, source), scope: [plan.from, plan.to] };
  if (!u || u.status !== 'done' || !u.written?.includes(u.target)) reject('Choose a completed unit with a written target.');
  if (![before, after, evidence].every(s => s?.trim() && s.length <= 1000)) reject('Give before, after and test evidence (1–1000 characters each).');
  const target = await readText(await outputPath(plan, u.target));
  if (!source.includes(before) || !target.includes(after)) reject('Both snippets must occur in their respective files.');
  const report = await portVerify({ planId });
  if (!report.passed || report.portMarkers) reject('Resolve verification issues and markers before learning.');
  const record = { from: plan.from, to: plan.to, before, after, planId, unit: u.id,
    sourceHash: hash(source), targetHash: hash(target), userEvidence: evidence, validation: 'static port_verify only' };
  const id = hash(JSON.stringify(record));
  await writeJson(path.join(mappingDir(plan), id + '.json'), record);
  return { id, ...record };
}

export async function context({ planId, unit, focus, budget = 3000 }) {
  const plan = await loadPlan(planId), u = findUnit(plan, unit);
  const ids = new Set(u.dependsOn);
  const result = { planId, unit: u.id, source: u.source, target: u.target, status: u.status, action: u.action,
    dependencies: plan.units.filter(x => ids.has(x.id)).slice(0, 12).map(x => ({
      unit: x.id, target: x.target, status: x.status, functions: x.targetSymbols?.functions?.slice(0, 8) })),
    dependencyCount: ids.size, memory: (plan.memory ?? []).filter(m => !m.unit || m.unit === u.id).slice(-3)
      .map(m => ({ kind: m.kind, text: m.text.slice(0, 300) })),
    nextCall: { tool: 'port_unit', arguments: { planId, unit: u.id } } };
  if (u.kind === 'asset' || u.size > 1024 ** 2) return { ...result, omitted: 'Asset or source exceeds 1 MiB.' };
  const text = await readText(safeJoin(plan.source, u.source));
  const lines = text.split('\n'), symbols = extractSymbols(text, languageOf(u.source));
  const hits = apiHits(text, plan.from, plan.to);
  const chosen = new Map();
  let chars = 0;
  function take(i) {
    if (i < 0 || i >= lines.length || chosen.has(i) || chars >= budget) return;
    const part = lines[i].slice(0, budget - chars);
    chosen.set(i, { line: i + 1, text: part, truncated: part.length < lines[i].length });
    chars += part.length + 1;
  }
  if (focus) for (let i = 0; i < lines.length && chars < budget; i++) {
    if (lines[i].includes(focus)) for (const offset of [0, -1, 1, 2]) take(i + offset);
  }
  for (const sym of [...symbols.classes, ...symbols.functions]) take(sym.line - 1);
  for (const hit of hits) for (const line of hit.lines) take(line - 1);
  for (let i = 0; i < lines.length && chars < budget; i++) take(i);
  return { ...result, sourceChars: text.length, sourceLines: lines.length, sourceHash: hash(text),
    excerpts: [...chosen.values()].sort((a, b) => a.line - b.line), apiHints: hits.slice(0, 8),
    examples: (await matches(plan, text)).slice(0, 3) };
}

// Generate a pinned, executable regression specification from a baseline and optional source.
export async function testgen({ baseline, candidate, strict = false, tolerance = 0.01, planId, unit, expectedHash }) {
  const props = new Set();
  const original = await readTrace(baseline, props);
  const { file, ticks, digest } = original;
  if (expectedHash && expectedHash !== digest) reject('Baseline changed. Review it before regenerating the test.');
  const self = compareSamples(original, original, props, { tolerance, strict });
  if (strict && self.coverage.blockers.length) reject('Strict replay needs an explicit baseline tickRate and at least two ticks.');
  if (!self.passed) reject('Baseline has missing or incompatible values.');
  const keys = [...props];
  const rules = keys.map(property => {
    const discrete = /^(hp|health|score|state|lives|grounded|is_.+|count|ammo)$/i.test(property) &&
      ticks.every(row => Number.isInteger(row[property]));
    return { property, tolerance: discrete ? 0 : tolerance, mode: discrete ? 'step' : 'linear' };
  });
  const result = { baseline: file, expectedHash: digest, rules, ticks: ticks.length, rate: self.sampleRate,
    replay: { tool: 'port_testgen', arguments: { ...(strict ? { strict } : {}), baseline: file, expectedHash: digest, tolerance, candidate: candidate ?? '<candidate.json>' } } };
  if (planId || unit) {
    const plan = await loadPlan(planId), u = findUnit(plan, unit);
    const source = await readText(safeJoin(plan.source, u.source));
    const functions = extractSymbols(source, languageOf(u.source)).functions;
    result.source = { unit: u.id, functions: functions.slice(0, 40).map(f => f.name), hash: hash(source) };
    if (['unity', 'threejs', 'godot', 'unreal'].includes(plan.to) && keys.every(k => /^[a-zA-Z_]\w*$/.test(k))) {
      result.logger = traceHarness({ engine: plan.to, properties: keys, ticks: Math.max(10, ticks.length) });
    }
  }
  if (candidate) {
    const report = compareSamples(original, await readTrace(candidate, props), props, { rules, tolerance, strict });
    const { fullDuration } = report.coverage;
    result.passed = report.passed && fullDuration;
    result.fullDuration = fullDuration;
    result.report = report;
  }
  return result;
}
