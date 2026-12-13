import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { RPError, writeJson } from './util.mjs';
import { safeJoin, workspaceRoot, isInside } from './workspace.mjs';
import { planPort, loadPlan, findUnit, savePlan, nextUnit, portStatus } from './plan.mjs';

export const hash = bytes => createHash('sha256').update(bytes).digest('hex');
export const reject = message => { throw new RPError('INVALID_ARGUMENT', message); };
const home = id => safeJoin(path.join(workspaceRoot(), 'ports'), id);
const mutators = new Set(['port_write', 'port_scene', 'port_unit', 'port_draft', 'port_copy_assets',
  'port_verify', 'port_status', 'port_memory', 'port_checkpoint', 'port_coordinate', 'port_autopilot', 'port_repair', 'port_learn']);
export const claims = plan => (plan.claims ?? []).filter(c => c.until > Date.now());
const paths = u => [...new Set([u.target, ...(u.extraTargets ?? []), ...(u.written ?? [])])];
const canonical = (plan, rel) => safeJoin(plan.output, rel).normalize('NFC').toLowerCase();

// All CLI, HTTP and MCP writers share this admission boundary. Direct calls inside autopilot
// already hold the same lock. Never steal an existing lock on a timer.
const writers = new Map();
export async function dispatchPlan(name, args, handler) {
  const { planId } = args;
  if (name === 'port_autopilot' && !planId && args.apply && args.source && args.to) {
    const { source, to, ...options } = args;
    const created = await planPort({ source, to });
    return dispatchPlan(name, { ...options, planId: created.planId }, handler);
  }
  if (!planId || !mutators.has(name) || (name === 'port_status' && args.view)) return handler(args);
  const previous = writers.get(planId) ?? Promise.resolve();
  const task = previous.catch(() => {}).then(() => withLock(name, args, handler));
  writers.set(planId, task);
  try { return await task; }
  finally { if (writers.get(planId) === task) writers.delete(planId); }
}

async function withLock(name, args, handler) {
  const { planId, agent, unit } = args;
  if (!/^[a-z0-9-]{3,80}$/.test(planId)) reject('Invalid planId.');
  const lock = path.join(home(planId), 'writer.lock');
  try { await fs.mkdir(lock); }
  catch (e) {
    if (e.code === 'ENOENT') throw new RPError('UNKNOWN_PLAN', 'No port plan ' + planId);
    if (e.code !== 'EEXIST') throw e;
    throw new RPError('PLAN_BUSY', 'Retry after the current writer finishes. Lock: ' + lock);
  }
  try {
    const plan = await loadPlan(planId);
    if (plan.id !== planId) reject('Stored plan identity mismatch.');
    if (plan.recovered && !['port_status', 'port_verify'].includes(name)) reject('Recover the plan with port_status before edits.');
    const others = claims(plan).filter(c => c.agent !== agent);
    if (others.length && ['port_write', 'port_unit', 'port_draft', 'port_scene', 'port_copy_assets', 'port_checkpoint', 'port_repair'].includes(name)) {
      const current = unit ? findUnit(plan, unit) : name === 'port_unit' ? nextUnit(plan) : null;
      if (!current || args.all || name === 'port_copy_assets') reject('Active claims: specify a single unreserved unit.');
      const targets = new Set([...paths(current), ...(args.files ?? []).map(f => f.path ?? current.target)].map(r => canonical(plan, r)));
      for (const c of others) {
        if (c.unit === current.id || paths(findUnit(plan, c.unit)).some(r => targets.has(canonical(plan, r))))
          reject('Unit or output reserved by ' + c.agent + ': ' + c.unit);
      }
    }
    return await handler(args);
  } finally { await fs.rmdir(lock); }
}

export async function coordinate({ planId, action = 'list', agent, unit, minutes = 30 }) {
  const plan = await loadPlan(planId);
  plan.claims = claims(plan);
  if (action === 'list') return { planId, claims: plan.claims };
  if (!agent?.trim() || agent.length > 100) reject('Give a distinct agent name (1–100 characters).');
  if (action === 'claim' && !unit) {
    let args = { planId, view: 'ready', limit: 50 };
    while (args && !unit) {
      const page = await portStatus(args);
      unit = page.items.find(i => !plan.claims.some(c => c.unit === i.unit))?.unit;
      args = page.nextPage?.arguments;
    }
    if (!unit) return { planId, claimed: false, reason: 'No unreserved ready tasks.' };
  }
  if (!unit) reject('Give unit to release.');
  const u = findUnit(plan, unit);
  const old = plan.claims.find(c => c.unit === u.id);
  if (old && old.agent !== agent) reject('Reserved by ' + old.agent);
  plan.claims = plan.claims.filter(c => c !== old);
  if (action === 'claim') {
    const used = new Set(plan.claims.flatMap(c => paths(findUnit(plan, c.unit)).map(r => canonical(plan, r))));
    if (paths(u).some(r => used.has(canonical(plan, r)))) reject('Another claim covers this output.');
    plan.claims.push({ unit: u.id, agent, until: Date.now() + minutes * 60000 });
  }
  await savePlan(plan);
  return { planId, unit: u.id, agent, claimed: action === 'claim', until: plan.claims.find(c => c.unit === u.id)?.until };
}

export async function memory({ planId, unit, kind, text, query = '', limit = 10 }) {
  const plan = await loadPlan(planId);
  const id = unit && findUnit(plan, unit).id;
  plan.memory ??= [];
  if (text !== undefined) {
    if (!text.trim() || text.length > 4000) reject('Give 1–4000 characters.');
    plan.memory.push({ at: new Date().toISOString(), unit: id, kind: kind ?? 'decision', text });
    await savePlan(plan);
  }
  const matches = plan.memory.filter(m => (!id || m.unit === id) && (!kind || m.kind === kind) &&
    m.text.toLowerCase().includes(query.toLowerCase()));
  return { planId, total: matches.length, entries: matches.slice(-limit).reverse() };
}

export async function outputPath(plan, rel) {
  const target = safeJoin(plan.output, rel);
  const root = await fs.realpath(plan.output);
  const source = await fs.realpath(plan.source);
  if (isInside(root, source) || isInside(source, root)) reject('Output overlaps source.');
  if ((await fs.readFile(path.join(root, '.reverseport-port'), 'utf8')).trim() !== plan.id)
    reject('Output belongs to a different plan.');
  const parts = path.relative(plan.output, target).split(path.sep);
  if (['.reverseport-port', 'port-plan.md'].includes(parts[0].toLowerCase())) reject('Reserved output.');
  let here = plan.output;
  for (const part of ['', ...parts]) {
    here = path.join(here, part);
    const stat = await fs.lstat(here).catch(e => { if (e.code !== 'ENOENT') throw e; });
    if (!stat) break;
    if (stat.isSymbolicLink() || (here === target && (!stat.isFile() || stat.nlink !== 1))) reject('Expected regular unlinked output: ' + rel);
  }
  return target;
}

async function snapshot(plan, u, extra = []) {
  const files = [];
  let size = 0;
  const names = new Set([...paths(u), ...extra]);
  const destinations = new Set([...names].map(rel => canonical(plan, rel)));
  if (plan.units.some(x => x !== u && paths(x).some(rel => destinations.has(canonical(plan, rel)))))
    reject('Shared output needs manual reconciliation.');
  if (names.size > 128) reject('Checkpoint covers at most 128 files.');
  for (const rel of names) {
    const dest = await outputPath(plan, rel);
    const stat = await fs.stat(dest).catch(e => { if (e.code !== 'ENOENT') throw e; });
    size += stat?.size ?? 0;
    if (size > 32 * 1024 ** 2) reject('Unit exceeds 32 MiB checkpoint limit.');
    const data = stat ? await fs.readFile(dest) : null;
    files.push({ rel, data: data?.toString('base64') ?? null });
  }
  const record = { at: new Date().toISOString(), planId: plan.id, unit: u, files };
  const id = hash(JSON.stringify(record));
  await writeJson(path.join(home(plan.id), 'snapshots', id + '.json'), record);
  return { id, unit: u.id, size, paths: files.map(f => f.rel) };
}

async function install(plan, record) {
  for (const { rel, data } of record.files) {
    const dest = await outputPath(plan, rel);
    if (data === null) await fs.rm(dest, { force: true });
    else {
      await fs.mkdir(path.dirname(dest), { recursive: true });
      const tmp = dest + '.' + randomUUID();
      try {
        await fs.writeFile(tmp, Buffer.from(data, 'base64'), { flag: 'wx' });
        await fs.rename(tmp, dest);
      } finally { await fs.rm(tmp, { force: true }); }
    }
  }
  plan.units[plan.units.findIndex(u => u.id === record.unit.id)] = record.unit;
  delete plan.lastVerify;
  plan.log.push({ at: new Date().toISOString(), unit: record.unit.id, event: 'restore', files: record.files.map(f => f.rel) });
  await savePlan(plan);
}

export async function checkpoint({ planId, unit, action = 'create', id, apply = false }) {
  const plan = await loadPlan(planId);
  const u = findUnit(plan, unit);
  if (action === 'create') return snapshot(plan, u);
  if (!/^[a-f0-9]{64}$/.test(id)) reject('Give a checkpoint id.');
  const read = async key => {
    const data = JSON.parse(await fs.readFile(path.join(home(planId), 'snapshots', key + '.json'), 'utf8'));
    if (hash(JSON.stringify(data)) !== key || data.planId !== planId || data.unit.id !== u.id) reject('Checkpoint identity mismatch.');
    return data;
  };
  const record = await read(id);
  const saved = new Set(record.files.map(f => f.rel));
  for (const rel of paths(u)) if (!saved.has(rel)) record.files.push({ rel, data: null });
  const targets = new Set(record.files.map(f => canonical(plan, f.rel)));
  if (plan.units.some(x => x !== u && paths(x).some(rel => targets.has(canonical(plan, rel))))) reject('Shared output needs manual reconciliation.');
  const preview = { id, unit: u.id, restored: false, status: record.unit.status,
    write: record.files.filter(f => f.data !== null).map(f => f.rel),
    remove: record.files.filter(f => f.data === null).map(f => f.rel) };
  if (!apply) return preview;
  const undo = await snapshot(plan, u, [...saved]);
  try { await install(plan, record); }
  catch (e) {
    try { await install(plan, await read(undo.id)); }
    catch { throw new RPError('RESTORE_FAILED', 'Restore interrupted. Recovery checkpoint: ' + undo.id); }
    throw e;
  }
  return { ...preview, restored: true, undo: undo.id };
}
