// The profile table in the docs says how many tools each profile lists; these numbers come from the code.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { tools } from '../src/tools.mjs';
import { PROFILES, CORE_ENGINE_TOOLS, SPECIALISED } from '../src/relay.mjs';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const ALWAYS = 2; // set_tool_profile, run_batch
const WITH_ENGINE = 2; // engine_tools, engine_call
const listed = tools.length - SPECIALISED.length; // the default profile leaves the tools for one narrow job to re_discover

test('the profile table matches what each profile lists', async () => {
  const compactLocal = PROFILES.compact.local.length;
  const compactEngine = PROFILES.compact.tools.split(',').length;
  const expected = {
    compact: [compactLocal, compactEngine, compactLocal + compactEngine + ALWAYS + WITH_ENGINE, compactLocal + ALWAYS],
    standard: [listed, CORE_ENGINE_TOOLS.length, listed + CORE_ENGINE_TOOLS.length + ALWAYS + WITH_ENGINE, listed + ALWAYS],
  };
  for (const file of ['docs/connect-any-agent.md', 'docs/connect-any-agent.nl.md']) {
    const text = await fs.readFile(path.join(REPO, file), 'utf8');
    for (const [profile, numbers] of Object.entries(expected)) {
      const row = text.split('\n').find(l => l.startsWith(`| \`${profile}\``));
      assert.ok(row, `${file}: a row for ${profile}`);
      assert.deepEqual(row.match(/\d+/g).map(Number), numbers, `${file}: ${profile} row`);
    }
  }
});

test('the README counts unique tools for the standard profile', async () => {
  const local = new Set(tools.map(t => t.name));
  assert.equal(local.size, tools.length, 'duplicate local tool name');
  const readme = await fs.readFile(path.join(REPO, 'README.md'), 'utf8');
  const section = readme.split('## Tools and skills\n')[1]?.split('\n## ')[0];
  const counts = section?.match(/(\d+) tools of its own[\s\S]*?sees (\d+) tools, or (\d+) with/);
  assert.ok(counts, 'standard profile counts in the README');
  for (const name of SPECIALISED) assert.ok(local.has(name), `${name} is a tool`);
  const withoutEngine = listed + ALWAYS;
  assert.ok(withoutEngine + CORE_ENGINE_TOOLS.length + WITH_ENGINE <= 100, 'some clients stop at 100 tools');
  assert.deepEqual(counts.slice(1).map(Number), [local.size, withoutEngine, withoutEngine + CORE_ENGINE_TOOLS.length + WITH_ENGINE]);
});
