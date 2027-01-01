import test from 'node:test';
import assert from 'node:assert/strict';
import { benchmark, createLab } from '../src/trace-lab.mjs';

test('trace lab supports reset, terminal rejection and bounded episodes', () => {
  const lab = createLab();
  assert.throws(() => lab.reset(-1), /seed/);
  const initial = lab.reset(15);
  assert.throws(() => lab.step('other'), /action/);
  assert.equal(lab.step('accept').reward, -1);
  assert.throws(() => lab.step('accept'), /Reset/);
  assert.deepEqual(lab.reset(15), initial);
  for (let i = 0; i < 5; i++) assert.equal(lab.step('restore-scale').truncated, false);
  assert.equal(lab.step('restore-scale').truncated, true);
  assert.equal(lab.reset(0).passed, true);
  assert.equal(lab.step('accept').success, true);
});

test('each fault combination is recoverable and no initial fault receives a false acceptance', () => {
  const lab = createLab();
  for (let seed = 0; seed < 16; seed++) {
    assert.equal(lab.reset(seed).passed, seed === 0);
    assert.equal(lab.step('accept').success, seed === 0);
    lab.reset(seed);
    for (const action of ['sync-health', 'record-all', 'finish-run', 'restore-scale']) lab.step(action);
    assert.equal(lab.step('accept').success, true);
  }
});

test('learned trace policy improves on a frozen initial policy on held-out seeds', () => {
  const { before, after } = benchmark();
  assert.equal(after.acceptedCorrectly, after.episodes);
  assert.ok(after.acceptedCorrectly > before.acceptedCorrectly);
  assert.ok(after.meanSteps < 5, 'blindly applying all four repairs and accepting takes five steps');
});
