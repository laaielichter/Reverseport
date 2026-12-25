# Check a localized port

If two buttons display the same word, changing the first matching string may change the wrong button.
For i18n JSON, `re_strings` now records an exact JSON Pointer and edits only the selected value when
writing its copy. Ordinary entry IDs stay stable. Dotted keys that collide with nested paths use a
serialized file and pointer pair. Re-extract the catalog before applying translations to those entries.
An explicit translation by source text still applies to every occurrence of that text.

## Run a comparison

Use local JSON objects or arrays with string messages. The following commands run from a source checkout.

```sh
node bin/reverseport.mjs port_locale_audit --file en.json --target nl.json
node bin/reverseport.mjs port_locale_gate --file en.json --target nl.json
node bin/reverseport.mjs port_locale_plurals --file en.json --target nl.json --locale nl
node bin/reverseport.mjs port_locale_tasks --file en.json --target nl.json --workers 3
```

For example, changing `{"play":"Hello {{name}}"}` to `{"play":"Hallo"}` yields a
`placeholders` error at `/play`. The gate returns `block`. A successful tool call can
still carry a blocked decision. In CI inspect the returned `decision` field.

| Audit check  | Signal                                                                            |
| ------------ | --------------------------------------------------------------------------------- |
| Missing      | A source message path disappeared                                                 |
| Extra        | A target message has no source path                                               |
| Type         | A path changed JSON type                                                          |
| Blank        | A previously populated message became blank                                       |
| Placeholders | A recognized slot, multiplicity, escape mode or sequential argument order changed |
| Markup       | A simple tag sequence changed or nesting is unbalanced                            |
| Whitespace   | Leading or trailing whitespace changed                                            |
| Line breaks  | The number of explicit lines changed                                              |
| Controls     | Selected control characters or directional markers changed                        |
| Growth       | Target exceeds 12 graphemes and 150% of the original length                       |

Extra keys, whitespace, line breaks, growth and unsupported braces require review. Other
findings block the gate. An empty source also requires review. A clear gate only covers
these checks. It does not evaluate language quality or rendered fit.

## Ten agent tools

Call `re_discover` with `{"query":"locale","limit":50}`. Use `re_contract` for the
schemas and `re_preflight` for argument checks. Review the source hashes between pages.
Follow `nextOffset` as `offset` until null. Counts and gate decisions cover every page.

- `re_locale_coverage` separates changed, unchanged and absent messages by parent pointer.
- `re_locale_variants` locates divergent translations of repeated messages. Intentional contextual differences are possible.
- `re_locale_stale` takes an additional `previous` source file and flags existing translations for changed messages. Review may already have occurred.
- `port_locale_plurals` checks observed i18next v4 suffix families against the requested locale. Set `ordinal` for ordinal families.
- `port_locale_pseudo` previews expansion with doubled Latin vowels and preserves recognized slots and tags.
- `port_locale_budget` measures per-path grapheme limits. For example, supply `budgets` as `[{"path":"/menu/play","max":10}]`.
- `port_locale_fallback` checks missing or blank entries against explicit `fallbacks` in order. The returned source index refers to the sources array.
- `port_locale_tasks` balances estimated review effort across numbered queues. It keeps all findings for one path together and does not start workers.
- `port_locale_patch` takes `file`, its `expectedHash` and `edits` such as `[{"path":"/play","value":"Hallo {{name}}"}]`. It returns JSON Patch test and replace pairs for existing messages only. One failing edit withholds all operations.
- `port_locale_gate` returns the decision and totals without message bodies.

## What was compared

ReversePort scanned three public files each from [i18next](https://github.com/i18next/i18next),
[Weblate](https://github.com/WeblateOrg/weblate) and [FormatJS](https://github.com/formatjs/formatjs).
Source review covered interpolation and plural resolution, placeholder and markup checks,
and ICU parser handling of arguments and tags. These were design references. No implementation
was copied or run. The comparison does not establish a performance ranking.

The local checks support simple named and numbered braces, i18next slots and a subset of printf.
Complex ICU syntax returns a review finding and a null pseudo preview. Use an ICU parser for nested
messages. Simple tags are compared literally, including attributes. This is not HTML validation.
Plural suffixes can be ambiguous. Check families against your application conventions.
See [i18next plural rules](https://www.i18next.com/translation-function/plurals) and
[Weblate checks](https://docs.weblate.org/en/latest/user/checks.html).

Each read-only input is limited to 4 MiB, 100,000 nodes, 64 levels and 8,192 UTF-16 units per
message. A pointer may contain 2,048 units, with 8 Mi units across the catalog. Duplicate object
keys reject the input. The existing project scanner keeps its own file and extraction limits.
Run `node --test port/test/catalog.test.mjs port/test/strings.test.mjs` to reproduce the checks.
