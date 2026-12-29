#!/usr/bin/env node
// Builds java-types-*.txt: what re_java knows of the Java and Android class libraries, so that it can leave out casts,
// name generic types and tell which conversions need one. Facts only: names, supertypes and generic signatures.
//
//   jimage extract --dir jrt --include 'regex:.*java\.base.*' $JAVA_HOME/lib/modules
//   node port/knowledge/build-java-types.mjs jrt/java.base [android.jar …]
//
// One line per class:  name flags super interfaces signature sam   (flags: i interface, f final; - for nothing;
//                      sam: name and descriptor of the one method a lambda for this interface implements)
// under it one line per method that returns something generic or takes a variable number of arguments:
//                     " " name descriptor signature|- [v]
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseClass, parseDesc } from '../src/javaclass.mjs';
import { readZip, readZipEntry } from '../src/archive.mjs';

const PACKAGES = /^(java\/(lang|io|util|util\/(concurrent|concurrent\/atomic|concurrent\/locks|function|stream|regex|zip|jar)|net|nio|nio\/(file|file\/attribute|charset|channels)|text|time|time\/(format|temporal)|math|security|lang\/(reflect|ref|annotation|invoke))|javax\/net\/ssl|javax\/crypto|javax\/crypto\/spec|android\/.*)\/[^/]+$/;
const sources = [];
const [jrt, ...jars] = process.argv.slice(2);
const walk = d => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { const f = path.join(d, e.name); if (e.isDirectory()) walk(f); else if (e.name.endsWith('.class') && PACKAGES.test(path.relative(jrt, f).slice(0, -6))) sources.push(fs.readFileSync(f)); } };
walk(jrt);
for (const jar of jars) for (const e of (await readZip(jar, fs.statSync(jar).size)).entries) if (/^android\/.*\.class$/.test(e.path)) sources.push(await readZipEntry(jar, e, 1 << 24));

const all = new Map(sources.map(b => { const c = parseClass(b); return [c.name, c]; }));
const innerOf = c => c.inner.find(i => i.name === c.name);
const visible = c => { for (let x = c; x;) { const i = innerOf(x); if (i) { if (!i.outer || !(i.flags & 5)) return false; x = all.get(i.outer); if (!x) return false; } else return !!(x.flags & 1); } return false; };
const abstracts = (n, seen = new Map(), done = new Set()) => { const c = all.get(n); if (!c || !(c.flags & 0x200)) return seen; for (const m of c.methods) { const k = m.name + m.desc.slice(0, m.desc.indexOf(')')); if (m.flags & 8 || /^(equals\(Ljava\/lang\/Object;|hashCode\(|toString\()$/.test(k)) continue; if (done.has(k)) continue; done.add(k); if (m.flags & 0x400) seen.set(k, m.name + m.desc); } for (const i of c.ifs) abstracts(i, seen, done); return seen; };
const sam = c => { const s = c.flags & 0x200 ? [...abstracts(c.name).values()] : []; return s.length === 1 ? s[0] : '-'; };
const out = [];
for (const c of [...all.values()].filter(visible).sort((a, b) => (a.name < b.name ? -1 : 1))) {
  // Hidden parents are skipped: what a program can name is the first public one.
  let sup = c.sup; const ifs = [...c.ifs];
  while (sup && all.has(sup) && !visible(all.get(sup))) { ifs.push(...all.get(sup).ifs); sup = all.get(sup).sup; }
  const sig = sup === c.sup ? c.sig : null;
  out.push([c.name, `${c.flags & 0x200 ? 'i' : ''}${c.flags & 0x10 ? 'f' : ''}` || '-', !sup || sup === 'java/lang/Object' ? '-' : sup, [...new Set(ifs)].join() || '-', sig ?? '-', sam(c)].join(' ').replace(/( -)+$/, ''));
  if (c.name.startsWith('android/')) continue;
  for (const m of c.methods) {
    if (!(m.flags & 5) || m.flags & 0x1040 || m.name === '<init>' && !(m.flags & 0x80)) continue;
    const generic = m.sig && /[<T]/.test(m.sig.slice(m.sig.lastIndexOf(')') + 1)) && parseDesc(m.desc).ret[0] !== 'V' && m.sig.slice(m.sig.lastIndexOf(')') + 1) !== parseDesc(m.desc).ret;
    if (generic || m.flags & 0x80) out.push(` ${m.name} ${m.desc} ${generic ? m.sig.replace(/\^.*$/, '') : '-'}${m.flags & 0x80 ? ' v' : ''}`);
  }
}
// In parts: the Claude plugin directory takes no file over 256 KiB. A part starts at a class.
const dir = path.dirname(fileURLToPath(import.meta.url)), parts = [''];
for (const l of out) { if (l[0] !== ' ' && parts[parts.length - 1].length > 230 * 1024) parts.push(''); parts[parts.length - 1] += `${l}\n`; }
for (const n of fs.readdirSync(dir)) if (/^java-types-\d+\.txt$/.test(n)) fs.rmSync(path.join(dir, n));
parts.forEach((p, i) => fs.writeFileSync(path.join(dir, `java-types-${i + 1}.txt`), p));
console.log(`${out.filter(l => l[0] !== ' ').length} classes, ${out.filter(l => l[0] === ' ').length} methods, ${parts.length} files`);
