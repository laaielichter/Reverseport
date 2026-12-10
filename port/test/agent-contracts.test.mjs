import test from 'node:test';
import assert from 'node:assert/strict';
import { callTool, prepareToolCall, tools } from '../src/tools.mjs';
import { formatTools, FORMATS } from '../src/agent.mjs';
import { spawnSync } from 'node:child_process';

test('discovery pages cover the local inventory without loading schemas', async () => {
  const names = [];
  let offset = 0;
  do {
    const page = await callTool('re_discover', { offset, limit: 7 });
    assert.equal(page.scope, 'local');
    assert.ok(page.items.every(t => !('inputSchema' in t)));
    names.push(...page.items.map(t => t.name));
    offset = page.nextOffset;
  } while (offset !== null);
  assert.deepEqual(names, tools.map(t => t.name));
  const filtered = await callTool('re_discover', { query: 'shader', readOnly: true });
  assert.ok(filtered.items.every(t => t.annotations.readOnlyHint));
  assert.equal((await callTool('re_discover', { query: 'nonexistent-xyz' })).total, 0);
});

test('preflight shares execution admission, preserves mixed outcomes and never executes writes', async () => {
  const calls = [
    { tool: 're_scan', arguments: { path: '/does/not/exist', limit: '2' } },
    { tool: 're_scene', arguments: {} },
    { tool: 'port_write', arguments: {} },
    { tool: 'not_a_tool', arguments: {} },
    { tool: 're_discover', arguments: { limit: '2', readOnly: 'true' } },
    { tool: 're_discover', arguments: { limit: 0 } },
  ];
  const result = await callTool('re_preflight', { calls });
  assert.equal(result.executed, false);
  assert.equal(result.valid, false);
  for (const [i, c] of calls.entries()) {
    try {
      const prepared = prepareToolCall(c.tool, c.arguments);
      assert.equal(result.results[i].valid, true);
      assert.deepEqual(result.results[i].arguments, prepared.input);
      assert.deepEqual(result.results[i].adjusted, prepared.adjusted);
    } catch (e) {
      assert.equal(result.results[i].valid, false);
      assert.equal(result.results[i].error.code, e.code);
      assert.ok(result.results[i].error.remediation.action);
    }
  }
  assert.deepEqual(result.results[4].arguments, { limit: 2, readOnly: true });
  const write = tools.find(t => t.name === 'port_material');
  const checked = await callTool('re_preflight', { calls: [{ tool: write.name, arguments: { path: '/missing', out: '/missing-output' } }] });
  assert.equal(checked.valid, true);
  assert.equal(checked.results[0].annotations.readOnlyHint, false);
});

test('selected contracts match canonical adapters in every format and preserve selection order', async () => {
  const names = ['re_preflight', 're_scan'];
  for (const format of FORMATS) {
    const result = await callTool('re_contract', { names, format });
    assert.deepEqual(result.definitions, formatTools(names.map(n => tools.find(t => t.name === n)), format));
  }
  await assert.rejects(callTool('re_contract', { names: ['re_scan', 'missing'] }), { code: 'UNKNOWN_TOOL' });
  await assert.rejects(callTool('re_preflight', { calls: [] }), { code: 'INVALID_ARGUMENT' });
  await assert.rejects(callTool('re_contract', { names: ['re_scan'], format: 'missing' }), { code: 'INVALID_ARGUMENT' });
});

test('public CLI exposes discovery, preflight and contract export without a built engine', () => {
  for (const [name, args] of [
    ['re_discover', { query: 'scan' }],
    ['re_preflight', { calls: [{ tool: 're_scene', arguments: { file: '/missing' } }] }],
    ['re_contract', { names: ['re_scan'], format: 'responses' }],
  ]) {
    const p = spawnSync(process.execPath, ['bin/reverseport.mjs', name, '--args', JSON.stringify(args)], { encoding: 'utf8' });
    assert.equal(p.status, 0, p.stderr || p.stdout);
    assert.equal(JSON.parse(p.stdout).scope, 'local');
  }
});
