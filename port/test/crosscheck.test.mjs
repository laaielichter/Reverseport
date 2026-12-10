import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from '../server.mjs';
import { createRelay } from '../src/relay.mjs';
import { callTool, tools } from '../src/tools.mjs';

const built = existsSync(new URL('../../dist/domain/functionDossierEvidence.js', import.meta.url));
const coreTest = (name, fn) => test(name, { skip: !built }, fn);
const fixture = async (t) => {
  const { createEvidence } = await import('../../dist/domain/evidence.js');
  const { createAnalysisProfile } = await import('../../dist/domain/analysisProfile.js');
  const { createEvidenceBundle } = await import('../../dist/domain/evidenceBundle.js');
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'reverseport-crosscheck-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  let n = 0;
  const save = async value => {
    const file = path.join(dir, String(++n) + '.json');
    await fs.writeFile(file, JSON.stringify(value));
    return file;
  };
  const make = async (id, opts = {}) => {
    const provider = { id, name: id, version: '1.0' };
    const target = { path: path.join(dir, 'sample'), sha256: (opts.hash ?? 'a').repeat(64), format: 'elf', architecture: 'x86_64' };
    const profile = createAnalysisProfile(provider, { loader: 'fixture' });
    const address = opts.address ?? '0x1000';
    const name = opts.generated ? 'FUN_1000' : 'main';
    const evidence = createEvidence(target, provider, {
      operation: 'analyze_function',
      analysisProfile: profile,
      parameters: { procedure: name },
      confidence: 'derived',
      authority: 'shipped-artifact',
      result: {
        procedure: {
          name, address,
          ...(opts.omitSymbol ? {} : { symbol: { primary: true, dynamic: !!opts.generated, external: false, type: 'function', source: opts.generated ? 'default' : 'imported' } }),
          classification: null,
          body: { available: false, reason: 'fixture has no body ranges' },
          signature: 'int main(void)', locals: [],
        },
        pseudocode: opts.code ?? 'return 0;',
        assembly: ['ret'], comments: [], callers: [], callees: [],
        incoming_references: [], outgoing_references: [],
        referenced_strings: [], referenced_names: [],
        native_api: null, native_value_flow: null,
        facet_availability: {
          pseudocode: { available: true }, assembly: { available: true },
          comments: { available: true }, callers: { available: true },
          callees: { available: true }, references: { available: true },
          strings_names: { available: true }, cfg: { available: true },
        },
        basic_blocks: [{ start: address, end: '0x' + (BigInt(address) + 2n).toString(16), successors: [] }],
        limitations: [],
      },
    });
    const mapping = createEvidence(target, provider, {
      operation: 'address_to_file_offset',
      analysisProfile: opts.wrongProfile ? createAnalysisProfile(provider, { loader: 'different' }) : profile,
      parameters: { address },
      result: { address: opts.wrongAddress ? '0x9999' : address, file_offset: opts.offset ?? 32 },
    });
    const source = { file: await save(evidence) };
    if (opts.mapping) source.mappingFile = await save(mapping);
    return { source, evidence, mapping, target };
  };
  return { dir, save, make, createEvidenceBundle };
};

test('CrossCheck is registered read-only and refuses insufficient inputs before opening files', async () => {
  const tool = tools.find(t => t.name === 're_crosscheck');
  assert.ok(tool);
  assert.equal(tool.annotations.readOnlyHint, true);
  assert.equal(tool.annotations.destructiveHint, false);
  assert.equal(tool.annotations.openWorldHint, false);
  await assert.rejects(callTool('re_crosscheck', { sources: [{ file: 'missing.json' }] }), { code: 'INVALID_ARGUMENT' });
  if (process.env.CROSSCHECK_REQUIRE_CORE === '1') assert.ok(built, 'compiled evidence core must exist in the full CI build');
  if (!built) await assert.rejects(callTool('re_crosscheck', { sources: [{ file: 'a.json' }, { file: 'b.json' }] }), { code: 'ENGINE_UNAVAILABLE' });
});

coreTest('three providers produce deterministic pairwise reports, not a semantic verdict or decompiled text', async t => {
  const { make } = await fixture(t);
  const a = await make('ghidra', { code: 'return 0;' });
  const b = await make('ida', { address: '0x2000', code: 'return 1;' });
  const c = await make('hopper', { code: 'return 0;' });
  const sources = [a.source, b.source, c.source];
  const r = await callTool('re_crosscheck', { sources });
  assert.equal(r.summary.pairs, 3);
  assert.equal(r.summary.symbol_candidates, 3);
  assert.equal(r.summary.pairs_with_text_differences, 2);
  assert.equal(r.verdict, 'not-a-semantic-equivalence-proof');
  assert.equal(r.pairs[0].dimensions.length, 8);
  assert.equal(r.pairs[0].dimensions.find(x => x.dimension === 'pseudocode').status, 'unknown');
  assert.deepEqual(r, await callTool('re_crosscheck', { sources: [...sources].reverse() }));
  assert.ok(!JSON.stringify(r).includes('return 1;'));
  assert.ok(!JSON.stringify(r).includes(a.target.path));
});

coreTest('physical entry agreement handles different virtual addresses and refuses conflicting offsets', async t => {
  const { make } = await fixture(t);
  const a = await make('ghidra', { mapping: true, generated: true, offset: 24 });
  const b = await make('ida', { mapping: true, generated: true, offset: 24, address: '0x2000' });
  const c = await make('hopper', { mapping: true, generated: true, offset: 25 });
  const r = await callTool('re_crosscheck', { sources: [a.source, b.source, c.source] });
  assert.equal(r.summary.entry_offset_agreement, 1);
  assert.equal(r.summary.entry_offset_conflict, 2);
  const agreed = r.pairs.find(x => x.identity === 'entry-offset-agreement');
  assert.deepEqual(agreed.offsets, [24, 24]);
  assert.deepEqual(agreed.mapping_evidence_ids, [a.mapping.evidence_id, b.mapping.evidence_id]);
  for (const p of r.pairs.filter(x => x.identity === 'entry-offset-conflict')) {
    assert.equal(p.dimensions.length, 0);
    assert.equal(p.representations, null);
  }
});

coreTest('unknown function identity is not inferred from equal virtual addresses or generated names', async t => {
  const { make } = await fixture(t);
  for (const [left, right] of [[{ generated: true }, { generated: true }], [{}, { omitSymbol: true }]]) {
    const a = await make('ghidra', left);
    const b = await make('ida', right);
    const r = await callTool('re_crosscheck', { sources: [a.source, b.source] });
    assert.equal(r.summary.unresolved, 1);
    assert.equal(r.pairs[0].dimensions.length, 0);
    assert.equal(r.pairs[0].representations, null);
  }
});

coreTest('identity and integrity gates reject mismatched artifacts, duplicate providers, tampering and bad mappings', async t => {
  const { make, save } = await fixture(t);
  const a = await make('ghidra');
  const wrong = await make('ida', { hash: 'b' });
  const duplicate = await make('ghidra', { code: 'return 2;' });
  const badProfile = await make('ida', { mapping: true, wrongProfile: true });
  const badAddress = await make('ida', { mapping: true, wrongAddress: true });
  const tampered = await save({ ...a.evidence, normalized_result: { ...a.evidence.normalized_result, pseudocode: 'tampered' } });
  for (const source of [wrong.source, duplicate.source, badProfile.source, badAddress.source, { file: tampered }]) {
    await assert.rejects(callTool('re_crosscheck', { sources: [a.source, source] }), { code: 'INVALID_ARGUMENT' });
  }
});

coreTest('canonical bundle selection is explicit and CLI uses the same dispatcher', async t => {
  const { make, save, createEvidenceBundle } = await fixture(t);
  const a = await make('ghidra');
  const b = await make('ida', { address: '0x2000' });
  const other = await make('ghidra', { code: 'return 9;' });
  const file = await save(createEvidenceBundle([a.evidence, other.evidence, a.mapping]));
  await assert.rejects(callTool('re_crosscheck', { sources: [{ file }, b.source] }), { code: 'INVALID_ARGUMENT' });
  const sources = [{ file, evidenceId: a.evidence.evidence_id, mappingId: a.mapping.evidence_id }, b.source];
  const r = await callTool('re_crosscheck', { sources });
  assert.equal(r.sources[0].anchor.evidence_id, a.mapping.evidence_id);
  const request = await save({ sources });
  for (const entry of ['bin/reverseport.mjs', 'port/cli.mjs']) {
    const executable = fileURLToPath(new URL('../../' + entry, import.meta.url));
    const args = ['crosscheck', '--request', request];
    const cli = process.platform === 'win32'
      ? spawnSync(process.execPath, [executable, ...args], { encoding: 'utf8', timeout: 20000 })
      : spawnSync(executable, args, { encoding: 'utf8', timeout: 20000 });
    assert.ifError(cli.error);
    assert.equal(cli.status, 0, cli.stderr);
    assert.deepEqual(JSON.parse(cli.stdout), r);
  }
});

coreTest('HTTP and MCP return the same report and reject a tampered bundle', async t => {
  const { make, save, createEvidenceBundle } = await fixture(t);
  const a = await make('ghidra');
  const b = await make('ida');
  const sources = [a.source, b.source];
  const expected = await callTool('re_crosscheck', { sources });
  const tampered = structuredClone(createEvidenceBundle([b.evidence]));
  tampered.records[0].normalized_result.pseudocode = 'uncommitted pseudocode';
  const invalidSources = [a.source, { file: await save(tampered) }];

  const relay = createRelay();
  t.after(() => relay.close());
  const server = createServer({ relay });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  const base = 'http://127.0.0.1:' + server.address().port;
  const post = (route, body, headers = {}) => fetch(base + route, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
  });
  const mcp = (message, headers) => post('/mcp', { jsonrpc: '2.0', ...message }, headers);
  const initialized = await mcp({ id: 1, method: 'initialize', params: {
    protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'crosscheck-regression', version: '1' },
  } });
  assert.equal(initialized.status, 200);
  const session = initialized.headers.get('mcp-session-id');
  assert.ok(session);
  await initialized.json();
  const headers = { 'mcp-session-id': session };
  assert.equal((await mcp({ method: 'notifications/initialized' }, headers)).status, 202);
  const mcpCheck = async (id, inputs) => (await (await mcp({
    id, method: 'tools/call', params: { name: 're_crosscheck', arguments: { sources: inputs } },
  }, headers)).json()).result;

  const response = await post('/api/agent/tools/re_crosscheck', { sources });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), expected);
  assert.deepEqual((await mcpCheck(2, sources)).structuredContent, expected);
  const rejected = await post('/api/agent/tools/re_crosscheck', { sources: invalidSources });
  assert.equal(rejected.status, 400);
  const error = (await rejected.json()).error;
  assert.equal(error.code, 'INVALID_ARGUMENT');
  assert.match(error.message, /bundle .*integrity/);
  const mcpRejected = await mcpCheck(3, invalidSources);
  assert.equal(mcpRejected.isError, true);
  assert.deepEqual(mcpRejected.structuredContent.error, error);
});

coreTest('regular-file and JSON admission limits reject malformed, oversized and deeply nested inputs', async t => {
  const { make, save, dir } = await fixture(t);
  const a = await make('ghidra');
  const malformed = path.join(dir, 'malformed.json');
  const oversized = path.join(dir, 'oversized.json');
  await fs.writeFile(malformed, '{');
  await fs.writeFile(oversized, Buffer.alloc(4 * 1024 * 1024 + 1));
  let deep = {};
  for (let i = 0; i < 50; i++) deep = { nested: deep };
  const nested = await save(deep);
  for (const [file, code] of [[dir, 'NOT_A_FILE'], [malformed, 'INVALID_ARGUMENT'], [oversized, 'TOO_LARGE'], [nested, 'TOO_LARGE']]) {
    await assert.rejects(callTool('re_crosscheck', { sources: [a.source, { file }] }), { code });
  }
});
