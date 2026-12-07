// Opt-in real-provider acceptance test. Builds a disposable, source-owned
// fixture, analyzes it statically with two already configured providers, and
// compares their Evidence through the public CrossCheck dispatcher.
// No target execution, installation, or access to commercial test binaries.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { callTool } from './src/tools.mjs';

const exec = promisify(execFile);
const providers = process.argv.slice(2);
assert.equal(providers.length, 2, 'Usage: node port/verify-crosscheck.mjs ghidra hopper (or two other configured provider IDs)');
assert.equal(new Set(providers).size, 2, 'Select two different providers.');
assert.ok(providers.every(p => /^[a-z][a-z0-9-]*$/.test(p) && p !== 'auto'), 'Use explicit provider IDs.');
assert.ok(process.platform === 'linux' || process.platform === 'darwin', 'Run this C fixture verifier on Linux or macOS with cc installed.');
const root = await fs.mkdtemp(join(tmpdir(), 'reverseport-crosscheck-real-'));
const cli = fileURLToPath(new URL('../scripts/rea.mjs', import.meta.url));
const source = join(root, 'sample.c');
const target = join(root, 'sample');
const hash = async () => createHash('sha256').update(await fs.readFile(target)).digest('hex');
try {
  await fs.writeFile(source, 'volatile int sample_value = 7;\nint main(void) { return sample_value == 7 ? 0 : 1; }\n');
  await exec(process.env.REA_CC || 'cc', ['-O0', '-g', source, '-o', target], { timeout: 60000, maxBuffer: 1024 * 1024 });
  const digest = await hash();
  const sources = [];
  for (const provider of providers) {
    const { stdout } = await exec(process.execPath, [cli, 'function', target, 'main', '--provider', provider, '--detail', 'complete', '--format', 'json'], { timeout: 300000, maxBuffer: 4 * 1024 * 1024 });
    const observation = JSON.parse(stdout);
    assert.equal(observation.operation, 'analyze_function');
    assert.equal(observation.provider.id, provider);
    assert.equal(observation.subject.digest.sha256, digest);
    assert.ok(observation.normalized_result.pseudocode.trim(), provider + ' must provide real pseudocode');
    assert.equal(await hash(), digest, 'The fixture must remain unchanged.');
    const file = join(root, provider + '.json');
    await fs.writeFile(file, stdout);
    sources.push({ file });
  }
  const report = await callTool('re_crosscheck', { sources });
  assert.equal(report.subject.sha256, digest);
  assert.equal(report.summary.pairs, 1);
  assert.equal(report.pairs[0].identity, 'symbol-candidate', 'The fixture has a known main symbol; do not silently accept unresolved identity.');
  assert.equal(report.pairs[0].dimensions.length, 8);
  assert.ok(report.pairs[0].representations.pseudocode.left);
  assert.ok(report.pairs[0].representations.pseudocode.right);
  assert.deepEqual(report, await callTool('re_crosscheck', { sources: [...sources].reverse() }));
  assert.equal(report.verdict, 'not-a-semantic-equivalence-proof');
  assert.equal(await hash(), digest);
  console.log(JSON.stringify({ status: 'passed', report }, null, 2));
} finally {
  await fs.rm(root, { recursive: true, force: true });
}
