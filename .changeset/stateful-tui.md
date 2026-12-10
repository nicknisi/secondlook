---
'@nicknisi/secondlook': minor
---

Turn `secondlook` (`sl`) into a stateful, multi-stage interactive TUI with automatic persistence under `.git/secondlook/` and stateful CLI follow-up subcommands:

- Automatically persist reviews, diff snapshots, local triage (`dismissed` / `addressed`), and posted PR records under `<git-common-dir>/secondlook/` without dirtying `git status`.
- Open the TUI immediately on a TTY: resume the saved review right away (showing live diff staleness when files moved since) or run a live review with animated progress right inside the TUI, staying open on clean 5/5 and empty states too.
- Redesign the TUI with a responsive two-pane split layout (Findings + Inspector on wide terminals, stacked on narrow terminals), score pip meter, filter tabs (`All` / `Open` / `Handled`), border scroll indicators, diff highlighting, and centered Help / PR-post confirmation modals.
- Add in-TUI address and workflow actions: fix checked findings with interactive `pi` (`f`), open highlighted finding at `file:line` in `$VISUAL`/`$EDITOR` (`e`), copy a structured fix prompt (`c`), toggle local dismissed (`d`) / addressed (`m`) status, and run incremental (`r`) or full (`R`) re-reviews.
- Add stateful CLI subcommands reusing saved `.git/secondlook/` state without re-running the model: `secondlook review [--fresh]`, `secondlook status`, `secondlook post [summary|inline]`, and `secondlook fix [n] [--copy|--print|--editor]`.
