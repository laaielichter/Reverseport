// Names out of Go and Rust binaries, stripped or not, without a disassembler.
// Go: the build-info blob (Go version, module, dependencies, build settings) and the pclntab (every function name
// and source file path survive `-ldflags="-s -w"`). Rust: compiler version strings, panic-location paths (crate
// names and versions from the cargo registry, first-party source paths) and mangled symbol names.
import fs from 'node:fs/promises';
import { RPError, requireFile, MiB, compileMatcher, hex } from './util.mjs';

const MAX_WHOLE = 512 * MiB;
const MAX_FUNCTIONS = 5000000;
const TEXT_CAP = 300;

// ------------------------------------------------------------------------------------------------ small helpers
const clampLimit = (v, dflt = 50, max = 2000) => { const n = Number(v); return Number.isFinite(n) && v !== null && v !== undefined ? Math.max(1, Math.min(max, Math.floor(n))) : dflt; };
const clampOffset = v => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0; };
function page(list, offset, limit) {
  const items = list.slice(offset, offset + limit);
  return { total: list.length, offset, shown: items.length, truncated: offset + items.length < list.length, items };
}
const cut = s => (s.length > TEXT_CAP ? `${s.slice(0, TEXT_CAP)}… (+${s.length - TEXT_CAP} chars)` : s);
class Bad extends Error {}

/** Bounds-checked integer reads in a chosen byte order. 64-bit values must fit a JS safe integer. */
function reader(buf, little) {
  const need = (at, n) => { if (!(at >= 0) || at + n > buf.length) throw new Bad(`read of ${n} bytes at offset ${at} is outside the file`); };
  const r = {
    u8: at => { need(at, 1); return buf[at]; },
    u16: at => { need(at, 2); return little ? buf.readUInt16LE(at) : buf.readUInt16BE(at); },
    u32: at => { need(at, 4); return little ? buf.readUInt32LE(at) : buf.readUInt32BE(at); },
    i32: at => { need(at, 4); return little ? buf.readInt32LE(at) : buf.readInt32BE(at); },
    u64: at => { need(at, 8); const v = little ? buf.readBigUInt64LE(at) : buf.readBigUInt64BE(at); if (v > 9007199254740991n) throw new Bad(`64-bit value at offset ${at} is too large`); return Number(v); },
    word: (at, size) => (size === 8 ? r.u64(at) : r.u32(at)),
    /** NUL-terminated string, at most `max` bytes. */
    cstring: (at, max = 4096) => { need(at, 1); const end = buf.indexOf(0, at); if (end < 0 || end - at > max) throw new Bad(`unterminated string at offset ${at}`); return buf.toString('utf8', at, end); },
  };
  return r;
}

// ------------------------------------------------------------------------------------------------ containers
const ELF_MACHINES = { 3: 'x86', 8: 'mips', 20: 'ppc', 21: 'ppc64', 40: 'arm', 62: 'x86-64', 183: 'arm64', 243: 'riscv', 258: 'loongarch' };
const PE_MACHINES = { 0x14c: 'x86', 0x8664: 'x86-64', 0x1c0: 'arm', 0x1c4: 'arm', 0xaa64: 'arm64' };
const MACHO_CPUS = { 7: 'x86', 0x01000007: 'x86-64', 12: 'arm', 0x0100000c: 'arm64' };
const fixed = (buf, at, n) => { const raw = buf.subarray(at, at + n); const z = raw.indexOf(0); return raw.toString('latin1', 0, z < 0 ? raw.length : z); };

/** Just enough of ELF, PE and Mach-O to list sections: name, file offset, size, virtual address. */
function readContainer(buf) {
  const out = { format: 'unknown', arch: null, bits: null, little: true, sections: [], warnings: [] };
  try {
    if (buf.length >= 20 && buf.readUInt32BE(0) === 0x7f454c46) {
      const is64 = buf[4] === 2, little = buf[5] !== 2, r = reader(buf, little);
      Object.assign(out, { format: 'elf', bits: is64 ? 64 : 32, little, arch: ELF_MACHINES[r.u16(18)] ?? `machine ${r.u16(18)}` });
      // section header table: e_shoff, e_shentsize, e_shnum, e_shstrndx
      const shoff = is64 ? r.u64(0x28) : r.u32(0x20), entsize = r.u16(is64 ? 0x3a : 0x2e), count = r.u16(is64 ? 0x3c : 0x30), strndx = r.u16(is64 ? 0x3e : 0x32);
      if (!shoff || !count || entsize < (is64 ? 64 : 40)) return out;
      const sh = i => { const at = shoff + i * entsize; return is64 ? { name: r.u32(at), type: r.u32(at + 4), addr: r.u64(at + 0x10), offset: r.u64(at + 0x18), size: r.u64(at + 0x20) } : { name: r.u32(at), type: r.u32(at + 4), addr: r.u32(at + 0x0c), offset: r.u32(at + 0x10), size: r.u32(at + 0x14) }; };
      const strtab = strndx < count ? sh(strndx) : null;
      for (let i = 0; i < count; i++) {
        const s = sh(i);
        let name = '';
        try { if (strtab) name = r.cstring(strtab.offset + s.name, 256); } catch (e) { if (!(e instanceof Bad)) throw e; }
        if (s.type !== 8 && s.type !== 0) out.sections.push({ name, offset: s.offset, size: s.size, addr: s.addr }); // 8 = SHT_NOBITS: no bytes in the file
      }
    } else if (buf.length >= 0x40 && buf[0] === 0x4d && buf[1] === 0x5a) {
      const r = reader(buf, true), pe = r.u32(0x3c);
      if (r.u32(pe) !== 0x00004550) return out;
      const count = r.u16(pe + 6), optSize = r.u16(pe + 20), opt = pe + 24, magic = r.u16(opt);
      const imageBase = magic === 0x20b ? r.u64(opt + 24) : r.u32(opt + 28);
      Object.assign(out, { format: 'pe', bits: magic === 0x20b ? 64 : 32, arch: PE_MACHINES[r.u16(pe + 4)] ?? `machine ${hex(r.u16(pe + 4))}` });
      for (let i = 0; i < Math.min(count, 96); i++) {
        const at = opt + optSize + i * 40; // name[8], VirtualSize, VirtualAddress, SizeOfRawData, PointerToRawData
        out.sections.push({ name: fixed(buf, at, 8), offset: r.u32(at + 20), size: Math.min(r.u32(at + 8) || r.u32(at + 16), r.u32(at + 16)), addr: imageBase + r.u32(at + 12) });
      }
    } else if (buf.length >= 32 && [0xfeedface, 0xfeedfacf].includes(buf.readUInt32LE(0))) {
      const is64 = buf.readUInt32LE(0) === 0xfeedfacf, r = reader(buf, true);
      Object.assign(out, { format: 'macho', bits: is64 ? 64 : 32, arch: MACHO_CPUS[r.u32(4)] ?? `cpu ${hex(r.u32(4))}` });
      let at = is64 ? 32 : 28;
      for (let i = 0, n = Math.min(r.u32(16), 4096); i < n; i++) {
        const cmd = r.u32(at), size = r.u32(at + 4);
        if (size < 8) break;
        if (cmd === (is64 ? 0x19 : 1)) { // LC_SEGMENT_64 / LC_SEGMENT, followed by its section records
          const nsects = r.u32(at + (is64 ? 64 : 48));
          for (let k = 0; k < Math.min(nsects, 512); k++) {
            const s = at + (is64 ? 72 + k * 80 : 56 + k * 68);
            out.sections.push({ name: fixed(buf, s, 16), offset: r.u32(s + (is64 ? 48 : 40)), size: is64 ? r.u64(s + 40) : r.u32(s + 36), addr: is64 ? r.u64(s + 32) : r.u32(s + 32) });
          }
        }
        at += size;
      }
    } else if (buf.length >= 8 && buf.readUInt32BE(0) === 0xcafebabe && buf.readUInt32BE(4) < 32) {
      out.format = 'macho-universal';
      out.warnings.push('universal (fat) Mach-O: names are searched across all slices; section lookup is skipped');
    }
  } catch (e) { if (!(e instanceof Bad)) throw e; out.warnings.push(`section table not fully readable: ${e.message}`); }
  out.sections = out.sections.filter(s => s.offset < buf.length);
  return out;
}
const vaToOffset = (box, va) => { for (const s of box.sections) if (s.addr && va >= s.addr && va < s.addr + s.size) return s.offset + (va - s.addr); return -1; };

// ------------------------------------------------------------------------------------------------ Go build info
const BUILDINFO_MAGIC = Buffer.from('\xff Go buildinf:', 'latin1');

function readBuildInfo(buf, box) {
  const at = buf.indexOf(BUILDINFO_MAGIC);
  if (at < 0 || at + 32 > buf.length) return null;
  // 14-byte magic, pointer size, flags (bit 0 big-endian, bit 1 = strings stored inline, Go 1.18+)
  const ptrSize = buf[at + 14], flags = buf[at + 15];
  const info = { offset: at, pointerSize: ptrSize, goVersion: null, layout: flags & 2 ? 'inline strings (Go 1.18+)' : 'pointers (before Go 1.18)' };
  let modinfo = null;
  try {
    if (flags & 2) {
      let p = at + 32;
      // each string: unsigned LEB128 length (max 10 bytes), then the bytes
      const str = () => { let n = 0, mul = 1; for (let i = 0; ; i++) { if (i >= 10 || p >= buf.length) throw new Bad('bad varint in build info'); const b = buf[p++]; n += (b & 0x7f) * mul; mul *= 128; if (!(b & 0x80)) break; } if (n > 16 * MiB || p + n > buf.length) throw new Bad('build info string runs past the file'); p += n; return buf.toString('utf8', p - n, p); };
      info.goVersion = str(); modinfo = str();
    } else if (ptrSize === 4 || ptrSize === 8) {
      // two pointers to Go string headers (data pointer, length), in the binary's byte order
      const r = reader(buf, !(flags & 1));
      const str = ptrAt => { const head = vaToOffset(box, r.word(ptrAt, ptrSize)); if (head < 0) throw new Bad('pointer is outside every section'); const data = vaToOffset(box, r.word(head, ptrSize)), len = r.word(head + ptrSize, ptrSize); if (data < 0 || len > 16 * MiB || data + len > buf.length) throw new Bad('string is outside every section'); return buf.toString('utf8', data, data + len); };
      info.goVersion = str(at + 16); modinfo = str(at + 16 + ptrSize);
    }
  } catch (e) { if (!(e instanceof Bad)) throw e; info.note = `not resolved: ${e.message}`; }
  if (!info.goVersion && !(flags & 2)) info.goVersion = 'pre-1.18 layout, not resolved';
  // The module info is wrapped in two 16-byte sentinels.
  if (modinfo && modinfo.length >= 33 && modinfo[modinfo.length - 17] === '\n') modinfo = modinfo.slice(16, modinfo.length - 16);
  info.dependencies = []; info.settings = {};
  for (const line of (modinfo ?? '').split('\n').slice(0, 20000)) {
    // path <main package> | mod <module> <version> <sum> | dep <module> <version> <sum> | => <replacement> | build key=value
    const [kind, ...f] = line.split('\t');
    if (kind === 'path') info.mainPackage = f[0];
    else if (kind === 'mod') info.module = { path: f[0], version: f[1] ?? '', ...(f[2] ? { sum: f[2] } : {}) };
    else if (kind === 'dep') info.dependencies.push({ path: f[0], version: f[1] ?? '', ...(f[2] ? { sum: f[2] } : {}) });
    else if (kind === '=>' && info.dependencies.length) info.dependencies.at(-1).replacedBy = { path: f[0], version: f[1] ?? '', ...(f[2] ? { sum: f[2] } : {}) };
    else if (kind === 'build' && f[0]) { const eq = f[0].indexOf('='); if (eq > 0) info.settings[f[0].slice(0, eq)] = cut(f[0].slice(eq + 1).replace(/^"|"$/g, '')); }
  }
  return info;
}

// ------------------------------------------------------------------------------------------------ Go pclntab
const PCLN_LAYOUTS = { 0xfffffffb: ['1.2', 'Go 1.2–1.15'], 0xfffffffa: ['1.16', 'Go 1.16–1.17'], 0xfffffff0: ['1.18', 'Go 1.18–1.19'], 0xfffffff1: ['1.20', 'Go 1.20+'] };

function parsePclntab(buf, base, little) {
  const r = reader(buf, little);
  const layout = PCLN_LAYOUTS[r.u32(base)];
  // header: magic, two zero bytes, minimum instruction size (1, 2 or 4), pointer size
  const minLC = r.u8(base + 6), ptr = r.u8(base + 7);
  if (!layout || r.u8(base + 4) || r.u8(base + 5) || ![1, 2, 4].includes(minLC) || (ptr !== 4 && ptr !== 8)) throw new Bad('not a pclntab header');
  const word = i => r.word(base + 8 + i * ptr, ptr);
  const nfunc = word(0);
  if (nfunc < 1 || nfunc > MAX_FUNCTIONS) throw new Bad(`implausible function count ${nfunc}`);
  const t = { offset: base, layout: layout[1], pointerSize: ptr, minInstructionSize: minLC, functions: [], files: [], warnings: [] };
  let nameBase, funcBase, tabAt, entryOf, nfiles = 0, filesAt = -1;
  if (layout[0] === '1.2') {
    // functab right after nfunc: (entry pc, offset of the func record) as two pointers, everything relative to the table start
    nameBase = base; funcBase = base; tabAt = base + 8 + ptr;
  } else {
    // 1.16: nfunc, nfiles, then offsets of funcname table, cu table, file table, pc table, func table.
    // 1.18+: the same with textStart inserted after nfiles; function entries become 32-bit offsets from textStart.
    const skip = layout[0] === '1.16' ? 2 : 3;
    nfiles = word(1);
    if (skip === 3) t.textStart = word(2);
    nameBase = base + word(skip); filesAt = base + word(skip + 2); funcBase = tabAt = base + word(skip + 4);
  }
  const wide = layout[0] === '1.2' || layout[0] === '1.16';
  const step = wide ? ptr * 2 : 8;
  if (tabAt + nfunc * step > buf.length) throw new Bad('function table runs past the file');
  for (let i = 0; i < nfunc; i++) {
    const at = tabAt + i * step;
    const funcAt = funcBase + (wide ? r.word(at + ptr, ptr) : r.u32(at + 4));
    // func record: entry (pointer, or u32 offset from textStart since 1.18), then int32 name offset
    const entry = wide ? r.word(funcAt, ptr) : (t.textStart ?? 0) + r.u32(funcAt);
    const nameAt = nameBase + r.i32(funcAt + (wide ? ptr : 4));
    t.functions.push({ name: r.cstring(nameAt, 2048), entry, offset: nameAt });
  }
  try {
    if (layout[0] === '1.2') {
      // after the functab and its end pc: u32 offset of the file table = u32 count, then u32 offsets of the names (index 0 unused)
      const fileTab = base + r.u32(tabAt + nfunc * step + ptr);
      const n = Math.min(r.u32(fileTab), 200000);
      for (let i = 1; i < n; i++) { const at = base + r.u32(fileTab + i * 4); t.files.push({ path: r.cstring(at), offset: at }); }
    } else {
      // file names are NUL-terminated strings back to back; nfiles says how many
      let at = filesAt;
      for (let i = 0; i < Math.min(nfiles, 200000); i++) { const s = r.cstring(at); t.files.push({ path: s, offset: at }); at += Buffer.byteLength(s) + 1; }
    }
  } catch (e) { if (!(e instanceof Bad)) throw e; t.warnings.push(`source file table not fully readable: ${e.message}`); }
  if (!t.functions.some(f => /^[A-Za-z_][\w./%-]*\.[\w(*]/.test(f.name))) throw new Bad('no Go-style function names');
  return t;
}

function findPclntab(buf, box) {
  const tries = [];
  const attempt = (at, little) => { try { return parsePclntab(buf, at, little); } catch (e) { if (!(e instanceof Bad)) throw e; tries.push(e.message); return null; } };
  for (const s of box.sections) if (/^(\.gopclntab|__gopclntab)$/.test(s.name)) { const t = attempt(s.offset, box.little); if (t) return { ...t, foundBy: `section ${s.name}` }; }
  // No section of its own (PE, stripped section tables): search for the magic followed by its two zero bytes.
  let budget = 20000;
  for (const magic of Object.keys(PCLN_LAYOUTS).map(Number)) {
    for (const little of [true, false]) {
      const needle = Buffer.alloc(6); if (little) needle.writeUInt32LE(magic); else needle.writeUInt32BE(magic);
      for (let at = buf.indexOf(needle); at >= 0 && budget-- > 0; at = buf.indexOf(needle, at + 1)) { const t = attempt(at, little); if (t) return { ...t, foundBy: 'magic search' }; }
    }
  }
  return null;
}

// Top-level directories of the Go standard library (plus the toolchain-internal ones that appear in binaries).
const GO_STD = new Set('archive bufio builtin bytes cmp compress container context crypto database debug embed encoding errors expvar flag fmt go hash html image index internal io iter log maps math mime net os path plugin reflect regexp runtime slices sort strconv strings structs sync syscall testing text time unicode unique unsafe weak'.split(' '));

/** Package path of a Go symbol: up to the first dot after the last slash, ignoring generic arguments in brackets. */
export function goPackageOf(name) {
  const plain = name.replace(/^type[.:]\.?(eq|hash)\./, '');
  const bracket = plain.indexOf('[');
  const head = bracket >= 0 ? plain.slice(0, bracket) : plain;
  const dot = head.indexOf('.', head.lastIndexOf('/') + 1);
  if (dot <= 0) return '';
  // the linker escapes dots in the last path element as %2e (gopkg.in/yaml%2ev3)
  const pkg = head.slice(0, dot);
  if (!/^[\w./~%+-]+$/.test(pkg)) return ''; // "struct { … }" and other type expressions are not packages
  return pkg.replace(/%([0-9a-fA-F]{2})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
}
function goOrigin(pkg, mainModule) {
  if (!pkg) return 'other';
  if (pkg === 'main' || (mainModule && (pkg === mainModule || pkg.startsWith(`${mainModule}/`)))) return 'firstParty';
  if (pkg.startsWith('vendor/') || pkg.includes('/vendor/')) return 'vendor';
  const first = pkg.split('/')[0];
  if (first.includes('.')) return 'dependency';
  return GO_STD.has(first) ? 'stdlib' : 'firstParty';
}

const USER_IN_PATH = /(?:\/home\/|\/Users\/|[A-Za-z]:[\\/]Users[\\/])([^\\/]+)/;
function goBuildPaths(files, mainModule) {
  const paths = files.map(f => f.path).filter(p => p && !p.startsWith('<'));
  const absolute = paths.filter(p => /^(\/|[A-Za-z]:[\\/])/.test(p));
  const out = { trimmed: paths.length > 0 && absolute.length === 0 };
  const proc = absolute.find(p => /[\\/]src[\\/]runtime[\\/]proc\.go$/.test(p));
  if (proc) out.goroot = proc.replace(/[\\/]src[\\/]runtime[\\/]proc\.go$/, '');
  const mod = absolute.find(p => /[\\/]pkg[\\/]mod[\\/]/.test(p));
  if (mod) out.moduleCache = mod.slice(0, mod.search(/[\\/]pkg[\\/]mod[\\/]/)) + '/pkg/mod';
  const dirs = new Map();
  const own = [];
  for (const p of paths) {
    const isOwn = /^(\/|[A-Za-z]:[\\/])/.test(p) ? !(out.goroot && p.startsWith(out.goroot)) && !/[\\/]pkg[\\/]mod[\\/]/.test(p) && !/[\\/]vendor[\\/]/.test(p) : !!mainModule && p.startsWith(`${mainModule}/`);
    if (!isOwn) continue;
    own.push(p);
    const dir = p.replace(/[\\/][^\\/]*$/, '');
    dirs.set(dir, (dirs.get(dir) ?? 0) + 1);
  }
  out.firstPartyFiles = own.length;
  out.firstPartyDirs = [...dirs].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, 12).map(([dir, n]) => ({ dir: cut(dir), files: n }));
  const users = new Set();
  for (const p of absolute) { const m = USER_IN_PATH.exec(p); if (m) users.add(m[1]); }
  if (users.size) out.userNames = [...users].slice(0, 10).map(cut);
  return out;
}

function goAnswer(buf, box, info, table, { action, matches, limit, offset }) {
  const mainModule = info?.module?.path || null;
  const functions = table?.functions ?? [];
  const packages = new Map();
  const byOrigin = {};
  for (const f of functions) {
    f.package = goPackageOf(f.name); f.origin = goOrigin(f.package, mainModule);
    byOrigin[f.origin] = (byOrigin[f.origin] ?? 0) + 1;
    const p = packages.get(f.package) ?? { name: f.package || '(no package)', origin: f.origin, functions: 0 };
    p.functions++; packages.set(f.package, p);
  }
  const order = { firstParty: 0, dependency: 1, vendor: 2, stdlib: 3, other: 4 };
  const packageList = [...packages.values()].sort((a, b) => order[a.origin] - order[b.origin] || b.functions - a.functions || (a.name < b.name ? -1 : 1));
  const head = { language: 'go', container: { format: box.format, arch: box.arch, bits: box.bits } };
  const warnings = [...box.warnings, ...(table?.warnings ?? []), ...(table ? [] : ['no pclntab found: function and file names are not available']), ...(info ? [] : ['no build-info blob found: Go version and module list are not available'])];
  const warn = warnings.length ? { warnings } : {};
  if (action === 'functions') {
    const rows = functions.filter(f => matches(f.name)).map(f => ({ name: cut(f.name), package: cut(f.package), origin: f.origin, entry: hex(f.entry), offset: f.offset }));
    return { ...head, functions: page(rows, offset, limit), ...warn, next: 'entry is the virtual address of the function: give it to a disassembler, or use re_binary on the same file for sections and strings.' };
  }
  if (action === 'packages') {
    return { ...head, counts: { packages: packageList.length, byOrigin }, packages: page(packageList.filter(p => matches(p.name)).map(p => ({ ...p, name: cut(p.name) })), offset, limit), ...warn, next: 'Run re_gosym with action "functions" and match set to a package path to list its functions.' };
  }
  if (action === 'modules') {
    const mods = [...(info?.module ? [{ ...info.module, role: 'main' }] : []), ...(info?.dependencies ?? []).map(d => ({ ...d, role: 'dependency' }))];
    return { ...head, goVersion: info?.goVersion ?? null, modules: page(mods.filter(m => matches(m.path ?? '')), offset, limit), ...warn, next: 'Versions and sums are what `go version -m` prints: look the modules up to learn what the program is built from.' };
  }
  const paths = goBuildPaths(table?.files ?? [], mainModule);
  return {
    ...head,
    compiler: { goVersion: info?.goVersion ?? 'unknown (no build info)', ...(table ? { pclntabLayout: table.layout } : {}) },
    module: info?.module ?? null, ...(info?.mainPackage ? { mainPackage: info.mainPackage } : {}),
    dependencies: page((info?.dependencies ?? []).map(d => ({ path: d.path, version: d.version, ...(d.replacedBy ? { replacedBy: d.replacedBy.path } : {}) })), 0, Math.min(limit, 50)),
    settings: info?.settings ?? {},
    counts: { functions: functions.length, packages: packageList.length, sourceFiles: table?.files.length ?? 0, byOrigin },
    topFirstPartyPackages: packageList.filter(p => p.origin === 'firstParty').slice(0, 15).map(p => ({ name: cut(p.name), functions: p.functions })),
    buildPaths: paths,
    found: { ...(info ? { buildInfo: { offset: info.offset, layout: info.layout, ...(info.note ? { note: info.note } : {}) } } : {}), ...(table ? { pclntab: { offset: table.offset, pointerSize: table.pointerSize, foundBy: table.foundBy, ...(table.textStart !== undefined ? { textStart: hex(table.textStart) } : {}) } } : {}) },
    ...warn,
    next: 'Run re_gosym with action "packages" for every package, or "functions" with match (for example "main.") for names and addresses.',
  };
}

// ------------------------------------------------------------------------------------------------ Rust demangling
const RUST_PRIMITIVES = new Set('f16 f128 i8 i16 i32 i64 i128 isize u8 u16 u32 u64 u128 usize f32 f64 bool char str'.split(' '));
const LEGACY_ESCAPES = { SP: '@', BP: '*', RF: '&', LT: '<', GT: '>', LP: '(', RP: ')', C: ',' };

/** Legacy Rust mangling: _ZN <len><ident>… E, last ident "h" + 16 hex digits is the hash. Returns null when it is not that. */
export function demangleRustLegacy(symbol) {
  const m = /^_{1,2}ZN/.exec(symbol);
  if (!m) return null;
  let pos = m[0].length;
  const parts = [];
  while (pos < symbol.length && symbol[pos] !== 'E') {
    const digits = /^\d+/.exec(symbol.slice(pos, pos + 6));
    if (!digits) return null;
    const len = Number(digits[0]);
    pos += digits[0].length;
    if (!len || pos + len > symbol.length) return null;
    parts.push(symbol.slice(pos, pos + len)); pos += len;
  }
  if (symbol[pos] !== 'E' || parts.length < 2 || !/^h[0-9a-f]{16}$/.test(parts.at(-1))) return null;
  const hash = parts.pop().slice(1);
  const name = parts.map(part => {
    let s = part.startsWith('_$') ? part.slice(1) : part;
    // $LT$ $GT$ $u20$ … escapes, then ".." is the path separator
    s = s.replace(/\$([A-Za-z0-9]+)\$/g, (all, code) => LEGACY_ESCAPES[code] ?? (/^u[0-9a-f]{1,6}$/.test(code) ? String.fromCodePoint(Math.min(parseInt(code.slice(1), 16), 0x10ffff)) : all));
    return s.replace(/\.\./g, '::');
  }).join('::');
  const first = /^[<&*(\[ ]*(?:mut |const |dyn )*([A-Za-z_][A-Za-z0-9_]*)/.exec(name)?.[1] ?? null;
  return { name, hash, crate: first && RUST_PRIMITIVES.has(first) ? 'core' : first };
}

const V0_BASIC = { a: 'i8', b: 'bool', c: 'char', d: 'f64', e: 'str', f: 'f32', h: 'u8', i: 'isize', j: 'usize', l: 'i32', m: 'u32', n: 'i128', o: 'u128', s: 'i16', t: 'u16', u: '()', v: '...', x: 'i64', y: 'u64', z: '!', p: '_' };

/**
 * Rust v0 mangling (RFC 2603): paths, identifiers, generic arguments, basic and compound types, constants, back
 * references. Function-pointer and dyn-trait types are not decoded: the whole name then comes back as null.
 */
export function demangleRustV0(symbol) {
  const m = /^_{1,2}R/.exec(symbol);
  if (!m) return null;
  const s = symbol.slice(m[0].length).split(/[.$]/)[0]; // a ".llvm.…" suffix is not part of the name
  if (!/^[A-Za-z0-9_]+$/.test(s)) return null;
  let pos = 0, steps = 0, crate = null;
  const fail = () => { throw new Bad('v0'); };
  const next = () => (pos < s.length ? s[pos++] : fail());
  const eat = c => (s[pos] === c ? (pos++, true) : false);
  // base-62 number: digits 0-9 a-z A-Z ended by "_"; a bare "_" is 0, otherwise value + 1
  const base62 = () => { if (eat('_')) return 0; let x = 0; for (;;) { const c = next(); if (c === '_') return x + 1; const d = c >= '0' && c <= '9' ? c.charCodeAt(0) - 48 : c >= 'a' && c <= 'z' ? c.charCodeAt(0) - 87 : c >= 'A' && c <= 'Z' ? c.charCodeAt(0) - 29 : fail(); x = x * 62 + d; } }; // crate hashes are 64-bit: precision is lost above 2^53, which only matters for back references (always small)
  const ident = () => {
    const disambiguator = eat('s') ? base62() + 1 : 0;
    const punycode = eat('u');
    if (!(s[pos] >= '0' && s[pos] <= '9')) fail();
    let len = 0;
    if (!eat('0')) while (s[pos] >= '0' && s[pos] <= '9') { len = len * 10 + Number(s[pos++]); if (len > 4096) fail(); }
    eat('_');
    if (pos + len > s.length) fail();
    const text = s.slice(pos, pos + len); pos += len;
    return { name: punycode ? `{punycode:${text}}` : text, disambiguator }; // punycode identifiers are kept raw
  };
  const backref = parse => { const at = pos - 1, target = base62(); if (target >= at) fail(); const save = pos; pos = target; const out = parse(); pos = save; return out; };
  let depth = 0;
  const guard = () => { if (++steps > 20000) fail(); };
  // every nested path, type or constant goes through here: bounded depth (back references can loop)
  const nested = parse => { if (++depth > 120) fail(); try { return parse(); } finally { depth--; } };
  const path = value => nested(() => pathBody(value)), type = () => nested(typeBody), constant = () => nested(constantBody);
  function pathBody(value) {
    guard();
    const c = next();
    if (c === 'C') { const name = ident().name; crate ??= name; return name; }
    if (c === 'N') {
      const ns = next(), parent = path(value), id = ident();
      if (ns >= 'A' && ns <= 'Z') return `${parent}::{${ns === 'C' ? 'closure' : ns === 'S' ? 'shim' : ns}${id.name ? `:${id.name}` : ''}#${id.disambiguator}}`;
      return id.name ? `${parent}::${id.name}` : parent;
    }
    if (c === 'M' || c === 'X') { if (eat('s')) base62(); path(false); const t = type(); return c === 'M' ? `<${t}>` : `<${t} as ${path(false)}>`; }
    if (c === 'Y') { const t = type(); return `<${t} as ${path(false)}>`; }
    if (c === 'I') { const p = path(value), args = []; while (!eat('E')) { guard(); args.push(genericArg()); } return `${p}${value ? '::' : ''}<${args.join(', ')}>`; }
    if (c === 'B') return backref(() => path(value));
    return fail();
  }
  const genericArg = () => (eat('L') ? (base62(), "'_") : eat('K') ? constant() : type());
  function typeBody() {
    guard();
    const c = next();
    if (c === 'A') { const t = type(); return `[${t}; ${constant()}]`; }
    if (c === 'S') return `[${type()}]`;
    if (c === 'T') { const items = []; while (!eat('E')) { guard(); items.push(type()); } return items.length === 1 ? `(${items[0]},)` : `(${items.join(', ')})`; }
    if (c === 'R' || c === 'Q') { if (eat('L')) base62(); return `${c === 'R' ? '&' : '&mut '}${type()}`; }
    if (c === 'P') return `*const ${type()}`;
    if (c === 'O') return `*mut ${type()}`;
    if (c === 'B') return backref(type);
    if (c === 'F' || c === 'D') return fail(); // fn pointers and dyn traits: not decoded here
    if (c >= 'a' && c <= 'z') return V0_BASIC[c] ?? fail();
    pos--;
    return path(false);
  }
  function constantBody() {
    guard();
    if (eat('B')) return backref(constant);
    const t = next();
    if (t === 'p') return '_';
    if (!'abchijlmnostxy'.includes(t)) return fail();
    const negative = eat('n');
    let digits = '';
    for (;;) { const c = next(); if (c === '_') break; if (!/[0-9a-f]/.test(c)) fail(); digits += c; if (digits.length > 64) fail(); }
    const v = BigInt(`0x${digits || '0'}`);
    if (t === 'b') return v === 1n ? 'true' : v === 0n ? 'false' : fail();
    if (t === 'c') return v <= 0x10ffffn ? JSON.stringify(String.fromCodePoint(Number(v))).replace(/^"|"$/g, "'") : fail();
    return `${negative ? '-' : ''}${v}`;
  }
  try {
    const name = path(true);
    if (pos < s.length) path(false); // optional instantiating crate
    return pos === s.length ? { name, crate } : null; // crate: where the item (or its impl block) is defined
  } catch (e) { if (!(e instanceof Bad)) throw e; return null; }
}

// ------------------------------------------------------------------------------------------------ Rust scan
// The standard library and the crates it is built with (they are linked into every Rust program).
const RUST_STD = new Set('std core alloc proc_macro test panic_unwind panic_abort std_detect compiler_builtins rustc_demangle rustc_std_workspace_core unwind __rustc addr2line gimli object memchr miniz_oxide adler adler2 hashbrown libc cfg_if'.split(' '));
const PATH_CHARS = /[A-Za-z0-9_.+\-/\\:~@]/;

function scanRust(buf, box) {
  // Debug info repeats every dependency's relative file names (src/lib.rs …): bare source paths are not taken from there.
  const debug = box.sections.filter(sec => /^(\.z?debug_|__debug_)/.test(sec.name)).map(sec => [sec.offset, sec.offset + sec.size]);
  const inDebug = at => debug.some(([a, b]) => at >= a && at < b);
  const found = { commits: new Map(), versions: new Map(), crates: new Map(), stdCrates: new Set(), sources: new Map(), cargoHomes: new Set(), symbols: new Map() };
  const CHUNK = 8 * MiB, OVERLAP = 4096;
  const registry = /registry[\\/]src[\\/]([^\\/\x00-\x1f]{1,80})[\\/]([A-Za-z0-9_][A-Za-z0-9_-]*?)-(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]*?)?)[\\/]((?:[A-Za-z0-9_.-]+[\\/]){0,12}?[A-Za-z0-9_-]+\.rs)/g; // lazy: Rust strings sit back to back with no terminator
  const rustc = /rustc[\\/]([0-9a-f]{40})[\\/]library[\\/]([a-z_]+)[\\/]/g;
  const version = /rustc version (\d+\.\d+\.\d+[-\w.]*(?: \([0-9a-f]{7,12} \d{4}-\d{2}-\d{2}\))?)/g;
  const source = /(?:[A-Za-z]:)?[\\/]?(?:[A-Za-z0-9_.-]+[\\/]){0,16}?src[\\/](?:[A-Za-z0-9_-]+[\\/]){0,12}[A-Za-z0-9_-]+\.rs/g;
  const git = /git[\\/]checkouts[\\/]([A-Za-z0-9_][A-Za-z0-9_.-]*?)-[0-9a-f]{16}[\\/]([0-9a-f]{7,40})[\\/]/g;
  const legacy = /_?_ZN\d[A-Za-z0-9_$.]{1,1024}?17h[0-9a-f]{16}E/g; // one bounded run: the demangler checks the segments
  const v0 = /(?<![A-Za-z0-9_])_?_R[NCMXYI][A-Za-z0-9_]{3,2000}/g;
  for (let start = 0; start < buf.length; start += CHUNK) {
    const text = buf.toString('latin1', start, Math.min(buf.length, start + CHUNK + OVERLAP));
    let m;
    for (const re of [registry, rustc, version, source, git, legacy, v0]) re.lastIndex = 0;
    while ((m = rustc.exec(text))) { if (!found.commits.has(m[1])) found.commits.set(m[1], start + m.index); found.stdCrates.add(m[2]); }
    while ((m = version.exec(text))) if (!found.versions.has(m[1])) found.versions.set(m[1], start + m.index);
    while ((m = registry.exec(text))) {
      const key = `${m[2]}@${m[3]}`;
      const crate = found.crates.get(key) ?? { name: m[2], version: m[3], index: m[1], files: new Set(), offset: start + m.index };
      if (crate.files.size < 200) crate.files.add(m[4].replace(/\\/g, '/'));
      found.crates.set(key, crate);
      // walk back over path characters to recover the cargo home (it holds the build machine's user folder)
      let b = m.index;
      while (b > 0 && m.index - b < 200 && PATH_CHARS.test(text[b - 1])) b--;
      // the text before may be glued to it (no terminators): start at the drive letter or the first slash
      const run = text.slice(b, m.index).replace(/[\\/]$/, '').split('.rs').pop();
      const root = run.search(/[A-Za-z]:[\\/]/) >= 0 ? run.search(/[A-Za-z]:[\\/]/) : run.indexOf('/');
      if (root >= 0 && run.length - root > 1 && found.cargoHomes.size < 20) found.cargoHomes.add(run.slice(root));
    }
    while ((m = git.exec(text))) {
      const key = `${m[1]}@git ${m[2]}`;
      if (!found.crates.has(key)) found.crates.set(key, { name: m[1], version: `git ${m[2]}`, index: 'git checkout', files: new Set(), offset: start + m.index });
    }
    while ((m = source.exec(text))) {
      const p = m[0];
      if (inDebug(start + m.index)) continue;
      if (/registry[\\/]src[\\/]|rustc[\\/][0-9a-f]{40}|^[\\/]?(library|rustc)[\\/]|[\\/]\.cargo[\\/]|git[\\/]checkouts[\\/]/.test(p)) continue;
      // <crate>-<version>/src/ outside the registry: the standard library's own dependencies (/rust/deps/…) or a vendor folder
      const vendored = /(?:^|[\\/])([A-Za-z0-9_][A-Za-z0-9_-]*?)-(\d+\.\d+\.\d+[0-9A-Za-z.+-]*)[\\/]src[\\/](.+)$/.exec(p);
      if (vendored) {
        const key = `${vendored[1]}@${vendored[2]}`;
        const crate = found.crates.get(key) ?? { name: vendored[1], version: vendored[2], index: /^[\\/]rust[\\/]deps[\\/]/.test(p) ? 'rust/deps (dependency of the standard library)' : 'vendored', files: new Set(), offset: start + m.index };
        if (crate.files.size < 200) crate.files.add(vendored[3].replace(/\\/g, '/'));
        found.crates.set(key, crate);
        continue;
      }
      if (!found.sources.has(p) && found.sources.size < 20000) found.sources.set(p, start + m.index);
    }
    while ((m = legacy.exec(text))) if (!found.symbols.has(m[0]) && found.symbols.size < 500000) found.symbols.set(m[0], start + m.index);
    while ((m = v0.exec(text))) if (!found.symbols.has(m[0]) && found.symbols.size < 500000) found.symbols.set(m[0], start + m.index);
  }
  return found;
}

function rustAnswer(box, found, { action, matches, limit, offset }) {
  const crates = [...found.crates.values()].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : a.version < b.version ? -1 : 1));
  const depNames = new Set(crates.filter(c => !c.index.startsWith('rust/deps')).map(c => c.name.replace(/-/g, '_')));
  const symbols = [];
  for (const [raw, at] of found.symbols) {
    const isLegacy = /^_?_ZN/.test(raw);
    const d = isLegacy ? demangleRustLegacy(raw) : demangleRustV0(raw);
    if (!d && !isLegacy && !/^_?_R[NCMXYI][A-Za-z0-9_]*\d[A-Za-z_]/.test(raw)) continue; // random bytes that merely start with _R
    const crate = d?.crate ?? '';
    const origin = !d ? 'unknown' : depNames.has(crate) ? 'dependency' : RUST_STD.has(crate) || RUST_PRIMITIVES.has(crate) ? 'stdlib' : 'firstParty';
    symbols.push({ name: d ? cut(d.name) : cut(raw), demangled: d ? cut(d.name) : null, raw: cut(raw), mangling: isLegacy ? 'legacy' : 'v0', ...(d?.hash ? { hash: d.hash } : {}), crate, origin, offset: at });
  }
  const byOrigin = {};
  const perCrate = new Map();
  for (const s of symbols) { byOrigin[s.origin] = (byOrigin[s.origin] ?? 0) + 1; if (s.crate) { const c = perCrate.get(s.crate) ?? { name: s.crate, origin: s.origin, functions: 0 }; c.functions++; perCrate.set(s.crate, c); } }
  const order = { firstParty: 0, dependency: 1, stdlib: 2, unknown: 3 };
  const crateSymbols = [...perCrate.values()].sort((a, b) => order[a.origin] - order[b.origin] || b.functions - a.functions || (a.name < b.name ? -1 : 1));
  const head = { language: 'rust', container: { format: box.format, arch: box.arch, bits: box.bits } };
  const warn = box.warnings.length ? { warnings: box.warnings } : {};
  const crateRows = crates.map(c => ({ name: c.name, version: c.version, index: cut(c.index), files: c.files.size, offset: c.offset }));
  if (action === 'functions') {
    const rows = symbols.filter(s => matches(s.name) || matches(s.raw)).map(({ name, crate, ...rest }) => rest);
    return { ...head, functions: page(rows, offset, limit), ...(symbols.length ? {} : { note: 'No Rust symbol names survive in this file (stripped); crate names and source paths from panic messages are under action "modules" and "summary".' }), ...warn, next: 'offset is where the mangled name sits in the file; re_binary on the same file gives sections and strings.' };
  }
  if (action === 'packages') {
    return { ...head, counts: { cratesWithSymbols: crateSymbols.length, byOrigin }, packages: page(crateSymbols.filter(c => matches(c.name)), offset, limit), ...warn, next: 'Run re_gosym with action "functions" and match set to a crate name; action "modules" lists crates with versions.' };
  }
  if (action === 'modules') {
    return { ...head, modules: page(crateRows.filter(c => matches(c.name)), offset, limit), note: 'Crates come from panic-location paths under the cargo registry: a crate that never panics, or a build with remapped paths, leaves none.', ...warn, next: 'Look the crates up by name and version to learn what the program is built from.' };
  }
  const sources = [...found.sources].map(([p, at]) => ({ path: cut(p), offset: at }));
  const users = new Set();
  for (const p of [...found.cargoHomes, ...found.sources.keys()]) { const m = USER_IN_PATH.exec(p); if (m) users.add(m[1]); }
  return {
    ...head,
    compiler: { rustcVersion: [...found.versions.keys()][0] ?? 'unknown (no version string)', rustcCommits: [...found.commits].slice(0, 5).map(([commit, at]) => ({ commit, offset: at })), ...(found.stdCrates.size ? { stdCrates: [...found.stdCrates].sort() } : {}) },
    crates: page(crateRows, 0, limit),
    counts: { crates: crates.length, firstPartySources: sources.length, symbols: symbols.length, byOrigin },
    topFirstPartyPackages: crateSymbols.filter(c => c.origin === 'firstParty').slice(0, 15).map(c => ({ name: c.name, functions: c.functions })),
    originNote: 'firstParty = crates seen in symbols that are neither in a cargo registry path nor part of the standard library; a dependency that never panics leaves no path and lands here too.',
    firstPartySources: page(sources.filter(s => matches(s.path)), 0, Math.min(limit, 50)),
    buildPaths: { cargoHomes: [...found.cargoHomes].map(cut), ...(users.size ? { userNames: [...users].slice(0, 10).map(cut) } : {}) },
    ...warn,
    next: symbols.length ? 'Run re_gosym with action "functions" (match a crate or type name) for demangled symbols, "modules" for every crate.' : 'Symbols are stripped: run re_gosym with action "modules" for every crate, and re_binary for strings and sections.',
  };
}

// ------------------------------------------------------------------------------------------------ tool
const ACTIONS = ['summary', 'functions', 'packages', 'modules'];

export async function gosymTool({ file, action = 'summary', match, limit, offset } = {}) {
  if (!file) throw new RPError('INVALID_ARGUMENT', 'file is required: a Go or Rust executable or library (ELF, PE or Mach-O).');
  if (!ACTIONS.includes(action)) throw new RPError('INVALID_ARGUMENT', `action must be one of: ${ACTIONS.join(', ')}.`);
  const { abs, size } = await requireFile(file);
  if (size > MAX_WHOLE) throw new RPError('TOO_LARGE', 'Files over 512 MiB are not read whole. Run re_binary on the file for a header-level view.');
  const opts = { action, matches: compileMatcher(match), limit: clampLimit(limit), offset: clampOffset(offset) };
  const buf = await fs.readFile(abs);
  const box = readContainer(buf);
  const info = readBuildInfo(buf, box);
  const table = findPclntab(buf, box);
  if (info || table) return { file: abs, size, ...goAnswer(buf, box, info, table, opts) };
  const found = scanRust(buf, box);
  if (found.commits.size || found.versions.size || found.crates.size || [...found.symbols.keys()].some(s => demangleRustLegacy(s) || demangleRustV0(s))) return { file: abs, size, ...rustAnswer(box, found, opts) };
  throw new RPError('BAD_FORMAT', `No Go or Rust markers in this ${box.format === 'unknown' ? 'file (it is not ELF, PE or Mach-O either)' : `${box.format} file`}: no Go build info or pclntab, no rustc paths, cargo registry paths or Rust symbols. Run re_binary on it to identify the compiler and read its strings.`);
}
