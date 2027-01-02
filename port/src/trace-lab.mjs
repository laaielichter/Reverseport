// A finite diagnostic environment. Policies see comparison evidence, never the simulator's fault flags.
import { compareSamples } from './trace.mjs';

export const actions = Object.freeze(['record-all', 'finish-run', 'restore-scale', 'sync-health', 'accept']);
const rules = [{ property: 'hp', mode: 'step', tolerance: 0 }];
const trace = (tickRate, ticks) => ({ tickRate, ticks, rateDeclared: true });

export function createLab() {
  let original, faults, remaining, done = true;
  function observe() {
    const stride = faults & 1 ? 2 : 1;
    const end = original.ticks.length - (faults & 2 ? 2 : 0);
    const ticks = [];
    for (let i = 0; i < end; i += stride) {
      const row = original.ticks[i];
      ticks.push({ x: row.x * (faults & 4 ? 100 : 1), hp: (faults & 8) && i ? original.ticks[i - 1].hp : row.hp });
    }
    const candidate = trace(original.tickRate / stride, ticks);
    const report = compareSamples(original, candidate, ['x', 'hp'], { strict: true, rules });
    return { blockers: report.coverage.blockers, failing: report.failing, passed: report.passed, remaining };
  }
  function reset(seed) {
    if (!Number.isInteger(seed) || seed < 0 || seed > 0xffffffff) throw new RangeError('Expected a uint32 seed');
    faults = seed % 16;
    const variant = Math.floor(seed / 16);
    const length = 11 + 2 * (variant % 20);
    const hit = 1 + (variant % (length - 4));
    original = trace([30, 60, 120][variant % 3], Array.from({ length }, (_, i) =>
      ({ x: (i + 1) * (1 + variant % 13), hp: i < hit ? 10 : 9 })));
    done = false;
    remaining = 6;
    return observe();
  }
  function step(action) {
    if (done) throw new Error('Reset before stepping');
    const index = actions.indexOf(action);
    if (index < 0) throw new RangeError('Unknown action');
    const terminated = action === 'accept';
    if (!terminated) faults &= ~(1 << index);
    const truncated = --remaining === 0 && !terminated;
    done = terminated || truncated;
    const observation = observe();
    // Independent simulator oracle. A passing prefix alone cannot earn acceptance.
    const success = terminated && faults === 0;
    return { observation, terminated, truncated, success, reward: success ? 1 : done ? -1 : -0.05 };
  }
  return { reset, step };
}

// Tabular Q-learning over evidence categories. No seed, raw trace or oracle state enters the policy.
export function benchmark() {
  let state = 173;
  const random = () => (state = (Math.imul(state, 1664525) + 1013904223) >>> 0) / 4294967296;
  const q = new Map(), lab = createLab();
  const key = o => JSON.stringify([o.blockers, o.failing]);
  const values = o => q.get(key(o)) ?? actions.map(() => 0);
  function episode(seed, train) {
    let obs = lab.reset(seed);
    for (let steps = 1; ; steps++) {
      const row = values(obs);
      const i = train && random() < 0.25 ? Math.floor(random() * actions.length) : row.indexOf(Math.max(...row));
      const r = lab.step(actions[i]);
      const done = r.terminated || r.truncated;
      if (train) {
        const target = r.reward + (done ? 0 : 0.95 * Math.max(...values(r.observation)));
        row[i] += 0.3 * (target - row[i]);
        q.set(key(obs), row);
      }
      if (done) return { steps, success: r.success };
      obs = r.observation;
    }
  }
  function evaluate() {
    const runs = Array.from({ length: 160 }, (_, i) => episode(16000 + i, false));
    return { episodes: runs.length, acceptedCorrectly: runs.filter(r => r.success).length,
      meanSteps: runs.reduce((sum, r) => sum + r.steps, 0) / runs.length };
  }
  const before = evaluate();
  for (let i = 0; i < 2048; i++) episode(Math.floor(random() * 512), true);
  return { before, after: evaluate(), trainingEpisodes: 2048, policy: Object.fromEntries([...q].map(([k, row]) =>
    [k, actions[row.indexOf(Math.max(...row))]])) };
}
