// re_wire: schema-less decoding of binary serialisation formats: protobuf wire format (with a draft .proto),
// embedded FileDescriptorProto blobs (rebuilt into .proto source), MessagePack, CBOR and BSON.
// Everything is decoded as data; nothing is executed and nothing is decrypted.
import fs from 'node:fs/promises';
import path from 'node:path';
import { RPError, requireFile, MiB, sha256, fingerprint } from './util.mjs';
import { workspaceDir, safeJoin, extractionName } from './workspace.mjs';

const MAX_CANDIDATES = 200000, MAX_REREAD = 1024 * MiB; // descriptor scan budget: candidates looked at, bytes read again past a chunk
const MAX_WINDOW = 64 * MiB;   // most bytes decoded in one call (descriptor scans read any size in chunks)
const TEXT_CAP = 300;
const HARD_DEPTH = 200;        // recursion guard, independent of the `depth` shown
const FORMATS = ['auto', 'protobuf', 'msgpack', 'cbor', 'bson', 'descriptors'];

/** A decode error inside the data; carries the offset where it happened. */
class WireError extends Error {
  constructor(message, offset) { super(`${message} at offset ${offset}`); this.offset = offset; }
}

const utf8Strict = new TextDecoder('utf-8', { fatal: true });
const utf8Loose = new TextDecoder('utf-8', { fatal: false });

const SECRET = /-----BEGIN [A-Z ]*PRIVATE KEY-----|\bAKIA[0-9A-Z]{16}\b|\b(?:sk|pk|rk)[-_](?:live|test|proj)?[-_]?[A-Za-z0-9]{20,}|\bgh[pousr]_[A-Za-z0-9]{30,}|\bxox[abprs]-[A-Za-z0-9-]{10,}|\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]+/;
/** Target text is data: capped, and anything that looks like a credential is redacted. */
function showText(text, ctx) {
  if (SECRET.test(text)) return `${text.slice(0, 4)}…[redacted secret, ${text.length} chars, id ${fingerprint(Buffer.from(text))}]`;
  const max = ctx?.textCap ?? TEXT_CAP;
  return text.length > max ? `${text.slice(0, max)}…(+${text.length - max} chars)` : text;
}
function showBytes(buf, start, end, ctx) {
  const n = end - start;
  const shown = Math.min(n, ctx?.hexCap ?? 32);
  return { bytes: n, hex: buf.toString('hex', start, start + shown) + (n > shown ? '…' : '') };
}
const safeInt = big => (big >= -9007199254740991n && big <= 9007199254740991n ? Number(big) : big.toString());
function setKey(obj, key, value) {
  // "__proto__" as a plain assignment would change the prototype instead of adding a key
  if (key === '__proto__') Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
  else obj[key] = value;
}

// ================================================================ protobuf wire format
let VARINT = 0;      // value of the last varint read (Number up to 2^53, BigInt above)
let VARINT_END = 0;  // position after it
/** Base-128 varint, little-endian groups, at most 10 bytes (64 bits). Returns false when it does not fit. */
function readVarint(buf, pos, end) {
  let low = 0, i = 0;
  for (; i < 4; i++) {
    if (pos >= end) return false;
    const b = buf[pos++];
    low |= (b & 0x7f) << (7 * i);
    if (b < 0x80) { VARINT = low; VARINT_END = pos; return true; }
  }
  let big = BigInt(low);
  for (; i < 10; i++) {
    if (pos >= end) return false;
    const b = buf[pos++];
    if (i === 9 && b > 1) return false; // the 10th byte can only carry bit 63
    big |= BigInt(b & 0x7f) << BigInt(7 * i);
    if (b < 0x80) { VARINT = big <= 9007199254740991n ? Number(big) : big; VARINT_END = pos; return true; }
  }
  return false;
}

/**
 * Read fields from buf[pos, end). Tag = (field number << 3) | wire type; wire types: 0 varint, 1 fixed64,
 * 2 length-delimited, 3/4 group start/end (deprecated), 5 fixed32; 6 and 7 do not exist.
 * Returns { fields, pos, ok, error }; ok means every byte was consumed cleanly.
 */
function scanFields(buf, pos, end, depthLeft, group = 0, budget = { fields: 2_000_000 }) {
  const fields = [];
  while (pos < end) {
    const at = pos;
    if (!readVarint(buf, pos, end) || typeof VARINT !== 'number' || VARINT > 0xffffffff) return { fields, pos: at, ok: false, error: 'bad tag' };
    const tag = VARINT, number = Math.floor(tag / 8), wire = tag & 7;
    let p = VARINT_END;
    if (number < 1 || number > 536870911) return { fields, pos: at, ok: false, error: 'field number out of range' };
    if (--budget.fields < 0) return { fields, pos: at, ok: false, error: 'too many fields' };
    if (wire === 0) {
      if (!readVarint(buf, p, end)) return { fields, pos: at, ok: false, error: 'bad varint' };
      fields.push({ n: number, w: 0, at, v: VARINT });
      p = VARINT_END;
    } else if (wire === 1) {
      if (p + 8 > end) return { fields, pos: at, ok: false, error: 'fixed64 runs past the end' };
      fields.push({ n: number, w: 1, at, s: p });
      p += 8;
    } else if (wire === 5) {
      if (p + 4 > end) return { fields, pos: at, ok: false, error: 'fixed32 runs past the end' };
      fields.push({ n: number, w: 5, at, s: p });
      p += 4;
    } else if (wire === 2) {
      if (!readVarint(buf, p, end) || typeof VARINT !== 'number' || VARINT > end - VARINT_END) return { fields, pos: at, ok: false, error: 'length runs past the end' };
      fields.push({ n: number, w: 2, at, s: VARINT_END, e: VARINT_END + VARINT });
      p = VARINT_END + VARINT;
    } else if (wire === 3) {
      if (depthLeft <= 0) return { fields, pos: at, ok: false, error: 'groups nested too deep' };
      const inner = scanFields(buf, p, end, depthLeft - 1, number, budget);
      if (!inner.ok) return { fields, pos: at, ok: false, error: inner.error };
      fields.push({ n: number, w: 3, at, sub: inner.fields });
      p = inner.pos;
    } else if (wire === 4) {
      if (group !== number) return { fields, pos: at, ok: false, error: 'end-group without its start' };
      return { fields, pos: p, ok: true, closed: true };
    } else return { fields, pos: at, ok: false, error: `wire type ${wire} does not exist` };
    pos = p;
  }
  return group ? { fields, pos, ok: false, error: 'group not closed' } : { fields, pos, ok: true };
}

/** Valid UTF-8 without control characters other than tab, line feed and carriage return; else null. */
function strictText(buf, start, end) {
  for (let i = start; i < end; i++) { const c = buf[i]; if (c < 0x20 && c !== 9 && c !== 10 && c !== 13) return null; if (c === 0x7f) return null; }
  try { return utf8Strict.decode(buf.subarray(start, end)); } catch { return null; }
}

function packedVarints(buf, start, end) {
  const values = [];
  let pos = start;
  while (pos < end) {
    if (!readVarint(buf, pos, end)) return null;
    values.push(typeof VARINT === 'number' ? VARINT : VARINT.toString());
    pos = VARINT_END;
  }
  // Any bytes whose last byte is below 0x80 parse as varints, so only short encodings count as packed.
  return values.length >= 2 && (end - start) / values.length <= 1.5 ? values : null;
}

/** Decide what a length-delimited field holds. */
function classifyLen(buf, f, depth, ctx) {
  if (f.e === f.s) return { kind: 'empty' };
  const text = strictText(buf, f.s, f.e);
  const scan = scanFields(buf, f.s, f.e, HARD_DEPTH);
  let sub = scan.ok && scan.fields.length ? scan.fields : null;
  // Text and message both fit: a real message nearly always starts with a control-byte tag (fields 1..3).
  if (sub && text !== null && buf[f.s] >= 0x20) sub = null;
  if (sub) {
    if (depth >= ctx.maxDepth) { ctx.depthCapped = true; return { kind: 'bytes', depthCapped: true }; }
    return { kind: 'message', sub };
  }
  if (text !== null) return { kind: 'string', text };
  const packed = packedVarints(buf, f.s, f.e);
  return packed ? { kind: 'packed', packed } : { kind: 'bytes' };
}

const zigzag = v => (typeof v === 'number' && v <= 0x7fffffff ? (v >>> 1) ^ -(v & 1) : safeInt((BigInt(v) >> 1n) ^ -(BigInt(v) & 1n)));
const round = (v, digits) => Number(v.toPrecision(digits));
function floatGuess(buf, at) {
  const raw = buf.readUInt32LE(at), f = buf.readFloatLE(at);
  const a = Math.abs(f);
  return raw > 0xffff && Number.isFinite(f) && a >= 1e-4 && a <= 1e10 ? round(f, 7) : undefined;
}
function doubleGuess(buf, at) {
  const d = buf.readDoubleLE(at), a = Math.abs(d);
  return Number.isFinite(d) && a >= 1e-6 && a <= 1e15 ? d : undefined;
}

/** Group raw fields by number and build the answer tree plus the inferred schema of this message. */
function buildMessage(buf, raw, depth, ctx) {
  const groups = new Map();
  for (const f of raw) { const g = groups.get(f.n); if (g) g.push(f); else groups.set(f.n, [f]); }
  const nodes = [];
  const schema = new Map();
  let shownGroups = 0;
  for (const [number, list] of groups) {
    const wire = list[0].w;
    const mixed = list.some(f => f.w !== wire);
    const entry = { wire, repeated: list.length > 1, kind: null, sub: null, allBool: true, floats: true, mixed };
    schema.set(number, entry);
    const node = { field: number, wire: ['varint', 'fixed64', 'len', 'group', '', 'fixed32'][wire], count: list.length, offset: ctx.base + list[0].at };
    if (mixed) node.note = 'this field number appears with more than one wire type; only the first type is shown';
    const same = list.filter(f => f.w === wire);
    const take = same.slice(0, ctx.limit);
    const one = same.length === 1;
    const put = (key, values) => { node[one ? key : `${key}s`] = one ? values[0] : values; };
    if (wire === 0) {
      for (const f of same) if (f.v !== 0 && f.v !== 1) { entry.allBool = false; break; }
      put('value', take.map(f => (typeof f.v === 'number' ? f.v : f.v.toString())));
      const zz = take.map(f => zigzag(f.v));
      if (one) node.zigzag = zz[0]; else node.zigzag = zz;
      if (same.some(f => typeof f.v !== 'number' && f.v >= 2n ** 63n)) put('signed', take.map(f => safeInt(BigInt.asIntN(64, BigInt(f.v)))));
      node.maybe = entry.allBool ? 'bool' : same.every(f => typeof f.v === 'number' && f.v < 128) ? 'enum or small int' : undefined;
    } else if (wire === 5) {
      put('value', take.map(f => buf.readUInt32LE(f.s)));
      const floats = take.map(f => floatGuess(buf, f.s));
      entry.floats = same.every(f => floatGuess(buf, f.s) !== undefined);
      if (floats.some(v => v !== undefined)) put('float', floats.map(v => v ?? null));
      if (take.some(f => buf.readInt32LE(f.s) < 0)) put('signed', take.map(f => buf.readInt32LE(f.s)));
    } else if (wire === 1) {
      put('value', take.map(f => safeInt(buf.readBigUInt64LE(f.s))));
      const doubles = take.map(f => doubleGuess(buf, f.s));
      entry.floats = same.every(f => doubleGuess(buf, f.s) !== undefined);
      if (doubles.some(v => v !== undefined)) put('double', doubles.map(v => v ?? null));
      if (take.some(f => buf.readBigInt64LE(f.s) < 0n)) put('signed', take.map(f => safeInt(buf.readBigInt64LE(f.s))));
    } else if (wire === 3) {
      node.deprecated = 'group (wire types 3/4)';
      entry.kind = 'group';
      const built = take.map(f => buildChild(buf, f.sub, depth, ctx, entry));
      put('message', built);
    } else {
      const kinds = same.map(f => classifyLen(buf, f, depth, ctx));
      const real = kinds.filter(k => k.kind !== 'empty');
      // One kind for the whole field: all messages, all strings, all packed; anything mixed is bytes.
      const kind = real.length === 0 ? 'empty' : real.every(k => k.kind === real[0].kind) ? real[0].kind : 'bytes';
      entry.kind = kind;
      node.kind = kind;
      if (real.some(k => k.depthCapped)) node.depthCapped = true;
      if (kind === 'message') put('message', take.map((f, i) => (kinds[i].kind === 'message' ? buildChild(buf, kinds[i].sub, depth, ctx, entry) : { fields: [] })));
      else if (kind === 'string') put('value', take.map((f, i) => showText(kinds[i].text ?? '', ctx)));
      else if (kind === 'packed') put('value', take.map((f, i) => ({ varints: (kinds[i].packed ?? []).slice(0, ctx.limit), ...showBytes(buf, f.s, f.e, ctx) })));
      else if (kind === 'empty') { put('value', take.map(() => '')); node.note = 'zero length: an empty string, bytes or message'; }
      else put('value', take.map(f => showBytes(buf, f.s, f.e, ctx)));
    }
    if (same.length > take.length) node.truncated = true;
    ctx.nodes += 1 + take.length;
    if (shownGroups < ctx.limit && ctx.nodes <= ctx.maxNodes) { nodes.push(node); shownGroups++; } else ctx.truncated = true;
  }
  return { nodes, schema };
}

function buildChild(buf, raw, depth, ctx, entry) {
  if (ctx.nodes > ctx.maxNodes) { ctx.truncated = true; return { fields: [], truncated: true }; }
  const built = buildMessage(buf, raw, depth + 1, ctx);
  entry.sub = entry.sub ? mergeSchema(entry.sub, built.schema) : built.schema;
  return { fields: built.nodes };
}

function mergeSchema(a, b) {
  for (const [number, eb] of b) {
    const ea = a.get(number);
    if (!ea) { a.set(number, eb); continue; }
    ea.repeated ||= eb.repeated;
    ea.allBool &&= eb.allBool;
    ea.floats &&= eb.floats;
    if (ea.wire !== eb.wire) ea.mixed = true;
    else if (ea.kind !== eb.kind) { if (ea.kind === 'empty') { ea.kind = eb.kind; ea.sub = eb.sub; } else if (eb.kind !== 'empty') { ea.kind = 'bytes'; ea.sub = null; } }
    else if (ea.sub && eb.sub) mergeSchema(ea.sub, eb.sub);
  }
  return a;
}

/** A draft .proto from one sample. Field names and exact integer types cannot be known. */
function inferProto(schema) {
  const lines = [
    '// INFERRED by re_wire from one sample, without a schema. Field names, exact integer types',
    '// (int32/int64/uint/sint/bool/enum), optional fields that were absent and string-versus-bytes are guesses.',
    'syntax = "proto3";',
    '',
  ];
  const emit = (name, fields, indent) => {
    const pad = '  '.repeat(indent);
    lines.push(`${pad}message ${name} {`);
    for (const [number, e] of [...fields].sort((x, y) => x[0] - y[0])) {
      let type, note = '';
      if (e.wire === 0) { type = e.allBool ? 'bool' : 'int64'; note = e.allBool ? 'varint; only 0/1 seen, may be an integer or enum' : 'varint; may be int32, uint, sint (zigzag) or an enum'; }
      else if (e.wire === 5) { type = e.floats ? 'float' : 'fixed32'; note = e.floats ? 'or fixed32/sfixed32' : 'or sfixed32/float'; }
      else if (e.wire === 1) { type = e.floats ? 'double' : 'fixed64'; note = e.floats ? 'or fixed64/sfixed64' : 'or sfixed64/double'; }
      else if (e.kind === 'message' || e.kind === 'group') {
        type = `Message${number}`;
        if (e.kind === 'group') note = 'encoded as a deprecated group (wire types 3/4)';
        emit(type, e.sub ?? new Map(), indent + 1);
      } else if (e.kind === 'string') type = 'string';
      else if (e.kind === 'packed') { type = 'int64'; note = 'packed varints (guess); may be bytes'; }
      else { type = 'bytes'; if (e.kind === 'empty') note = 'always empty in the sample: string, bytes or a message'; }
      if (e.mixed) note = `${note ? `${note}; ` : ''}seen with more than one wire type`;
      const repeated = e.repeated || e.kind === 'packed' ? 'repeated ' : '';
      lines.push(`${pad}  ${repeated}${type} field_${number} = ${number};${note ? ` // ${note}` : ''}`);
    }
    lines.push(`${pad}}`);
  };
  emit('Unknown', schema, 0);
  return `${lines.join('\n')}\n`;
}

function decodeProtobuf(buf, ctx) {
  const scan = scanFields(buf, 0, buf.length, HARD_DEPTH);
  if (!scan.fields.length) throw new RPError('BAD_FORMAT', `These bytes are not protobuf wire format (${scan.error ?? 'no fields'} at offset ${ctx.base + scan.pos}). Try format "auto", or re_probe on the file.`);
  const built = buildMessage(buf, scan.fields, 1, ctx);
  const warnings = [];
  if (!scan.ok) warnings.push(`protobuf parse stopped at offset ${ctx.base + scan.pos}: ${scan.error}; the fields before it are shown`);
  if (ctx.depthCapped) warnings.push(`nested messages deeper than depth ${ctx.maxDepth} are shown as bytes; raise depth to open them`);
  return { consumed: scan.pos, fieldCount: scan.fields.length, fields: built.nodes, schema: built.schema, strict: scan.ok, warnings };
}

// ================================================================ embedded FileDescriptorProto blobs
// Field tables from google/protobuf/descriptor.proto. kind: s string, v varint, m message, x anything (skipped).
const ONEOF = { 1: ['name', 's'] };
const ENUM_VALUE = { 1: ['name', 's'], 2: ['number', 'v'] };
const ENUM = { 1: ['name', 's'], 2: ['values', 'm*', ENUM_VALUE] };
const FIELD = { 1: ['name', 's'], 2: ['extendee', 's'], 3: ['number', 'v'], 4: ['label', 'v'], 5: ['type', 'v'], 6: ['typeName', 's'], 7: ['defaultValue', 's'], 9: ['oneofIndex', 'v'], 10: ['jsonName', 's'], 17: ['proto3Optional', 'v'] };
const MESSAGE_OPTIONS = { 7: ['mapEntry', 'v'] };
const MESSAGE = { 1: ['name', 's'], 2: ['fields', 'm*', FIELD], 4: ['enums', 'm*', ENUM], 6: ['extensions', 'm*', FIELD], 7: ['options', 'm', MESSAGE_OPTIONS], 8: ['oneofs', 'm*', ONEOF] };
MESSAGE[3] = ['nested', 'm*', MESSAGE];
const METHOD = { 1: ['name', 's'], 2: ['inputType', 's'], 3: ['outputType', 's'], 5: ['clientStreaming', 'v'], 6: ['serverStreaming', 'v'] };
const SERVICE = { 1: ['name', 's'], 2: ['methods', 'm*', METHOD] };
// FileDescriptorProto: name=1, package=2, dependency=3, message_type=4, enum_type=5, service=6, extension=7,
// options=8, source_code_info=9, public_dependency=10, weak_dependency=11, syntax=12, edition=14.
const FILE = { 1: ['name', 's'], 2: ['package', 's'], 3: ['dependencies', 's*'], 4: ['messages', 'm*', MESSAGE], 5: ['enums', 'm*', ENUM], 6: ['services', 'm*', SERVICE], 7: ['extensions', 'm*', FIELD], 8: ['options', 'x'], 9: ['sourceCodeInfo', 'x'], 10: ['publicDependencies', 'p'], 11: ['weakDependencies', 'p'], 12: ['syntax', 's'], 14: ['edition', 'v'] };

/** Strict decode of one descriptor message; null when anything is malformed. Unknown fields must be well-formed. */
function decodeTyped(buf, start, end, table, depthLeft) {
  if (depthLeft <= 0) return null;
  const out = {};
  let pos = start;
  while (pos < end) {
    if (!readVarint(buf, pos, end) || typeof VARINT !== 'number' || VARINT > 0xffffffff) return null;
    const number = Math.floor(VARINT / 8), wire = VARINT & 7;
    pos = VARINT_END;
    if (number < 1) return null;
    const def = table[number];
    if (wire === 0) {
      if (!readVarint(buf, pos, end)) return null;
      if (def) { if (def[1] !== 'v') return null; out[def[0]] = typeof VARINT === 'number' ? VARINT : Number(BigInt.asIntN(32, VARINT)); }
      pos = VARINT_END;
    } else if (wire === 2) {
      if (!readVarint(buf, pos, end) || typeof VARINT !== 'number' || VARINT > end - VARINT_END) return null;
      const s = VARINT_END, e = s + VARINT;
      if (def) {
        const kind = def[1][0];
        if (kind === 'v') return null;
        if (kind === 's') {
          let text;
          try { text = utf8Strict.decode(buf.subarray(s, e)); } catch { return null; }
          if (def[1].length > 1) (out[def[0]] ??= []).push(text); else out[def[0]] = text;
        } else if (kind === 'm') {
          const sub = decodeTyped(buf, s, e, def[2], depthLeft - 1);
          if (!sub) return null;
          if (def[1].length > 1) (out[def[0]] ??= []).push(sub); else out[def[0]] = sub;
        }
      }
      pos = e; // unknown length-delimited fields (options, ranges) are skipped
    } else if (wire === 1) { if (def || pos + 8 > end) return null; pos += 8; }
    else if (wire === 5) { if (def || pos + 4 > end) return null; pos += 4; }
    else return null;
  }
  return out;
}

const NAME_BYTE = c => (c >= 0x30 && c <= 0x39) || (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a) || c === 0x5f || c === 0x2e || c === 0x2f || c === 0x2d || c === 0x2b;

/**
 * Parse a FileDescriptorProto that starts at `start` (its field 1 name). The blob has no length of its own, so
 * fields are taken while they are known, well-formed and in ascending field-number order (how protoc writes them).
 */
function readFileDescriptor(buf, start) {
  const file = {};
  let pos = start, last = 0, cutByWindow = false;
  while (pos < buf.length) {
    if (!readVarint(buf, pos, buf.length) || typeof VARINT !== 'number') break;
    const number = Math.floor(VARINT / 8), wire = VARINT & 7;
    const def = FILE[number];
    if (!def || number < last || (number === 1 && last >= 1)) break;
    let p = VARINT_END;
    const kind = def[1][0];
    if (wire === 0) {
      if (kind !== 'v' && kind !== 'p') break;
      if (!readVarint(buf, p, buf.length)) break;
      if (kind === 'v') file[def[0]] = Number(VARINT);
      p = VARINT_END;
    } else if (wire === 2) {
      if (kind === 'v') break;
      if (!readVarint(buf, p, buf.length) || typeof VARINT !== 'number') break;
      const s = VARINT_END, e = s + VARINT;
      if (e > buf.length) { cutByWindow = true; break; }
      if (kind === 's') {
        let text;
        try { text = utf8Strict.decode(buf.subarray(s, e)); } catch { break; }
        if (/[\u0000-\u001f]/.test(text)) break;
        if (def[1].length > 1) (file[def[0]] ??= []).push(text); else file[def[0]] = text;
      } else if (kind === 'm') {
        const sub = decodeTyped(buf, s, e, def[2], 64);
        if (!sub) break;
        (file[def[0]] ??= []).push(sub);
      } else if (kind === 'x' && !scanFields(buf, s, e, 32).ok) break; // options and source info are messages; 'p' is packed ints
      p = e;
    } else break;
    last = number;
    pos = p;
  }
  return { file, end: pos, cutByWindow, fieldsSeen: last };
}

const SCALAR = [null, 'double', 'float', 'int64', 'uint64', 'int32', 'fixed64', 'fixed32', 'bool', 'string', 'group', 'message', 'bytes', 'uint32', 'enum', 'sfixed32', 'sfixed64', 'sint32', 'sint64'];
const LABEL = [null, 'optional', 'required', 'repeated'];
const ident = s => String(s ?? '').replace(/[\u0000-\u001f\u007f]/g, '_').slice(0, 200);

/** A .proto string literal: quotes, backslashes and control characters escaped the way protoc reads them. */
const protoString = text => `"${String(text).replace(/[\\"\u0000-\u001f\u007f]/g, c => (c === '\\' || c === '"' ? `\\${c}` : `\\${c.charCodeAt(0).toString(8).padStart(3, '0')}`))}"`;
/** default_value as source: bytes defaults are stored C-escaped already (emit them as they are), string defaults raw. */
function defaultLiteral(f) {
  const v = String(f.defaultValue);
  if (f.type === 12) return /^(?:[^"\\\u0000-\u001f\u007f]|\\.)*$/.test(v) ? `"${v}"` : protoString(v);
  if (f.type === 9) return protoString(v);
  return ident(v);
}

/** Readable .proto source for one recovered file descriptor. */
function renderProto(file) {
  const proto3 = file.syntax === 'proto3', editions = file.syntax === 'editions';
  const lines = [`// Recovered by re_wire from an embedded FileDescriptorProto: ${ident(file.name)}`, '// Comments, option statements, reserved ranges and extension ranges are not reproduced.'];
  if (file.edition !== undefined && file.syntax === 'editions') lines.push(file.edition === 1000 ? 'edition = "2023";' : `// edition enum value ${file.edition}`);
  else lines.push(`syntax = "${proto3 ? 'proto3' : 'proto2'}";`);
  lines.push('');
  if (file.package) lines.push(`package ${ident(file.package)};`, '');
  for (const dep of file.dependencies ?? []) lines.push(`import ${JSON.stringify(ident(dep))};`);
  if (file.dependencies?.length) lines.push('');

  const typeOf = f => (f.typeName ? ident(f.typeName) : SCALAR[f.type] ?? `/* type ${f.type} */ bytes`);
  const fieldLine = (f, pad, parent, inOneof) => {
    const entry = f.type === 11 && f.label === 3 && parent ? (parent.nested ?? []).find(n => n.options?.mapEntry && f.typeName?.endsWith(`.${n.name}`)) : null;
    if (entry) {
      const key = (entry.fields ?? []).find(x => x.number === 1), value = (entry.fields ?? []).find(x => x.number === 2);
      if (key && value) return `${pad}map<${typeOf(key)}, ${typeOf(value)}> ${ident(f.name)} = ${f.number};`;
    }
    let label = '';
    const options = [];
    if (!inOneof) {
      if (f.label === 3) label = 'repeated ';
      else if (proto3) label = f.proto3Optional ? 'optional ' : '';
      else if (editions) { if (f.label === 2) options.push('features.field_presence = LEGACY_REQUIRED'); } // editions have no optional/required labels: presence is a feature
      else label = `${LABEL[f.label] ?? 'optional'} `;
    }
    if (f.defaultValue !== undefined && !proto3) options.unshift(`default = ${defaultLiteral(f)}`);
    return `${pad}${label}${typeOf(f)} ${ident(f.name)} = ${f.number}${options.length ? ` [${options.join(', ')}]` : ''};${f.type === 10 ? ' // group' : ''}`;
  };
  const emitEnum = (e, pad) => {
    lines.push(`${pad}enum ${ident(e.name)} {`);
    for (const v of e.values ?? []) lines.push(`${pad}  ${ident(v.name)} = ${v.number ?? 0};`);
    lines.push(`${pad}}`);
  };
  const emitExtensions = (list, pad) => {
    const byTarget = new Map();
    for (const f of list ?? []) { const g = byTarget.get(f.extendee) ?? []; g.push(f); byTarget.set(f.extendee, g); }
    for (const [target, fields] of byTarget) {
      lines.push(`${pad}extend ${ident(target)} {`);
      for (const f of fields) lines.push(fieldLine(f, `${pad}  `, null, false));
      lines.push(`${pad}}`);
    }
  };
  const emitMessage = (m, pad, depth) => {
    lines.push(`${pad}message ${ident(m.name)} {`);
    if (depth > 64) { lines.push(`${pad}  // nested too deep to show`, `${pad}}`); return; }
    for (const n of m.nested ?? []) if (!n.options?.mapEntry) emitMessage(n, `${pad}  `, depth + 1);
    for (const e of m.enums ?? []) emitEnum(e, `${pad}  `);
    const done = new Set();
    for (const f of m.fields ?? []) {
      const inOneof = f.oneofIndex !== undefined && !f.proto3Optional && m.oneofs?.[f.oneofIndex];
      if (!inOneof) { lines.push(fieldLine(f, `${pad}  `, m, false)); continue; }
      if (done.has(f.oneofIndex)) continue;
      done.add(f.oneofIndex);
      lines.push(`${pad}  oneof ${ident(m.oneofs[f.oneofIndex].name)} {`);
      for (const g of m.fields) if (g.oneofIndex === f.oneofIndex && !g.proto3Optional) lines.push(fieldLine(g, `${pad}    `, m, true));
      lines.push(`${pad}  }`);
    }
    emitExtensions(m.extensions, `${pad}  `);
    lines.push(`${pad}}`);
  };
  for (const m of file.messages ?? []) { emitMessage(m, '', 0); lines.push(''); }
  for (const e of file.enums ?? []) { emitEnum(e, ''); lines.push(''); }
  emitExtensions(file.extensions, '');
  for (const s of file.services ?? []) {
    lines.push(`service ${ident(s.name)} {`);
    for (const m of s.methods ?? []) lines.push(`  rpc ${ident(m.name)} (${m.clientStreaming ? 'stream ' : ''}${ident(m.inputType)}) returns (${m.serverStreaming ? 'stream ' : ''}${ident(m.outputType)});`);
    lines.push('}', '');
  }
  return `${lines.join('\n').replace(/\n+$/, '')}\n`;
}

const countMessages = list => (list ?? []).reduce((n, m) => n + (m.options?.mapEntry ? 0 : 1) + countMessages(m.nested), 0);
const countEnums = (file) => (file.enums?.length ?? 0) + (function walk(list) { return (list ?? []).reduce((n, m) => n + (m.enums?.length ?? 0) + walk(m.nested), 0); })(file.messages);

/**
 * Scan [from, to) of a source for descriptor blobs. `read(pos, length)` returns the bytes there.
 * A candidate is tag 0x0A (field 1, length-delimited), a length, and a path that ends in ".proto".
 */
async function scanDescriptors(read, from, to, root) {
  const CHUNK = 8 * MiB, BACK = 300; // a name is at most 255 bytes plus tag and length
  const needle = Buffer.from('.proto');
  const found = [], skipped = [], seenHash = new Map(), usedPaths = new Set();
  let consumed = 0, lastEnd = from, duplicates = 0, candidates = 0, reread = 0;
  for (let pos = from; pos < to; pos += CHUNK) {
    const chunkStart = Math.max(from, pos - BACK);
    const chunk = await read(chunkStart, Math.min(to, pos + CHUNK + needle.length) - chunkStart);
    for (let hit = chunk.indexOf(needle, pos - chunkStart); hit !== -1 && chunkStart + hit < pos + CHUNK; hit = chunk.indexOf(needle, hit + 1)) {
      const nameEnd = hit + needle.length;
      let nameStart = nameEnd;
      while (nameStart > 0 && nameEnd - nameStart < 255 && NAME_BYTE(chunk[nameStart - 1])) nameStart--;
      // The length byte itself can look like a name byte, so try every start that the length prefix agrees with.
      let blobAt = -1;
      for (let s = nameStart; s <= hit - 1; s++) {
        const len = nameEnd - s;
        if (len < 128 ? (s >= 2 && chunk[s - 1] === len && chunk[s - 2] === 0x0a) : (s >= 3 && chunk[s - 2] === ((len & 0x7f) | 0x80) && chunk[s - 1] === (len >> 7) && chunk[s - 3] === 0x0a)) { blobAt = s - (len < 128 ? 2 : 3); break; }
      }
      if (blobAt < 0) continue;
      const absolute = chunkStart + blobAt;
      if (absolute < lastEnd) continue; // inside a blob that was already recovered
      if (++candidates > MAX_CANDIDATES || reread > MAX_REREAD) return { all: found, skipped, consumed, duplicates, candidates: candidates - 1, stopped: `stopped after ${candidates - 1} ".proto" candidates and ${Math.round(reread / MiB)} MiB re-read; narrow offset/length to scan the rest` };
      // Parse from the chunk already in memory; read a larger window only when the descriptor runs past it.
      let window = chunk.subarray(blobAt);
      let parsed = readFileDescriptor(window, 0);
      if (parsed.cutByWindow && to - absolute > window.length) {
        window = await read(absolute, Math.min(to - absolute, MAX_WINDOW));
        reread += window.length;
        parsed = readFileDescriptor(window, 0);
      }
      const file = parsed.file;
      // A lone "x.proto" string is not a descriptor: something else from the file must follow it.
      if (!file.name?.endsWith('.proto') || parsed.fieldsSeen < 2) continue;
      const blob = window.subarray(0, parsed.end);
      lastEnd = absolute + parsed.end;
      consumed += parsed.end;
      const hash = sha256(blob);
      if (seenHash.has(hash)) { duplicates++; continue; }
      seenHash.set(hash, true);
      const item = {
        name: ident(file.name), offset: absolute, size: parsed.end, package: file.package ? ident(file.package) : undefined, syntax: file.syntax || 'proto2',
        messages: countMessages(file.messages), enums: countEnums(file), services: file.services?.length ?? 0, dependencies: file.dependencies?.length ?? 0,
        incomplete: parsed.cutByWindow || undefined,
      };
      try {
        let rel = file.name;
        for (let n = 2; usedPaths.has(rel.toLowerCase()); n++) rel = file.name.replace(/\.proto$/, `.${n}.proto`);
        const dest = safeJoin(root, rel);
        usedPaths.add(rel.toLowerCase());
        await fs.mkdir(path.dirname(dest), { recursive: true });
        await fs.writeFile(dest, renderProto(file));
        item.path = dest;
        found.push(item);
      } catch (e) {
        if (e?.code !== 'UNSAFE_PATH') throw e;
        skipped.push({ name: ident(file.name), offset: absolute, reason: 'unsafe path in the descriptor name; not written' });
      }
      if (found.length + skipped.length >= 20000) return { all: found, skipped, consumed, duplicates, candidates, stopped: 'stopped after 20000 descriptors' };
    }
  }
  return { all: found, skipped, consumed, duplicates, candidates };
}

// ================================================================ MessagePack
function need(buf, pos, n, end) { if (n < 0 || pos + n > end) throw new WireError(`${n} bytes wanted, ${Math.max(0, end - pos)} left`, pos); }
/** Keep a container small: `limit` items shown, the rest parsed but dropped. */
function keep(ctx, index) { return index < ctx.limit && ctx.nodes < ctx.maxNodes; }
const keyText = key => (typeof key === 'string' ? key : JSON.stringify(key) ?? String(key));

/** One MessagePack value at pos. Returns [value, nextPos]. */
function msgpack(buf, pos, end, ctx, depth) {
  if (depth > HARD_DEPTH) throw new WireError('nesting deeper than 200 levels', pos);
  need(buf, pos, 1, end);
  const at = pos, b = buf[pos++];
  ctx.nodes++;
  const str = n => { need(buf, pos, n, end); const v = showText(utf8Loose.decode(buf.subarray(pos, pos + n)), ctx); return [v, pos + n]; };
  const bin = n => { need(buf, pos, n, end); return [showBytes(buf, pos, pos + n, ctx), pos + n]; };
  const array = n => {
    if (n > end - pos) throw new WireError(`array of ${n} items does not fit the data left`, at);
    const out = [];
    for (let i = 0; i < n; i++) { const [v, p] = msgpack(buf, pos, end, ctx, depth + 1); pos = p; if (keep(ctx, i)) out.push(v); }
    if (n > out.length) { out.push({ '…': `${n - out.length} more items` }); ctx.truncated = true; }
    return [depth > ctx.maxDepth ? capped(ctx, 'array', n) : out, pos];
  };
  const map = n => {
    if (n * 2 > end - pos) throw new WireError(`map of ${n} pairs does not fit the data left`, at);
    const out = {};
    let shown = 0;
    for (let i = 0; i < n; i++) {
      const [k, p1] = msgpack(buf, pos, end, ctx, depth + 1);
      const [v, p2] = msgpack(buf, p1, end, ctx, depth + 1);
      pos = p2;
      if (keep(ctx, i)) { setKey(out, keyText(k), v); shown++; }
    }
    if (n > shown) { out['…'] = `${n - shown} more keys`; ctx.truncated = true; }
    return [depth > ctx.maxDepth ? capped(ctx, 'map', n) : out, pos];
  };
  const ext = n => {
    need(buf, pos, 1 + n, end);
    const type = buf.readInt8(pos);
    const s = pos + 1;
    const out = { ext: type, ...showBytes(buf, s, s + n, ctx) };
    // ext type -1 is the timestamp: 4 bytes seconds; 8 bytes nanoseconds(30 bits)+seconds(34 bits); 12 bytes ns + int64 s
    if (type === -1 && (n === 4 || n === 8 || n === 12)) {
      let seconds, nanos = 0;
      if (n === 4) seconds = BigInt(buf.readUInt32BE(s));
      else if (n === 8) { const v = buf.readBigUInt64BE(s); nanos = Number(v >> 34n); seconds = v & 0x3ffffffffn; }
      else { nanos = buf.readUInt32BE(s); seconds = buf.readBigInt64BE(s + 4); }
      out.timestamp = { seconds: safeInt(seconds), nanoseconds: nanos };
    }
    return [out, s + n];
  };
  if (b <= 0x7f) return [b, pos];                         // positive fixint
  if (b >= 0xe0) return [b - 256, pos];                   // negative fixint
  if (b <= 0x8f) return map(b & 0x0f);                    // fixmap
  if (b <= 0x9f) return array(b & 0x0f);                  // fixarray
  if (b <= 0xbf) return str(b & 0x1f);                    // fixstr
  switch (b) {
    case 0xc0: return [null, pos];
    case 0xc2: return [false, pos];
    case 0xc3: return [true, pos];
    case 0xc4: need(buf, pos, 1, end); pos += 1; return bin(buf[pos - 1]);
    case 0xc5: need(buf, pos, 2, end); pos += 2; return bin(buf.readUInt16BE(pos - 2));
    case 0xc6: need(buf, pos, 4, end); pos += 4; return bin(buf.readUInt32BE(pos - 4));
    case 0xc7: need(buf, pos, 1, end); pos += 1; return ext(buf[pos - 1]);
    case 0xc8: need(buf, pos, 2, end); pos += 2; return ext(buf.readUInt16BE(pos - 2));
    case 0xc9: need(buf, pos, 4, end); pos += 4; return ext(buf.readUInt32BE(pos - 4));
    case 0xca: need(buf, pos, 4, end); return [jsonNumber(buf.readFloatBE(pos)), pos + 4];
    case 0xcb: need(buf, pos, 8, end); return [jsonNumber(buf.readDoubleBE(pos)), pos + 8];
    case 0xcc: need(buf, pos, 1, end); return [buf[pos], pos + 1];
    case 0xcd: need(buf, pos, 2, end); return [buf.readUInt16BE(pos), pos + 2];
    case 0xce: need(buf, pos, 4, end); return [buf.readUInt32BE(pos), pos + 4];
    case 0xcf: need(buf, pos, 8, end); return [safeInt(buf.readBigUInt64BE(pos)), pos + 8];
    case 0xd0: need(buf, pos, 1, end); return [buf.readInt8(pos), pos + 1];
    case 0xd1: need(buf, pos, 2, end); return [buf.readInt16BE(pos), pos + 2];
    case 0xd2: need(buf, pos, 4, end); return [buf.readInt32BE(pos), pos + 4];
    case 0xd3: need(buf, pos, 8, end); return [safeInt(buf.readBigInt64BE(pos)), pos + 8];
    case 0xd4: return ext(1);
    case 0xd5: return ext(2);
    case 0xd6: return ext(4);
    case 0xd7: return ext(8);
    case 0xd8: return ext(16);
    case 0xd9: need(buf, pos, 1, end); pos += 1; return str(buf[pos - 1]);
    case 0xda: need(buf, pos, 2, end); pos += 2; return str(buf.readUInt16BE(pos - 2));
    case 0xdb: need(buf, pos, 4, end); pos += 4; return str(buf.readUInt32BE(pos - 4));
    case 0xdc: need(buf, pos, 2, end); pos += 2; return array(buf.readUInt16BE(pos - 2));
    case 0xdd: need(buf, pos, 4, end); pos += 4; return array(buf.readUInt32BE(pos - 4));
    case 0xde: need(buf, pos, 2, end); pos += 2; return map(buf.readUInt16BE(pos - 2));
    case 0xdf: need(buf, pos, 4, end); pos += 4; return map(buf.readUInt32BE(pos - 4));
    default: throw new WireError('byte 0xC1 is never used in MessagePack', at);
  }
}
const jsonNumber = v => (Number.isFinite(v) ? v : String(v)); // NaN and Infinity are not JSON
function capped(ctx, what, n) { ctx.depthCapped = true; return { depthCapped: true, [what]: n }; }

// ================================================================ CBOR (RFC 8949)
const CBOR_TAGS = { 0: 'date/time string', 1: 'epoch time', 2: 'positive bignum', 3: 'negative bignum', 24: 'embedded CBOR', 32: 'URI', 55799: 'self-described CBOR' };
/** Half-precision float: 1 sign bit, 5 exponent bits, 10 fraction bits. */
function halfFloat(h) {
  const exp = (h >> 10) & 0x1f, frac = h & 0x3ff;
  const v = exp === 0 ? frac * 2 ** -24 : exp === 31 ? (frac ? NaN : Infinity) : (frac + 1024) * 2 ** (exp - 25);
  return h & 0x8000 ? -v : v;
}

/** One CBOR data item at pos. Returns [value, nextPos]. `isContainer` is recorded on ctx.lastMajor for scoring. */
function cbor(buf, pos, end, ctx, depth) {
  if (depth > HARD_DEPTH) throw new WireError('nesting deeper than 200 levels', pos);
  need(buf, pos, 1, end);
  const at = pos, initial = buf[pos++];
  const major = initial >> 5, info = initial & 0x1f;
  ctx.nodes++;
  // Additional information: 0..23 the value itself, 24/25/26/27 a 1/2/4/8-byte argument, 28..30 reserved, 31 indefinite.
  let arg = info, big = null, indefinite = false;
  if (info === 24) { need(buf, pos, 1, end); arg = buf[pos]; pos += 1; }
  else if (info === 25) { need(buf, pos, 2, end); arg = buf.readUInt16BE(pos); pos += 2; }
  else if (info === 26) { need(buf, pos, 4, end); arg = buf.readUInt32BE(pos); pos += 4; }
  else if (info === 27) { need(buf, pos, 8, end); big = buf.readBigUInt64BE(pos); arg = Number(big); pos += 8; }
  else if (info === 31) { if (major === 0 || major === 1 || major === 6) throw new WireError('indefinite length is not allowed for this major type', at); indefinite = true; }
  else if (info > 27) throw new WireError(`reserved additional information ${info}`, at);
  const isBreak = () => { need(buf, pos, 1, end); return buf[pos] === 0xff; };
  switch (major) {
    case 0: return [big === null ? arg : safeInt(big), pos];
    case 1: return [big === null ? -1 - arg : safeInt(-1n - big), pos];
    case 2: case 3: {
      let chunks, total = 0;
      if (!indefinite) { need(buf, pos, arg, end); chunks = [buf.subarray(pos, pos + arg)]; total = arg; pos += arg; }
      else {
        // indefinite string: definite-length chunks of the same major type, closed by the 0xFF break
        chunks = [];
        while (!isBreak()) {
          const head = buf[pos];
          if (head >> 5 !== major || (head & 0x1f) === 31) throw new WireError('indefinite string holds a chunk of another type', pos);
          const saved = ctx.nodes;
          const before = pos;
          const [, next] = cbor(buf, pos, end, { ...ctx, limit: 0 }, depth + 1);
          ctx.nodes = saved + 1;
          const headLen = [1, 2, 3, 5, 9][Math.max(0, (head & 0x1f) - 23)];
          if (total < MiB) chunks.push(buf.subarray(before + headLen, next));
          total += next - before - headLen;
          pos = next;
        }
        pos++;
      }
      const joined = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks);
      if (major === 3) return [showText(utf8Loose.decode(joined), ctx), pos];
      const out = showBytes(joined, 0, joined.length, ctx);
      out.bytes = total;
      ctx.lastBytes = joined;
      return [out, pos];
    }
    case 4: {
      if (!indefinite && arg > end - pos) throw new WireError(`array of ${arg} items does not fit the data left`, at);
      const out = [];
      let count = 0;
      for (; indefinite ? !isBreak() : count < arg; count++) { const [v, p] = cbor(buf, pos, end, ctx, depth + 1); pos = p; if (keep(ctx, count)) out.push(v); }
      if (indefinite) pos++;
      if (count > out.length) { out.push({ '…': `${count - out.length} more items` }); ctx.truncated = true; }
      return [depth > ctx.maxDepth ? capped(ctx, 'array', count) : out, pos];
    }
    case 5: {
      if (!indefinite && arg * 2 > end - pos) throw new WireError(`map of ${arg} pairs does not fit the data left`, at);
      const out = {};
      let count = 0, shown = 0;
      for (; indefinite ? !isBreak() : count < arg; count++) {
        const [k, p1] = cbor(buf, pos, end, ctx, depth + 1);
        const [v, p2] = cbor(buf, p1, end, ctx, depth + 1);
        pos = p2;
        if (keep(ctx, count)) { setKey(out, keyText(k), v); shown++; }
      }
      if (indefinite) pos++;
      if (count > shown) { out['…'] = `${count - shown} more keys`; ctx.truncated = true; }
      return [depth > ctx.maxDepth ? capped(ctx, 'map', count) : out, pos];
    }
    case 6: {
      const tag = big === null ? arg : safeInt(big);
      ctx.lastBytes = null;
      const headByte = pos < end ? buf[pos] : 0;
      const [value, next] = cbor(buf, pos, end, ctx, depth + 1);
      const out = { tag, tagName: CBOR_TAGS[tag], value };
      // Tags 2 and 3: a byte string holding an unsigned big-endian integer n; tag 3 means -1 - n.
      if ((tag === 2 || tag === 3) && headByte >> 5 === 2 && ctx.lastBytes && ctx.lastBytes.length <= 4096) {
        const n = ctx.lastBytes.length ? BigInt(`0x${ctx.lastBytes.toString('hex')}`) : 0n;
        out.bignum = (tag === 2 ? n : -1n - n).toString();
      }
      return [out, next];
    }
    default: {
      if (indefinite) throw new WireError('break code outside an indefinite-length item', at);
      if (info === 20) return [false, pos];
      if (info === 21) return [true, pos];
      if (info === 22) return [null, pos];
      if (info === 23) return [{ undefined: true }, pos];
      if (info === 25) return [jsonNumber(halfFloat(arg)), pos];
      if (info === 26) return [jsonNumber(buf.readFloatBE(pos - 4)), pos];
      if (info === 27) return [jsonNumber(buf.readDoubleBE(pos - 8)), pos];
      if (info === 24 && arg < 32) throw new WireError('two-byte simple value below 32 is not well-formed', at);
      return [{ simple: arg }, pos];
    }
  }
}

// ================================================================ BSON
/** One BSON document at pos: int32 total size, elements (type byte, cstring name, value), a 0x00 terminator. */
function bson(buf, pos, end, ctx, depth, asArray = false) {
  if (depth > HARD_DEPTH) throw new WireError('nesting deeper than 200 levels', pos);
  need(buf, pos, 5, end);
  const size = buf.readInt32LE(pos);
  if (size < 5 || size > end - pos) throw new WireError(`document size ${size} does not fit the ${end - pos} bytes left`, pos);
  const docEnd = pos + size - 1;
  if (buf[docEnd] !== 0) throw new WireError('document does not end with 0x00', docEnd);
  const out = asArray ? [] : {};
  let p = pos + 4, count = 0, shown = 0;
  const cstring = () => { const z = buf.indexOf(0, p); if (z < 0 || z >= docEnd) throw new WireError('unterminated name', p); const s = utf8Loose.decode(buf.subarray(p, z)); p = z + 1; return s; };
  const string = () => {
    // string: int32 byte length including the trailing NUL, the bytes, the NUL
    need(buf, p, 4, docEnd);
    const n = buf.readInt32LE(p);
    if (n < 1 || p + 4 + n > docEnd || buf[p + 4 + n - 1] !== 0) throw new WireError('bad string length', p);
    const s = utf8Loose.decode(buf.subarray(p + 4, p + 4 + n - 1));
    p += 4 + n;
    return s;
  };
  while (p < docEnd) {
    const typeAt = p;
    const type = buf[p++];
    const name = cstring();
    ctx.nodes++;
    let value;
    switch (type) {
      case 0x01: need(buf, p, 8, docEnd); value = jsonNumber(buf.readDoubleLE(p)); p += 8; break;
      case 0x02: value = showText(string(), ctx); break;
      case 0x03: case 0x04: {
        need(buf, p, 4, docEnd);
        const inner = buf.readInt32LE(p);
        if (inner < 5 || p + inner > docEnd) throw new WireError('embedded document does not fit its parent', p);
        const [v] = bson(buf, p, p + inner, ctx, depth + 1, type === 0x04);
        value = v;
        p += inner;
        break;
      }
      case 0x05: {
        need(buf, p, 5, docEnd);
        const n = buf.readInt32LE(p), subtype = buf[p + 4];
        if (n < 0 || p + 5 + n > docEnd) throw new WireError('bad binary length', p);
        value = { ...showBytes(buf, p + 5, p + 5 + n, ctx), subtype };
        p += 5 + n;
        break;
      }
      case 0x06: value = { $undefined: true }; break;
      case 0x07: need(buf, p, 12, docEnd); value = { $oid: buf.toString('hex', p, p + 12) }; p += 12; break;
      case 0x08: need(buf, p, 1, docEnd); value = buf[p] !== 0; p += 1; break;
      case 0x09: {
        need(buf, p, 8, docEnd);
        const ms = buf.readBigInt64LE(p);
        const date = new Date(Number(ms));
        value = { $date: Number.isNaN(date.getTime()) ? ms.toString() : date.toISOString() };
        p += 8;
        break;
      }
      case 0x0a: value = null; break;
      case 0x0b: { const pattern = cstring(); value = { $regex: showText(pattern, ctx), $options: showText(cstring(), ctx) }; break; }
      case 0x0c: { const ns = string(); need(buf, p, 12, docEnd); value = { $dbPointer: { ns: showText(ns, ctx), $oid: buf.toString('hex', p, p + 12) } }; p += 12; break; }
      case 0x0d: value = { $code: showText(string(), ctx) }; break;
      case 0x0e: value = { $symbol: showText(string(), ctx) }; break;
      case 0x0f: {
        // code with scope: int32 total, string code, document scope
        need(buf, p, 4, docEnd);
        const total = buf.readInt32LE(p), start = p;
        if (total < 14 || start + total > docEnd) throw new WireError('bad code-with-scope length', p);
        p += 4;
        const code = string();
        const [scope, next] = bson(buf, p, start + total, ctx, depth + 1);
        if (next !== start + total) throw new WireError('code-with-scope length does not match its parts', start);
        value = { $code: showText(code, ctx), $scope: scope };
        p = next;
        break;
      }
      case 0x10: need(buf, p, 4, docEnd); value = buf.readInt32LE(p); p += 4; break;
      case 0x11: need(buf, p, 8, docEnd); value = { $timestamp: { t: buf.readUInt32LE(p + 4), i: buf.readUInt32LE(p) } }; p += 8; break;
      case 0x12: need(buf, p, 8, docEnd); value = safeInt(buf.readBigInt64LE(p)); p += 8; break;
      case 0x13: need(buf, p, 16, docEnd); value = { $decimal128Hex: buf.toString('hex', p, p + 16) }; p += 16; break;
      case 0xff: value = { $minKey: 1 }; break;
      case 0x7f: value = { $maxKey: 1 }; break;
      default: throw new WireError(`unknown BSON element type 0x${type.toString(16)}`, typeAt);
    }
    if (keep(ctx, count)) { if (asArray) out.push(value); else setKey(out, showText(name, ctx), value); shown++; }
    count++;
  }
  if (p !== docEnd) throw new WireError('elements run past the end of their document', p);
  if (count > shown) { if (asArray) out.push({ '…': `${count - shown} more items` }); else out['…'] = `${count - shown} more keys`; ctx.truncated = true; }
  return [depth > ctx.maxDepth ? capped(ctx, asArray ? 'array' : 'document', count) : out, pos + size];
}

// ================================================================ decoding a stream of values, and auto
/** Does the value that starts with this byte hold other values (map, array, document, tag)? */
function isContainer(format, lead) {
  if (format === 'msgpack') return (lead >= 0x80 && lead <= 0x9f) || (lead >= 0xdc && lead <= 0xdf);
  if (format === 'cbor') return lead >> 5 >= 4 && lead >> 5 <= 6;
  return true;
}

/** Decode back-to-back values (MessagePack/CBOR streams, concatenated BSON documents) until the end or an error. */
function decodeStream(format, buf, ctx) {
  const one = format === 'msgpack' ? msgpack : format === 'cbor' ? cbor : bson;
  const values = [];
  let pos = 0, count = 0, error = null, containers = 0;
  while (pos < buf.length && count < 1_000_000) {
    try {
      const [value, next] = one(buf, pos, buf.length, ctx, 1);
      if (count < ctx.limit && ctx.nodes <= ctx.maxNodes) values.push(value); else ctx.truncated = true;
      if (isContainer(format, buf[pos])) containers++;
      count++;
      pos = next;
    } catch (e) {
      if (!(e instanceof WireError)) throw e;
      error = { message: e.message.replace(/ at offset \d+$/, ''), offset: e.offset };
      break;
    }
  }
  return { values, count, consumed: pos, containers, error };
}

function newContext({ depth, limit, base, full }) {
  return { maxDepth: depth, limit: full ? 1_000_000 : limit, maxNodes: full ? 2_000_000 : 20000, nodes: 0, base, textCap: full ? 100000 : TEXT_CAP, hexCap: full ? 65536 : 32, truncated: false, depthCapped: false };
}

/** Score every format by how strictly the bytes fit it. */
function rank(buf, opts) {
  const out = [];
  const size = buf.length;
  {
    const scan = scanFields(buf, 0, size, HARD_DEPTH);
    const maxField = scan.fields.reduce((m, f) => Math.max(m, f.n), 0);
    let score, reason;
    if (scan.ok && scan.fields.length) {
      score = 70; reason = `every byte parses as ${scan.fields.length} protobuf field(s)`;
      if (maxField > 100000) { score -= 40; reason += `, but field number ${maxField} is implausibly high`; }
      else if (scan.fields.length >= 3 && maxField <= 1000) { score += 10; reason += ' with small field numbers'; }
      if (size <= 2) { score = Math.min(score, 30); reason += '; too short to tell'; }
      if (strictText(buf, 0, size) !== null && buf[0] >= 0x20) { score = Math.min(score, 20); reason += '; the bytes are also plain text'; }
    } else { score = scan.fields.length >= 3 ? Math.round(25 * scan.pos / size) : 0; reason = `protobuf parse fails at offset ${opts.base + scan.pos} (${scan.error})`; }
    out.push({ format: 'protobuf', score, ok: scan.ok && scan.fields.length > 0, reason });
  }
  for (const format of ['msgpack', 'cbor', 'bson']) {
    const s = decodeStream(format, buf, newContext({ ...opts, limit: 1 }));
    const all = s.consumed === size && !s.error;
    let score = 0, reason;
    if (format === 'bson') {
      if (all && s.count === 1) { score = 98; reason = 'one BSON document whose size field matches the data exactly'; }
      else if (all) { score = 95; reason = `${s.count} BSON documents back to back fill the data exactly`; }
      else if (s.count) { score = 60; reason = `${s.count} valid BSON document(s), then ${size - s.consumed} bytes that are not`; }
      else reason = `not BSON: ${s.error?.message}`;
    } else {
      const label = format === 'msgpack' ? 'MessagePack' : 'CBOR';
      const selfDescribed = format === 'cbor' && size >= 3 && buf[0] === 0xd9 && buf[1] === 0xd9 && buf[2] === 0xf7; // tag 55799
      if (all && s.count === 1 && s.containers) { score = selfDescribed ? 96 : format === 'msgpack' ? 80 : 78; reason = `one ${label} ${selfDescribed ? 'self-described item' : 'map/array'} fills the data exactly`; }
      else if (all && s.containers) { score = 55; reason = `${s.count} ${label} values back to back fill the data`; }
      else if (all) { score = 10; reason = `parses only as ${s.count} bare ${label} scalar(s), which nearly any bytes do`; }
      else if (s.count && s.containers) { score = Math.round(30 * s.consumed / size); reason = `${label} parse stops at offset ${opts.base + s.consumed}: ${s.error?.message}`; }
      else reason = `not ${label}: ${s.error?.message ?? 'no container value'} at offset ${opts.base + (s.error?.offset ?? 0)}`;
    }
    out.push({ format, score, ok: all && s.count > 0, reason });
  }
  return out.sort((a, b) => b.score - a.score);
}

// ================================================================ the tool
function intArg(value, name, fallback, min, max) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isInteger(n) || n < min) throw new RPError('INVALID_ARGUMENT', `${name} must be a whole number of at least ${min}.`);
  return Math.min(n, max);
}

function inlineBytes(hex, base64) {
  if (hex !== undefined) {
    const clean = String(hex).replace(/0x/gi, '').replace(/[\s,:_-]/g, '');
    if (!/^[0-9a-fA-F]*$/.test(clean) || clean.length % 2) throw new RPError('INVALID_ARGUMENT', 'hex must be an even number of hex digits (spaces, colons and 0x prefixes are fine).');
    return Buffer.from(clean, 'hex');
  }
  const clean = String(base64).replace(/\s/g, '').replace(/-/g, '+').replace(/_/g, '/');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(clean)) throw new RPError('INVALID_ARGUMENT', 'base64 holds characters that are not base64.');
  return Buffer.from(clean, 'base64');
}

function decodeAs(format, buf, opts, full = false) {
  const ctx = newContext({ ...opts, full });
  if (format === 'protobuf') {
    const d = decodeProtobuf(buf, ctx);
    const proto = inferProto(d.schema);
    return { consumed: d.consumed, fieldCount: d.fieldCount, fields: d.fields, truncated: ctx.truncated || undefined, proto, warnings: d.warnings };
  }
  const s = decodeStream(format, buf, ctx);
  if (!s.count) throw new RPError('BAD_FORMAT', `These bytes are not ${format} (${s.error?.message ?? 'no value'} at offset ${opts.base + (s.error?.offset ?? 0)}). Try format "auto", or re_probe on the file.`);
  const warnings = [];
  if (s.error) warnings.push(`${format} parse stopped at offset ${opts.base + s.error.offset}: ${s.error.message}; the ${s.count} value(s) before it are shown`);
  if (ctx.depthCapped) warnings.push(`containers deeper than depth ${opts.depth} are summarised; raise depth to open them`);
  const body = s.count === 1 ? { value: s.values[0] } : { valueCount: s.count, values: s.values };
  return { consumed: s.consumed, ...body, truncated: ctx.truncated || undefined, warnings };
}

const NEXT = {
  protobuf: 'Compare the inferred fields with the program: run re_wire with format "descriptors" on its binary to recover the real .proto files.',
  descriptors: 'Read the recovered .proto files, then decode captured messages with re_wire format "protobuf" and match the field numbers.',
  msgpack: 'For a save file in this format use re_save; pass out to write the full tree as JSON.',
  cbor: 'Pass out to write the full tree as JSON; embedded byte strings can be decoded again with hex.',
  bson: 'Pass out to write the full tree as JSON; binary fields can be decoded again with hex.',
  unknown: 'No serialisation format fits; try re_probe or re_struct on these bytes, or re_decode if they may be compressed or encoded.',
};

/** re_wire: decode protobuf / MessagePack / CBOR / BSON without a schema, or recover .proto files from a binary. */
export async function wireTool({ file, hex, base64, format = 'auto', offset, length, depth, limit, out } = {}) {
  if (!FORMATS.includes(format)) throw new RPError('INVALID_ARGUMENT', `format must be one of: ${FORMATS.join(', ')}.`);
  const given = [file, hex, base64].filter(v => v !== undefined && v !== null && v !== '').length;
  if (given !== 1) throw new RPError('INVALID_ARGUMENT', 'Give exactly one of file, hex or base64.');
  const maxDepth = intArg(depth, 'depth', 6, 1, 64);
  const max = intArg(limit, 'limit', 50, 1, 5000);
  const start = intArg(offset, 'offset', 0, 0, Number.MAX_SAFE_INTEGER);
  const wanted = intArg(length, 'length', null, 1, Number.MAX_SAFE_INTEGER);

  let abs = null, total, inline = null;
  if (file) { const f = await requireFile(file); abs = f.abs; total = f.size; }
  else { inline = inlineBytes(hex === undefined || hex === null || hex === '' ? undefined : hex, base64); total = inline.length; }
  if (start > total) throw new RPError('INVALID_ARGUMENT', `offset ${start} is past the end of the data (${total} bytes).`);
  const span = Math.min(wanted ?? total - start, total - start);
  if (span === 0) throw new RPError('BAD_FORMAT', 'There are no bytes to decode (empty data, or offset at the end).');
  const source = abs ? { file: abs, size: total } : { source: 'inline', size: total };
  const workName = abs ? extractionName(abs, sha256(`${abs}:${total}`)) : extractionName('inline', sha256(inline));
  const outRoot = async area => (typeof out === 'string' && out.trim() ? path.resolve(out) : workspaceDir(area, workName));

  if (format === 'descriptors') {
    // `offset` and `length` choose the range that is scanned; found files are paged by `limit` only.
    let fh = null;
    const read = abs
      ? async (pos, n) => { const b = Buffer.alloc(Math.max(0, n)); const { bytesRead } = await fh.read(b, 0, b.length, pos); return b.subarray(0, bytesRead); }
      : async (pos, n) => inline.subarray(pos, pos + n);
    const root = await outRoot('wire');
    let r;
    try {
      if (abs) fh = await fs.open(abs, 'r');
      r = await scanDescriptors(read, start, start + span, root);
    } finally { await fh?.close(); }
    const all = r.all;
    const warnings = [];
    if (r.stopped) warnings.push(r.stopped);
    if (!all.length) warnings.push('No embedded FileDescriptorProto found. Go binaries often store descriptors gzip-compressed, and lite/stripped runtimes embed none.');
    return {
      ...source, format, offset: start, scanned: span, consumed: r.consumed, trailing: span - r.consumed,
      counts: { files: all.length, messages: all.reduce((n, f) => n + f.messages, 0), enums: all.reduce((n, f) => n + f.enums, 0), services: all.reduce((n, f) => n + f.services, 0), duplicates: r.duplicates || undefined, skipped: r.skipped.length || undefined },
      folder: all.length ? root : undefined,
      total: all.length, shown: Math.min(all.length, max), truncated: all.length > max || undefined,
      files: all.slice(0, max),
      skipped: r.skipped.length ? r.skipped.slice(0, max) : undefined,
      warnings: warnings.length ? warnings : undefined,
      next: NEXT.descriptors,
    };
  }

  if (span > MAX_WINDOW) throw new RPError('TOO_LARGE', `At most ${MAX_WINDOW / MiB} MiB is decoded in one call; give offset and length for the part you want.`);
  let buf;
  if (abs) {
    const fh = await fs.open(abs, 'r');
    try { buf = Buffer.alloc(span); const { bytesRead } = await fh.read(buf, 0, span, start); buf = buf.subarray(0, bytesRead); } finally { await fh.close(); }
  } else buf = inline.subarray(start, start + span);
  const opts = { depth: maxDepth, limit: max, base: start };

  let chosen = format, ranking;
  if (format === 'auto') {
    ranking = rank(buf, opts);
    chosen = ranking[0].score >= 40 ? ranking[0].format : 'unknown';
  }
  const head = { ...source, format: chosen, detected: format === 'auto' ? chosen !== 'unknown' : undefined, offset: start, length: buf.length };
  if (chosen === 'unknown') return { ...head, consumed: 0, trailing: buf.length, ranking, next: NEXT.unknown };
  const decoded = decodeAs(chosen, buf, opts);
  const { consumed, warnings, proto, ...content } = decoded;
  const answer = { ...head, consumed, trailing: buf.length - consumed, ...content };
  if (proto) {
    answer.inferred = true;
    answer.proto = proto.length > 6000 ? `${proto.slice(0, 6000)}\n// … cut; pass out to write the whole draft` : proto;
  }
  if (out) {
    const root = await outRoot('wire');
    await fs.mkdir(root, { recursive: true });
    const full = decodeAs(chosen, buf, { ...opts, depth: 64 }, true);
    const { proto: fullProto, warnings: ignored, ...tree } = full;
    const written = [];
    const jsonPath = safeJoin(root, `decoded-${chosen}.json`);
    await fs.writeFile(jsonPath, JSON.stringify({ format: chosen, offset: start, length: buf.length, trailing: buf.length - full.consumed, ...tree }, null, 1));
    written.push(jsonPath);
    if (fullProto) { const protoPath = safeJoin(root, 'inferred.proto'); await fs.writeFile(protoPath, fullProto); written.push(protoPath); }
    answer.written = written;
  }
  if (ranking) answer.ranking = ranking;
  if (answer.trailing && !warnings.length) warnings.push(`${answer.trailing} trailing bytes after the decoded data start at offset ${start + consumed}`);
  answer.warnings = warnings.length ? warnings : undefined;
  answer.next = NEXT[chosen];
  return answer;
}
