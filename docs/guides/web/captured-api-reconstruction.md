# Reconstruct an API from retained traffic

Use this workflow when you have a saved HAR, an OpenAPI JSON contract or a project that must move platforms. Everything below reads local files. It does not record new traffic, log in, send requests or run the application.

## Start from the captured behavior

```sh
reverseport har ./session.har --section endpoints
reverseport har ./session.har --section requests --offset 0 --limit 5
reverseport har ./session.har --section responses --offset 0 --limit 5
reverseport har ./session.har --section failures
reverseport har ./session.har --section latency
```

`re_capture` exposes ten sections: `endpoints`, `requests`, `responses`, `failures`, `latency`, `redirects`, `cache`, `cors`, `graphql`, `cookies`. Use `section: "all"` for all summaries. Each section has its own `total`, `items` and `nextOffset`. Pass a continuation as `offset` for the same section. Latency uses nearest-rank p95 and lower-middle observed median; missing samples are counted separately.

The `source` digest identifies the saved file. Every HAR observation points back to an entry index. Request/response shapes contain field pointers and observed type sets, without body values. They are useful examples to implement and test, not proof of every allowed input. If a body was omitted, is not JSON or exceeds the decode allowance, the result says so. Bounded shape walks report `complete: false`.

Cache, CORS and cookie findings are specific review signals for reproducing behavior. A capture can omit headers. GraphQL extraction names lexical operation candidates and variable names, including retained batches or persisted-query requests; it does not validate GraphQL syntax. Redirect followups are matching captured URLs, with causality left unknown.

## Compare the intended contract

```sh
reverseport openapi ./api-new.json --section operations
reverseport openapi ./api-new.json --section references
reverseport openapi ./api-new.json --section security
reverseport openapi ./api-new.json --compare ./api-old.json --section changes
reverseport openapi ./api-new.json --capture ./session.har --section coverage
```

`re_openapi` supports OpenAPI 3.0/3.1 JSON. It reports inherited parameters, local JSON Pointer targets, undefined authentication schemes and explicit authentication overrides. External documents are never fetched; unresolved path items remain visible in coverage.

`file` is the current contract and `compare` the baseline. Removed operations and newly required parameters/request bodies are breaking changes. Changed response status sets, authentication and shared components require review. This is compatibility triage: schema narrowing, transitive reference changes and full response validity are not proven.

HAR coverage honors method, concrete paths before templates, server-path prefixes and absolute server origins when supplied. A relative/default server leaves origin unspecified. Unmatched captured paths and unobserved declared operations are different outcomes. A matching HTTP status does not establish a matching JSON payload.

## Check paths before moving the project

```sh
reverseport portability ./project --section case
reverseport portability ./project --section unicode
reverseport portability ./project --section windows
reverseport portability ./project --section length --max-path 200
reverseport portability ./project --section links
```

`re_portability` lists collisions, invalid names, paths beyond your chosen relative UTF-16 budget and symlink targets. It changes no files. The destination folder prefix adds to the total path length. Generated/cache directories are skipped using ReversePort's existing ignore policy. Directory symlinks are classified without traversing them. Coverage reports unreadable paths and resource truncation; absent findings only apply to the examined entries.

## Use from any agent

The MCP tool names are `re_capture`, `re_openapi`, `re_portability`; HTTP uses the same arguments via `POST /api/agent/call`. Find their compact descriptions with `re_discover`, export selected API definitions with `re_contract`, and check planned argument shapes with `re_preflight`. All three work without a built deep-analysis engine. They stay discoverable from the compact profile without adding every schema to its initial list.

See the [twenty-capability specification](../../specs/agent-environments/readonly-reconstruction/spec.md) for all sections, input bounds and interpretation limits. No recorder/provider/browser compatibility or performance superiority is implied by these local readers.
