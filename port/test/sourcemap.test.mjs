// Tests for port/src/sourcemap.mjs. Every map is built here in code; the VLQ strings in the decoder test are
// written out by hand from the source map revision 3 rules, the others come from the small encoder below.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tempDir } from './helpers.mjs';

const home = await tempDir('rp-sourcemap-home-');
process.env.REVERSEPORT_HOME = home;
const { sourcemapTool, decodeMappings, normalizeSourceName } = await import('../src/sourcemap.mjs');

const B64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const vlq = n => { let v = n < 0 ? (-n << 1) | 1 : n << 1, s = ''; do { let d = v & 31; v >>>= 5; if (v) d |= 32; s += B64[d]; } while (v); return s; };
/** lines: array of lines, each an array of absolute segments [genCol, source, origLine, origCol, name?]. */
function encode(lines) {
  let ps = 0, pl = 0, pc = 0, pn = 0;
  return lines.map(segments => {
    let pg = 0;
    return segments.map(([g, s, l, c, n]) => {
      let out = vlq(g - pg); pg = g;
      if (s !== undefined) { out += vlq(s - ps) + vlq(l - pl) + vlq(c - pc); ps = s; pl = l; pc = c; }
      if (n !== undefined) { out += vlq(n - pn); pn = n; }
      return out;
    }).join(',');
  }).join(';');
}
const rejects = (promise, code) => assert.rejects(promise, e => { assert.equal(e.code, code, `${e.code}: ${e.message}`); return true; });
const exists = p => fs.stat(p).then(() => true, () => false);

const APP = 'export const answer = 42;\nexport function greet(name) {\n  return "hi " + name;\n}\n';
const UTIL = 'export const twice = x => x * 2;\n';
function appMap(extra = {}) {
  return {
    version: 3, file: 'bundle.js',
    sources: ['webpack://app/./src/app.ts', 'webpack://app/./src/util.ts?1a2b', 'webpack://app/./node_modules/lodash/lodash.js', 'webpack://app/./src/styles.css'],
    sourcesContent: [APP, UTIL, '/* lodash */\n', null],
    names: ['answer', 'greet'],
    // generated line 1: col 0 → app.ts 1:13 (answer), col 10 → app.ts 2:16 (greet); line 2: col 4 → util.ts 1:13;
    // line 3: nothing; line 4: col 2 → lodash 1:0, col 8 → a segment without a source.
    mappings: encode([[[0, 0, 0, 13, 0], [10, 0, 1, 16, 1]], [[4, 1, 0, 13]], [], [[2, 2, 0, 0], [8]]]),
    ...extra,
  };
}

test('decodeMappings reads hand-written VLQ: deltas, per-line column reset, negative values', () => {
  const seen = [];
  // A=0 C=1 I=4 M=6 D=-1 gB=16
  const r = decodeMappings('AAAA;AACA,IAAM;;gBAAD', (...s) => seen.push(s));
  assert.deepEqual(r, { segments: 4, lines: 4 });
  assert.deepEqual(seen, [[0, 0, 0, 0, 0, -1], [1, 0, 0, 1, 0, -1], [1, 4, 0, 1, 6, -1], [3, 16, 0, 1, 5, -1]]);
  const withName = [];
  decodeMappings('A,CAAAC', (...s) => withName.push(s));
  assert.deepEqual(withName, [[0, 0, -1, 0, 0, -1], [0, 1, 0, 0, 0, 1]]);
  assert.deepEqual(decodeMappings(''), { segments: 0, lines: 0 });
});

test('decodeMappings reports bad input instead of throwing', () => {
  assert.match(decodeMappings('AAAA,A!AA').error, /outside the base64 alphabet at character 6/);
  assert.match(decodeMappings('AAAA;g').error, /unfinished VLQ/);
  assert.match(decodeMappings('AA').error, /segment with 2 fields/);
  assert.match(decodeMappings('gggggggggA').error, /longer than 32 bits/);
  assert.match(decodeMappings(42).error, /not a string/);
});

test('normalizeSourceName makes safe relative paths', () => {
  const n = s => normalizeSourceName(s).path;
  assert.equal(n('webpack:///./src/a.ts'), 'src/a.ts');
  assert.equal(n('webpack://app/./src/a.ts'), 'src/a.ts');
  assert.equal(n('webpack://_N_E/./pages/index.tsx?abcd'), 'pages/index.tsx');
  assert.equal(n('../../src/x.js'), '_up/_up/src/x.js');
  assert.equal(n('src/a/../b/./c.js'), 'src/b/c.js');
  assert.equal(n('a/../../b.js'), '_up/b.js');
  assert.equal(n('file:///home/dev/proj/main.js'), 'home/dev/proj/main.js');
  assert.equal(n('C:\\Users\\dev\\proj\\main.js'), 'C_/Users/dev/proj/main.js');
  assert.equal(n('file:///C:/proj/main.js'), 'C_/proj/main.js');
  assert.equal(n('/etc/passwd'), 'etc/passwd');
  assert.equal(n('https://cdn.example.com/lib/x.js?v=3'), 'cdn.example.com/lib/x.js');
  assert.equal(n('\0rollupPluginBabelHelpers.js'), '_rollupPluginBabelHelpers.js');
  assert.equal(n(''), '_unnamed');
  assert.equal(n('..'), '_up');
  assert.deepEqual(normalizeSourceName('webpack:///./node_modules/react/index.js'), { path: 'node_modules/react/index.js', dependency: true });
  assert.deepEqual(normalizeSourceName('webpack:///~/lodash/index.js'), { path: '~/lodash/index.js', dependency: true });
  assert.equal(normalizeSourceName('src/node_modules_like.js').dependency, false);
});

test('a .map file: tree written, counts, hints, provenance, missing content', async () => {
  const dir = await tempDir();
  const map = path.join(dir, 'bundle.js.map');
  await fs.writeFile(map, JSON.stringify(appMap()));
  await fs.writeFile(path.join(dir, 'bundle.js'), 'a\nb\nc\nd\n//# sourceMappingURL=bundle.js.map\n');
  const out = path.join(dir, 'out');
  const r = await sourcemapTool({ path: map, out });
  assert.equal(r.kind, 'sourcemap');
  assert.deepEqual(r.counts, { maps: 1, sources: 4, sourceReferences: 4, written: 2, writtenBytes: APP.length + UTIL.length, dependencies: 1, missingContent: 1 });
  assert.deepEqual(r.folders, { src: 3, node_modules: 1 });
  assert.deepEqual(r.hints.map(h => h.name), ['webpack', 'typescript']);
  assert.equal(await fs.readFile(path.join(out, 'sources/src/app.ts'), 'utf8'), APP);
  assert.equal(await fs.readFile(path.join(out, 'sources/src/util.ts'), 'utf8'), UTIL);
  assert.equal(await exists(path.join(out, 'sources/node_modules')), false);
  assert.deepEqual(r.maps.items[0], { map, generatedFile: path.join(dir, 'bundle.js'), file: 'bundle.js', sources: 4, withContent: 3, names: 2, mappings: 5, mappedLines: 3, generatedLines: 6 });
  assert.deepEqual(r.sources.items.map(i => [i.path, i.size, i.written, i.mappings]), [
    ['node_modules/lodash/lodash.js', 13, false, 1], ['src/app.ts', APP.length, true, 2], ['src/styles.css', null, false, 0], ['src/util.ts', UTIL.length, true, 1]]);
  assert.equal(r.sources.items[0].dependency, true);
  assert.deepEqual(r.missingContent.items, [{ source: 'webpack://app/./src/styles.css', path: 'src/styles.css', map }]);
  const prov = JSON.parse(await fs.readFile(path.join(out, 'provenance.json'), 'utf8'));
  assert.equal(prov.maps.length, 1);
  assert.match(prov.maps[0].sha256, /^[0-9a-f]{64}$/);
  assert.deepEqual(prov.maps[0].sources, {
    'webpack://app/./src/app.ts': 'src/app.ts', 'webpack://app/./src/util.ts?1a2b': 'src/util.ts',
    'webpack://app/./node_modules/lodash/lodash.js': null, 'webpack://app/./src/styles.css': null });
  assert.match(r.next, /re_scan/);
});

test('includeDependencies writes node_modules; write:false writes nothing; default out is the workspace', async () => {
  const dir = await tempDir();
  const map = path.join(dir, 'b.map');
  await fs.writeFile(map, JSON.stringify(appMap()));
  const out = path.join(dir, 'out');
  const withDeps = await sourcemapTool({ path: map, out, includeDependencies: true });
  assert.equal(withDeps.counts.written, 3);
  assert.equal(await fs.readFile(path.join(out, 'sources/node_modules/lodash/lodash.js'), 'utf8'), '/* lodash */\n');
  const dry = await sourcemapTool({ path: map, write: false });
  assert.equal(dry.counts.written, 0);
  assert.equal(dry.out, undefined);
  assert.equal(dry.sources.items.every(i => !i.written), true);
  const inWorkspace = await sourcemapTool({ path: map });
  assert.equal(path.resolve(inWorkspace.out).startsWith(path.join(home, 'sourcemaps')), true);
  assert.equal(await exists(path.join(inWorkspace.out, 'sources/src/app.ts')), true);
});

test('generated files: external comment, inline base64 data: URL, sourceRoot', async () => {
  const dir = await tempDir();
  await fs.writeFile(path.join(dir, 'bundle.js.map'), JSON.stringify(appMap()));
  const js = path.join(dir, 'bundle.js');
  await fs.writeFile(js, 'var a;\n//# sourceMappingURL=old.map\nvar b;\n//# sourceMappingURL=bundle.js.map?v=2\n');
  const external = await sourcemapTool({ path: js, write: false });
  assert.equal(external.counts.sources, 4);
  assert.equal(external.maps.items[0].map, path.join(dir, 'bundle.js.map'));
  assert.equal(external.maps.items[0].generatedLines, 5);

  const inlineMap = { version: 3, sourceRoot: 'src/styles', sources: ['main.scss'], sourcesContent: ['a { b: c }\n'], names: [], mappings: 'AAAA' };
  const css = path.join(dir, 'main.css');
  await fs.writeFile(css, `a{b:c}\n/*# sourceMappingURL=data:application/json;charset=utf-8;base64,${Buffer.from(JSON.stringify(inlineMap)).toString('base64')} */\n`);
  const out = path.join(dir, 'out');
  const inline = await sourcemapTool({ path: css, out });
  assert.equal(inline.maps.items[0].map, `inline:${css}`);
  assert.deepEqual(inline.sources.items.map(i => i.path), ['src/styles/main.scss']);
  assert.equal(await fs.readFile(path.join(out, 'sources/src/styles/main.scss'), 'utf8'), 'a { b: c }\n');

  const plain = path.join(dir, 'plain.js');
  await fs.writeFile(plain, `x\n//# sourceMappingURL=data:application/json,${encodeURIComponent(JSON.stringify(inlineMap))}\n`);
  assert.equal((await sourcemapTool({ path: plain, write: false })).counts.sources, 1);
});

test('a folder: maps and generated files are paired, each map counted once, shared sources deduplicated', async () => {
  const dir = await tempDir();
  await fs.mkdir(path.join(dir, 'static/js'), { recursive: true });
  await fs.mkdir(path.join(dir, 'node_modules/pkg'), { recursive: true });
  await fs.writeFile(path.join(dir, 'static/js/bundle.js.map'), JSON.stringify(appMap()));
  await fs.writeFile(path.join(dir, 'static/js/bundle.js'), 'x\n//# sourceMappingURL=bundle.js.map\n');
  await fs.writeFile(path.join(dir, 'static/js/chunk.js.map'), JSON.stringify({ version: 3, sources: ['webpack://app/./src/app.ts', 'webpack://app/./src/util.ts', 'webpack://app/./src/extra.vue'], sourcesContent: [APP, 'different util\n', '<template/>\n'], mappings: '' }));
  await fs.writeFile(path.join(dir, 'static/js/broken.js.map'), '{"version":3,"sources":[');
  await fs.writeFile(path.join(dir, 'node_modules/pkg/ignored.js.map'), JSON.stringify(appMap()));
  await fs.writeFile(path.join(dir, 'readme.txt'), 'no map here');
  const out = path.join(dir, 'out');
  const r = await sourcemapTool({ path: dir, out });
  assert.equal(r.counts.maps, 2);
  assert.equal(r.counts.sourceReferences, 7);
  assert.equal(r.counts.sources, 6); // app.ts shared; util.ts twice with different content
  assert.equal(r.counts.written, 4);
  assert.equal(await fs.readFile(path.join(out, 'sources/src/util.ts'), 'utf8'), UTIL);
  assert.equal(await fs.readFile(path.join(out, 'sources/src/util~2.ts'), 'utf8'), 'different util\n');
  assert.equal(r.maps.items.find(m => m.map.endsWith('bundle.js.map')).generatedFile, path.join(dir, 'static/js/bundle.js'));
  assert.equal(r.warnings.some(w => /broken\.js\.map is not valid JSON/.test(w)), true);
  assert.equal(r.hints.some(h => h.name === 'vue'), true);
});

test('limit, offset and match page the source list', async () => {
  const dir = await tempDir();
  const map = path.join(dir, 'm.map');
  await fs.writeFile(map, JSON.stringify({ version: 3, sources: ['a/1.js', 'a/2.js', 'b/3.js', 'b/4.ts', 'c/5.js'], sourcesContent: ['1', '2', '3', '4', '5'], mappings: '' }));
  const first = await sourcemapTool({ path: map, write: false, limit: 2 });
  assert.deepEqual([first.sources.total, first.sources.shown, first.sources.truncated], [5, 2, true]);
  const second = await sourcemapTool({ path: map, write: false, limit: 2, offset: 4 });
  assert.deepEqual(second.sources.items.map(i => i.path), ['c/5.js']);
  assert.equal(second.sources.truncated, undefined);
  const filtered = await sourcemapTool({ path: map, write: false, match: 'B/' });
  assert.deepEqual(filtered.sources.items.map(i => i.path), ['b/3.js', 'b/4.ts']);
  assert.equal(filtered.counts.sources, 5);
  await rejects(sourcemapTool({ path: map, limit: 0 }), 'INVALID_ARGUMENT');
  await rejects(sourcemapTool({ path: map, offset: -1 }), 'INVALID_ARGUMENT');
});

test('indexed maps: sections are folded with their line and column offsets', async () => {
  const dir = await tempDir();
  const map = path.join(dir, 'indexed.map');
  await fs.writeFile(map, JSON.stringify({
    version: 3, file: 'all.js',
    sections: [
      { offset: { line: 0, column: 0 }, map: { version: 3, sources: ['one.js'], sourcesContent: ['one();\n'], names: ['one'], mappings: encode([[[0, 0, 0, 0, 0]]]) } },
      { offset: { line: 10, column: 5 }, map: { version: 3, sources: ['two.js'], sourcesContent: ['\n\ntwo();\n'], names: ['two'], mappings: encode([[[1, 0, 2, 0, 0]], [[3, 0, 2, 3]]]) } },
      { offset: { line: 20, column: 0 }, url: 'https://example.invalid/other.map' },
    ],
  }));
  const r = await sourcemapTool({ path: map, write: false });
  assert.deepEqual([r.counts.sources, r.maps.items[0].sections, r.maps.items[0].mappings, r.maps.items[0].mappedLines], [2, 2, 3, 3]);
  assert.equal(r.warnings.some(w => /"url" was skipped/.test(w)), true);
  // Section 2 starts at line 11, column 5: its first-line column 1 becomes 6, its second line keeps column 3.
  const a = await sourcemapTool({ path: map, locate: { line: 11, column: 6 } });
  assert.deepEqual(a.original, { source: 'two.js', path: 'two.js', line: 3, column: 0, name: 'two', text: 'two();' });
  assert.equal(a.exact, true);
  const b = await sourcemapTool({ path: map, locate: { line: 12, column: 3 } });
  assert.deepEqual([b.original.source, b.original.line, b.original.column, b.exact], ['two.js', 3, 3, true]);
  const c = await sourcemapTool({ path: map, locate: { line: 1 } });
  assert.equal(c.original.source, 'one.js');
});

test('locate: generated → original and original → generated', async () => {
  const dir = await tempDir();
  const map = path.join(dir, 'bundle.js.map');
  await fs.writeFile(map, JSON.stringify(appMap()));
  const js = path.join(dir, 'bundle.js');
  await fs.writeFile(js, 'x\n//# sourceMappingURL=bundle.js.map\n');
  const forward = await sourcemapTool({ path: js, locate: { line: 1, column: 14 } });
  assert.equal(forward.kind, 'sourcemap-locate');
  assert.deepEqual(forward.generated, { line: 1, column: 14 });
  assert.deepEqual(forward.original, { source: 'webpack://app/./src/app.ts', path: 'src/app.ts', line: 2, column: 16, name: 'greet', text: 'export function greet(name) {' });
  assert.deepEqual([forward.mappingColumn, forward.exact, forward.mappingsOnLine], [10, false, 2]);
  const before = await sourcemapTool({ path: map, locate: { line: 2, column: 0 } });
  assert.equal(before.original.path, 'src/util.ts');
  assert.match(before.note, /first mapping on the line/);
  const none = await sourcemapTool({ path: map, locate: { line: 3, column: 0 } });
  assert.equal(none.original, null);
  // Column 8 starts a 1-field segment: generated code that maps to nothing, so it ends the lodash mapping (as in source-map-js).
  const mapped = await sourcemapTool({ path: map, locate: { line: 4, column: 7 } });
  assert.equal(mapped.original.path, 'node_modules/lodash/lodash.js');
  const unsourced = await sourcemapTool({ path: map, locate: { line: 4, column: 9 } });
  assert.deepEqual([unsourced.original, unsourced.mappingColumn], [null, 8]);
  assert.match(unsourced.note, /unmapped/);

  const reverse = await sourcemapTool({ path: map, locate: { source: 'src/app.ts', line: 2 } });
  assert.deepEqual(reverse.generated, [{ line: 1, column: 10, originalColumn: 16, name: 'greet' }]);
  assert.deepEqual(reverse.summary, { mappingsOnLine: 1, mappingsInSource: 2, generatedLines: { first: 1, last: 1 } });
  const empty = await sourcemapTool({ path: map, locate: { source: 'util.ts', line: 9 } });
  assert.deepEqual([empty.generated.length, empty.summary.mappingsInSource], [0, 1]);
  assert.match(empty.note, /no mapping/);
  const ambiguous = await sourcemapTool({ path: map, locate: { source: 'src/', line: 1 } });
  assert.equal(ambiguous.ambiguous, true);
  assert.equal(ambiguous.candidates.length, 3);
  await rejects(sourcemapTool({ path: map, locate: { source: 'nope.js', line: 1 } }), 'NOT_FOUND');
  await rejects(sourcemapTool({ path: map, locate: { line: 0 } }), 'INVALID_ARGUMENT');
  await rejects(sourcemapTool({ path: map, locate: { line: 1, column: -2 } }), 'INVALID_ARGUMENT');
  await rejects(sourcemapTool({ path: dir, locate: { line: 1 } }), 'INVALID_ARGUMENT');
});

test('hostile source names stay inside the output folder', async () => {
  const dir = await tempDir();
  const out = path.join(dir, 'deep/out');
  const map = path.join(dir, 'evil.map');
  const sources = ['../../../../../etc/passwd', '/abs/secret.txt', 'C:\\Windows\\win.ini', 'webpack:///../../../up.js', 'a/../../../b.js', '..', 'x\0y/..\\..\\z.js', 'file:///../../f.js', 'CON:/..//q.js', '....//....//dots.js'];
  await fs.writeFile(map, JSON.stringify({ version: 3, sources, sourcesContent: sources.map((s, i) => `content ${i}\n`), mappings: '' }));
  const r = await sourcemapTool({ path: map, out });
  assert.equal(r.counts.written + (r.counts.skipped ?? 0), sources.length);
  const { walk } = await import('../src/util.mjs');
  const everything = (await walk(dir)).files.map(f => f.rel);
  const outside = everything.filter(f => f !== 'evil.map' && !f.startsWith('deep/out/'));
  assert.deepEqual(outside, []);
  assert.equal(everything.filter(f => f.startsWith('deep/out/sources/')).length, r.counts.written);
  assert.equal(await fs.readFile(path.join(out, 'sources/_up/_up/_up/_up/_up/etc/passwd'), 'utf8'), 'content 0\n');
  assert.equal(await fs.readFile(path.join(out, 'sources/abs/secret.txt'), 'utf8'), 'content 1\n');
  for (const item of r.sources.items) assert.equal(item.path.split('/').includes('..'), false);
});

test('a generated file may not pull in a map from outside its folder, nor a remote one', async () => {
  const dir = await tempDir();
  await fs.mkdir(path.join(dir, 'web'));
  await fs.writeFile(path.join(dir, 'outside.map'), JSON.stringify(appMap()));
  const js = path.join(dir, 'web/app.js');
  await fs.writeFile(js, 'x\n//# sourceMappingURL=../outside.map\n');
  await rejects(sourcemapTool({ path: js }), 'UNSAFE_PATH');
  await fs.writeFile(js, 'x\n//# sourceMappingURL=https://example.invalid/app.js.map\n');
  await rejects(sourcemapTool({ path: js }), 'NOT_FOUND');
  await fs.writeFile(js, 'x\n//# sourceMappingURL=gone.map\n');
  await rejects(sourcemapTool({ path: js }), 'NOT_FOUND');
  // In a folder the same problems are warnings, and a folder without any usable map is NOT_FOUND.
  await rejects(sourcemapTool({ path: path.join(dir, 'web') }), 'NOT_FOUND');
});

test('malformed and truncated input gives RPError codes', async () => {
  const dir = await tempDir();
  const file = async (name, content) => { const p = path.join(dir, name); await fs.writeFile(p, content); return p; };
  await rejects(sourcemapTool({ path: await file('empty.map', '') }), 'BAD_FORMAT');
  await rejects(sourcemapTool({ path: await file('garbage.map', Buffer.from([0, 1, 2, 255, 254, 0, 9])) }), 'BAD_FORMAT');
  await rejects(sourcemapTool({ path: await file('cut.map', JSON.stringify(appMap()).slice(0, 120)) }), 'BAD_FORMAT');
  await rejects(sourcemapTool({ path: await file('array.map', '[1,2,3]') }), 'BAD_FORMAT');
  await rejects(sourcemapTool({ path: await file('v2.map', JSON.stringify(appMap({ version: 2 }))) }), 'BAD_FORMAT');
  await rejects(sourcemapTool({ path: await file('nosources.map', '{"version":3,"mappings":"AAAA"}') }), 'BAD_FORMAT');
  await rejects(sourcemapTool({ path: await file('nocomment.js', 'console.log(1);\n') }), 'BAD_FORMAT');
  await rejects(sourcemapTool({ path: await file('badinline.js', '//# sourceMappingURL=data:application/json;base64,bm90IGpzb24=\n') }), 'BAD_FORMAT');
  await rejects(sourcemapTool({ path: path.join(dir, 'missing.map') }), 'NOT_FOUND');
  await rejects(sourcemapTool({}), 'INVALID_ARGUMENT');
  await rejects(sourcemapTool({ path: path.join(dir, 'empty.map'), write: 'yes' }), 'INVALID_ARGUMENT');

  // Odd but parseable: wrong types inside are tolerated and reported, bad mappings stop early with a warning.
  const odd = await file('odd.map', ")]}'\n" + JSON.stringify({ version: 3, sources: ['ok.js', null, 7], sourcesContent: ['ok\n', 5], names: 'x', mappings: 'AAAA;AA!A', sections: 'no' }));
  const r = await sourcemapTool({ path: odd, write: false });
  assert.equal(r.counts.sources, 2); // ok.js and the unnamed ones (same path, no content)
  assert.equal(r.maps.items[0].mappings, 1);
  assert.equal(r.warnings.some(w => /mappings stopped early/.test(w)), true);
  const bad = await file('badindex.map', JSON.stringify({ version: 3, sources: ['a.js'], mappings: encode([[[0, 5, 0, 0]]]) }));
  assert.equal((await sourcemapTool({ path: bad, write: false })).warnings.some(w => /source index that does not exist/.test(w)), true);
});
