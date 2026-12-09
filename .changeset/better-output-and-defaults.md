---
'@nicknisi/secondlook': minor
---

Improve terminal output, defaults, and PR review calibration:

- Default built-in review to `logic` only (opt into syntax/style notes via `--types all` or `--types logic,syntax,style`) and default CLI `--thinking` to `medium` instead of inheriting `xhigh`.
- Add live stage progress to stderr on interactive terminals (`fetching PR...`, `reviewing N files...`, `verifying N blocking findings...`).
- Format terminal output with TTY ANSI hierarchy, word wrapping with hanging indents, blank lines between findings, a compact `[verified]` tag instead of repeating the full second-look text on confirmed blockers, and single-line syntax/style notes unless `-v` / `--verbose` is passed.
- Pass PR/change `context` (`<description>`) into both the review and second-look prompts so scoped prototypes are not judged blind, tighten P1 vs P2 priority rules for non-blocking guidelines, and ask for concise 1 to 3 sentence explanations.
