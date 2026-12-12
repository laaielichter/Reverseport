import path from 'node:path';
import { Script } from 'node:vm';
import { loadPlan, findUnit, canDraft, simulate, portWrite, portScene, portDraft, portVerify } from './plan.mjs';
import { claims, checkpoint, outputPath, hash, reject } from './port-state.mjs';
import { readText, testgen } from './port-guidance.mjs';
import { visual } from './visual.mjs';

const syntax = new Set(['.json', '.js', '.cjs']);
function check(text, ext) {
  try {
    if (ext === '.json') JSON.parse(text);
    else new Script(text, { filename: 'target.js' }); // compile only, no evaluation
    return null;
  } catch (e) { return e.message.slice(0, 400); }
}

export async function repair({ planId, unit, diagnostic, candidates = [], apply = false, maxRepairAttempts = 3, expectedHash }) {
  const plan = await loadPlan(planId), u = findUnit(plan, unit);
  if (!u.written?.includes(u.target)) reject('Repair needs an existing ported target.');
  const file = await outputPath(plan, u.target);
  const original = await readText(file);
  const digest = hash(original), ext = path.extname(file).toLowerCase();
  if (expectedHash && expectedHash !== digest) reject('Target changed. Refresh the repair preview.');
  const local = syntax.has(ext);
  const problem = local ? check(original, ext) : diagnostic;
  const report = { planId, unit: u.id, target: u.target, expectedHash: digest, applied: false,
    checker: local ? ext === '.json' ? 'JSON.parse' : 'JS script syntax' : 'external build required',
    problem, attempts: [] };
  if (!problem) return { ...report, valid: local ? true : null };
  const options = [...candidates];
  if (ext === '.json') {
    // Match quoted strings as tokens, so commas inside strings are never stripped.
    const fixed = original.replace(/"(?:[^"\\]|\\.)*"|,(?=\s*[}\]])/g, token => token === ',' ? '' : token);
    if (fixed !== original) options.push({ before: original, after: fixed, reason: 'Remove trailing JSON commas' });
  }
  if (local && /unexpected end|end of json|expected .*after/i.test(problem)) {
    for (const closer of ['}', ']', ')']) options.push({ before: original, after: original + closer, reason: 'Append ' + closer });
  }
  const cs = diagnostic?.match(/\((\d+),\s*(\d+)\)\s*:\s*error CS1002\b/i);
  if (ext === '.cs' && cs && diagnostic.slice(0, cs.index).replaceAll('\\', '/').endsWith(path.basename(file))) {
    const line = original.split(/\r?\n/)[Number(cs[1]) - 1];
    if (line && Number(cs[2]) === line.length + 1 && !line.includes('//'))
      options.push({ before: line, after: line + ';', reason: 'CS1002 missing semicolon' });
  }
  for (const option of options.slice(0, maxRepairAttempts)) {
    const { before, after, reason = 'Caller patch' } = option;
    const i = original.indexOf(before);
    if (!before || i < 0 || original.indexOf(before, i + 1) >= 0 || before === after) {
      report.attempts.push({ reason, error: 'Expected one unique, changed match' });
      continue;
    }
    const proposed = original.slice(0, i) + after + original.slice(i + before.length);
    const error = local ? check(proposed, ext) : null;
    report.attempts.push({ reason, error });
    if (error) continue;
    report.proposal = { reason, offset: i, before: before.slice(0, 400), after: after.slice(0, 400), hash: hash(proposed) };
    report.valid = local ? true : null;
    if (apply) {
      if (!local && !expectedHash) reject('External builds require expectedHash from a preview.');
      report.checkpoint = await checkpoint({ planId, unit });
      await portWrite({ planId, unit, content: proposed, status: 'partial', notes: 'Review repair and rerun target build.' });
      report.applied = true;
      if (local) report.valid = check(await readText(file), ext) === null;
    }
    return report;
  }
  return { ...report, valid: local ? false : null, next: 'Supply candidate replacements or review the target manually.' };
}

function operation(plan, u) {
  if (u.action === 'copy') return 'port_write';
  if (u.action === 'convert-scene') return 'port_scene';
  if (canDraft(plan, u)) return 'port_draft';
  return 'port_context';
}

export async function autopilot({ source, to, planId, agent, apply = false, limit = 10, autoRepair = false,
  maxRepairAttempts = 3, trace, screenshots }) {
  if (planId && (source || to)) reject('Resume with planId alone or start with source and to.');
  if (!planId) {
    if (!source || !to) reject('Give planId or source and to.');
    if (apply) reject('Create a plan through the workflow dispatcher first.');
    return { applied: false, simulation: await simulate({ source, to }) };
  }
  const plan = await loadPlan(planId);
  if (!plan.units.length) return { planId, passed: false, stop: 'no supported files' };
  const reserved = new Set(claims(plan).filter(c => c.agent !== agent).map(c => c.unit));
  const finished = new Set(plan.units.filter(u => ['skipped', 'done'].includes(u.status)).map(u => u.id));
  const steps = [];
  const result = { planId, applied: apply, steps, reserved: [...reserved], passed: false };
  for (let i = 0; i < limit; i++) {
    const available = plan.units.filter(u => !reserved.has(u.id) && !finished.has(u.id) &&
      u.status === 'pending' && u.dependsOn.every(id => id === u.id || finished.has(id)));
    const u = available.find(x => operation(plan, x) !== 'port_context');
    if (!u) break;
    const tool = operation(plan, u);
    const args = { planId, unit: u.id };
    const step = { unit: u.id, tool, target: u.target };
    steps.push(step);
    if (apply) {
      try {
        step.checkpoint = (await checkpoint(args)).id;
        const write = tool === 'port_write' ? await portWrite({ ...args, copy: true })
          : tool === 'port_scene' ? await portScene(args) : await portDraft(args);
        step.notes = write.notes;
        step.todo = write.todo;
        if (write.todo?.length) return { ...result, stop: 'conversion needs review', unit: u.id };
      } catch (e) {
        return { ...result, stop: 'conversion failed', error: e.message, unit: u.id,
          recovery: step.checkpoint && { tool: 'port_checkpoint', arguments: { ...args, id: step.checkpoint, action: 'restore' } } };
      }
    }
    if (tool === 'port_draft') { u.status = 'partial'; continue; }
    finished.add(u.id);
  }
  const open = plan.units.filter(u => !finished.has(u.id));
  result.remaining = open.length;
  if (!apply) return { ...result, stop: 'preview' };
  const report = await portVerify({ planId });
  result.verification = { passed: report.passed, markers: report.portMarkers, errors: report.errors.slice(0, 10), warnings: report.warnings.slice(0, 10) };
  const current = await loadPlan(planId);
  result.compilation = { checked: 0, unchecked: 0, scope: 'JSON and JavaScript script syntax only' };
  for (const u of current.units) {
    if (u.kind === 'asset' || u.status === 'skipped') continue;
    if (!u.written?.includes(u.target) || !syntax.has(path.extname(u.target)) || reserved.has(u.id) ||
        report.errors.some(e => e.unit === u.id)) {
      result.compilation.unchecked++;
      continue;
    }
    const check = await repair({ planId, unit: u.id, apply: autoRepair, maxRepairAttempts });
    result.compilation.checked++;
    if (check.problem) return { ...result, stop: check.applied ? 'repair needs review' : 'syntax error', repair: check };
  }
  if (open.length) {
    const next = open.find(u => !reserved.has(u.id) && u.dependsOn.every(id => id === u.id || finished.has(id)));
    const resume = next?.status === 'pending' && operation(plan, next) !== 'port_context';
    return { ...result, stop: !next ? 'dependencies or reservations' : resume ? 'step limit' : 'manual review',
      nextCall: resume ? { tool: 'port_autopilot', arguments: { planId, agent, apply, limit, autoRepair, maxRepairAttempts, trace, screenshots } }
        : next ? { tool: 'port_context', arguments: { planId, unit: next.id } } : { tool: 'port_status', arguments: { planId, view: 'ready' } } };
  }
  if (trace) result.behavior = await testgen(trace);
  if (screenshots) result.visual = await visual(screenshots);
  const skipped = current.units.filter(u => u.status === 'skipped').length;
  result.skipped = skipped;
  result.passed = !skipped && report.passed && !report.portMarkers && (!trace || result.behavior.passed) && (!screenshots || result.visual.passed);
  result.stop = result.passed ? 'requested checks passed, engine build still required' : 'verification needs review';
  return result;
}
