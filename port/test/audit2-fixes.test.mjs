// Regression tests for the second release audit: inputs that blew up memory or time (Addressables buckets, marshal
// back-references, YARA hex jumps), credentials that showed in full inside other hits, error categories and tool
// annotations.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tempDir } from './helpers.mjs';

process.env.REVERSEPORT_HOME = await tempDir('rp-audit2-home-');
const dir = await tempDir('rp-audit2-');
const write = async (name, data) => { const p = path.join(dir, name); await fs.writeFile(p, data); return p; };

const { tools } = await import('../src/tools.mjs');
const { errorPayload } = await import('../src/agent.mjs');
const { RPError } = await import('../src/util.mjs');
const { addressablesTool } = await import('../src/addressables.mjs');
const { pythonTool } = await import('../src/pyfrozen.mjs');
const { rulesTool } = await import('../src/rules.mjs');
const { secretsTool } = await import('../src/secrets.mjs');

const i32 = n => { const b = Buffer.alloc(4); b.writeInt32LE(n); return b; };

test('re_addressables: one dependency bucket repeated across many assets stays small and fast', async () => {
  // 20000 assets share bucket 0, which lists the one bundle 200000 times: assets x bucket size was gigabytes.
  const E = 20000, C = 200000;
  const str = s => Buffer.concat([Buffer.from([0]), i32(s.length), Buffer.from(s, 'latin1')]);
  const key0 = str('shared_deps'), key1 = str('Assets/A.prefab');
  const bucket0 = Buffer.alloc(8 + 4 * C); bucket0.writeInt32LE(4, 0); bucket0.writeInt32LE(C, 4);
  const bucketData = Buffer.concat([i32(2), bucket0, i32(4 + key0.length), i32(0)]);
  const asset = Buffer.concat([1, 1, 0, 0, -1, 1, 0].map(i32));
  const entries = Buffer.concat([i32(E + 1), ...[0, 0, -1, 0, -1, 0, 0].map(i32), ...Array(E).fill(asset)]);
  const catalog = {
    m_LocatorId: 'AddressablesMainContentCatalog',
    m_ProviderIds: ['UnityEngine.ResourceManagement.ResourceProviders.AssetBundleProvider', 'UnityEngine.ResourceManagement.ResourceProviders.BundledAssetProvider'],
    m_InternalIds: ['{UnityEngine.AddressableAssets.Addressables.RuntimePath}/StandaloneWindows64/a.bundle', 'Assets/A.prefab'],
    m_KeyDataString: Buffer.concat([i32(2), key0, key1]).toString('base64'), m_BucketDataString: bucketData.toString('base64'),
    m_EntryDataString: entries.toString('base64'), m_ExtraDataString: '',
    m_resourceTypes: [{ m_AssemblyName: 'UnityEngine', m_ClassName: 'UnityEngine.GameObject' }],
  };
  const file = await write('catalog.json', JSON.stringify(catalog));
  const started = Date.now();
  const r = await addressablesTool({ path: file, limit: 2 });
  assert.equal(r.counts.assets, E);
  assert.ok(Date.now() - started < 15000, `took ${Date.now() - started} ms`);
  const assets = await addressablesTool({ path: file, kind: 'assets', limit: 1 });
  assert.deepEqual(assets.assets[0].bundles, ['shared_deps'], 'the bundle once, not 200000 times');
});

test('re_python: marshal back-references (a "billion laughs" .pyc) are walked once', async () => {
  const cat = (...parts) => Buffer.concat(parts.flat(Infinity).map(p => (typeof p === 'string' ? Buffer.from(p, 'latin1') : p)));
  const u8 = n => Buffer.from([n & 0xff]);
  const REF = 0x80;
  const mStr = (s, flag = 0) => cat(u8(0x7a | flag), u8(s.length), s);
  const mBytes = b => cat('s', i32(b.length), b);
  const mTuple = (items, flag = 0) => cat(u8(0x29 | flag), u8(items.length), ...items);
  const mRef = n => cat('r', i32(n));
  // ref 0 is the code object, 1 the string, k + 1 the tuple of level k: 255 references to level k - 1.
  const items = [mStr('abc', REF)];
  for (let k = 1; k <= 6; k++) items.push(mTuple(Array(255).fill(mRef(k)), REF));
  const code = cat(u8(0x63 | REF), i32(0), i32(0), i32(0), i32(4), i32(3), mBytes(Buffer.from([0x97, 0, 0x53, 0])), mTuple(items), mTuple([]), mTuple([]), mBytes(Buffer.alloc(0)),
    mStr('bomb.py'), mStr('<module>'), mStr('<module>'), i32(1), mBytes(Buffer.alloc(2)), mBytes(Buffer.alloc(0)));
  const file = await write('bomb.pyc', cat(Buffer.from([0xa7, 0x0d, 0x0d, 0x0a]), Buffer.alloc(12), code));
  const started = Date.now();
  const r = await pythonTool({ file });
  assert.equal(r.pythonVersion, '3.11');
  assert.deepEqual(r.strings.items.map(s => s.text), ['abc']);
  const tree = await pythonTool({ file, action: 'code' });
  assert.equal(tree.codeObjects.total, 1);
  assert.ok(Date.now() - started < 5000, `took ${Date.now() - started} ms`);
});

test('re_rules: hex strings with several jumps match in bounded time', async () => {
  const rules = await write('jumps.yar', 'rule four_jumps { strings: $a = { 41 41 [0-1024] 42 [0-1024] 42 [0-1024] 42 [0-1024] 43 } condition: $a }\n');
  const miss = await write('miss.bin', Buffer.concat([Buffer.from('AA'), Buffer.alloc(4096, 0x42)]));
  const hit = await write('hit.bin', Buffer.concat([Buffer.from('AA'), Buffer.alloc(4096, 0x42), Buffer.from('C')]));
  const started = Date.now();
  assert.equal((await rulesTool({ path: miss, rules })).counts.matches, 0);
  assert.ok(Date.now() - started < 5000, `took ${Date.now() - started} ms`); // was effectively forever
  assert.equal((await rulesTool({ path: hit, rules })).counts.matches, 1);
});

test('re_rules: a rule syntax error is invalid input, not a retryable failure', () => {
  const p = errorPayload(new RPError('RULE_SYNTAX', 'line 1: rule x: bad'));
  assert.deepEqual([p.code, p.category, p.retryable], ['RULE_SYNTAX', 'invalid_input', false]);
  assert.match(p.remediation.action, /Fix the rule/);
});

test('re_secrets: a credential inside a URL or an e-mail address is masked there too', async () => {
  const token = 'ghp_aBcDeFgHiJkLmNoPqRsTuVwXyZ0123456789', aws = 'AKIAQWERTYUIOPASDFGH';
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U';
  const file = await write('config.txt', [
    `remote = "https://${token}@github.com/acme/private.git"`,
    `url2 = "https://api.example.io/v1/upload?AWSAccessKeyId=${aws}&Expires=1&Signature=abcdefgh123"`,
    `hook="https://x.test/cb?jwt=${jwt}"`, ''].join('\n'));
  const r = await secretsTool({ path: file, limit: 100 });
  const shown = JSON.stringify(r);
  for (const secret of [token, aws, jwt, 'abcdefgh123']) assert.ok(!shown.includes(secret), `${secret.slice(0, 8)} is not shown`);
  for (const h of r.hits.items.filter(i => i.kind === 'url' || i.kind === 'email')) assert.equal(h.redacted, true, h.value);
  const revealed = JSON.stringify(await secretsTool({ path: file, reveal: true, limit: 100 }));
  assert.ok(revealed.includes(`https://${token}@github.com`));
});

test('tool annotations: tools that can write files are not read-only; re_secrets describes its per-run ids', () => {
  for (const name of ['re_sourcemap', 're_wasm', 're_wire', 're_python', 're_lua', 're_sbom', 're_strings', 're_save', 're_decode', 're_il2cpp', 'port_trace']) {
    const t = tools.find(x => x.name === name);
    assert.equal(t.annotations.readOnlyHint, false, name);
    assert.equal(t.annotations.idempotentHint, false, name);
  }
  for (const t of tools.filter(x => x.annotations.readOnlyHint)) assert.ok(!('out' in (t.inputSchema.properties ?? {})), `${t.name} has out but is read-only`);
  const secrets = tools.find(x => x.name === 're_secrets');
  assert.doesNotMatch(secrets.description, /SHA-256/);
  assert.match(secrets.description, /per-run id/);
});
