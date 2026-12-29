// re_csharp: .NET assemblies to C# without a .NET SDK. Lists types, returns source for one type or member, answers
// "who uses this", and exports a whole assembly as .cs files that port_plan can read.
import fs from 'node:fs/promises';
import path from 'node:path';
import { RPError, statOrNull, MiB, compileMatcher, sha256 } from './util.mjs';
import { workspaceDir, safeJoin, safeFileName, extractionName, isInside } from './workspace.mjs';
import { ClrImage, World, decodeIL, fullName } from './cilmeta.mjs';
import { Decompiler } from './csharp.mjs';

const MAX_FILE = 512 * MiB;
const cache = new Map(); // the last few assemblies, so paging through one does not parse it again
const generatedName = n => n.startsWith('<') || n.includes('$<>');
const shown = n => n.replace(/`\d+$/, '');
const typePath = (im, r) => { const t = im.typeDef(r), out = []; for (let d = t; d; d = d.decl) out.unshift(shown(d.name)); return `${(() => { let d = t; while (d.decl) d = d.decl; return d.ns ? `${d.ns}.` : ''; })()}${out.join('.')}`; };

/** A Unity build folder, a Managed folder or a file → the assembly that holds the game's own code. */
async function pick(file) {
  const abs = path.resolve(String(file ?? '')), st = await statOrNull(abs);
  if (!file || !st) throw new RPError('NOT_FOUND', `file not found: ${abs}`);
  if (st.isFile()) return { abs, size: st.size, others: [] };
  const dirs = [abs, path.join(abs, 'Managed')];
  for (const e of await fs.readdir(abs, { withFileTypes: true })) if (e.isDirectory() && /_Data$/.test(e.name)) dirs.push(path.join(abs, e.name, 'Managed'));
  for (const d of dirs) {
    let names; try { names = (await fs.readdir(d)).filter(n => /\.dll$/i.test(n)); } catch { continue; }
    const own = names.filter(n => !/^(System|Mono|mscorlib|netstandard|Microsoft|Unity|UnityEngine|Newtonsoft|nunit)\b/i.test(n));
    const main = names.find(n => n === 'Assembly-CSharp.dll') ?? (own.length === 1 ? own[0] : null);
    if (main) { const f = path.join(d, main); return { abs: f, size: (await fs.stat(f)).size, others: own.filter(n => n !== main) }; }
    if (own.length) throw new RPError('INVALID_ARGUMENT', `${d} holds several assemblies; give one: ${own.slice(0, 20).join(', ')}.`);
  }
  throw new RPError('NOT_FOUND', `No .NET assembly with game code in ${abs}. A Unity build without a Managed folder uses IL2CPP: use re_il2cpp.`);
}

async function open(file, refs) {
  const { abs, size, others } = await pick(file);
  if (size > MAX_FILE) throw new RPError('TOO_LARGE', `${path.basename(abs)} is over ${MAX_FILE / MiB} MiB.`);
  const st = await fs.stat(abs), key = `${abs}|${st.mtimeMs}|${size}|${(refs ?? []).join()}`;
  let hit = cache.get(key);
  if (!hit) {
    const image = new ClrImage(await fs.readFile(abs), abs), world = new World(image, (refs ?? []).map(r => path.resolve(r)));
    hit = { abs, size, others, image, world, dec: new Decompiler(image, world) };
    cache.set(key, hit);
    if (cache.size > 3) cache.delete(cache.keys().next().value);
  }
  return hit;
}

const kindOf = (im, r) => { const t = im.typeDef(r), b = im.baseOf(r); return im.raw(2, r, 0) & 0x20 ? 'interface' : t.isEnum ? 'enum' : t.vt ? 'struct' : b && fullName(b) === 'System.MulticastDelegate' ? 'delegate' : 'class'; };
/** The Unity class a script derives from, walking up through the game's own bases. */
function unityBase(a, r) { let t = a.image.typeDef(r); for (let i = 0; t && i < 16; i++) { const n = fullName(t.def ?? t); if (n.startsWith('UnityEngine.') || n.startsWith('Unity.')) return shown(n.slice(n.lastIndexOf('.') + 1)); t = a.world.base(t); } return null; }
const topTypes = im => { const out = []; for (let r = 2; r <= im.rows[2]; r++) if (!im.index(41, 0).get(r) && !generatedName(im.s(2, r, 1)) && im.s(2, r, 2) !== 'Microsoft.CodeAnalysis' && !(im.s(2, r, 2) === 'System.Runtime.CompilerServices' && /Attribute$/.test(im.s(2, r, 1)))) out.push(r); return out; };

function findType(im, name) {
  const want = String(name).replace(/[/+]/g, '.').toLowerCase(), all = [];
  for (let r = 2; r <= im.rows[2]; r++) { if (generatedName(im.s(2, r, 1))) continue; const p = typePath(im, r); all.push([r, p]); }
  const hit = all.filter(([, p]) => p.toLowerCase() === want), tail = hit.length ? hit : all.filter(([, p]) => p.toLowerCase().endsWith(`.${want}`));
  if (tail.length === 1) return tail[0][0];
  if (tail.length > 1) throw new RPError('INVALID_ARGUMENT', `"${name}" is ambiguous: ${tail.slice(0, 12).map(([r, p]) => `${p}${/`(\d+)/.test(im.s(2, r, 1)) ? `<${/`(\d+)/.exec(im.s(2, r, 1))[1]}>` : ''}`).join(', ')}. Give the full name.`);
  const near = all.filter(([, p]) => p.toLowerCase().includes(want)).slice(0, 8).map(([, p]) => p);
  throw new RPError('NOT_FOUND', `No type ${name} in this assembly.${near.length ? ` Close: ${near.join(', ')}.` : ' re_csharp {file, match} lists the types.'}`);
}
const quality = s => ({ methods: s.methods, structured: s.exact, withGoto: s.gotos, notRebuilt: s.failed });
function lines(text, offset, limit) {
  const all = text.split('\n'), part = all.slice(offset, offset + limit);
  return { source: part.join('\n'), lines: { total: all.length, from: offset + 1, to: offset + part.length, ...(offset + part.length < all.length ? { nextOffset: offset + part.length } : {}) } };
}

function listTypes(a, { match, limit, offset }) {
  const im = a.image, ok = match ? compileMatcher(match) : () => true, all = topTypes(im), unity = {};
  const rows = [];
  for (const r of all) {
    const name = typePath(im, r), u = unityBase(a, r);
    if (u) unity[u] = (unity[u] ?? 0) + 1;
    if (!ok(name)) continue;
    rows.push({ type: name, kind: kindOf(im, r), ...(u ? { unity: u } : {}), methods: im.range(2, r, 5, 6).filter(m => !generatedName(im.s(6, m, 3))).length, fields: im.range(2, r, 4, 4).length });
  }
  return { types: all.length, ...(Object.keys(unity).length ? { unityBases: Object.fromEntries(Object.entries(unity).sort((x, y) => y[1] - x[1]).slice(0, 12)) } : {}), matched: rows.length, offset, items: rows.slice(offset, offset + limit), ...(offset + limit < rows.length ? { nextOffset: offset + limit } : {}) };
}

/** Which methods load a text, call a method, or touch a field or type whose name matches. */
function findUses(a, { match, limit, offset }) {
  if (!match) throw new RPError('INVALID_ARGUMENT', 'action "uses" needs match: part of a text, or a name such as "PlayerPrefs" or "Enemy.TakeDamage".');
  const im = a.image, ok = compileMatcher(match), hits = new Map();
  const TOK = /^(call|callvirt|newobj|ld(s?fld|s?flda|str|ftn|virtftn|token)|st(s?fld)|castclass|isinst|newarr|box|unbox\.any|initobj)$/;
  const names = new Map();
  for (let m = 1; m <= im.rows[6]; m++) {
    let il; try { const b = im.body(m); if (!b) continue; il = decodeIL(b.code); } catch { continue; }
    for (const x of il) {
      if (!TOK.test(x.op)) continue;
      let what = names.get(x.arg);
      if (what === undefined) { try { const t = im.token(x.arg); what = t.kind === 'string' ? { kind: 'text', name: t.value } : t.kind === 'type' ? { kind: 'type', name: fullName(t.type) } : t.kind === 'sig' ? null : { kind: t.kind === 'field' ? 'field' : 'call', name: `${fullName(t.decl.def ?? t.decl)}.${t.name}` }; } catch { what = null; } if (what && !(ok(what.name) || (what.kind !== 'text' && ok(what.name.split(/[./]/).slice(-2).join('.'))))) what = null; names.set(x.arg, what); }
      if (!what) continue;
      // Code in closures and state machines belongs to the method the author wrote.
      let owner = im.typeDef(im.ownerOfMethod(m)), inMethod = im.s(6, m, 3); const lifted = /^<([^>]+)>/;
      if (lifted.test(inMethod)) inMethod = lifted.exec(inMethod)[1];
      while (owner.decl && generatedName(owner.name)) { const l = lifted.exec(owner.name); if (l?.[1] && inMethod === 'MoveNext') inMethod = l[1]; owner = owner.decl; }
      const at = `${typePath(im, owner.row)}.${inMethod}`, key = `${at}|${what.kind}|${what.name}|${/^st/.test(x.op) ? 'w' : ''}`, h = hits.get(key);
      if (h) h.count++; else hits.set(key, { in: at, kind: what.kind, uses: what.name.length > 160 ? `${what.name.slice(0, 160)}…` : what.name, ...(/^st/.test(x.op) ? { writes: true } : {}), count: 1 });
    }
  }
  const rows = [...hits.values()];
  return { match: String(match), matched: rows.length, offset, items: rows.slice(offset, offset + limit), ...(offset + limit < rows.length ? { nextOffset: offset + limit } : {}) };
}

async function exportAll(a, { out, match }) {
  const im = a.image, root = out ? path.resolve(out) : await workspaceDir('csharp', extractionName(a.abs, sha256(`${a.abs}:${a.size}`)));
  if (isInside(a.abs, root) || (a.given !== a.abs && isInside(root, a.given))) throw new RPError('INVALID_ARGUMENT', 'Choose an out folder outside the build: originals stay untouched.');
  const MARK = '.reverseport-csharp', have = await fs.readdir(root).catch(() => []);
  if (have.length && !have.includes(MARK)) throw new RPError('OUTPUT_NOT_EMPTY', `${root} is not empty. Choose an empty or new folder.`);
  await fs.mkdir(root, { recursive: true }); await fs.writeFile(path.join(root, MARK), `${path.basename(a.abs)}\n`);
  const ok = match ? compileMatcher(match) : () => true, sum = { methods: 0, exact: 0, gotos: 0, failed: 0 }, failures = [], skipped = [], taken = new Set();
  let files = 0, linesOut = 0;
  for (const r of topTypes(im)) {
    const name = typePath(im, r);
    if (!ok(name)) continue;
    let s;
    try { s = a.dec.source(r); } catch (e) { skipped.push({ type: name, reason: String(e?.message ?? e) }); continue; }
    for (const k of Object.keys(sum)) sum[k] += s.stats[k];
    failures.push(...s.failures);
    const ns = im.s(2, r, 2), arity = /`(\d+)$/.exec(im.s(2, r, 1))?.[1], folder = ns ? ns.split('.').map(p => safeFileName(p, 'ns').name).join('/') : '';
    let rel = `${folder ? `${folder}/` : ''}${safeFileName(`${shown(im.s(2, r, 1))}${arity ? `_${arity}` : ''}`, `type${r}`).name}.cs`;
    for (let n = 2; taken.has(rel.toLowerCase()); n++) rel = rel.replace(/(\.\d+)?\.cs$/, `.${n}.cs`); // names that differ only in case
    taken.add(rel.toLowerCase());
    const dest = safeJoin(root, rel);
    await fs.mkdir(path.dirname(dest), { recursive: true }); await fs.writeFile(dest, s.text);
    files++; linesOut += s.text.split('\n').length;
  }
  if (!files) throw new RPError('NOT_FOUND', match ? `No type matches ${match}.` : 'This assembly has no types of its own.');
  return { out: root, files, lines: linesOut, quality: quality(sum), ...(failures.length ? { notRebuilt: failures.slice(0, 20), notRebuiltTotal: failures.length } : {}), ...(skipped.length ? { skippedTypes: skipped.slice(0, 20) } : {}), nextCall: { tool: 're_symbols', arguments: { path: root } } };
}

/** A damaged assembly is an answer (BAD_FORMAT), not a crash. */
export async function csharpTool(args = {}) {
  try { return await run(args); } catch (e) { if (e instanceof RangeError) throw new RPError('BAD_FORMAT', `The assembly is damaged, cut off or its metadata is encrypted: ${e.message}`); throw e; }
}
async function run({ file, action, type, member, match, refs, out, limit, offset = 0 }) {
  const a = { ...(await open(file, refs)), given: path.resolve(String(file)) }, im = a.image;
  const act = action ?? (type || member ? 'source' : out ? 'export' : 'types'), skip = Math.max(0, offset | 0);
  const head = { file: a.abs, assembly: im.rows[32] ? im.s(32, 1, 7) : null, runtime: im.runtime };
  const notes = [...im.warnings];
  if (!(im.cliFlags & 1)) notes.push('This assembly mixes IL with native code; the native methods have no C# body.');
  const done = r => {
    const missing = [...a.world.missing].filter(n => !/\.resources$/.test(n));
    if (missing.length) notes.push(`Not found next to the file: ${missing.slice(0, 8).join(', ')}${missing.length > 8 ? ` and ${missing.length - 8} more` : ''}. Enum values of those assemblies stay numbers and out/ref is guessed; pass their folder as refs.`);
    return { ...head, action: act, ...r, ...(notes.length ? { notes } : {}) };
  };
  if (act === 'types') return done({ ...listTypes(a, { match, limit: limit ?? 60, offset: skip }), ...(a.others.length ? { otherAssemblies: a.others.slice(0, 20) } : {}), next: 're_csharp {file, type} returns the C# of one type (member narrows it); action "uses" finds who uses a name or text; action "export" writes everything.' });
  if (act === 'uses') return done(findUses(a, { match, limit: limit ?? 50, offset: skip }));
  if (act === 'export') return done(await exportAll(a, { out, match }));
  if (!type && !member) throw new RPError('INVALID_ARGUMENT', 'action "source" needs type (or member).');
  const max = limit ?? 400;
  if (member) {
    const rows = type ? [findType(im, type)] : topTypes(im).flatMap(function all(r) { return [r, ...(im.index(41, 1).get(r) ?? []).map(n => im.raw(41, n, 0)).filter(n => !generatedName(im.s(2, n, 1))).flatMap(all)]; });
    const want = String(member).toLowerCase(), hits = [];
    for (const r of rows) for (const m of im.range(2, r, 5, 6)) { const n = im.s(6, m, 3), plain = n.replace(/^.*\.(?=[^.])/, '').toLowerCase(); if (plain === want || n.toLowerCase() === want || plain === `get_${want}` || plain === `set_${want}`) hits.push(m); }
    if (!hits.length) throw new RPError('NOT_FOUND', `No method or property ${member}${type ? ` in ${type}` : ''}. re_csharp {file, type} shows the whole type.`);
    const sum = { methods: 0, exact: 0, gotos: 0, failed: 0 }, parts = [];
    for (const m of hits.slice(0, 40)) { const s = a.dec.methodSource(m); for (const k of Object.keys(sum)) sum[k] += s.stats[k]; parts.push(`// ${typePath(im, im.ownerOfMethod(m))}\n${s.text}`); }
    return done({ member, matched: hits.length, quality: quality(sum), ...lines(parts.join('\n\n'), skip, max) });
  }
  const r = findType(im, type), s = a.dec.source(r);
  return done({ type: typePath(im, r), quality: quality(s.stats), ...(s.failures.length ? { notRebuilt: s.failures } : {}), ...lines(s.text, skip, max) });
}
