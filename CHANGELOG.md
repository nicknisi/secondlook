# @nicknisi/secondlook

## 0.2.0

### Minor Changes

- 2d86490: Improve terminal output, defaults, and PR review calibration:

  - Default built-in review to `logic` only (opt into syntax/style notes via `--types all` or `--types logic,syntax,style`) and default CLI `--thinking` to `medium` instead of inheriting `xhigh`.
  - Add an animated modern terminal spinner on stderr (24-bit truecolor shimmer wave, glowing comet rail, DEC synchronized updates, OSC 9;4 native tab progress, parallel stage timeline with elapsed timers, and clean Ctrl-C cursor teardown).
  - Format terminal output with TTY ANSI hierarchy, word wrapping with hanging indents, blank lines between findings, a compact `[verified]` tag instead of repeating the full second-look text on confirmed blockers, and single-line syntax/style notes unless `-v` / `--verbose` is passed.
  - Pass PR/change `context` (`<description>`) into both the review and second-look prompts so scoped prototypes are not judged blind, tighten P1 vs P2 priority rules for non-blocking guidelines, and ask for concise 1 to 3 sentence explanations.

- eb0908b: Point the CLI (and `/review`) at any GitHub pull request via `--pr <number | owner/repo#number | url>` or a bare PR URL / `owner/repo#number` argument. It checks out the PR head into an isolated temporary worktree (when inside a matching local clone) or temporary partial clone, leaves your working tree untouched, automatically feeds the PR title and description into `--impact model` Alignment, and cleans up after the run. `secondlook threads` now accepts PR URLs and `owner/repo#number` too.

### Patch Changes

- de10fd2: Fix base rule lookups failing on paths containing brackets (such as Next.js `[id]` dynamic routes) by reading base blobs with `git cat-file blob` instead of `git show`.
- 99840ea: Add the skeptical side-eye brand header (`(◑_◑) secondlook`) to the terminal spinner along with SVG logo, dark/light README banners, and a 1280x640 GitHub social preview asset.

## 0.1.0

### Minor Changes

- bfa3581: First release. A local code review with a 1 to 5 score: `secondlook` on the command line, a GitHub Action for a self-hosted runner, `/review` in pi, and `review(input, host)` as a library. It reviews a branch through read-only model sessions, gives every blocking finding a second look before it counts, lists syntax and style notes apart from the bugs that set the score, reads the rules a repository already has (`AGENTS.md`, `CLAUDE.md`, `.greptile/`, `.coderabbit.yaml`), reviews only what moved when given the last result, and can report an impact level (how much is at stake if the change is wrong) beside the score. `secondlook threads` scores a pull request from the review threads CodeRabbit has open on it, with no model.
