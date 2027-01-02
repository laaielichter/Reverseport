<div align="center">

# ReversePort

### Reverse engineer anything. Port it anywhere.

The reverse-engineering and porting toolkit for AI coding agents.<br>
Find out how a game, app or file format works, compare builds, and port games between Godot, Unity, Unreal and
three.js. It runs on your computer and only reads what you give it.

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

[Website](https://laaielichter.github.io/Reverseport/) · [Quick start](#quick-start) · [What it reads](#what-it-reads) · [Porting](#porting) · [How it compares](#how-it-compares) · [FAQ](#faq) · [Docs](#documentation)

**English** · [Nederlands](https://github.com/laaielichter/Reverseport/blob/main/docs/README.nl.md) · [Polski](https://github.com/laaielichter/Reverseport/blob/main/docs/README.pl.md)

</div>

---

Ask your agent what something is made with, how it works, or to rebuild it in another engine. ReversePort gives the
agent the tools, and every answer comes with the evidence behind it.

```text
What is ./MyGame made with? Show me the evidence, then plan a port to Unity.
```

## Quick start

Use Node.js 22.x from 22.23.4, 24.x from 24.22.1, or 26.12.1 and later:

```bash
npx reverseport setup
```

Pick your agents, review the changes and approve. Setup makes a backup of your existing configuration. Restart your
agent afterwards. To keep ReversePort outside npm's temporary cache, install it first with `npm install --global reverseport`
and run `reverseport setup`. It supports Claude Code, Codex, Cursor, Gemini CLI, GitHub Copilot, OpenCode and
[more agents](https://github.com/laaielichter/Reverseport/blob/main/docs/getting-started/installation.md#supported-agents). For any other agent, see
[Connect any agent](https://github.com/laaielichter/Reverseport/blob/main/docs/connect-any-agent.md): MCP, HTTP, the OpenAI, Anthropic and Gemini formats, or the shell.
[Manual MCP registration](https://github.com/laaielichter/Reverseport/blob/main/docs/getting-started/installation.md#mcp-registry) works too.

### Claude Code plugin

Use this instead of setup, not next to it. It adds the porting skills, the `port-architect` agent and the guard hooks:

```text
/plugin marketplace add laaielichter/reverseport
/plugin install reverseport@reverseport
```

### From source

```bash
git clone https://github.com/laaielichter/reverseport && cd reverseport
node bin/reverseport.mjs scan ./MyGame
```

ReversePort's own tools work right after the clone. For the deep-analysis engine and setup, run
`npm ci && npm run build` first.

## What it reads

| Target            | What you get                                                                                                                   |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| Godot 3 to 4.8    | `.pck`, also inside the `.exe`, back to an editable project: scripts, scenes, textures, audio and translations                 |
| Unity             | The C# of a Mono build, IL2CPP types and methods, asset bundles (textures with BC7, ASTC and HDR, meshes, audio), Addressables |
| Unreal            | `.pak` files, `.uasset` and `.umap` tables, IoStore file lists, texts and saves                                                |
| Ren'Py, GameMaker | Compiled scripts back to `.rpy` and `.gml`                                                                                     |
| Android and Java  | Java source from `.apk`, `.dex`, `.jar` and `.class`, without Java or JADX                                                     |
| Android and iOS   | The manifest and resources of an `.apk`, the `Info.plist` of an `.ipa`                                                         |
| .NET              | C# source from `.dll` and `.exe`, without a .NET SDK                                                                           |
| Executables       | Functions with annotated listings, who uses a text; packer, compiler, imports, names from Go, Rust and C++                     |
| Web and data      | Original sources from source maps, WebAssembly, SQLite, protobuf, saved HAR traffic and OpenAPI contracts                      |
| An unknown format | The layout, worked out from two or more sample files                                                                           |

[Every format, with what is read and what is only reported](https://github.com/laaielichter/Reverseport/blob/main/docs/capabilities.md). For pseudocode of native code,
ReversePort drives the Ghidra, Hopper or IDA that you have installed.

### Code back, with nothing to install

```bash
reverseport csharp ./MyUnityGame --action export --out ./source     # Unity Mono or .NET → C#, one file per class
reverseport java game.apk --action export --out ./source            # Android or a .jar → Java, one file per class
reverseport native game.exe --action uses --match "game over"       # which function shows this text? then read it
reverseport match original.o mine.o spawn                           # does my function compile to the same code?
```

- **C#**: coroutines, `async`, lambdas and LINQ come back as source. Newtonsoft.Json was decompiled, compiled again and gave
  the same test output. A method that cannot be rebuilt says so instead of guessing. [How it was measured](https://github.com/laaielichter/Reverseport/blob/main/docs/csharp.md)
- **Java and Android**: lambdas, enums, inner classes, `switch` and generics come back as source, and the app's own
  code is separated from its libraries. The ASM library was decompiled, compiled again and then rewrote 2,676 class files
  byte for byte like the original. [How it was measured](https://github.com/laaielichter/Reverseport/blob/main/docs/java.md)
- **Machine code**: x86, x86-64, ARM64 and MIPS, also without names, with texts and constants next to the instructions that use
  them. [Guide](https://github.com/laaielichter/Reverseport/blob/main/docs/native.md)
- **Matching**: agents often say "it matches" too early. `re_match` compares the code, names the first difference and its usual
  cause, and notices repeated attempts or a changed original. [Guide](https://github.com/laaielichter/Reverseport/blob/main/docs/matching.md)

### An unknown format, from samples

Give `re_struct` 2 to 32 files of a format that nobody documented:

```text
reverseport struct ./saves "*.sav"
 0  constant  "SAVE" 03 00 00 00 …     magic
12  u4le      length     the size of the file minus 16
16  u4le      checksum   CRC-32 of the bytes after this field
20  u4le      time       Unix time in seconds
24  u4le length + text   "Noor", "Alexandra", "Bo", "Player One"
 …  u4le      count      records of 12 bytes: u4le id, f4le, u4le
```

You also get a Kaitai Struct draft. The result is a hypothesis; more samples make it better.
[Full result and limits](https://github.com/laaielichter/Reverseport/blob/main/docs/re-struct.md).

### Other things it does

- **Compare builds**: files, packs, .NET types and methods, biggest changes first.
- **Investigate a whole build in one call**: `re_investigate` keeps a notebook, continues where it stopped and writes a
  [dossier](https://github.com/laaielichter/Reverseport/blob/main/docs/investigate.md).
- **Compare decompilers**: `re_crosscheck` shows where two to four providers disagree about a function
  ([guide](https://github.com/laaielichter/Reverseport/blob/main/docs/crosscheck.md)).
- **Keep proof**: a [proof case](https://github.com/laaielichter/Reverseport/blob/main/docs/proof-and-memory.md) ties each claim to saved evidence. In Claude Code, a hook
  stops a "done" while the case fails its check.
- **Flag text aimed at your agent**: the [injection shield](https://github.com/laaielichter/Reverseport/blob/main/docs/injection-shield.md) marks known phrasings in every
  tool result and removes nothing.
- **Work without files**: a name, store page or website is enough for a rebuild specification.

## Porting

| Route                                | Converted for you                                              | Written by your agent        |
| ------------------------------------ | -------------------------------------------------------------- | ---------------------------- |
| Godot → Unity or Godot C#            | Scenes, transforms, assets and a first C# draft of the scripts | Review and the `PORT:` lines |
| Godot → Unreal or three.js           | Scenes, transforms and assets                                  | Code, with an API map        |
| Unity → Godot                        | Scenes, prefabs, materials and assets                          | Code, with an API map        |
| Godot 3 → 4, RPG Maker → Godot       | Most of the project                                            | What the report lists        |
| Unity → Unreal, language to language | Transforms (Unity → Unreal)                                    | Code                         |

A port that compiles can still be wrong. These tools check it:

- **Same results?** `10 / 3`, `-3 % 7` and rounding `2.5` give other results in another language, without an error.
  `port_equiv` finds those lines, writes the same test inputs for both sides and names the likely cause. In
  [this run](https://github.com/laaielichter/Reverseport/blob/main/docs/port-equivalence.md), 153 of 200 results differed; with the suggested changes all 200 matched.
- **Real API names?** `re_apicheck` finds removed and invented names in Godot code and in
  [three.js code](https://github.com/laaielichter/Reverseport/blob/main/docs/threejs-api-check.md) (r105 to r188), with the replacement.
- **Same models, texts and modules?** `port_gltf_diff` compares two 3D exports ([guide](https://github.com/laaielichter/Reverseport/blob/main/docs/guides/gltf-porting.md)),
  `port_locale_audit` compares translation files ([guide](https://github.com/laaielichter/Reverseport/blob/main/docs/guides/port/localization.md)) and `port_wasm_link`
  finds WebAssembly imports that do not fit
  ([guide](https://github.com/laaielichter/Reverseport/blob/main/docs/guides/wasm/wasm-artifacts.md#check-a-bundle-before-loading)).
- **Same movement?** `port_trace` compares both games tick by tick, `port_visual` compares screenshots. See [strict CI checks and the training lab](https://github.com/laaielichter/Reverseport/blob/main/docs/agent-porting.md#require-complete-recordings-in-ci).
- **Anything missing?** `port_verify` finds leftovers, missing functions and empty bodies.

For a long port, `port_autopilot` works in small steps and stops when a decision is needed. Several agents can share
one plan. [Let an agent run a port](https://github.com/laaielichter/Reverseport/blob/main/docs/agent-porting.md) · [Prompts to try](https://github.com/laaielichter/Reverseport/blob/main/docs/prompts-to-try.md)

## Tools and skills

ReversePort has 105 tools of its own. An agent sees 74 tools, or 96 with the deep-analysis engine; `re_discover` finds the
rest, and a smaller list is one setting away. Ten skills teach the agent which tool comes next.
[Tool overview](https://github.com/laaielichter/Reverseport/blob/main/docs/tool-overview.md) · [Skills](https://github.com/laaielichter/Reverseport/blob/main/docs/agent-skills.md) · [Command line](https://github.com/laaielichter/Reverseport/blob/main/docs/getting-started/cli.md)

<a id="whats-new"></a>

Every release is in the [changelog](https://github.com/laaielichter/Reverseport/blob/main/CHANGELOG.md).

## How it compares

|                         | ReversePort                                           | A server for one disassembler | By hand               |
| ----------------------- | ----------------------------------------------------- | ----------------------------- | --------------------- |
| Best at                 | Games, builds and porting                             | Deep work in IDA or Ghidra    | One small question    |
| Game and mobile formats | Built in                                              | Not part of the job           | One tool per format   |
| C# from .NET and Unity  | Built in                                              | Needs a .NET tool             | ILSpy or dnSpyEx      |
| Java from Android apps  | Built in                                              | Needs JADX                    | JADX                  |
| Native code             | Listings built in, pseudocode through your own tool   | Deepest in its own tool       | The tool's own window |
| Checking a rewrite      | `re_match`: same machine code or the first difference | Up to the agent               | objdump and diff      |
| Unknown file formats    | Layout from sample files                              | Hex view                      | Hex editor            |
| Porting                 | Plan, API maps, drafts, scene conversion and checks   | Not part of the job           | Rewrite and compare   |
| Proof                   | Saved evidence for each claim                         | Up to the agent               | Your notes            |

If you work in IDA or Ghidra all day, a server for that tool goes deeper. The deep-analysis engine inside ReversePort is
[REA](https://github.com/morluto/rea); without the game formats and porting, REA itself is a good choice too.

## FAQ

**Is anything paid?** No. Everything in ReversePort is free and MIT licensed, with no account and no API key. For
pseudocode the free Ghidra is enough; IDA and Hopper are optional.

**Is this legal?** Use it on software you own or are allowed to analyse. ReversePort does not decrypt, crack or bypass
DRM, anti-cheat or licensing. See [RESPONSIBLE-USE.md](https://github.com/laaielichter/Reverseport/blob/main/RESPONSIBLE-USE.md).

**Does it upload my files?** No. It runs on your machine, only reads the target and writes output to new folders.
There is no telemetry; [PRIVACY.md](https://github.com/laaielichter/Reverseport/blob/main/PRIVACY.md) lists the few times it uses the network.

**Where do I get it?** Only from npm as [`reverseport`](https://www.npmjs.com/package/reverseport), the MCP Registry
as `io.github.laaielichter/reverseport`, or this repository. Copies under other names are not ours.

**Does it port my code automatically?** Scenes, transforms and assets convert automatically. GDScript going to Godot
C#, Unity or three.js (TypeScript) gets a mechanical first draft from `port_draft`: the logic, types, signals and node
paths are translated, and every line that needs a decision carries a `PORT:` comment. The TypeScript drafts are tested
against values recorded in Godot 4.8. Your agent reviews and finishes each unit with the API
map for the engine pair; other routes are written by the agent directly. `port_verify` then checks for leftovers,
missing functions and dormant logic (stub bodies, functions nothing calls, silenced warnings), so a port that
"compiles" but does nothing is not reported as done.

**Do I need Ghidra?** Only for pseudocode of native binaries. ReversePort finds Ghidra, Hopper or IDA but never installs
them. C# from .NET and Unity Mono builds, listings and references of machine code, packs, Godot, Ren'Py and GameMaker
scripts, Unreal assets, IL2CPP metadata, build diffs, lookup, blueprints and porting need nothing extra.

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

- [**Stashpad**](https://github.com/laaielichter/stashpad): memory for agents that you can read and review. Proof cases
  can send their findings there ([how](https://github.com/laaielichter/Reverseport/blob/main/docs/proof-and-memory.md#memory-across-sessions-stashpad-optional)).
  `/plugin install stashpad@reverseport`
- [**agentdisk**](https://github.com/laaielichter/agentdisk): shows what agents left on your disk and cleans it up with
  undo ([how](https://github.com/laaielichter/Reverseport/blob/main/docs/getting-started/installation.md#disk-use-agentdisk-optional)). Needs the `agentdisk` binary.
  `/plugin install agentdisk@reverseport`
- [**HalluciForge**](https://github.com/laaielichter/HalluciForge): checks what an agent claims against what really
  happened. It works on its own; there is no integration yet.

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
- Code: [.NET and Unity Mono to C#](https://github.com/laaielichter/Reverseport/blob/main/docs/csharp.md), [Android and Java to Java](https://github.com/laaielichter/Reverseport/blob/main/docs/java.md), [machine code](https://github.com/laaielichter/Reverseport/blob/main/docs/native.md), [checking a match](https://github.com/laaielichter/Reverseport/blob/main/docs/matching.md).
- Formats: [Godot packs and exports](https://github.com/laaielichter/Reverseport/blob/main/docs/godot-pck.md), [Ren'Py](https://github.com/laaielichter/Reverseport/blob/main/docs/renpy.md), [GameMaker](https://github.com/laaielichter/Reverseport/blob/main/docs/gamemaker.md), [Unreal](https://github.com/laaielichter/Reverseport/blob/main/docs/unreal.md), [Android and iOS](https://github.com/laaielichter/Reverseport/blob/main/docs/android-ios.md), [unknown formats from samples](https://github.com/laaielichter/Reverseport/blob/main/docs/re-struct.md).
- [One investigation, start to finish](https://github.com/laaielichter/Reverseport/blob/main/docs/investigate.md): `re_investigate`, its notebook, dossier and limits.
- [Injection shield](https://github.com/laaielichter/Reverseport/blob/main/docs/injection-shield.md): what it reports, what the agent sees and its limits.
- [Let an agent run a port](https://github.com/laaielichter/Reverseport/blob/main/docs/agent-porting.md): steps, shared plans, timing and screenshots.
- [Same results after a port](https://github.com/laaielichter/Reverseport/blob/main/docs/port-equivalence.md) and [three.js API check](https://github.com/laaielichter/Reverseport/blob/main/docs/threejs-api-check.md).
- [Saved web traffic and API contracts](https://github.com/laaielichter/Reverseport/blob/main/docs/guides/web/captured-api-reconstruction.md).
- [Walkthrough: Godot → three.js](https://github.com/laaielichter/Reverseport/blob/main/docs/walkthrough-godot-to-threejs.md): a small port, every command run and its output pasted.
- [GDScript to C# first draft](https://github.com/laaielichter/Reverseport/blob/main/docs/gdscript-to-csharp.md): real Godot C# and Unity drafts, `PORT:` markers, and reviewing a planned unit.
- [GDScript to TypeScript for three.js](https://github.com/laaielichter/Reverseport/blob/main/docs/gdscript-to-typescript.md): what the draft keeps, what was measured against Godot 4.8, and what is missing.
- [Proof cases, guard hooks and memory](https://github.com/laaielichter/Reverseport/blob/main/docs/proof-and-memory.md): `re_case`, the Claude Code hooks, the optional Stashpad link and context cost.
- [Challenge self-check](https://github.com/laaielichter/Reverseport/blob/main/bench/README.md): programs with known answers (from rea-lab) and what `re_binary` reveals.
- [Rated by agents](https://github.com/laaielichter/Reverseport/blob/main/AGENT-RATINGS.md): independent agent reviews, round by round, and what is still open.
- [Nederlands](https://github.com/laaielichter/Reverseport/blob/main/docs/README.nl.md) · [Polski](https://github.com/laaielichter/Reverseport/blob/main/docs/README.pl.md) · [AGENTS.md](https://github.com/laaielichter/Reverseport/blob/main/AGENTS.md) for contributors · [CONTRIBUTING.md](https://github.com/laaielichter/Reverseport/blob/main/CONTRIBUTING.md)

## Star history

<a href="https://www.star-history.com/#laaielichter/Reverseport&Date"><img src="https://api.star-history.com/svg?repos=laaielichter/Reverseport&type=Date" alt="Star history of ReversePort" width="560"></a>

## Credits

The deep-analysis engine is based on [REA: Reverse Engineer Anything](https://github.com/morluto/rea) main
[`72d5e72e6`](https://github.com/morluto/rea/tree/72d5e72e6d7b7997c4ecb11972fc405be8ec67d2), after 6.8.0 (MIT).
Proof cases are ported from [Digfox](https://github.com/Devaretanmay/digfox) (MIT) and the guard hooks follow
[rea-jev](https://github.com/juan-viox/rea-jev) (MIT); the challenge self-check uses
[rea-lab](https://github.com/pablodiazjorge/rea-lab)'s generator and oracle (MIT). Third-party components are listed in
[THIRD_PARTY_NOTICES.md](https://github.com/laaielichter/Reverseport/blob/main/THIRD_PARTY_NOTICES.md). Thanks to everyone who has contributed:
[@chinmayee5599](https://github.com/chinmayee5599) (Quake PAK support), [@jay23606](https://github.com/jay23606) and
[@rogal01](https://github.com/rogal01) (GDScript properties in the C# drafts, focus and depth in `re_graph`, the Unity to
three.js map and the Polish README).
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
