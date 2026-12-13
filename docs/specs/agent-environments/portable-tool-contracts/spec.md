# Portable local tool contracts

Agents need to discover a small relevant tool set, inspect the exact arguments they intend to send, and obtain definitions for their API without changing client configuration.

- `re_discover`: case-insensitive AND search over local names and descriptions, optional read-only hint filter, offset pagination. Reports complete match count and continuation; does not return all schemas.
- `re_preflight`: validates a bounded batch through the same admission boundary as execution. Retains caller order, normalized arguments, adjustments, effect hints and individual failures. Never invokes a handler. Success establishes argument acceptance only, not target readiness or authorization.
- `re_contract`: exports explicitly named local contracts using existing MCP/OpenAI/Responses/Anthropic/Gemini/JSON Schema adapters. Retains order and fails on unknown names.

All three are available through the shared CLI, HTTP and MCP surface, including the compact MCP profile, without a built deep-analysis engine. Scope is explicitly local; engine discovery remains owned by `engine_tools`. Existing `run_batch` owns execution. No new agent-specific workflow language or target execution is introduced.

The batch/export ceiling is 16 definitions/calls per request to bound nested argument validation and schema expansion. Larger selections can be split. Discovery returns at most 100 summaries per page. No speed or token savings are claimed without completed-task measurements.
