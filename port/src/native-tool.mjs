// re_native: functions, callers, uses and annotated listings of machine code, with nothing installed. For decompiling
// to pseudocode the engine drives Ghidra, IDA or Hopper; this answers most questions before that is needed.
import path from 'node:path';
import { RPError, requireFile, readHead, compileMatcher, MiB, statOrNull } from './util.mjs';
import { loadProgram, similarity, grams, dice, KIND_NAME, KIND } from './native.mjs';

const MAX_FILE = 1536 * MiB, cache = new Map();
const hex = v => `0x${v.toString(16)}`;

async function open(file, arch) {
  const { abs, size } = await requireFile(file);
  if (size > MAX_FILE) throw new RPError('TOO_LARGE', `${path.basename(abs)} is over ${MAX_FILE / MiB} MiB.`);
  const st = await statOrNull(abs), key = `${abs}|${st.mtimeMs}|${size}|${arch ?? ''}`;
  let hit = cache.get(key);
  if (!hit) { hit = { abs, p: loadProgram(await readHead(abs, size), { arch, name: path.basename(abs) }) }; cache.set(key, hit); if (cache.size > 2) cache.delete(cache.keys().next().value); }
  return hit;
}
const page = (rows, offset, limit) => ({ matched: rows.length, offset, items: rows.slice(offset, offset + limit), ...(offset + limit < rows.length ? { nextOffset: offset + limit } : {}) });
function pick(p, name) {
  if (name === undefined || name === '') throw new RPError('INVALID_ARGUMENT', 'Give function: a name or an address such as 0x401000.');
  const r = p.find(name); if (r.hit) return r;
  throw new RPError('NOT_FOUND', `No function ${name}.${r.near?.length ? ` ${r.count > r.near.length ? `${r.count} names contain it, for example` : 'Close'}: ${r.near.join(', ')}.` : ' action "functions" lists them; match filters.'}`);
}
function needCode(p) { if (!p.supported) throw new RPError('UNSUPPORTED_VERSION', `Listings and references are read for x86, x86-64, ARM64 and MIPS; this file is ${p.arch}. action "functions" still works, and the engine reads more processors with Ghidra.`); }
const row = (p, f) => ({ function: p.fnName(f), address: hex(f.addr), size: f.size });

function overview(a) {
  const { p } = a, im = p.image, by = {}; for (const f of p.functions) by[f.src] = (by[f.src] ?? 0) + 1;
  const dlls = new Map(); for (const n of new Set(im.imports.values())) { const d = /^(.*?)!/.exec(n)?.[1] ?? 'imports'; dlls.set(d, (dlls.get(d) ?? 0) + 1); }
  const named = p.functions.filter(f => p.names.has(f.addr)).length;
  return { format: im.format, arch: im.arch, ...(im.slices ? { slices: im.slices } : {}), ...(im.object ? { objectFile: true } : {}), entry: im.entry ? { address: hex(im.entry), function: p.nameOf(im.entry) } : null, codeBytes: im.sections.filter(s => s.exec).reduce((n, s) => n + s.size, 0), functions: { total: p.functions.length, withName: named, foundBy: by }, imports: Object.fromEntries([...dlls].sort((x, y) => y[1] - x[1]).slice(0, 25)), exports: im.exports.length, largest: [...p.functions].sort((x, y) => y.size - x.size).slice(0, 8).map(f => row(p, f)),
    next: named > p.functions.length / 2 ? 'action "functions" with match finds a function by name; "function" shows its code; "uses" finds who uses a text or import.' : 'Most functions have no name. Start from what you can see: action "uses" with part of a text or an import name gives the functions that use it, then "function" shows the code.' };
}
function functions(a, { match, limit, offset, sort }) {
  const { p } = a, ok = match ? compileMatcher(match) : null;
  let list = p.functions; if (ok) list = list.filter(f => { const s = p.names.get(f.addr); return ok(p.fnName(f)) || (s && ok(s.name)); });
  if (sort === 'size') list = [...list].sort((x, y) => y.size - x.size);
  return page(list, offset, limit).items.length || !match ? { ...page(list, offset, limit), items: list.slice(offset, offset + limit).map(f => row(p, f)) } : { matched: 0, items: [], next: `No function name matches ${match}. Names may be stripped: action "uses" searches texts and imports.` };
}
function show(a, { function: name, limit, offset }) {
  const { p } = a; needCode(p);
  const { hit: f, more } = pick(p, name), l = p.listing(f, { offset, limit });
  const s = p.names.get(f.addr), callers = p.image.object || p.functions.length < 60000 || p.refs ? p.callersOf(f.addr) : null;
  return { ...row(p, f), ...(s && s.name !== p.fnName(f) ? { symbol: s.name } : {}), ...(f.guessed && !p.image.object ? { sizeIsGuess: true } : {}), instructions: l.total, blocks: l.blocks, loops: l.loops,
    calls: Object.fromEntries([...l.calls].slice(0, 40)), ...(callers ? { callers: { total: callers.length, items: callers.slice(0, 12).map(c => p.fnName(c.fn)) } } : { callers: 'not counted for a file this large; action "uses" with this name finds them' }), ...(l.texts.length ? { texts: l.texts.slice(0, 30).map(t => JSON.parse(t)) } : {}), ...(l.numbers.length ? { numbers: l.numbers.slice(0, 30) } : {}),
    ...(more ? { note: `${more} more functions have this name; give an address for another one.` } : {}), ...(l.undecoded ? { undecoded: l.undecoded } : {}), code: l.lines.join('\n'), ...(offset + limit < l.total ? { nextOffset: offset + limit } : {}) };
}
/** Who uses a text, an import, a name or an address. */
function uses(a, { match, limit, offset }) {
  const { p } = a, im = p.image; needCode(p);
  if (!match) throw new RPError('INVALID_ARGUMENT', 'action "uses" needs match: part of a text, a name (an import, function or variable) or an address such as 0x403000.');
  const r = p.sweep(), hits = new Map(), t = String(match).trim();
  const add = (i, what, kind) => { const f = p.functions[r.fn[i]], key = `${r.fn[i]}|${what}|${kind}`; const h = hits.get(key); if (h) { h.count++; if (h.at.length < 4) h.at.push(hex(r.at[i])); } else hits.set(key, { in: p.fnName(f), address: hex(f.addr), uses: what, how: kind, at: [hex(r.at[i])], count: 1 }); };
  if (/^0x[0-9a-f]+$/i.test(t)) { const v = parseInt(t, 16); for (const i of r.toRange(v, v)) add(i, p.nameOf(v) ?? t, KIND_NAME[r.kind[i]]); }
  else {
    const ok = compileMatcher(t), seen = new Map();
    for (let i = 0; i < r.n; i++) {
      const to = r.to[i]; let w = seen.get(to);
      if (w === undefined) { const n = p.nameOf(to), raw = p.names.get(to)?.name; w = n && (ok(n) || (raw && ok(raw))) ? n : null; if (!w && r.kind[i] !== KIND.call && r.kind[i] !== KIND.jump && !im.isCode(to)) { const s = im.textAt(to); if (s && ok(s)) w = JSON.stringify(s); } seen.set(to, w); }
      if (w) add(i, w, KIND_NAME[r.kind[i]]);
    }
  }
  const rows = [...hits.values()];
  return { match: t, ...page(rows, offset, limit), searched: p.coverage, ...(rows.length ? {} : { next: 'Nothing refers to it directly. The text may be read through a table or built at run time; re_binary with strings.match shows whether it is in the file.' }) };
}
/** Functions with nearly the same instructions, here or in another build. */
async function similar(a, { function: name, against, limit, arch }) {
  const { p } = a; needCode(p);
  const { hit: f } = pick(p, name), other = against ? (await open(against, arch)).p : p; if (other.arch !== p.arch) throw new RPError('INVALID_ARGUMENT', `The files are for different processors: ${p.arch} and ${other.arch}.`);
  const me = p.shape(f), g = grams(me), n = Math.max(0, me.length - 2), best = [], stop = Date.now() + 20000; let looked = 0;
  if (me.length < 6) throw new RPError('INVALID_ARGUMENT', `${p.fnName(f)} has ${me.length} instructions; too short to compare.`);
  // Roughly four bytes per instruction: skip what cannot be close before decoding it.
  for (const c of other.functions) { if ((other === p && c === f) || c.size < f.size * 0.4 || c.size > f.size * 2.5) continue; if (Date.now() > stop) break; looked++; const s = other.shape(c), d = dice(g, grams(s), n, Math.max(0, s.length - 2)); if (d > 0.25) best.push([d, c, s]); if (!against && s.length > 2000) c.shape = undefined; }
  best.sort((x, y) => y[0] - x[0]);
  const rows = best.slice(0, 60).map(([, c, s]) => ({ ...row(other, c), similarity: Math.round(similarity(me, s) * 1000) / 1000, instructions: s.length })).sort((x, y) => y.similarity - x.similarity).slice(0, limit);
  return { ...row(p, f), instructions: me.length, ...(against ? { against } : {}), compared: looked, items: rows, next: rows.length ? 'similarity 1 means the same operations with other registers or addresses. A look-alike that is already understood or matched is the best example to work from.' : 'No look-alike found.' };
}
/** What to take on first: short, few branches and calls. */
function rank(a, { match, limit, offset }) {
  const { p } = a; needCode(p);
  const ok = match ? compileMatcher(match) : null, stop = Date.now() + 20000, rows = []; let partial = false;
  for (const f of p.functions) {
    if (ok && !ok(p.fnName(f))) continue; if (Date.now() > stop) { partial = true; break; }
    const ins = p.body(f, 20000); let branch = 0, call = 0, back = 0, fp = 0, odd = 0; for (const i of ins) { if (i.flow === 'jcc') { branch++; if (i.target <= i.addr) back++; } else if (i.flow === 'call') call++; if (i.bad || i.unsure || i.indirect) odd++; if (/^v?(mul|add|div|sqrt)[ps][sd]$|^f(mul|add|div|sqrt|madd)|\.[sd]$/.test(i.mnem)) fp++; }
    rows.push({ ...row(p, f), instructions: ins.length, branches: branch, loops: back, calls: call, effort: Math.round((ins.length * 0.1 + branch * 1.2 + back * 3 + call * 0.5 + fp * 0.3 + odd * 4) * 10) / 10 });
  }
  rows.sort((x, y) => x.effort - y.effort || x.instructions - y.instructions);
  return { ...page(rows, offset, limit), ...(partial ? { partial: true } : {}), next: 'effort is an estimate from length, branches, loops, calls and arithmetic. Work from low to high; stop when a function keeps failing and go on with the next.' };
}

export async function nativeTool({ file, action, function: fn, match, against, arch, sort, limit, offset = 0 } = {}) {
  const a = await open(file, arch), act = action ?? (fn !== undefined ? 'function' : match ? 'functions' : 'overview'), skip = Math.max(0, offset | 0), p = a.p;
  const r = act === 'overview' ? overview(a) : act === 'functions' ? functions(a, { match, sort, limit: limit ?? 60, offset: skip }) : act === 'function' ? show(a, { function: fn, limit: limit ?? 300, offset: skip }) : act === 'uses' ? uses(a, { match, limit: limit ?? 40, offset: skip }) : act === 'similar' ? await similar(a, { function: fn, against, arch, limit: limit ?? 10 }) : act === 'rank' ? rank(a, { match, limit: limit ?? 30, offset: skip }) : null;
  if (!r) throw new RPError('INVALID_ARGUMENT', `Unknown action ${act}.`);
  const notes = [...p.image.warnings, ...(p.partial ? [p.partial] : []), ...(p.coverage?.partial ? [`Only ${p.coverage.functions} of ${p.coverage.of} functions were searched for references in the time given.`] : [])];
  return { file: a.abs, action: act, ...r, ...(notes.length ? { notes } : {}) };
}
