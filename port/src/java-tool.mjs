// re_java: Java class files and Android DEX code to Java without Java, JADX or an Android SDK. Lists types, returns the
// source of one type or method, answers "who uses this", and exports everything as .java files that port_plan can read.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { RPError, statOrNull, readHead, MiB, compileMatcher, sha256, walk, toPosix } from './util.mjs';
import { workspaceDir, safeJoin, safeFileName, extractionName, isInside } from './workspace.mjs';
import { readZip, readZipEntry } from './archive.mjs';
import { parseAxml, parseArsc, manifestSummary } from './mobile.mjs';
import { parseClass, isClassFile } from './javaclass.mjs';
import { Dex, isDex } from './dex.mjs';
import { Decompiler } from './java.mjs';

const MAX_TOTAL = 1024 * MiB, MAX_ONE = 256 * MiB, MAX_CLASSES = 200000;
const cache = new Map(); // the last few files, so paging through one does not parse it again
const NATIVE = 0x100, INTERFACE = 0x200, ANNOTATION = 0x2000, ENUM = 0x4000;
/** Packages that come with an app but were not written for it. */
const LIBRARY = new RegExp(`^(${[
  'android', 'androidx', '_COROUTINE', 'kotlin', 'kotlinx', 'java', 'javax', 'jakarta', 'dagger', 'hilt_aggregated_deps', 'okhttp3', 'okio', 'retrofit2?', 'rx', 'io/reactivex', 'org/reactivestreams',
  'com/google/(android|firebase|common|gson|protobuf|errorprone|zxing|ads|ar|crypto|thirdparty|mlkit|flatbuffers|j2objc|auto)', 'com/android/(volley|billingclient|installreferrer|vending|tools)', 'com/facebook', 'com/squareup', 'com/bumptech/glide', 'com/airbnb/lottie', 'com/jakewharton',
  'com/unity3d', 'com/unity/(androidnotifications|purchasing)', 'com/epicgames', 'org/godotengine', 'com/badlogic', 'org/libsdl', 'org/cocos2dx', 'com/cocos', 'io/flutter', 'org/apache', 'org/json', 'org/jetbrains', 'org/intellij', 'org/slf4j', 'org/bouncycastle', 'org/koin', 'org/greenrobot', 'org/chromium', 'org/conscrypt', 'org/checkerframework', 'org/hamcrest', 'org/junit', 'junit', 'org/mockito', 'org/objectweb',
  'com/fasterxml', 'com/crashlytics', 'io/fabric', 'com/applovin', 'com/ironsource', 'com/vungle', 'com/chartboost', 'com/adcolony', 'com/mbridge', 'com/bytedance', 'com/inmobi', 'com/tapjoy', 'com/appsflyer', 'com/adjust/sdk', 'com/amplitude', 'com/onesignal', 'com/flurry', 'com/mixpanel', 'com/moat', 'com/iab', 'io/sentry', 'io/ktor', 'io/netty', 'io/grpc', 'coil', 'coil3', 'butterknife', 'bolts', 'timber', 'j\\$',
].join('|')})/`);
/** What an app without much Java is made of, by the files next to its code. */
const ELSEWHERE = [
  [/^assets\/bin\/Data\/Managed\/.*\.dll$/, 'This is a Unity (Mono) app: the game code is C# in assets/bin/Data/Managed (re_archive extract, then re_csharp).'],
  [/(^|\/)libil2cpp\.so$/, 'This is a Unity (IL2CPP) app: the game code is native in libil2cpp.so (re_archive extract, then re_il2cpp and re_native).'],
  [/(^|\/)libgodot_android\.so$|^assets\/project\.binary$/, 'This is a Godot app: the game is in assets/ (re_archive extract, then re_decode).'],
  [/(^|\/)libUE4\.so$|(^|\/)libUnreal\.so$/, 'This is an Unreal app: the game code is native in libUE4.so or libUnreal.so (re_native).'],
  [/(^|\/)libapp\.so$/, 'This is a Flutter app: the Dart code is compiled to native code in libapp.so (re_native).'],
  [/^assets\/index\.android\.bundle$/, 'This is a React Native app: the logic is JavaScript in assets/index.android.bundle (re_archive extract; Hermes bytecode starts with c6 1f bc 03).'],
  [/^assemblies\/.*\.(dll|blob)$/, 'This is a .NET (Xamarin or MAUI) app: the code is C# in assemblies/ (re_archive extract, then re_csharp).'],
];
const dotted = n => n.replace(/\//g, '.');
const failure = e => e instanceof RPError || e instanceof RangeError || e instanceof TypeError;

/** The classes of a file: into.get(name) → a function that returns the parsed class. The first of two equal names wins, as on Android. */
class Input {
  constructor() { this.get = new Map(); this.total = 0; this.paths = []; this.notes = []; this.damaged = []; this.resources = null; this.android = null; this.dex = false; this.double = 0; }
  add(name, make) {
    if (this.get.has(name)) { this.double++; return; }
    if (this.get.size >= MAX_CLASSES) throw new RPError('TOO_LARGE', `More than ${MAX_CLASSES} classes.`);
    let c;
    this.get.set(name, () => { if (c === undefined) { try { c = make(); } catch (e) { if (!failure(e)) throw e; c = null; this.damaged.push(name); } } return c; });
  }
  room(n) { this.total += n; if (this.total > MAX_TOTAL) throw new RPError('TOO_LARGE', `The classes take more than ${MAX_TOTAL / MiB} MiB. Unpack the file and give one of the parts.`); }
  code(buf, name, label) {
    if (isDex(buf)) { const d = new Dex(buf, label); this.dex = true; for (let i = 0; i < d.defs.n; i++) this.add(d.className(i), () => d.classDef(i)); return true; }
    if (!isClassFile(buf)) return false;
    let c = null;
    if (!name) { c = parseClass(buf); name = c.name; }
    if (!/(^|\/)(module|package)-info$/.test(name)) this.add(name, () => c ?? parseClass(buf));
    return true;
  }
  async zip(abs, depth = 0) {
    const { size } = await fs.stat(abs), { entries } = await readZip(abs, size), read = e => { this.room(e.size); return readZipEntry(abs, e, MAX_ONE); };
    if (!depth || !this.paths.length) this.paths = entries.map(e => e.path);
    const code = entries.filter(e => (/\.class$/.test(e.path) && !/^META-INF\//.test(e.path)) || /^classes\d*\.dex$/.test(e.path)), num = e => Number(/^classes(\d*)\.dex$/.exec(e.path)?.[1] || 0);
    code.sort((a, b) => num(a) - num(b));
    for (let i = 0; i < code.length; i += 32) {
      const part = code.slice(i, i + 32), bufs = await Promise.all(part.map(e => read(e).catch(x => { if (x.code !== 'BAD_FORMAT') throw x; this.damaged.push(e.path); return null; })));
      part.forEach((e, k) => { if (bufs[k] && !this.code(bufs[k], /\.class$/.test(e.path) ? e.path.slice(0, -6).replace(/^(BOOT-INF|WEB-INF)\/classes\//, '') : null, e.path)) this.damaged.push(e.path); });
    }
    const one = p => entries.find(e => e.path === p), arsc = one('resources.arsc'), manifest = one('AndroidManifest.xml');
    if (arsc && !this.resources) try { this.resources = parseArsc(await readZipEntry(abs, arsc, MAX_ONE)); } catch (e) { if (!failure(e)) throw e; this.notes.push(`resources.arsc was not read (${e.message}), so resource numbers keep no name.`); }
    if (manifest && !this.android) try { const b = await readZipEntry(abs, manifest, 32 * MiB); if (b.readUInt16LE(0) === 3) this.android = manifestSummary(parseAxml(b).root, { resolve: this.resources?.resolve }); } catch (e) { if (!failure(e)) throw e; }
    // .aar holds classes.jar; .xapk, .apks and .apkm hold the parts of one app.
    const inner = depth || code.length ? [] : entries.filter(e => /^(classes\.jar|libs\/[^/]+\.jar)$|\.apk$/.test(e.path)).sort((a, b) => /config\.|split_/.test(a.path) - /config\.|split_/.test(b.path) || b.size - a.size).slice(0, 24);
    if (!inner.length) return;
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'reverseport-java-'));
    try { for (const [i, e] of inner.entries()) { const f = path.join(tmp, `${i}.zip`); await fs.writeFile(f, await read(e)); try { await this.zip(f, depth + 1); } catch (x) { if (x.code !== 'BAD_FORMAT') throw x; this.damaged.push(e.path); } } } finally { await fs.rm(tmp, { recursive: true, force: true }); }
  }
}

async function load(abs, st) {
  const into = new Input();
  if (st.isDirectory()) {
    const { files } = await walk(abs, { maxFiles: 50000, ignore: new Set() }), code = files.filter(f => /\.(class|dex)$/i.test(f.rel));
    if (!code.length) {
      const packs = files.filter(f => /\.(apk|jar|aar|war|xapk|apks|apkm)$/i.test(f.rel)).map(f => f.rel);
      if (packs.length === 1) { await into.zip(path.join(abs, packs[0])); return into; }
      throw new RPError(packs.length ? 'INVALID_ARGUMENT' : 'NOT_FOUND', packs.length ? `${abs} holds several files with Java code; give one: ${packs.slice(0, 20).join(', ')}.` : `No .class, .dex, .jar or .apk file in ${abs}.`);
    }
    into.paths = files.map(f => toPosix(f.rel));
    for (const f of code) { into.room(f.size); if (f.size > MAX_ONE) throw new RPError('TOO_LARGE', `${f.rel} is over ${MAX_ONE / MiB} MiB.`); try { if (!into.code(await fs.readFile(f.abs), null, f.rel)) into.damaged.push(f.rel); } catch (e) { if (!failure(e)) throw e; into.damaged.push(f.rel); } }
    return into;
  }
  const head = await readHead(abs, 16);
  if (head.length >= 4 && head.readUInt32BE(0) === 0x504b0304) { await into.zip(abs); return into; }
  if (st.size > MAX_ONE) throw new RPError('TOO_LARGE', `${path.basename(abs)} is over ${MAX_ONE / MiB} MiB.`);
  if (!into.code(await fs.readFile(abs), null, path.basename(abs))) throw new RPError('BAD_FORMAT', `${path.basename(abs)} is not a .class, .dex, .jar, .aar, .war, .apk or .xapk file.`);
  return into;
}

async function open(file) {
  const abs = path.resolve(String(file ?? '')), st = file ? await statOrNull(abs) : null;
  if (!st) throw new RPError('NOT_FOUND', `file not found: ${abs}`);
  const key = `${abs}|${st.mtimeMs}|${st.size}`;
  let hit = cache.get(key);
  if (hit && !st.isDirectory()) return hit;
  const input = await load(abs, st);
  if (!input.get.size) {
    const why = ELSEWHERE.filter(([re]) => input.paths.some(p => re.test(p))).map(x => x[1]);
    throw new RPError('NOT_FOUND', `No Java or Kotlin code in ${path.basename(abs)}${input.damaged.length ? ` that can be read (damaged or encrypted: ${input.damaged.slice(0, 5).join(', ')})` : ''}.${why.length ? ` ${why.join(' ')}` : ''}`);
  }
  const res = input.resources, dec = new Decompiler(n => input.get.get(n)?.() ?? null, { resource: res && (id => { const n = res.nameOf(id), t = res.typeOf(id); return n && t ? `R.${t}.${n}` : null; }) });
  dec.names = [...input.get.keys()].filter(n => dec.world.get(n));
  hit = { abs, size: st.size, input, dec, isDir: st.isDirectory() };
  hit.tops = dec.names.filter(n => !dec.place(n).outer && !dec.helper(dec.world.get(n)));
  // In a library everything is its own code; an app carries libraries, which are left out unless asked for.
  const app = input.android?.package?.replace(/\./g, '/');
  const isLib = n => LIBRARY.test(n) && !(app && n.startsWith(`${app}/`));
  hit.library = input.dex && hit.tops.some(n => !isLib(n)) ? isLib : () => false;
  cache.clear(); cache.set(key, hit); // one file at a time: an app can take hundreds of MiB
  return hit;
}

const typeName = (a, n) => { const out = []; let top = n; for (let i = 0; i < 40; i++) { const p = a.dec.place(n); if (!p.outer) { top = n; break; } out.unshift(p.simple); n = p.outer; top = n; } return [dotted(top), ...out].join('.'); };
const kindOf = c => (c.flags & ANNOTATION ? 'annotation' : c.flags & INTERFACE ? 'interface' : c.flags & ENUM ? 'enum' : c.sup === 'java/lang/Record' ? 'record' : 'class');
/** The Android class a type derives from, walking up through the app's own bases. */
function androidBase(a, c) { for (let i = 0; c && i < 30; i++) { if (/^androidx?\//.test(c.sup ?? '')) return c.sup.slice(c.sup.lastIndexOf('/') + 1).replace(/\$/g, '.'); c = a.dec.world.get(c.sup); } return null; }
/** R and its inner classes only number the resources; the numbers are shown by name where the code uses them. */
const isR = n => /(^|\/)R$/.test(n);
const quality = s => ({ methods: s.methods, rebuilt: s.methods - s.failed, notRebuilt: s.failed });
const page = (rows, offset, limit) => ({ matched: rows.length, offset, items: rows.slice(offset, offset + limit), ...(offset + limit < rows.length ? { nextOffset: offset + limit } : {}) });
function lines(text, offset, limit) {
  const all = text.replace(/\n$/, '').split('\n'), part = all.slice(offset, offset + limit);
  return { source: part.join('\n'), lines: { total: all.length, from: offset + 1, to: offset + part.length, ...(offset + part.length < all.length ? { nextOffset: offset + part.length } : {}) } };
}
/** Top-level types the call is about: those of the app, or all of them. */
function chosen(a, { match, libraries }) {
  const ok = match ? compileMatcher(match) : () => true, hit = n => ok(dotted(n)) || (match && ok(n));
  const own = a.tops.filter(n => (libraries || !a.library(n)) && (match || !isR(n)) && hit(n));
  // A filter that only fits a library means the library.
  return own.length || !match || libraries ? own : a.tops.filter(hit);
}

function findType(a, name) {
  const want = String(name).replace(/[/$]/g, '.').toLowerCase(), all = a.names ??= a.dec.names.filter(n => a.dec.place(n).kind !== 'anon').map(n => [n, typeName(a, n)]);
  const exact = all.filter(([n, p]) => p === String(name) || dotted(n) === String(name) || n === String(name)), hit = exact.length ? exact : all.filter(([n, p]) => p.toLowerCase() === want || n.replace(/[/$]/g, '.').toLowerCase() === want);
  let tail = hit.length ? hit : all.filter(([, p]) => p.toLowerCase().endsWith(`.${want}`));
  if (tail.length > 1) { const own = tail.filter(([n]) => !a.library(n)); if (own.length) tail = own; }
  if (tail.length === 1) return tail[0][0];
  if (tail.length > 1) throw new RPError('INVALID_ARGUMENT', `"${name}" is ambiguous: ${tail.slice(0, 12).map(x => x[1]).join(', ')}. Give the full name.`);
  const near = all.filter(([, p]) => p.toLowerCase().includes(want)).slice(0, 8).map(x => x[1]);
  throw new RPError('NOT_FOUND', `No type ${name} in this file.${near.length ? ` Close: ${near.join(', ')}.` : ' re_java {file, match} lists the types.'}`);
}

function listTypes(a, { match, libraries, limit, offset }) {
  const rows = [], bases = {}, list = chosen(a, { match, libraries }), libs = {};
  for (const n of list) {
    const c = a.dec.world.get(n), base = androidBase(a, c), jni = c.methods.filter(m => m.flags & NATIVE).length;
    if (base) bases[base] = (bases[base] ?? 0) + 1;
    const inner = a.dec.children(n).filter(k => a.dec.place(k).kind === 'member').length;
    rows.push({ type: dotted(n), kind: kindOf(c), ...(base ? { android: base } : {}), methods: c.methods.length, fields: c.fields.length, ...(inner ? { inner } : {}), ...(jni ? { native: jni } : {}) });
  }
  let skipped = 0;
  if (!libraries) for (const n of a.tops) if (a.library(n)) { skipped++; const k = dotted(n.split('/').slice(0, 2).join('/')); libs[k] = (libs[k] ?? 0) + 1; }
  const top = o => Object.fromEntries(Object.entries(o).sort((x, y) => y[1] - x[1]).slice(0, 12));
  return { types: a.tops.length, ...(skipped ? { libraryTypes: skipped, libraryPackages: top(libs) } : {}), ...(Object.keys(bases).length ? { androidBases: top(bases) } : {}), ...page(rows, offset, limit) };
}

/** Which methods load a text, call a method, or touch a field or type whose name matches. */
function findUses(a, { match, libraries, limit, offset }) {
  if (!match) throw new RPError('INVALID_ARGUMENT', 'action "uses" needs match: part of a text, or a name such as "SharedPreferences" or "Player.takeDamage".');
  const ok = compileMatcher(match), known = new Map(), hits = new Map(), { dec } = a;
  const test = (kind, name) => { const k = `${kind}|${name}`; let r = known.get(k); if (r === undefined) known.set(k, r = ok(name) || (kind !== 'text' && ok(name.split(/[.$]/).slice(-2).join('.')))); return r; };
  const plain = d => dotted(d.replace(/^\[+/, '').replace(/^L|;$/g, ''));
  const place = (n, m) => {
    // Code in lambdas and anonymous classes belongs to the method the author wrote.
    let name = /^lambda\$(.+)\$[\da-f]*\$?\d*$/.exec(m)?.[1] ?? m;
    for (let i = 0; i < 40 && dec.place(n).kind === 'anon'; i++) { const c = dec.world.get(n), p = dec.place(n); if (c.enclosing?.name) name = c.enclosing.name; n = p.outer; }
    return `${typeName(a, n)}.${name === '<init>' ? dec.place(n).simple : name === '<clinit>' ? 'static {}' : name.replace(/^lambda\$(.+?)\$.*$/, '$1')}`;
  };
  const hit = (n, m, kind, name, writes) => { if (name === null || !test(kind, name)) return; const at = place(n, m), key = `${at}|${kind}|${name}|${writes}`, h = hits.get(key); if (h) h.count++; else hits.set(key, { in: at, kind, uses: name.length > 160 ? `${name.slice(0, 160)}…` : name, ...(writes ? { writes: true } : {}), count: 1 }); };
  const one = (n, m, x) => {
    const v = x.a, op = x.op;
    if (typeof v === 'string') { if (op === 'const-string') hit(n, m, 'text', v, false); else if (/^(new|const-class|check-cast|instance-of|instanceof|checkcast|anewarray|multianewarray|filled-new-array)/.test(op) && /[L;]/.test(v)) hit(n, m, 'type', plain(v), false); } else if (v && typeof v === 'object') {
      if (v.own) hit(n, m, /^(invoke)/.test(op) ? 'call' : 'field', `${plain(v.own)}.${v.name === '<init>' ? 'new' : v.name}`, /^(put|[is]put)/.test(op));
      else if (v.boot) for (const arg of v.boot.args ?? []) { if (arg.t === 'handle') { if (!/^lambda\$/.test(arg.v.name)) hit(n, m, 'call', `${plain(arg.v.own)}.${arg.v.name}`, false); } else if (typeof arg.v === 'string' && arg.t === 'Ljava/lang/String;') hit(n, m, 'text', arg.v.replace(/[\u0001\u0002]/g, '…'), false); } else if (typeof v.v === 'string') hit(n, m, v.t === 'class' ? 'type' : 'text', v.t === 'class' ? plain(v.v) : v.v, false);
    }
  };
  const topOf = n => { for (let i = 0; i < 40 && dec.place(n).outer; i++) n = dec.place(n).outer; return n; };
  let unread = 0;
  for (const n of dec.names) {
    if (!libraries && a.library(n) || isR(topOf(n))) continue;
    const c = dec.world.get(n);
    for (const f of c.fields) if (typeof f.value?.v === 'string') hit(n, f.name, 'text', f.value.v, false);
    for (const m of c.methods) { let code; try { code = m.code(); } catch (e) { if (!failure(e)) throw e; unread++; continue; } if (code) for (const x of code.insns) one(n, m.name, x); }
  }
  return { match: String(match), ...(unread ? { unreadMethods: unread } : {}), ...page([...hits.values()], offset, limit) };
}

async function exportAll(a, { out, match, libraries }) {
  const root = out ? path.resolve(out) : await workspaceDir('java', extractionName(a.abs, sha256(`${a.abs}:${a.size}`)));
  if (isInside(a.abs, root) || (a.isDir && isInside(root, a.abs))) throw new RPError('INVALID_ARGUMENT', 'Choose an out folder outside the build: originals stay untouched.');
  const MARK = '.reverseport-java', have = await fs.readdir(root).catch(() => []);
  if (have.length && !have.includes(MARK)) throw new RPError('OUTPUT_NOT_EMPTY', `${root} is not empty. Choose an empty or new folder.`);
  const list = chosen(a, { match, libraries });
  if (!list.length) throw new RPError('NOT_FOUND', match ? `No type matches ${match}.` : 'This file has no types of its own.');
  await fs.mkdir(root, { recursive: true }); await fs.writeFile(path.join(root, MARK), `${path.basename(a.abs)}\n`);
  const sum = { methods: 0, failed: 0 }, failures = [], skipped = [], taken = new Set();
  let files = 0, linesOut = 0;
  for (const n of list) {
    let s;
    try { s = a.dec.source(n); } catch (e) { if (!failure(e)) throw e; skipped.push({ type: dotted(n), reason: e.message }); continue; }
    sum.methods += s.stats.methods; sum.failed += s.stats.failed; failures.push(...s.failures);
    const parts = n.split('/').map(p => safeFileName(p, 'p').name), base = parts.join('/');
    let rel = `${base}.java`;
    for (let k = 2; taken.has(rel.toLowerCase()); k++) rel = `${base}.${k}.java`; // names that differ only in case
    taken.add(rel.toLowerCase());
    const dest = safeJoin(root, rel);
    await fs.mkdir(path.dirname(dest), { recursive: true }); await fs.writeFile(dest, s.text);
    files++; linesOut += s.text.split('\n').length - 1;
  }
  const libs = libraries ? 0 : a.tops.filter(a.library).length;
  return { out: root, files, lines: linesOut, quality: quality(sum), ...(libs && !match ? { libraryTypesLeftOut: libs } : {}), ...(failures.length ? { notRebuilt: failures.slice(0, 20), notRebuiltTotal: failures.length } : {}), ...(skipped.length ? { skippedTypes: skipped.slice(0, 20) } : {}), nextCall: { tool: 're_symbols', arguments: { path: root } } };
}

/** A damaged file is an answer (BAD_FORMAT), not a crash. */
export async function javaTool(args = {}) {
  try { return await run(args); } catch (e) { if (e instanceof RangeError) throw new RPError('BAD_FORMAT', `The file is damaged or cut off: ${e.message}`); throw e; }
}
async function run({ file, action, type, member, match, libraries = false, out, limit, offset }) {
  const a = await open(file), { input, dec } = a, skip = Math.max(0, offset | 0);
  const act = action ?? (type || member ? 'source' : out ? 'export' : 'types'), app = input.android;
  const head = { file: a.abs, code: input.dex ? 'Android DEX' : 'Java class files', ...(app?.package ? { package: app.package, ...(app.launcherActivity ? { startsAt: app.launcherActivity } : {}), ...(app.application?.name ? { application: app.application.name } : {}) } : {}) };
  const notes = [...input.notes];
  if (act === 'types' || act === 'export') {
    notes.push(...ELSEWHERE.filter(([re]) => input.paths.some(p => re.test(p))).map(x => x[1]));
    const own = a.tops.filter(n => !a.library(n)), short = own.filter(n => n.slice(n.lastIndexOf('/') + 1).length <= 2).length;
    if (own.length > 20 && short > own.length * 0.3) notes.push('Many names are one or two letters: the build was obfuscated (R8 or ProGuard). The original names are not in the file; start from texts with action "uses".');
    if (input.double) notes.push(`${input.double} classes are in the file more than once; the first is shown, as Android loads it.`);
  }
  const done = r => ({ ...head, action: act, ...r, ...(input.damaged.length ? { damaged: input.damaged.slice(0, 10), damagedTotal: input.damaged.length } : {}), ...(notes.length ? { notes } : {}) });
  if (act === 'types') return done({ ...listTypes(a, { match, libraries, limit: limit ?? 60, offset: skip }), next: 're_java {file, type} returns the Java of one type (member narrows it); action "uses" finds who uses a name or text; action "export" writes everything.' });
  if (act === 'uses') return done(findUses(a, { match, libraries, limit: limit ?? 50, offset: skip }));
  if (act === 'export') return done(await exportAll(a, { out, match, libraries }));
  if (!type && !member) throw new RPError('INVALID_ARGUMENT', 'action "source" needs type (or member).');
  const max = limit ?? 400, name = type ? findType(a, type) : null, top = name && dec.top(name);
  if (member) {
    const want = String(member).toLowerCase(), sum = { methods: 0, failed: 0 }, parts = [], within = n => { for (let i = 0; n && i < 40; i++) { if (n === name) return true; n = dec.place(n).outer; } return false; };
    const at = new Map(); // top-level type → the names of its methods that match
    for (const n of dec.names) {
      if (name ? !within(n) : !libraries && a.library(n) || isR(n)) continue;
      for (const m of dec.world.get(n).methods) if (m.name.toLowerCase() === want || (m.name === '<init>' && dec.place(n).simple.toLowerCase() === want)) { const t = dec.top(n), l = at.get(t) ?? at.set(t, new Set()).get(t); l.add(m.name === '<init>' ? dec.place(n).simple : m.name); }
    }
    let found = 0;
    for (const [t, only] of [...at].slice(0, 40)) for (const o of only) { const s = dec.source(t, { only: o }); if (!s.found) continue; found += s.found; sum.methods += s.stats.methods; sum.failed += s.stats.failed; parts.push(s.text.trimEnd()); }
    if (!found) throw new RPError('NOT_FOUND', `No method ${member}${type ? ` in ${type}` : ''}. re_java {file, type} shows the whole type.`);
    return done({ member, matched: found, ...(at.size > 40 ? { typesLeftOut: at.size - 40 } : {}), quality: quality(sum), ...lines(parts.join('\n\n'), skip, max) });
  }
  const s = dec.source(top);
  // An inner type stands in the file of its outer type: start reading there.
  let from = skip;
  if (name !== top) { const at = s.text.split('\n').findIndex(l => new RegExp(`\\b(class|interface|enum|record) ${dec.place(name).simple.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`).test(l)); if (at > 0 && offset === undefined) from = at; }
  return done({ type: typeName(a, name), ...(name !== top ? { inFileOf: dotted(top) } : {}), quality: quality(s.stats), ...(s.failures.length ? { notRebuilt: s.failures.slice(0, 40) } : {}), ...lines(s.text, from, max) });
}
