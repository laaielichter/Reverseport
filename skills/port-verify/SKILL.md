---
name: port-verify
description: The finish line for a ReversePort port — run port_verify, fix leftovers, missing functions and signals, PORT markers and partial units, then hand over with clear run instructions and an honest list of what still needs a human. Use before calling any port done or when the user asks whether the port is complete.
---

# Verify a port — nothing is "done" before it passes

```text
port_verify {planId}
```

`passed:true` requires: every unit done or deliberately skipped, no missing output files, no source-engine API
left in ported code (`leftovers`), every source function and signal present in the port (`missingSymbols`; lifecycle
renames like `_ready` → `Awake` are understood), no units marked partial, and no dormant logic (`dormant`): a name
that exists but has an empty or stub body, a function the source called that nothing in the port calls, a signal the
port only declares, or a suppression (`as any`, `@warning_ignore`, `#pragma warning disable`) the port added.

Lost your context? `port_verify` and `port_status` return `resume`: the plan, where it stands, the next unit with its
ported dependencies, and the open findings. Read it before continuing.

## Fix loop

| Finding                                     | Fix                                                                                                                                                                                                                                                                        |
| ------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `not ported yet`                            | `port_unit {planId, unit}` and port it, or `port_write {status:"skipped", notes}` with a reason the user accepts.                                                                                                                                                          |
| `source-engine API left in the port`        | Replace each listed pattern with the `use` it names, `port_write` again.                                                                                                                                                                                                   |
| `functions/signals not found`               | Port them, or rename to the matching idiom. If the function truly became unnecessary, say why in notes.                                                                                                                                                                    |
| `lifecycle callbacks without a counterpart` | Fine when the work moved (e.g. connections replaced by OnTriggerEnter) — check it did.                                                                                                                                                                                     |
| `marked partial`                            | Finish it or explain what is missing and who needs to do it.                                                                                                                                                                                                               |
| `PORT:` markers                             | Each is an open item: resolve it or list it in the hand-over.                                                                                                                                                                                                              |
| `behaviour parity`                          | `tick-moved`: put motion back in the physics callback. `delta-dropped/added`: match the source's delta use. `seed-missing`: seed the same way. `order-dropped`: map execution order/deferral. `timescale-dropped`: set the equivalent setting. Prove it with `port_trace`. |
| `dormant logic`                             | `empty-body`/`thin-body`: port the statements. `unwired`: call or connect it where the source did. `suppression`: remove it and port the real fix.                                                                                                                         |

Run `port_verify` again until it passes (or the remaining items are explained to the user).

Godot output: also `re_apicheck {path: <output folder>, engine: "godot@4.x"}`. Every `renamed-*` is a Godot 3 name
(replace with the given Godot 4 name), every `unknown-*` an invented or misspelled API (use the suggestion or the
real API), `too-new` a class the target version does not have yet.

three.js output: `re_apicheck {path: <output folder>}` reads the installed three.js release. Fix every `removed-*` with
its replacement and every `unknown-*` with a real name.

Functions with arithmetic, rounding, randomness or sorting: prove them with `port_equiv`.

```text
port_equiv {path: <source file>, to}                                  → lines that differ silently, with what to write
port_equiv {action:"inputs", path, function, to, target: <port file>} → the same inputs for both sides, two runners
  run both runners yourself (ReversePort never does)
port_equiv {action:"compare", id}                                     → smallest failing input and the likely cause
```

`same_for_these_inputs` is a test result for one function, not proof for the whole port. Say it that way.

## Hand-over (short and factual)

- Where the output is and how to open/run it in the target engine.
- What converted automatically, what you ported by hand, what was skipped and why.
- Open items: PORT markers, partial units, assets to re-import (models, materials, animations), settings to recreate
  (input actions, tags, layers), and tuning to check in play (physics rates, speeds after unit conversion).
- Never claim it compiles or plays the same unless you ran it in the target engine.
