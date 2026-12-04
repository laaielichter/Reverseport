// re_wire: every sample (protobuf messages, descriptor blobs, MessagePack, CBOR, BSON) is encoded in this file.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tempDir } from './helpers.mjs';

const dir = await tempDir('rp-wire-');
process.env.REVERSEPORT_HOME = path.join(dir, 'home');
const { wireTool } = await import('../src/wire.mjs');

// ---------------------------------------------------------------- protobuf encoders
const cat = (...parts) => Buffer.concat(parts.map(p => (Buffer.isBuffer(p) ? p : Array.isArray(p) && p.some(x => typeof x !== 'number') ? cat(...p) : Buffer.from(p))));
const varint = value => { let n = BigInt(value); const out = []; do { let b = Number(n & 0x7fn); n >>= 7n; if (n) b |= 0x80; out.push(b); } while (n); return Buffer.from(out); };
const tag = (number, wire) => varint((number << 3) | wire);
const V = (number, value) => cat(tag(number, 0), varint(value));
const L = (number, data) => { const b = Buffer.isBuffer(data) ? data : Buffer.from(data); return cat(tag(number, 2), varint(b.length), b); };
const F32 = (number, value) => { const b = Buffer.alloc(4); b.writeFloatLE(value); return cat(tag(number, 5), b); };
const F64 = (number, value) => { const b = Buffer.alloc(8); b.writeDoubleLE(value); return cat(tag(number, 1), b); };
const write = async (name, buf) => { const p = path.join(dir, name); await fs.writeFile(p, buf); return p; };

const MESSAGE = cat(
  V(1, 150), L(2, 'testing'), L(3, V(1, 1)), L(4, [1, 2, 3]), F32(5, 1.5), F64(6, 2.5),
  L(7, 'red'), L(7, 'green'), L(7, 'blue'), L(8, [0xff, 0xfe, 0x00, 0x01]), V(9, 3), V(11, 0xffffffffffffffffn), L(12, ''));

test('protobuf: field tree with types, zigzag, float guesses and grouped repeats', async () => {
  const r = await wireTool({ hex: MESSAGE.toString('hex'), format: 'protobuf' });
  assert.deepEqual([r.format, r.consumed, r.trailing, r.fieldCount], ['protobuf', MESSAGE.length, 0, 13]);
  const by = Object.fromEntries(r.fields.map(f => [f.field, f]));
  assert.deepEqual(by[1], { field: 1, wire: 'varint', count: 1, offset: 0, value: 150, zigzag: 75, maybe: undefined });
  assert.deepEqual([by[2].kind, by[2].value, by[2].offset], ['string', 'testing', 3]);
  assert.deepEqual(by[3].message, { fields: [{ field: 1, wire: 'varint', count: 1, offset: 14, value: 1, zigzag: -1, maybe: 'bool' }] });
  assert.deepEqual([by[4].kind, by[4].value], ['packed', { varints: [1, 2, 3], bytes: 3, hex: '010203' }]);
  assert.deepEqual([by[5].wire, by[5].value, by[5].float], ['fixed32', 0x3fc00000, 1.5]);
  assert.deepEqual([by[6].wire, by[6].double], ['fixed64', 2.5]);
  assert.deepEqual([by[7].count, by[7].kind, by[7].values], [3, 'string', ['red', 'green', 'blue']]);
  assert.deepEqual([by[8].kind, by[8].value], ['bytes', { bytes: 4, hex: 'fffe0001' }]);
  assert.deepEqual([by[9].value, by[9].zigzag], [3, -2]);
  assert.deepEqual([by[11].value, by[11].signed], ['18446744073709551615', -1]);
  assert.equal(by[12].kind, 'empty');
  assert.equal(r.warnings, undefined);
});

test('protobuf: the inferred .proto is marked as a guess and has types and repeated', async () => {
  const r = await wireTool({ base64: MESSAGE.toString('base64'), format: 'protobuf' });
  assert.equal(r.inferred, true);
  assert.match(r.proto, /^\/\/ INFERRED by re_wire from one sample, without a schema\./);
  for (const line of [
    'message Unknown {', '  int64 field_1 = 1;', '  string field_2 = 2;', '  message Message3 {', '    bool field_1 = 1;',
    '  Message3 field_3 = 3;', '  repeated int64 field_4 = 4;', '  float field_5 = 5;', '  double field_6 = 6;',
    '  repeated string field_7 = 7;', '  bytes field_8 = 8;',
  ]) assert.ok(r.proto.split('\n').some(l => l.replace(/ \/\/.*$/, '') === line), `missing line: ${line}`);
});

test('protobuf: groups are reported as deprecated; limit and depth cap', async () => {
  const group = cat(tag(10, 3), V(1, 5), tag(10, 4));
  const g = await wireTool({ hex: group.toString('hex'), format: 'protobuf' });
  assert.deepEqual([g.fields[0].wire, g.fields[0].deprecated, g.fields[0].message.fields[0].value], ['group', 'group (wire types 3/4)', 5]);
  const many = cat(Array.from({ length: 30 }, (unused, i) => V(1, i + 200)));
  const m = await wireTool({ hex: many.toString('hex'), format: 'protobuf', limit: 4 });
  assert.deepEqual([m.fields[0].count, m.fields[0].values, m.fields[0].truncated], [30, [200, 201, 202, 203], true]);
  const deep = L(1, L(1, L(1, V(1, 7))));
  const d = await wireTool({ hex: deep.toString('hex'), format: 'protobuf', depth: 2 });
  assert.equal(d.fields[0].message.fields[0].depthCapped, true);
  assert.match(d.warnings[0], /depth 2/);
  const open = await wireTool({ hex: deep.toString('hex'), format: 'protobuf' });
  assert.equal(open.fields[0].message.fields[0].message.fields[0].message.fields[0].value, 7);
});

test('protobuf: truncated data gives the fields before the break; garbage is BAD_FORMAT', async () => {
  const cut = MESSAGE.subarray(0, 13); // ends inside field 3
  const r = await wireTool({ hex: cut.toString('hex'), format: 'protobuf' });
  assert.deepEqual([r.fieldCount, r.consumed, r.trailing], [2, 12, 1]);
  assert.match(r.warnings[0], /parse stopped at offset/);
  await assert.rejects(wireTool({ hex: 'ffffffffffffffffffffffff', format: 'protobuf' }), { code: 'BAD_FORMAT' });
  await assert.rejects(wireTool({ hex: '07', format: 'protobuf' }), { code: 'BAD_FORMAT' }); // wire type 7
});

// ---------------------------------------------------------------- descriptors
const field = (name, number, label, type, extra = []) => cat(L(1, name), V(3, number), V(4, label), V(5, type), extra);
const PLAYER = cat(
  L(1, 'Player'),
  L(2, field('name', 1, 1, 9)), L(2, field('level', 2, 1, 5)),
  L(2, field('items', 3, 3, 11, L(6, '.game.v1.Player.Item'))), L(2, field('rank', 4, 1, 14, L(6, '.game.v1.Rank'))),
  L(2, field('email', 5, 1, 9, V(9, 0))), L(2, field('phone', 6, 1, 9, V(9, 0))),
  L(2, field('stats', 7, 3, 11, L(6, '.game.v1.Player.StatsEntry'))),
  L(3, cat(L(1, 'Item'), L(2, field('id', 1, 1, 4)))),
  L(3, cat(L(1, 'StatsEntry'), L(2, field('key', 1, 1, 9)), L(2, field('value', 2, 1, 5)), L(7, V(7, 1)))),
  L(8, L(1, 'contact')));
const RANK = cat(L(1, 'Rank'), L(2, cat(L(1, 'RANK_UNKNOWN'), V(2, 0))), L(2, cat(L(1, 'RANK_PRO'), V(2, 1))));
const SERVICE = cat(L(1, 'SaveService'), L(2, cat(L(1, 'Load'), L(2, '.game.v1.LoadRequest'), L(3, '.game.v1.Player'), V(6, 1))));
const SAVE_PROTO = cat(L(1, 'game/save.proto'), L(2, 'game.v1'), L(3, 'google/protobuf/timestamp.proto'), L(4, PLAYER), L(5, RANK), L(6, SERVICE), L(8, V(1, 1)), L(12, 'proto3'));
const LEGACY_PROTO = cat(L(1, 'legacy.proto'), L(4, cat(L(1, 'Old'), L(2, field('id', 1, 2, 5)), L(2, field('tag', 2, 1, 9, L(7, 'x'))))));
const EVIL_PROTO = cat(L(1, '../../evil.proto'), L(2, 'evil'), L(4, cat(L(1, 'E'))));
const junk = (n, byte = 0xff) => Buffer.alloc(n, byte);
const BINARY = cat(junk(100, 0xee), SAVE_PROTO, junk(10), LEGACY_PROTO, junk(10), EVIL_PROTO, junk(5), L(1, 'readme.proto'), junk(20));

const EXPECTED_SAVE = `// Recovered by re_wire from an embedded FileDescriptorProto: game/save.proto
// Comments, option statements, reserved ranges and extension ranges are not reproduced.
syntax = "proto3";

package game.v1;

import "google/protobuf/timestamp.proto";

message Player {
  message Item {
    uint64 id = 1;
  }
  string name = 1;
  int32 level = 2;
  repeated .game.v1.Player.Item items = 3;
  .game.v1.Rank rank = 4;
  oneof contact {
    string email = 5;
    string phone = 6;
  }
  map<string, int32> stats = 7;
}

enum Rank {
  RANK_UNKNOWN = 0;
  RANK_PRO = 1;
}

service SaveService {
  rpc Load (.game.v1.LoadRequest) returns (stream .game.v1.Player);
}
`;

test('descriptors: embedded FileDescriptorProto blobs become .proto source', async () => {
  const file = await write('game.bin', BINARY);
  const r = await wireTool({ file, format: 'descriptors' });
  assert.deepEqual(r.counts, { files: 2, messages: 3, enums: 1, services: 1, duplicates: undefined, skipped: 1 });
  assert.deepEqual(r.files.map(f => [f.name, f.offset, f.size, f.package, f.syntax, f.messages, f.enums, f.services, f.dependencies]), [
    ['game/save.proto', 100, SAVE_PROTO.length, 'game.v1', 'proto3', 2, 1, 1, 1],
    ['legacy.proto', 100 + SAVE_PROTO.length + 10, LEGACY_PROTO.length, undefined, 'proto2', 1, 0, 0, 0]]);
  assert.equal(r.consumed, SAVE_PROTO.length + LEGACY_PROTO.length + EVIL_PROTO.length);
  assert.equal(r.trailing, BINARY.length - r.consumed);
  assert.ok(r.files[0].path.startsWith(path.join(dir, 'home', 'wire')));
  assert.equal(await fs.readFile(r.files[0].path, 'utf8'), EXPECTED_SAVE);
  const legacy = await fs.readFile(r.files[1].path, 'utf8');
  assert.match(legacy, /syntax = "proto2";\n\nmessage Old \{\n {2}required int32 id = 1;\n {2}optional string tag = 2 \[default = "x"\];\n\}\n$/);
});

test('descriptors: a path-escaping name is skipped, not written; paging by limit; out folder', async () => {
  const file = await write('game2.bin', BINARY);
  const outDir = path.join(dir, 'protos');
  const r = await wireTool({ file, format: 'descriptors', out: outDir, limit: 1 });
  assert.deepEqual(r.skipped.map(s => [s.name, s.offset]), [['../../evil.proto', 100 + SAVE_PROTO.length + 10 + LEGACY_PROTO.length + 10]]);
  assert.deepEqual([r.total, r.shown, r.truncated, r.files.length], [2, 1, true, 1]);
  assert.equal(r.files[0].path, path.join(outDir, 'game', 'save.proto'));
  await assert.rejects(fs.stat(path.join(dir, 'evil.proto')));
  await assert.rejects(fs.stat(path.join(outDir, '..', '..', 'evil.proto')));
  const none = await wireTool({ hex: junk(64, 0x41).toString('hex'), format: 'descriptors' });
  assert.equal(none.counts.files, 0);
  assert.match(none.warnings[0], /No embedded FileDescriptorProto/);
});

test('descriptors: a blob that straddles a read-chunk boundary is still found', async () => {
  const big = Buffer.alloc(8 * 1024 * 1024 + 4096, 0xee);
  const at = 8 * 1024 * 1024 - 9; // the name crosses the 8 MiB chunk edge
  SAVE_PROTO.copy(big, at);
  big.fill(0xff, at + SAVE_PROTO.length, at + SAVE_PROTO.length + 16);
  const r = await wireTool({ file: await write('big.bin', big), format: 'descriptors' });
  assert.deepEqual(r.files.map(f => [f.name, f.offset]), [['game/save.proto', at]]);
});

// ---------------------------------------------------------------- MessagePack, CBOR, BSON
const s = text => Buffer.from(text);
const MSGPACK = cat([0x87], [0xa4], s('name'), [0xa3], s('Ann'), [0xa2], s('hp'), [100], [0xa3], s('pos'), [0x92, 0xca, 0x3f, 0xc0, 0, 0, 0xfe],
  [0xa5], s('alive'), [0xc3], [0xa4], s('data'), [0xc4, 3, 1, 2, 3], [0xa3], s('big'), [0xcf], junk(8), [0xa4], s('none'), [0xc0]);

test('msgpack: maps, arrays, floats, bin, 64-bit integers, timestamp ext', async () => {
  const r = await wireTool({ hex: MSGPACK.toString('hex'), format: 'msgpack' });
  assert.deepEqual(r.value, { name: 'Ann', hp: 100, pos: [1.5, -2], alive: true, data: { bytes: 3, hex: '010203' }, big: '18446744073709551615', none: null });
  assert.deepEqual([r.consumed, r.trailing], [MSGPACK.length, 0]);
  const ts = await wireTool({ hex: 'd6ff6553f100', format: 'msgpack' });
  assert.deepEqual(ts.value, { ext: -1, bytes: 4, hex: '6553f100', timestamp: { seconds: 1700000000, nanoseconds: 0 } });
  const stream = await wireTool({ hex: '9101 9102 c1 00', format: 'msgpack' });
  assert.deepEqual([stream.valueCount, stream.values, stream.consumed, stream.trailing], [2, [[1], [2]], 4, 2]);
  assert.match(stream.warnings[0], /0xC1 is never used/);
  await assert.rejects(wireTool({ hex: 'c1', format: 'msgpack' }), { code: 'BAD_FORMAT' });
  await assert.rejects(wireTool({ hex: 'dd7fffffff01', format: 'msgpack' }), { code: 'BAD_FORMAT' }); // array32 that claims 2 billion items
});

const CBOR = cat([0xbf], [0x61], s('a'), [1], [0x63], s('arr'), [0x9f, 1, 2, 0xff], [0x64], s('half'), [0xf9, 0x3e, 0x00],
  [0x61], s('f'), [0xfa, 0x40, 0x20, 0, 0], [0x61], s('d'), [0xfb, 0x3f, 0xf8, 0, 0, 0, 0, 0, 0],
  [0x63], s('big'), [0xc2, 0x49, 1, 0, 0, 0, 0, 0, 0, 0, 0], [0x63], s('neg'), [0x38, 0x63],
  [0x61], s('t'), [0xc1, 0x1a, 0x65, 0x53, 0xf1, 0x00], [0x61], s('s'), [0x7f, 0x62], s('he'), [0x63], s('llo'), [0xff], [0x61], s('u'), [0xf7], [0xff]);

test('cbor: indefinite lengths, half/float/double, tags and bignums', async () => {
  const r = await wireTool({ hex: CBOR.toString('hex'), format: 'cbor' });
  assert.deepEqual(r.value, {
    a: 1, arr: [1, 2], half: 1.5, f: 2.5, d: 1.5,
    big: { tag: 2, tagName: 'positive bignum', value: { bytes: 9, hex: '010000000000000000' }, bignum: '18446744073709551616' },
    neg: -100, t: { tag: 1, tagName: 'epoch time', value: 1700000000 }, s: 'hello', u: { undefined: true },
  });
  assert.deepEqual([r.consumed, r.trailing], [CBOR.length, 0]);
  const neg = await wireTool({ hex: 'c3 41 ff', format: 'cbor' });
  assert.equal(neg.value.bignum, '-256');
  await assert.rejects(wireTool({ hex: '1c', format: 'cbor' }), { code: 'BAD_FORMAT' }); // reserved additional info 28
  await assert.rejects(wireTool({ hex: '9f0102', format: 'cbor' }), { code: 'BAD_FORMAT' }); // indefinite array without break
});

const le32 = n => { const b = Buffer.alloc(4); b.writeInt32LE(n); return b; };
const le64 = n => { const b = Buffer.alloc(8); b.writeBigInt64LE(BigInt(n)); return b; };
const dbl = n => { const b = Buffer.alloc(8); b.writeDoubleLE(n); return b; };
const cstr = text => cat(s(text), [0]);
const bdoc = (...elements) => { const body = cat(elements); return cat(le32(body.length + 5), body, [0]); };
const el = (type, name, value = []) => cat([type], cstr(name), value);
const bstr = text => cat(le32(Buffer.byteLength(text) + 1), cstr(text));
const OID = '507f1f77bcf86cd799439011';
const BSON = bdoc(
  el(0x01, 'pi', dbl(3.25)), el(0x02, 'name', bstr('Ann')), el(0x03, 'sub', bdoc(el(0x10, 'x', le32(-7)))),
  el(0x04, 'list', bdoc(el(0x10, '0', le32(1)), el(0x08, '1', [1]))), el(0x05, 'bin', cat(le32(2), [0x00], [0xca, 0xfe])),
  el(0x07, '_id', Buffer.from(OID, 'hex')), el(0x09, 'when', le64(1700000000000)), el(0x0a, 'nothing'),
  el(0x0b, 're', cat(cstr('^a'), cstr('i'))), el(0x12, 'big', le64(-9007199254740993n)), el(0x11, 'ts', cat(le32(5), le32(1700000000))));

test('bson: common element types become a JSON-safe tree', async () => {
  const r = await wireTool({ file: await write('doc.bson', BSON), format: 'bson' });
  assert.deepEqual(r.value, {
    pi: 3.25, name: 'Ann', sub: { x: -7 }, list: [1, true], bin: { bytes: 2, hex: 'cafe', subtype: 0 }, _id: { $oid: OID },
    when: { $date: '2023-11-14T22:13:20.000Z' }, nothing: null, re: { $regex: '^a', $options: 'i' }, big: '-9007199254740993',
    ts: { $timestamp: { t: 1700000000, i: 5 } },
  });
  assert.deepEqual([r.consumed, r.trailing], [BSON.length, 0]);
  const two = await wireTool({ hex: cat(BSON, BSON).toString('hex'), format: 'bson', limit: 1 });
  assert.deepEqual([two.valueCount, two.values.length, two.truncated, two.trailing], [2, 1, true, 0]);
  await assert.rejects(wireTool({ hex: BSON.subarray(0, BSON.length - 3).toString('hex'), format: 'bson' }), { code: 'BAD_FORMAT' });
  const badType = Buffer.from(bdoc(el(0x10, 'x', le32(1)))); badType[4] = 0x55;
  await assert.rejects(wireTool({ hex: badType.toString('hex'), format: 'bson' }), { code: 'BAD_FORMAT' });
});

test('auto: ranks the formats, picks the strict fit and says why', async () => {
  for (const [name, bytes] of [['protobuf', MESSAGE], ['msgpack', MSGPACK], ['cbor', CBOR], ['bson', BSON]]) {
    const r = await wireTool({ hex: bytes.toString('hex') });
    assert.equal(r.format, name, `${name}: ${JSON.stringify(r.ranking)}`);
    assert.equal(r.detected, true);
    assert.equal(r.ranking[0].format, name);
    assert.equal(r.ranking.length, 4);
    assert.ok(r.ranking.every(x => typeof x.reason === 'string' && typeof x.score === 'number'));
    assert.deepEqual([r.consumed, r.trailing], [bytes.length, 0]);
  }
  const text = await wireTool({ hex: Buffer.from('just some plain text, nothing binary here').toString('hex') });
  assert.deepEqual([text.format, text.detected, text.consumed, text.trailing], ['unknown', false, 0, 41]);
  assert.match(text.next, /re_probe/);
});

test('caps: long text, many items, deep nesting and big blobs stay small', async () => {
  const longText = cat([0xdb, 0, 0, 0x13, 0x88], Buffer.alloc(5000, 0x61)); // str32 of 5000 bytes
  const t = await wireTool({ hex: longText.toString('hex'), format: 'msgpack' });
  assert.equal(t.value, `${'a'.repeat(300)}…(+4700 chars)`);
  const wide = cat([0xdc, 0x01, 0x00], Buffer.alloc(256, 0x05));
  const w = await wireTool({ hex: wide.toString('hex'), format: 'msgpack', limit: 3 });
  assert.deepEqual(w.value, [5, 5, 5, { '…': '253 more items' }]);
  assert.equal(w.truncated, true);
  const nested = cat(Buffer.alloc(10, 0x91), [0x01]);
  const n = await wireTool({ hex: nested.toString('hex'), format: 'msgpack', depth: 3 });
  assert.deepEqual(n.value, [[[{ depthCapped: true, array: 1 }]]]);
  const blob = cat([0xc5, 0x01, 0x00], Buffer.alloc(256, 0xab));
  const b = await wireTool({ hex: blob.toString('hex'), format: 'msgpack' });
  assert.deepEqual(b.value, { bytes: 256, hex: `${'ab'.repeat(32)}…` });
  const bomb = Buffer.alloc(5000, 0x91); // 5000 nested arrays: refused, no stack overflow
  await assert.rejects(wireTool({ hex: bomb.toString('hex'), format: 'msgpack' }), { code: 'BAD_FORMAT' });
  await assert.rejects(wireTool({ hex: Buffer.alloc(5000, 0x81).toString('hex'), format: 'cbor' }), { code: 'BAD_FORMAT' });
});

test('secrets in decoded text are redacted', async () => {
  const key = 'AKIAABCDEFGHIJKLMNOP';
  const r = await wireTool({ hex: L(1, key).toString('hex'), format: 'protobuf' });
  assert.match(r.fields[0].value, /^AKIA…\[redacted secret, 20 chars, id [0-9a-f]{12}\]$/);
});

test('file windows, out files and argument errors', async () => {
  const file = await write('framed.bin', cat(junk(7), MESSAGE, junk(3)));
  const r = await wireTool({ file, format: 'protobuf', offset: 7, length: MESSAGE.length });
  assert.deepEqual([r.offset, r.length, r.consumed, r.trailing, r.fields[1].offset], [7, MESSAGE.length, MESSAGE.length, 0, 10]);
  const outDir = path.join(dir, 'decoded');
  const o = await wireTool({ file, format: 'protobuf', offset: 7, length: MESSAGE.length, out: outDir });
  assert.deepEqual(o.written, [path.join(outDir, 'decoded-protobuf.json'), path.join(outDir, 'inferred.proto')]);
  assert.equal(JSON.parse(await fs.readFile(o.written[0], 'utf8')).fieldCount, 13);
  assert.match(await fs.readFile(o.written[1], 'utf8'), /message Unknown/);
  const inWorkspace = await wireTool({ hex: MSGPACK.toString('hex'), out: true });
  assert.ok(inWorkspace.written[0].startsWith(path.join(dir, 'home', 'wire')));
  await assert.rejects(wireTool({}), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(wireTool({ file, hex: '00' }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(wireTool({ hex: 'zz' }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(wireTool({ hex: '0a0', format: 'protobuf' }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(wireTool({ base64: '!!!' }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(wireTool({ hex: '00', format: 'yaml' }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(wireTool({ hex: '00', depth: 0 }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(wireTool({ file, offset: 9999 }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(wireTool({ file: path.join(dir, 'nope.bin') }), { code: 'NOT_FOUND' });
  await assert.rejects(wireTool({ file: await write('empty.bin', Buffer.alloc(0)) }), { code: 'BAD_FORMAT' });
});

test('random bytes never crash any decoder', async () => {
  let seed = 99;
  const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) >> 8 & 0xff;
  for (let round = 0; round < 300; round++) {
    const bytes = Buffer.from(Array.from({ length: 1 + (rnd() % 120) }, rnd));
    for (const format of ['auto', 'protobuf', 'msgpack', 'cbor', 'bson', 'descriptors']) {
      const r = await wireTool({ hex: bytes.toString('hex'), format }).catch(e => { assert.equal(e.code, 'BAD_FORMAT', e.stack); return null; });
      if (r) { assert.equal(typeof r.consumed, 'number'); assert.equal(r.consumed + r.trailing, format === 'descriptors' ? r.scanned : r.length); JSON.stringify(r); }
    }
  }
  for (const sample of [MESSAGE, MSGPACK, CBOR, BSON, SAVE_PROTO]) {
    for (let i = 0; i < sample.length; i++) {
      const noisy = Buffer.from(sample); noisy[i] = rnd();
      for (const format of ['auto', 'protobuf', 'msgpack', 'cbor', 'bson', 'descriptors']) await wireTool({ hex: noisy.toString('hex'), format }).catch(e => assert.equal(e.code, 'BAD_FORMAT', e.stack));
    }
  }
});

test('descriptors: bytes defaults stay C-escaped, string defaults are escaped once, editions have no optional label', async () => {
  const proto2 = cat(L(1, 'defaults.proto'), L(4, cat(L(1, 'D'),
    L(2, field('raw', 5, 1, 12, L(7, '\\001\\377'))), L(2, field('quote', 6, 1, 9, L(7, 'say "hi"\\now'))))));
  const ed = cat(L(1, 'ed.proto'), L(2, 'ed'), L(4, cat(L(1, 'E'), L(2, field('a', 1, 1, 5)), L(2, field('b', 2, 2, 9)), L(2, field('c', 3, 3, 5)))), L(12, 'editions'), V(14, 1000));
  const file = await write('defaults.bin', cat(junk(16, 0xee), proto2, junk(8), ed, junk(8)));
  const r = await wireTool({ file, format: 'descriptors' });
  const [d, e] = await Promise.all(r.files.map(f => fs.readFile(f.path, 'utf8')));
  assert.match(d, /optional bytes raw = 5 \[default = "\\001\\377"\];/);
  assert.match(d, /optional string quote = 6 \[default = "say \\"hi\\"\\\\now"\];/);
  assert.match(e, /edition = "2023";/);
  assert.match(e, /\n {2}int32 a = 1;\n {2}string b = 2 \[features\.field_presence = LEGACY_REQUIRED\];\n {2}repeated int32 c = 3;\n/);
  assert.doesNotMatch(e, /optional|required /);
});

test('descriptors: many lone ".proto" candidates cost linear time', async () => {
  const unit = Buffer.from('\n\x07a.proto', 'latin1');
  const file = await write('candidates.bin', Buffer.concat(Array(Math.floor(1024 * 1024 / unit.length)).fill(unit)));
  const started = Date.now();
  const r = await wireTool({ file, format: 'descriptors' });
  assert.equal(r.counts.files, 0);
  assert.ok(Date.now() - started < 20000, `took ${Date.now() - started} ms`); // was about two minutes
});
