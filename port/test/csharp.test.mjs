// re_csharp: IL back to C#. The fixture assembly is written by the test; where a .NET SDK is installed, a C# file goes
// source → assembly → C# → assembly, and both programs must print the same.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { existsSync, readdirSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { csharpTool } from '../src/csharp-tool.mjs';
import { inspectBinary } from '../src/binary.mjs';
import { gameAssembly, buildAssembly } from './clr-fixture.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'rp-csharp-'));
process.env.REVERSEPORT_HOME = path.join(dir, 'home');
test.after(() => fs.rm(dir, { recursive: true, force: true, maxRetries: 5 }));
const build = path.join(dir, 'Game'), managed = path.join(build, 'Game_Data', 'Managed'), dll = path.join(managed, 'Assembly-CSharp.dll');
await fs.mkdir(managed, { recursive: true });
await fs.writeFile(dll, gameAssembly());

test('types: lists the classes of a Unity build folder with their Unity base', async () => {
  const r = await csharpTool({ file: build });
  assert.equal(r.file, dll, 'a build folder leads to Assembly-CSharp.dll');
  assert.equal(r.assembly, 'Assembly-CSharp');
  assert.deepEqual(r.unityBases, { MonoBehaviour: 1 });
  assert.deepEqual(r.items.map(i => i.type), ['Demo.Player', 'Demo.Broken']);
});

test('source: fields, a loop, a condition and a conditional value come back as C#', async () => {
  const { source, quality } = await csharpTool({ file: dll, type: 'Player' });
  assert.match(source, /public class Player : MonoBehaviour/);
  assert.match(source, /hp -= damage;\s+if \(hp <= 0\)\s+\{\s+Debug\.Log\("player died"\);/);
  assert.match(source, /for \(int i = 0; i < values\.Length; i\+\+\)\s+\{\s+num \+= values\[i\] \+ 1;/);
  assert.match(source, /return speed \* \(on \? 1\.5f : 1f\);/);
  assert.match(source, /public int hp = 100;/);
  assert.deepEqual(quality, { methods: 3, structured: 3, withGoto: 0, notRebuilt: 0 });
  const one = await csharpTool({ file: dll, type: 'Player', member: 'Hit' });
  assert.match(one.source, /void Hit\(int damage\)/);
  assert.ok(!one.source.includes('Sum'));
});

test('a method that cannot be rebuilt says so and throws; it is never guessed', async () => {
  const r = await csharpTool({ file: dll, type: 'Broken' });
  assert.equal(r.quality.notRebuilt, 1);
  assert.deepEqual(r.notRebuilt, [{ method: 'Demo.Broken.Run', reason: 'unknown IL opcode at IL_0001' }]);
  assert.match(r.source, /throw new System\.NotImplementedException\("not decompiled"\)/);
});

test('uses: who holds a text, writes a field or calls a method', async () => {
  const text = await csharpTool({ file: dll, action: 'uses', match: 'player died' });
  assert.deepEqual(text.items, [{ in: 'Demo.Player.Hit', kind: 'text', uses: 'player died', count: 1 }]);
  const field = await csharpTool({ file: dll, action: 'uses', match: 'Player.hp' });
  assert.ok(field.items.some(i => i.in === 'Demo.Player.Hit' && i.writes) && field.items.some(i => i.in === 'Demo.Player.Hit' && !i.writes));
  await assert.rejects(csharpTool({ file: dll, action: 'uses' }), { code: 'INVALID_ARGUMENT' });
});

test('export: one file per type in a new folder, and only there', async () => {
  const out = path.join(dir, 'export'), r = await csharpTool({ file: dll, action: 'export', out });
  assert.equal(r.files, 2);
  assert.deepEqual((await fs.readdir(path.join(out, 'Demo'))).sort(), ['Broken.cs', 'Player.cs']);
  assert.equal(r.nextCall.tool, 're_symbols');
  await fs.mkdir(path.join(dir, 'mine')); await fs.writeFile(path.join(dir, 'mine', 'keep.txt'), 'x');
  await assert.rejects(csharpTool({ file: dll, action: 'export', out: path.join(dir, 'mine') }), { code: 'OUTPUT_NOT_EMPTY' });
  await assert.rejects(csharpTool({ file: dll, action: 'export', out: managed }), { code: 'INVALID_ARGUMENT' });
  assert.deepEqual(await fs.readdir(managed), ['Assembly-CSharp.dll'], 'the build itself is not touched');
});

test('damaged and foreign files give a clear error', async () => {
  const good = gameAssembly(), file = path.join(dir, 'bad.dll');
  for (let n = 0; n < good.length; n += 97) {
    await fs.writeFile(file, good.subarray(0, n));
    await assert.rejects(csharpTool({ file, action: 'types' }).then(() => { throw Object.assign(new Error('read'), { code: 'READ' }); }), e => ['BAD_FORMAT', 'READ'].includes(e.code), `cut at ${n}`);
  }
  await fs.writeFile(file, 'hello'.repeat(100));
  await assert.rejects(csharpTool({ file }), { code: 'BAD_FORMAT' });
  await assert.rejects(csharpTool({ file: path.join(dir, 'nope.dll') }), { code: 'NOT_FOUND' });
  await assert.rejects(csharpTool({ file: dll, type: 'Playr' }), { code: 'NOT_FOUND' });
});

test('a type name cannot write outside the export folder', async () => {
  const file = path.join(dir, 'evil.dll'), out = path.join(dir, 'evil-out');
  await fs.writeFile(file, buildAssembly({ name: 'Evil', types: { '../../../escape': { ns: '..', methods: { 'Run()': { il: ['ret'] } } } } }));
  const r = await csharpTool({ file, action: 'export', out });
  assert.equal(r.files, 1);
  assert.ok(!existsSync(path.join(dir, 'escape.cs')) && !existsSync(path.join(dir, '..', 'escape.cs')));
});

test('re_binary points a .NET file at re_csharp', async () => {
  assert.match((await inspectBinary({ file: dll })).next, /^re_csharp /);
});

// ------------------------------------------------------------------------------------------------ with a .NET SDK
function sdk() {
  const run = args => { const r = spawnSync('dotnet', args, { encoding: 'utf8', timeout: 60000 }); return r.status === 0 ? r.stdout.trim().split('\n') : []; };
  const last = (rows, re) => { for (const row of rows.reverse()) { const m = re.exec(row.trim()); if (m) return m; } return null; };
  const s = last(run(['--list-sdks']), /^(\d+)(\S*) \[(.+)\]$/), r = last(run(['--list-runtimes']), /^Microsoft\.NETCore\.App ((\d+)\.\S+) \[(.+)\]$/);
  if (!s || !r || Number(s[1]) < 8) return null;
  const csc = path.join(s[3], s[1] + s[2], 'Roslyn', 'bincore', 'csc.dll'), refs = path.join(r[3], r[1]);
  return existsSync(csc) && existsSync(refs) ? { csc, refs, version: r[1], tfm: `net${r[2]}.0` } : null;
}
const net = sdk();

test('round trip: compile, decompile, compile again; both programs print the same', { skip: net ? false : 'no .NET SDK here' }, async t => {
  const refs = readdirSync(net.refs).filter(n => /^(System|Microsoft|mscorlib|netstandard).*\.dll$/.test(n) && !/Native/.test(n)).map(n => `-r:${path.join(net.refs, n)}`);
  const config = path.join(dir, 'run.json'); await fs.writeFile(config, JSON.stringify({ runtimeOptions: { tfm: net.tfm, framework: { name: 'Microsoft.NETCore.App', version: net.version } } }));
  const compile = async (out, opts, files) => { const rsp = `${out}.rsp`; await fs.writeFile(rsp, ['-nologo', '-nostdlib', '-langversion:latest', '-unsafe', '-warn:0', `-out:"${out}"`, ...opts, ...refs.map(x => `-r:"${x.slice(3)}"`), ...files.map(f => `"${f}"`)].join('\n')); const r = spawnSync('dotnet', ['exec', net.csc, '-noconfig', `@${rsp}`], { encoding: 'utf8', timeout: 120000 }); assert.equal(r.status, 0, `${path.basename(out)} must compile:\n${r.stdout.split('\n').filter(l => / error /.test(l)).slice(0, 10).join('\n')}`); };
  const run = file => execFileSync('dotnet', ['exec', '--runtimeconfig', config, file], { encoding: 'utf8', timeout: 60000 });
  for (const [name, opts] of [['release', ['-optimize+']], ['debug', ['-optimize-', '-debug:full']]]) {
    await t.test(name, async () => {
      const first = path.join(dir, `${name}.dll`), again = path.join(dir, `${name}-again.dll`), out = path.join(dir, `${name}-cs`);
      await compile(first, opts, [path.join(HERE, 'fixtures', 'csharp', 'Sample.cs')]);
      const r = await csharpTool({ file: first, action: 'export', out, refs: [net.refs] });
      assert.equal(r.quality.notRebuilt, 0, JSON.stringify(r.notRebuilt));
      const files = (await fs.readdir(out, { recursive: true })).filter(f => f.endsWith('.cs')).map(f => path.join(out, f));
      await compile(again, ['-optimize+'], files);
      assert.equal(run(again), run(first));
    });
  }
});
