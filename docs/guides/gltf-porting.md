# Check a 3D export before engine testing

A clip can retain its duration and channel count while targeting the wrong joint. Start with two authorized
exports and inspect the target of each changed channel. Run these commands from a checkout.

```sh
node bin/reverseport.mjs port_gltf_diff --file before.gltf --target after.gltf --section clips
node bin/reverseport.mjs re_gltf_bindings --file after.gltf
node bin/reverseport.mjs re_gltf_impact --file after.gltf --id nodes/1
node bin/reverseport.mjs port_gltf_budget --file after.gltf --args '{"limits":{"triangles":50000,"bufferBytes":8000000}}'
node bin/reverseport.mjs port_gltf_support --file after.gltf --args '{"supported":["KHR_materials_unlit"]}'
```

The same names and arguments work through MCP. In compact mode call `re_discover` with
`{"query":"gltf","limit":100}`. Pin the two source hashes before paging. Keep the same files,
section and flags, then pass the returned `nextOffset` as `offset` until null. Counts cover all pages.
A change carries a resource identity and the two local IDs. Run impact in the file that owns the ID.
For example, the retarget test yields `{"counts":{"clips":1}}` with a change from Hand to Arm.
An absent side means added or removed. Large facts include a SHA-256 digest and a short preview.

## Ten comparison sections

| Section    | What to review                                                                   |
| ---------- | -------------------------------------------------------------------------------- |
| hierarchy  | Default scene, root membership, children, mesh and camera links                  |
| pose       | Local matrix or translation, rotation and scale with defaults                    |
| geometry   | Per-primitive topology, indices, named attributes and accessor descriptions      |
| materials  | Primitive assignments, core metallic/roughness factors, alpha and culling        |
| textures   | Core texture slots, UV set, sampler settings and image URI digests or view links |
| rigs       | Skin assignments, ordered joints, skeleton root and inverse bind accessor shape  |
| morphs     | Primitive target attributes, target names and default weights                    |
| clips      | Channel destinations, interpolation, input/output shapes and time bounds         |
| cameras    | Projection, field of view, aspect, magnification and clipping planes             |
| extensions | Changes to required and used extension sets                                      |

## Ten companion tools

| Tool              | Decision it supports                                                                |
| ----------------- | ----------------------------------------------------------------------------------- |
| re_gltf_inventory | Locate resource IDs and review unnamed or duplicate identities                      |
| re_gltf_links     | Locate missing core references by owner and field                                   |
| re_gltf_closure   | Follow dependencies from an ID, including shortest-path predecessor and distance    |
| re_gltf_impact    | Follow reverse links to find consumers to retest                                    |
| re_gltf_orphans   | Review resources unreachable from scenes and animations, never delete automatically |
| port_gltf_budget  | Check declared nodes, primitives, vertices, triangles, bufferBytes or channels      |
| port_gltf_support | Block missing required extensions and review optional fallbacks separately          |
| re_gltf_bindings  | Locate duplicate or unresolved node/path bindings within a clip                     |
| re_gltf_timing    | Derive sampler durations from declared bounds and flag unavailable values           |
| re_gltf_layout    | Check dense scalar/vector byte spans against declared views, including stride       |

## Evidence and limits

Local UTF-8 glTF 2 JSON or GLB 2, up to 16 MiB per file. No network, external reads via URIs, writes,
decompression or provider. The graph covers selected core references. Extensions may add other edges.
Matching uses unique names within each resource kind, falling back to local indices. Review fallback
counts and inventory before trusting a match. Anonymous reordering, renames, different transform
representations and primitive order may produce differences. Node order within a child list is ignored.
Accessors are compared by selected properties, so same-shape stream changes can be invisible.

For embedded dense GLB streams, add `--payload` to compare logical scalar/vector bytes, excluding
stride padding. Inspect `hashedAccessors` for coverage on each side. All referenced streams are processed
before section filtering. Unsupported streams such as sparse data, matrices or external buffers fail this
mode. Image bytes, extension bodies and animation playback remain outside the check. The implementation
bounds resource and edge work, hashing to 64 MiB per file and interleaved hashing to one million iterations.
Budgets sum primitives once per mesh, including unused meshes. They cannot predict draw calls, GPU memory
or frame rate. Validate inputs separately and confirm results with engine captures and `port_trace`.

## Comparison and reproduction

ReversePort `re_scan` and `re_rules` were run on two public three-file samples. Keywords were used for
navigation, followed by source review. No competitor implementation was bundled or executed.

| Sample                                                                                                                        | What the reviewed code covers                                            | Paired test in ReversePort                                               |
| ----------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------ | ------------------------------------------------------------------------ |
| [Khronos Validator](https://github.com/KhronosGroup/glTF-Validator) — ISSUES.md, lib/src/base/animation.dart and skin.dart    | Within-file checks such as duplicate animation targets                   | Move a channel to a different existing node without creating a duplicate |
| [glTF Transform](https://github.com/donmccurdy/glTF-Transform) — README.md, packages/functions/src/inspect.ts and resample.ts | Inspection includes channel counts and duration. Resampling changes keys | Change an interior timestamp while retaining count and declared range    |

These cases measure selected changes across exports. They provide no overall ranking or speed comparison.
The [glTF specification](https://registry.khronos.org/glTF/specs/2.0/glTF-2.0.html) defines strides and
accessor layout. [Godot import settings](https://docs.godotengine.org/en/stable/tutorials/assets_pipeline/importing_3d_scenes/advanced_import_settings.html)
include animation optimization, so review intentional changes before treating them as defects.

Run `node --test port/test/gltf.test.mjs port/test/relay.test.mjs port/test/reconstruction-workflows.test.mjs`.
For a manual check use the JSON exports from [Khronos Sample Assets](https://github.com/KhronosGroup/glTF-Sample-Assets/tree/main/Models).
Observed with the budget and timing tools on AnimatedCube were 12 declared triangles and 2 seconds.
SimpleSkin reported 8 triangles and 5.5 seconds, with one matrix layout left unknown.
