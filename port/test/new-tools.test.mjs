// Wiring of the build-in-depth tools: each one is called once through callTool (the door every MCP, HTTP and CLI
// call goes through) on a tiny fixture built here, so a wrong import, handler or schema shows up as a failure.
// What each reader does in detail is tested in its own file (sourcemap.test.mjs, sqlite.test.mjs, …).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tempDir } from './helpers.mjs';

const home = await tempDir('rp-new-tools-home-');
process.env.REVERSEPORT_HOME = home;
const { tools, callTool } = await import('../src/tools.mjs');
const { createRelay, PROFILES } = await import('../src/relay.mjs');
const { parseArgs, ALIASES } = await import('../cli.mjs');

const NEW = ['re_sourcemap', 're_secrets', 're_rules', 're_wasm', 're_wire', 're_sqlite', 're_python', 're_lua', 're_gosym', 're_classes', 're_addressables', 're_sbom', 'port_material'];
const dir = await tempDir('rp-new-tools-');
const put = async (rel, data) => { const p = path.join(dir, rel); await fs.mkdir(path.dirname(p), { recursive: true }); await fs.writeFile(p, data); return p; };
const rejectsWith = (promise, code, pattern) => assert.rejects(promise, e => { assert.equal(e.code, code, e.message); if (pattern) assert.match(e.message, pattern); return true; });
const inHome = p => path.resolve(p).startsWith(home + path.sep);

// ---------------------------------------------------------------- small writers
const cat = (...parts) => Buffer.concat(parts.flat(Infinity).map(p => (typeof p === 'string' ? Buffer.from(p, 'latin1') : p)));
const u8 = n => Buffer.from([n & 0xff]);
const i32 = n => { const b = Buffer.alloc(4); b.writeInt32LE(n); return b; };

/** SQLite: page 1 holds the schema (one table), page 2 its rows. Records are [text | small int ≥ 2]. */
function sqliteDb(table, sql, rows) {
  const SIZE = 512;
  const record = values => {
    const types = [], bodies = [];
    for (const v of values) { if (typeof v === 'string') { types.push(13 + 2 * v.length); bodies.push(Buffer.from(v)); } else { types.push(1); bodies.push(u8(v)); } }
    return cat(u8(types.length + 1), types.map(u8), bodies);
  };
  const leaf = (first, cells) => {
    const page = Buffer.alloc(SIZE), hdr = first ? 100 : 0;
    let end = SIZE;
    cells.forEach(([rowid, values], i) => { const cell = cat(u8(record(values).length), u8(rowid), record(values)); end -= cell.length; cell.copy(page, end); page.writeUInt16BE(end, hdr + 8 + 2 * i); });
    page[hdr] = 0x0d; page.writeUInt16BE(cells.length, hdr + 3); page.writeUInt16BE(end, hdr + 5);
    return page;
  };
  const file = cat(leaf(true, [[1, ['table', table, table, 2, sql]]]), leaf(false, rows.map((values, i) => [i + 1, values])));
  file.write('SQLite format 3\0', 0, 'latin1');
  file.writeUInt16BE(SIZE, 16); file[18] = 1; file[19] = 1; file[21] = 64; file[22] = 32; file[23] = 32;
  file.writeUInt32BE(1, 24); file.writeUInt32BE(2, 28); file.writeUInt32BE(1, 40); file.writeUInt32BE(4, 44); file.writeUInt32BE(1, 56); file.writeUInt32BE(3045001, 96);
  return file;
}

/** A Python 3.11 .pyc: 16 header bytes, then one marshalled module code object. */
function pyc311() {
  const str = s => cat(u8(0x7a), u8(s.length), s), bytes = b => cat('s', i32(b.length), b), tuple = (...items) => cat(')', u8(items.length), ...items);
  const code = cat(u8(0x63 | 0x80), i32(0), i32(0), i32(0), i32(4), i32(3), bytes(Buffer.from([0x97, 0, 0x53, 0])), tuple(cat('N'), str('hello pilot')), tuple(str('os')),
    tuple(), bytes(Buffer.alloc(0)), str('game/app.py'), str('<module>'), str('<module>'), i32(1), bytes(Buffer.alloc(2)), bytes(Buffer.alloc(0)));
  return cat(Buffer.from([0xa7, 0x0d, 0x0d, 0x0a]), Buffer.alloc(12), code);
}

/** string.dump output of a two-function script from the reference Lua 5.4 (the same bytes luabc.test.mjs uses). */
const LUA54 = '1b4c7561540019930d0a1a0a040808785600000000000000000000002877400194402f686f6d652f6465762f6d61696e2e6c75618080000102855100000003000000cf0000000f000101c680010182130000000000000440048562756d708101000081808285010004908b000000c2800000380000808180ff7fa2000100ae00000609010100a2000102ae0002060f0000018b000001030101008b010000c5000300c6000000c700010083048673636f726504867072696e7404836869820000000100008090010000000000000000000100000000018081836279809082855f454e56826e85010004fd038081826e828581855f454e56';

/** Unity Addressables JSON catalog with one address that loads one prefab. */
function addressablesCatalog() {
  const key = cat(u8(0), i32(5), 'Enemy');
  const provider = 'UnityEngine.ResourceManagement.ResourceProviders.BundledAssetProvider';
  return {
    m_LocatorId: 'AddressablesMainContentCatalog', m_ProviderIds: [provider], m_InternalIds: ['Assets/Prefabs/Enemy.prefab'],
    m_InstanceProviderData: { m_Id: 'InstanceProvider' }, m_SceneProviderData: { m_Id: 'SceneProvider' }, m_ResourceProviderData: [{ m_Id: provider }],
    m_KeyDataString: cat(i32(1), key).toString('base64'), m_BucketDataString: cat(i32(1), i32(4), i32(1), i32(0)).toString('base64'),
    m_EntryDataString: cat(i32(1), [0, 0, -1, 0, -1, 0, 0].map(i32)).toString('base64'), m_ExtraDataString: '',
    m_resourceTypes: [{ m_AssemblyName: 'UnityEngine.CoreModule', m_ClassName: 'UnityEngine.GameObject' }],
  };
}

const UNITY_MAT = ['%YAML 1.1', '%TAG !u! tag:unity3d.com,2011:', '--- !u!21 &2100000', 'Material:', '  serializedVersion: 8', '  m_Name: Hull',
  '  m_Shader: {fileID: 46, guid: 0000000000000000f000000000000000, type: 0}', '  m_ShaderKeywords: ', '  m_SavedProperties:', '    serializedVersion: 3', '    m_TexEnvs: []', '    m_Ints: []',
  '    m_Floats:', '    - _Metallic: 0.5', '    - _Glossiness: 0.25', '    - _Parallax: 0.02', '    m_Colors:', '    - _Color: {r: 1, g: 0.5, b: 0.25, a: 1}', ''].join('\n');

// ---------------------------------------------------------------- one call per tool
test('re_sourcemap: writes the source tree into the workspace and answers a position', async () => {
  const map = await put('web/app.js.map', JSON.stringify({ version: 3, file: 'app.js', sources: ['webpack://game/./src/index.js'], sourcesContent: ['console.log("hi");\n'], names: [], mappings: 'AAAA' }));
  const r = await callTool('re_sourcemap', { path: map });
  assert.equal(r.kind, 'sourcemap'); assert.equal(r.counts.written, 1);
  assert.ok(inHome(r.out), r.out);
  assert.equal(await fs.readFile(path.join(r.sourcesFolder, r.sources.items[0].path), 'utf8'), 'console.log("hi");\n');
  const at = await callTool('re_sourcemap', { path: map, locate: { line: 1, column: 0 } });
  assert.equal(at.kind, 'sourcemap-locate'); assert.equal(at.original.line, 1);
  await rejectsWith(callTool('re_sourcemap', { path: map, locate: { column: 0 } }), 'INVALID_ARGUMENT', /Missing line/);
});

test('re_secrets: finds a URL and redacts a credential; kinds is an enum and chunkBytes is not an argument', async () => {
  const file = await put('build/config.txt', 'endpoint=https://api.skyhangar.io/v2/login\nkey=AKIAIOSFODNN7EXAMPLE\n');
  const r = await callTool('re_secrets', { path: file });
  assert.equal(r.kind, 'secrets');
  assert.ok(r.hits.items.some(h => h.kind === 'url' && new URL(h.value).hostname === 'api.skyhangar.io'));
  const key = r.hits.items.find(h => h.kind === 'aws_access_key');
  assert.ok(key?.redacted && !key.value.includes('IOSFODNN7'), 'credential values are redacted by default');
  assert.deepEqual((await callTool('re_secrets', { path: file, kinds: ['url'] })).counts.byKind, { url: 1 });
  await rejectsWith(callTool('re_secrets', { path: file, kinds: ['passwords'] }), 'INVALID_ARGUMENT');
  await rejectsWith(callTool('re_secrets', { path: file, chunkBytes: 4096 }), 'INVALID_ARGUMENT', /Unknown argument "chunkBytes"/);
});

test('re_rules: bundled packs list, own rules check and scan (own rules turn the bundled packs off)', async () => {
  const listed = await callTool('re_rules', { action: 'list', limit: 1 });
  assert.equal(listed.kind, 'rules-list'); assert.ok(listed.counts.rules > 10); assert.equal(listed.rules.shown, 1);
  const rules = 'rule demo_marker : demo {\n  strings:\n    $a = "HANGAR-MARK"\n  condition:\n    $a\n}\n';
  assert.equal((await callTool('re_rules', { action: 'check', rules })).ok, true);
  const file = await put('build/blob.bin', cat(Buffer.alloc(64), 'HANGAR-MARK', Buffer.alloc(64)));
  const r = await callTool('re_rules', { path: file, rules });
  assert.equal(r.kind, 'rules'); assert.equal(r.counts.rules, 1, 'only the given rule: the bundled packs are off');
  assert.deepEqual(r.matches.items.map(m => [m.rule, m.strings[0].offset]), [['demo_marker', 64]]);
  assert.ok((await callTool('re_rules', { path: file, rules, packs: ['packers'] })).counts.rules > 1, 'packs brings bundled rules back');
  assert.match(tools.find(t => t.name === 're_rules').inputSchema.properties.rules.description, /without packs turns the bundled packs off/);
});

test('re_wasm: summary, and write:true puts the listing in the workspace', async () => {
  const file = await put('web/game.wasm', Buffer.from('0061736d01000000', 'hex'));
  const r = await callTool('re_wasm', { file });
  assert.equal(r.kind, 'wasm'); assert.equal(r.counts.functions, 0); assert.equal(r.written, undefined);
  const w = await callTool('re_wasm', { file, write: true });
  assert.ok(inHome(w.written.path), w.written.path);
  assert.match(await fs.readFile(w.written.path, 'utf8'), /\(module/);
  const out = path.join(dir, 'wasm-out');
  assert.equal(path.dirname((await callTool('re_wasm', { file, out })).written.path), out, 'out wins over the workspace');
});

test('re_wire: inline hex as protobuf, and write:true saves the tree', async () => {
  const r = await callTool('re_wire', { hex: '0a03616263' });
  assert.equal(r.format, 'protobuf'); assert.equal(r.fields[0].value, 'abc'); assert.equal(r.written, undefined);
  const w = await callTool('re_wire', { base64: Buffer.from('0a03616263', 'hex').toString('base64'), format: 'protobuf', write: true });
  assert.ok(w.written.length >= 1 && w.written.every(inHome), JSON.stringify(w.written));
  await rejectsWith(callTool('re_wire', {}), 'INVALID_ARGUMENT', /exactly one of file, hex or base64/);
});

test('re_sqlite: schema, rows with where (text and number values) and search', async () => {
  const file = await put('saves/game.db', sqliteDb('pilots', 'CREATE TABLE pilots(name TEXT, score INT)', [['Ann', 7], ['Bob', 42]]));
  const schema = await callTool('re_sqlite', { file });
  assert.equal(schema.kind, 'sqlite');
  assert.deepEqual(schema.tables.items.map(t => [t.name, t.rows, t.columns.map(c => c.name)]), [['pilots', 2, ['name', 'score']]]);
  const byText = await callTool('re_sqlite', { file, action: 'rows', table: 'pilots', where: { column: 'name', op: 'contains', value: 'bo' } });
  assert.deepEqual(byText.rows.map(r => r.name), ['Bob']);
  const byNumber = await callTool('re_sqlite', { file, action: 'rows', table: 'pilots', columns: ['name'], where: { column: 'score', op: '<', value: 10 } });
  assert.deepEqual(byNumber.rows.map(r => r.name), ['Ann']);
  assert.equal((await callTool('re_sqlite', { file, action: 'search', match: 'ann' })).hits[0].table, 'pilots');
  await rejectsWith(callTool('re_sqlite', { file, action: 'rows', table: 'pilots', where: { column: 'score', op: 'like', value: 1 } }), 'INVALID_ARGUMENT', /op must be one of/);
  await rejectsWith(callTool('re_sqlite', { file, action: 'rows', table: 'pilots', where: { column: 'score', op: '=', value: 1, extra: true } }), 'INVALID_ARGUMENT', /Unknown argument "extra" in where/);
});

test('re_python: a .pyc gives its Python version, names and code objects', async () => {
  const file = await put('py/app.pyc', pyc311());
  const r = await callTool('re_python', { file });
  assert.equal(r.pythonVersion, '3.11'); assert.equal(r.module.filename, 'game/app.py');
  assert.deepEqual(r.names.items, ['os']);
  const code = await callTool('re_python', { file, action: 'code' });
  assert.equal(code.codeObjects.total, 1);
});

test('re_lua: a Lua 5.4 chunk gives version, functions and globals', async () => {
  const file = await put('lua/main.luac', Buffer.from(LUA54, 'hex'));
  const r = await callTool('re_lua', { file });
  assert.equal(r.kind, 'lua-bytecode'); assert.equal(r.version, 'Lua 5.4'); assert.equal(r.counts.functions, 2);
  assert.ok(r.globals.read.items.some(g => g.name === 'print'));
  const listing = await callTool('re_lua', { file, action: 'disassemble', function: '0/0', limit: 5 });
  assert.equal(listing.function.path, '0/0'); assert.ok(listing.instructions.shown >= 1);
});

test('re_gosym: Rust markers give the compiler and crates', async () => {
  const file = await put('bin/tool', cat('\x7fELF', Buffer.alloc(60), 'rustc version 1.75.0 (82e1608df 2023-12-21)\0',
    '/home/carol/.cargo/registry/src/index.crates.io-6f17d22bba15001f/serde_json-1.0.108/src/de.rs\0', '/rustc/82e1608dfa6e0b5569232559e3d385fea5a93112/library/core/src/fmt/mod.rs\0'));
  const r = await callTool('re_gosym', { file });
  assert.equal(r.language, 'rust');
  const modules = await callTool('re_gosym', { file, action: 'modules' });
  assert.match(JSON.stringify(modules), /serde_json/);
  await rejectsWith(callTool('re_gosym', { file: await put('bin/plain', Buffer.alloc(256, 0x41)) }), 'BAD_FORMAT');
});

test('re_classes: demangles names without a file', async () => {
  const r = await callTool('re_classes', { names: ['_ZN4heli5Pilot3flyEv', '?fly@Pilot@heli@@QEAAXXZ', 'plain_c_name'] });
  assert.equal(r.kind, 'cpp-demangle');
  assert.equal(r.names[0].demangled, 'heli::Pilot::fly()');
  assert.match(r.names[1].demangled, /heli::Pilot::fly/);
  assert.equal(r.notMangled, 1);
  await rejectsWith(callTool('re_classes', {}), 'INVALID_ARGUMENT', /file .* or names/);
});

test('re_addressables: a JSON catalog gives the address and its asset', async () => {
  const file = await put('aa/catalog.json', JSON.stringify(addressablesCatalog()));
  const r = await callTool('re_addressables', { path: file });
  assert.equal(r.kind, 'unity-addressables'); assert.equal(r.format, 'json-catalog');
  assert.equal(r.counts.assets, 1);
  assert.equal(r.assets[0].address, 'Enemy'); assert.equal(r.assets[0].internalId, 'Assets/Prefabs/Enemy.prefab');
  assert.equal((await callTool('re_addressables', { path: path.dirname(file), kind: 'providers' })).listed, 'providers', 'a folder finds the catalog');
});

test('re_sbom: a version string in a binary, and the CycloneDX file in the workspace', async () => {
  const exe = Buffer.alloc(4096); exe.write('MZ'); exe.write(' deflate 1.2.13 Copyright 1995-2022 Jean-loup Gailly and Mark Adler ', 0x100, 'latin1');
  const file = await put('build/game.exe', exe);
  const r = await callTool('re_sbom', { path: file });
  assert.equal(r.kind, 'sbom');
  assert.deepEqual(r.components.map(c => [c.name, c.version, c.license]), [['zlib', '1.2.13', 'Zlib']]);
  const bom = await callTool('re_sbom', { path: file, format: 'cyclonedx' });
  assert.ok(inHome(bom.bom.path), bom.bom.path);
  assert.equal(JSON.parse(await fs.readFile(bom.bom.path, 'utf8')).bomFormat, 'CycloneDX');
});

test('port_material: a Unity Standard material becomes a StandardMaterial3D in the workspace', async () => {
  const file = await put('unity/Assets/Materials/Hull.mat', UNITY_MAT);
  const r = await callTool('port_material', { path: file });
  assert.equal(r.kind, 'unity-materials'); assert.equal(r.counts.written, 1);
  const m = r.materials[0];
  assert.equal(m.shader.family, 'builtin-standard'); assert.equal(m.properties.albedo_color, 'Color(1, 0.5, 0.25, 1)'); assert.equal(m.properties.roughness, '0.75');
  assert.deepEqual(m.unmapped.map(u => u.property), ['_Parallax'], 'what has no equivalent is listed');
  assert.ok(inHome(m.output), m.output);
  assert.match(await fs.readFile(m.output, 'utf8'), /^\[gd_resource type="StandardMaterial3D"/);
  const dry = await callTool('port_material', { path: file, write: 'false' });
  assert.equal(dry.counts.written, 0); assert.equal(dry.out, undefined);
});

// ---------------------------------------------------------------- schemas and listings
test('arguments: an unknown one is refused with a suggestion, slips are coerced and said so', async () => {
  const file = path.join(dir, 'build/game.exe');
  await rejectsWith(callTool('re_sbom', { path: file, formt: 'cyclonedx' }), 'INVALID_ARGUMENT', /Unknown argument "formt" \(did you mean "format"\?\)/);
  await rejectsWith(callTool('re_wasm', { path: file }), 'INVALID_ARGUMENT', /Unknown argument "path" \(did you mean "file"\?\)/);
  const r = await callTool('re_sbom', { path: file, format: 'CycloneDX', limit: 5000 });
  assert.deepEqual(r.adjusted, { format: 'read "CycloneDX" as "cyclonedx"', limit: 'lowered to the maximum 1000' });
  assert.ok(r.bom);
  const names = await callTool('re_classes', { names: '_ZN3foo3barEv', limit: '5' });
  assert.deepEqual(names.adjusted, { names: 'wrapped the single value in a list' });
  assert.equal(names.names[0].demangled, 'foo::bar()');
});

test('a damaged file is a BAD_FORMAT answer, not an internal error', async () => {
  await rejectsWith(callTool('re_wasm', { file: await put('bad/x.wasm', 'not wasm at all') }), 'BAD_FORMAT');
  await rejectsWith(callTool('re_sqlite', { file: await put('bad/x.db', 'not a database, just text') }), 'BAD_FORMAT');
  await rejectsWith(callTool('re_lua', { file: await put('bad/x.luac', Buffer.from('1b4c7561540019930d0a1a0a', 'hex')) }), 'BAD_FORMAT');
  await rejectsWith(callTool('re_python', { file: await put('bad/x.pyc', cat(Buffer.from([0xa7, 0x0d, 0x0d, 0x0a]), Buffer.alloc(12), u8(0xe3), Buffer.alloc(3, 0xff))) }), 'BAD_FORMAT');
});

test('every tool: brief, description within the limits, annotations; the MCP list never sends more than 1024 characters', async () => {
  for (const name of NEW) assert.ok(tools.some(t => t.name === name), `${name} is a tool`);
  for (const t of tools) {
    assert.ok(t.title, `${t.name}: title`);
    assert.equal(typeof t.annotations?.readOnlyHint, 'boolean', `${t.name}: annotations`);
    assert.equal(t.inputSchema.additionalProperties, false, `${t.name}: additionalProperties`);
    if (!NEW.includes(t.name)) continue;
    assert.ok(t.brief.length <= 160, `${t.name}: brief is ${t.brief.length} characters`);
    assert.ok(t.description.length <= 1000, `${t.name}: description is ${t.description.length} characters`);
    assert.match(t.description, /Limits: /, `${t.name}: the description says what it does not do`);
  }
  // A tool that can write files (an out folder) is not read-only.
  for (const name of NEW) { const t = tools.find(x => x.name === name); assert.equal(t.annotations.readOnlyHint, !('out' in t.inputSchema.properties), name); }
  for (const profile of Object.keys(PROFILES)) {
    const relay = createRelay({}, { engine: false, profile });
    try {
      const listed = relay.listTools();
      for (const t of listed) {
        assert.ok(t.description.length <= 1024, `${profile}: ${t.name} lists ${t.description.length} characters`);
        assert.ok(t.annotations, `${profile}: ${t.name} annotations`);
        assert.equal(t.brief, undefined, 'brief is not part of an MCP tool');
      }
      if (profile !== 'compact') for (const name of NEW) assert.ok(listed.some(t => t.name === name), `${profile} lists ${name}`);
      else {
        for (const name of NEW) assert.ok(!listed.some(t => t.name === name), `compact leaves ${name} out of the list (it can still be called)`);
        for (const t of listed.filter(x => tools.some(y => y.name === x.name))) assert.ok(t.description.length <= 300, `compact: ${t.name} is one line`);
      }
    } finally { relay.close(); }
  }
});

test('CLI: every new tool has a command, and positional and dotted arguments reach the schema', () => {
  for (const name of NEW) assert.ok(Object.values(ALIASES).includes(name), `${name} has a command`);
  assert.equal(ALIASES.sqlite, 're_sqlite'); assert.equal(ALIASES.material, 'port_material'); assert.equal(ALIASES.yara, 're_rules');
  assert.deepEqual(parseArgs('re_sqlite', ['save.db', 'users', '--action', 'rows', '--where.column', 'score', '--where.op', '>', '--where.value', '10', '--columns', 'id,name']),
    { file: 'save.db', table: 'users', action: 'rows', where: { column: 'score', op: '>', value: 10 }, columns: ['id', 'name'] });
  assert.deepEqual(parseArgs('re_sourcemap', ['dist/app.js', '--locate.line', '1', '--locate.column', '5120', '--include-dependencies']), { path: 'dist/app.js', locate: { line: 1, column: 5120 }, includeDependencies: true });
  assert.deepEqual(parseArgs('re_wire', ['--hex', '0a03616263', '--write']), { hex: '0a03616263', write: true });
  assert.deepEqual(parseArgs('port_material', ['./Unity', './out', '--write', 'false']), { path: './Unity', out: './out', write: false });
});
