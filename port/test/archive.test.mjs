import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { tempDir, buildPck, embedPck, buildDotNetDll, buildZip, buildAsar, buildTar } from './helpers.mjs';

const dir = await tempDir();
process.env.REVERSEPORT_HOME = path.join(dir, 'home');
const { archiveTool } = await import('../src/archive.mjs');

const FILES = { 'res://project.godot': 'config_version=5\n', 'res://player.gd': 'extends CharacterBody3D\nfunc _ready():\n\tpass\n', 'res://scenes/main.tscn': '[gd_scene format=3]\n[node name="Main" type="Node3D"]\n' };

for (const [version, opts] of [[1, { godot: [3, 5, 2] }], [2, {}], [3, { godot: [4, 4, 0], stripRes: true }], [4, { godot: [4, 7, 2], stripRes: true }]]) {
  test(`Godot pack format v${version}: list and extract with MD5 check`, async () => {
    const file = path.join(dir, `game-v${version}.pck`);
    await fs.writeFile(file, buildPck(FILES, { version, ...opts }));
    const list = await archiveTool({ file });
    assert.equal(list.format, 'godot-pck');
    assert.equal(list.packVersion, version);
    assert.deepEqual(list.entries.map(e => e.path).sort(), Object.keys(FILES).sort());
    const out = path.join(dir, `out-v${version}`);
    const x = await archiveTool({ file, action: 'extract', out, match: '*.gd' });
    assert.equal(x.extracted, 1);
    assert.equal(x.md5Mismatches, undefined);
    assert.equal(await fs.readFile(path.join(out, 'player.gd'), 'utf8'), FILES['res://player.gd']);
  });
}

test('Godot pack embedded in the executable (v2 relative base and v3)', async () => {
  for (const [version, extra] of [[2, {}], [3, {}]]) {
    let pck = buildPck(FILES, { version, ...extra });
    if (version === 2) pck.writeUInt32LE(2, 20); // PACK_REL_FILEBASE
    const file = path.join(dir, `Game-v${version}.exe`);
    const exe = buildDotNetDll();
    await fs.writeFile(file, embedPck(exe, pck));
    const list = await archiveTool({ file });
    assert.equal(list.embedded, true);
    assert.equal(list.start, exe.length);
    const x = await archiveTool({ file, action: 'extract', out: path.join(dir, `emb-${version}`) });
    assert.equal(x.extracted, 3);
    assert.equal(await fs.readFile(path.join(dir, `emb-${version}`, 'scenes', 'main.tscn'), 'utf8'), FILES['res://scenes/main.tscn']);
  }
});

test('Godot pack format v4: removal markers and delta patches are listed but not extracted as files', async () => {
  const files = { ...FILES, 'res://old.gd': '', 'res://big.tres': 'PATCH' };
  const file = path.join(dir, 'patch-v4.pck');
  await fs.writeFile(file, buildPck(files, { version: 4, godot: [4, 7, 2], entryFlags: { 'res://old.gd': 2, 'res://big.tres': 4 } }));
  const list = await archiveTool({ file });
  assert.equal(list.packVersion, 4);
  assert.equal(list.entries.find(e => e.path === 'res://old.gd').removal, true);
  assert.equal(list.entries.find(e => e.path === 'res://big.tres').delta, true);
  const out = path.join(dir, 'out-patch-v4');
  const x = await archiveTool({ file, action: 'extract', out });
  assert.equal(x.extracted, 3);
  const reasons = Object.fromEntries(x.skipped.map(s => [s.path, s.reason]));
  assert.match(reasons['res://old.gd'], /removal/);
  assert.match(reasons['res://big.tres'], /delta/);
  await assert.rejects(fs.access(path.join(out, 'big.tres')));
});

test('sparse bundle: entries are listed, extraction says the files live next to the pack', async () => {
  const file = path.join(dir, 'sparse-v4.pck');
  await fs.writeFile(file, buildPck(FILES, { version: 4, godot: [4, 7, 2], packFlags: 4 }));
  const list = await archiveTool({ file });
  assert.equal(list.sparseBundle, true);
  assert.equal(list.totalEntries, 3);
  const x = await archiveTool({ file, action: 'extract', out: path.join(dir, 'out-sparse') });
  assert.equal(x.extracted, 0);
  assert.equal(x.skipped.length, 3);
  assert.match(x.skipped[0].reason, /sparse bundle/);
});

test('encrypted pack directory is reported, not decrypted', async () => {
  const pck = buildPck(FILES, { version: 2 });
  pck.writeUInt32LE(1, 20); // PACK_DIR_ENCRYPTED
  const file = path.join(dir, 'enc.pck');
  await fs.writeFile(file, pck);
  const r = await archiveTool({ file });
  assert.equal(r.encryptedDirectory, true);
  assert.equal(r.totalEntries, 0);
  assert.match(r.note, /does not decrypt/);
});

test('zip, tar, tar.gz and asar', async () => {
  const files = { 'a/readme.txt': 'hello', 'b/data.json': '{"x":1}' };
  for (const [name, buf, format] of [['t.zip', buildZip(files), 'zip'], ['t.tar', buildTar(files), 'tar'], ['t.unitypackage', buildTar(files, { gzip: true }), 'tar.gz'], ['t.tar.zst', zlib.zstdCompressSync(buildTar(files)), 'tar.zst'], ['app.asar', buildAsar(files), 'asar']]) {
    const file = path.join(dir, name);
    await fs.writeFile(file, buf);
    const list = await archiveTool({ file });
    assert.equal(list.format, format, name);
    assert.deepEqual(list.entries.map(e => e.path).sort(), Object.keys(files).sort(), name);
    const out = path.join(dir, `x-${name}`);
    await archiveTool({ file, action: 'extract', out });
    assert.equal(await fs.readFile(path.join(out, 'b', 'data.json'), 'utf8'), '{"x":1}', name);
  }
});

test('refuses archive entries that escape the output folder', async () => {
  const file = path.join(dir, 'evil.zip');
  await fs.writeFile(file, buildZip({ '../../evil.txt': 'x' }));
  // An unsafe name is skipped and reported (it no longer aborts the extraction); nothing is written outside the folder.
  const r = await archiveTool({ file, action: 'extract', out: path.join(dir, 'evil') });
  assert.equal(r.extracted, 0);
  assert.equal(r.skipped.length, 1);
  assert.equal(r.skipped[0].path, '../../evil.txt');
  assert.match(r.skipped[0].reason, /unsafe name/i);
  await assert.rejects(fs.access(path.join(dir, '..', 'evil.txt')));
  await assert.rejects(fs.access(path.join(dir, 'evil.txt')));
});

test('tar.zst: a zstd file that is not a tar is refused and writes nothing', async () => {
  const file = path.join(dir, 'plain.zst');
  const out = path.join(dir, 'x-plain');
  await fs.writeFile(file, zlib.zstdCompressSync(Buffer.from('just some text, not a tar')));
  await assert.rejects(archiveTool({ file, action: 'extract', out }), e => e.code === 'BAD_FORMAT' && /Zstandard data that is not a tar archive/.test(e.message));
  await assert.rejects(fs.access(out));
});

test('tar.zst: a cut-short archive is a damaged file, not a crash', async () => {
  const whole = zlib.zstdCompressSync(buildTar({ 'a.txt': 'hello' }));
  const file = path.join(dir, 'cut.tar.zst');
  await fs.writeFile(file, whole.subarray(0, Math.floor(whole.length / 2)));
  await assert.rejects(archiveTool({ file }), e => e.code === 'BAD_FORMAT');
});

test('tar.zst: a valid archive whose first block is 64 KiB is listed', async () => {
  // zstd blocks can be 128 KiB; a 64 KiB probe cut this valid file before the first block was complete.
  const file = path.join(dir, 'first-block-64k.tar.zst');
  await fs.writeFile(file, zlib.zstdCompressSync(buildTar({ 'big.bin': crypto.randomBytes(64 * 1024) })));
  const list = await archiveTool({ file });
  assert.equal(list.format, 'tar.zst');
  assert.deepEqual(list.entries.map(e => e.path), ['big.bin']);
});

test('tar.zst: a stream cut at a frame boundary is rejected as truncated', async () => {
  // Node's zstd decoder finishes normally after the first frame, so the tar parser must notice the partial entry.
  const tar = buildTar({ 'big.bin': crypto.randomBytes(512 * 1024), 'after.txt': 'after' });
  const half = 256 * 1024;
  const first = zlib.zstdCompressSync(tar.subarray(0, half));
  const second = zlib.zstdCompressSync(tar.subarray(half));
  const file = path.join(dir, 'frame-cut.tar.zst');
  await fs.writeFile(file, Buffer.concat([first, second]).subarray(0, first.length));
  await assert.rejects(archiveTool({ file }), e => e.code === 'BAD_FORMAT' && /truncated/i.test(e.message));
  const out = path.join(dir, 'x-frame-cut');
  await assert.rejects(archiveTool({ file, action: 'extract', out }), e => e.code === 'BAD_FORMAT' && /truncated/i.test(e.message));
  await assert.rejects(fs.access(out));
});

test('tar.zst: a corrupt later block is BAD_FORMAT, not a raw zstd error', async () => {
  const whole = zlib.zstdCompressSync(buildTar({ 'big.bin': crypto.randomBytes(256 * 1024), 'after.txt': 'after' }));
  const bad = Buffer.from(whole); bad[bad.length - 2] ^= 0xff;
  const file = path.join(dir, 'corrupt-tail.tar.zst');
  await fs.writeFile(file, bad);
  await assert.rejects(archiveTool({ file }), e => e.code === 'BAD_FORMAT' && /did not decompress/i.test(e.message));
});

test('tar.zst: an entry that climbs out of the output folder is not written', async () => {
  const file = path.join(dir, 'escape.tar.zst');
  await fs.writeFile(file, zlib.zstdCompressSync(buildTar({ '../escape.txt': 'nope', 'ok.txt': 'yes' })));
  const out = path.join(dir, 'x-escape');
  const r = await archiveTool({ file, action: 'extract', out });
  assert.equal(r.extracted, 1);
  assert.equal(r.skipped.length, 1);
  await assert.rejects(fs.access(path.join(dir, 'escape.txt')));
  assert.equal(await fs.readFile(path.join(out, 'ok.txt'), 'utf8'), 'yes');
});

test('damaged compressed tar streams release source file handles', { skip: process.platform !== 'linux' }, async () => {
  const badProbe = path.join(dir, 'bad-probe.tar.zst');
  const badZstd = path.join(dir, 'bad-later.tar.zst');
  const badGzip = path.join(dir, 'bad-later.tar.gz');
  const tar = buildTar({ 'large.bin': crypto.randomBytes(1024 * 1024) });
  const zstd = Buffer.concat([zlib.zstdCompressSync(tar.subarray(0, 100000)), Buffer.from([0x28, 0xb5, 0x2f, 0xfd, 0xff, 0xff, 0xff, 0xff])]);
  const gzipPart = zlib.gzipSync(tar.subarray(0, 100000));
  const gzip = Buffer.concat([gzipPart, Buffer.from([0x1f, 0x8b, 0x08, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff])]);
  await fs.writeFile(badProbe, Buffer.concat([Buffer.from([0x28, 0xb5, 0x2f, 0xfd]), crypto.randomBytes(1024 * 1024)]));
  await fs.writeFile(badZstd, zstd); await fs.writeFile(badGzip, gzip);
  const openCount = async () => (await fs.readdir('/proc/self/fd')).length;
  const before = await openCount();
  for (const file of [badProbe, badZstd, badGzip]) for (let i = 0; i < 12; i++) await assert.rejects(archiveTool({ file }), undefined, file);
  await new Promise(resolve => setImmediate(resolve));
  assert.ok((await openCount()) <= before + 2, 'failed reads close all source streams');
});
