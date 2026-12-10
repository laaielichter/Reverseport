# Twenty passive reconstruction capabilities

## Problem and scope

An agent reconstructing an application needs observations about the API it used, the contract it should preserve, and project paths that will survive a platform move. Extracting plain strings or examining one binary cannot answer these questions. Existing `re_probe`, `re_sbom`, `re_secrets` and `re_graph` keep ownership of byte inspection, component inventory, credential detection and source dependency graphs respectively.

Three local read-only tools provide twenty independently testable capabilities. Each capability has a named selectable result section; request one section to keep context focused. The tools share the canonical CLI/MCP/HTTP dispatcher and agent schema adapters. No new runtime dependencies, target execution, traffic replay, remote-reference downloads or project edits are introduced.

| #   | Tool/section           | Concrete problem answered                                                                                                      |
| --- | ---------------------- | ------------------------------------------------------------------------------------------------------------------------------ |
| 1   | re_capture/endpoints   | Which methods, paths, query names and statuses were actually captured?                                                         |
| 2   | re_capture/requests    | What JSON request field types did this client send?                                                                            |
| 3   | re_capture/responses   | What JSON response shapes, including base64 HAR bodies and mixed arrays, were retained?                                        |
| 4   | re_capture/failures    | Which captured entries failed at HTTP or transport level?                                                                      |
| 5   | re_capture/latency     | Which endpoint has slow retained samples, with p95 and missing timing disclosed?                                               |
| 6   | re_capture/redirects   | Where do relative redirects point and which matching followups were captured?                                                  |
| 7   | re_capture/cache       | Which cache directives or conditional responses need review before reproducing behavior?                                       |
| 8   | re_capture/cors        | Which cross-origin responses have missing/mismatched origins or a credential wildcard contradiction?                           |
| 9   | re_capture/graphql     | Which GraphQL operations and variable names appear in POST batches, GET queries or persisted requests?                         |
| 10  | re_capture/cookies     | Which captured cookie attributes violate SameSite=None or cookie-prefix requirements?                                          |
| 11  | re_openapi/operations  | What are the API operations and effective inherited/overridden parameters?                                                     |
| 12  | re_openapi/references  | Which local JSON Pointers exist, which are missing, and which refs need an external document or unsupported anchor resolution? |
| 13  | re_openapi/security    | Which operations inherit, override or make authentication optional, and which name undefined schemes?                          |
| 14  | re_openapi/changes     | Which baseline routes or required inputs changed and require compatibility review?                                             |
| 15  | re_openapi/coverage    | Which captured paths/statuses match the contract and which declared operations were not observed?                              |
| 16  | re_portability/case    | Which file or directory names collide under lowercase comparison?                                                              |
| 17  | re_portability/unicode | Which names become identical after NFC normalization?                                                                          |
| 18  | re_portability/windows | Which names contain Windows-invalid characters, reserved device names or trailing dots/spaces?                                 |
| 19  | re_portability/length  | Which relative paths or components exceed the chosen UTF-16 destination budget?                                                |
| 20  | re_portability/links   | Which symlinks point inside/outside the project, are broken, cyclic or unreadable?                                             |

## Evidence and bounds

HAR and OpenAPI inputs carry absolute source path, byte count and SHA-256. HAR results retain zero-based entry indexes. Invalid HAR entries are excluded explicitly and counted in coverage. Missing bodies/timings are unknown, not empty successful observations. Selected arrays are paged with totals and continuation offsets. Filesystem results describe the current walk, with skipped/unreadable/truncated coverage; no immutable filesystem snapshot is claimed.

JSON input admission is limited to 16 MiB per file because parsing retains the entire JSON object. The reader bounds allocation before reading and rejects size/timestamp changes on the opened handle. Individual HAR bodies are limited to 1 MiB; shape inference has 1,000 visited nodes and six levels. Truncation is reported. Output pages allow 1–200 items per section. The filesystem walk defaults to 20,000 entries, allows explicit selection up to 100,000, and stops descending beyond 64 levels. Caches/build outputs use the existing ignore policy; directory symlinks are never traversed. Resource allowances do not imply complete coverage of omitted input.

## Limits on interpretation

Shapes are sampled observations, not complete JSON Schemas. Cookie values, body values and Authorization header values are not exported. Query values in source URLs remain caller evidence; only URL userinfo transport credentials are removed. A HAR must be shared under the same rules as its original evidence.

CORS and cache results are review signals; headers may have been omitted by the recorder. Redirect followup URL matches do not establish causality. GraphQL output is lexical candidate inventory, not parsed query validation. Individual retained Set-Cookie headers are processed; combined cookie strings are not split on commas.

OpenAPI supports 3.0/3.1 JSON and local JSON Pointer refs. Missing/external path-item refs, unresolved security schemes and unsupported schema anchors are disclosed. Compatibility checks identify selected known changes; other schema changes, including shared component changes, require review. Recursive schema references are legitimate and are not expanded. HAR matching honors method, concrete-route precedence, server-path prefixes and absolute server origins; relative/default server origin remains unknown. Response status matching does not validate JSON payload semantics. Not-observed never means unused.

Filesystem checks use Unicode lowercase and NFC, not a universal model of filesystem collation. Destination root length, platform settings and unresolved code references remain outside this inventory.
