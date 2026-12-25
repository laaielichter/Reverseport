// Bounded JSON admission shared by captured-traffic and API-contract readers.
import fs from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { RPError, MiB } from './util.mjs';

export const JSON_LIMIT = 16 * MiB;
export const record = v => v !== null && typeof v === 'object' && !Array.isArray(v);
export async function localBytes(file) {
  if (typeof file !== 'string' || !file.trim()) throw new RPError('INVALID_ARGUMENT', 'Give a local file path.');
  const abs = path.resolve(file);
  const handle = await fs.open(abs, 'r');
  try {
    const before = await handle.stat();
    if (!before.isFile()) throw new RPError('NOT_A_FILE', `Not a file: ${abs}`);
    if (before.size > JSON_LIMIT) throw new RPError('TOO_LARGE', `Local evidence is limited to ${JSON_LIMIT} bytes; export a smaller capture or contract.`);
    const bytes = Buffer.alloc(before.size + 1);
    let n = 0;
    while (n < bytes.length) { const r = await handle.read(bytes, n, bytes.length - n, n); if (!r.bytesRead) break; n += r.bytesRead; }
    const after = await handle.stat();
    if (n !== before.size || before.mtimeMs !== after.mtimeMs || before.ctimeMs !== after.ctimeMs) throw new RPError('INVALID_ARGUMENT', 'Evidence changed while being read; retry with a stable saved file.');
    return { bytes: bytes.subarray(0, n), source: { file: abs, sha256: crypto.createHash('sha256').update(bytes.subarray(0, n)).digest('hex'), bytes: n } };
  } finally { await handle.close(); }
}
export async function jsonEvidence(file) {
  const { bytes, source } = await localBytes(file);
  return { data: parseJsonBytes(bytes, source.file), source };
}
export function parseJsonBytes(bytes, abs) {
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes).replace(/^\uFEFF/, '')); }
  catch { throw new RPError('BAD_FORMAT', `Expected UTF-8 JSON: ${abs}.`); }
}
export function page(items, offset = 0, limit = 20) {
  const values = items.slice(offset, offset + limit);
  return { total: items.length, items: values, nextOffset: offset + values.length < items.length ? offset + values.length : null };
}
export function pickSections(all, section, offset, limit) {
  if (section !== 'all' && !Object.hasOwn(all, section)) throw new RPError('INVALID_ARGUMENT', `Unknown section ${section}. Choose ${Object.keys(all).join(', ')} or all.`);
  return Object.fromEntries(Object.entries(all).filter(([k]) => section === 'all' || k === section).map(([k, v]) => [k, page(v, offset, limit)]));
}
