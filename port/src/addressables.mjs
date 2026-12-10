// re_addressables: Unity Addressables content catalogs (the JSON catalog of Addressables 1.x).
// A catalog maps keys (addresses, GUIDs, labels) to locations: assets, scenes and the asset bundles they sit in.
// Tables are base64 blobs of little-endian int32 records; this reads them without Unity and never loads a bundle.
import fs from 'node:fs/promises';
import path from 'node:path';
import { RPError, requireFile, statOrNull, readAt, walk, compileMatcher, toPosix } from './util.mjs';
import { safeJoin } from './workspace.mjs';

const MAX_CATALOG = 512 * 1024 * 1024;
const MAX_ENTRIES = 5000000;
const RUNTIME_PATH = '{UnityEngine.AddressableAssets.Addressables.RuntimePath}';
const cut = (s, n = 300) => (typeof s === 'string' && s.length > n ? `${s.slice(0, n)}…` : s);
const bad = message => new RPError('BAD_FORMAT', message);

/**
 * One serialized object (key data and extra data share the encoding): a type byte, then
 * 0 ASCII string (int32 length), 1 UTF-16LE string (int32 byte length), 2 UInt16, 3 UInt32, 4 Int32,
 * 5 Hash128 and 6 Type (1-byte length + ASCII text), 7 JSON object (1-byte length + assembly name,
 * 1-byte length + class name, int32 byte length + UTF-16LE JSON).
 */
function readObject(buf, offset) {
  if (offset < 0 || offset >= buf.length) return undefined;
  const type = buf[offset], o = offset + 1;
  const need = n => { if (o + n > buf.length) throw bad(`Catalog object at ${offset} runs past the end of its table (truncated catalog).`); };
  const lengthAt = at => { if (at + 4 > buf.length) throw bad(`Catalog object at ${offset} runs past the end of its table (truncated catalog).`); const n = buf.readInt32LE(at); if (n < 0 || at + 4 + n > buf.length) throw bad(`Catalog object at ${offset} has an impossible length ${n}.`); return n; };
  switch (type) {
    case 0: { const n = lengthAt(o); return buf.toString('latin1', o + 4, o + 4 + n); }
    case 1: { const n = lengthAt(o); return buf.toString('utf16le', o + 4, o + 4 + n); }
    case 2: need(2); return buf.readUInt16LE(o);
    case 3: need(4); return buf.readUInt32LE(o);
    case 4: need(4); return buf.readInt32LE(o);
    case 5: case 6: { need(1); const n = buf[o]; need(1 + n); return buf.toString('latin1', o + 1, o + 1 + n); }
    case 7: {
      need(1); let at = o;
      const short = () => { if (at + 1 > buf.length || at + 1 + buf[at] > buf.length) throw bad(`Catalog JSON object at ${offset} is truncated.`); const s = buf.toString('latin1', at + 1, at + 1 + buf[at]); at += 1 + buf[at]; return s; };
      const assembly = short(), className = short();
      const n = lengthAt(at);
      const text = buf.toString('utf16le', at + 4, at + 4 + n);
      let json = null;
      try { json = JSON.parse(text); } catch { /* kept as null: the class name still says what it was */ }
      return { assembly, className, json };
    }
    default: throw bad(`Catalog object at ${offset} has unknown type ${type} (known: 0–7). This catalog version is not supported.`);
  }
}

function table(catalog, field) {
  const text = catalog[field];
  if (typeof text !== 'string') throw bad(`The catalog has no ${field} table: not an Addressables 1.x JSON catalog.`);
  if (!/^[A-Za-z0-9+/=\s]*$/.test(text)) throw bad(`${field} is not base64.`);
  return Buffer.from(text, 'base64');
}

/** Decode the catalog tables → { keys, buckets, entries, extra }. */
function decodeCatalog(catalog) {
  const keyData = table(catalog, 'm_KeyDataString'), bucketData = table(catalog, 'm_BucketDataString'), entryData = table(catalog, 'm_EntryDataString');
  const extra = typeof catalog.m_ExtraDataString === 'string' ? table(catalog, 'm_ExtraDataString') : Buffer.alloc(0);
  if (bucketData.length < 4 || entryData.length < 4 || keyData.length < 4) throw bad('A catalog table is shorter than its 4-byte count (truncated catalog).');
  // Bucket data: count, then per bucket { key data offset, entry count, entry index × count }.
  const bucketCount = bucketData.readInt32LE(0);
  if (bucketCount < 0 || bucketCount > (bucketData.length - 4) / 8) throw bad(`Bucket table says ${bucketCount} buckets but holds ${bucketData.length} bytes (truncated or damaged catalog).`);
  const buckets = [], keys = [];
  let o = 4;
  for (let i = 0; i < bucketCount; i++) {
    if (o + 8 > bucketData.length) throw bad(`Bucket ${i} is cut off at byte ${o} of the bucket table.`);
    const dataOffset = bucketData.readInt32LE(o), count = bucketData.readInt32LE(o + 4);
    o += 8;
    if (count < 0 || o + count * 4 > bucketData.length) throw bad(`Bucket ${i} lists ${count} entries past the end of the bucket table.`);
    const list = new Array(count);
    for (let j = 0; j < count; j++, o += 4) list[j] = bucketData.readInt32LE(o);
    buckets.push(list);
    const key = readObject(keyData, dataOffset);
    if (key === undefined) throw bad(`Bucket ${i} points at key data offset ${dataOffset}, outside the ${keyData.length}-byte key table.`);
    keys.push(key);
  }
  // Entry data: count, then 7 int32 per entry.
  const entryCount = entryData.readInt32LE(0);
  if (entryCount < 0 || entryCount > MAX_ENTRIES || 4 + entryCount * 28 > entryData.length) throw bad(`Entry table says ${entryCount} entries but holds ${entryData.length} bytes (truncated or damaged catalog).`);
  const entries = new Array(entryCount);
  for (let i = 0, e = 4; i < entryCount; i++, e += 28) {
    entries[i] = { internalId: entryData.readInt32LE(e), provider: entryData.readInt32LE(e + 4), dependencyKey: entryData.readInt32LE(e + 8), dependencyHash: entryData.readInt32LE(e + 12), data: entryData.readInt32LE(e + 16), primaryKey: entryData.readInt32LE(e + 20), resourceType: entryData.readInt32LE(e + 24) };
  }
  return { keys, buckets, entries, extra, declaredKeys: keyData.readInt32LE(0) };
}

/** `N#/rest` → m_InternalIdPrefixes[N] + `/rest` (the catalog's "optimize catalog size" option). */
function expandInternalId(prefixes, id) {
  if (!Array.isArray(prefixes) || !prefixes.length) return id;
  const hash = id.lastIndexOf('#');
  if (hash < 0 || !/^\d+$/.test(id.slice(0, hash))) return id;
  const prefix = prefixes[Number(id.slice(0, hash))];
  return typeof prefix === 'string' ? prefix + id.slice(hash + 1) : id;
}

const isGuid = k => typeof k === 'string' && /^[0-9a-f]{32}$/.test(k);
const shortType = t => (t && typeof t.m_ClassName === 'string' ? t.m_ClassName.split('.').pop() : null);
const hostOf = url => { try { return new URL(url).host; } catch { return null; } };

const MAX_BUNDLES_PER_ASSET = 32;

/** Build the model the answers are cut from: assets, bundles, labels, providers. */
function buildModel(catalog, catalogFile, warnings) {
  const { keys, buckets, entries, extra, declaredKeys } = decodeCatalog(catalog);
  if (declaredKeys !== keys.length) warnings.push(`Key table says ${declaredKeys} keys, the bucket table has ${keys.length}: using the buckets.`);
  const internalIds = Array.isArray(catalog.m_InternalIds) ? catalog.m_InternalIds : [];
  const providerIds = Array.isArray(catalog.m_ProviderIds) ? catalog.m_ProviderIds : [];
  const resourceTypes = Array.isArray(catalog.m_resourceTypes) ? catalog.m_resourceTypes : [];
  const idOf = e => { const raw = internalIds[e.internalId]; return typeof raw === 'string' ? expandInternalId(catalog.m_InternalIdPrefixes, raw) : null; };
  const providerOf = e => (typeof providerIds[e.provider] === 'string' ? providerIds[e.provider] : null);
  let badRefs = 0;
  const rows = entries.map((e, index) => {
    const id = idOf(e), provider = providerOf(e);
    if (id === null) badRefs++;
    const isBundle = /AssetBundleProvider$/.test(provider ?? '') || (!provider && /\.bundle$/i.test(id ?? ''));
    return { index, id, provider, isBundle, type: shortType(resourceTypes[e.resourceType]), primaryKey: keys[e.primaryKey], entry: e, keys: [] };
  });
  if (badRefs) warnings.push(`${badRefs} entr${badRefs === 1 ? 'y points' : 'ies point'} outside m_InternalIds.`);
  buckets.forEach((list, k) => { for (const i of list) if (rows[i]) rows[i].keys.push(k); });

  const catalogDir = path.dirname(catalogFile);
  const bundles = [], bundleByEntry = new Map();
  for (const r of rows) {
    if (!r.isBundle) continue;
    let options = null;
    if (r.entry.data >= 0) { try { options = readObject(extra, r.entry.data); } catch (e) { warnings.push(`Bundle entry ${r.index}: ${e.message}`); } }
    const json = options && typeof options === 'object' ? options.json : null;
    const file = r.id ?? '';
    const remote = /^https?:\/\//i.test(file);
    const b = {
      name: cut(typeof json?.m_BundleName === 'string' && json.m_BundleName ? json.m_BundleName : String(r.primaryKey ?? path.basename(file))),
      file: cut(file), size: Number.isFinite(json?.m_BundleSize) ? json.m_BundleSize : null, hash: typeof json?.m_Hash === 'string' ? json.m_Hash : null, crc: Number.isFinite(json?.m_Crc) ? json.m_Crc : null,
      remote, ...(remote ? { host: hostOf(file) } : {}), assets: 0, entry: r.index, fullFile: file,
    };
    bundles.push(b); bundleByEntry.set(r.index, b);
  }
  // An asset's dependency key is a bucket whose entries are the bundles to load: its own bundle first, then that bundle's dependencies.
  // One shared, deduplicated and capped list per dependency key: a crafted bucket repeated across many assets must not cost assets x bucket size.
  const byKey = new Map();
  const bundlesOf = r => {
    const k = r.entry.dependencyKey;
    if (!(k >= 0)) return { list: [], names: [], total: 0 };
    let hit = byKey.get(k);
    if (!hit) {
      const seen = new Set(), list = [];
      for (const i of buckets[k] ?? []) { const b = bundleByEntry.get(i); if (b && !seen.has(b)) { seen.add(b); list.push(b); } }
      hit = { list, names: list.slice(0, MAX_BUNDLES_PER_ASSET).map(b => b.name), total: list.length };
      byKey.set(k, hit);
    }
    return hit;
  };
  const assets = [], labelMembers = new Map();
  for (const r of rows) {
    if (r.isBundle) continue;
    const own = bundlesOf(r);
    if (own.list[0]) own.list[0].assets++;
    const isScene = /SceneProvider$/.test(r.provider ?? '') || r.type === 'SceneInstance' || /\.unity$/i.test(r.id ?? '');
    const guid = r.keys.map(k => keys[k]).find(isGuid) ?? null;
    const labels = [];
    for (const k of r.keys) {
      const key = keys[k];
      if (typeof key !== 'string' || k === r.entry.primaryKey || isGuid(key) || key === r.id) continue;
      labels.push(key);
      if (!labelMembers.has(key)) labelMembers.set(key, new Set());
      labelMembers.get(key).add(r.id ?? `#${r.index}`);
    }
    assets.push({ address: cut(typeof r.primaryKey === 'string' ? r.primaryKey : r.primaryKey === undefined ? null : String(r.primaryKey)), internalId: cut(r.id), type: r.type, ...(guid ? { guid } : {}), ...(labels.length ? { labels: labels.map(l => cut(l, 120)) } : {}), bundles: own.names, ...(own.total > own.names.length ? { bundleCount: own.total } : {}), ...(isScene ? { scene: true } : {}), provider: r.provider?.split('.').pop() ?? null, entry: r.index });
  }
  // A string key that is some entry's primary key is an address, not a label.
  const addresses = new Set(rows.filter(r => typeof r.primaryKey === 'string').map(r => r.primaryKey));
  for (const a of assets) if (a.labels) { a.labels = a.labels.filter(l => !addresses.has(l)); if (!a.labels.length) delete a.labels; }
  const labels = [...labelMembers.entries()].filter(([name]) => !addresses.has(name)).map(([name, set]) => ({ label: cut(name, 120), members: set.size })).sort((a, b) => b.members - a.members || a.label.localeCompare(b.label));

  // Where the bundles are on disk: the runtime path is the folder the catalog sits in (StreamingAssets/aa).
  const skipped = [];
  for (const b of bundles) {
    const file = b.fullFile; delete b.fullFile;
    if (b.remote || !file.startsWith(RUNTIME_PATH)) continue;
    try {
      b.resolvedPath = safeJoin(catalogDir, file.slice(RUNTIME_PATH.length));
    } catch (e) {
      if (e.code !== 'UNSAFE_PATH') throw e;
      if (skipped.length < 20) skipped.push({ file: b.file, reason: 'unsafe path' });
    }
  }
  const perProvider = new Map();
  for (const e of entries) perProvider.set(e.provider, (perProvider.get(e.provider) ?? 0) + 1);
  const providers = providerIds.map((id, i) => ({ provider: cut(String(id)), entries: perProvider.get(i) ?? 0, index: i }));
  // The same asset path whose containing bundle differs between entries is packed twice.
  const homes = new Map();
  for (const a of assets) { if (!a.internalId || !a.bundles.length) continue; if (!homes.has(a.internalId)) homes.set(a.internalId, new Set()); homes.get(a.internalId).add(a.bundles[0]); }
  const duplicates = [...homes.entries()].filter(([, set]) => set.size > 1).map(([asset, set]) => ({ asset, bundles: [...set] }));
  return { keys, entries, assets, bundles, labels, providers, duplicates, skipped };
}

async function resolveOnDisk(model) {
  let present = 0, missing = 0;
  for (const b of model.bundles) {
    if (!b.resolvedPath) continue;
    b.exists = !!(await statOrNull(b.resolvedPath))?.isFile();
    if (b.exists) present++; else missing++;
  }
  return { present, missing };
}

const CATALOG_NAME = /^catalog(_.*)?\.(json|bin)$/i;

/** Pick the catalog for a file or folder path. Returns { catalog, settings, candidates }. */
async function locate(input) {
  if (typeof input !== 'string' || !input.trim()) throw new RPError('INVALID_ARGUMENT', 'Give path: a catalog.json, catalog_*.json or settings.json, or a folder such as <Game>_Data/StreamingAssets/aa.');
  const abs = path.resolve(input);
  const st = await statOrNull(abs);
  if (!st) throw new RPError('NOT_FOUND', `Not found: ${abs}`);
  if (st.isFile()) {
    if (path.basename(abs).toLowerCase() !== 'settings.json') return { catalog: abs, settings: (await statOrNull(path.join(path.dirname(abs), 'settings.json'))) ? path.join(path.dirname(abs), 'settings.json') : null, candidates: [] };
    const dir = path.dirname(abs);
    const names = (await fs.readdir(dir)).filter(n => CATALOG_NAME.test(n)).sort((a, b) => Number(/\.bin$/i.test(a)) - Number(/\.bin$/i.test(b)) || Number(a.toLowerCase() !== 'catalog.json') - Number(b.toLowerCase() !== 'catalog.json') || a.localeCompare(b));
    return { catalog: names.length ? path.join(dir, names[0]) : null, settings: abs, candidates: names.map(n => path.join(dir, n)) };
  }
  if (!st.isDirectory()) throw new RPError('INVALID_ARGUMENT', `Not a file or folder: ${abs}`);
  const { files, truncated } = await walk(abs, { maxFiles: 50000, maxDepth: 12 });
  const found = files.filter(f => CATALOG_NAME.test(path.basename(f.rel)));
  // Prefer JSON over binary, the main catalog.json over hashed remote ones, then the shallowest.
  const rank = f => (/\.bin$/i.test(f.rel) ? 4 : 0) + (path.basename(f.rel).toLowerCase() === 'catalog.json' ? 0 : 1) + (/(^|\/)aa\//i.test(`${toPosix(abs)}/${f.rel}`) ? 0 : 1) + f.rel.split('/').length / 100;
  found.sort((a, b) => rank(a) - rank(b) || a.rel.localeCompare(b.rel));
  const settings = found.length ? files.find(f => f.abs === path.join(path.dirname(found[0].abs), 'settings.json')) : files.find(f => /(^|\/)aa\/settings\.json$/i.test(f.rel));
  if (!found.length && !settings) throw new RPError('NOT_FOUND', `No Addressables catalog (catalog.json, catalog_*.json, catalog.bin) under ${abs}${truncated ? ' in the first 50000 files' : ''}. Look in <Game>_Data/StreamingAssets/aa, or run re_scan to see whether this build uses Addressables at all.`);
  return { catalog: found[0]?.abs ?? null, settings: settings?.abs ?? null, candidates: found.slice(0, 12).map(f => f.abs) };
}

async function readSettings(file, warnings) {
  if (!file) return null;
  try {
    const st = await statOrNull(file);
    if (!st || st.size > 16 * 1024 * 1024) return null;
    const s = JSON.parse((await fs.readFile(file, 'utf8')).replace(/^﻿/, ''));
    const locations = Array.isArray(s.m_CatalogLocations) ? s.m_CatalogLocations.map(l => cut(String(l?.m_InternalId ?? ''))).filter(Boolean).slice(0, 8) : [];
    return { file, addressablesVersion: typeof s.m_AddressablesVersion === 'string' ? s.m_AddressablesVersion : null, buildTarget: typeof s.m_buildTarget === 'string' ? s.m_buildTarget : null, catalogLocations: locations };
  } catch { warnings.push(`settings.json beside the catalog could not be read as JSON: ${file}`); return null; }
}

function page(items, limit, offset) {
  const max = Number.isFinite(limit) ? Math.min(1000, Math.max(1, Math.floor(limit))) : 50;
  const from = Number.isFinite(offset) ? Math.max(0, Math.floor(offset)) : 0;
  const shown = items.slice(from, from + max);
  return { total: items.length, shown: shown.length, offset: from, ...(from + shown.length < items.length ? { truncated: true } : {}), items: shown };
}

const KINDS = ['assets', 'bundles', 'labels', 'providers'];

/** re_addressables: read a Unity Addressables JSON catalog → keys, assets, bundles, labels. */
export async function addressablesTool({ path: input, match, kind = 'assets', limit, offset } = {}) {
  if (!KINDS.includes(kind)) throw new RPError('INVALID_ARGUMENT', `kind must be one of ${KINDS.join(', ')}.`);
  const matches = compileMatcher(match);
  const warnings = [];
  const { catalog: file, settings: settingsFile, candidates } = await locate(input);
  const settings = await readSettings(settingsFile, warnings);
  const binaryAnswer = async (catalogFile, size) => {
    const dir = path.dirname(catalogFile);
    const { files } = await walk(dir, { maxFiles: 20000, maxDepth: 6 });
    const bundles = files.filter(f => f.ext === '.bundle').sort((a, b) => b.size - a.size);
    return {
      kind: 'unity-addressables', catalog: catalogFile, size, format: 'binary-catalog', supported: false,
      ...(settings?.addressablesVersion ? { addressablesVersion: settings.addressablesVersion } : {}),
      message: 'This is a binary content catalog (catalog.bin, Addressables 2.x). Only the JSON catalog (Addressables 1.x, or 2.x built with the ENABLE_JSON_CATALOG scripting define) is read, so keys, labels and the asset-to-bundle map are not available from this file.',
      advice: ['If you own the project: add the ENABLE_JSON_CATALOG scripting define and rebuild Addressables to get catalog.json.', 'Without it: the bundles below can still be opened one by one; their names usually carry the group name.'],
      bundlesOnDisk: { total: bundles.length, totalBytes: bundles.reduce((n, f) => n + f.size, 0), files: bundles.slice(0, 20).map(f => ({ path: f.abs, size: f.size })), ...(bundles.length > 20 ? { truncated: true } : {}) },
      ...(warnings.length ? { warnings } : {}),
      next: bundles.length ? `Call re_archive on ${bundles[0].abs} to list what that bundle holds.` : 'Call re_scan on the build folder to find where the asset bundles are.',
    };
  };
  if (!file) {
    if (settings?.catalogLocations.some(l => /\.bin$/i.test(l))) return binaryAnswer(path.join(path.dirname(settingsFile), 'catalog.bin'), 0);
    throw new RPError('NOT_FOUND', `settings.json names ${settings?.catalogLocations[0] ?? 'no catalog'}, but there is no catalog file beside it. Give the catalog.json path directly (remote catalogs are cached under the game's persistent data path, in com.unity.addressables).`);
  }
  const { abs, size } = await requireFile(file);
  if (size > MAX_CATALOG) throw new RPError('TOO_LARGE', 'Catalogs over 512 MiB are not read.');
  const head = await readAt(abs, 0, 64);
  const start = head.toString('latin1').replace(/^\xef\xbb\xbf/, '').trimStart();
  if (!head.length) throw bad('The catalog file is empty.');
  if (!start.startsWith('{')) {
    if (/\.bin$/i.test(abs)) return binaryAnswer(abs, size);
    throw bad('Not a JSON catalog: the file does not start with {. Give catalog.json, catalog_*.json or settings.json from StreamingAssets/aa.');
  }
  let catalog;
  try { catalog = JSON.parse((await fs.readFile(abs, 'utf8')).replace(/^﻿/, '')); } catch (e) { throw bad(`The catalog is not valid JSON (${cut(e.message, 120)}): it may be truncated or encrypted.`); }
  if (!catalog || typeof catalog !== 'object' || Array.isArray(catalog)) throw bad('The catalog JSON is not an object.');
  if (typeof catalog.m_KeyDataString !== 'string' && Array.isArray(catalog.m_CatalogLocations)) throw bad('This is a settings.json, and no catalog was found beside it. Give the catalog.json path.');
  const model = buildModel(catalog, abs, warnings);
  const disk = await resolveOnDisk(model);

  const remote = model.bundles.filter(b => b.remote);
  const hosts = {};
  for (const b of remote) hosts[b.host ?? '(unparsed)'] = (hosts[b.host ?? '(unparsed)'] ?? 0) + 1;
  for (const a of model.assets) if (/^https?:\/\//i.test(a.internalId ?? '')) { const h = hostOf(a.internalId) ?? '(unparsed)'; hosts[h] = (hosts[h] ?? 0) + 1; }
  const byType = {};
  for (const a of model.assets) byType[a.type ?? '(none)'] = (byType[a.type ?? '(none)'] ?? 0) + 1;
  const answer = {
    kind: 'unity-addressables', catalog: abs, size, format: 'json-catalog',
    locator: cut(typeof catalog.m_LocatorId === 'string' ? catalog.m_LocatorId : null),
    ...(typeof catalog.m_BuildResultHash === 'string' ? { buildResultHash: catalog.m_BuildResultHash } : {}),
    ...(settings?.addressablesVersion ? { addressablesVersion: settings.addressablesVersion } : {}),
    ...(settings?.buildTarget ? { buildTarget: settings.buildTarget } : {}),
    counts: {
      keys: model.keys.length, entries: model.entries.length, assets: model.assets.filter(a => !a.scene).length, scenes: model.assets.filter(a => a.scene).length,
      bundles: model.bundles.length, labels: model.labels.length, guids: model.keys.filter(isGuid).length, providers: model.providers.length,
      localBundles: model.bundles.length - remote.length, remoteBundles: remote.length, ...(disk.present + disk.missing ? { bundlesOnDisk: disk.present, bundlesMissing: disk.missing } : {}),
    },
    totalBundleBytes: model.bundles.reduce((n, b) => n + (b.size ?? 0), 0),
    ...(Object.keys(hosts).length ? { remoteHosts: Object.fromEntries(Object.entries(hosts).sort((a, b) => b[1] - a[1]).slice(0, 20)) } : {}),
    assetTypes: Object.fromEntries(Object.entries(byType).sort((a, b) => b[1] - a[1]).slice(0, 15)),
    duplicates: { total: model.duplicates.length, ...(model.duplicates.length ? { assets: model.duplicates.slice(0, 10).map(d => ({ asset: cut(d.asset), bundles: d.bundles.slice(0, 6) })) } : {}) },
    listed: kind,
  };
  let rows;
  if (kind === 'assets') rows = model.assets.filter(a => matches(a.address ?? '') || matches(a.internalId ?? '') || (a.guid ? matches(a.guid) : false) || (a.labels ?? []).some(l => matches(l)) || a.bundles.some(b => matches(b)));
  else if (kind === 'bundles') rows = model.bundles.filter(b => matches(b.name) || matches(b.file));
  else if (kind === 'labels') rows = model.labels.filter(l => matches(l.label));
  else {
    rows = model.providers.filter(p => matches(p.provider));
    answer.instanceProvider = cut(catalog.m_InstanceProviderData?.m_Id ?? null); answer.sceneProvider = cut(catalog.m_SceneProviderData?.m_Id ?? null);
    answer.resourceProviders = Array.isArray(catalog.m_ResourceProviderData) ? catalog.m_ResourceProviderData.slice(0, 20).map(p => cut(String(p?.m_Id ?? ''))) : [];
  }
  const { items, ...paging } = page(rows, limit, offset);
  Object.assign(answer, paging, { [kind]: items }, match ? { match } : {});
  if (kind === 'assets') answer.note = 'bundles lists what the asset loads: the first is the bundle that holds it, the rest are that bundle\'s dependencies.';
  if (candidates.length > 1) answer.otherCatalogs = candidates.filter(c => c !== abs).slice(0, 8);
  if (model.skipped.length) answer.skipped = model.skipped;
  if (warnings.length) answer.warnings = warnings.slice(0, 20);
  const onDisk = model.bundles.find(b => b.exists) ?? null;
  answer.next = onDisk ? `Call re_archive on ${onDisk.resolvedPath} (bundle ${onDisk.name}) to list the objects inside it.`
    : model.bundles.length ? `Bundle files are not beside this catalog${remote.length ? ' (remote content)' : ''}; find ${cut(path.basename(model.bundles[0].file.split('?')[0]), 80)} on disk and call re_archive on it.`
      : 'No bundles in this catalog; call re_scan on the build folder to see where the assets are stored.';
  return answer;
}
