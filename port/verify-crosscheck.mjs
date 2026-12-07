// Opt-in acceptance test using two configured providers and a source-owned fixture.
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { hasStableNativeSymbol } from '../dist/domain/native/nativeSymbol.js';
import { callTool } from './src/tools.mjs';

const exec = promisify(execFile);
const providers = process.argv.slice(2);
assert.equal(providers.length, 2, 'Usage: node port/verify-crosscheck.mjs ghidra hopper (or two other configured provider IDs)');
assert.equal(new Set(providers).size, 2, 'Select two different providers.');
assert.ok(providers.every(p => /^[a-z][a-z0-9-]*$/.test(p) && p !== 'auto'), 'Use explicit provider IDs.');
const linux = process.platform === 'linux';
assert.ok(linux || process.platform === 'darwin', 'Run this C fixture verifier on Linux or macOS with cc installed.');
const root = await fs.mkdtemp(join(tmpdir(), 'reverseport-crosscheck-real-'));
const cli = fileURLToPath(new URL('../scripts/rea.mjs', import.meta.url));
const reverseport = fileURLToPath(new URL('../bin/reverseport.mjs', import.meta.url));
const source = join(root, 'sample.c');
const target = join(root, 'sample');
const hash = data => createHash('sha256').update(data).digest('hex');
const hashTarget = async () => hash(await fs.readFile(target));
const runJson = async (entry, args) => JSON.parse((await exec(process.execPath, [entry, ...args], {
  timeout: 300000, maxBuffer: 4 * 1024 * 1024,
})).stdout);
const save = async (name, value) => {
  const file = join(root, name + '.json');
  await fs.writeFile(file, JSON.stringify(value));
  return file;
};

// The non-PIE ELF fixture has a unique linked main and executable file-backed segment.
// Read the compiler output independently of any REA provider or CrossCheck.
async function elfEntry() {
  const { stdout } = await exec(process.env.REA_READELF || 'readelf', ['-W', '-l', '-s', target], {
    timeout: 10000, maxBuffer: 1024 * 1024, env: { ...process.env, LC_ALL: 'C' },
  });
  const names = [...stdout.matchAll(/^\s*\d+:\s+([0-9a-f]+)\s+\d+\s+FUNC\s+\S+\s+\S+\s+\d+\s+main$/gm)];
  assert.equal(names.length, 1, 'Expected one defined ELF function symbol named main.');
  const address = BigInt('0x' + names[0][1]);
  const offsets = [];
  for (const [, file, virtual, size, flags] of stdout.matchAll(/^\s*LOAD\s+(0x[0-9a-f]+)\s+(0x[0-9a-f]+)\s+0x[0-9a-f]+\s+(0x[0-9a-f]+)\s+0x[0-9a-f]+\s+([RWE ]+)\s+0x[0-9a-f]+$/gm)) {
    const delta = address - BigInt(virtual);
    if (flags.includes('E') && delta >= 0n && delta < BigInt(size)) offsets.push(Number(BigInt(file) + delta));
  }
  assert.equal(offsets.length, 1, 'Expected one executable, file-backed LOAD segment for main.');
  assert.ok(Number.isSafeInteger(offsets[0]));
  return { address: '0x' + address.toString(16), file_offset: offsets[0] };
}

try {
  await fs.writeFile(source, 'volatile int sample_value = 7;\nint main(void) { return sample_value == 7 ? 0 : 1; }\n');
  await exec(process.env.REA_CC || 'cc', ['-O0', '-g', ...(linux ? ['-fno-pie', '-no-pie'] : []), source, '-o', target], {
    timeout: 60000, maxBuffer: 1024 * 1024,
  });
  const digest = await hashTarget();
  const entry = linux ? await elfEntry() : null;
  const collected = [];
  for (const provider of providers) {
    const observation = await runJson(cli, ['function', target, 'main', '--provider', provider, '--detail', 'complete', '--format', 'json']);
    assert.equal(observation.operation, 'analyze_function');
    assert.equal(observation.provider.id, provider);
    assert.equal(observation.subject.digest.sha256, digest);
    assert.ok(observation.normalized_result.pseudocode.trim(), provider + ' must provide real pseudocode');
    const procedure = observation.normalized_result.procedure;
    const source = { file: await save(provider, observation) };
    if (entry) {
      assert.equal(procedure.name, 'main', provider + ' must return the fixture function');
      assert.equal(BigInt(procedure.address), BigInt(entry.address), provider + ' entry differs from the ELF symbol');
      if (provider === 'ghidra') {
        const mapping = await runJson(cli, ['address-to-file-offset', target, procedure.address, '--provider', provider, '--format', 'json']);
        assert.equal(mapping.operation, 'address_to_file_offset');
        assert.equal(mapping.normalized_result.file_offset, entry.file_offset);
        assert.equal(mapping.analysis_profile.digest, observation.analysis_profile.digest);
        source.mappingFile = await save(provider + '-mapping', mapping);
      }
    }
    assert.equal(await hashTarget(), digest, 'The fixture must remain unchanged.');
    collected.push({ observation, procedure, source });
  }

  const sources = collected.map(item => item.source);
  const report = await callTool('re_crosscheck', { sources });
  const [left, right] = collected;
  const symbolCandidate = left.procedure.name === right.procedure.name &&
    collected.every(({ procedure }) => hasStableNativeSymbol(procedure.name, procedure.symbol));
  assert.ok(entry || symbolCandidate, 'A verified ELF entry or retained named-symbol correspondence is required.');
  assert.equal(report.subject.sha256, digest);
  assert.equal(report.summary.pairs, 1);
  const pair = report.pairs[0];
  assert.equal(pair.identity, symbolCandidate ? 'symbol-candidate' : 'unresolved');
  for (const { observation, source } of collected) {
    const reported = report.sources.find(item => item.provider.id === observation.provider.id);
    assert.equal(reported.evidence_id, observation.evidence_id);
    assert.equal(reported.profile_digest, observation.analysis_profile.digest);
    assert.equal(reported.anchor?.file_offset ?? null, source.mappingFile ? entry.file_offset : null);
  }
  if (symbolCandidate) {
    assert.equal(pair.dimensions.length, 8);
    for (const [index, side] of ['left', 'right'].entries()) {
      const { observation } = collected.find(item => item.observation.provider.id === pair.providers[index]);
      assert.equal(pair.representations.pseudocode[side].sha256, hash(observation.normalized_result.pseudocode));
    }
  } else {
    assert.deepEqual(pair.dimensions, []);
    assert.equal(pair.representations, null);
  }

  assert.deepEqual(report, await callTool('re_crosscheck', { sources: [...sources].reverse() }));
  assert.deepEqual(report, await runJson(reverseport, ['crosscheck', '--request', await save('request', { sources })]));
  const tampered = structuredClone(right.observation);
  tampered.normalized_result.pseudocode += '\n/* altered after capture */';
  const altered = { ...right.source, file: await save('tampered', tampered) };
  await assert.rejects(callTool('re_crosscheck', { sources: [left.source, altered] }), { code: 'INVALID_ARGUMENT' });
  assert.equal(report.verdict, 'not-a-semantic-equivalence-proof');
  assert.equal(await hashTarget(), digest);
  console.log(JSON.stringify({ status: 'passed', independently_verified_elf_entry: entry, report }, null, 2));
} finally {
  await fs.rm(root, { recursive: true, force: true });
}
