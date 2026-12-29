# One investigation, start to finish (`re_investigate`)

A real build has thousands of files and a dozen formats. An agent that calls one tool at a time has to guess which
tool comes next, fills its context with results and forgets what it found when the context is reset.
`re_investigate` does the whole job in one resumable call: it plans the tools that fit what is really in the target,
runs them in order within a budget, and keeps a notebook on disk in which every finding names the tool, the file and
the offset it rests on.

It adds no reader of its own. Every fact comes from one of the other tools (`re_scan`, `re_binary`, `re_archive`,
`re_il2cpp`, `re_wasm`, `re_secrets`, ...), called with the same checks as when you call them yourself.

## What one call does

```bash
reverseport investigate ./Build
```

1. **Identify.** `re_scan` on a folder; for a single file, the reader that fits it or `re_probe`.
2. **Plan.** From what was found: packs and archives, executables and libraries (also those without an extension,
   by their first bytes), IL2CPP metadata, WebAssembly, compiled Lua and Python, SQLite, Unreal files, Addressables
   catalogs, source maps, and for the whole tree endpoints and credential formats, rule matches and third-party
   components. The largest files that nothing claims get `re_probe`.
3. **Follow.** A result plans more steps. A pack is unpacked into the investigation folder and scanned as a target
   of its own, so a Godot `.pck` becomes a project with a dependency graph and a port order; compiled Godot scripts
   and binary scenes go through `re_decode` first. A .NET assembly, such as the `Assembly-CSharp.dll` of a Unity Mono
   build, is written as C# by [`re_csharp`](csharp.md) and scanned as source; the code of an `.apk`, `.dex` or `.jar` is written as Java by [`re_java`](java.md). A Go or Rust binary goes to `re_gosym`, a larger native binary to `re_classes`, source maps to `re_sourcemap` and then a scan of the
   recovered tree.
4. **Record.** Findings go into the notebook. The same fact from another step is stored once; when two different
   tools report it, it is marked `corroborated`.
5. **Stop at the budget** (`maxSteps`, default 12; `maxSeconds`, default 60) and save the plan. The answer carries
   `nextCall`, with the budget and options of this call; calling it goes on where this call stopped, in this session
   or a later one.

The answer of a run is short: the steps that ran, the stack, the twelve most important findings, the path of the
dossier and `next`. This is the first call on a small build made for this page (a Godot pack, a launcher, a .NET
assembly, a WebAssembly module, a web bundle with a source map, a zip, an Electron archive and a config file),
shortened:

```json
{
  "id": "build-ca182a",
  "status": "partial",
  "budget": {
    "stepsRun": 4,
    "maxSteps": 4,
    "stoppedBy": "steps",
    "pending": 10,
    "deferred": 0
  },
  "ran": [
    {
      "step": "S001",
      "tool": "re_scan",
      "on": ".",
      "status": "done",
      "findings": 3
    },
    {
      "step": "S005",
      "tool": "re_binary",
      "on": "Tiny.exe",
      "status": "done",
      "findings": 4
    },
    {
      "step": "S006",
      "tool": "re_binary",
      "on": "Managed/Game.dll",
      "status": "done",
      "findings": 3
    },
    {
      "step": "S002",
      "tool": "re_archive",
      "on": "Tiny.pck",
      "status": "done",
      "findings": 1,
      "confirmed": 1
    }
  ],
  "findings": {
    "total": 11,
    "corroborated": 1,
    "top": [
      {
        "id": "F001",
        "kind": "engine",
        "statement": "Godot exported game (an exported build); version 4.3.0 (re_archive S002)",
        "confidence": "observed",
        "from": "re_scan S001 Tiny.pck",
        "corroborated": true
      }
    ]
  },
  "next": "re_investigate {\"id\":\"build-ca182a\",\"maxSteps\":4} runs the next 4 of 10 planned steps",
  "nextCall": {
    "tool": "re_investigate",
    "arguments": { "id": "build-ca182a", "maxSteps": 4 }
  }
}
```

Two more calls finish it: 32 steps, among them the unpacked pack scanned as a Godot project
(`Tiny.pck!main.tscn: Godot main scene`), the credential format in `config.json` with file and offset and without
its value, and a route that ends in `port_plan` on the unpacked project.

## The notebook

Everything is in `workspace/investigations/<id>/` (the workspace is `~/.reverseport`, or `REVERSEPORT_HOME`):

| File                              | What it holds                                                                                |
| --------------------------------- | -------------------------------------------------------------------------------------------- |
| `investigation.json`              | The plan (every step with its status and reason) and every finding                           |
| `steps/S003-re_binary.json`       | The complete result of that step, with the tool name and arguments that made it              |
| `DOSSIER.md`                      | The report, rewritten after every run                                                        |
| `dossier.json`                    | The same as data: stack, route, limitations, findings                                        |
| `unpacked/`, `decoded/`           | What was unpacked or decoded from packs in the target                                        |
| `sourcemaps/`, `csharp/`, `java/` | Sources recovered from source maps, C# from .NET assemblies, Java from Android and Java code |
| `il2cpp/`                         | C# skeletons from IL2CPP metadata                                                            |

A finding:

```json
{
  "id": "F041",
  "kind": "credential",
  "statement": "AWS access key id (AKIA/ASIA + 16 characters) in config.json (value redacted)",
  "confidence": "observed",
  "source": {
    "step": "S009",
    "tool": "re_secrets",
    "file": "config.json",
    "offset": 58
  }
}
```

- `confidence` is `observed` when a tool read it in the file, and `inferred` when it is a conclusion from a marker
  (a rule match, an import that suggests a capability, a section with high entropy).
- `source.file` is relative to the target. A file inside a pack is written `Tiny.pck!main.gd`.
- `also` lists the other steps that reported the same fact; `corroborated: true` means at least two different tools
  did.
- Kinds: `engine`, `runtime`, `language`, `toolchain`, `entry-point`, `inventory`, `archive`, `unpacked`, `binary`,
  `code-inventory`, `structure`, `source-recovered`, `component`, `capability`, `protection`, `packaging`,
  `endpoint`, `credential`, `crypto`, `data-store`, `format`, `marker`, `observation`, `unknown`, `limitation`,
  `note`.

## Actions

| Call                                                              | Answer                                                                      |
| ----------------------------------------------------------------- | --------------------------------------------------------------------------- |
| `{path}` or `{id}`                                                | Start, or go on with the plan (`action: "run"` is the default)              |
| `{id, action: "status"}`                                          | The plan: done, pending, failed, not applicable, skipped and deferred steps |
| `{id, action: "findings", kind?, match?, step?, limit?, offset?}` | A page of the notebook                                                      |
| `{id, action: "step", step: "S003"}`                              | One step, its findings and its complete tool result                         |
| `{id, action: "note", statement, step?, file?, locator?}`         | Add your own finding; it is kept as kind `note`, confidence `inferred`      |
| `{id, action: "report", to?}`                                     | Rewrite the dossier; `case: true` also files the evidence in a proof case   |
| `{action: "list"}`                                                | The investigations in this workspace                                        |

Options of a run:

- `goal` sets the order of the steps: `understand` (default), `port` (code before the rest), `audit` (endpoints,
  credentials, rules and components right after identification), `assets` (packs and data first).
- `to` names the port target, so the route in the dossier carries the exact `port_plan` and `port_map` calls. It
  works with `report` too, and is kept for later reports.
- `maxSteps` (1 to 200) and `maxSeconds` (1 to 3600). The time limit is checked between steps; a step that has
  started is not interrupted, and at least one step runs per call.
- `deep: true` also runs the deferred steps, also those planned during the same call. A normal run examines four
  executables, four packs and two or three files of each other kind per tree, nearest to the top and largest first,
  and defers the rest; a pack over 128 MiB or with more than 20,000 entries is listed but its unpacking is deferred.
- Unpacking has a budget: 128 MiB per pack and 512 MiB for the whole investigation, so a pack of packs cannot fill
  the disk. With `deep: true` the investigation may unpack 4 GiB in all, and one pack may take what is left of it.
  One extract writes at most 20,000 entries, also with `deep`. A pack that was unpacked in part gets a `limitation`
  finding that says why; an unpack step past the budget is deferred (or, with `deep`, skipped with the reason).
- `unpack: false` lists packs without unpacking them, and holds unpack steps an earlier run planned. A later run
  without it plans and runs the unpacking that was held.
- `fresh: true` discards the stored investigation and starts again, given its path or its id.

On resume the target is compared with what it was (file count, size, newest change). If it changed, the answer says
so in `warnings`; the earlier findings then describe the old state. A path resumes the investigation of that folder
however it is spelled: on Windows without regard to case or drive letter, and through symbolic links.

## The dossier and the route

`DOSSIER.md` has the stack, entry points and structure, code, packs and data, network and credentials, components,
protection, unidentified data, the notes agents added, a route to a port or rebuild, what was not covered, and a
table of every step. Each line ends with the finding id, the tool, the step and the place.

The route is chosen from the findings, most direct first:

- a source tree (the target itself, or one unpacked or decoded from a pack) → `port_plan {source, to}`;
- recovered sources from source maps → `re_scan` on that folder;
- an IL2CPP build → names survive but method bodies are native code, so `re_blueprint` from the class skeleton;
- .NET assemblies that were not exported yet → `re_csharp`; Android or Java code → `re_java`;
- only native code → [`re_native`](native.md), the deep-analysis engine (`open_binary`) or a clean-room `re_blueprint`;
- protection or encryption → reported and never bypassed.

## With a proof case

`re_investigate` collects; [`re_case`](proof-and-memory.md) argues. `{id, action: "report", case: true}` opens a
proof case and saves the result file of every finished step as evidence (SHA-256, the tool and step as locator, the
findings as note). Called again after more steps ran, it adds the steps that finished since to the same case. Claims,
decisions and tests are then yours to record, each citing that evidence.

## Limits

- It examines what the other tools can read. A format none of them reads ends as an `unknown` finding with its
  entropy and any embedded files, not as a guess.
- Function bodies of native code are not read here; that is the deep-analysis engine.
- Encrypted packs and scripts are reported as `protection`; nothing is decrypted.
- Findings are capped at 60 per step and 5,000 per investigation, and a plan at 400 steps; what did not fit is
  counted on the step (`findingsNotStored`) and the full result stays in `steps/`.
- A finding is as right as the tool behind it. `re_secrets` matches formats, `re_rules` markers and `re_sbom`
  version strings: `inferred` findings are leads to check.
- Text taken from the target (names, strings, descriptions) is data. The
  [injection shield](injection-shield.md) marks text that reads like instructions: in answers, at the top of
  `DOSSIER.md`, and in evidence notes filed in a proof case. File names cannot add lines to `DOSSIER.md`, and
  credentials in URL paths (Telegram bot tokens, Discord and Slack webhook tokens) are redacted like other credentials.
- Tested on builds made in code (`port/test/investigate.test.mjs`): a mixed Godot, .NET, WebAssembly and web build,
  a Unity IL2CPP layout, an encrypted pack and plain data files. It has not been measured on large commercial
  builds here.
