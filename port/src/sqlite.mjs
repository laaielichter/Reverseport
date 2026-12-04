// re_sqlite: read SQLite 3 database files without any library: the 100-byte header, the schema, table b-trees
// with overflow chains, records and serial types. Read-only; the main file only (a -wal beside it is reported,
// not merged). Encrypted databases are recognised and explained, never decrypted.
import fs from 'node:fs/promises';
import { RPError, requireFile, readAt, statOrNull, entropy, fingerprint } from './util.mjs';

const MAGIC = Buffer.from('SQLite format 3\0', 'latin1');
const TEXT_CAP = 300;
const ACTIONS = ['schema', 'rows', 'search'];
const OPS = ['=', '!=', 'contains', '>', '<'];
const COUNT_PAGES_PER_TABLE = 5000;   // row counting stops here (rowCountCapped)
const COUNT_PAGES_PER_CALL = 50000;
const SCAN_PAGES = 200000;            // rows/search stop here (scanCapped)
const ROW_PAYLOAD_CAP = 1024 * 1024;  // bytes of one row that are read for rows
const SEARCH_PAYLOAD_CAP = 4 * 1024 * 1024;

/** A structural problem inside the database; reported as a warning, the walk goes on where it can. */
class Bad extends Error {}

const SECRET = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\bAKIA[0-9A-Z]{16}\b|\b(?:sk|pk|rk)[-_](?:live|test|proj)?[-_]?[A-Za-z0-9]{20,}|\bgh[pousr]_[A-Za-z0-9]{30,}|\bxox[abprs]-[A-Za-z0-9-]{10,}|\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+/;
const redacted = text => `${text.slice(0, 4)}…[redacted secret, ${text.length} chars, id ${fingerprint(Buffer.from(text))}]`;
function showText(text, max = TEXT_CAP) {
  if (SECRET.test(text)) return redacted(text);
  return text.length > max ? `${text.slice(0, max)}…(+${text.length - max} chars)` : text;
}

// ---------------------------------------------------------------- low-level reading
let VARINT = 0;
/**
 * SQLite varint: big-endian, 7 bits per byte for the first 8 bytes, all 8 bits of a 9th byte; at most 9 bytes.
 * Sets VARINT (Number when exact, else BigInt, as a signed 64-bit value) and returns the next position, or -1.
 */
function readVarint(buf, pos, end) {
  let value = 0;
  for (let i = 0; i < 7; i++) {
    if (pos >= end) return -1;
    const b = buf[pos++];
    value = value * 128 + (b & 0x7f);
    if (b < 0x80) { VARINT = value; return pos; }
  }
  let big = BigInt(value);
  if (pos >= end) return -1;
  const eighth = buf[pos++];
  big = (big << 7n) | BigInt(eighth & 0x7f);
  if (eighth >= 0x80) {
    if (pos >= end) return -1;
    big = (big << 8n) | BigInt(buf[pos++]);
  }
  big = BigInt.asIntN(64, big);
  VARINT = big >= -9007199254740991n && big <= 9007199254740991n ? Number(big) : big;
  return pos;
}

class Database {
  constructor(fh, size, header) {
    this.fh = fh; this.size = size; this.header = header;
    this.pageSize = header.pageSize; this.usable = header.pageSize - header.reservedBytes;
    this.pageCount = Math.floor(size / header.pageSize);
    this.cache = new Map(); this.warnings = []; this.dropped = 0;
  }
  warn(message) { if (this.warnings.includes(message)) return; if (this.warnings.length < 20) this.warnings.push(message); else this.dropped++; }
  /** Page numbers start at 1. */
  async page(number) {
    if (!Number.isInteger(number) || number < 1 || number > this.pageCount) throw new Bad(`page ${number} is outside the file (1..${this.pageCount})`);
    const hit = this.cache.get(number);
    if (hit) return hit;
    const buf = Buffer.alloc(this.pageSize);
    const { bytesRead } = await this.fh.read(buf, 0, this.pageSize, (number - 1) * this.pageSize);
    if (bytesRead !== this.pageSize) throw new Bad(`page ${number} could not be read whole`);
    if (this.cache.size >= 512) this.cache.delete(this.cache.keys().next().value);
    this.cache.set(number, buf);
    return buf;
  }
}

function readHeader(head, size) {
  // Offsets from the file format: 16 page size (big-endian, 1 means 65536), 18/19 write/read version (2 = WAL),
  // 20 reserved bytes per page, 28 size in pages, 32 first freelist trunk, 36 freelist pages, 44 schema format,
  // 56 text encoding, 60 user_version, 68 application_id, 96 SQLite version that wrote the file.
  const raw = head.readUInt16BE(16);
  const pageSize = raw === 1 ? 65536 : raw;
  if (pageSize < 512 || (pageSize & (pageSize - 1)) !== 0) throw new RPError('BAD_FORMAT', `The SQLite header gives page size ${raw}, which is not a power of two between 512 and 65536; the header is damaged. Try re_probe on the file.`);
  const reservedBytes = head[20];
  if (pageSize - reservedBytes < 480) throw new RPError('BAD_FORMAT', 'The SQLite header reserves more of each page than the format allows; the header is damaged.');
  const encodingCode = head.readUInt32BE(56);
  const version = head.readUInt32BE(96);
  const appId = head.readUInt32BE(68);
  const fourcc = head.toString('latin1', 68, 72);
  return {
    pageSize, reservedBytes,
    pageCount: Math.floor(size / pageSize), pageCountInHeader: head.readUInt32BE(28),
    encoding: { 1: 'UTF-8', 2: 'UTF-16LE', 3: 'UTF-16BE' }[encodingCode] ?? 'UTF-8', encodingCode,
    userVersion: head.readInt32BE(60),
    applicationId: appId, applicationIdText: appId && /^[\x20-\x7e]{4}$/.test(fourcc) ? fourcc : undefined,
    schemaFormat: head.readUInt32BE(44), schemaCookie: head.readUInt32BE(40),
    freelistPages: head.readUInt32BE(36),
    autoVacuum: head.readUInt32BE(52) !== 0 || undefined,
    writeVersion: head[18], readVersion: head[19],
    journalMode: head[18] === 2 || head[19] === 2 ? 'wal' : 'rollback journal',
    sqliteVersion: version ? `${Math.floor(version / 1000000)}.${Math.floor(version / 1000) % 1000}.${version % 1000}` : undefined,
    changeCounter: head.readUInt32BE(24),
  };
}

/** Leaf pages of a table b-tree in key order. Interior table pages are 0x05, leaf table pages 0x0D. */
async function* leafPages(db, root, stats) {
  const stack = [[root, 0]];
  const seen = new Set();
  while (stack.length) {
    const [number, depth] = stack.pop();
    if (seen.has(number)) { db.warn(`page ${number} is linked more than once in the b-tree rooted at page ${root}; the loop is not followed`); continue; }
    seen.add(number);
    if (stats.pages >= stats.maxPages) { stats.capped = true; return; }
    stats.pages++;
    if (depth > 40) { db.warn(`b-tree rooted at page ${root} is deeper than 40 levels; the rest is skipped`); continue; }
    let buf;
    try { buf = await db.page(number); } catch (e) { if (!(e instanceof Bad)) throw e; db.warn(`table b-tree rooted at page ${root}: ${e.message}`); continue; }
    const hdr = number === 1 ? 100 : 0; // page 1 starts with the 100-byte database header
    const type = buf[hdr], count = buf.readUInt16BE(hdr + 3);
    if (type === 0x0d) yield { number, buf, hdr, count };
    else if (type === 0x05) {
      // interior: 12-byte header (right-most child at +8), then cell pointers; each cell = 4-byte left child + varint key
      const pointers = hdr + 12;
      const children = [];
      for (let i = 0; i < count && pointers + 2 * i + 2 <= db.pageSize; i++) {
        const cell = buf.readUInt16BE(pointers + 2 * i);
        if (cell < pointers || cell + 4 > db.pageSize) { db.warn(`page ${number}: interior cell ${i} points outside the page`); continue; }
        children.push(buf.readUInt32BE(cell));
      }
      children.push(buf.readUInt32BE(hdr + 8));
      for (let i = children.length - 1; i >= 0; i--) stack.push([children[i], depth + 1]);
    } else if (type === 0x02 || type === 0x0a) { stats.indexPages = (stats.indexPages ?? 0) + 1; db.warn(`page ${number} is an index page inside the table b-tree rooted at page ${root}; skipped`); }
    else db.warn(`page ${number} has b-tree page type ${type}, which is not a table page; skipped`);
  }
}

/** Cells of one leaf table page: varint payload size, varint rowid, payload (the start of it when it overflows). */
function* leafCells(db, leaf) {
  const { buf, hdr, count, number } = leaf;
  const pointers = hdr + 8;
  const U = db.usable;
  for (let i = 0; i < count && pointers + 2 * i + 2 <= db.pageSize; i++) {
    const offset = buf.readUInt16BE(pointers + 2 * i);
    if (offset < pointers || offset >= db.pageSize) { db.warn(`page ${number}: cell ${i} points outside the page`); continue; }
    let p = readVarint(buf, offset, db.pageSize);
    const size = VARINT;
    if (p < 0 || typeof size !== 'number' || size < 0) { db.warn(`page ${number}: cell ${i} has a bad payload size`); continue; }
    p = readVarint(buf, p, db.pageSize);
    if (p < 0) { db.warn(`page ${number}: cell ${i} has a bad rowid`); continue; }
    const rowid = VARINT;
    // Payload that does not fit: X = U-35 fits locally; else M = ((U-12)*32/255)-23, K = M + (P-M) % (U-4),
    // and K bytes stay local when K <= X, otherwise M. The rest lives in a chain of overflow pages.
    const X = U - 35;
    let local = size, overflow = 0;
    if (size > X) {
      const M = Math.floor((U - 12) * 32 / 255) - 23;
      const K = M + (size - M) % (U - 4);
      local = K <= X ? K : M;
      if (p + local + 4 > db.pageSize) { db.warn(`page ${number}: cell ${i} runs past the page`); continue; }
      overflow = buf.readUInt32BE(p + local);
    } else if (p + local > db.pageSize) { db.warn(`page ${number}: cell ${i} runs past the page`); continue; }
    yield { rowid, size, page: number, offset, start: p, local, overflow, buf };
  }
}

/** The payload of a cell, at most `cap` bytes, following the overflow chain (4-byte next page, then data). */
async function readPayload(db, cell, cap) {
  const want = Math.min(cell.size, cap);
  if (!cell.overflow || want <= cell.local) return { data: cell.buf.subarray(cell.start, cell.start + Math.min(cell.local, want)), complete: cell.size <= cap };
  const chunks = [cell.buf.subarray(cell.start, cell.start + cell.local)];
  const per = db.usable - 4;
  let remaining = want - cell.local, next = cell.overflow;
  const seen = new Set();
  const maxPages = Math.ceil((cell.size - cell.local) / per) + 1;
  while (remaining > 0 && next !== 0) {
    if (seen.has(next) || seen.size >= maxPages) { db.warn(`rowid ${cell.rowid} on page ${cell.page}: overflow chain loops or is longer than the payload; cut`); break; }
    seen.add(next);
    let page;
    try { page = await db.page(next); } catch (e) { if (!(e instanceof Bad)) throw e; db.warn(`rowid ${cell.rowid} on page ${cell.page}: overflow chain broken (${e.message})`); break; }
    const take = Math.min(remaining, per);
    chunks.push(page.subarray(4, 4 + take));
    remaining -= take;
    next = page.readUInt32BE(0);
  }
  if (remaining > 0 && seen.size === 0) db.warn(`rowid ${cell.rowid} on page ${cell.page}: overflow page pointer is 0 but the payload is not complete`);
  return { data: Buffer.concat(chunks), complete: remaining === 0 && cell.size <= cap };
}

function decodeText(buf, encodingCode) {
  if (encodingCode === 2) return buf.toString('utf16le', 0, buf.length & ~1);
  if (encodingCode === 3) { const copy = Buffer.from(buf.subarray(0, buf.length & ~1)); copy.swap16(); return copy.toString('utf16le'); }
  return buf.toString('utf8');
}

/**
 * A record: varint header size, one varint serial type per column, then the values.
 * Serial types: 0 NULL; 1,2,3,4,5,6 big-endian integers of 1,2,3,4,6,8 bytes; 7 IEEE double; 8 and 9 the
 * constants 0 and 1; N>=12 even = BLOB of (N-12)/2 bytes; N>=13 odd = TEXT of (N-13)/2 bytes.
 */
function decodeRecord(data, encodingCode) {
  const values = [];
  let p = readVarint(data, 0, data.length);
  if (p < 0 || typeof VARINT !== 'number') return { values, incomplete: true };
  const headerEnd = Math.min(VARINT, data.length);
  let incomplete = VARINT > data.length;
  let at = headerEnd;
  while (p < headerEnd && values.length < 32768) {
    p = readVarint(data, p, headerEnd);
    if (p < 0) { incomplete = true; break; }
    const type = VARINT;
    if (typeof type !== 'number' || type < 0) { incomplete = true; break; }
    const length = type >= 12 ? (type - 12 - (type & 1)) / 2 : [0, 1, 2, 3, 4, 6, 8, 8, 0, 0, 0, 0][type];
    const have = Math.max(0, Math.min(length, data.length - at));
    if (type >= 12) {
      const slice = data.subarray(at, at + have);
      if (type & 1) { let text = decodeText(slice, encodingCode); if (have < length) text += `…(+${length - have} bytes not read)`; values.push(text); }
      else { if (have < length) slice.fullLength = length; values.push(slice); }
      if (have < length) incomplete = true;
    } else if (have < length) { values.push(null); incomplete = true; }
    else if (type === 0 || type === 10 || type === 11) values.push(null); // 10 and 11 are reserved
    else if (type === 8) values.push(0);
    else if (type === 9) values.push(1);
    else if (type === 7) values.push(data.readDoubleBE(at));
    else if (type === 6) { const v = data.readBigInt64BE(at); values.push(v >= -9007199254740991n && v <= 9007199254740991n ? Number(v) : v); }
    else values.push(data.readIntBE(at, length));
    at += length;
  }
  return { values, incomplete };
}

// ---------------------------------------------------------------- CREATE TABLE text
function tokenize(sql) {
  const tokens = [];
  const n = Math.min(sql.length, 200000);
  let i = 0;
  while (i < n && tokens.length < 50000) {
    const c = sql[i];
    if (/\s/.test(c)) { i++; continue; }
    if (c === '-' && sql[i + 1] === '-') { const e = sql.indexOf('\n', i); i = e < 0 ? n : e + 1; continue; }
    if (c === '/' && sql[i + 1] === '*') { const e = sql.indexOf('*/', i + 2); i = e < 0 ? n : e + 2; continue; }
    if (c === '"' || c === '`' || c === "'") {
      // quoted name or string; a doubled quote stands for the quote itself
      let j = i + 1, text = '';
      while (j < n) { if (sql[j] === c) { if (sql[j + 1] === c) { text += c; j += 2; continue; } break; } text += sql[j++]; }
      tokens.push({ kind: c === "'" ? 'string' : 'name', text });
      i = j + 1;
      continue;
    }
    if (c === '[') { const e = sql.indexOf(']', i); const end = e < 0 ? n : e; tokens.push({ kind: 'name', text: sql.slice(i + 1, end) }); i = end + 1; continue; }
    if (c === '(' || c === ')' || c === ',' || c === ';') { tokens.push({ kind: 'punct', text: c }); i++; continue; }
    let j = i;
    while (j < n && !/[\s(),;"'`[]/.test(sql[j])) j++;
    tokens.push({ kind: 'word', text: sql.slice(i, j) });
    i = j;
  }
  return tokens;
}

const TYPE_END = new Set(['CONSTRAINT', 'PRIMARY', 'NOT', 'NULL', 'UNIQUE', 'CHECK', 'DEFAULT', 'COLLATE', 'REFERENCES', 'GENERATED', 'AS']);
const TABLE_CONSTRAINT = new Set(['CONSTRAINT', 'PRIMARY', 'UNIQUE', 'CHECK', 'FOREIGN']);
const joinTokens = tokens => tokens.map(t => (t.kind === 'string' ? `'${t.text}'` : t.text)).join(' ').replace(/\s*\(\s*/g, '(').replace(/\s*\)/g, ')').replace(/\s*,\s*/g, ',');

/** The value a literal DEFAULT gives the rows written before ALTER TABLE ADD COLUMN (SQLite fills them in on read). */
function defaultLiteral(tokens) {
  let t = tokens;
  while (t.length >= 2 && t[0].text === '(' && t[0].kind === 'punct' && t.at(-1).text === ')' && t.at(-1).kind === 'punct') t = t.slice(1, -1);
  if (t.length === 1 && t[0].kind === 'string') return t[0].text;
  if (t.length === 2 && t[0].kind === 'word' && /^x$/i.test(t[0].text) && t[1].kind === 'string' && /^(?:[0-9a-f]{2})*$/i.test(t[1].text)) return Buffer.from(t[1].text, 'hex');
  let text = t.map(x => x.text).join('');
  if (t.some(x => x.kind !== 'word')) return null;
  const upper = text.toUpperCase();
  if (upper === 'TRUE') return 1;
  if (upper === 'FALSE') return 0;
  text = text.replace(/^\+/, '');
  if (/^-?\d+$/.test(text)) { const big = BigInt(text); return big >= BigInt(Number.MIN_SAFE_INTEGER) && big <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(big) : big; }
  if (/^-?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(text) || /^0x[0-9a-f]+$/i.test(text)) return Number(text);
  return null; // NULL, CURRENT_TIME and expressions
}

/** Tolerant reading of CREATE TABLE: columns with type and the common constraints, and the table options. */
function parseCreateTable(sql) {
  const tokens = tokenize(String(sql ?? ''));
  const upper = k => (tokens[k]?.kind === 'word' ? tokens[k].text.toUpperCase() : '');
  let i = 0;
  let virtual = false;
  while (i < tokens.length && upper(i) !== 'TABLE') { if (upper(i) === 'VIRTUAL') virtual = true; i++; }
  i++;
  if (upper(i) === 'IF') i += 3; // IF NOT EXISTS
  i++; // the table name
  if (tokens[i]?.text === '.') i += 2; // "schema" . "name"
  const out = { columns: [], withoutRowid: false, strict: false, virtual, parsed: false };
  if (virtual || tokens[i]?.text !== '(' || tokens[i].kind !== 'punct') return out;
  const defs = [];
  let depth = 0, current = [];
  for (i++; i < tokens.length; i++) {
    const t = tokens[i];
    if (t.kind === 'punct' && t.text === '(') depth++;
    else if (t.kind === 'punct' && t.text === ')') { if (depth === 0) break; depth--; }
    else if (t.kind === 'punct' && t.text === ',' && depth === 0) { defs.push(current); current = []; continue; }
    current.push(t);
  }
  if (current.length) defs.push(current);
  const tail = tokens.slice(i + 1).filter(t => t.kind === 'word').map(t => t.text.toUpperCase()).join(' ');
  out.withoutRowid = /\bWITHOUT ROWID\b/.test(tail);
  out.strict = /\bSTRICT\b/.test(tail);
  const tablePrimaryKeys = [];
  for (const def of defs) {
    const first = def[0];
    if (!first) continue;
    const word = k => (def[k]?.kind === 'word' ? def[k].text.toUpperCase() : '');
    if (first.kind === 'word' && TABLE_CONSTRAINT.has(word(0))) {
      const at = def.findIndex((t, k) => word(k) === 'PRIMARY' && word(k + 1) === 'KEY');
      if (at >= 0 && def[at + 2]?.text === '(') {
        // PRIMARY KEY (a, b): names sit at depth 1, each followed by optional COLLATE/ASC/DESC
        let expectName = true;
        for (let k = at + 3; k < def.length && def[k].text !== ')'; k++) {
          if (def[k].kind === 'punct' && def[k].text === ',') { expectName = true; continue; }
          if (expectName) { tablePrimaryKeys.push(def[k].text); expectName = false; }
        }
      }
      continue;
    }
    const column = { name: first.text };
    let k = 1;
    const typeTokens = [];
    let parens = 0;
    for (; k < def.length; k++) {
      const t = def[k];
      if (t.kind === 'punct' && t.text === '(') parens++;
      else if (t.kind === 'punct' && t.text === ')') parens--;
      else if (parens === 0 && t.kind === 'word' && TYPE_END.has(t.text.toUpperCase())) break;
      typeTokens.push(t);
    }
    if (typeTokens.length) column.type = joinTokens(typeTokens).slice(0, 80);
    for (parens = 0; k < def.length; k++) {
      const t = def[k];
      if (t.kind === 'punct') { parens += t.text === '(' ? 1 : t.text === ')' ? -1 : 0; continue; }
      if (parens > 0 || t.kind !== 'word') continue;
      const w = word(k);
      if (w === 'PRIMARY' && word(k + 1) === 'KEY') { column.primaryKey = true; if (word(k + 2) === 'DESC') column.descendingKey = true; if (def.slice(k).some((x, j) => word(k + j) === 'AUTOINCREMENT')) column.autoIncrement = true; }
      else if (w === 'NOT' && word(k + 1) === 'NULL') column.notNull = true;
      else if (w === 'UNIQUE') column.unique = true;
      else if (w === 'DEFAULT') {
        const value = [];
        let d = 0;
        for (let j = k + 1; j < def.length; j++) {
          const x = def[j];
          if (x.kind === 'punct') d += x.text === '(' ? 1 : x.text === ')' ? -1 : 0;
          value.push(x);
          if (d === 0) break;
        }
        column.default = joinTokens(value).slice(0, 80);
        column.defaultValue = defaultLiteral(value);
      } else if (w === 'AS' || w === 'GENERATED') {
        // A generated column is VIRTUAL (not stored in the record) unless it says STORED.
        column.generated = def.slice(k).some((x, j) => word(k + j) === 'STORED') ? 'stored' : 'virtual';
      }
    }
    out.columns.push(column);
  }
  for (const name of tablePrimaryKeys) { const c = out.columns.find(x => x.name.toLowerCase() === name.toLowerCase()); if (c) c.primaryKey = true; }
  // The rowid alias: the only PRIMARY KEY column, declared exactly INTEGER (and not "INTEGER PRIMARY KEY DESC").
  const keys = out.columns.filter(c => c.primaryKey);
  if (!out.withoutRowid && keys.length === 1 && /^integer$/i.test(keys[0].type ?? '') && !keys[0].descendingKey) keys[0].rowidAlias = true;
  out.parsed = out.columns.length > 0;
  return out;
}

// ---------------------------------------------------------------- schema
const SCHEMA_COLUMNS = [{ name: 'type', type: 'TEXT' }, { name: 'name', type: 'TEXT' }, { name: 'tbl_name', type: 'TEXT' }, { name: 'rootpage', type: 'INT' }, { name: 'sql', type: 'TEXT' }];

async function readSchema(db) {
  const objects = [];
  const stats = { pages: 0, maxPages: 20000 };
  for await (const leaf of leafPages(db, 1, stats)) {
    for (const cell of leafCells(db, leaf)) {
      const { data } = await readPayload(db, cell, ROW_PAYLOAD_CAP);
      const [type, name, table, rootPage, sql] = decodeRecord(data, db.header.encodingCode).values;
      if (typeof type !== 'string' || typeof name !== 'string') { db.warn(`schema row ${cell.rowid} on page ${cell.page} is not a schema record; skipped`); continue; }
      objects.push({ type, name, table: typeof table === 'string' ? table : name, rootPage: typeof rootPage === 'number' ? rootPage : 0, sql: typeof sql === 'string' ? sql : '', page: cell.page });
      if (objects.length >= 100000) { db.warn('more than 100000 schema objects; the rest is not read'); return objects; }
    }
  }
  if (stats.capped) db.warn('the schema b-tree is larger than 20000 pages; only part of it was read');
  return objects;
}

function describeTable(object) {
  if (object.name === 'sqlite_schema' || object.name === 'sqlite_master') return { ...object, columns: SCHEMA_COLUMNS, stored: SCHEMA_COLUMNS, readable: true, parsed: true };
  const parsed = parseCreateTable(object.sql);
  const info = { ...object, ...parsed, stored: parsed.columns.filter(c => c.generated !== 'virtual'), readable: true };
  if (parsed.virtual || /^\s*CREATE\s+VIRTUAL\s/i.test(object.sql)) { info.readable = false; info.virtual = true; info.why = 'virtual table: its rows live in the module\'s own shadow tables (read those instead)'; }
  else if (parsed.withoutRowid) { info.readable = false; info.why = 'WITHOUT ROWID table: stored as an index b-tree, which this tool does not decode'; }
  else if (!object.rootPage) { info.readable = false; info.why = 'no root page'; }
  return info;
}

const cleanName = text => String(text).replace(/[\u0000-\u001f]/g, ' ').slice(0, 120);
const cleanSql = text => showText(String(text).replace(/\s+/g, ' ').trim());

/** Pages of an index b-tree (interior 0x02, leaf 0x0A). Leaves are counted from their parent, not read. */
async function countIndexPages(db, root, budget) {
  let pages = 0, capped = false;
  const seen = new Set();
  let level = [root];
  for (let depth = 0; level.length && depth < 40; depth++) {
    const nextLevel = [];
    let childrenAreLeaves = null;
    for (const number of level) {
      if (seen.has(number)) continue;
      seen.add(number);
      if (budget.pages >= budget.maxPages) { capped = true; break; }
      budget.pages++;
      let buf;
      try { buf = await db.page(number); } catch (e) { if (!(e instanceof Bad)) throw e; db.warn(`index b-tree rooted at page ${root}: ${e.message}`); continue; }
      const hdr = number === 1 ? 100 : 0;
      const type = buf[hdr];
      pages++;
      if (type !== 0x02) { if (type !== 0x0a) { db.warn(`page ${number} in the index b-tree rooted at page ${root} has page type ${type}`); pages--; } continue; }
      const count = buf.readUInt16BE(hdr + 3), pointers = hdr + 12;
      const children = [buf.readUInt32BE(hdr + 8)];
      for (let i = 0; i < count && pointers + 2 * i + 2 <= db.pageSize; i++) { const cell = buf.readUInt16BE(pointers + 2 * i); if (cell >= pointers && cell + 4 <= db.pageSize) children.push(buf.readUInt32BE(cell)); }
      if (childrenAreLeaves === null) {
        try { const child = await db.page(children[0]); childrenAreLeaves = child[children[0] === 1 ? 100 : 0] === 0x0a; } catch (e) { if (!(e instanceof Bad)) throw e; childrenAreLeaves = false; }
      }
      if (childrenAreLeaves) pages += children.length; else nextLevel.push(...children);
    }
    if (capped) break;
    level = nextLevel;
  }
  return { pages, capped };
}

async function walNote(abs, db) {
  const walPath = `${abs}-wal`;
  const st = await statOrNull(walPath);
  if (!st || !st.isFile() || st.size < 32) return undefined;
  // WAL header (32 bytes): magic 0x377f0682 or 0x377f0683, format 3007000, page size, checkpoint sequence, two salts,
  // two checksums. Each frame: 24-byte header (page number, database size after commit or 0, the salts, checksums) + a page.
  const head = await readAt(walPath, 0, 32);
  const magic = head.readUInt32BE(0);
  if (magic !== 0x377f0682 && magic !== 0x377f0683) return { file: walPath, bytes: st.size, note: 'a -wal file is present but its header is not a WAL header' };
  const pageSize = head.readUInt32BE(8) || db.pageSize;
  const frameSize = 24 + pageSize;
  const frames = Math.floor((st.size - 32) / frameSize);
  let current = 0, commits = 0;
  const fh = await fs.open(walPath, 'r');
  try {
    const frameHead = Buffer.alloc(24);
    for (let i = 0; i < Math.min(frames, 20000); i++) {
      const { bytesRead } = await fh.read(frameHead, 0, 24, 32 + i * frameSize);
      // frames written since the log was last restarted carry the header's salts
      if (bytesRead < 24 || frameHead.readUInt32BE(8) !== head.readUInt32BE(16) || frameHead.readUInt32BE(12) !== head.readUInt32BE(20)) break;
      current++;
      if (frameHead.readUInt32BE(4) !== 0) commits++;
    }
  } finally { await fh.close(); }
  return {
    file: walPath, bytes: st.size, frames, currentFrames: current, commits,
    note: current ? `The write-ahead log holds ${current} frame(s) (${commits} committed transaction(s)) that may not be checkpointed into the main file: rows can be newer, or missing, compared with what the app sees. This tool reads the main file only.` : 'A -wal file is present but holds no frames of the current log generation.',
  };
}

// ---------------------------------------------------------------- values
/** Strict protobuf wire-format check for BLOB sniffing: every byte consumed, field numbers 1..65535, wire 0/1/2/5. */
function looksLikeProtobuf(buf) {
  if (buf.length < 2 || buf.length > 1024 * 1024) return false;
  let pos = 0, fields = 0;
  const varint = () => { for (let i = 0; i < 10; i++) { if (pos >= buf.length) return false; if (buf[pos++] < 0x80) return true; } return false; };
  while (pos < buf.length) {
    const start = pos;
    if (!varint() || pos - start > 3) return false;
    let tag = 0;
    for (let i = pos - 1; i >= start; i--) tag = tag * 128 + (buf[i] & 0x7f);
    const number = Math.floor(tag / 8), wire = tag & 7;
    if (number < 1 || number > 65535) return false;
    if (wire === 0) { if (!varint()) return false; }
    else if (wire === 1) pos += 8;
    else if (wire === 5) pos += 4;
    else if (wire === 2) {
      const lengthStart = pos;
      if (!varint() || pos - lengthStart > 4) return false;
      let length = 0;
      for (let i = pos - 1; i >= lengthStart; i--) length = length * 128 + (buf[i] & 0x7f);
      pos += length;
    } else return false;
    if (pos > buf.length) return false;
    fields++;
  }
  return fields > 0;
}

function blobKind(buf) {
  if (buf.length >= 8 && buf.readUInt32BE(0) === 0x89504e47 && buf.readUInt32BE(4) === 0x0d0a1a0a) return 'png';
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  if (buf.length >= 3 && buf[0] === 0x1f && buf[1] === 0x8b && buf[2] === 8) return 'gzip';
  if (buf.length >= 8 && buf.toString('latin1', 0, 8) === 'bplist00') return 'bplist';
  if (buf.length >= 16 && buf.subarray(0, 16).equals(MAGIC)) return 'sqlite';
  // zlib: CMF 0x78 (deflate, 32K window) and a FLG byte that makes the 16-bit header a multiple of 31
  if (buf.length >= 2 && buf[0] === 0x78 && ((buf[0] << 8) | buf[1]) % 31 === 0) return 'zlib';
  const first = buf[0];
  if ((first === 0x7b || first === 0x5b) && buf.length <= 1024 * 1024 && !buf.fullLength) {
    try { JSON.parse(buf.toString('utf8')); return 'json'; } catch { /* not JSON */ }
  }
  if (!buf.fullLength && buf.length && !buf.subarray(0, 4096).some(c => c < 0x20 && c !== 9 && c !== 10 && c !== 13)) return 'text';
  if (!buf.fullLength && looksLikeProtobuf(buf)) return 'protobuf-like';
  return 'binary';
}

function showValue(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number') return Number.isFinite(value) ? value : String(value);
  if (typeof value === 'string') return showText(value);
  return { bytes: value.fullLength ?? value.length, hex: value.toString('hex', 0, 16) + ((value.fullLength ?? value.length) > 16 ? '…' : ''), kind: blobKind(value) };
}

const INTEGER_TEXT = /^[-+]?\d+$/;

function matches(cell, op, wanted) {
  if (cell === undefined) cell = null;
  if (Buffer.isBuffer(cell)) return op === '!='; // BLOBs are not compared
  if (op === 'contains') return typeof cell === 'string' && cell.toLowerCase().includes(String(wanted).toLowerCase());
  if (wanted === null || cell === null) return op === '=' ? cell === wanted : op === '!=' ? cell !== wanted : false;
  if ((typeof cell === 'number' || typeof cell === 'bigint') && INTEGER_TEXT.test(String(wanted).trim()) && (typeof cell === 'bigint' || Number.isInteger(cell))) {
    // Compare whole numbers exactly: past 2^53 a double cannot tell neighbouring 64-bit integers apart.
    const a = BigInt(cell), b = BigInt(String(wanted).trim());
    return op === '=' ? a === b : op === '!=' ? a !== b : op === '>' ? a > b : a < b;
  }
  const numeric = (typeof cell === 'number' || typeof cell === 'bigint') && wanted !== '' && Number.isFinite(Number(wanted));
  const a = numeric ? Number(cell) : String(cell), b = numeric ? Number(wanted) : String(wanted);
  return op === '=' ? a === b : op === '!=' ? a !== b : op === '>' ? a > b : a < b;
}

/** Decoded rows of one table: { rowid, values (by stored column), cell }. */
async function* tableRows(db, table, stats, cap) {
  for await (const leaf of leafPages(db, table.rootPage, stats)) {
    for (const cell of leafCells(db, leaf)) {
      const { data, complete } = await readPayload(db, cell, cap);
      const record = decodeRecord(data, db.header.encodingCode);
      if (record.incomplete && complete) db.warn(`rowid ${cell.rowid} on page ${cell.page}: the record is shorter than its header says`);
      const alias = table.stored.findIndex(c => c.rowidAlias);
      // A record shorter than the column list was written before ALTER TABLE ADD COLUMN: the missing columns read as their DEFAULT.
      if (!record.incomplete) for (let i = record.values.length; i < table.stored.length; i++) record.values[i] = table.stored[i].defaultValue ?? null;
      if (alias >= 0 && (record.values[alias] === null || record.values[alias] === undefined)) record.values[alias] = cell.rowid; // stored as NULL
      yield { rowid: cell.rowid, values: record.values, cell, partial: !complete || undefined };
    }
  }
}

const columnNames = (table, count) => Array.from({ length: Math.max(count, table.stored.length) }, (unused, i) => table.stored[i]?.name ?? `column${i + 1}`);

function intArg(value, name, fallback, min, max) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min) throw new RPError('INVALID_ARGUMENT', `${name} must be a whole number of at least ${min}.`);
  return Math.min(n, max);
}

function findTable(tables, name) {
  const wanted = String(name).toLowerCase();
  const table = tables.find(t => t.name.toLowerCase() === wanted) ?? (wanted === 'sqlite_schema' || wanted === 'sqlite_master' ? describeTable({ type: 'table', name: 'sqlite_schema', table: 'sqlite_schema', rootPage: 1, sql: '' }) : null);
  if (!table) throw new RPError('NOT_FOUND', `No table named "${cleanName(name)}". Tables: ${tables.slice(0, 40).map(t => cleanName(t.name)).join(', ') || '(none)'}.`);
  if (!table.readable) throw new RPError('BAD_FORMAT', `Table "${cleanName(table.name)}" cannot be read by this tool: ${table.why}.`);
  return table;
}

// ---------------------------------------------------------------- the tool
/** re_sqlite: schema, rows and text search of a SQLite 3 database file. */
export async function sqliteTool({ file, action = 'schema', table, columns, where, match, limit, offset } = {}) {
  if (!file) throw new RPError('INVALID_ARGUMENT', 'file is required: the path of a SQLite database (.db, .sqlite, .sqlite3 or any file with the SQLite header).');
  if (!ACTIONS.includes(action)) throw new RPError('INVALID_ARGUMENT', `action must be one of: ${ACTIONS.join(', ')}.`);
  const max = intArg(limit, 'limit', 20, 1, 1000);
  const skip = intArg(offset, 'offset', 0, 0, Number.MAX_SAFE_INTEGER);
  if (columns !== undefined && columns !== null && (!Array.isArray(columns) || columns.some(c => typeof c !== 'string'))) throw new RPError('INVALID_ARGUMENT', 'columns must be an array of column names.');
  if (where !== undefined && where !== null) {
    if (typeof where !== 'object' || typeof where.column !== 'string' || !OPS.includes(where.op) || !('value' in where)) throw new RPError('INVALID_ARGUMENT', `where must be { column, op, value } with op one of: ${OPS.join(' ')}.`);
  }
  if (action === 'rows' && !table) throw new RPError('INVALID_ARGUMENT', 'rows needs table. Call re_sqlite with action "schema" to list the tables.');
  if (action === 'search' && (typeof match !== 'string' || !match)) throw new RPError('INVALID_ARGUMENT', 'search needs match: the text to look for in the text columns.');

  const { abs, size } = await requireFile(file);
  const head = await readAt(abs, 0, 100);
  if (head.length < 16 || !head.subarray(0, 16).equals(MAGIC)) {
    if (size === 0) throw new RPError('BAD_FORMAT', 'The file is empty: an empty file is a valid new SQLite database with no tables, so there is nothing to read.');
    const first = await readAt(abs, 0, 4096);
    if (size >= 1024 && size % 512 === 0 && entropy(first) > 7) {
      throw new RPError('BAD_FORMAT', 'No "SQLite format 3" magic, but the file is a whole number of pages and its first page looks random: this is probably an encrypted database (SQLCipher, SEE, SQLite3 Multiple Ciphers). With SQLCipher the first 16 bytes are the key-derivation salt. This tool never decrypts: find how the app opens it (PRAGMA key, sqlite3_key, a keychain or config value), export a plaintext copy with the app or sqlcipher_export, and run re_sqlite on that copy.');
    }
    throw new RPError('BAD_FORMAT', 'Not a SQLite 3 database: the file does not start with "SQLite format 3\\0". Use re_probe to see what it is.');
  }
  if (head.length < 100) throw new RPError('BAD_FORMAT', 'The file starts with the SQLite magic but is shorter than the 100-byte header; it is truncated.');
  const header = readHeader(head, size);
  if (size < header.pageSize) throw new RPError('BAD_FORMAT', `The file is shorter than one ${header.pageSize}-byte page; it is truncated and holds no readable table.`);

  const fh = await fs.open(abs, 'r');
  try {
    const db = new Database(fh, size, header);
    if (header.pageCountInHeader > db.pageCount) db.warn(`the header says ${header.pageCountInHeader} pages but the file holds ${db.pageCount}: the file is truncated`);
    const objects = await readSchema(db);
    const tables = objects.filter(o => o.type === 'table').map(describeTable);
    const base = { file: abs, size, kind: 'sqlite', action };
    const finish = answer => {
      const warnings = db.dropped ? [...db.warnings, `${db.dropped} more warnings not shown`] : db.warnings;
      const { next, ...rest } = answer;
      return { ...base, ...rest, warnings: warnings.length ? warnings : undefined, next };
    };

    if (action === 'schema') {
      const chosen = table ? [findTableLoose(tables, table)] : tables;
      const page = chosen.slice(skip, skip + max);
      const budget = { pages: 0, maxPages: COUNT_PAGES_PER_CALL };
      const listed = [];
      for (const t of page) {
        const item = { name: cleanName(t.name), rootPage: t.rootPage, offset: (t.rootPage - 1) * db.pageSize };
        if (!t.readable) { item.readable = false; item.note = t.why; if (t.rootPage <= 0) item.offset = undefined; }
        if (t.parsed) {
          item.columnCount = t.columns.length;
          item.columns = t.columns.slice(0, 100).map(c => ({ name: cleanName(c.name), type: c.type, primaryKey: c.primaryKey, rowidAlias: c.rowidAlias, autoIncrement: c.autoIncrement, notNull: c.notNull, unique: c.unique, default: c.default, generated: c.generated }));
        } else if (!t.virtual) item.note = `${item.note ? `${item.note}; ` : ''}the CREATE TABLE text could not be parsed; columns are named column1..N`;
        if (t.virtual || !t.parsed) item.sql = cleanSql(t.sql);
        if (t.strict) item.strict = true;
        if (t.readable) {
          const stats = { pages: 0, maxPages: Math.min(COUNT_PAGES_PER_TABLE, budget.maxPages - budget.pages) };
          let rows = 0;
          for await (const leaf of leafPages(db, t.rootPage, stats)) rows += leaf.count;
          budget.pages += stats.pages;
          item.rows = rows;
          if (stats.capped) item.rowCountCapped = true;
        }
        listed.push(item);
      }
      const indexBudget = { pages: 0, maxPages: 20000 };
      const indexes = [];
      for (const o of objects.filter(x => x.type === 'index').slice(0, max)) {
        const counted = o.rootPage ? await countIndexPages(db, o.rootPage, indexBudget) : { pages: 0 };
        indexes.push({ name: cleanName(o.name), table: cleanName(o.table), rootPage: o.rootPage, pages: counted.pages, pagesCapped: counted.capped || undefined, automatic: o.sql ? undefined : true, sql: o.sql ? cleanSql(o.sql) : undefined });
      }
      const count = type => objects.filter(o => o.type === type).length;
      const wal = await walNote(abs, db);
      const journal = await statOrNull(`${abs}-journal`);
      const notes = [];
      if (wal?.note && wal.currentFrames) notes.push(wal.note);
      if (journal?.isFile() && journal.size > 0) notes.push('A -journal file sits next to the database: a transaction may have been interrupted, so the main file can hold a half-written state.');
      const { encodingCode, pageCountInHeader, writeVersion, readVersion, changeCounter, schemaCookie, ...shownHeader } = header;
      return finish({
        header: shownHeader,
        counts: { tables: tables.length, indexes: count('index'), views: count('view'), triggers: count('trigger') },
        tables: { total: chosen.length, offset: skip, shown: listed.length, truncated: skip + listed.length < chosen.length || undefined, items: listed },
        indexes: { total: count('index'), shown: indexes.length, truncated: indexes.length < count('index') || undefined, items: indexes },
        views: objects.filter(o => o.type === 'view').slice(0, max).map(o => ({ name: cleanName(o.name), sql: cleanSql(o.sql) })),
        triggers: objects.filter(o => o.type === 'trigger').slice(0, max).map(o => ({ name: cleanName(o.name), table: cleanName(o.table), sql: cleanSql(o.sql) })),
        wal,
        notes: notes.length ? notes : undefined,
        next: tables.some(t => t.readable) ? 'Call re_sqlite with action "rows" and a table name, or action "search" with match to find a value in every table.' : 'No readable table here; use re_probe on the file if it should hold data.',
      });
    }

    if (action === 'rows') {
      const t = findTable(tables, table);
      const stats = { pages: 0, maxPages: SCAN_PAGES };
      const names = columnNames(t, 0);
      const lower = names.map(n => n.toLowerCase());
      const indexOf = name => { const i = lower.indexOf(String(name).toLowerCase()); if (i < 0) throw new RPError('INVALID_ARGUMENT', `Table "${cleanName(t.name)}" has no column "${cleanName(name)}". Columns: ${names.map(cleanName).join(', ')}.`); return i; };
      const picked = columns?.length ? columns.map(indexOf) : null;
      // where on "rowid" / "_rowid" works on every table, also without an INTEGER PRIMARY KEY column
      const onRowid = where && /^_?rowid$/i.test(where.column) && !lower.includes(where.column.toLowerCase());
      const whereIndex = where && !onRowid ? indexOf(where.column) : -1;
      const alias = t.stored.find(c => c.rowidAlias);
      const rows = [];
      let matched = 0, scanned = 0, more = false, partialRows = 0;
      for await (const row of tableRows(db, t, stats, ROW_PAYLOAD_CAP)) {
        scanned++;
        if (where && !matches(onRowid ? row.rowid : row.values[whereIndex], where.op, where.value)) continue;
        if (matched++ < skip) continue;
        if (rows.length >= max) { more = true; break; }
        if (row.partial) partialRows++;
        const out = {};
        if (!alias) out._rowid = typeof row.rowid === 'bigint' ? row.rowid.toString() : row.rowid;
        const all = columnNames(t, row.values.length);
        for (const i of picked ?? all.keys()) out[cleanName(all[i])] = showValue(row.values[i]);
        rows.push(out);
      }
      if (partialRows) db.warn(`${partialRows} row(s) are larger than ${ROW_PAYLOAD_CAP} bytes; their big values are shown in part`);
      return finish({
        table: cleanName(t.name), rowidColumn: alias ? cleanName(alias.name) : '_rowid',
        columns: (picked ?? [...names.keys()]).map(i => cleanName(names[i])),
        offset: skip, shown: rows.length, truncated: more || undefined, scanCapped: stats.capped || undefined, scannedRows: scanned,
        where: where ?? undefined,
        rows,
        next: more ? `More rows: call again with offset ${skip + rows.length}.` : 'Use action "search" with match to find a value in every table, or re_wire / re_decode on a BLOB you export.',
      });
    }

    // search: every text value of every readable table (or of one table)
    const needle = match.toLowerCase();
    const targets = table ? [findTable(tables, table)] : tables.filter(t => t.readable);
    const stats = { pages: 0, maxPages: SCAN_PAGES };
    const hits = [];
    let found = 0, scanned = 0, more = false, searched = 0;
    outer: for (const t of targets) {
      searched++;
      for await (const row of tableRows(db, t, stats, SEARCH_PAYLOAD_CAP)) {
        scanned++;
        for (let i = 0; i < row.values.length; i++) {
          const value = row.values[i];
          if (typeof value !== 'string') continue;
          const at = value.toLowerCase().indexOf(needle);
          if (at < 0) continue;
          if (found++ < skip) continue;
          if (hits.length >= max) { more = true; break outer; }
          const from = Math.max(0, at - 40), to = Math.min(value.length, at + needle.length + 40);
          const snippet = `${from > 0 ? '…' : ''}${value.slice(from, to).replace(/\s+/g, ' ')}${to < value.length ? '…' : ''}`;
          hits.push({ table: cleanName(t.name), rowid: typeof row.rowid === 'bigint' ? row.rowid.toString() : row.rowid, column: cleanName(t.stored[i]?.name ?? `column${i + 1}`), page: row.cell.page, snippet: SECRET.test(value) ? redacted(value) : snippet });
        }
      }
      if (stats.capped) break;
    }
    return finish({
      match, tablesSearched: searched, tables: targets.length, scannedRows: scanned,
      offset: skip, shown: hits.length, truncated: more || undefined, scanCapped: stats.capped || undefined,
      hits,
      next: hits.length ? 'Call re_sqlite with action "rows", the table, and where { column, op: "=", value } on the rowid column to read a whole row.' : 'Nothing found in text columns; values may sit in BLOBs (see kind in action "rows") or in the -wal file.',
    });
  } finally { await fh.close(); }
}

function findTableLoose(tables, name) {
  const wanted = String(name).toLowerCase();
  const table = tables.find(t => t.name.toLowerCase() === wanted);
  if (!table) throw new RPError('NOT_FOUND', `No table named "${cleanName(name)}". Tables: ${tables.slice(0, 40).map(t => cleanName(t.name)).join(', ') || '(none)'}.`);
  return table;
}
