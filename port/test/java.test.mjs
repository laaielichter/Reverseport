// re_java: Java class files and Android code back to Java. Small files are written by the test; where a JDK is
// installed, a Java file goes source → class files → Java → class files, and both programs must print the same.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { tempDir, buildZip, buildAxml, buildArsc } from './helpers.mjs';
import { buildClass, buildDex, appDex } from './java-fixture.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url)), dir = await tempDir('rp-java-');
process.env.REVERSEPORT_HOME = path.join(dir, 'home');
test.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }));
const { javaTool } = await import('../src/java-tool.mjs');
const put = async (rel, data) => { const f = path.join(dir, rel); await fs.mkdir(path.dirname(f), { recursive: true }); await fs.writeFile(f, data); return f; };

const manifest = buildAxml({ name: 'manifest', attrs: [{ name: 'package', string: 'com.example.game' }], children: [{ name: 'application', attrs: [], children: [{ name: 'activity', attrs: [{ name: 'name', resId: 0x01010003, string: '.MainActivity' }], children: [{ name: 'intent-filter', attrs: [], children: [
  { name: 'action', attrs: [{ name: 'name', resId: 0x01010003, string: 'android.intent.action.MAIN' }], children: [] }, { name: 'category', attrs: [{ name: 'name', resId: 0x01010003, string: 'android.intent.category.LAUNCHER' }], children: [] }] }] }] }] });
const arsc = buildArsc({ types: [{ name: 'string', configs: [{ entries: { 0: { key: 'app', string: 'Game' } } }] }, { name: 'id', configs: [{ entries: { 0: { key: 'x', bool: true } } }] }, { name: 'layout', configs: [{ entries: { 0: { key: 'main_screen', string: 'res/layout/main_screen.xml' } } }] }] });
const apk = await put('game.apk', buildZip({ 'AndroidManifest.xml': manifest, 'resources.arsc': arsc, 'classes.dex': appDex(), 'assets/bin/Data/Managed/Assembly-CSharp.dll': Buffer.from('MZ') }));
const pick = { name: 'pick', desc: '(I)I', flags: 9, locals: 1, code: Buffer.from([0x1a, 0x06, 0xa4, 0x00, 0x05, 0x1a, 0xac, 0x06, 0xac]) }; // a > 3 ? a : 3
const demo = buildClass({ name: 'demo/Demo', methods: [pick, { name: 'odd', desc: '()V', flags: 9, code: Buffer.from([0xcb, 0xb1]) }] });

test('types: an APK lists its own classes with the Android base, and says where the game logic is', async () => {
  const r = await javaTool({ file: apk });
  assert.equal(r.package, 'com.example.game');
  assert.equal(r.startsAt, 'com.example.game.MainActivity');
  const text = JSON.stringify(r);
  assert.match(text, /com\.example\.game\.MainActivity/); assert.match(text, /Activity/);
  assert.doesNotMatch(text, /"androidx\.core\.Helper"/, 'libraries are left out');
  assert.match(r.notes.join(' '), /Unity \(Mono\)/);
  assert.match(JSON.stringify(await javaTool({ file: apk, libraries: true })), /androidx\.core\.Helper/);
});

test('source: DEX code with a field, a branch, a text and a resource name', async () => {
  const r = await javaTool({ file: apk, type: 'MainActivity' });
  assert.equal(r.quality.notRebuilt, 0);
  assert.match(r.source, /public class MainActivity extends Activity/);
  assert.match(r.source, /super\.onCreate\(bundle\);\n\s+(this\.)?setContentView\(0x7f030000 \/\* R\.layout\.main_screen \*\/\);/);
  const one = await javaTool({ file: apk, type: 'com.example.game.MainActivity', member: 'hit' });
  assert.equal(one.matched, 1);
  assert.match(one.source, /this\.health -= \w+;\n\s+if \(this\.health < 0\) \{\n\s+this\.health = 0;\n\s+(this\.)?setTitle\("game over"\);\n\s+\}\n\s+return this\.health;/);
});

test('uses: finds a text and a call', async () => {
  for (const match of ['game over', 'setContentView']) { const r = await javaTool({ file: apk, action: 'uses', match }); assert.match(JSON.stringify(r), match === 'game over' ? /hit/ : /onCreate/); }
});

test('a class file: a value picked by a branch; unknown bytecode is said, never guessed', async () => {
  const file = await put('Demo.class', demo), r = await javaTool({ file, type: 'Demo' });
  assert.match(r.source, /package demo;/);
  assert.match(r.source, /static int pick\(int \w+\)/); assert.match(r.source, /> 3/);
  assert.deepEqual(r.quality, { methods: 2, rebuilt: 1, notRebuilt: 1 });
  assert.match(r.source, /void odd\(\) \{[\s\S]*throw new /);
  assert.equal(r.notRebuilt.length, 1);
});

test('export: one file per type in a new folder, never over yours', async () => {
  const jar = await put('lib.jar', buildZip({ 'demo/Demo.class': demo, 'demo/Other.class': buildClass({ name: 'demo/Other', methods: [pick] }) })), out = path.join(dir, 'export');
  const r = await javaTool({ file: jar, action: 'export', out });
  assert.equal(r.files, 2);
  assert.deepEqual((await fs.readdir(path.join(out, 'demo'))).sort(), ['Demo.java', 'Other.java']);
  assert.equal(r.nextCall.tool, 're_symbols');
  const mine = path.dirname(await put('mine/keep.txt', 'x'));
  await assert.rejects(javaTool({ file: jar, action: 'export', out: mine }), { code: 'OUTPUT_NOT_EMPTY' });
});

test('a class name cannot write outside the export folder', async () => {
  const file = await put('evil/evil.class', buildClass({ name: '../../../escape', methods: [pick] })), out = path.join(dir, 'evil-out');
  await javaTool({ file, action: 'export', out }).catch(e => assert.equal(typeof e.code, 'string', e.stack));
  const all = await fs.readdir(dir, { recursive: true });
  for (const f of all.filter(f => /escape/.test(f))) assert.ok(f.startsWith('evil-out'), f);
  for (const up of ['..', '../..']) assert.ok(!existsSync(path.join(dir, up, 'escape.java')));
});

test('damaged, foreign and changed files give a clear error, never a crash', async () => {
  const known = e => { assert.ok(['BAD_FORMAT', 'NOT_FOUND', 'TOO_LARGE'].includes(e.code), e.stack); };
  for (const [name, good] of [['cut.class', demo], ['cut.dex', appDex()]]) for (let n = 0; n < good.length; n += 23) await javaTool({ file: await put(name, good.subarray(0, n)), action: 'export', out: path.join(dir, 'cut-out') }).catch(known);
  let seed = 7; const next = m => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) % m;
  for (const [name, good] of [['bent.class', demo], ['bent.dex', appDex()]]) for (let i = 0; i < 150; i++) {
    const b = Buffer.from(good); for (let k = 0; k < 3; k++) b[8 + next(b.length - 8)] = next(256);
    await javaTool({ file: await put(name, b), action: 'export', libraries: true, out: path.join(dir, 'bent-out') }).catch(known);
  }
  await assert.rejects(javaTool({ file: await put('text.apk', 'hello'.repeat(50)) }), { code: 'BAD_FORMAT' });
  await assert.rejects(javaTool({ file: path.join(dir, 'nope.apk') }), { code: 'NOT_FOUND' });
  await assert.rejects(javaTool({ file: apk, type: 'MainActivty' }), { code: 'NOT_FOUND' });
  await assert.rejects(javaTool({ file: await put('empty.apk', buildZip({ 'lib/arm64-v8a/libil2cpp.so': Buffer.from('x') })) }), e => e.code === 'NOT_FOUND' && /IL2CPP/.test(e.message));
});

test('re_binary and re_archive point at re_java', async () => {
  const { inspectBinary } = await import('../src/binary.mjs'), { callTool } = await import('../src/tools.mjs');
  assert.match((await inspectBinary({ file: await put('classes.dex', appDex()) })).next, /re_java/);
  assert.match(JSON.stringify(await callTool('re_archive', { file: apk })), /re_java/);
});

test('every profile lists re_java, and the command line has a word for it', async () => {
  const { createRelay, PROFILES } = await import('../src/relay.mjs'), { ALIASES, parseArgs } = await import('../cli.mjs');
  for (const profile of Object.keys(PROFILES)) { const relay = createRelay({}, { engine: false, profile }); try { assert.ok(relay.listTools().some(t => t.name === 're_java'), profile); } finally { relay.close(); } }
  assert.equal(ALIASES.java, 're_java');
  assert.deepEqual(parseArgs('re_java', ['game.apk', 'Player', '--member', 'hit']), { file: 'game.apk', type: 'Player', member: 'hit' });
});

// ------------------------------------------------------------------------------------------------ with a JDK
const env = { ...process.env, JAVA_TOOL_OPTIONS: '', _JAVA_OPTIONS: '' }, javac = spawnSync('javac', ['-version'], { encoding: 'utf8', env, timeout: 60000 });

test('round trip: compile, decompile, compile again; both programs print the same', { skip: javac.status === 0 ? false : 'no JDK here' }, async t => {
  const compile = (out, opts, files) => { const r = spawnSync('javac', ['-nowarn', '-encoding', 'UTF-8', ...opts, '-d', out, ...files], { encoding: 'utf8', env, timeout: 120000 }); assert.equal(r.status, 0, `${path.basename(out)} must compile:\n${r.stderr.split('\n').slice(0, 20).join('\n')}`); };
  const run = cp => execFileSync('java', ['-cp', cp, 'Sample'], { encoding: 'utf8', env, timeout: 60000, stdio: ['ignore', 'pipe', 'inherit'] });
  for (const [name, opts] of [['plain', []], ['debug', ['-g']], ['java8', ['-source', '8', '-target', '8']]]) await t.test(name, async () => {
    const first = path.join(dir, `${name}-1`), again = path.join(dir, `${name}-2`), out = path.join(dir, `${name}-src`);
    await fs.mkdir(first); await fs.mkdir(again);
    compile(first, opts, [path.join(HERE, 'fixtures', 'java', 'Sample.java')]);
    const r = await javaTool({ file: first, action: 'export', out });
    assert.equal(r.quality.notRebuilt, 0, JSON.stringify(r.notRebuilt));
    compile(again, opts, [path.join(out, 'Sample.java')]);
    assert.equal(run(again), run(first));
  });
});
