import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tempDir, buildPng, buildPck, buildDotNetDll, buildIl2cppMetadata } from './helpers.mjs';

const dir = await tempDir();
process.env.REVERSEPORT_HOME = path.join(dir, 'home');
const { identify, findSignatures, strideGuess } = await import('../src/formats.mjs');
const { categoryOf } = await import('../src/scan.mjs');
const { probe, carve, compare } = await import('../src/compare.mjs');

function wav(seconds = 0.01) {
  const data = Buffer.alloc(Math.round(44100 * seconds) * 2);
  const h = Buffer.alloc(44);
  h.write('RIFF', 0); h.writeUInt32LE(36 + data.length, 4); h.write('WAVEfmt ', 8); h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(1, 22); h.writeUInt32LE(44100, 24); h.writeUInt32LE(88200, 28); h.writeUInt16LE(2, 32); h.writeUInt16LE(16, 34); h.write('data', 36); h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

test('identifies formats by content', () => {
  assert.equal(identify(buildPng()).id, 'png');
  assert.equal(identify(wav()).id, 'wav');
  assert.equal(identify(buildPck({ 'res://a': 'x' })).id, 'godot-pck');
  assert.equal(identify(Buffer.from('[gd_scene load_steps=2 format=3]\n')).id, 'godot-scene');
  assert.equal(identify(Buffer.from('%YAML 1.1\n%TAG !u! tag:unity3d.com,2011:\n')).id, 'unity-yaml');
  assert.equal(identify(Buffer.from('PACK')).id, 'pak');
  assert.notEqual(identify(Buffer.from('PAK!')).id, 'pak');
  assert.equal(identify(Buffer.from('FSB5')).id, 'fsb5');
  // #137: the issue's three samples (magic + zeros, 64 bytes each).
  assert.equal(identify(Buffer.concat([Buffer.from([0x03, 0x02, 0x23, 0x07]), Buffer.alloc(60)])).id, 'spirv');
  assert.equal(identify(Buffer.concat([Buffer.from('DXBC', 'latin1'), Buffer.alloc(60)])).id, 'dxbc');
  assert.equal(identify(Buffer.concat([Buffer.from('ttcf\0\x01\0\0', 'latin1'), Buffer.alloc(60)])).id, 'ttc');
});

test('identifies GPU texture formats (KTX2, PVR, ASTC, QOI) and sorts them as images (#73)', () => {
  const qoi = (w, h, channels) => { const b = Buffer.alloc(14); b.write('qoif', 0); b.writeUInt32BE(w, 4); b.writeUInt32BE(h, 8); b[12] = channels; return b; };
  const ktx2 = Buffer.from([0xab, 0x4b, 0x54, 0x58, 0x20, 0x32, 0x30, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ktx1 = Buffer.from([0xab, 0x4b, 0x54, 0x58, 0x20, 0x31, 0x31, 0xbb, 0x0d, 0x0a, 0x1a, 0x0a]);
  for (const [buf, id] of [[ktx2, 'ktx2'], [ktx1, 'ktx'], [Buffer.from([0x50, 0x56, 0x52, 0x03, 0, 0, 0, 0]), 'pvr'], [Buffer.from([0x13, 0xab, 0xa1, 0x5c, 4, 4, 1, 0, 0, 0]), 'astc'], [qoi(64, 64, 3), 'qoi'], [qoi(1, 1, 4), 'qoi']]) {
    const r = identify(buf);
    assert.equal(r.id, id);
    assert.equal(r.category, 'image');
  }
  // KTX 2 is no longer reported as plain KTX 1.
  assert.notEqual(identify(ktx2).id, 'ktx');
  // Look-alikes
  assert.notEqual(identify(qoi(64, 64, 5)).id, 'qoi', 'QOI channels must be 3 or 4');
  assert.notEqual(identify(qoi(0, 64, 4)).id, 'qoi', 'QOI width must be nonzero');
  assert.notEqual(identify(Buffer.from('qoif')).id, 'qoi', 'truncated QOI header');
  assert.notEqual(identify(Buffer.from([0x50, 0x56, 0x52, 0x02, 0, 0, 0, 0])).id, 'pvr', 'PVR v2 is not v3');
  assert.notEqual(identify(Buffer.from([0x13, 0xab, 0xa1, 0x5d])).id, 'astc', 'wrong ASTC magic');
  // re_scan sorts the texture extensions into the image category.
  for (const ext of ['.ktx2', '.pvr', '.astc', '.qoi', '.basis']) assert.equal(categoryOf({ ext, rel: `tex${ext}` }), 'image');
});

test('identifies Basis Universal (.basis) textures and rejects look-alikes (#301)', () => {
  const basis = (ver, headerSize, extra = 0) => {
    const b = Buffer.alloc(6 + extra);
    b[0] = 0x73; b[1] = 0x42; // 'sB' (uint16 LE 0x4273)
    b.writeUInt16LE(ver, 2);
    b.writeUInt16LE(headerSize, 4);
    return b;
  };
  const valid = identify(basis(0x10, 77, 71));
  assert.equal(valid.id, 'basis');
  assert.equal(valid.category, 'image');
  assert.match(valid.name, /Basis Universal/);
  // Minimal 6-byte header still matches.
  assert.equal(identify(basis(0x10, 77)).id, 'basis');
  // Look-alikes: wrong header size, truncated header, or wrong signature.
  assert.notEqual(identify(basis(0x10, 76)).id, 'basis', 'header size must be 77');
  assert.notEqual(identify(basis(0x10, 78)).id, 'basis', 'header size must be 77');
  assert.notEqual(identify(Buffer.from([0x73, 0x42, 0x10, 0x00, 0x4d])).id, 'basis', 'truncated header');
  assert.notEqual(identify(Buffer.from([0x73, 0x43, 0x10, 0x00, 0x4d, 0x00])).id, 'basis', 'wrong magic');
  assert.notEqual(identify(Buffer.from([0x42, 0x73, 0x10, 0x00, 0x4d, 0x00])).id, 'basis', 'swapped magic bytes');
});

test('identifies compiled shaders and TrueType collections, rejects near misses (#137)', () => {
  const head = (bytes, len = 64) => { const b = Buffer.alloc(len); Buffer.from(bytes).copy(b); return b; };
  // SPIR-V: both endiannesses, and the 4-byte-multiple rule.
  assert.equal(identify(head([0x07, 0x23, 0x02, 0x03])).id, 'spirv', 'big-endian SPIR-V');
  assert.equal(identify(head([0x03, 0x02, 0x23, 0x07], 4)).id, 'spirv', 'magic alone is a whole number of words');
  assert.notEqual(identify(head([0x03, 0x02, 0x23, 0x07], 7)).id, 'spirv', '7 bytes is not a stream of 32-bit words');
  assert.notEqual(identify(head([0x03, 0x02, 0x23, 0x07], 5)).id, 'spirv', '5 bytes is not a stream of 32-bit words');
  assert.notEqual(identify(head([0x03, 0x02, 0x23, 0x08])).id, 'spirv', 'wrong magic');
  // DXBC: the container fourcc at offset 0.
  assert.equal(identify(head([...Buffer.from('DXBC', 'latin1')])).id, 'dxbc');
  assert.notEqual(identify(head([...Buffer.from('DXBD', 'latin1')])).id, 'dxbc');
  // TTC: 'ttcf' plus a header version of 1.0 or 2.0 (big-endian).
  assert.equal(identify(head([...Buffer.from('ttcf', 'latin1'), 0x00, 0x02, 0x00, 0x00])).id, 'ttc', 'TTC header version 2.0');
  assert.notEqual(identify(head([...Buffer.from('ttcf', 'latin1'), 0x00, 0x03, 0x00, 0x00])).id, 'ttc', 'unknown TTC header version');
  assert.notEqual(identify(head([...Buffer.from('ttcX', 'latin1'), 0x00, 0x01, 0x00, 0x00])).id, 'ttc', 'wrong tag');
  // Categories: compiled code is executable, fonts are fonts.
  assert.equal(identify(head([0x03, 0x02, 0x23, 0x07])).category, 'executable');
  assert.equal(identify(head([...Buffer.from('DXBC', 'latin1')])).category, 'executable');
  assert.equal(identify(head([...Buffer.from('ttcf', 'latin1'), 0x00, 0x01, 0x00, 0x00])).category, 'font');
});

test('finds, sizes and carves files embedded in a blob', async () => {
  const png = buildPng(), w = wav();
  const blob = Buffer.concat([Buffer.alloc(1000, 7), png, Buffer.alloc(333, 1), w, Buffer.alloc(50)]);
  const file = path.join(dir, 'blob.bin');
  await fs.writeFile(file, blob);
  const hits = (await findSignatures(file)).hits;
  assert.deepEqual(hits.map(h => [h.id, h.offset, h.size]), [['png', 1000, png.length], ['wav', 1000 + png.length + 333, w.length]]);
  const c = await carve({ file, offset: 1000 + png.length + 333 });
  assert.equal(c.identified.id, 'wav');
  assert.ok((await fs.readFile(c.file)).equals(w));
  const p = await probe({ file, offset: 1000, length: 32 });
  assert.equal(p.identified.id, 'png');
  assert.match(p.hex, /^000003e8  89 50 4e 47/);
});

test('guesses record strides of a table', () => {
  const rows = [];
  for (let i = 0; i < 400; i++) { const r = Buffer.alloc(24); r.writeUInt32LE(i, 0); r.write('ITEM', 4); r.writeFloatLE(i * 0.5, 8); r.writeUInt16LE(0xbeef, 20); rows.push(r); }
  assert.equal(strideGuess(Buffer.concat(rows))[0].stride, 24);
});

test('compares folders and files', async () => {
  const a = path.join(dir, 'a'), b = path.join(dir, 'b');
  await fs.mkdir(a); await fs.mkdir(b);
  await fs.writeFile(path.join(a, 'same.txt'), 'x'); await fs.writeFile(path.join(b, 'same.txt'), 'x');
  await fs.writeFile(path.join(a, 'old.txt'), 'gone'); await fs.writeFile(path.join(b, 'new.txt'), 'new');
  await fs.writeFile(path.join(a, 'ch.bin'), Buffer.alloc(10000, 1)); await fs.writeFile(path.join(b, 'ch.bin'), Buffer.concat([Buffer.alloc(5000, 1), Buffer.alloc(5000, 2)]));
  const r = await compare({ a, b });
  assert.deepEqual(r.summary, { added: 1, removed: 1, changed: 1, unchanged: 1 });
  const f = await compare({ a: path.join(a, 'ch.bin'), b: path.join(b, 'ch.bin') });
  assert.equal(f.kind, 'bytes');
  assert.equal(f.firstDifference, 5000);
  const pa = path.join(dir, 'v1.pck'), pb = path.join(dir, 'v2.pck');
  await fs.writeFile(pa, buildPck({ 'res://a.gd': 'a', 'res://b.gd': 'b' }));
  await fs.writeFile(pb, buildPck({ 'res://a.gd': 'a', 'res://b.gd': 'bb', 'res://c.gd': 'c' }));
  const pk = await compare({ a: pa, b: pb });
  assert.equal(pk.kind, 'archives');
  assert.deepEqual(pk.summary, { added: 1, removed: 0, changed: 1, entriesA: 2, entriesB: 3 });
});

test('compares two .NET builds by type and method, and says how to go deeper', async () => {
  const a = path.join(dir, 'Game-1.dll'), b = path.join(dir, 'Game-2.dll');
  await fs.writeFile(a, buildDotNetDll({ types: { Player: ['Awake', 'Update'], Enemy: ['OnTriggerEnter'] } }));
  await fs.writeFile(b, buildDotNetDll({ types: { Player: ['Awake', 'Update', 'Jump'], Boss: ['Rage'] } }));
  const r = await compare({ a, b });
  assert.equal(r.kind, 'binaries');
  assert.equal(r.identical, false);
  assert.deepEqual(r.dotnet.typesAdded, ['MiniHeli.Boss']);
  assert.deepEqual(r.dotnet.typesRemoved, ['MiniHeli.Enemy']);
  assert.deepEqual(r.dotnet.methodsAdded.sort(), ['MiniHeli.Boss::Rage', 'MiniHeli.Player::Jump']);
  assert.deepEqual(r.dotnet.methodsRemoved, ['MiniHeli.Enemy::OnTriggerEnter']);
  assert.match(r.next, /inspect_managed_artifact/);
  const same = await compare({ a, b: a });
  assert.equal(same.identical, true);
  assert.equal(same.next, undefined, 'nothing to follow up when the builds are the same');
});

test('compares two IL2CPP metadata files by type, method and literal', async () => {
  const oldTypes = [
    ['mscorlib.dll', 'System', 'Object', ['ToString', 'GetHashCode']],
    ['Assembly-CSharp.dll', '', 'Player', ['Awake', 'Update', 'Jump']],
    ['Assembly-CSharp.dll', 'Game.UI', 'HealthBar', ['SetValue']],
    ['Assembly-CSharp.dll', 'Game', 'SaveSystem', ['Save', 'Load']],
  ];
  const newTypes = [
    ['mscorlib.dll', 'System', 'Object', ['ToString', 'GetHashCode', 'Equals']],
    ['Assembly-CSharp.dll', '', 'Player', ['Awake', 'Update', 'Jump', 'Jump', 'Dash']],
    ['Assembly-CSharp.dll', 'Game.UI', 'QuestLog', ['Show']],
    ['Game.dll', 'Game', 'SaveSystem', ['Save', 'Load']],
  ];
  const a = path.join(dir, 'meta-1.dat'), b = path.join(dir, 'meta-2.dat');
  await fs.writeFile(a, buildIl2cppMetadata({ types: oldTypes }));
  await fs.writeFile(b, buildIl2cppMetadata({ types: newTypes, literals: ['Game Over', 'Press start', 'Quest complete'] }));
  const r = await compare({ a, b });
  assert.equal(r.kind, 'il2cpp-metadata');
  assert.deepEqual(r.metadataVersion, [29, 29]);
  assert.equal(r.identical, false);
  assert.deepEqual(r.assemblies.added, ['Game.dll']);
  assert.deepEqual(r.assemblies.removed, []);
  assert.deepEqual(r.assemblies.changed, [{ name: 'Assembly-CSharp.dll', typesA: 3, typesB: 2 }]);
  assert.deepEqual(r.typesAdded, ['Game.UI.QuestLog']);
  assert.deepEqual(r.typesRemoved, ['Game.UI.HealthBar']);
  assert.deepEqual(r.methodsAdded, ['Player::Dash']);
  assert.deepEqual(r.methodsRemoved, []);
  assert.deepEqual(r.overloadsChanged, [{ method: 'Player::Jump', before: 1, after: 2 }]);
  assert.deepEqual(r.movedAssembly, [{ type: 'Game.SaveSystem', from: 'Assembly-CSharp.dll', to: 'Game.dll' }]);
  assert.deepEqual(r.stringLiterals, { added: ['Quest complete'], removed: [] });
  assert.deepEqual(r.system, [{ assembly: 'mscorlib.dll', typesAdded: 0, typesRemoved: 0, methodsAdded: 1, methodsRemoved: 0 }]);
  assert.equal(r.counts.typesAdded, r.typesAdded.length);
  assert.equal(r.counts.literalsAdded, 1);
  assert.match(r.next, /re_binary/);
  const same = await compare({ a, b: a });
  assert.equal(same.kind, 'il2cpp-metadata');
  assert.equal(same.identical, true);
  assert.equal(same.next, undefined);
  const v31 = path.join(dir, 'meta-v31.dat');
  const bumped = Buffer.from(await fs.readFile(a));
  bumped.writeInt32LE(31, 4);
  await fs.writeFile(v31, bumped);
  const ver = await compare({ a, b: v31 });
  assert.deepEqual(ver.metadataVersion, [29, 31]);
  assert.equal(ver.identical, false);
  assert.ok(ver.next);
  const player = ['Assembly-CSharp.dll', '', 'Player', ['Awake']];
  const bar = ['Assembly-CSharp.dll', 'Game.UI', 'HealthBar', ['SetValue']];
  const en = ['Assembly-CSharp.dll', '', 'Enumerator', []];
  const two = path.join(dir, 'en-2.dat'), three = path.join(dir, 'en-3.dat'), none = path.join(dir, 'en-0.dat'), pair = path.join(dir, 'en-pair.dat');
  await fs.writeFile(two, buildIl2cppMetadata({ types: [player, en, en] }));
  await fs.writeFile(three, buildIl2cppMetadata({ types: [player, en, en, en] }));
  await fs.writeFile(none, buildIl2cppMetadata({ types: [player, bar] }));
  await fs.writeFile(pair, buildIl2cppMetadata({ types: [player, bar, en, en] }));
  const reps = await compare({ a: two, b: three });
  assert.deepEqual(reps.repeatedNames, [{ type: 'Enumerator', assembly: 'Assembly-CSharp.dll', before: 2, after: 3 }]);
  assert.equal(reps.counts.repeatedNames, 1);
  assert.ok(!reps.typesAdded.includes('Enumerator') && !reps.typesRemoved.includes('Enumerator'));
  const born = await compare({ a: none, b: pair });
  assert.deepEqual(born.repeatedNames, [{ type: 'Enumerator', assembly: 'Assembly-CSharp.dll', before: 0, after: 2 }]);
  const enc = Buffer.alloc(128);
  enc.writeUInt32LE(0xfab11baf, 0);
  enc.writeInt32LE(29, 4);
  const encPath = path.join(dir, 'enc-meta.dat');
  await fs.writeFile(encPath, enc);
  const bad = await compare({ a, b: encPath });
  assert.equal(bad.kind, 'bytes');
  assert.match(bad.note, /identifier table/);
  const oldDir = path.join(dir, 'old-build', 'Game_Data', 'il2cpp_data', 'Metadata');
  const newDir = path.join(dir, 'new-build', 'Game_Data', 'il2cpp_data', 'Metadata');
  await fs.mkdir(oldDir, { recursive: true });
  await fs.mkdir(newDir, { recursive: true });
  await fs.writeFile(path.join(oldDir, 'global-metadata.dat'), buildIl2cppMetadata({ types: oldTypes }));
  await fs.writeFile(path.join(newDir, 'global-metadata.dat'), buildIl2cppMetadata({ types: newTypes, literals: ['Game Over', 'Press start', 'Quest complete'] }));
  const folders = await compare({ a: path.join(dir, 'old-build'), b: path.join(dir, 'new-build') });
  assert.equal(folders.kind, 'folders');
  assert.match(folders.next, /re_compare/);
  assert.match(folders.next, /global-metadata\.dat/);
});

test('game archives: Doom WAD, Quake WAD2/3, XNB, VPK; Git packs are not Quake PAKs', () => {
  const head = (magic, ...u32) => { const b = Buffer.alloc(magic.length + u32.length * 4); b.write(magic, 0, 'latin1'); u32.forEach((n, i) => b.writeUInt32LE(n, magic.length + i * 4)); return b; };
  const ba2 = type => { const b = Buffer.alloc(12); b.write('BTDX', 0, 'latin1'); b.writeUInt32LE(1, 4); b.write(type, 8, 'latin1'); return b; };
  assert.equal(identify(head('IWAD', 2, 12)).id, 'wad');
  assert.equal(identify(head('PWAD', 1, 64)).id, 'wad');
  assert.equal(identify(head('WAD3', 3, 1024)).id, 'wad-quake');
  assert.equal(identify(Buffer.from([0x58, 0x4e, 0x42, 0x77, 5, 0, 0x10, 0, 0, 0])).id, 'xnb', 'XNB, Windows, XNA 4');
  assert.equal(identify(Buffer.from([0x58, 0x4e, 0x42, 0x64, 5, 0, 0x10, 0, 0, 0])).id, 'xnb', 'MonoGame DesktopGL');
  assert.equal(identify(Buffer.from([0x34, 0x12, 0xaa, 0x55, 2, 0, 0, 0, 0, 0, 0, 0])).id, 'vpk');
  assert.equal(identify(head('PACK', 12, 128)).id, 'pak');
  const git = Buffer.from('PACK\0\0\0\x02\0\0\0\x07', 'latin1');
  assert.equal(identify(git).id, 'git-pack');
  assert.equal(identify(head('MPQ\x1a', 32)).id, 'mpq', 'MPQ header, version 1');
  assert.equal(identify(head('MPQ\x1a', 68)).id, 'mpq', 'MPQ header, version 3');
  assert.equal(identify(head('MPQ\x1b', 512, 512, 32)).id, 'mpq', 'MPQ user-data block (StarCraft II map/replay)');
  assert.equal(identify(Buffer.from('CPK @UTF', 'latin1')).id, 'cpk');
  assert.equal(identify(Buffer.from('CPK \0\0\0\0', 'latin1')).id, 'cpk', 'CPK with masked @UTF table');
  assert.equal(identify(head('BSA\0', 103, 36)).id, 'bsa', 'BSA version 103 (Oblivion)');
  assert.equal(identify(head('BSA\0', 104, 36)).id, 'bsa', 'BSA version 104 (Fallout 3 / New Vegas)');
  assert.equal(identify(head('BSA\0', 105, 36)).id, 'bsa', 'BSA version 105 (Skyrim)');
  assert.equal(identify(ba2('GNRL')).id, 'ba2', 'BA2 general archive (Fallout 4)');
  assert.equal(identify(ba2('DX10')).id, 'ba2', 'BA2 texture archive');
  assert.equal(identify(ba2('GNMF')).id, 'ba2', 'BA2 mesh archive');
  assert.equal(identify(Buffer.from('-==--==--==--==-', 'latin1')).id, 'unreal-utoc', 'Unreal IoStore .utoc');
  // Look-alikes
  assert.notEqual(identify(head('IWAD', 2, 4)).id, 'wad', 'directory inside the header');
  assert.notEqual(identify(Buffer.from('XNBz\x05')).id, 'xnb', 'unknown platform');
  assert.notEqual(identify(Buffer.from('XNBw\x09')).id, 'xnb', 'unknown version');
  assert.notEqual(identify(Buffer.from([0x34, 0x12, 0xaa, 0x55, 9, 0, 0, 0])).id, 'vpk', 'unknown VPK version');
  assert.notEqual(identify(head('PACK', 12, 100)).id, 'pak', 'directory length not a multiple of 64');
  assert.notEqual(identify(head('MPQ\x1a', 4)).id, 'mpq', 'MPQ header size below 32');
  assert.notEqual(identify(head('MPQ\x1b', 512, 512, 4)).id, 'mpq', 'MPQ user-data block with header size below 32');
  assert.notEqual(identify(Buffer.from('CPKX', 'latin1')).id, 'cpk', 'CPK without the trailing space');
  assert.notEqual(identify(head('BSA\0', 2, 36)).id, 'bsa', 'BSA version 2');
  assert.notEqual(identify(head('BSA\0', 104, 32)).id, 'bsa', 'BSA header size not 36');
  assert.notEqual(identify(ba2('XXXX')).id, 'ba2', 'BA2 with unknown type');
  assert.notEqual(identify(Buffer.from('-==--==--==--===', 'latin1')).id, 'unreal-utoc', 'utoc magic with a wrong final byte');
});

test('INI-style text is not JSON, and an SVG is not plain text (#172)', () => {
  const id = text => identify(Buffer.from(text));
  const ini = id('[remap]\n\nimporter="texture"\ntype="CompressedTexture2D"\n');
  assert.equal(ini.id, 'ini');
  assert.equal(ini.category, 'text');
  for (const text of ['[Settings]\nfullscreen=1\n', '[Settings]\r\nfullscreen=1\r\n', '[preset.0]\n\nname="Web"\n', '[Desktop Entry]\nName=App\n', '[empty]', '[a]\n[b]\n', '[x] ; note\n# more\nkey = value\n']) assert.equal(id(text).id, 'ini', text);
  // JSON that starts with "[" stays JSON.
  for (const text of ['[1, 2]', '["a"]', '[{"a": 1}]', '[{"a":1}]', '[]', '[\n  1\n]', '[true]', '[ null ]', '{"a":1}']) assert.equal(id(text).id, 'json', text);
  // The Godot kinds are matched before INI.
  assert.equal(id('[gd_scene load_steps=2 format=3]\n').id, 'godot-scene');
  assert.equal(id('[gd_resource type="Theme" format=3]\n').id, 'godot-text-resource');
  assert.equal(id('; Engine configuration file.\n\n[application]\n').id, 'godot-project');
  // SVG: by its root element, with or without an XML declaration, comments and a doctype.
  const svg = id('<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"></svg>\n');
  assert.deepEqual(svg, { id: 'svg', name: 'SVG image', category: 'text' });
  assert.equal(id('<?xml version="1.0"?>\n<svg xmlns="http://www.w3.org/2000/svg"/>').id, 'svg');
  assert.equal(id('<?xml version="1.0" encoding="UTF-8"?>\n<!-- made by hand -->\n<!DOCTYPE svg PUBLIC "-//W3C//DTD SVG 1.1//EN" "http://www.w3.org/Graphics/SVG/1.1/DTD/svg11.dtd">\n<svg>').id, 'svg');
  assert.equal(id('<?xml version="1.0"?>\n<root/>').id, 'xml');
  assert.equal(id('<svgfoo>').id, 'text');
});

test('RGSS archive detection requires the full magic and supported version', () => {
  for (const version of [1, 3]) assert.equal(identify(Buffer.from(`RGSSAD\0${String.fromCharCode(version)}`)).id, 'rgssad');
  for (const text of ['RGSSAD\0', 'RGSSAD\0\x02', 'RGSSAX\0\x01']) assert.notEqual(identify(Buffer.from(text)).id, 'rgssad');
});
