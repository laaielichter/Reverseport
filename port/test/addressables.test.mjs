import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tempDir } from './helpers.mjs';
import { addressablesTool } from '../src/addressables.mjs';

const RUNTIME = '{UnityEngine.AddressableAssets.Addressables.RuntimePath}';
const i32 = n => { const b = Buffer.alloc(4); b.writeInt32LE(n); return b; };

/** Serialized object as Addressables writes it: type byte + payload. */
function encodeObject(value, type) {
  if (type === 7) { const json = Buffer.from(JSON.stringify(value.json), 'utf16le'); return Buffer.concat([Buffer.from([7, value.assembly.length]), Buffer.from(value.assembly), Buffer.from([value.className.length]), Buffer.from(value.className), i32(json.length), json]); }
  if (type === 1) { const text = Buffer.from(value, 'utf16le'); return Buffer.concat([Buffer.from([1]), i32(text.length), text]); }
  if (type === 4 || typeof value === 'number') return Buffer.concat([Buffer.from([4]), i32(value)]);
  if (type === 5) return Buffer.concat([Buffer.from([5, value.length]), Buffer.from(value)]);
  return Buffer.concat([Buffer.from([type ?? 0]), i32(Buffer.byteLength(value, 'latin1')), Buffer.from(value, 'latin1')]);
}

/**
 * JSON content catalog. keys: [{ value, type?, entries: [entry index] }];
 * entries: [{ id, provider, dep (key index, -1 none), data (extras index, -1 none), primary (key index), type }].
 */
function buildCatalog({ keys, entries, internalIds, providers, types, extras = [], prefixes, mutate } = {}) {
  const keyParts = [i32(keys.length)], bucketParts = [i32(keys.length)];
  let keyOffset = 4;
  for (const k of keys) { const o = encodeObject(k.value, k.type); bucketParts.push(i32(keyOffset), i32(k.entries.length), ...k.entries.map(i32)); keyParts.push(o); keyOffset += o.length; }
  const extraOffsets = [], extraParts = [];
  let extraOffset = 0;
  for (const x of extras) { const o = encodeObject({ assembly: 'Unity.ResourceManager, Version=0.0.0.0, Culture=neutral, PublicKeyToken=null', className: 'UnityEngine.ResourceManagement.ResourceProviders.AssetBundleRequestOptions', json: x }, 7); extraOffsets.push(extraOffset); extraParts.push(o); extraOffset += o.length; }
  const entryParts = [i32(entries.length), ...entries.flatMap(e => [e.id, e.provider, e.dep ?? -1, 0, e.data >= 0 ? extraOffsets[e.data] : -1, e.primary, e.type ?? 0].map(i32))];
  const catalog = {
    m_LocatorId: 'AddressablesMainContentCatalog', m_BuildResultHash: '0123456789abcdef0123456789abcdef',
    m_InstanceProviderData: { m_Id: 'UnityEngine.ResourceManagement.ResourceProviders.InstanceProvider', m_ObjectType: {}, m_Data: '' },
    m_SceneProviderData: { m_Id: 'UnityEngine.ResourceManagement.ResourceProviders.SceneProvider', m_ObjectType: {}, m_Data: '' },
    m_ResourceProviderData: providers.map(p => ({ m_Id: p, m_ObjectType: {}, m_Data: '' })),
    m_ProviderIds: providers, m_InternalIds: internalIds, ...(prefixes ? { m_InternalIdPrefixes: prefixes } : {}),
    m_KeyDataString: Buffer.concat(keyParts).toString('base64'), m_BucketDataString: Buffer.concat(bucketParts).toString('base64'),
    m_EntryDataString: Buffer.concat(entryParts).toString('base64'), m_ExtraDataString: Buffer.concat(extraParts).toString('base64'),
    m_resourceTypes: types.map(([m_AssemblyName, m_ClassName]) => ({ m_AssemblyName, m_ClassName })),
  };
  mutate?.(catalog);
  return catalog;
}

const BUNDLE_PROVIDER = 'UnityEngine.ResourceManagement.ResourceProviders.AssetBundleProvider';
const ASSET_PROVIDER = 'UnityEngine.ResourceManagement.ResourceProviders.BundledAssetProvider';
const SCENE_PROVIDER = 'UnityEngine.ResourceManagement.ResourceProviders.SceneProvider';
const GUID_ENEMY = 'a'.repeat(32), GUID_PLAYER = 'b'.repeat(32);

function sample(overrides = {}) {
  return buildCatalog({
    internalIds: [
      `${RUNTIME}/StandaloneWindows64/characters_assets_all_abc123.bundle`,
      'https://cdn.example.com/game/remote_assets_all_def456.bundle',
      'Assets/Prefabs/Enemy.prefab', 'Assets/Prefabs/Player.prefab', 'Assets/Scenes/Level1.unity', '0#/Icon.png',
      `${RUNTIME}\\StandaloneWindows64\\shared_assets_all_777.bundle`,
    ],
    prefixes: ['Assets/Textures'],
    providers: [BUNDLE_PROVIDER, ASSET_PROVIDER, SCENE_PROVIDER],
    types: [['UnityEngine.CoreModule', 'UnityEngine.GameObject'], ['Unity.ResourceManager', 'UnityEngine.ResourceManagement.ResourceProviders.IAssetBundleResource'], ['Unity.ResourceManager', 'UnityEngine.ResourceManagement.ResourceProviders.SceneInstance'], ['UnityEngine.CoreModule', 'UnityEngine.Texture2D']],
    extras: [
      { m_Hash: 'abc123abc123abc123abc123abc123ab', m_Crc: 1234567890, m_Timeout: 0, m_BundleName: 'characters_assets_all', m_BundleSize: 1000 },
      { m_Hash: 'def456def456def456def456def456de', m_Crc: 42, m_BundleName: 'remote_assets_all', m_BundleSize: 250000 },
      { m_Hash: '77777777777777777777777777777777', m_Crc: 0, m_BundleName: 'shared_assets_all', m_BundleSize: 50 },
    ],
    entries: [
      { id: 0, provider: 0, data: 0, primary: 0, type: 1 },
      { id: 1, provider: 0, data: 1, primary: 1, type: 1 },
      { id: 6, provider: 0, data: 2, primary: 2, type: 1 },
      { id: 2, provider: 1, dep: 9, data: -1, primary: 3, type: 0 }, // Enemy: characters bundle + shared dependency
      { id: 3, provider: 1, dep: 10, data: -1, primary: 5, type: 0 }, // Player: remote bundle
      { id: 4, provider: 2, dep: 9, data: -1, primary: 7, type: 2 }, // scene
      { id: 5, provider: 1, dep: 10, data: -1, primary: 8, type: 3 }, // prefix-compressed id
      { id: 2, provider: 1, dep: 10, data: -1, primary: 11, type: 0 }, // the Enemy prefab again, from the remote bundle
    ],
    keys: [
      { value: 'characters_assets_all_abc123.bundle', entries: [0] },
      { value: 'remote_assets_all_def456.bundle', entries: [1] },
      { value: 'shared_assets_all_777.bundle', entries: [2] },
      { value: 'Enemy', entries: [3] },
      { value: GUID_ENEMY, entries: [3] },
      { value: 'Spëler', type: 1, entries: [4] },
      { value: 'characters', entries: [3, 4] },
      { value: 'Level1', entries: [5] },
      { value: 'Icon', entries: [6] },
      { value: 123456789, entries: [0, 2] },
      { value: -5, entries: [1] },
      { value: 'EnemyRemote', entries: [7] },
      { value: GUID_PLAYER, entries: [4] },
    ],
    ...overrides,
  });
}

/** <root>/Game_Data/StreamingAssets/aa with catalog.json, settings.json and one bundle on disk. */
async function buildFolder(catalog = sample()) {
  const root = await tempDir('rp-aa-');
  const aa = path.join(root, 'Game_Data', 'StreamingAssets', 'aa');
  await fs.mkdir(path.join(aa, 'StandaloneWindows64'), { recursive: true });
  await fs.writeFile(path.join(aa, 'catalog.json'), JSON.stringify(catalog));
  await fs.writeFile(path.join(aa, 'settings.json'), JSON.stringify({ m_buildTarget: 'StandaloneWindows64', m_AddressablesVersion: '1.21.19', m_CatalogLocations: [{ m_Keys: ['AddressablesMainContentCatalog'], m_InternalId: `${RUNTIME}/catalog.json` }] }));
  await fs.writeFile(path.join(aa, 'StandaloneWindows64', 'characters_assets_all_abc123.bundle'), 'UnityFS\0fake');
  return { root, aa, catalog: path.join(aa, 'catalog.json') };
}
async function writeCatalog(content, name = 'catalog.json') { const dir = await tempDir('rp-aa-'); const file = path.join(dir, name); await fs.writeFile(file, typeof content === 'string' || Buffer.isBuffer(content) ? content : JSON.stringify(content)); return file; }

test('catalog summary: counts, bundle bytes, remote hosts and duplicates', async () => {
  const { catalog } = await buildFolder();
  const r = await addressablesTool({ path: catalog });
  assert.equal(r.kind, 'unity-addressables'); assert.equal(r.format, 'json-catalog');
  assert.equal(r.locator, 'AddressablesMainContentCatalog');
  assert.equal(r.addressablesVersion, '1.21.19'); assert.equal(r.buildTarget, 'StandaloneWindows64');
  assert.deepEqual(r.counts, { keys: 13, entries: 8, assets: 4, scenes: 1, bundles: 3, labels: 1, guids: 2, providers: 3, localBundles: 2, remoteBundles: 1, bundlesOnDisk: 1, bundlesMissing: 1 });
  assert.equal(r.totalBundleBytes, 251050);
  assert.deepEqual(r.remoteHosts, { 'cdn.example.com': 1 });
  assert.deepEqual(r.assetTypes, { GameObject: 3, SceneInstance: 1, Texture2D: 1 });
  assert.deepEqual(r.duplicates, { total: 1, assets: [{ asset: 'Assets/Prefabs/Enemy.prefab', bundles: ['characters_assets_all', 'remote_assets_all'] }] });
  assert.match(r.next, /re_archive on .*characters_assets_all_abc123\.bundle/);
});

test('assets: address → internal id → type → bundles, with GUID and labels', async () => {
  const { catalog } = await buildFolder();
  const r = await addressablesTool({ path: catalog });
  assert.equal(r.listed, 'assets'); assert.equal(r.total, 5); assert.equal(r.shown, 5);
  assert.deepEqual(r.assets[0], { address: 'Enemy', internalId: 'Assets/Prefabs/Enemy.prefab', type: 'GameObject', guid: GUID_ENEMY, labels: ['characters'], bundles: ['characters_assets_all', 'shared_assets_all'], provider: 'BundledAssetProvider', entry: 3 });
  assert.deepEqual(r.assets[1], { address: 'Spëler', internalId: 'Assets/Prefabs/Player.prefab', type: 'GameObject', guid: GUID_PLAYER, labels: ['characters'], bundles: ['remote_assets_all'], provider: 'BundledAssetProvider', entry: 4 });
  assert.deepEqual(r.assets[2], { address: 'Level1', internalId: 'Assets/Scenes/Level1.unity', type: 'SceneInstance', bundles: ['characters_assets_all', 'shared_assets_all'], scene: true, provider: 'SceneProvider', entry: 5 });
  assert.equal(r.assets[3].internalId, 'Assets/Textures/Icon.png', 'N#/rest is expanded through m_InternalIdPrefixes');
  assert.equal(r.assets[3].type, 'Texture2D');
});

test('bundles: file, size, hash, CRC, remote host and where the file is on disk', async () => {
  const { catalog, aa } = await buildFolder();
  const r = await addressablesTool({ path: catalog, kind: 'bundles' });
  assert.equal(r.total, 3);
  assert.deepEqual(r.bundles[0], {
    name: 'characters_assets_all', file: `${RUNTIME}/StandaloneWindows64/characters_assets_all_abc123.bundle`, size: 1000, hash: 'abc123abc123abc123abc123abc123ab', crc: 1234567890,
    remote: false, assets: 2, entry: 0, resolvedPath: path.join(aa, 'StandaloneWindows64', 'characters_assets_all_abc123.bundle'), exists: true,
  });
  assert.deepEqual(r.bundles[1], { name: 'remote_assets_all', file: 'https://cdn.example.com/game/remote_assets_all_def456.bundle', size: 250000, hash: 'def456def456def456def456def456de', crc: 42, remote: true, host: 'cdn.example.com', assets: 3, entry: 1 });
  assert.equal(r.bundles[2].exists, false, 'named by the catalog but not on disk');
  assert.equal(r.bundles[2].resolvedPath, path.join(aa, 'StandaloneWindows64', 'shared_assets_all_777.bundle'), 'backslash paths from Windows builds resolve too');
  assert.match(r.bundles[2].file, /^\{UnityEngine\.AddressableAssets\.Addressables\.RuntimePath\}/, 'the placeholder is kept');
});

test('labels and providers', async () => {
  const { catalog } = await buildFolder();
  const labels = await addressablesTool({ path: catalog, kind: 'labels' });
  assert.deepEqual(labels.labels, [{ label: 'characters', members: 2 }]);
  const providers = await addressablesTool({ path: catalog, kind: 'providers' });
  assert.deepEqual(providers.providers, [{ provider: BUNDLE_PROVIDER, entries: 3, index: 0 }, { provider: ASSET_PROVIDER, entries: 4, index: 1 }, { provider: SCENE_PROVIDER, entries: 1, index: 2 }]);
  assert.equal(providers.sceneProvider, SCENE_PROVIDER);
  assert.equal(providers.resourceProviders.length, 3);
});

test('match and paging', async () => {
  const { catalog } = await buildFolder();
  const byBundle = await addressablesTool({ path: catalog, match: 'remote_assets' });
  assert.deepEqual(byBundle.assets.map(a => a.address), ['Spëler', 'Icon', 'EnemyRemote']);
  const byLabel = await addressablesTool({ path: catalog, match: 'CHARACTERS' });
  assert.deepEqual(byLabel.assets.map(a => a.address), ['Enemy', 'Spëler', 'Level1'], 'label or bundle name, case-insensitive');
  const byGuid = await addressablesTool({ path: catalog, match: GUID_PLAYER });
  assert.deepEqual(byGuid.assets.map(a => a.internalId), ['Assets/Prefabs/Player.prefab']);
  const paged = await addressablesTool({ path: catalog, limit: 2, offset: 1 });
  assert.equal(paged.total, 5); assert.equal(paged.shown, 2); assert.equal(paged.offset, 1); assert.equal(paged.truncated, true);
  assert.deepEqual(paged.assets.map(a => a.entry), [4, 5]);
  const last = await addressablesTool({ path: catalog, limit: 2, offset: 4 });
  assert.equal(last.shown, 1); assert.equal(last.truncated, undefined);
});

test('a build root, the aa folder and settings.json all lead to the same catalog', async () => {
  const { root, aa, catalog } = await buildFolder();
  await fs.writeFile(path.join(aa, 'catalog_2024.01.01.json'), JSON.stringify(sample()));
  for (const input of [root, aa, path.join(aa, 'settings.json')]) {
    const r = await addressablesTool({ path: input, limit: 1 });
    assert.equal(r.catalog, catalog, input);
    assert.equal(r.counts.entries, 8);
    assert.deepEqual(r.otherCatalogs, [path.join(aa, 'catalog_2024.01.01.json')]);
  }
  const empty = await tempDir('rp-aa-');
  await assert.rejects(addressablesTool({ path: empty }), e => e.code === 'NOT_FOUND' && /StreamingAssets\/aa/.test(e.message));
});

test('binary catalog.bin is detected and reported as not read', async () => {
  const dir = await tempDir('rp-aa-');
  await fs.mkdir(path.join(dir, 'StandaloneWindows64'));
  await fs.writeFile(path.join(dir, 'catalog.bin'), Buffer.concat([Buffer.from([0x0d, 0xe3, 0x8b, 0x91, 2, 0, 0, 0]), Buffer.alloc(64, 7)]));
  await fs.writeFile(path.join(dir, 'StandaloneWindows64', 'big.bundle'), Buffer.alloc(300));
  await fs.writeFile(path.join(dir, 'StandaloneWindows64', 'small.bundle'), Buffer.alloc(10));
  for (const input of [path.join(dir, 'catalog.bin'), dir]) {
    const r = await addressablesTool({ path: input });
    assert.equal(r.format, 'binary-catalog'); assert.equal(r.supported, false);
    assert.match(r.message, /Only the JSON catalog/);
    assert.equal(r.bundlesOnDisk.total, 2); assert.equal(r.bundlesOnDisk.totalBytes, 310);
    assert.equal(r.bundlesOnDisk.files[0].path, path.join(dir, 'StandaloneWindows64', 'big.bundle'));
    assert.match(r.next, /re_archive on .*big\.bundle/);
  }
});

test('malformed catalogs give BAD_FORMAT with the reason', async () => {
  const cutTable = (field, keep) => sample({ mutate: c => { c[field] = Buffer.from(c[field], 'base64').subarray(0, keep).toString('base64'); } });
  await assert.rejects(addressablesTool({ path: await writeCatalog(cutTable('m_EntryDataString', 40)) }), e => e.code === 'BAD_FORMAT' && /Entry table says 8 entries/.test(e.message));
  await assert.rejects(addressablesTool({ path: await writeCatalog(cutTable('m_BucketDataString', 30)) }), e => e.code === 'BAD_FORMAT' && /[Bb]ucket/.test(e.message));
  await assert.rejects(addressablesTool({ path: await writeCatalog(cutTable('m_KeyDataString', 20)) }), e => e.code === 'BAD_FORMAT');
  await assert.rejects(addressablesTool({ path: await writeCatalog(cutTable('m_KeyDataString', 2)) }), e => e.code === 'BAD_FORMAT');
  const unknownType = sample({ mutate: c => { const b = Buffer.from(c.m_KeyDataString, 'base64'); b[4] = 99; c.m_KeyDataString = b.toString('base64'); } });
  await assert.rejects(addressablesTool({ path: await writeCatalog(unknownType) }), e => e.code === 'BAD_FORMAT' && /unknown type 99/.test(e.message));
  const hugeCount = sample({ mutate: c => { const b = Buffer.from(c.m_BucketDataString, 'base64'); b.writeInt32LE(0x7fffffff, 0); c.m_BucketDataString = b.toString('base64'); } });
  await assert.rejects(addressablesTool({ path: await writeCatalog(hugeCount) }), e => e.code === 'BAD_FORMAT');
  await assert.rejects(addressablesTool({ path: await writeCatalog(JSON.stringify(sample()).slice(0, 500)) }), e => e.code === 'BAD_FORMAT' && /not valid JSON/.test(e.message));
  await assert.rejects(addressablesTool({ path: await writeCatalog('') }), e => e.code === 'BAD_FORMAT');
  await assert.rejects(addressablesTool({ path: await writeCatalog(Buffer.from([0, 1, 2, 3, 4, 5])) }), e => e.code === 'BAD_FORMAT');
  await assert.rejects(addressablesTool({ path: await writeCatalog({ hello: 'world' }) }), e => e.code === 'BAD_FORMAT' && /m_KeyDataString/.test(e.message));
  await assert.rejects(addressablesTool({ path: await writeCatalog('[1,2,3]') }), e => e.code === 'BAD_FORMAT');
  await assert.rejects(addressablesTool({ path: path.join(await tempDir(), 'nope.json') }), e => e.code === 'NOT_FOUND');
  await assert.rejects(addressablesTool({}), e => e.code === 'INVALID_ARGUMENT');
  await assert.rejects(addressablesTool({ path: await writeCatalog(sample()), kind: 'everything' }), e => e.code === 'INVALID_ARGUMENT');
});

test('references that point nowhere are reported, not followed', async () => {
  const hostile = sample({ mutate: c => {
    const entries = Buffer.from(c.m_EntryDataString, 'base64');
    entries.writeInt32LE(9999, 4 + 3 * 28); // Enemy: internal id index out of range
    entries.writeInt32LE(-7, 4 + 4 * 28 + 24); // Player: resource type out of range
    entries.writeInt32LE(5000, 4 + 5 * 28 + 8); // scene: dependency key out of range
    entries.writeInt32LE(123456, 4 + 0 * 28 + 16); // first bundle: extra data offset out of range
    c.m_EntryDataString = entries.toString('base64');
    const buckets = Buffer.from(c.m_BucketDataString, 'base64');
    buckets.writeInt32LE(777, 12); // first bucket lists an entry that does not exist
    c.m_BucketDataString = buckets.toString('base64');
  } });
  const r = await addressablesTool({ path: await writeCatalog(hostile) });
  assert.equal(r.counts.entries, 8);
  assert.match(r.warnings.join(' '), /1 entry points outside m_InternalIds/);
  assert.equal(r.assets[0].internalId, null);
  assert.equal(r.assets[1].type, null);
  assert.deepEqual(r.assets[2].bundles, []);
  const bundles = await addressablesTool({ path: await writeCatalog(hostile), kind: 'bundles' });
  assert.equal(bundles.bundles[0].size, null);
  assert.equal(bundles.bundles[0].name, 'characters_assets_all_abc123.bundle', 'falls back to the key when the options are unreadable');
});

test('bundle paths that climb out of the catalog folder are skipped', async () => {
  const escaping = sample({ mutate: c => { c.m_InternalIds[0] = `${RUNTIME}/../../../../etc/passwd.bundle`; c.m_InternalIds[6] = `${RUNTIME}/C:\\Windows\\evil.bundle`; } });
  const r = await addressablesTool({ path: await writeCatalog(escaping), kind: 'bundles' });
  assert.equal(r.bundles[0].resolvedPath, undefined); assert.equal(r.bundles[0].exists, undefined);
  assert.equal(r.bundles[2].resolvedPath, undefined);
  assert.deepEqual(r.skipped.map(s => s.reason), ['unsafe path', 'unsafe path']);
  assert.equal(r.counts.bundlesOnDisk, undefined);
});
