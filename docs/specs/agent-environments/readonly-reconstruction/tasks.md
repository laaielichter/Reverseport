# Tasks

- [x] Define twenty distinct analyst questions and owning result sections.
- [x] Build bounded JSON admission with source digest.
- [x] Implement ten HAR, five OpenAPI and five portability analyses.
- [x] Integrate the shared dispatcher, aliases and read-only hints.
- [x] Exercise all twenty capabilities and resource/coverage boundaries.
- [x] Complete CLI, MCP, HTTP and existing port-engine regression verification.
- [x] Finish usage documentation and catalog consistency checks.

## Executed validation

- Linux, Node.js 24.22.3: `node --test port/test/reconstruction-workflows.test.mjs`: 30 passed, covering all twenty sections, read limits, malformed evidence, symlink-root identity, unsupported anchors, strict schema export, public CLI and HTTP.
- `node --test --test-concurrency=2 'port/test/*.test.mjs'`: 749 tests; 741 passed, seven skipped, one plugin-packaging failure because newly added source modules were not yet Git-tracked. No full-suite green result is claimed for this invocation.
- After staging the new runtime modules, `node --test port/test/plugin.test.mjs port/test/doors.test.mjs port/test/relay.test.mjs port/test/docs-counts.test.mjs port/test/reconstruction-workflows.test.mjs`: 59 passed, zero failed/skipped. Includes the previously failing packaged-plugin import, shared API routes, MCP calls without a provider, help aliases and documentation counts.
- `git diff --check` and `git diff --cached --check`: passed.

The first broad command accidentally disabled fake engines globally; that invocation was stopped and replaced with the normal environment. A subsequent executor disconnection interrupted verification; file/process outcomes were checked before resuming with bounded test concurrency. No real application traffic, external providers, Windows/macOS filesystems or comparative performance benchmarks were exercised. Linux-only filename/symlink fixtures explicitly skip on other hosts.
