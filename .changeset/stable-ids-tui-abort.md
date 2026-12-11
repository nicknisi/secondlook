---
'@nicknisi/secondlook': patch
---

Improve re-review stability, TUI cancellation, and error reporting:

- Anchor finding IDs on diff code lines (with keep-first wording reuse and legacy PR marker dual-matching) so LLM title rewording and line shifts no longer duplicate inline comments or drop local triage.
- Cache `--impact model` verdicts by named input basis (`diff`, `floor`, `tools`, `context`), avoiding repeat model sessions on unchanged PRs with `--context`.
- Replace boolean lifecycle flags in the TUI with an explicit state machine and abortable review generations so quitting mid-review stops in-flight `pi` sessions cleanly.
- Surface git freshness failures in `secondlook status` and corrupt saved state files instead of silently reporting them as up to date or absent.
