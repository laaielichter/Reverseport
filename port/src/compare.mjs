// Diffs (two builds, two versions of a project, two packs or binaries), raw probing of unknown data
// (hex view, entropy map, embedded files, record strides), carving, and the architecture report.
import fs from 'node:fs/promises';
import path from 'node:path';
import { createReadStream, createWriteStream } from 'node:fs';
import { pipeline } from 'node:stream/promises';
import { RPError, readAt, requireFile, statOrNull, walk, MiB, limit, pascalCase } from './util.mjs';
import { identify, findSignatures, entropyProfile, strideGuess } from './formats.mjs';
import { parseMetadata, SYSTEM_ASM, typeName } from './il2cpp.mjs';
import { inspectBinary } from './binary.mjs';
import { openArchive } from './archive.mjs';
import { workspaceDir } from './workspace.mjs';
import { scanProject } from './scan.mjs';
import { buildGraph, graphMermaid } from './graph.mjs';
import { readScene } from './scene.mjs';

export function hexdump(buf, base = 0) {
  const lines = [];
  for (let i = 0; i < buf.length; i += 16) {
    const row = buf.subarray(i, i + 16);
    const hex = [...row].map(b => b.toString(16).padStart(2, '0')).join(' ').padEnd(47);
    const ascii = [...row].map(b => (b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : '.')).join('');
    lines.push(`${(base + i).toString(16).padStart(8, '0')}  ${hex}  ${ascii}`);
  }
  return lines.join('\n');
}

export async function probe({ file, offset = 0, length = 256, maxMB = 512 } = {}) {
  const { abs, size } = await requireFile(file);
  if (offset < 0 || offset >= Math.max(size, 1)) throw new RPError('INVALID_ARGUMENT', `offset must be within the file (0…${size - 1}).`);
  const head = await readAt(abs, offset, 4096);
  const view = head.subarray(0, Math.max(16, Math.min(length, 4096)));
  const strideBuf = await readAt(abs, offset, 65536);
  const span = Math.min(maxMB, 64 * 1024) * MiB;
  return {
    file: abs, size, offset, identified: identify(head),
    hex: hexdump(view, offset),
    entropy: await entropyProfile(abs, { start: offset, maxBytes: span }),
    embedded: await findSignatures(abs, { start: offset, maxBytes: span, max: 150 }),
    strides: strideGuess(strideBuf),
    hint: 'embedded[] are candidate files inside this one (carve with re_extract); strides suggest fixed-size records (tables); entropy ≥ 7.5 means compressed or encrypted data.',
  };
}

export async function carve({ file, offset, length, name } = {}) {
  const { abs, size } = await requireFile(file);
  if (!Number.isInteger(offset) || offset < 0 || offset >= size) throw new RPError('INVALID_ARGUMENT', 'offset must be an integer inside the file.');
  let len = length;
  let kind = identify(await readAt(abs, offset, 4096));
  if (!len) {
    const sig = (await findSignatures(abs, { start: offset, maxBytes: 64 * MiB, max: 5, includeStart: true })).hits.find(h => h.offset === offset);
    if (sig?.size) len = sig.size;
    else throw new RPError('INVALID_ARGUMENT', `Give length: the size of a ${kind.name} at this offset is not stored in its header.`);
  }
  len = Math.min(len, size - offset);
  const ext = { png: 'png', jpeg: 'jpg', gif: 'gif', webp: 'webp', wav: 'wav', ogg: 'ogg', flac: 'flac', mp4: 'mp4', glb: 'glb', zip: 'zip', 'godot-pck': 'pck', pe: 'exe', elf: 'elf', dds: 'dds', fbx: 'fbx', sqlite: 'sqlite', pdf: 'pdf', otf: 'otf', woff: 'woff', woff2: 'woff2', midi: 'mid', 'godot-ctex': 'ctex', 'godot-resource': 'res', unityfs: 'bundle', wasm: 'wasm', spirv: 'spv', dxbc: 'dxbc', ttc: 'ttc' }[kind.id] ?? 'bin';
  const dir = await workspaceDir('extracted', 'carved');
  const base = (name ? String(name).replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, 80) : `${path.basename(abs).replace(/[^A-Za-z0-9._-]+/g, '_')}@${offset.toString(16)}`) + (name && path.extname(name) ? '' : `.${ext}`);
  const dest = path.join(dir, base);
  await pipeline(createReadStream(abs, { start: offset, end: offset + len - 1 }), createWriteStream(dest));
  kind = identify(await readAt(dest, 0, 4096));
  return { file: dest, bytes: len, identified: kind, from: { file: abs, offset } };
}

/**
 * Are `length` bytes at `offA` in fileA the same as at `offB` in fileB? Reads both in full (no sampling) and stops
 * at the first difference, so "unchanged" always means every byte was compared.
 */
async function sameRange(fileA, offA, fileB, offB, length) {
  const fa = await fs.open(fileA, 'r');
  try {
    const fb = await fs.open(fileB, 'r');
    try {
      const ba = Buffer.alloc(Math.min(MiB, Math.max(1, length))), bb = Buffer.alloc(ba.length);
      for (let done = 0; done < length;) {
        const want = Math.min(ba.length, length - done);
        const [ra, rb] = await Promise.all([fa.read(ba, 0, want, offA + done), fb.read(bb, 0, want, offB + done)]);
        if (ra.bytesRead !== rb.bytesRead || !ba.subarray(0, ra.bytesRead).equals(bb.subarray(0, rb.bytesRead))) return false;
        if (!ra.bytesRead) return false; // a range that ends before its declared length: cannot be called equal
        done += ra.bytesRead;
      }
      return true;
    } finally { await fb.close(); }
  } finally { await fa.close(); }
}

/** An entry whose bytes sit as-is at `offset` in the archive file, so two of them can be compared directly. */
const storedPlain = e => Number.isSafeInteger(e.offset) && Number.isSafeInteger(e.size) && !e.produce && !e.zlibBlocks && !e.inflated && !e.inMemory && !e.unpacked && !e.link && !e.encrypted && !e.gunzip && e.extractable !== false && e.method === undefined;

/**
 * Same-size entries of two archives: 'changed', 'same', or 'unverified' when the format keeps no checksum and the
 * bytes cannot be read straight from the file. Uses what the containers store (Godot md5, ZIP CRC-32, Unreal SHA-1).
 */
async function entryState(arcA, ea, arcB, eb) {
  if (ea.size !== eb.size) return 'changed';
  for (const k of ['md5', 'crc32', 'sha1']) {
    const x = ea[k], y = eb[k];
    if (x == null || y == null || (typeof x === 'string' && (/^0+$/.test(x) || /^0+$/.test(y)))) continue;
    // A stored (uncompressed, unencrypted) zip entry with an equal CRC is as good as it gets; CRC-32 differing is certain.
    return x === y ? 'same' : 'changed';
  }
  if (storedPlain(ea) && storedPlain(eb)) {
    const pa = Buffer.from(ea.prefix ?? []), pb = Buffer.from(eb.prefix ?? []);
    if (!pa.equals(pb)) return 'changed';
    const body = ea.size - pa.length;
    return body <= 0 || await sameRange(arcA.abs, ea.offset, arcB.abs, eb.offset, body) ? 'same' : 'changed';
  }
  return 'unverified';
}

function usableType(t) {
  return t.name && t.name !== '<Module>' && !t.name.startsWith('<');
}

function methodCounts(methods) {
  const m = new Map();
  for (const name of methods) m.set(name, (m.get(name) ?? 0) + 1);
  return m;
}

function byKey(types) {
  const m = new Map();
  for (const t of types) {
    const key = `${t.assembly}|${typeName(t)}`;
    if (!m.has(key)) m.set(key, []);
    m.get(key).push(t);
  }
  return m;
}

function diffMethodPair(a, b, label, out, touched) {
  const before = out.methodsAdded.length + out.methodsRemoved.length + out.overloadsChanged.length;
  const ca = methodCounts(a.methods), cb = methodCounts(b.methods);
  for (const [name, n] of cb) {
    const prev = ca.get(name) ?? 0;
    if (!prev) out.methodsAdded.push(`${label}::${name}`);
    else if (n !== prev) out.overloadsChanged.push({ method: `${label}::${name}`, before: prev, after: n });
  }
  for (const name of ca.keys()) if (!cb.has(name)) out.methodsRemoved.push(`${label}::${name}`);
  if (out.methodsAdded.length + out.methodsRemoved.length + out.overloadsChanged.length !== before) touched.add(a.assembly);
}

function systemDelta(aTypes, bTypes) {
  const group = list => {
    const m = new Map();
    for (const t of list) {
      const n = typeName(t);
      if (!m.has(n)) m.set(n, []);
      m.get(n).push(t);
    }
    return m;
  };
  const ga = group(aTypes), gb = group(bTypes);
  let typesAdded = 0, typesRemoved = 0, methodsAdded = 0, methodsRemoved = 0;
  for (const n of new Set([...ga.keys(), ...gb.keys()])) {
    const la = ga.get(n) ?? [], lb = gb.get(n) ?? [];
    // shortcut: a repeated name is not paired, only the two counts are, until the parser reads the declaring type
    if (la.length > 1 || lb.length > 1) {
      typesAdded += Math.max(0, lb.length - la.length);
      typesRemoved += Math.max(0, la.length - lb.length);
      const na = la.reduce((s, t) => s + t.methods.length, 0), nb = lb.reduce((s, t) => s + t.methods.length, 0);
      methodsAdded += Math.max(0, nb - na);
      methodsRemoved += Math.max(0, na - nb);
      continue;
    }
    if (!la.length) { typesAdded++; methodsAdded += lb[0].methods.length; continue; }
    if (!lb.length) { typesRemoved++; methodsRemoved += la[0].methods.length; continue; }
    const ca = methodCounts(la[0].methods), cb = methodCounts(lb[0].methods);
    for (const [name, nB] of cb) { const nA = ca.get(name) ?? 0; if (nB > nA) methodsAdded += nB - nA; }
    for (const [name, nA] of ca) { const nB = cb.get(name) ?? 0; if (nA > nB) methodsRemoved += nA - nB; }
  }
  return { typesAdded, typesRemoved, methodsAdded, methodsRemoved };
}

function diffMetadata(ma, mb, cap) {
  const game = meta => meta.types.filter(t => usableType(t) && !SYSTEM_ASM.test(t.assembly ?? ''));
  const ga = game(ma), gb = game(mb);
  const ka = byKey(ga), kb = byKey(gb);
  const namesOf = list => {
    const m = new Map();
    for (const t of list) {
      const n = typeName(t);
      if (!m.has(n)) m.set(n, []);
      m.get(n).push(t);
    }
    return m;
  };
  const na = namesOf(ga), nb = namesOf(gb);
  const out = { methodsAdded: [], methodsRemoved: [], overloadsChanged: [] };
  const touched = new Set(), skip = new Set(), movedAssembly = [];
  for (const [n, la] of na) {
    const lb = nb.get(n);
    if (!lb || la.length !== 1 || lb.length !== 1 || la[0].assembly === lb[0].assembly) continue;
    movedAssembly.push({ type: n, from: la[0].assembly, to: lb[0].assembly });
    skip.add(`${la[0].assembly}|${n}`);
    skip.add(`${lb[0].assembly}|${n}`);
    diffMethodPair(la[0], lb[0], n, out, touched);
  }
  const typesAdded = [], typesRemoved = [], repeatedNames = [];
  for (const key of new Set([...ka.keys(), ...kb.keys()])) {
    if (skip.has(key)) continue;
    const la = ka.get(key) ?? [], lb = kb.get(key) ?? [];
    if (la.length > 1 || lb.length > 1) {
      if (la.length !== lb.length) {
        const sample = lb[0] ?? la[0];
        repeatedNames.push({ type: typeName(sample), assembly: sample.assembly, before: la.length, after: lb.length });
      }
      continue;
    }
    if (la.length === 1 && lb.length === 1) diffMethodPair(la[0], lb[0], typeName(lb[0]), out, touched);
    else if (lb.length === 1) typesAdded.push(typeName(lb[0]));
    else if (la.length === 1) typesRemoved.push(typeName(la[0]));
  }
  const countAsm = list => {
    const m = new Map();
    for (const t of list) m.set(t.assembly, (m.get(t.assembly) ?? 0) + 1);
    return m;
  };
  const ca = countAsm(ga), cb = countAsm(gb);
  const assembliesAdded = [...cb.keys()].filter(n => !ca.has(n));
  const assembliesRemoved = [...ca.keys()].filter(n => !cb.has(n));
  const assembliesChanged = [...ca.keys()].filter(n => cb.has(n) && (ca.get(n) !== cb.get(n) || touched.has(n))).map(n => ({ name: n, typesA: ca.get(n), typesB: cb.get(n) }));
  const sys = meta => {
    const m = new Map();
    for (const t of meta.types) {
      if (!usableType(t) || !SYSTEM_ASM.test(t.assembly ?? '')) continue;
      if (!m.has(t.assembly)) m.set(t.assembly, []);
      m.get(t.assembly).push(t);
    }
    return m;
  };
  const sa = sys(ma), sb = sys(mb);
  const system = [];
  for (const asm of new Set([...sa.keys(), ...sb.keys()])) {
    const d = systemDelta(sa.get(asm) ?? [], sb.get(asm) ?? []);
    if (d.typesAdded || d.typesRemoved || d.methodsAdded || d.methodsRemoved) system.push({ assembly: asm, ...d });
  }
  // shortcut: duplicate literals compare as a set, a count change needs a multiset
  const litA = new Set(ma.literals), litB = new Set(mb.literals);
  const literalsAdded = [...litB].filter(s => !litA.has(s)), literalsRemoved = [...litA].filter(s => !litB.has(s));
  const cut = list => list.slice(0, cap);
  const identical = ma.version === mb.version && ![assembliesAdded, assembliesRemoved, assembliesChanged, typesAdded, typesRemoved, repeatedNames, out.methodsAdded, out.methodsRemoved, out.overloadsChanged, movedAssembly, literalsAdded, literalsRemoved, system].some(list => list.length);
  return {
    kind: 'il2cpp-metadata', metadataVersion: [ma.version, mb.version], identical,
    assemblies: { added: cut(assembliesAdded), removed: cut(assembliesRemoved), changed: cut(assembliesChanged) },
    typesAdded: cut(typesAdded), typesRemoved: cut(typesRemoved), repeatedNames: cut(repeatedNames), methodsAdded: cut(out.methodsAdded), methodsRemoved: cut(out.methodsRemoved), overloadsChanged: cut(out.overloadsChanged), movedAssembly: cut(movedAssembly),
    stringLiterals: { added: cut(literalsAdded), removed: cut(literalsRemoved) }, system: cut(system),
    counts: { assembliesAdded: assembliesAdded.length, assembliesRemoved: assembliesRemoved.length, assembliesChanged: assembliesChanged.length, typesAdded: typesAdded.length, typesRemoved: typesRemoved.length, repeatedNames: repeatedNames.length, methodsAdded: out.methodsAdded.length, methodsRemoved: out.methodsRemoved.length, overloadsChanged: out.overloadsChanged.length, movedAssembly: movedAssembly.length, literalsAdded: literalsAdded.length, literalsRemoved: literalsRemoved.length, system: system.length },
    ...(identical ? {} : { next: 'Method bodies are not in the metadata. Read the native code (GameAssembly.dll / libil2cpp.so / .wasm) with re_binary.' }),
  };
}

export async function compare({ a, b, limit: max = 300 } = {}) {
  const sa = await statOrNull(path.resolve(a ?? '')), sb = await statOrNull(path.resolve(b ?? ''));
  if (!sa || !sb) throw new RPError('NOT_FOUND', 'Both a and b must exist.');
  const A = path.resolve(a), Bp = path.resolve(b);
  const cap = Math.max(10, Math.min(5000, max));
  if (sa.isDirectory() && sb.isDirectory()) {
    const [wa, wb] = await Promise.all([walk(A, { maxFiles: 200000, ignore: new Set(['.git']) }), walk(Bp, { maxFiles: 200000, ignore: new Set(['.git']) })]);
    const ma = new Map(wa.files.map(f => [f.rel, f])), mb = new Map(wb.files.map(f => [f.rel, f]));
    const added = [], removed = [], changed = [];
    for (const [rel, f] of mb) if (!ma.has(rel)) added.push({ file: rel, size: f.size });
    for (const [rel, f] of ma) if (!mb.has(rel)) removed.push({ file: rel, size: f.size });
    for (const [rel, fa] of ma) {
      const fb = mb.get(rel);
      if (!fb) continue;
      if (fa.size !== fb.size) changed.push({ file: rel, sizeA: fa.size, sizeB: fb.size, delta: fb.size - fa.size });
      else if (fa.size && !(await sameRange(fa.abs, 0, fb.abs, 0, fa.size))) changed.push({ file: rel, sizeA: fa.size, sizeB: fb.size, delta: 0 });
    }
    changed.sort((x, y) => Math.abs(y.delta) - Math.abs(x.delta));
    const metaFile = changed.find(c => c.file.endsWith('global-metadata.dat'));
    const next = metaFile ? `re_compare {a:${JSON.stringify(ma.get(metaFile.file).abs)}, b:${JSON.stringify(mb.get(metaFile.file).abs)}}` : undefined;
    return { kind: 'folders', a: A, b: Bp, summary: { added: added.length, removed: removed.length, changed: changed.length, unchanged: ma.size - removed.length - changed.length }, added: limit(added, cap), removed: limit(removed, cap), changed: limit(changed, cap), ...(next ? { next } : {}) };
  }
  if (!sa.isFile() || !sb.isFile()) throw new RPError('INVALID_ARGUMENT', 'Compare two folders or two files.');
  const ka = identify(await readAt(A, 0, 4096)), kb = identify(await readAt(Bp, 0, 4096));
  let metadataNote;
  if (ka.id === 'il2cpp-metadata' && kb.id === 'il2cpp-metadata') {
    try {
      const [bufA, bufB] = await Promise.all([fs.readFile(A), fs.readFile(Bp)]);
      return { a: A, b: Bp, ...diffMetadata(parseMetadata(bufA), parseMetadata(bufB), cap) };
    } catch (e) {
      if (e?.code !== 'BAD_FORMAT') throw e;
      metadataNote = e.message;
    }
  }
  // Archives / packs
  const arcA = await openArchive(A).catch(() => null), arcB = arcA ? await openArchive(Bp).catch(() => null) : null;
  if (arcA?.entries?.length && arcB?.entries) {
    const ea = new Map(arcA.entries.map(e => [e.path, e])), eb = new Map(arcB.entries.map(e => [e.path, e]));
    const added = [...eb.keys()].filter(k => !ea.has(k)).map(k => ({ path: k, size: eb.get(k).size }));
    const removed = [...ea.keys()].filter(k => !eb.has(k)).map(k => ({ path: k, size: ea.get(k).size }));
    const changed = [], unverified = [];
    for (const [k, x] of ea) {
      const y = eb.get(k);
      if (!y) continue;
      const state = await entryState(arcA, x, arcB, y);
      if (state === 'changed') changed.push({ path: k, sizeA: x.size, sizeB: y.size, delta: (y.size ?? 0) - (x.size ?? 0) });
      else if (state === 'unverified') unverified.push(k);
    }
    changed.sort((x, y) => Math.abs(y.delta) - Math.abs(x.delta));
    return { kind: 'archives', format: [arcA.format, arcB.format], a: A, b: Bp, ...(arcA.godotVersion ? { godotVersion: [arcA.godotVersion, arcB.godotVersion] } : {}), summary: { added: added.length, removed: removed.length, changed: changed.length, ...(unverified.length ? { unverified: unverified.length } : {}), entriesA: ea.size, entriesB: eb.size }, added: limit(added, cap), removed: limit(removed, cap), changed: limit(changed, cap),
      ...(unverified.length ? { unverified: limit(unverified, Math.min(cap, 100)), note: `${unverified.length} entr${unverified.length === 1 ? 'y has' : 'ies have'} the same size in both and this format stores no checksum for them, so their content was not compared: they are neither "changed" nor "unchanged". Extract both archives (re_archive action "extract") and run re_compare on the two folders for a byte-by-byte answer.` } : {}) };
  }
  // Executables
  if (ka.category === 'executable' && kb.category === 'executable') {
    const [ia, ib] = await Promise.all([inspectBinary({ file: A, strings: { limit: 1 }, maxTypes: 5000 }), inspectBinary({ file: Bp, strings: { limit: 1 }, maxTypes: 5000 })]);
    const libs = i => new Set((i.binary?.imports ?? []).flatMap(x => (x.libraries ? x.libraries : [x.library])));
    const fns = i => new Set((i.binary?.imports ?? []).flatMap(x => (x.functions ?? []).map(f => `${x.library}!${f}`)));
    const ex = i => new Set(i.binary?.exports?.names ?? []);
    const diff = (x, y) => ({ added: [...y].filter(v => !x.has(v)).slice(0, cap), removed: [...x].filter(v => !y.has(v)).slice(0, cap) });
    const secs = i => new Map((i.binary?.sections ?? []).map(s => [s.name, s]));
    const sA = secs(ia), sB = secs(ib);
    const sections = [...new Set([...sA.keys(), ...sB.keys()])].map(n => ({ name: n, sizeA: sA.get(n)?.rawSize ?? sA.get(n)?.size ?? null, sizeB: sB.get(n)?.rawSize ?? sB.get(n)?.size ?? null, entropyA: sA.get(n)?.entropy, entropyB: sB.get(n)?.entropy })).filter(s => s.sizeA !== s.sizeB || s.entropyA !== s.entropyB);
    // .NET assemblies: which types and methods came and went (names from the metadata tables, no decompiler needed).
    const types = i => new Map((i.binary?.dotnet?.types ?? []).map(t => [t.name, new Set(t.methods ?? [])]));
    const tA = types(ia), tB = types(ib);
    const dotnet = tA.size || tB.size ? (() => {
      const methods = (from, to) => [...from].flatMap(([type, ms]) => [...ms].filter(m => !to.get(type)?.has(m)).map(m => `${type}::${m}`));
      const added = methods(tB, tA), removed = methods(tA, tB);
      return { typesAdded: [...tB.keys()].filter(t => !tA.has(t)).slice(0, cap), typesRemoved: [...tA.keys()].filter(t => !tB.has(t)).slice(0, cap), methodsAdded: added.slice(0, cap), methodsRemoved: removed.slice(0, cap), counts: { typesA: tA.size, typesB: tB.size, methodsAdded: added.length, methodsRemoved: removed.length } };
    })() : undefined;
    const identical = ia.sha256 === ib.sha256;
    return { kind: 'binaries', a: A, b: Bp, identical, format: [ia.binary?.format, ib.binary?.format], arch: [ia.binary?.arch, ib.binary?.arch], size: [ia.size, ib.size], timestamp: [ia.binary?.timestamp, ib.binary?.timestamp], libraries: diff(libs(ia), libs(ib)), importedFunctions: diff(fns(ia), fns(ib)), exports: diff(ex(ia), ex(ib)), changedSections: sections.slice(0, 100), ...(dotnet ? { dotnet } : {}), hints: [ia.hints, ib.hints],
      ...(identical ? {} : { next: dotnet
        ? 'Method bodies: inspect_managed_artifact on each assembly (engine) decompiles the methods listed above.'
        : 'Function by function (engine): open each build with open_binary and take list_procedures {detail:"summary"}; match_native_functions {left, right} pairs the two retained inventories, and compare_functions on a pair shows what changed inside. engine_tools {query:"match functions"} shows their schemas.' }) };
  }
  // Raw bytes
  const BLOCK = 4096, sizeA = sa.size, sizeB = sb.size;
  const scan = Math.min(Math.max(sizeA, sizeB), 512 * MiB);
  const fa = await fs.open(A, 'r'), fb = await fs.open(Bp, 'r');
  let first = null, blocks = 0;
  const regions = [];
  try {
    const ba = Buffer.alloc(MiB), bb = Buffer.alloc(MiB);
    for (let pos = 0; pos < scan; pos += MiB) {
      const [ra, rb] = await Promise.all([fa.read(ba, 0, MiB, pos), fb.read(bb, 0, MiB, pos)]);
      const n = Math.max(ra.bytesRead, rb.bytesRead);
      for (let o = 0; o < n; o += BLOCK) {
        const x = ba.subarray(o, Math.min(o + BLOCK, ra.bytesRead)), y = bb.subarray(o, Math.min(o + BLOCK, rb.bytesRead));
        if (x.equals(y)) continue;
        blocks++;
        if (first === null) { let k = 0; while (k < Math.min(x.length, y.length) && x[k] === y[k]) k++; first = pos + o + k; }
        const at = pos + o, last = regions[regions.length - 1];
        if (last && last.end === at) last.end = at + BLOCK; else if (regions.length < 200) regions.push({ start: at, end: at + BLOCK });
      }
    }
  } finally { await fa.close(); await fb.close(); }
  return { kind: 'bytes', a: A, b: Bp, formats: [ka.name, kb.name], size: [sizeA, sizeB], identical: blocks === 0 && sizeA === sizeB, firstDifference: first, differingBlocks4K: blocks, regions: regions.map(r => ({ start: r.start, end: r.end, length: r.end - r.start })), scannedBytes: scan, ...(metadataNote ? { note: metadataNote } : {}), hint: first !== null ? `re_probe {file, offset:${first}} on each file shows the bytes around the first difference.` : undefined };
}

export async function report({ path: dir, out } = {}) {
  const scan = await scanProject({ path: dir });
  const graph = await buildGraph(dir);
  const name = scan.engines.find(e => e.details?.name)?.details?.name ?? path.basename(scan.root);
  const lines = [`# Architecture — ${name}`, '', `Generated by [ReversePort](https://github.com/laaielichter/reverseport) on ${new Date().toISOString().slice(0, 10)} from \`${scan.root}\`.`, ''];
  lines.push('## At a glance', '', `- **Engine / stack:** ${scan.engines.map(e => e.name).join(', ') || 'not detected'}`, `- **Files:** ${scan.files} (${(scan.totalBytes / MiB).toFixed(1)} MiB)`, `- **Languages:** ${Object.entries(scan.languages).map(([l, v]) => `${l} (${v.files} files, ${v.lines} lines)`).join(', ') || '—'}`, `- **Entry points:** ${scan.entryPoints.map(e => `\`${e.file}\``).join(', ') || '—'}`, '');
  lines.push('## Module graph', '', 'Most connected files (arrows point to what a file depends on):', '', '```mermaid', graphMermaid(graph, 40), '```', '');
  if (graph.cycles.length) lines.push('## Dependency cycles', '', ...graph.cycles.slice(0, 10).map(c => `- ${c.map(x => `\`${x}\``).join(' ↔ ')}`), '');
  const hubs = [...graph.nodes.keys()].map(k => ({ k, n: graph.inDegree.get(k) })).sort((x, y) => y.n - x.n).slice(0, 12).filter(x => x.n);
  if (hubs.length) lines.push('## Most used', '', '| File | Used by |', '|---|---|', ...hubs.map(h => `| \`${h.k}\` | ${h.n} |`), '');
  const scenes = scan.entryPoints.filter(e => /\.(tscn|unity|prefab)$/.test(e.file)).slice(0, 3);
  for (const s of scenes) {
    const sc = await readScene(path.join(scan.root, s.file)).catch(() => null);
    if (sc?.mermaid) lines.push(`## Scene: ${s.file}`, '', '```mermaid', sc.mermaid, '```', '');
  }
  const classes = [];
  for (const n of graph.nodes.values()) for (const c of n.sym?.classes ?? []) if (c.name) classes.push({ name: c.name, extends: c.extends, file: n.file, functions: n.sym.functions.length });
  if (classes.length) lines.push('## Classes', '', '| Class | Extends | File | Functions |', '|---|---|---|---|', ...classes.slice(0, 150).map(c => `| ${c.name} | ${c.extends ?? ''} | \`${c.file}\` | ${c.functions} |`), '');
  if (graph.orphans.length) lines.push('## Possibly unused', '', ...graph.orphans.slice(0, 40).map(o => `- \`${o}\``), '');
  const ext = [...graph.externals.entries()].sort((x, y) => y[1] - x[1]).slice(0, 25);
  if (ext.length) lines.push('## External dependencies', '', ...ext.map(([k, v]) => `- ${k} (${v})`), '');
  const dest = out ? path.resolve(out) : path.join(await workspaceDir('reports'), `${pascalCase(name)}-ARCHITECTURE.md`);
  await fs.mkdir(path.dirname(dest), { recursive: true });
  await fs.writeFile(dest, lines.join('\n'));
  return { file: dest, name, engines: scan.engines.map(e => e.name), files: scan.files, classes: classes.length, cycles: graph.cycles.length, entryPoints: scan.entryPoints, preview: lines.slice(0, 40).join('\n') };
}
