# Implementation plan

1. Reuse shared RPError, catalog, argument admission and schema conversion; introduce one bounded JSON evidence reader.
2. Implement ten HAR analyses with entry provenance and task-selected body decoding.
3. Implement five OpenAPI contract analyses, consuming the HAR reader for traffic matching.
4. Implement five filesystem path analyses with deterministic traversal and explicit omissions.
5. Add CLI aliases and shared tool registrations. Leave compact profiles small and make all three tools reachable through existing discovery.
6. Exercise twenty capability examples, malformed/bounded input and CLI/MCP/HTTP workflows. Update guides and counted catalog documentation.

No latency/token superiority or competitive ranking is claimed. Synthetic fixtures verify implemented semantics, not compatibility with every HAR recorder, API generator or operating system.
