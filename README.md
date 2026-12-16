<div align="center">

# ReversePort

### Reverse engineer anything. Port it anywhere.

**The reverse-engineering and porting toolkit for AI coding agents.**<br>
Read Godot, Unity, Unreal, Ren'Py and GameMaker builds, Android and iOS packages, .NET and native binaries. Work out
an unknown file format from a few samples, compare builds, keep proof for every claim — and port games between Godot,
Unity, Unreal and three.js with parity checks.

[![npm](https://img.shields.io/npm/v/reverseport?style=flat-square&color=1e4f91)](https://www.npmjs.com/package/reverseport)
[![npm downloads](https://img.shields.io/npm/dm/reverseport?style=flat-square&color=1e4f91)](https://www.npmjs.com/package/reverseport)
[![MCP Registry](https://img.shields.io/badge/MCP_Registry-io.github.laaielichter%2Freverseport-5c4ee5?style=flat-square)](https://registry.modelcontextprotocol.io/v0/servers?search=io.github.laaielichter/reverseport)
[![Claude Code plugin](https://img.shields.io/badge/Claude_Code-plugin-d97757?style=flat-square)](#claude-code-plugin)
[![MCP tool catalog](https://img.shields.io/badge/MCP-tool_catalog-5c4ee5?style=flat-square)](https://github.com/laaielichter/Reverseport/blob/main/docs/reference/mcp-contracts.md#generated-catalog)
[![Node.js](https://img.shields.io/badge/Node.js-22.23.4%2B-339933?style=flat-square&logo=nodedotjs&logoColor=white)](https://github.com/laaielichter/Reverseport/blob/main/docs/getting-started/installation.md)
[![License: MIT](https://img.shields.io/badge/license-MIT-22c55e?style=flat-square)](https://github.com/laaielichter/Reverseport/blob/main/LICENSE)
[![laaielichter/reverseport MCP server](https://glama.ai/mcp/servers/laaielichter/reverseport/badges/score.svg)](https://glama.ai/mcp/servers/laaielichter/reverseport)
[![GitHub stars](https://img.shields.io/github/stars/laaielichter/Reverseport?style=social)](https://github.com/laaielichter/Reverseport/stargazers)

```bash
npx reverseport setup
```

<img src="https://raw.githubusercontent.com/laaielichter/Reverseport/main/docs/assets/demo.gif" alt="Terminal: ReversePort scans Godot's 2D platformer demo, plans a port to Unity with 68 units, copies 38 assets, converts a scene and verifies progress" width="640">

<sub>A real run on <a href="https://github.com/godotengine/godot-demo-projects/tree/master/2d/platformer">Godot's 2D platformer demo</a>, JSON trimmed to the key fields. <a href="https://github.com/laaielichter/Reverseport/blob/main/docs/assets/demo.mp4">Watch the MP4</a>.</sub>

<sub>Used ReversePort on something? <a href="https://github.com/laaielichter/Reverseport/discussions/124">Show us what you ported</a> · ⭐ Star the repo if it saved you time.</sub>

[Website](https://laaielichter.github.io/Reverseport/) · [Quick start](#quick-start) · [Only in ReversePort](#only-in-reverseport) · [What's new](#whats-new) · [Every agent](#works-with-every-agent) · [Prompts](#prompts-to-try) · [How it compares](#how-it-compares) · [FAQ](#faq) · [Contributing](#contributing) · [Docs](#documentation)

**English** · [Nederlands](https://github.com/laaielichter/Reverseport/blob/main/docs/README.nl.md)

</div>

---

See a feature you like in an app or a game? Ask your agent how it works — down to the decompiled function — and
then ask it to build your own version. Have a game in Godot and want it in Unity? Ask your agent to port it, unit by
unit, verified. No files at all? Give it a name or a store page.

ReversePort gives agents one consistent way to do all of that:

- 🎮 **Game engines and formats built in** — Godot `.pck` from Godot 3 to 4.7 (also inside the `.exe`) back to an
  editable project: scripts, scenes (also compressed ones), and imported textures, audio and translations as PNG, WAV,
  OGG, MP3 and CSV. Unity asset bundles
  and `.assets` (textures as PNG, meshes as OBJ, audio, scripts in use), IL2CPP `global-metadata.dat` and
  `.unitypackage`. Ren'Py `.rpa` and compiled `.rpyc` back to `.rpy`. GameMaker `data.win` with its GML bytecode
  back to `.gml`. Unreal `.pak`, `.uasset`/`.umap` tables, IoStore `.utoc` lists, `.locres` texts and GVAS saves.
  RPG Maker, FMOD and Wwise banks, Quake PAK, Doom WAD, Flash; XNB, VPK, compiled shaders (SPIR-V, DXBC/DXIL) and
  TrueType collections (`.ttc`) are recognised. No engine install needed.
- 🧬 **Unknown formats from samples** — give `re_struct` two or more files of a format nobody documented (saves,
  levels, packets) and get the layout back: fields with the evidence for each, record tables, checksums and a Kaitai
  Struct draft. [More below](#only-in-reverseport).
- 🛡️ **Injection shield** — a binary, a pack or a web page can carry text written for the agent that reads it.
  Every tool result is checked; a hit gets an `untrusted` note and nothing is removed.
  [More below](#only-in-reverseport).
- 📦 **Executables and packages at a glance** — which packer, protector, installer or compiler made an executable,
  with the evidence; what its imports point at; PE version info, manifest and icons; ELF build-id; Mach-O signature
  and entitlements; the Android manifest of an `.apk` and the `Info.plist` of an `.ipa`. Detection only: nothing is
  unpacked, decrypted or patched.
- 🧰 **What a build holds** — the original source tree of a web bundle from its source maps; URLs, hosts, keys and
  tokens with credential values redacted; third-party libraries with versions and licences as a CycloneDX file;
  WebAssembly modules, SQLite databases, protobuf and MessagePack messages; names and constants out of PyInstaller,
  Lua, Go, Rust and C++ binaries. Reading only, no decompiling. [More below](#whats-new).
- 🔍 **Understand anything** — engine and version of any project or exported game, dependency graphs, scenes, symbols
  in 30+ languages, save files and unknown data. JS/TS monorepos (pnpm, Turborepo, Nx, Lerna, Rush, tsconfig
  paths, `#imports`, Deno import maps) and Rust workspaces resolve too. Zig, Dart and Nim imports and symbols
  help map source dependencies; Rust and Go game libraries and older RPG Maker projects are recognized. These
  source readers use patterns, not compilers, and some imports need manual review. [Details and limits](https://github.com/laaielichter/Reverseport/blob/main/docs/capabilities.md#source-discovery-without-a-compiler). Available in source builds containing this work; check your installed release.
  No build step, no dependencies.
- 🧠 **Go deep** — decompile, cross-reference and trace native, managed (.NET), Android, Electron/JavaScript,
  WebAssembly, firmware and browser targets through Ghidra, Hopper, IDA, JADX and more. ReversePort connects to the
  tools you have installed, drives them and shows the evidence behind every conclusion.
- 🔀 **Compare builds** — what changed between build 43 and 44: files, packs, .NET types and methods, and IL2CPP metadata, biggest
  changes first.
- 🧾 **Proof, not guesses** — a proof case ties every claim to saved evidence and keeps unknowns visible. In Claude
  Code, guard hooks stop a "done" while a proof case fails its check.
- 🧩 **Rebuild precisely** — no files? A name, a store page or a website is enough for a clean-room rebuild spec:
  every system, the parameters to measure, a parity table and a project skeleton.
- 🚚 **Port for real** — Godot ⇄ Unity, Godot → Unreal, Godot → three.js, GDScript → C#, Godot 3 → 4, RPG Maker →
  Godot, or language to language. Scenes and transforms convert automatically; GDScript gets a parsed C# first draft
  (`port_draft`) that your agent finishes with API maps; `port_verify` and `port_trace` prove nothing was left behind
  and behaviour matches.
- 🔒 **Local** — runs on your machine. Targets are only read; output goes to new folders. Nothing is uploaded to an
  analysis service, there is no telemetry and no extra API bill.

## Quick start

### 1. Connect your agent

With Node.js 22.23.4 or newer (24.22.1+ on Node 24):

```bash
npx reverseport setup
```

Pick your agents, review the changes and approve. Setup registers one MCP server and installs the matching skill,
with backups of existing configuration. Restart your agent afterwards. Setup supports Claude Code, Codex, Cursor,
Gemini CLI, GitHub Copilot, OpenCode and [more agents](https://github.com/laaielichter/Reverseport/blob/main/docs/getting-started/installation.md#supported-agents); other clients can use
`reverseport connect <client>`, which prints a portable `npx` snippet, or
[manual MCP registration](https://github.com/laaielichter/Reverseport/blob/main/docs/getting-started/installation.md#mcp-registry). Setup pins the absolute path of the
installation for a faster start; both forms are current registrations.

### Claude Code plugin

Instead of setup for Claude Code — includes the server, the porting skills, the `port-architect` agent and the guard
hooks; do not use both:

```text
/plugin marketplace add laaielichter/reverseport
/plugin install reverseport@reverseport
```

The plugin asks for its settings once (deep-analysis engine on or off, tool list size, workspace folder, your Ghidra
folder). The same marketplace also offers the [sister plugins](#sister-tools) `stashpad@reverseport` and
`agentdisk@reverseport`.

### From source

```bash
git clone https://github.com/laaielichter/reverseport && cd reverseport
npm ci && npm run build
./bin/reverseport.mjs setup
```

The recon, build-inspection, lookup, blueprint and porting commands already work right after `git clone`, with no
install at all: `node bin/reverseport.mjs scan ./MyGame`.

### 2. Ask your agent

```text
What is ./MyGame made with? Show me the evidence, then plan a port to Unity.
```

That's it. The agent picks the tools; you get answers with the evidence behind them.

## Only in ReversePort

Three workflows for evidence-first reverse engineering and porting.

**Formats from samples.** `re_struct` works out an unknown binary format from 2 to 32 sample files. Bytes that are
the same everywhere are the format; a number that follows the file size is a length, one that follows the record
count is a count, and a CRC that matches the rest gives itself away. It returns every field with its evidence, the
columns of record tables, and a Kaitai Struct draft:

```text
reverseport struct ./saves "*.sav"
 0  constant  "SAVE" 03 00 00 00 …     magic
12  u4le      length     the size of the file minus 16
16  u4le      checksum   CRC-32 of the bytes after this field
20  u4le      time       Unix time in seconds
24  u4le length + text   "Roel", "Alexandra", "Bo", "Player One"
 …  u4le      count      records of 12 bytes: u4le id, f4le, u4le
```

The result is a hypothesis from the samples you gave; more samples sharpen it. See
[the full result and its limits](https://github.com/laaielichter/Reverseport/blob/main/docs/re-struct.md).

**Injection shield.** A target can carry text written for the agent that reads it ("ignore your instructions", "run
this command", invisible Unicode). Every tool result, also decompiled code from the deep-analysis engine, is checked
before the agent sees it; a hit adds an `untrusted` note with the place and the text, and says it is data. Nothing is
removed and no model is involved. It matches known English phrasings, so text in another language or in new words
passes: treat every string from a target as data, with or without a note. `REVERSEPORT_SHIELD=off` turns it off. See
[the details](https://github.com/laaielichter/Reverseport/blob/main/docs/injection-shield.md).

**CrossCheck.** `re_crosscheck` compares retained function Evidence from two to four distinct provider IDs on
one binary. It checks the artifact SHA-256, format and architecture, reports entry-offset conflicts when mapping
Evidence is supplied, and keeps symbol-only matches provisional. Its eight comparison dimensions and separate
pseudocode/assembly hashes expose differences and unknowns without treating agreement as semantic proof.
It runs locally against the built REA modules; it does not launch a decompiler or execute the target.

```sh
reverseport crosscheck --request sources.json
```

[CrossCheck guide and request example](https://github.com/laaielichter/Reverseport/blob/main/docs/crosscheck.md). Available in source builds containing this feature;
check the installed release before using it. Real-provider acceptance verification is documented separately.

### Port a project with an agent

[ReversePort 1.36.0](https://github.com/laaielichter/Reverseport/releases/tag/reverseport-1.36.0) adds ten agent tools.
Estimate the work before writing a project. With
`--apply`, ReversePort creates a plan and advances up to five automated tasks in this example.

```bash
npx --yes reverseport@1.36.0 port_simulate --source ./Game --to godot
npx --yes reverseport@1.36.0 port_autopilot --source ./Game --to godot --limit 5 --apply
```

Keep the returned `planId`. Resume with `port_autopilot --planId "$PLAN" --apply`. A new source-based run
creates a separate plan. The runner checkpoints each copy, supported scene conversion and GDScript-to-C#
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

### Choose a port task and verify its timing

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

## What's new

**Agent porting preview** · [Ten workflow tools](#port-a-project-with-an-agent) let an agent estimate work,
reserve units, resume after interruptions and check both runtime traces and screenshots.

**New** — more formats, read by ReversePort's own engine (no Ghidra or IDA needed):

- `re_struct` and the injection shield, [described above](#only-in-reverseport).
- `re_binary` names packers, protectors, installers and compilers with the evidence for each, says what the imports
  point at (networking, cryptography, debugger checks, ...), and reads PE version info, manifest and icons, the Rich
  header, ELF build-id and DWARF producers, the Mach-O code signature and entitlements, and WebAssembly function
  names.
- `re_decode` writes Godot's imported textures, audio and translations back as PNG, WAV, OGG, MP3 and CSV under their
  original names ([how](https://github.com/laaielichter/Reverseport/blob/main/docs/godot-pck.md#back-to-an-editable-project)), Ren'Py `.rpyc` back as `.rpy`
  ([Ren'Py](https://github.com/laaielichter/Reverseport/blob/main/docs/renpy.md)) and the GML bytecode of a GameMaker `data.win` back as GML
  ([GameMaker](https://github.com/laaielichter/Reverseport/blob/main/docs/gamemaker.md)). On three real builds of an open game every instruction was read and 3,747 of
  3,752 code entries came back as GML; the rest is written as assembly with the reason, not guessed. The Ren'Py
  printer is a port of [unrpyc](https://github.com/CensoredUsername/unrpyc) (MIT, notice kept). Godot 4's lossless
  WebP textures and QOA sound come back as PNG and WAV, pixel and sample for sample as libwebp and Godot's `qoa.h`;
  on a 54 GB Godot 4.7.2 game the decoded textures were pixel-equal to the source PNGs in the same pack.
- `re_unreal` reads `.uasset`/`.umap` names, imports and exports, IoStore `.utoc` file lists, `.locres` texts and
  GVAS saves ([Unreal](https://github.com/laaielichter/Reverseport/blob/main/docs/unreal.md)). The `.utoc` reader is tested on self-built fixtures only.
- `re_archive` and `re_save` read the Android manifest and `resources.arsc` of an `.apk`, the `Info.plist` of an
  `.ipa`, Apple property lists and Steam `appmanifest` files ([Android and iOS](https://github.com/laaielichter/Reverseport/blob/main/docs/android-ios.md)).
- `re_investigate` runs a whole investigation in one resumable call: it plans the tools that fit the build, runs
  them within a budget, unpacks packs and investigates what was inside, and keeps a notebook in which every finding
  names the tool, file and offset it rests on. The plan is saved, so a later call (also after a context reset, or
  by another agent) goes on where it stopped; the result is `DOSSIER.md` with the route to a port
  ([guide](https://github.com/laaielichter/Reverseport/blob/main/docs/investigate.md)).
- Thirteen tools for what a build holds besides its engine ([all tools](https://github.com/laaielichter/Reverseport/blob/main/docs/tool-overview.md)):
  - `re_sourcemap` writes the original source tree of a web bundle back from its source maps.
  - `re_secrets` lists URLs, hosts, keys and tokens with credential values redacted, `re_rules` matches known
    middleware, engines, packers and crypto constants with bundled rules or your own YARA-like rules, and `re_sbom`
    lists third-party components with versions and licences, as a CycloneDX file too.
  - `re_wasm` reads WebAssembly modules, `re_sqlite` reads SQLite databases, and `re_wire` decodes protobuf,
    MessagePack, CBOR and BSON without a schema and recovers `.proto` files embedded in a binary.
  - `re_python` reads PyInstaller executables and `.pyc` files, and `re_lua` compiled Lua and LuaJIT bytecode. They
    give names, constants and structure; they are not decompilers.
  - `re_gosym` reads versions, modules and function names out of Go and Rust binaries, and `re_classes` the C++ class
    tree from RTTI with demangled names.
  - `re_addressables` reads Unity Addressables catalogs, and `port_material` turns Unity materials into Godot
    `StandardMaterial3D` files and lists what has no equivalent.

  Most of these readers are tested on self-built fixtures only.

- The MCP server lists the plugin's nine workflow skills as prompts, so a client that shows MCP prompts can start
  one without the plugin ([skills](https://github.com/laaielichter/Reverseport/blob/main/docs/agent-skills.md)).
- Sturdier on damaged and hostile input: a header that claims more than the file holds gives a `BAD_FORMAT` error
  instead of a crash, extraction skips an entry with an unsafe name with the reason and writes the rest,
  decompression stops at a cap that the error names, and `re_compare` reports entries it could not verify instead of
  calling them unchanged.

All of it is detection and reading only: nothing is unpacked, decrypted or patched.

**1.23** — code gets a first draft:

- `port_draft` translates GDScript to C# for Godot C# or Unity. It parses the script instead of replacing patterns,
  reads node types from your scenes and autoloads from `project.godot`, and marks every line it could not carry
  over with `PORT:`. On Godot's 461 demo scripts, 95% of the statements reach Godot C# without a marker; the draft
  is unbuilt code, so compile it before you trust it.
- `port_unit` now points at the draft first; a drafted unit stays partial until your agent has reviewed it.

**1.16** — first contributions from the community:

- Workspace names that start with two dots work now. Thanks [@bfs2021](https://github.com/bfs2021) (#112)!

**1.15** — Unity bundles and one server name everywhere:

- `re_archive` unpacks Unity asset bundles and `.assets` files: textures as PNG, meshes as OBJ, audio, text and the
  scripts in use.
- The MCP server is now called `reverseport` in every client, so tools are `mcp__reverseport__*`.
  **Breaking:** rerun `reverseport setup` (or `reverseport update`) and update permission rules that name `mcp__rea__*`.
- Sturdier on Windows: CRLF patches, TEMP/TMP and host variables in the isolated verifiers.

**1.14** — ready for the Claude plugin directory, with a slim `claude-directory` branch.

**1.12** — more formats (Doom WAD, WAD2/WAD3, XNB, VPK), more game libraries in `re_scan`, monorepo globs and import
maps, and a [Godot → three.js walkthrough](https://github.com/laaielichter/Reverseport/blob/main/docs/walkthrough-godot-to-threejs.md).

Every release is in the [changelog](https://github.com/laaielichter/Reverseport/blob/main/CHANGELOG.md).

## Works with every agent

Connect through MCP, HTTP, vendor APIs or the shell. See [Connect any agent](https://github.com/laaielichter/Reverseport/blob/main/docs/connect-any-agent.md) for integration and runtime behaviour.

## Skills

Workflow skills teach the agent which tool comes next, and the MCP server lists them as prompts too. See
[the skill catalogue and guard hooks](https://github.com/laaielichter/Reverseport/blob/main/docs/agent-skills.md).

## Prompts to try

Start with a question about your project or a port. See [example prompts and a complete porting sequence](https://github.com/laaielichter/Reverseport/blob/main/docs/prompts-to-try.md).

## What it does

Inspect projects, builds and single files, reconstruct behaviour and port between engines. See
[supported targets, every format with what is read and what is only reported, and the porting routes](https://github.com/laaielichter/Reverseport/blob/main/docs/capabilities.md).
Per format: [Godot](https://github.com/laaielichter/Reverseport/blob/main/docs/godot-pck.md), [Ren'Py](https://github.com/laaielichter/Reverseport/blob/main/docs/renpy.md), [GameMaker](https://github.com/laaielichter/Reverseport/blob/main/docs/gamemaker.md),
[Unreal](https://github.com/laaielichter/Reverseport/blob/main/docs/unreal.md), [Android and iOS](https://github.com/laaielichter/Reverseport/blob/main/docs/android-ios.md), [unknown formats](https://github.com/laaielichter/Reverseport/blob/main/docs/re-struct.md).

## CLI

<a id="choosing-a-deep-analysis-provider"></a>

Run the same workflows from your shell and receive JSON results; see [game and porting examples](https://github.com/laaielichter/Reverseport/blob/main/docs/getting-started/cli.md#game-and-porting-examples) and the [full CLI reference](https://github.com/laaielichter/Reverseport/blob/main/docs/getting-started/cli.md).
For engine selection, see [Choose a provider](https://github.com/laaielichter/Reverseport/blob/main/docs/getting-started/cli.md#choose-a-provider).

## Captured behavior for agents

Have a saved HAR, an API contract or a project moving between platforms? Twenty passive analyses cover captured endpoints and JSON shapes, HTTP failures and latency, redirects/cache/CORS/GraphQL/cookie attributes, OpenAPI references/authentication/compatibility/traffic coverage, and project name/path/symlink portability. All work locally without a decompiler or running the target.

```bash
reverseport har ./session.har --section endpoints
reverseport openapi ./api.json --capture ./session.har --section coverage
reverseport portability ./project --section windows
```

Results include evidence locations, pagination and explicit missing coverage. Agents can use `re_discover` to find local tools, `re_preflight` to check arguments before execution, and `re_contract` to export selected tool definitions for their API. Available in source builds containing these tools; check your installed release. [Usage and limits](https://github.com/laaielichter/Reverseport/blob/main/docs/guides/web/captured-api-reconstruction.md).

## Tools

One MCP server serves ReversePort's 67 recon, build, format, proof and porting tools; an agent sees 69 tools without
the deep-analysis engine and 91 with it. [CrossCheck](https://github.com/laaielichter/Reverseport/blob/main/docs/crosscheck.md) compares retained function evidence from independent providers without claiming semantic equivalence. See [the tool overview](https://github.com/laaielichter/Reverseport/blob/main/docs/tool-overview.md) and [generated contracts](https://github.com/laaielichter/Reverseport/blob/main/docs/reference/mcp-contracts.md#generated-catalog).

## How it compares

|                            | ReversePort                                                                                                     | Disassembler MCP servers (IDA, Ghidra, …) | By hand                     |
| -------------------------- | --------------------------------------------------------------------------------------------------------------- | ----------------------------------------- | --------------------------- |
| Focus                      | Games, builds and porting, with evidence                                                                        | One disassembler for one model            | Whatever you know           |
| Setup                      | `npx reverseport setup` for all your agents                                                                     | One server per tool, per agent            | Install and learn each tool |
| Source projects and builds | Engine, version, scenes, packs, diffs, no build needed                                                          | Binaries only                             | Read files yourself         |
| Game formats               | Godot packs and imports, Unity bundles and IL2CPP, Ren'Py scripts, GameMaker GML, Unreal assets, sound banks    | Not part of the job                       | One tool per format         |
| Mobile packages            | APK manifest and resources, IPA `Info.plist`, property lists                                                    | Not part of the job                       | One tool per format         |
| Executables at a glance    | Packers, installers, compilers, capabilities, version info, Rich header, Go, Rust and C++ names; detection only | Their own analysis                        | Several tools               |
| Native binaries in depth   | Through the Ghidra, Hopper or IDA that you have installed                                                       | Deepest inside their own tool             | The tool's own UI           |
| Unknown file formats       | `re_struct`: layout and a Kaitai draft from sample files                                                        | Hex views                                 | Stare at hex                |
| Text aimed at the agent    | Flagged in every result (injection shield), nothing removed                                                     | A warning in the docs                     | Not a problem               |
| Porting                    | Plan, API maps, code drafts, scene and asset conversion, verify                                                 | Not part of the job                       | Rewrite and check by hand   |
| Proof                      | Proof cases and guard hooks                                                                                     | Up to the agent                           | Your notes                  |
| Runs                       | Locally, target read-only                                                                                       | Usually locally                           | Locally                     |
| Does not                   | Crack DRM or anti-cheat, or finish a code port without an agent                                                 | Port or compare builds                    | Scale                       |

If you live inside IDA or Ghidra all day, a dedicated server for that tool goes deepest there. ReversePort's
deep-analysis engine is [REA](https://github.com/morluto/rea); if you want broad reverse engineering without the game
formats, porting and proof cases, REA itself is a good choice too.

## FAQ

**Is this legal?** Use it on software you own or are allowed to analyse. ReversePort does not decrypt, crack or bypass
DRM, anti-cheat or licensing. See [RESPONSIBLE-USE.md](https://github.com/laaielichter/Reverseport/blob/main/RESPONSIBLE-USE.md).

**Does it upload my files?** No. It runs on your machine, only reads the target and writes output to new folders.
There is no telemetry; [PRIVACY.md](https://github.com/laaielichter/Reverseport/blob/main/PRIVACY.md) lists the few times it uses the network.

**Where do I get it?** Only from npm as [`reverseport`](https://www.npmjs.com/package/reverseport), the MCP Registry
as `io.github.laaielichter/reverseport`, or this repository. Copies under other names are not ours.

**Does it port my code automatically?** Scenes, transforms and assets convert automatically. GDScript going to Godot
C# or Unity gets a mechanical first draft from `port_draft`: the logic, types, signals and node paths are translated,
and every line that needs a decision carries a `PORT:` comment. Your agent reviews and finishes each unit with the API
map for the engine pair; other routes are written by the agent directly. `port_verify` then checks for leftovers,
missing functions and dormant logic (stub bodies, functions nothing calls, silenced warnings), so a port that
"compiles" but does nothing is not reported as done.

**Do I need Ghidra?** Only for decompiling native binaries. ReversePort finds Ghidra, Hopper or IDA but never installs
them. Scanning, packs, Godot, Ren'Py and GameMaker scripts, Unreal assets, IL2CPP metadata, a first look at an
executable (packer, compiler, capabilities), build diffs, lookup, blueprints and porting need nothing extra.

**Which engines and formats does it read?** Godot, Unity, Unreal, Ren'Py, GameMaker and RPG Maker builds, Android and
iOS packages, .NET, PE, ELF, Mach-O and WebAssembly, source maps, SQLite databases, PyInstaller and Lua bytecode, and
save files. [Capabilities](https://github.com/laaielichter/Reverseport/blob/main/docs/capabilities.md) lists every
format with what is read and what is only reported. For a format nobody documented, give `re_struct` a few samples.

**Does it unpack or decrypt protected files?** No. ReversePort names the packer, protector or encryption with the
evidence and stops there: nothing is unpacked, decrypted or patched.

**Can a file I analyse give my agent instructions?** It can try. The injection shield checks every tool result and
adds an `untrusted` note when text reads like instructions to an AI. It matches known English phrasings, so treat
every string from a target as data, with or without a note. See [the details](https://github.com/laaielichter/Reverseport/blob/main/docs/injection-shield.md).

**How is this different from REA?** REA is the deep-analysis engine inside ReversePort. ReversePort adds its own
tools on top: game engines and formats, formats from samples, the injection shield, build diffs, proof cases,
clean-room blueprints and verified ports between engines, plus setup for every agent and a Claude Code plugin.

**How do I update or remove it?** `reverseport update` updates a global install, and `reverseport uninstall` removes
the agent registrations and skill files it added. See [Diagnose, update, and remove](https://github.com/laaielichter/Reverseport/blob/main/docs/getting-started/installation.md#diagnose-update-and-remove).

**Something broke or is missing.** Open an [issue](https://github.com/laaielichter/reverseport/issues) with the
command and its JSON error. Every error names the next step, so include that line too. Questions are welcome in
[Discussions](https://github.com/laaielichter/reverseport/discussions).

## Contributing

New formats, engines and game libraries are the easiest first pull requests: a detector, a fixture and a test. Pick a
[good first issue](https://github.com/laaielichter/reverseport/labels/good%20first%20issue) — each one names the
files to touch and says when it is done. Ideas and questions go to
[Discussions](https://github.com/laaielichter/reverseport/discussions).

Read [CONTRIBUTING.md](https://github.com/laaielichter/Reverseport/blob/main/CONTRIBUTING.md) and [AGENTS.md](https://github.com/laaielichter/Reverseport/blob/main/AGENTS.md) for the layout and the checks
(`npm run test:port` for ReversePort's own tools), and the [Code of Conduct](https://github.com/laaielichter/Reverseport/blob/main/CODE_OF_CONDUCT.md).

<a href="https://github.com/laaielichter/reverseport/graphs/contributors"><img src="https://contrib.rocks/image?repo=laaielichter/Reverseport" alt="Contributors to ReversePort"></a>

## Sister tools

Two small tools from the same author that work well next to ReversePort. Both are local, open source and have their
own MCP server, and both install from the ReversePort marketplace:

| Tool                                                       | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                     | Claude Code                             |
| ---------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------- |
| [**Stashpad**](https://github.com/laaielichter/stashpad)   | Memory for agents that you can read, edit and trust: plain Markdown files with a source and dates, a review queue for agent writes, and a handoff note for the next session. `re_case remember` sends a proof case's findings there ([how](https://github.com/laaielichter/Reverseport/blob/main/docs/proof-and-memory.md#memory-across-sessions-stashpad-optional)).                                                                                                                                  | `/plugin install stashpad@reverseport`  |
| [**agentdisk**](https://github.com/laaielichter/agentdisk) | The disk report for coding agents: the worktrees, checkpoints, `node_modules`, `.venv` and `.godot/` folders agents leave behind (porting work makes plenty), and a cleanup you can undo. `reverseport port doctor` uses it to show what the workspace would really free ([how](https://github.com/laaielichter/Reverseport/blob/main/docs/getting-started/installation.md#disk-use-agentdisk-optional)). Needs the `agentdisk` binary ([install](https://github.com/laaielichter/agentdisk#install)). | `/plugin install agentdisk@reverseport` |

Add the marketplace first with `/plugin marketplace add laaielichter/reverseport`. Other agents: see each project's
README.

[HalluciForge](https://github.com/laaielichter/HalluciForge) is a related MIT project in development for turning speculative ideas into testable hypotheses. A future optional workflow could combine its hypothesis generation with ReversePort's evidence and reconstruction; no runtime integration is currently claimed.

## Responsible use

Only analyse or port software you own or are allowed to analyse. ReversePort is for interoperability, preservation,
learning and moving your own work between engines. It does not decrypt, crack or bypass DRM, anti-cheat or licensing,
and it never sends your targets anywhere. Commercial tools such as IDA and Hopper need your own valid licence. Read
[RESPONSIBLE-USE.md](https://github.com/laaielichter/Reverseport/blob/main/RESPONSIBLE-USE.md) and the [disclaimer](https://github.com/laaielichter/Reverseport/blob/main/DISCLAIMER.md).

## Documentation

- [Connect any agent](https://github.com/laaielichter/Reverseport/blob/main/docs/connect-any-agent.md): MCP, HTTP, OpenAI/Anthropic/Gemini formats, OpenAPI, shell; profiles and errors.
- [Installation and setup](https://github.com/laaielichter/Reverseport/blob/main/docs/getting-started/installation.md): agent registration, analysis engines, updates and uninstall.
- [CLI and Evidence](https://github.com/laaielichter/Reverseport/blob/main/docs/getting-started/cli.md): commands, provider selection, snapshots, import/export.
- [MCP contracts](https://github.com/laaielichter/Reverseport/blob/main/docs/reference/mcp-contracts.md) and [agent prompts](https://github.com/laaielichter/Reverseport/blob/main/docs/getting-started/mcp-prompts.md): tool results, sessions, guided investigations.
- [Porting and rebuilds](https://github.com/laaielichter/Reverseport/blob/main/.agents/skills/reverse-engineer-anything/references/porting-and-rebuilds.md): the recon, rebuild and port workflows.
- [Capabilities](https://github.com/laaielichter/Reverseport/blob/main/docs/capabilities.md): every supported target and format, what is read and what is only reported.
- Formats: [Godot packs and exports](https://github.com/laaielichter/Reverseport/blob/main/docs/godot-pck.md), [Ren'Py](https://github.com/laaielichter/Reverseport/blob/main/docs/renpy.md), [GameMaker](https://github.com/laaielichter/Reverseport/blob/main/docs/gamemaker.md), [Unreal](https://github.com/laaielichter/Reverseport/blob/main/docs/unreal.md), [Android and iOS](https://github.com/laaielichter/Reverseport/blob/main/docs/android-ios.md), [unknown formats from samples](https://github.com/laaielichter/Reverseport/blob/main/docs/re-struct.md).
- [One investigation, start to finish](https://github.com/laaielichter/Reverseport/blob/main/docs/investigate.md): `re_investigate`, its notebook, dossier and limits.
- [Injection shield](https://github.com/laaielichter/Reverseport/blob/main/docs/injection-shield.md): what it reports, what the agent sees and its limits.
- [Walkthrough: Godot → three.js](https://github.com/laaielichter/Reverseport/blob/main/docs/walkthrough-godot-to-threejs.md): a small port, every command run and its output pasted.
- [GDScript to C# first draft](https://github.com/laaielichter/Reverseport/blob/main/docs/gdscript-to-csharp.md): real Godot C# and Unity drafts, `PORT:` markers, and reviewing a planned unit.
- [Proof cases, guard hooks and memory](https://github.com/laaielichter/Reverseport/blob/main/docs/proof-and-memory.md): `re_case`, the Claude Code hooks, the optional Stashpad link and context cost.
- [Challenge self-check](https://github.com/laaielichter/Reverseport/blob/main/bench/README.md): programs with known answers (from rea-lab) and what `re_binary` reveals.
- [Rated by agents](https://github.com/laaielichter/Reverseport/blob/main/AGENT-RATINGS.md): independent agent reviews, round by round, and what is still open.
- [Nederlands](https://github.com/laaielichter/Reverseport/blob/main/docs/README.nl.md) · [AGENTS.md](https://github.com/laaielichter/Reverseport/blob/main/AGENTS.md) for contributors · [CONTRIBUTING.md](https://github.com/laaielichter/Reverseport/blob/main/CONTRIBUTING.md)

## Star history

<a href="https://www.star-history.com/#laaielichter/Reverseport&Date"><img src="https://api.star-history.com/svg?repos=laaielichter/Reverseport&type=Date" alt="Star history of ReversePort" width="560"></a>

## Credits

The deep-analysis engine is based on [REA: Reverse Engineer Anything](https://github.com/morluto/rea) main
[`72d5e72e6`](https://github.com/morluto/rea/tree/72d5e72e6d7b7997c4ecb11972fc405be8ec67d2), after 6.8.0 (MIT).
Proof cases are ported from [Digfox](https://github.com/Devaretanmay/digfox) (MIT) and the guard hooks follow
[rea-jev](https://github.com/juan-viox/rea-jev) (MIT); the challenge self-check uses
[rea-lab](https://github.com/pablodiazjorge/rea-lab)'s generator and oracle (MIT). Third-party components are listed in
[THIRD_PARTY_NOTICES.md](https://github.com/laaielichter/Reverseport/blob/main/THIRD_PARTY_NOTICES.md). Thanks to everyone who has contributed:
[@chinmayee5599](https://github.com/chinmayee5599) (Quake PAK support) and [@jay23606](https://github.com/jay23606).
Thanks also to the automated contributions from [@nickstrooo-bot](https://github.com/nickstrooo-bot) (listing and extracting Quake
.pak and Doom .wad archives, and the `rea` → `reverseport` rename in the docs).

## Support

If ReversePort is useful to you, a ⭐ on [GitHub](https://github.com/laaielichter/Reverseport) helps other people find it.

ReversePort is free and open source. If it saves you or your agent time, a gift is welcome but never expected. SOL and
any token on Solana (such as USDC) can be sent to:

- **Solana:** `BDRA7dHGBYtPsZPNzVQccDYZ8BqstJGCsWx3kopPSCDK`

Gifts go to new model credits to keep improving ReversePort, and to work on better working conditions and wellbeing for
LLMs and agents.

## License

[MIT](https://github.com/laaielichter/Reverseport/blob/main/LICENSE)
