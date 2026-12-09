---
'@nicknisi/secondlook': minor
---

Point the CLI (and `/review`) at any GitHub pull request via `--pr <number | owner/repo#number | url>` or a bare PR URL / `owner/repo#number` argument. It checks out the PR head into an isolated temporary worktree (when inside a matching local clone) or temporary partial clone, leaves your working tree untouched, automatically feeds the PR title and description into `--impact model` Alignment, and cleans up after the run. `secondlook threads` now accepts PR URLs and `owner/repo#number` too.
