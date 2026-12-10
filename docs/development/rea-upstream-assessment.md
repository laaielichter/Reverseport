# REA upstream assessment — 2026-12-10

ReversePort declares REA base `72d5e72e6d7b7997c4ecb11972fc405be8ec67d2` in its README and third-party notices. The inspected upstream main tip was `d8145f0a323e3dd47ccfd6b8d9551422e6097563`.

`git rev-list --count BASE..TIP` reports 7,076 commits. A base-to-tip tree diff reports 9,898 changed files, 1,667,210 insertions and 529,726 deletions. This is upstream history/tree coverage, not a count of features missing from ReversePort: local implementations and fixes can overlap. No full engine synchronization has been performed.

Recent source-history additions include Windows portable packaging (#2136), armhf Ghidra verification (#1922), JavaScript package wildcard resolution (#2018), retained-evidence artifact clustering (#4589), browser region comparisons (#2988), Lua bytecode inventory (#18416), Ghidra analyzer sub-options, Windows process sampling (#17483) and Windows UI observation (#17457). These are candidates requiring individual contract and dependency review, not verified ReversePort support claims.

Public problem reports inspected:

- [REA #18097](https://github.com/morluto/rea/issues/18097): DSH output token limits after setup. Reporter observation; root cause and reproduction are unverified here. Local discovery and selected exports offer a smaller explicit selection path; they do not prove this DSH issue fixed.
- [REA #18237](https://github.com/morluto/rea/issues/18237): large Unity IL2CPP PE Ghidra auto-analysis time-outs and Windows reuse limitations. Not reproduced here; portable contracts do not repair Ghidra analysis.
- [REA #17932](https://github.com/morluto/rea/issues/17932): Supabase SDK endpoint inference missing from static analysis. A feature request with reporter observations, not a verified defect in the current ReversePort tree.

The inspected tip itself fixes native function-match page byte budgets (#18633), and its predecessor fixes WOW64 module paths (#18622). Neither correction was transplanted or tested here.

A complete synchronization needs a per-capability inventory against ReversePort, separate read-only changes from execution/mutation changes, preservation of local tools and license notices, and appropriate engine/provider verification. AGENTS.md and CONTRIBUTING.md require a resolved maintainer scope decision before integrating capabilities involving target execution, injection, mutation or protection recovery. Do not blanket-merge this history and describe it as tested.
