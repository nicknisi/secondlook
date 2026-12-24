# @nicknisi/secondlook

## 0.14.1

### Patch Changes

- 22c396b: Register the `secondlook` Pi tool with `exposure: "deferred"` so it loads on demand via `tool_search`, and move parameter usage details onto its tool description to keep global system-prompt rules lean.
- 863b2e6: Activate the deferred `secondlook` Pi tool on `session_start` when `tool_search` is inactive (while still respecting `--exclude-tools`).

## 0.14.0

### Minor Changes

- fcf59b9: Load `REVIEW.md` from the base commit alongside `AGENTS.md` and `CLAUDE.md` (with the same 20k guide budget), and cap non-blocking `P2`/nit findings at 5 by default (`Input.maxP2`, prioritizing logic `P2`s ahead of syntax/style notes and surfacing overflow under `dropped` with `CAPPED`).

## 0.13.0

### Minor Changes

- dd12ea6: Scores now match Greptile's far more often, and reviewing again after a fix checks the fix instead of searching the whole change again.

  - **A lead reviewer decides what counts.** It checks every report against the code, twice, and decides what holds the merge, what is only worth a comment, and what to leave out. On 30 pull requests it was not tuned on, the first review gives the same score as Greptile on 19 and is within a point on 29. 0.12.0 managed 7 and 12, with 150 blockers to Greptile's 18. The cutoffs depend on the model: see [what makes a blocker](https://secondlook.nisi.sh/concepts/scoring-and-impact/).
  - **Earlier findings are checked by name.** The report says what fixed each one, or that it remains. Before, a finding only stayed if a reviewer happened to report it again.
  - **Only lines edited since the last review can add findings to the score.** Anything else a reviewer notices in code it already covered is set aside, unless it is a P0 the second look confirms or could not check.
  - **The saved review survives more.** A rebase, a force-push, a moved base branch or an edited pull request description used to discard it and start over. Now the changed lines themselves are compared. In the GitHub Action, only a `context` you set yourself starts over.
  - **The score follows Greptile's table.** Each P1 after the first takes off a point: one is 4/5, two 3/5, three 2/5, four 1/5. Any P2 is 4/5, and a P0 counts as two P1s. Before, two P1s were already 2/5 and nothing moved until only one was left.
  - **`/high-five` checks its last fix** on each round instead of starting over.

  **Check your `min-score`.** One P1 is now 4/5, so `min-score: 4` lets it through. Use `min-score: 5` to stop on any finding.

  The first review after upgrading is a full one, because older saved reviews don't record which lines they read. For library users, `Result.files` entries have `lines` in place of `hash`, and `Result.setup` is new. Return `model` from `Host.run`, so the second look knows whose scale it is reading.

## 0.12.0

### Minor Changes

- 5f7c3a4: Run a local review by default with `sl`, browse PRs with `sl browse`, and check the target and account before posting. Review pushed PR heads in Actions, add scoped personal preference notes, and run bounded, test-checked local fixes with Pi's `/high-five`.

  Use the integration reviewer to check for missed issues within a single review. Combine verified duplicates across batches, preserve distinct same-line blockers, and show severity changes even when the score stays the same. Keep personal notes private by default and recheck the confirmed posting account immediately before writing.

  Reuse complete reviews on verified fast-forward pushes, recheck affected JS/TS callers, and break down Pi token usage. Use stable finding IDs instead of list numbers with `sl post inline --select` across CLI invocations. Protect approvals and edits from stale state, keep local dismissals when the PR base advances, check the exact tested files and branch before applying fixes, and refuse unsafe relative Action launchers.

  **Breaking change for custom Action commands:** The Action no longer accepts arbitrary package launchers, relative scripts or extra arguments. Leave `command` empty for the isolated latest release or point it at a trusted absolute executable installed outside the checkout to pin a version.

## 0.11.0

### Minor Changes

- 99f32b0: Add a `no-tools` GitHub Action input for diff-only reviews with Pi, Claude, Anthropic, or OpenAI.

### Patch Changes

- 372adc6: Check contrasting inputs and restored paths, group likely duplicate nonblocking reports, and mark incomplete blocker verification as a failed review session instead of silently downgrading missing verdicts.

## 0.10.0

### Minor Changes

- 87ff218: Add a fresh single-pass sweep, saved-review commands, review comparisons, and selected fixes in the current Pi session. Improve keyboard navigation, PR freshness checks, and whitespace preservation in review output. Configure reviewer models with `sl models`, inspect setup with `sl doctor`, and see model usage in local reports.

## 0.9.0

### Minor Changes

- c966b97: Tailor logic reviews to SDK changes, generated files, dependency updates, bug fixes and refactors. Include a suggested fix with each finding without adding review sessions.

## 0.8.0

### Minor Changes

- 269f370: Add `/high-five [base]` to the Pi package. It asks the agent to fix confirmed findings locally, run tests, and re-review the changed diff until it scores 5/5 or reaches five reviews. Each review can incur model costs. `/review` stays read-only.

## 0.7.0

### Minor Changes

- a02987c: Run three independent logic reviewers per uncached batch by default to check correctness, edge cases, and integration in one review. This uses two additional model sessions per batch. Use `--quick` in the CLI or `/review`, or `quick: true` in the GitHub Action, Pi tool, or TypeScript API, to keep the previous single-reviewer cost. Both modes still verify blockers before scoring.

## 0.6.0

### Minor Changes

- 07de202: Browse open GitHub PRs with bare sl on a TTY, target a checkout or repository with -C or -R, and save backend and model defaults with sl config. Use sl --branch to resume a branch review. PR reviews now share repository-specific state across launch directories.

## 0.5.0

### Minor Changes

- a2e403a: Add multi-backend model support (`--backend auto|pi|claude|codex|anthropic|openai` and `SECONDLOOK_BACKEND`) including zero-install direct Anthropic and OpenAI/OpenAI-compatible API runners with repo-confined read-only tools, interactive `sl fix` fallback across `pi`/`claude`/`codex`, `secondlook post --state` for token-isolated CI posting, and GitHub Action `backend` and `post: inline` inputs for `ubuntu-latest` workflows.
- 8b6e0b5: Upgrade the Pi extension (`src/pi.ts`) with an animated tracking-eyes working widget above the editor for both `/review` and the `secondlook` tool (leaving Pi's global working spinner untouched), branded expandable message and tool renderers, real Escape cancellation via `AbortSignal`, `/review` subcommand passthrough (`status`, `post`, `review`, `threads`) with argument autocomplete, a `fresh` parameter on the `secondlook` tool, and clean `session_shutdown` timer teardown.

## 0.4.1

### Patch Changes

- 69e543f: Improve re-review stability, TUI cancellation, and error reporting:

  - Anchor finding IDs on diff code lines (with keep-first wording reuse and legacy PR marker dual-matching) so LLM title rewording and line shifts no longer duplicate inline comments or drop local triage.
  - Cache `--impact model` verdicts by named input basis (`diff`, `floor`, `tools`, `context`), avoiding repeat model sessions on unchanged PRs with `--context`.
  - Replace boolean lifecycle flags in the TUI with an explicit state machine and abortable review generations so quitting mid-review stops in-flight `pi` sessions cleanly.
  - Surface git freshness failures in `secondlook status` and corrupt saved state files instead of silently reporting them as up to date or absent.

## 0.4.0

### Minor Changes

- 5719e2d: Turn `secondlook` (`sl`) into a stateful, multi-stage interactive TUI with automatic persistence under `.git/secondlook/` and stateful CLI follow-up subcommands:

  - Automatically persist reviews, diff snapshots, local triage (`dismissed` / `addressed`), and posted PR records under `<git-common-dir>/secondlook/` without dirtying `git status`.
  - Open the TUI immediately on a TTY: resume the saved review right away (showing live diff staleness when files moved since) or run a live review with animated progress right inside the TUI, staying open on clean 5/5 and empty states too.
  - Redesign the TUI with a responsive two-pane split layout (Findings + Inspector on wide terminals, stacked on narrow terminals), score pip meter, filter tabs (`All` / `Open` / `Handled`), border scroll indicators, diff highlighting, and centered Help / PR-post confirmation modals.
  - Add in-TUI address and workflow actions: fix checked findings with interactive `pi` (`f`), open highlighted finding at `file:line` in `$VISUAL`/`$EDITOR` (`e`), copy a structured fix prompt (`c`), toggle local dismissed (`d`) / addressed (`m`) status, and run incremental (`r`) or full (`R`) re-reviews.
  - Add stateful CLI subcommands reusing saved `.git/secondlook/` state without re-running the model: `secondlook review [--fresh]`, `secondlook status`, `secondlook post [summary|inline]`, and `secondlook fix [n] [--copy|--print|--editor]`.

## 0.3.0

### Minor Changes

- b9f00b4: Add `sl` as a CLI binary alias for `secondlook`.
- 21ae3a2: Overhaul CLI UX, direct PR posting, interactive TTY TUI, Pi integration, and GitHub Action parity:

  - **Direct PR posting (`--post` / `--inline`):** Post or update a single sticky `<!-- secondlook -->` summary comment (`--post`) or post line-by-line PR review threads on diff hunks with duplicate detection and summary fallback (`--post inline` / `--inline`). Refuses dirty or unpushed local trees before spending model tokens, and strips `GH_TOKEN`/`GITHUB_TOKEN` from `pi` review subprocesses.
  - **Interactive TTY TUI:** When findings exist on an interactive terminal, automatically opens a zero-dependency keyboard TUI to browse findings with diff context, toggle selection, and press `s`/`i` to post directly to the PR (`q` prints the concise summary to scrollback). Clean 5/5 runs print and exit right away; `--plain` opts out.
  - **CLI polish:** Add `-V`/`--version`, bare PR numbers (`secondlook 42`), `--pr` auto-detect for the current branch, `secondlook threads --help` and `threads --post`, `--no-color`, `-q`/`--quiet`, and fail-fast `--json` + `--comment` validation. Make `toComment()` concise on confirmed blockers (`[verified]` by default, full proof with `--verbose`).
  - **Pi extension fixes and tool:** Fix `/review` so ANSI escape codes, stderr spinner frames, and the alt-screen TUI never leak into Pi's TUI or LLM transcript; stream live stage updates to Pi's status bar; add quoted argument and `threads` support; and register a typed `secondlook` tool so Pi agents can review and post directly without shelling out.
  - **GitHub Action parity:** Always pass PR title/body as `--context` (not only under `impact: model`), and expose `thinking` and `types` inputs.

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
