---
name: port-project
description: Port a game or codebase to another engine or language with ReversePort — Godot, Unity, Unreal, three.js (web) and Godot C#, or language to language — unit by unit in dependency order, with API maps, converted scenes and coordinates, and a verified result. Use for "port my game to…", "move this project from Unity to Godot", "make a web version", "convert this code to TypeScript/C#/C++".
---

# Port a project

The source is read-only; the port goes into a separate output project. Work in dependency order so every file you
write can use the real names of what it depends on.

## 0. Understand and decide

```text
re_scan {path}                         → engine, version, languages, entry points
re_graph {path}                        → cycles (port those files together), externals (need replacements)
re_graph {path, focus, depth?}         → one file: what it needs, what uses it, its cycle and port order
re_graph {path, closure:["src/x"]}     → what a module needs, transitively: self-contained, or the files outside it to cut or bring
port_map {from, to}                    → conventions (axes, units, lifecycle) and the API map with pitfalls
```

Tell the user the plan in a few lines: target, what converts automatically (scenes, transforms, assets, project
skeleton), what needs real porting work (scripts, shaders, UI, physics tuning), and risks (`risky` units, cycles,
engine features with no equivalent). Ask before starting when the target or scope is unclear.

## 1. Plan

Estimate the work with `port_simulate {source,to}`. Preview `port_autopilot {source,to}` before applying steps.
Resume by planId, keeping the agent label and any requested checks. Never treat static verification as an engine build.
Use `port_coordinate` to claim a unit and pass the same agent on edits. Release after writing.
Read focused excerpts with `port_context`, save decisions with `port_memory`, and checkpoint before edits
with `port_checkpoint`. Preview restore before applying it. Review `port_repair` suggestions against the
target build. Store verified examples with `port_learn` only if they can be shared across local projects.
Run `port_testgen` against a baseline and candidate trace and `port_visual` on corresponding PNG screenshots.

```text
port_plan {source, to:"unity"|"godot"|"godot-csharp"|"unreal"|"threejs"|<language>, name?, output?, include?, exclude?}
```

Creates the output project with a scaffold (three.js: Vite + TypeScript + game loop; Unreal: .uproject + module;
Godot: project.godot; Godot C#: .csproj; Unity: the scene-builder editor script) and PORT-PLAN.md.

## 2. Loop

```text
port_copy_assets {planId}                       → textures, audio, models, fonts in one go
port_unit {planId}                              → next unit: source, symbols, apiHints (line numbers), conventions,
                                                   naming rules, dependencies with their ported symbols, checklist
  scenes:  port_scene {planId, unit}            → converted automatically; read its notes
  code:    GDScript → Godot C#, Unity or three.js: port_draft {planId, unit} (all:true for every script)
           → a parsed first draft, unit marked partial; review it, resolve each PORT: line
           other routes: write the port yourself. Either way finish with
           port_write {planId, unit, files:[{path, content}], notes?}
           → fix every leftover and missingFromSource it reports before moving on
port_status {planId}                            → progress
port_status {planId, view:"route", unit}        → open prerequisites for a specific goal
port_status {planId, view:"ready"}              → scoped nextCall per available task, no reservation
port_status {planId, view:"impact", unit}       → downstream units to recheck after a change
```

Refresh views after writes and coordinate agents before taking tasks. Serialize writes to one plan.
`port_unit` lists `traps`: lines that compile in the target and give other results. Apply the `use` of each one while
porting, and prove functions with real arithmetic with `port_equiv {action:"inputs"}` and `{action:"compare"}`.
For runtime checks use `port_trace {action:"compare", a, b, rules:[{property:"hp",mode:"step",tolerance:0}], maxLag:3}`.
Inspect missing samples and failure windows first. Lag suggests a timing difference, never a corrected pass.

Unity → Godot: `port_material {path:"<Unity project>"}` turns the `.mat` files into `StandardMaterial3D` `.tres`
files with import hints for their textures. Read `unmapped` and the `; PORT:` lines; a material flagged
`needsShaderPort` uses a custom shader, which goes through `port_shader`.

Porting code well:

- Translate behaviour, not syntax. Use the target engine's idioms from the map (events instead of signals,
  serialized references instead of node paths, coroutines/timers instead of awaits…).
- Every position, direction, rotation, speed or distance crosses a coordinate system: use `port_convert`
  (Unreal is centimeters and Z-up; Unity mirrors Z; three.js matches Godot).
- Keep public names recognisable (PascalCase/snake_case per target) so `port_verify` can match them.
- Cannot port something yet? Write a `PORT:` comment that says what is missing and use `status:"partial"`.
- Large files: port in parts, but write the whole file in one port_write (files can hold up to 8 MiB).

## 3. Finish

Use the port-verify skill. Then tell the user exactly how to open the result (Unity: copy `Assets/` into a project,
run Tools ▸ ReversePort ▸ Build prefabs and scenes from specs; Godot: open the folder; three.js: `npm install && npm run
dev`; Unreal: right-click the .uproject → Generate project files, build), and what is left for them.
