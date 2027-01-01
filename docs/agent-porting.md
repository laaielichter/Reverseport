# Let an agent run a port

This page is for a port that takes more than one session or more than one agent. For a first port, start with the
[prompts](prompts-to-try.md) or the [Godot to three.js walkthrough](walkthrough-godot-to-threejs.md).

## Run a port in steps

Ten tools let an agent plan a port, work through it and pick it up again later.
Estimate the work before writing a project. With
`--apply`, ReversePort creates a plan and advances up to five automated tasks in this example.

```bash
npx --yes reverseport port_simulate --source ./Game --to godot
npx --yes reverseport port_autopilot --source ./Game --to godot --limit 5 --apply
```

Keep the returned `planId`. Resume with `port_autopilot --planId "$PLAN" --apply`. A new source-based run
creates a separate plan. The runner checkpoints each copy, supported scene conversion and GDScript
draft. It stops for manual translation, unresolved dependencies, draft review, errors or a step limit.
Check `stop`, `remaining`, `verification` and `compilation.unchecked`. A pass covers the requested checks only.
Build and run the output in the target engine before delivery.

| MCP tool          | How to use it                                                                                                                                                                                                                      |
| ----------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `port_simulate`   | Compare targets by estimated copies, conversions, drafts, manual units, collisions and cycles.                                                                                                                                     |
| `port_coordinate` | Claim a ready unit with `{planId, action:"claim", agent:"A"}`. Repeat with the unit to renew. Pass the same agent on writes and release when done.                                                                                 |
| `port_context`    | Request one unit with a literal `focus` and a source character `budget`. Excerpts include original line numbers, dependency status and matching examples.                                                                          |
| `port_memory`     | Append a decision, failure, assumption or question using `text`. Retrieve recent entries with `query` or filter by unit.                                                                                                           |
| `port_checkpoint` | Save up to 128 files and 32 MiB for a unit. Preview `{planId,unit,action:"restore",id}` before adding `apply:true`. A restore creates an undo snapshot.                                                                            |
| `port_repair`     | Try bounded, unique text replacements against JSON or JavaScript script syntax. Preview C# CS1002 suggestions with the compiler diagnostic. External fixes require the preview hash and recompilation. Applied fixes stay partial. |
| `port_learn`      | Record source and target snippets after static verification with caller-supplied test evidence. Matching examples appear across local plans for the same engine pair. Review each suggestion.                                      |
| `port_testgen`    | Pass a baseline trace to generate a replay pinned to its SHA-256. Add a candidate to test duration, coverage and error. Add planId and unit for a source inventory and supported engine logger.                                    |
| `port_visual`     | Compare equal-size 8-bit RGB/RGBA noninterlaced PNGs up to 9 MP and 32 MiB each. Inspect changed pixel counts, bounds and the worst 64-pixel tiles.                                                                                |
| `port_autopilot`  | Combine planning, conversion, verification and optional local syntax repair. Pass `trace:{baseline,candidate}` and `screenshots:{a,b}` for recorded comparisons.                                                                   |

Agent names are cooperative labels. Claims expire after 30 minutes by default. Keep writes on the CLI/MCP/HTTP
tool surface and retry `PLAN_BUSY` after the active writer finishes. After a crash, confirm the writer exited
before removing its empty `writer.lock` directory. Notes, examples and checkpoints persist locally under
`REVERSEPORT_HOME` (default `~/.reverseport`). Include only snippets suitable for reuse in other local projects.
The tools do not execute the project's scripts or run the target engine.

## Choose a task and check the timing

Start with the plan ID from `reverseport plan ./Game --to godot`. Replace the example unit IDs with IDs or
source/target paths from your plan. These three `port_status` views read the saved graph without marking work started.

```bash
reverseport status "$PLAN" --view ready --limit 5
reverseport status "$PLAN" --view route --unit u004
reverseport status "$PLAN" --view impact --unit u003
```

- **ready** lists pending or partial units whose prerequisites are done or skipped. Each has a scoped
  `nextCall` that an agent can use directly. Coordinate assignments and serialize writes. The view reserves nothing.
- **route** narrows a large plan to the open prerequisites and goal, in dependency order. For example, if
  u004 needs u003, start with u003 and refresh after completing it. In-progress work has no suggested call.
  `stalled` counts units in or downstream of unresolved cycles. Review skipped inputs before relying on them.
- **impact** follows reverse dependencies from a changed unit. Each result includes the shortest distance
  (`depth`) and a predecessor (`via`). Check `completedToRecheck` before shipping a change to shared code.
  This predicts possible impact from recorded edges. It cannot detect new references or confirm breakage.

Follow `nextPage` to continue a snapshot query (default 12 items, maximum 50). Restart paging if the plan changes.

After recording both projects with `port_trace`, compare their motion and gameplay state in the same call.

```bash
reverseport trace compare --a original.json --b port.json --maxLag 3 \
  --rules '[{"property":"position","tolerance":0.05},{"property":"hp","mode":"step","tolerance":0}]'
```

- **Property rules** keep health exact and hold its last value between ticks while position interpolates linearly.
  Unlisted properties keep the global tolerance (default 0.01). Missing or incompatible samples fail the comparison.
- **Failure windows** show the first ten contiguous runs per property, with inclusive start, end and peak tick
  at `sampleRate`. Divide ticks by that rate for seconds. `windowCount` and `failedSamples` cover all runs.
- **Lag estimates** compare mean error for each shift on the same interior samples. Positive ticks mean B trails A.
  Ties and insufficient data have a reason instead of a guessed offset. Even a perfect shifted fit leaves the
  original verdict unchanged. Increase `maxLag` from zero to opt in (maximum 60).

Results cover the overlapping time span at the slower rate. Faster transients and unmatched tails can escape
comparison. Use equal rates and durations when those matter. Use consecutive zero-based ticks (or omit t),
finite numbers or vectors of 1–16 components, up to 128 properties and 100,000 rows per trace (64 MiB).
Axis mapping applies to 3D vectors. Reduce the search or split long recordings above 20 million sample comparisons.

### Require complete recordings in CI

Use this check when both engines should record every tick. From a checkout run:

```bash
node bin/reverseport.mjs trace compare --strict \
  --a examples/trace/original.json --b examples/trace/corrected.json
```

Replace `corrected.json` with `regression.json` to see the first mismatch
(`hp`, tick 1), or `undersampled.json` for a 30 Hz run that misses the 60 Hz
pulse. Both fail with exit 1 and a JSON report. Without `--strict`, comparison
still reports only the shared interval and exits zero on a completed comparison.

In MCP use `port_trace` with `{"action":"compare","strict":true,"a":"original.json","b":"candidate.json"}`.
Check `strict === true` and `passed === true` before accepting the result, including
when using a client connected to an older server. A negative comparison is a
successful tool call. `coverage.blockers` lists reasons the recordings cannot
certify every tick. Both must declare the same rate and contain the same number
of rows, at least two. The existing tolerances still apply. `firstFailure` locates
the earliest observed gap or error at the comparison rate. It can be null when
only coverage failed. Use property rules to require fields absent from both runs.
These checks cannot establish whether the two loggers omitted the same events.

For a replay pinned to the original recording use `port_testgen` with
`strict: true`, `baseline` and `candidate`. The replay retains strict mode.
The same field works inside the trace object of `port_autopilot`. Check its
returned verdict explicitly in automation.

### Train a diagnostic policy on synthetic traces

Run `node port/trace-lab.mjs` for a deterministic Q-learning exercise or
`sh port/trace-sandbox.sh` for the same exercise inside Docker on Linux.
The latter requires tar and a Docker daemon. The first run may download
the pinned Node image. The container runs as a non-root user without a
network, host mounts or Linux capabilities. Its root filesystem is read-only.
It uses a 2 MiB temporary workspace, 256 MiB memory, one CPU and 32 processes.
Run only the trusted bundled simulator. This is not a service for executing
untrusted submissions.

Import `createLab` and `actions` from `port/src/trace-lab.mjs` to exercise a
policy. Call `reset(seed)` with a uint32 and `step(action)` until terminated or
truncated. Observations contain coverage blockers, failing fields, the verdict
and remaining steps. Four actions restore sampling, duration, scale or health
timing in memory. Accepting a repaired recording earns +1. Premature acceptance
or exhausting six steps earns -1. Other steps cost 0.05. Rewards use the
simulator state independently of the comparison. No game files change.

Training draws 2,048 episodes from seeds 0–511. Evaluation freezes the policy
and runs seeds 16000–16159 before and after training. The initial policy always
chooses the first action on ties. A simple alternative applies all four fixes
and accepts in five steps. Evaluation varies recording parameters within the
same 16 fault combinations. It does not measure transfer to unfamiliar faults,
real games, language models or the separate web AgentEnv workflow.
