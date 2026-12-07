# CrossCheck: independent function observations

CrossCheck is a read-only diagnostic for authorized native binary analysis. It compares retained REA function evidence from two to four distinct provider IDs without launching a provider, modifying the target, or exposing decompiled text in the report. It requires the built local REA modules (included in the full npm distribution). It does not download tools or run the target.

## Collect and compare

Collect complete `analyze_function` Evidence with each explicitly selected, configured provider on the same binary. For example, where both providers are available:

```sh
reverseport function ./sample main --provider ghidra --detail complete > ghidra.json
reverseport function ./sample main --provider ida --detail complete > ida.json
```

Save the following request as `sources.json`:

```json
{
  "sources": [{ "file": "ghidra.json" }, { "file": "ida.json" }]
}
```

```sh
reverseport crosscheck --request sources.json
```

The same request can be sent to MCP tool `re_crosscheck` or the local HTTP API. The files may be complete Evidence records or canonical Evidence bundles; select an `evidenceId` when a bundle contains several function observations. Summary-only results and arbitrary pseudocode exports are not valid input.

For stronger entry correspondence, add an `address_to_file_offset` Evidence record in `mappingFile` (or its `mappingId` in the same canonical bundle). The mapping must refer to the exact entry and the same artifact, provider and analysis-profile digest. Not every provider or retained profile can supply such a record; omit it rather than invent a mapping.

## Read the report

| Identity                 | Meaning                                                                   |
| ------------------------ | ------------------------------------------------------------------------- |
| `entry-offset-agreement` | Both provider records report the same physical entry offset.              |
| `entry-offset-conflict`  | Both report different offsets; the pair is not compared.                  |
| `symbol-candidate`       | REA recognizes a stable symbol match; correspondence remains provisional. |
| `unresolved`             | No adequate entry or symbol correspondence; the pair is not compared.     |

The report retains the original Evidence IDs, analysis-profile digests, optional mapping IDs, comparison dimensions and exact representation digests. REA's existing comparison engine owns normalization and unknown-coverage semantics. Exact pseudocode/assembly hashes are separate representation diagnostics, not semantic comparisons. No engine wins a vote; do not promote agreement to proof of correctness.

CrossCheck v1 supports same-hash, same-architecture ELF, PE and single-image Mach-O records. Inputs must identify different provider IDs and concrete versions, and must be static artifact-bound Evidence. Each file is capped at 4 MiB, the total at 16 MiB, with depth and node limits before recursive validation. Use smaller selected evidence exports if the bounds are exceeded.

Evidence IDs commit to contents, not to the identity or honesty of a producer. CrossCheck does not re-read the executable, verify provider signatures, establish full function extent or prove semantic equivalence. Live provider orchestration and independently verified entry mapping are future work. The original Evidence remains the source of truth; review differences and unknowns before reconstructing behavior.

## Verify with real providers

On Linux or macOS, with a C compiler and two explicitly configured providers, run the opt-in verifier from a built checkout:

```sh
node port/verify-crosscheck.mjs ghidra hopper
```

The verifier compiles a disposable source-owned fixture, captures complete pseudocode Evidence from both providers, and checks that every observation preserves the artifact hash. It exercises the dispatcher and CLI with the same retained records, reverses their order, and checks that altered pseudocode is rejected by Evidence validation.

On Linux, the verifier uses GNU `readelf` to check both reported addresses against the defined ELF function symbol. It independently derives the physical entry offset from the executable file-backed segment and checks Ghidra's mapping when Ghidra is selected. A provider can report the correct address yet omit symbol provenance, as Kuna does. In that case the verifier checks that CrossCheck preserves `unresolved` and omits pairwise comparisons. On macOS, the verifier requires retained named-symbol correspondence. A missing provider or a disagreement with the fixture reference fails the verification.
