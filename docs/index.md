---
layout: home

hero:
  name: ReversePort
  text: Reverse Engineer Anything
  tagline: Understand games, binaries, applications, and runtime behavior with one CLI and MCP server, and port between engines.
  actions:
    - theme: brand
      text: Get started
      link: /installation
    - theme: alt
      text: View on GitHub
      link: https://github.com/laaielichter/reverseport

features:
  - title: Investigate with your agent
    details: Connect ReversePort to your coding agent, describe the app or feature you want to understand, and follow the evidence.
    link: /mcp-prompts
  - title: Inspect across formats
    details: Explore Godot, Unity, Unreal, Ren'Py and GameMaker builds, native binaries, JavaScript and Electron apps, source maps, WebAssembly, SQLite databases, .NET assemblies, Android and iOS packages, firmware, and websites.
    link: /capabilities
  - title: Keep the evidence
    details: Analysis runs locally and returns observations, limitations, and unknowns through the CLI and MCP.
    link: /mcp-contracts
---

## Start with one command

```bash
npx reverseport setup
```

Choose your agent, review the planned changes, and approve setup. Native binary
analysis can use an existing Hopper, Ghidra, or IDA installation; static
JavaScript analysis needs no native analysis engine.

For a first result from an extracted JavaScript application or ASAR:

```bash
npx -y reverseport@latest analyze-javascript-application /absolute/path/to/app --json
```

See [installation and setup](getting-started/installation.md) for requirements and configuration.

For runtime instrumentation, see the [Frida guide](guides/runtime/frida-instrumentation.md).

## Choose a guide

The [documentation directory](README.md) lists every guide by domain. To port a
game to another engine, start with the
[walkthrough from Godot to three.js](walkthrough-godot-to-threejs.md); to
turn a GDScript file into a C# first draft, see
[the GDScript-to-C# guide](gdscript-to-csharp.md) or
[the guide for TypeScript](gdscript-to-typescript.md); to connect an agent without `reverseport setup`, see
[connect any agent](connect-any-agent.md). [Capabilities](capabilities.md) lists every supported format with what
is read and what is only reported.

To localize a project, follow [Translate a small Godot game](guides/games/translate-a-game.md).

To have a whole build examined in one resumable call, with every finding traced to a tool, file and offset, see
[one investigation, start to finish](investigate.md) (`re_investigate`).

To get code back from a build with nothing installed: [C# from .NET and Unity Mono](csharp.md) (`re_csharp`),
[Java from Android apps and `.jar` files](java.md) (`re_java`),
[machine code](native.md) (`re_native`), and a check that a rewritten function compiles to
[the same machine code](matching.md) (`re_match`).

For what a build holds besides its engine, the [tool overview](tool-overview.md) lists thirteen readers: source
maps (`re_sourcemap`), endpoints and keys with credential values redacted (`re_secrets`), rules (`re_rules`),
components (`re_sbom`), WebAssembly (`re_wasm`), protobuf and other wire formats (`re_wire`), SQLite (`re_sqlite`),
Python and Lua bytecode (`re_python`, `re_lua`), Go, Rust and C++ names (`re_gosym`, `re_classes`), Unity
Addressables (`re_addressables`) and Unity materials to Godot (`port_material`).

Two things work on every target: [`re_struct`](re-struct.md) works out an unknown binary format from sample
files, and the [injection shield](injection-shield.md) flags text in a target that is written for the AI agent
reading it.

| Task                                                | Guides                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| --------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Identify a desktop installation                     | [Runtime candidates, evidence and follow-up files](desktop-applications.md)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Inspect native functions, references, or types      | [Machine code without a disassembler](native.md), [is it the same machine code](matching.md), [Native binaries](guides/native/native-investigation.md), [Go metadata](guides/native/go-binaries.md), [Rust dependencies](rust-binaries.md), [CPython pyc files](python-pyc.md), [PE certificates](pe-certificates.md), [PE imports](pe-imports.md), [PE TLS/load config](pe-load-config.md), [ELF notes](elf-notes.md), [Linux kernel modules](kernel-modules.md), [Apple IPS](apple-ips.md), [Erlang BEAM](erlang-beam.md), [offline ELF layout](guides/native/binary-diagnostics.md), [recorded crashes](guides/native/recorded-crashes.md)                                                                                                                                                                                                                  |
| Select a native provider or import format           | [Ghidra semantics](providers/ghidra-provider.md), [Windows](providers/windows-ghidra-p0.md), [DOS](providers/ghidra-dos.md), [raw bytes](providers/raw-binary.md), [GameCube DOL](ghidra-dol.md), [MIPS](providers/ghidra-mips.md), [RISC-V](providers/ghidra-riscv.md), [PowerPC](ghidra-ppc.md), [PSP](providers/ghidra-psp.md), [NativeAOT](providers/ghidra-nativeaot.md), [IDA](providers/ida-provider.md), [Kuna](kuna-provider.md), [JEB](providers/jeb-analysis.md)                                                                                                                                                                                                                                                                                                                                                                                    |
| Analyze JavaScript or Electron artifacts            | [Static analysis](guides/javascript/javascript-artifact-reconstruction.md), [tracing and comparisons](guides/javascript/javascript-application-workflows.md), [application graph](guides/javascript/javascript-application-graph.md), [source recovery](guides/javascript/javascript-recovery.md)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Compare static JavaScript with runtime observations | [Runtime attribution](guides/javascript/javascript-runtime-observation.md), [reconciliation](guides/javascript/javascript-runtime-reconciliation.md), [Electron observation](guides/javascript/electron-observation.md), [Electron fuses](electron-fuses.md)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| Read game builds and formats                        | [.NET and Unity Mono to C#](csharp.md), [Android and Java to Java](java.md), [Godot packs and exports](godot-pck.md), [Ren'Py](renpy.md), [GameMaker](gamemaker.md), [Unreal](unreal.md), [Android and iOS packages](android-ios.md), [unknown formats from samples](re-struct.md), [IL2CPP metadata](il2cpp-metadata.md)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Inspect assemblies, packages, or firmware           | [Godot PCK](godot-pck.md), [UnityFS](unityfs.md), [wxapkg](wxapkg.md), [U-Boot uImage](uimage.md), [.NET](guides/managed/managed-code-analysis.md), [Python packages](python-packaged-applications.md), [Android](guides/android/android-analysis.md), [APK signatures](apk-signature.md), [Apktool resources](guides/android/apktool-resource-analysis.md), [ADB acquisition](guides/android/adb-device-analysis.md), [Apple](guides/apple/apple-application-analysis.md), [Harmony](guides/harmony/harmony-analysis.md), [firmware](guides/firmware/firmware-analysis.md), [Device Tree](devicetree.md), [FIT images](fit-images.md), [UF2/DfuSe](uf2-dfuse.md), [Flutter](guides/android/flutter-analysis.md), [ESP images](esp-image.md), [ESP flash images](esp-flash-image.md), [WASM](guides/wasm/wasm-artifacts.md), [EVM](guides/evm/evm-bytecode.md) |
| Observe or compare a browser scenario               | [CDP observation](guides/web/browser-observation.md), [scenarios](guides/web/browser-scenario-contract.md), [runtime evidence](guides/web/web-runtime.md), [historical captures](guides/web/web-network-captures.md)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Serve recorded behavior as an agent environment     | [Agent environments](agent-environments.md)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Trace captured website source                       | [Source locations](guides/web/web-source-location.md), [module traces](guides/web/website-module-trace.md), [script export](guides/web/website-script-export.md)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Capture and compare a command                       | [Process capture](guides/runtime/process-capture.md)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Use CLI/MCP and retain evidence                     | [CLI](getting-started/cli.md), [MCP contracts](reference/mcp-contracts.md), [agent prompts](getting-started/mcp-prompts.md), [obligation ledgers](reference/reconstruction-obligation-ledgers.md)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |

To audit a Unity project after moving or copying assets, see [Find missing Unity references](guides/games/unity-missing-references.md).

For development, use [testing](development/testing.md), [client verification](development/client-verification.md),
[tool design](development/tool-design.md), [admission limits and recovery](design/limits-and-recovery.md),
and [releasing](development/releasing.md).
[Reconstruction readiness](development/reconstruction-readiness.md) describes a development
conformance verifier. [The 6.2 migration](migrations/migration-6.2.md) records that release's
compatibility changes; [the roadmap](development/roadmap.md) tracks future work.

![ReversePort inspecting a native binary in Hopper](./assets/rea-hopper-analysis.png)
