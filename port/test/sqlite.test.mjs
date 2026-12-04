// re_sqlite: the databases are written page by page in this file (header, b-tree pages, cells, overflow chains).
// When node:sqlite exists, one more test builds a database with the real engine and compares the rows.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tempDir } from './helpers.mjs';

const dir = await tempDir('rp-sqlite-');
process.env.REVERSEPORT_HOME = path.join(dir, 'home');
const { sqliteTool } = await import('../src/sqlite.mjs');
const plain = value => JSON.parse(JSON.stringify(value));

// ---------------------------------------------------------------- a hand-made SQLite writer
/** SQLite varint: big-endian base 128, a 9th byte carries 8 bits. */
function varint(value) {
  let v = BigInt.asUintN(64, BigInt(value));
  if (v >> 56n) {
    const out = [Number(v & 0xffn)];
    v >>= 8n;
    for (let i = 0; i < 8; i++) { out.unshift(Number(v & 0x7fn) | 0x80); v >>= 7n; }
    return Buffer.from(out);
  }
  const out = [Number(v & 0x7fn)];
  for (v >>= 7n; v; v >>= 7n) out.unshift(Number(v & 0x7fn) | 0x80);
  return Buffer.from(out);
}
const encodeText = (text, encoding) => {
  if (encoding === 2) return Buffer.from(text, 'utf16le');
  if (encoding === 3) return Buffer.from(text, 'utf16le').swap16();
  return Buffer.from(text, 'utf8');
};
/** A record: header (size, serial types) then the values. */
function record(values, encoding = 1) {
  const types = [], bodies = [];
  for (const v of values) {
    if (v === null) types.push(0);
    else if (Buffer.isBuffer(v)) { types.push(12 + 2 * v.length); bodies.push(v); }
    else if (typeof v === 'string') { const b = encodeText(v, encoding); types.push(13 + 2 * b.length); bodies.push(b); }
    else if (typeof v === 'bigint') { const b = Buffer.alloc(8); b.writeBigInt64BE(v); types.push(6); bodies.push(b); }
    else if (!Number.isInteger(v)) { const b = Buffer.alloc(8); b.writeDoubleBE(v); types.push(7); bodies.push(b); }
    else if (v === 0) types.push(8);
    else if (v === 1) types.push(9);
    else {
      const sizes = [[1, 1], [2, 2], [3, 3], [4, 4], [5, 6]];
      const fit = sizes.find(([, bytes]) => v >= -(2 ** (bytes * 8 - 1)) && v < 2 ** (bytes * 8 - 1));
      const b = Buffer.alloc(fit[1]); b.writeIntBE(v, 0, fit[1]); types.push(fit[0]); bodies.push(b);
    }
  }
  const typeBytes = Buffer.concat(types.map(varint));
  const headerSize = typeBytes.length + (typeBytes.length + 1 < 128 ? 1 : 2);
  return Buffer.concat([varint(headerSize), typeBytes, ...bodies]);
}

class Builder {
  constructor({ pageSize = 1024, encoding = 1, readVersion = 1 } = {}) { this.pageSize = pageSize; this.encoding = encoding; this.readVersion = readVersion; this.pages = [null]; }
  alloc() { this.pages.push(null); return this.pages.length; }
  /** A table leaf cell; payload that does not fit goes to freshly allocated overflow pages. */
  cell(rowid, values) {
    const payload = record(values, this.encoding);
    const U = this.pageSize, X = U - 35;
    if (payload.length <= X) return Buffer.concat([varint(payload.length), varint(rowid), payload]);
    const M = Math.floor((U - 12) * 32 / 255) - 23;
    const K = M + (payload.length - M) % (U - 4);
    const local = K <= X ? K : M;
    const chunks = [];
    for (let at = local; at < payload.length; at += U - 4) chunks.push(payload.subarray(at, at + U - 4));
    const numbers = chunks.map(() => this.alloc());
    chunks.forEach((chunk, i) => { const page = Buffer.alloc(U); page.writeUInt32BE(numbers[i + 1] ?? 0, 0); chunk.copy(page, 4); this.pages[numbers[i] - 1] = page; });
    this.lastOverflow = numbers;
    const first = Buffer.alloc(4); first.writeUInt32BE(numbers[0]);
    return Buffer.concat([varint(payload.length), varint(rowid), payload.subarray(0, local), first]);
  }
  page(number, type, cells, rightMost) {
    const buf = Buffer.alloc(this.pageSize);
    const hdr = number === 1 ? 100 : 0;
    const pointers = hdr + (type === 0x05 || type === 0x02 ? 12 : 8);
    let end = this.pageSize;
    cells.forEach((cell, i) => { end -= cell.length; cell.copy(buf, end); buf.writeUInt16BE(end, pointers + 2 * i); });
    if (end < pointers + 2 * cells.length) throw new Error(`page ${number} overflows: test fixture too big`);
    buf[hdr] = type;
    buf.writeUInt16BE(cells.length, hdr + 3);
    buf.writeUInt16BE(end & 0xffff, hdr + 5);
    if (rightMost) buf.writeUInt32BE(rightMost, hdr + 8);
    this.pages[number - 1] = buf;
  }
  leaf(number, rows) { this.page(number, 0x0d, rows.map(([rowid, values]) => this.cell(rowid, values))); }
  interior(number, children, rightMost) { this.page(number, 0x05, children.map(([child, key]) => { const b = Buffer.alloc(4); b.writeUInt32BE(child); return Buffer.concat([b, varint(key)]); }), rightMost); }
  schema(objects) { this.leaf(1, objects.map((o, i) => [i + 1, [o.type, o.name, o.table ?? o.name, o.root ?? 0, o.sql]])); }
  build() {
    const file = Buffer.concat(this.pages.map(p => p ?? Buffer.alloc(this.pageSize)));
    file.write('SQLite format 3\0', 0, 'latin1');
    file.writeUInt16BE(this.pageSize === 65536 ? 1 : this.pageSize, 16);
    file[18] = this.readVersion; file[19] = this.readVersion; file[20] = 0; file[21] = 64; file[22] = 32; file[23] = 32;
    file.writeUInt32BE(1, 24); file.writeUInt32BE(this.pages.length, 28); file.writeUInt32BE(1, 40); file.writeUInt32BE(4, 44);
    file.writeUInt32BE(this.encoding, 56); file.writeInt32BE(7, 60); file.write('RPT1', 68, 'latin1');
    file.writeUInt32BE(1, 92); file.writeUInt32BE(3045001, 96);
    return file;
  }
}

const LONG_BODY = `${'lorem ipsum '.repeat(250)}needle-at-the-end`;
const PNG = Buffer.from('89504e470d0a1a0a00000000', 'hex');
function gameDatabase() {
  const b = new Builder();
  for (let n = 2; n <= 8; n++) b.alloc(); // pages 2..8 are fixed below; overflow pages come after
  b.schema([
    { type: 'table', name: 'users', root: 2, sql: 'CREATE TABLE users (id INTEGER PRIMARY KEY, name TEXT NOT NULL, score REAL, "avatar blob" BLOB, flags INT DEFAULT 0)' },
    { type: 'table', name: 'notes', root: 5, sql: 'CREATE TABLE notes(title TEXT, body TEXT)' },
    { type: 'index', name: 'idx_users_name', table: 'users', root: 7, sql: 'CREATE INDEX idx_users_name ON users(name)' },
    { type: 'view', name: 'v_names', sql: 'CREATE VIEW v_names AS SELECT name FROM users' },
    { type: 'trigger', name: 'trg', table: 'users', sql: 'CREATE TRIGGER trg AFTER INSERT ON users BEGIN SELECT 1; END' },
    { type: 'table', name: 'kv', root: 8, sql: 'CREATE TABLE kv (k TEXT PRIMARY KEY, v) WITHOUT ROWID' },
    { type: 'table', name: 'fts', sql: 'CREATE VIRTUAL TABLE fts USING fts5(body)' },
  ]);
  b.interior(2, [[3, 2]], 4); // two-level b-tree: keys <= 2 on page 3, the rest on page 4
  b.leaf(3, [[1, [null, 'Ann', 1.5, PNG, 0]], [2, [null, 'Bob', null, null, 1]]]);
  b.leaf(4, [[3, [null, 'Cédric', 2.25, Buffer.from('1f8b0800', 'hex'), 300]], [4, [null, 'Dora', -1, Buffer.from('{"a":1}'), 2 ** 40]]]);
  b.leaf(5, [[1, ['short', 'hello ann']], [2, ['long', LONG_BODY]]]);
  b.page(6, 0x0d, []);
  b.page(7, 0x0a, []);
  b.page(8, 0x0a, []);
  return b;
}
const write = async (name, buf) => { const p = path.join(dir, name); await fs.writeFile(p, buf); return p; };
const game = gameDatabase();
const gameBytes = game.build();
const gameFile = await write('game.db', gameBytes);

test('schema: header facts, tables with parsed columns and row counts, indexes, views, triggers', async () => {
  const r = await sqliteTool({ file: gameFile });
  assert.equal(r.kind, 'sqlite');
  assert.deepEqual(plain(r.header), {
    pageSize: 1024, reservedBytes: 0, pageCount: gameBytes.length / 1024, encoding: 'UTF-8', userVersion: 7,
    applicationId: 0x52505431, applicationIdText: 'RPT1', schemaFormat: 4, freelistPages: 0, journalMode: 'rollback journal', sqliteVersion: '3.45.1',
  });
  assert.deepEqual(r.counts, { tables: 4, indexes: 1, views: 1, triggers: 1 });
  const users = r.tables.items[0];
  assert.deepEqual([users.name, users.rootPage, users.offset, users.rows, users.rowCountCapped], ['users', 2, 1024, 4, undefined]);
  assert.deepEqual(plain(users.columns), [
    { name: 'id', type: 'INTEGER', primaryKey: true, rowidAlias: true }, { name: 'name', type: 'TEXT', notNull: true },
    { name: 'score', type: 'REAL' }, { name: 'avatar blob', type: 'BLOB' }, { name: 'flags', type: 'INT', default: '0' }]);
  assert.deepEqual([r.tables.items[1].name, r.tables.items[1].rows], ['notes', 2]);
  const kv = r.tables.items[2];
  assert.deepEqual([kv.name, kv.readable, kv.rows], ['kv', false, undefined]);
  assert.match(kv.note, /WITHOUT ROWID/);
  assert.deepEqual([r.tables.items[3].name, r.tables.items[3].readable], ['fts', false]);
  assert.match(r.tables.items[3].note, /virtual table/);
  assert.deepEqual(plain(r.indexes.items), [{ name: 'idx_users_name', table: 'users', rootPage: 7, pages: 1, sql: 'CREATE INDEX idx_users_name ON users(name)' }]);
  assert.deepEqual(r.views, [{ name: 'v_names', sql: 'CREATE VIEW v_names AS SELECT name FROM users' }]);
  assert.deepEqual(r.triggers.map(t => [t.name, t.table]), [['trg', 'users']]);
  assert.equal(r.wal, undefined);
  assert.equal(r.warnings, undefined);
  const paged = await sqliteTool({ file: gameFile, limit: 1, offset: 1 });
  assert.deepEqual([paged.tables.total, paged.tables.shown, paged.tables.truncated, paged.tables.items[0].name], [4, 1, true, 'notes']);
});

test('rows: a two-level b-tree, rowid alias, every serial type, BLOB kinds', async () => {
  const r = await sqliteTool({ file: gameFile, action: 'rows', table: 'users' });
  assert.deepEqual(r.rows, [
    { id: 1, name: 'Ann', score: 1.5, 'avatar blob': { bytes: 12, hex: '89504e470d0a1a0a00000000', kind: 'png' }, flags: 0 },
    { id: 2, name: 'Bob', score: null, 'avatar blob': null, flags: 1 },
    { id: 3, name: 'Cédric', score: 2.25, 'avatar blob': { bytes: 4, hex: '1f8b0800', kind: 'gzip' }, flags: 300 },
    { id: 4, name: 'Dora', score: -1, 'avatar blob': { bytes: 7, hex: Buffer.from('{"a":1}').toString('hex'), kind: 'json' }, flags: 1099511627776 },
  ]);
  assert.deepEqual([r.rowidColumn, r.shown, r.truncated, r.scannedRows], ['id', 4, undefined, 4]);
  assert.deepEqual(r.columns, ['id', 'name', 'score', 'avatar blob', 'flags']);
});

test('rows: paging, column choice and where filters', async () => {
  const paged = await sqliteTool({ file: gameFile, action: 'rows', table: 'USERS', limit: 2, offset: 1, columns: ['name'] });
  assert.deepEqual([paged.rows, paged.truncated, paged.offset], [[{ name: 'Bob' }, { name: 'Cédric' }], true, 1]);
  assert.match(paged.next, /offset 3/);
  const names = async where => (await sqliteTool({ file: gameFile, action: 'rows', table: 'users', where, columns: ['name'] })).rows.map(x => x.name);
  assert.deepEqual(await names({ column: 'name', op: '=', value: 'Bob' }), ['Bob']);
  assert.deepEqual(await names({ column: 'name', op: '!=', value: 'Bob' }), ['Ann', 'Cédric', 'Dora']);
  assert.deepEqual(await names({ column: 'name', op: 'contains', value: 'O' }), ['Bob', 'Dora']);
  assert.deepEqual(await names({ column: 'flags', op: '>', value: 1 }), ['Cédric', 'Dora']);
  assert.deepEqual(await names({ column: 'score', op: '<', value: '2' }), ['Ann', 'Dora']);
  assert.deepEqual(await names({ column: 'score', op: '=', value: null }), ['Bob']);
  assert.deepEqual(await names({ column: 'id', op: '=', value: 3 }), ['Cédric']);
  const notes = await sqliteTool({ file: gameFile, action: 'rows', table: 'notes', where: { column: 'rowid', op: '=', value: 2 }, columns: ['title'] });
  assert.deepEqual([notes.rows, notes.rowidColumn], [[{ _rowid: 2, title: 'long' }], '_rowid']);
});

test('overflow chain: long text is read through the chain and capped in the answer', async () => {
  assert.ok(game.lastOverflow.length >= 2, 'the fixture needs a chain of several overflow pages');
  const r = await sqliteTool({ file: gameFile, action: 'rows', table: 'notes' });
  assert.deepEqual(r.rows[0], { _rowid: 1, title: 'short', body: 'hello ann' });
  assert.equal(r.rows[1].body, `${LONG_BODY.slice(0, 300)}…(+${LONG_BODY.length - 300} chars)`);
  const hit = await sqliteTool({ file: gameFile, action: 'search', match: 'NEEDLE-at' });
  assert.deepEqual(hit.hits.map(h => [h.table, h.rowid, h.column]), [['notes', 2, 'body']]);
  assert.equal(hit.hits[0].snippet, `…${LONG_BODY.slice(-57)}`);
});

test('search: text in every readable table, with paging', async () => {
  const r = await sqliteTool({ file: gameFile, action: 'search', match: 'ann' });
  assert.deepEqual(r.hits.map(h => [h.table, h.rowid, h.column, h.snippet]), [['users', 1, 'name', 'Ann'], ['notes', 1, 'body', 'hello ann']]);
  assert.deepEqual([r.tablesSearched, r.scannedRows, r.truncated], [2, 6, undefined]);
  const first = await sqliteTool({ file: gameFile, action: 'search', match: 'ann', limit: 1 });
  assert.deepEqual([first.shown, first.truncated, first.hits[0].table], [1, true, 'users']);
  const second = await sqliteTool({ file: gameFile, action: 'search', match: 'ann', limit: 1, offset: 1 });
  assert.deepEqual([second.hits[0].table, second.truncated], ['notes', undefined]);
  const one = await sqliteTool({ file: gameFile, action: 'search', match: 'ann', table: 'notes' });
  assert.equal(one.hits.length, 1);
});

test('CREATE TABLE parser: quoted names, constraints, generated columns, table options', async () => {
  const b = new Builder({ pageSize: 4096 });
  b.alloc();
  b.schema([{ type: 'table', name: 'orders', root: 2, sql: `CREATE TABLE IF NOT EXISTS "main"."orders" (
  [order id] INTEGER NOT NULL, -- comment, with a comma
  \`customer\` VARCHAR(40) COLLATE NOCASE DEFAULT 'a,b)',
  price DECIMAL(10, 2) DEFAULT (1 + 2),
  total AS (price * 2) VIRTUAL,
  kept INT GENERATED ALWAYS AS (price) STORED,
  note,
  CONSTRAINT pk PRIMARY KEY ("order id"),
  FOREIGN KEY (customer) REFERENCES c(id) ON DELETE CASCADE,
  CHECK (price > 0)
) STRICT` }]);
  b.leaf(2, [[7, [null, 'acme', 9.5, 19, 'hi']]]);
  const file = await write('orders.db', b.build());
  const schema = await sqliteTool({ file });
  assert.deepEqual(plain(schema.tables.items[0].columns), [
    { name: 'order id', type: 'INTEGER', primaryKey: true, rowidAlias: true, notNull: true },
    { name: 'customer', type: 'VARCHAR(40)', default: "'a,b)'" },
    { name: 'price', type: 'DECIMAL(10,2)', default: '(1 + 2)' },
    { name: 'total', generated: 'virtual' }, { name: 'kept', type: 'INT', generated: 'stored' }, { name: 'note' }]);
  assert.equal(schema.tables.items[0].strict, true);
  // the VIRTUAL generated column is not stored in the record, so the values after it must not shift
  const rows = await sqliteTool({ file, action: 'rows', table: 'orders' });
  assert.deepEqual(rows.rows, [{ 'order id': 7, customer: 'acme', price: 9.5, kept: 19, note: 'hi' }]);
});

test('page size 65536 (stored as 1) and UTF-16 text encodings', async () => {
  for (const [encoding, label] of [[2, 'UTF-16LE'], [3, 'UTF-16BE']]) {
    const b = new Builder({ pageSize: 65536, encoding });
    b.alloc();
    b.schema([{ type: 'table', name: 'words', root: 2, sql: 'CREATE TABLE words (w TEXT)' }]);
    b.leaf(2, [[1, ['héllo wörld']]]);
    const file = await write(`utf16-${encoding}.db`, b.build());
    const schema = await sqliteTool({ file });
    assert.deepEqual([schema.header.pageSize, schema.header.encoding, schema.tables.items[0].name, schema.tables.items[0].rows], [65536, label, 'words', 1]);
    assert.deepEqual((await sqliteTool({ file, action: 'rows', table: 'words' })).rows, [{ _rowid: 1, w: 'héllo wörld' }]);
  }
});

test('a -wal file with frames is reported; the main file is still what is read', async () => {
  const b = gameDatabase();
  b.readVersion = 2;
  const file = await write('wal.db', b.build());
  const wal = Buffer.alloc(32 + 2 * (24 + 1024));
  wal.writeUInt32BE(0x377f0682, 0); wal.writeUInt32BE(3007000, 4); wal.writeUInt32BE(1024, 8); wal.writeUInt32BE(11, 16); wal.writeUInt32BE(22, 20);
  for (const [i, pageNumber, commitSize] of [[0, 2, 0], [1, 3, 9]]) {
    const at = 32 + i * (24 + 1024);
    wal.writeUInt32BE(pageNumber, at); wal.writeUInt32BE(commitSize, at + 4); wal.writeUInt32BE(11, at + 8); wal.writeUInt32BE(22, at + 12);
  }
  await fs.writeFile(`${file}-wal`, wal);
  const r = await sqliteTool({ file });
  assert.equal(r.header.journalMode, 'wal');
  assert.deepEqual([r.wal.frames, r.wal.currentFrames, r.wal.commits], [2, 2, 1]);
  assert.match(r.notes[0], /write-ahead log holds 2 frame/);
  assert.equal(r.tables.items[0].rows, 4);
});

test('encrypted, foreign, empty and truncated files are explained with BAD_FORMAT', async () => {
  let seed = 5;
  const random = Buffer.from(Array.from({ length: 8192 }, () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) >> 16 & 0xff));
  await assert.rejects(sqliteTool({ file: await write('secret.db', random) }), e => e.code === 'BAD_FORMAT' && /SQLCipher/.test(e.message) && /never decrypts/.test(e.message));
  await assert.rejects(sqliteTool({ file: await write('text.db', Buffer.from('hello, not a database')) }), e => e.code === 'BAD_FORMAT' && !/SQLCipher/.test(e.message));
  await assert.rejects(sqliteTool({ file: await write('empty.db', Buffer.alloc(0)) }), { code: 'BAD_FORMAT' });
  await assert.rejects(sqliteTool({ file: await write('short.db', gameBytes.subarray(0, 60)) }), { code: 'BAD_FORMAT' });
  await assert.rejects(sqliteTool({ file: await write('onepage.db', gameBytes.subarray(0, 600)) }), { code: 'BAD_FORMAT' });
  const badPage = Buffer.from(gameBytes); badPage.writeUInt16BE(1000, 16);
  await assert.rejects(sqliteTool({ file: await write('badpage.db', badPage) }), { code: 'BAD_FORMAT' });
  // cut after page 3: the schema is readable, missing pages become warnings
  const cut = await sqliteTool({ file: await write('cut.db', gameBytes.subarray(0, 3 * 1024)) });
  assert.equal(cut.tables.items[0].rows, 2);
  assert.ok(cut.warnings.some(w => /truncated/.test(w)) && cut.warnings.some(w => /page 4 is outside the file/.test(w)));
});

test('loops in the b-tree and in an overflow chain are cut, not followed', async () => {
  const treeLoop = Buffer.from(gameBytes);
  treeLoop.writeUInt32BE(2, 1024 + 8); // page 2: right-most child points back at page 2
  const a = await sqliteTool({ file: await write('treeloop.db', treeLoop), action: 'rows', table: 'users' });
  assert.deepEqual(a.rows.map(x => x.id), [1, 2]);
  assert.match(a.warnings.join('\n'), /page 2 is linked more than once/);
  const chainLoop = Buffer.from(gameBytes);
  const firstOverflow = game.lastOverflow[0];
  chainLoop.writeUInt32BE(firstOverflow, (firstOverflow - 1) * 1024); // overflow page points at itself
  const b = await sqliteTool({ file: await write('chainloop.db', chainLoop), action: 'rows', table: 'notes' });
  assert.equal(b.rows.length, 2);
  assert.match(b.warnings.join('\n'), /overflow chain loops/);
  const outside = Buffer.from(gameBytes);
  outside.writeUInt32BE(9999, (firstOverflow - 1) * 1024);
  const c = await sqliteTool({ file: await write('chainout.db', outside), action: 'search', match: 'needle' });
  assert.equal(c.hits.length, 0);
  assert.match(c.warnings.join('\n'), /overflow chain broken \(page 9999 is outside the file/);
});

test('argument errors name what to do next', async () => {
  await assert.rejects(sqliteTool({}), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(sqliteTool({ file: path.join(dir, 'missing.db') }), { code: 'NOT_FOUND' });
  await assert.rejects(sqliteTool({ file: gameFile, action: 'drop' }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(sqliteTool({ file: gameFile, action: 'rows' }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(sqliteTool({ file: gameFile, action: 'rows', table: 'nope' }), e => e.code === 'NOT_FOUND' && /users, notes/.test(e.message));
  await assert.rejects(sqliteTool({ file: gameFile, action: 'rows', table: 'kv' }), e => e.code === 'BAD_FORMAT' && /WITHOUT ROWID/.test(e.message));
  await assert.rejects(sqliteTool({ file: gameFile, action: 'rows', table: 'users', columns: ['nope'] }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(sqliteTool({ file: gameFile, action: 'rows', table: 'users', columns: 'name' }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(sqliteTool({ file: gameFile, action: 'rows', table: 'users', where: { column: 'name', op: 'like', value: 'a' } }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(sqliteTool({ file: gameFile, action: 'search' }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(sqliteTool({ file: gameFile, limit: 0 }), { code: 'INVALID_ARGUMENT' });
  const master = await sqliteTool({ file: gameFile, action: 'rows', table: 'sqlite_master', columns: ['type', 'name', 'rootpage'], limit: 2 });
  assert.deepEqual(master.rows, [{ _rowid: 1, type: 'table', name: 'users', rootpage: 2 }, { _rowid: 2, type: 'table', name: 'notes', rootpage: 5 }]);
});

test('secrets in text values are redacted', async () => {
  const b = new Builder();
  b.alloc();
  b.schema([{ type: 'table', name: 'auth', root: 2, sql: 'CREATE TABLE auth (token TEXT)' }]);
  b.leaf(2, [[1, ['ghp_abcdefghijklmnopqrstuvwxyz0123456789']]]);
  const file = await write('auth.db', b.build());
  const r = await sqliteTool({ file, action: 'rows', table: 'auth' });
  assert.match(r.rows[0].token, /^ghp_…\[redacted secret, 40 chars, id [0-9a-f]{12}\]$/);
  const s = await sqliteTool({ file, action: 'search', match: 'ghp_' });
  assert.match(s.hits[0].snippet, /^ghp_…\[redacted secret/);
});

test('damaged bytes never crash the reader', async () => {
  let seed = 3;
  const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) >> 8;
  const file = path.join(dir, 'fuzz.db');
  for (let round = 0; round < 150; round++) {
    const noisy = Buffer.from(gameBytes);
    for (let i = 0; i < 8; i++) noisy[16 + rnd() % (noisy.length - 16)] = rnd() & 0xff;
    await fs.writeFile(file, noisy);
    for (const args of [{}, { action: 'rows', table: 'users' }, { action: 'rows', table: 'notes' }, { action: 'search', match: 'a' }]) {
      const r = await sqliteTool({ file, ...args }).catch(e => { assert.ok(e.code, e.stack); return null; });
      if (r) JSON.stringify(r);
    }
  }
});

// ---------------------------------------------------------------- against the real engine, when Node has one
const realSqlite = await import('node:sqlite').catch(() => null);

test('rows match node:sqlite on a database written by the real engine', { skip: realSqlite ? false : 'node:sqlite is not available in this Node' }, async () => {
  const file = path.join(dir, 'real.db');
  const db = new realSqlite.DatabaseSync(file);
  db.exec('CREATE TABLE items (id INTEGER PRIMARY KEY, name TEXT NOT NULL, qty INT, price REAL, data BLOB, big INTEGER)');
  db.exec('CREATE TABLE logs (line TEXT, level INT)');
  db.exec('CREATE INDEX idx_items_name ON items(name)');
  db.exec('CREATE TABLE settings (k TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID');
  const insert = db.prepare('INSERT INTO items (name, qty, price, data, big) VALUES (?, ?, ?, ?, ?)');
  const bigs = [0n, 1n, -1n, 127n, -128n, 32767n, -32768n, 8388607n, 2147483647n, -2147483648n, 140737488355327n, 9007199254740993n, -9223372036854775808n, 9223372036854775807n];
  db.exec('BEGIN');
  for (let i = 0; i < 3000; i++) {
    const blob = i % 7 === 0 ? null : Buffer.from(Array.from({ length: i % 50 }, (unused, k) => (i * 31 + k) & 0xff));
    insert.run(`item-${i}-${'x'.repeat(i % 40)}`, i % 5 === 0 ? null : i - 1500, i % 3 === 0 ? i / 8 : i * 1.0, blob, bigs[i % bigs.length]);
  }
  const log = db.prepare('INSERT INTO logs (line, level) VALUES (?, ?)');
  for (let i = 0; i < 50; i++) log.run(`log line ${i} ${'y'.repeat(i * 120)}`, i % 3);
  db.exec('COMMIT');
  db.exec('ALTER TABLE logs ADD COLUMN extra TEXT');
  db.exec("INSERT INTO logs (line, level, extra) VALUES ('with extra', 9, 'more')");
  db.exec('DELETE FROM items WHERE id % 11 = 0');
  const read = db.prepare('SELECT * FROM items ORDER BY id');
  read.setReadBigInts(true);
  const expected = read.all();
  const logsExpected = db.prepare('SELECT rowid AS r, line, level, extra FROM logs ORDER BY rowid').all();
  db.close();

  const schema = await sqliteTool({ file });
  assert.equal(schema.warnings, undefined);
  const byName = Object.fromEntries(schema.tables.items.map(t => [t.name, t]));
  assert.equal(byName.items.rows, expected.length);
  assert.equal(byName.logs.rows, 51);
  assert.equal(byName.settings.readable, false);
  assert.deepEqual(byName.logs.columns.map(c => c.name), ['line', 'level', 'extra']);
  assert.ok(schema.indexes.items.find(i => i.name === 'idx_items_name').pages > 1);

  const got = [];
  for (let offset = 0; ; offset += 1000) {
    const page = await sqliteTool({ file, action: 'rows', table: 'items', limit: 1000, offset });
    assert.equal(page.warnings, undefined);
    got.push(...page.rows);
    if (!page.truncated) break;
  }
  assert.equal(got.length, expected.length);
  const safe = v => (v >= -9007199254740991n && v <= 9007199254740991n ? Number(v) : v.toString());
  for (let i = 0; i < expected.length; i++) {
    const e = expected[i], g = got[i];
    assert.equal(g.id, Number(e.id));
    assert.equal(g.name, e.name);
    assert.equal(g.qty, e.qty === null ? null : Number(e.qty));
    assert.equal(g.price, e.price);
    assert.equal(g.big, safe(e.big));
    if (e.data === null) assert.equal(g.data, null);
    else { assert.equal(g.data.bytes, e.data.length); assert.equal(g.data.hex.replace('…', ''), Buffer.from(e.data).toString('hex', 0, 16)); }
  }
  const logs = await sqliteTool({ file, action: 'rows', table: 'logs', limit: 100 });
  assert.equal(logs.rows.length, logsExpected.length);
  for (let i = 0; i < logsExpected.length; i++) {
    const e = logsExpected[i], g = logs.rows[i];
    assert.equal(g._rowid, e.r);
    assert.equal(g.line, e.line.length > 300 ? `${e.line.slice(0, 300)}…(+${e.line.length - 300} chars)` : e.line);
    assert.equal(g.level, e.level);
    assert.equal(g.extra, e.extra); // rows written before ALTER TABLE ADD COLUMN have no value: NULL
  }
  const found = await sqliteTool({ file, action: 'search', match: 'item-2999-' });
  assert.deepEqual(found.hits.map(h => [h.table, h.column]), [['items', 'name']]);
  const where = await sqliteTool({ file, action: 'rows', table: 'items', where: { column: 'id', op: '=', value: 2999 }, columns: ['name'] });
  assert.equal(where.rows.length, 1);
});

test('a WAL-mode database from the real engine reports its uncheckpointed frames', { skip: realSqlite ? false : 'node:sqlite is not available in this Node' }, async () => {
  const file = path.join(dir, 'realwal.db');
  const db = new realSqlite.DatabaseSync(file);
  db.exec('PRAGMA journal_mode=WAL');
  db.exec('CREATE TABLE t (a TEXT)');
  db.exec("INSERT INTO t VALUES ('in the log')");
  try {
    const r = await sqliteTool({ file });
    assert.equal(r.header.journalMode, 'wal');
    assert.ok(r.wal.currentFrames >= 1 && r.wal.commits >= 1);
    assert.match(r.notes[0], /write-ahead log/);
  } finally { db.close(); }
});

test('where on 64-bit integers compares exactly, past 2^53 too', async () => {
  const b = new Builder();
  b.alloc();
  b.schema([{ type: 'table', name: 't', root: 2, sql: 'CREATE TABLE t (id INTEGER PRIMARY KEY, big INTEGER)' }]);
  const base = 1n << 62n;
  b.leaf(2, Array.from({ length: 20 }, (unused, i) => [i + 1, [null, base + BigInt(i)]]));
  const file = await write('bigints.db', b.build());
  const wanted = (base + 7n).toString();
  const r = await sqliteTool({ file, action: 'rows', table: 't', where: { column: 'big', op: '=', value: wanted } });
  assert.deepEqual(plain(r.rows.items ?? r.rows).map(row => row.big), [wanted], 'one row, not every value that rounds to the same double');
  const over = await sqliteTool({ file, action: 'rows', table: 't', where: { column: 'big', op: '>', value: (base + 17n).toString() } });
  assert.deepEqual(plain(over.rows.items ?? over.rows).map(row => row.big), [(base + 18n).toString(), (base + 19n).toString()]);
  const id = await sqliteTool({ file, action: 'rows', table: 't', where: { column: 'id', op: '=', value: '3' } });
  assert.equal((id.rows.items ?? id.rows).length, 1);
});

test('rows written before ALTER TABLE ADD COLUMN read the column DEFAULT', async () => {
  const b = new Builder();
  b.alloc();
  b.schema([{ type: 'table', name: 't', root: 2, sql: "CREATE TABLE t(a, b, c TEXT DEFAULT 'dflt', d INT DEFAULT -5, e DEFAULT NULL, f DEFAULT (x'0102'))" }]);
  b.leaf(2, [[1, [1, 2]], [2, [3, 4, 'x', 9, 'y', Buffer.from('ff', 'hex')]]]);
  const file = await write('altered.db', b.build());
  const r = await sqliteTool({ file, action: 'rows', table: 't' });
  const rows = plain(r.rows.items ?? r.rows);
  assert.deepEqual([rows[0].c, rows[0].d, rows[0].e], ['dflt', -5, null]);
  assert.equal(rows[0].f.hex, '0102');
  assert.deepEqual([rows[1].c, rows[1].d], ['x', 9]);
  const found = await sqliteTool({ file, action: 'rows', table: 't', where: { column: 'c', op: '=', value: 'dflt' } });
  assert.equal((found.rows.items ?? found.rows).length, 1);
});
