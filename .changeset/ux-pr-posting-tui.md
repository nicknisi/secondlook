---
'@nicknisi/secondlook': minor
---

Overhaul CLI UX, direct PR posting, interactive TTY TUI, Pi integration, and GitHub Action parity:

- **Direct PR posting (`--post` / `--inline`):** Post or update a single sticky `<!-- secondlook -->` summary comment (`--post`) or post line-by-line PR review threads on diff hunks with duplicate detection and summary fallback (`--post inline` / `--inline`). Refuses dirty or unpushed local trees before spending model tokens, and strips `GH_TOKEN`/`GITHUB_TOKEN` from `pi` review subprocesses.
- **Interactive TTY TUI:** When findings exist on an interactive terminal, automatically opens a zero-dependency keyboard TUI to browse findings with diff context, toggle selection, and press `s`/`i` to post directly to the PR (`q` prints the concise summary to scrollback). Clean 5/5 runs print and exit right away; `--plain` opts out.
- **CLI polish:** Add `-V`/`--version`, bare PR numbers (`secondlook 42`), `--pr` auto-detect for the current branch, `secondlook threads --help` and `threads --post`, `--no-color`, `-q`/`--quiet`, and fail-fast `--json` + `--comment` validation. Make `toComment()` concise on confirmed blockers (`[verified]` by default, full proof with `--verbose`).
- **Pi extension fixes and tool:** Fix `/review` so ANSI escape codes, stderr spinner frames, and the alt-screen TUI never leak into Pi's TUI or LLM transcript; stream live stage updates to Pi's status bar; add quoted argument and `threads` support; and register a typed `secondlook` tool so Pi agents can review and post directly without shelling out.
- **GitHub Action parity:** Always pass PR title/body as `--context` (not only under `impact: model`), and expose `thinking` and `types` inputs.
