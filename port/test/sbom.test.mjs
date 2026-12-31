import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tempDir } from './helpers.mjs';

process.env.REVERSEPORT_HOME = await tempDir('rp-sbom-home-');
const { sbomTool } = await import('../src/sbom.mjs');

/** A fake native binary: MZ header, then the given strings at fixed offsets in a zero-filled body. */
function binary(strings, size = 4096) {
  const buf = Buffer.alloc(size);
  buf.write('MZ');
  for (const [offset, text, encoding = 'latin1'] of strings) buf.write(text, offset, encoding);
  return buf;
}
async function tree(files) {
  const root = await tempDir('rp-sbom-');
  for (const [rel, data] of Object.entries(files)) { const abs = path.join(root, rel); await fs.mkdir(path.dirname(abs), { recursive: true }); await fs.writeFile(abs, data); }
  return root;
}
const find = (r, name) => r.components.find(c => c.name === name);

test('version strings in one binary: version, licence by version, evidence with offsets', async () => {
  const root = await tree({ 'game.exe': binary([
    [0x100, ' deflate 1.2.13 Copyright 1995-2022 Jean-loup Gailly and Mark Adler '],
    [0x200, ' inflate 1.2.13 Copyright 1995-2022 Mark Adler '],
    [0x300, 'OpenSSL 3.0.2 15 Mar 2022'],
    [0x400, 'libcurl/8.4.0'],
    [0x500, 'libpng version 1.6.37 - April 14, 2019'],
    [0x600, '$LuaVersion: Lua 5.4.6  Copyright (C) 1994-2023 Lua.org, PUC-Rio $'],
    [0x700, 'Xiph.Org libVorbis 1.3.7'],
    [0x800, 'libopus 1.3.1'],
    [0x900, 'LuaJIT 2.1.0-beta3'],
  ]) });
  const r = await sbomTool({ path: path.join(root, 'game.exe') });
  assert.equal(r.kind, 'sbom'); assert.equal(r.target, 'file');
  assert.deepEqual(r.counts, { filesWalked: 1, binariesScanned: 1, bytesScanned: 4096, manifestsRead: 0, components: 8, withVersion: 8, withLicense: 8 });
  assert.deepEqual(r.components.map(c => [c.name, c.version, c.kind, c.license]), [
    ['Lua', '5.4.6', 'runtime', 'MIT'], ['LuaJIT', '2.1.0-beta3', 'runtime', 'MIT'],
    ['curl (libcurl)', '8.4.0', 'library', 'curl'], ['libpng', '1.6.37', 'library', 'libpng-2.0'], ['libvorbis', '1.3.7', 'library', 'BSD-3-Clause'],
    ['OpenSSL', '3.0.2', 'library', 'Apache-2.0'], ['Opus', '1.3.1', 'library', 'BSD-3-Clause'], ['zlib', '1.2.13', 'library', 'Zlib'],
  ]);
  const zlib = find(r, 'zlib');
  assert.equal(zlib.confidence, 'high');
  assert.deepEqual(zlib.evidence, [{ file: 'game.exe', offset: 0x101, method: 'version-string' }, { file: 'game.exe', offset: 0x201, method: 'version-string' }]);
  assert.deepEqual(find(r, 'OpenSSL').evidence, [{ file: 'game.exe', offset: 0x300, method: 'version-string' }]);
  assert.match(find(r, 'Lua').note, /Godot has no built-in Lua/);
  assert.deepEqual(r.byKind, { runtime: 2, library: 6 });
});

test('licence follows the version; look-alike text is not a component', async () => {
  const root = await tree({
    'old.dll': binary([[0x100, 'OpenSSL 1.0.2u  20 Dec 2019'], [0x200, 'libpng version 1.2.59']]),
    'notes.dll': binary([[0x100, 'Thanks to OpenSSL and libcurl/ for everything. deflate is nice. Lua 5 rocks. libopus x.y'], [0x300, 'SDL-release-candidate']]),
  });
  const r = await sbomTool({ path: root });
  assert.deepEqual(r.components.map(c => [c.name, c.version, c.license]), [['libpng', '1.2.59', 'Libpng'], ['OpenSSL', '1.0.2u', 'OpenSSL']]);
  assert.ok(r.components.every(c => c.evidence.every(e => e.file === 'old.dll')));
});

test('file names: engines, middleware and versions carried by the name', async () => {
  const root = await tree({
    'Game.exe': binary([]),
    'UnityPlayer.dll': binary([[0x800, '2021.3.16f1 (4016570cf34f)']]),
    'Game_Data/globalgamemanagers': Buffer.concat([Buffer.alloc(48), Buffer.from('2021.3.16f1\0'), Buffer.alloc(64)]),
    'Game_Data/Plugins/x86_64/steam_api64.dll': binary([]),
    'Game_Data/Plugins/x86_64/fmodstudio.dll': binary([]),
    'Game_Data/Plugins/x86_64/oo2core_9_win64.dll': binary([]),
    'MonoBleedingEdge/EmbedRuntime/mono-2.0-bdwgc.dll': binary([]),
    'python311.dll': binary([]),
    'icudt73l.dat': Buffer.alloc(64),
    'libSDL2-2.0.so.0': Buffer.concat([Buffer.from([0x7f, 0x45, 0x4c, 0x46]), Buffer.alloc(200), Buffer.from('SDL-release-2.30.0-0-g859844eae\0')]),
    'readme.txt': 'steam_api64.dll is mentioned here but this is a text file',
  });
  const r = await sbomTool({ path: root });
  assert.deepEqual(r.engines, ['Unity 2021.3.16f1']);
  assert.deepEqual(r.components.map(c => [c.name, c.version, c.kind, c.confidence]), [
    ['Unity', '2021.3.16f1', 'engine', 'high'],
    ['Mono runtime', null, 'runtime', 'medium'], ['Python', '3.11', 'runtime', 'medium'],
    ['FMOD', null, 'middleware', 'medium'], ['Oodle', '2.9', 'middleware', 'medium'], ['Steamworks SDK', null, 'middleware', 'medium'],
    ['ICU', '73', 'library', 'medium'], ['SDL', '2.30.0', 'library', 'high'],
  ]);
  const unity = find(r, 'Unity');
  assert.equal(unity.license, null);
  assert.equal(unity.evidenceTotal, 4, 'two version strings and two file names, merged into one component');
  assert.deepEqual(unity.evidence[0], { file: 'Game_Data/globalgamemanagers', offset: 48, method: 'version-string' });
  assert.match(find(r, 'FMOD').note, /commercial licence needed; Godot has no built-in FMOD/);
  assert.deepEqual(find(r, 'Steamworks SDK').evidence, [{ file: 'Game_Data/Plugins/x86_64/steam_api64.dll', method: 'file-name' }]);
  assert.deepEqual(find(r, 'SDL').evidence.map(e => e.method).sort(), ['file-name', 'version-string']);
  assert.equal(find(r, 'SDL').license, 'Zlib');
  assert.match(r.next, /cyclonedx/);
});

test('UTF-16 engine strings and a second pass for SQLite', async () => {
  const root = await tree({
    'Shooter-Win64-Shipping.exe': binary([[0x101, '++UE4+Release-4.27', 'utf16le'], [0x400, 'Chrome/120.0.6099.109 Electron/28.1.0']]),
    'data.bin': binary([[0x80, 'SQLite format 3'], [0x200, '2024-01-30 16:01:20 e876e51a0ed5c5b3126f52e532044363a014bc594cfefa87ffb5b82257cc1f20']]),
    'other.bin': binary([[0x200, '2024-01-30 16:01:20 e876e51a0ed5c5b3126f52e532044363a014bc594cfefa87ffb5b82257cc1f20']]),
  });
  const r = await sbomTool({ path: root });
  const unreal = find(r, 'Unreal Engine');
  assert.equal(unreal.version, '4.27');
  assert.deepEqual(unreal.evidence.find(e => e.method === 'version-string'), { file: 'Shooter-Win64-Shipping.exe', offset: 0x101, method: 'version-string' });
  assert.equal(find(r, 'Electron').version, '28.1.0');
  assert.equal(find(r, 'Chromium').version, '120.0.6099.109');
  const sqlite = find(r, 'SQLite');
  assert.equal(sqlite.version, null); assert.equal(sqlite.license, 'blessing');
  assert.deepEqual(sqlite.evidence, [{ file: 'data.bin', offset: 0x80, method: 'string' }, { file: 'data.bin', offset: 0x200, method: 'version-string', detail: 'source id dated 2024-01-30 (the SQLite release built on that day)' }]);
  assert.ok(!JSON.stringify(r).includes('other.bin'), 'a date and hash alone is not SQLite');
});

test('a version string across a chunk boundary is found once and whole', async () => {
  const size = 8 * 1024 * 1024 + 8192, edge = 8 * 1024 * 1024 + 4096; // the first read ends at 8 MiB + 4096
  const text = 'libcurl/8.12.1';
  const root = await tree({ 'big.so': binary([[edge - 11, text], [edge - 2000, 'libpng version 1.6.40'], [size - 30, 'expat_2.6.1']], size) });
  const r = await sbomTool({ path: root });
  assert.deepEqual(r.components.map(c => [c.name, c.version, c.evidence]), [
    ['curl (libcurl)', '8.12.1', [{ file: 'big.so', offset: edge - 11, method: 'version-string' }]],
    ['Expat', '2.6.1', [{ file: 'big.so', offset: size - 30, method: 'version-string' }]],
    ['libpng', '1.6.40', [{ file: 'big.so', offset: edge - 2000, method: 'version-string' }]],
  ]);
  assert.equal(r.counts.bytesScanned, size);
});

test('package manifests give packages with purls', async () => {
  const root = await tree({
    'resources/app/package.json': JSON.stringify({ name: 'my-app', version: '1.2.3', license: 'UNLICENSED' }),
    'resources/app/node_modules/@scope/left-pad/package.json': JSON.stringify({ name: '@scope/left-pad', version: '1.3.0', license: 'MIT' }),
    'resources/app/package-lock.json': JSON.stringify({ lockfileVersion: 3, packages: { '': { name: 'my-app', version: '1.2.3' }, 'node_modules/lodash': { version: '4.17.21', license: 'MIT' }, 'node_modules/a/node_modules/b': { version: '2.0.0' } } }),
    'Game.deps.json': JSON.stringify({ runtimeTarget: { name: '.NETCoreApp,Version=v8.0' }, libraries: { 'Game/1.0.0': { type: 'project' }, 'Newtonsoft.Json/13.0.3': { type: 'package' } } }),
    'Packages/manifest.json': JSON.stringify({ dependencies: { 'com.unity.addressables': '1.21.19', 'com.acme.local': 'file:../acme' } }),
    'Packages/packages-lock.json': JSON.stringify({ dependencies: { 'com.unity.textmeshpro': { version: '3.0.6', source: 'registry' } } }),
    'requirements.txt': '# deps\nrequests==2.31.0\nPillow_SIMD==9.0.0  # pinned\nnumpy>=1.20\n-r other.txt\n',
    'Cargo.lock': 'version = 3\n\n[[package]]\nname = "serde"\nversion = "1.0.193"\nsource = "registry+https://github.com/rust-lang/crates.io-index"\n\n[[package]]\nname = "bevy"\nversion = "0.12.1"\n',
    'go.sum': 'github.com/Foo/bar v1.2.3 h1:abc=\ngithub.com/Foo/bar v1.2.3/go.mod h1:def=\n',
    'composer.lock': JSON.stringify({ packages: [{ name: 'monolog/monolog', version: 'v3.5.0', license: ['MIT'] }] }),
    'Podfile.lock': 'PODS:\n  - Alamofire (5.8.1)\n  - Firebase/Core (10.18.0):\n    - Firebase/CoreOnly (= 10.18.0)\n\nDEPENDENCIES:\n  - Alamofire (~> 5.8)\n',
    'apk/META-INF/androidx.core_core-ktx.version': '1.12.0\n',
    'apk/META-INF/kotlinx-coroutines-core.kotlin_module': Buffer.alloc(8),
  });
  const r = await sbomTool({ path: root, limit: 100 });
  assert.equal(r.counts.manifestsRead, 12);
  const rows = Object.fromEntries(r.components.map(c => [c.name, c]));
  assert.equal(rows['my-app'].purl, 'pkg:npm/my-app@1.2.3');
  assert.equal(rows['my-app'].declaredLicense, 'UNLICENSED');
  assert.equal(rows['my-app'].evidence.length, 1, 'the lockfile root entry has no node_modules path and is not a package');
  assert.equal(rows['@scope/left-pad'].purl, 'pkg:npm/%40scope/left-pad@1.3.0');
  assert.equal(rows.lodash.purl, 'pkg:npm/lodash@4.17.21'); assert.equal(rows.lodash.license, null); assert.equal(rows.lodash.declaredLicense, 'MIT');
  assert.equal(rows.b.version, '2.0.0');
  assert.equal(rows['Newtonsoft.Json'].purl, 'pkg:nuget/Newtonsoft.Json@13.0.3');
  assert.equal(rows.Game, undefined, 'project entries of deps.json are the app itself');
  assert.equal(rows['com.unity.addressables'].version, '1.21.19'); assert.equal(rows['com.unity.addressables'].purl, undefined);
  assert.equal(rows['com.acme.local'].version, null);
  assert.equal(rows['com.unity.textmeshpro'].version, '3.0.6');
  assert.equal(rows.requests.purl, 'pkg:pypi/requests@2.31.0');
  assert.equal(rows.Pillow_SIMD.purl, 'pkg:pypi/pillow-simd@9.0.0');
  assert.equal(rows.numpy.version, null); assert.equal(rows.numpy.purl, undefined);
  assert.equal(rows.serde.purl, 'pkg:cargo/serde@1.0.193'); assert.equal(rows.bevy.version, '0.12.1');
  assert.equal(rows['github.com/Foo/bar'].purl, 'pkg:golang/github.com/foo/bar@v1.2.3');
  assert.equal(rows['github.com/Foo/bar'].evidence.length, 1);
  assert.equal(rows['monolog/monolog'].purl, 'pkg:composer/monolog/monolog@3.5.0');
  assert.equal(rows.Alamofire.purl, 'pkg:cocoapods/Alamofire@5.8.1'); assert.equal(rows['Firebase/Core'].version, '10.18.0');
  assert.equal(rows['Firebase/CoreOnly'], undefined);
  assert.equal(rows['androidx.core:core-ktx'].purl, 'pkg:maven/androidx.core/core-ktx@1.12.0');
  assert.deepEqual(rows['kotlinx-coroutines-core'].evidence, [{ file: 'apk/META-INF/kotlinx-coroutines-core.kotlin_module', method: 'file-name' }]);
  assert.ok(r.components.every(c => c.kind === 'package'));
  assert.deepEqual(rows.serde.evidence, [{ file: 'Cargo.lock', method: 'manifest' }]);
});

test('cyclonedx: a valid 1.5 BOM is written to the workspace or to out', async () => {
  const root = await tree({
    'game.exe': binary([[0x100, ' deflate 1.2.13 Copyright 1995-2022 Jean-loup Gailly and Mark Adler '], [0x300, 'libjpeg-turbo version 2.1.5 (build 20240408)']]),
    'fmod.dll': binary([]),
    'app/package.json': JSON.stringify({ name: 'left-pad', version: '1.3.0', license: 'WTFPL' }),
  });
  const r = await sbomTool({ path: root, format: 'cyclonedx' });
  assert.ok(r.bom.path.startsWith(process.env.REVERSEPORT_HOME), 'default output is the workspace');
  assert.ok(r.bom.path.endsWith('.cdx.json'));
  assert.equal(r.total, 4, 'the summary comes with it');
  const bom = JSON.parse(await fs.readFile(r.bom.path, 'utf8'));
  assert.equal(bom.bomFormat, 'CycloneDX'); assert.equal(bom.specVersion, '1.5'); assert.equal(bom.version, 1);
  assert.match(bom.serialNumber, /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  assert.equal(bom.metadata.tools.components[0].name, 'ReversePort re_sbom');
  assert.ok(!Number.isNaN(Date.parse(bom.metadata.timestamp)));
  const byName = Object.fromEntries(bom.components.map(c => [c.name, c]));
  assert.deepEqual(byName.zlib.licenses, [{ license: { id: 'Zlib' } }]);
  assert.equal(byName.zlib.type, 'library'); assert.equal(byName.zlib.version, '1.2.13');
  assert.deepEqual(byName['libjpeg-turbo'].licenses, [{ expression: 'IJG AND BSD-3-Clause AND Zlib' }]);
  assert.equal(byName.FMOD.version, undefined); assert.equal(byName.FMOD.licenses, undefined);
  assert.equal(byName['left-pad'].purl, 'pkg:npm/left-pad@1.3.0');
  assert.deepEqual(byName['left-pad'].licenses, [{ license: { name: 'WTFPL' } }], 'a licence the package declares is a name, not a verified SPDX id');
  assert.ok(byName.zlib.properties.some(p => p.name === 'reverseport:evidence' && p.value === 'version-string: game.exe @ 257'));
  assert.equal(new Set(bom.components.map(c => c['bom-ref'])).size, 4);
  const before = await fs.readFile(path.join(root, 'game.exe'));
  const outDir = path.join(await tempDir('rp-sbom-out-'), 'reports');
  const second = await sbomTool({ path: root, format: 'cyclonedx', out: outDir });
  assert.equal(path.dirname(second.bom.path), outDir);
  assert.notEqual(JSON.parse(await fs.readFile(second.bom.path, 'utf8')).serialNumber, bom.serialNumber);
  assert.ok(before.equals(await fs.readFile(path.join(root, 'game.exe'))), 'the original is untouched');
  await assert.rejects(sbomTool({ path: root, format: 'cyclonedx', out: path.join(root, 'game.exe') }), e => e.code === 'INVALID_ARGUMENT');
});

test('match and paging', async () => {
  const root = await tree({ 'a.dll': binary([[0x100, 'libcurl/8.4.0'], [0x200, 'OpenSSL 3.0.2 15 Mar 2022'], [0x300, 'expat_2.5.0'], [0x400, 'reference libFLAC 1.4.3 20230623']]) });
  const all = await sbomTool({ path: root });
  assert.equal(all.total, 4);
  const paged = await sbomTool({ path: root, limit: 2, offset: 1 });
  assert.equal(paged.shown, 2); assert.equal(paged.offset, 1); assert.equal(paged.truncated, true);
  assert.deepEqual(paged.components.map(c => c.name), ['Expat', 'FLAC']);
  const byLicense = await sbomTool({ path: root, match: 'apache' });
  assert.deepEqual(byLicense.components.map(c => c.name), ['OpenSSL']);
  assert.equal(byLicense.counts.components, 4, 'counts describe the whole inventory');
});

test('maxBytes caps what is read inside binaries; names still count', async () => {
  const size = 3 * 1024 * 1024;
  const root = await tree({ 'a_first.dll': binary([[size - 100, 'libcurl/8.4.0']], size), 'zlib1.dll': binary([[0x100, ' deflate 1.3.1 Copyright 1995-2024 Jean-loup Gailly and Mark Adler ']]) });
  const capped = await sbomTool({ path: root, maxBytes: 1024 * 1024 });
  assert.deepEqual(capped.components.map(c => [c.name, c.version, c.confidence]), [['zlib', null, 'medium']]);
  assert.equal(capped.counts.bytesScanned, 1024 * 1024);
  assert.match(capped.warnings.join(' '), /scan budget .* 1 file\(s\) were read in part and 1 not at all/);
  const full = await sbomTool({ path: root });
  assert.deepEqual(full.components.map(c => [c.name, c.version, c.confidence]), [['curl (libcurl)', '8.4.0', 'high'], ['zlib', '1.3.1', 'high']]);
  assert.equal(full.components[1].evidenceTotal, undefined);
  assert.deepEqual(full.components[1].evidence.map(e => e.method), ['version-string', 'file-name']);
  await assert.rejects(sbomTool({ path: root, maxBytes: 10 }), e => e.code === 'INVALID_ARGUMENT');
});

test('bad input: errors with a code, broken manifests become warnings', async () => {
  await assert.rejects(sbomTool({}), e => e.code === 'INVALID_ARGUMENT');
  await assert.rejects(sbomTool({ path: path.join(await tempDir(), 'missing') }), e => e.code === 'NOT_FOUND');
  await assert.rejects(sbomTool({ path: await tempDir(), format: 'spdx' }), e => e.code === 'INVALID_ARGUMENT');
  const empty = await sbomTool({ path: await tempDir() });
  assert.equal(empty.total, 0); assert.deepEqual(empty.components, []); assert.match(empty.next, /re_scan/);
  const root = await tree({
    'package.json': '{ "name": "broken", ',
    'x/package.json': JSON.stringify({ name: 'evil\n\0name', version: '1.0.0' }),
    'y/package.json': JSON.stringify({ name: 'ok', version: { not: 'a string' } }),
    'Cargo.lock': Buffer.from([0xff, 0xfe, 0x00, 0x01, 0x02]),
    'App.deps.json': JSON.stringify({ libraries: 'nope' }),
    'go.sum': 'not a go.sum line\n',
    'empty.dll': Buffer.alloc(0),
    'tiny.exe': Buffer.from('MZ'),
    'requirements.txt': `${'x'.repeat(5000)}==1\n`,
  });
  const r = await sbomTool({ path: root });
  assert.match(r.warnings.join(' '), /package\.json: could not be parsed as a npm manifest/);
  assert.deepEqual(r.components.map(c => c.name.length), [161], 'only the over-long requirement survives, cut to 160 chars + ellipsis');
});

test('single-header libraries: miniaudio, stb_image and dr_libs are recognised from their own strings', async () => {
  const root = await tree({
    'audio.exe': binary([
      [0x100, 'miniaudio:0'],                                   // PulseAudio stream name: "miniaudio:" plus a counter
      [0x200, 'Invalid seek origin'],                           // assert message in dr_wav
      [0x300, 'C:\\build\\third_party\\dr_libs\\dr_wav.h'], // __FILE__ of an enabled dr_wav assert
    ]),
    'image.exe': binary([
      [0x100, 'first not IHDR'],                                // stbi__err texts: PNG, JPEG and GIF decoders
      [0x200, 'bad SOS component count'],
      [0x300, 'bad Image Descriptor'],
    ]),
    'symbols.bin': binary([[0x100, 'miniaudio'], [0x200, 'stbi__jpeg_load'], [0x300, 'drwav_init_file']]),
    'lookalike.bin': binary([[0x100, 'miniaudiophile'], [0x200, 'dr_wave'], [0x300, 'stbi__']]),
  });
  const r = await sbomTool({ path: root });
  assert.deepEqual(r.components.map(c => [c.name, c.version, c.kind, c.license]), [
    ['dr_libs', null, 'library', 'MIT-0 OR Unlicense'],
    ['miniaudio', null, 'library', 'MIT-0 OR Unlicense'],
    ['stb_image', null, 'library', 'MIT OR Unlicense'],
  ]);
  assert.ok(r.components.every(c => c.confidence === 'high'));
  assert.deepEqual(find(r, 'miniaudio').evidence.map(e => [e.file, e.offset, e.method]), [['audio.exe', 0x100, 'string'], ['symbols.bin', 0x100, 'string']]);
  const stb = find(r, 'stb_image');
  assert.deepEqual(stb.evidence.map(e => [e.file, e.offset, e.method]), [['image.exe', 0x100, 'string'], ['image.exe', 0x200, 'string'], ['image.exe', 0x300, 'string']]);
  assert.equal(stb.evidenceTotal, 4, 'the stbi__ symbol name in symbols.bin is a fourth piece of evidence');
  assert.deepEqual(find(r, 'dr_libs').evidence.map(e => [e.file, e.offset, e.method]).sort((a, b) => a[0].localeCompare(b[0]) || a[1] - b[1]), [['audio.exe', 0x200, 'string'], ['audio.exe', 0x31d, 'string'], ['symbols.bin', 0x300, 'string']]);
  assert.ok(r.components.every(c => c.evidence.every(e => e.file !== 'lookalike.bin')), 'words that only look like the names are not evidence');
});

test('Dear ImGui is recognised from its own strings, with a version when present', async () => {
  const root = await tree({
    'ui.exe': binary([
      [0x100, 'Dear ImGui 1.91.8'],                  // runtime GetVersion() text
      [0x200, 'Dear ImGui %s'],                      // format string in the About demo
      [0x300, 'imgui.ini'],                          // default config file name
    ]),
    'demo.exe': binary([[0x100, 'Dear ImGui %s']]),
    'lookalike.bin': binary([[0x100, 'Dear ImGuiX'], [0x200, 'myimgui.ini'], [0x300, 'imgui.ini.bak']]),
  });
  const r = await sbomTool({ path: root });
  assert.deepEqual(r.components.map(c => [c.name, c.version, c.kind, c.license]), [
    ['Dear ImGui', '1.91.8', 'library', 'MIT'],
    ['Dear ImGui', null, 'library', 'MIT'],
  ]);
  assert.ok(r.components.every(c => c.confidence === 'high'));
  const withVersion = r.components.find(c => c.version === '1.91.8');
  assert.deepEqual(withVersion.evidence.map(e => [e.file, e.offset, e.method]), [['ui.exe', 0x100, 'version-string']]);
  const noVersion = r.components.find(c => c.version === null);
  assert.deepEqual(noVersion.evidence.map(e => [e.file, e.offset, e.method]), [
    ['demo.exe', 0x100, 'string'], ['ui.exe', 0x200, 'string'], ['ui.exe', 0x300, 'string'],
  ]);
  assert.ok(r.components.every(c => c.evidence.every(e => e.file !== 'lookalike.bin')), 'look-alike words are not evidence');
});
