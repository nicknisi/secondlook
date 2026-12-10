<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/banner-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="./assets/banner-light.svg" />
  <img alt="secondlook: code review that checks its own work" src="./assets/banner-light.svg" width="420" />
</picture>

A local code review that checks its own work. It reviews a branch or GitHub pull request, runs a second pass to verify every blocking finding against the actual code, and scores the change from 1 to 5. It always runs a built-in bug review and automatically picks up what the repository already has: `AGENTS.md` and `CLAUDE.md`, `.greptile/` rules, and `.coderabbit.yaml`. No config folder of its own.

Four ways to run it, all on the same engine:

- **`secondlook`** (or **`sl`**) on the command line (with an interactive keyboard TUI when findings exist, plus `--post` and `--inline` to comment directly on PRs).
- **`/review` and the `secondlook` tool** inside [pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent).
- **A [GitHub Action](#github-action)** for self-hosted runners (or `ubuntu-latest` for CodeRabbit thread scoring).
- **`import { review } from '@nicknisi/secondlook'`** as a host-free TypeScript library. The engine imports nothing from pi, touches no disk or git, and takes a `Host` interface.

## Install

```bash
npm install -g @nicknisi/secondlook     # standalone CLI
mise use -g npm:@nicknisi/secondlook    # or via mise
pi install npm:@nicknisi/secondlook     # /review command + secondlook tool in pi
```

The CLI and Pi extension run review sessions through the [`pi`](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) CLI using whatever models pi is signed in to. Reviewing or posting to GitHub PRs also uses the [`gh`](https://cli.github.com/) CLI. The library imports neither (enforced by `src/boundary.test.ts`).

## Quickstart

```bash
# Review this branch (including tracked uncommitted edits) against origin/HEAD
secondlook

# Review any GitHub PR in a temporary checkout (leaves your working tree untouched)
secondlook 42
secondlook https://github.com/owner/repo/pull/42

# Post or update a single sticky summary comment on the PR
secondlook --pr 42 --post

# Post hunk findings as inline PR review threads (deduped on re-runs) + summary
secondlook --pr 42 --post inline

# Score CodeRabbit's unresolved review threads on a PR with no model
secondlook threads --pr 42
```

When run in an interactive terminal:

- **During the run**, stderr shows a live progress timeline with a truecolor shimmer spinner, per-stage elapsed times, and OSC 9;4 terminal tab progress.
- **When findings exist**, an interactive TUI opens automatically so you can step through findings (`j`/`k`), read the surrounding diff snippet and second-look proof, toggle findings with `Space`, and press `s` (sticky summary) or `i` (inline review threads) to post straight to the PR. Pressing `q` exits and prints the concise report to your terminal scrollback.
- **When a change is clean (5/5, no findings)**, it prints the result and returns your prompt immediately. Pass `--plain` to skip the TUI even when findings exist.

## Command line

```sh
secondlook [options] [<pr-number | owner/repo#number | pr-url>]
```

Also installed under the shorthand alias `sl`.

| Option                      | Meaning                                                                                                                                                             |
| --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--pr [ref]`                | Review a GitHub PR: number, `owner/repo#number`, URL, or omit `ref` to use the current branch's PR. Uses PR title and description as `--context` unless overridden. |
| `--base <ref>`              | What the working tree is compared against. Default `origin/HEAD` (from the merge base with `HEAD`). Cannot be used with `--pr`.                                     |
| `--post [summary\|inline]`  | Post the review directly to the PR. `summary` (default) updates one sticky `<!-- secondlook -->` comment; `inline` posts hunk findings as inline review threads.    |
| `--inline`                  | Shorthand for `--post inline`.                                                                                                                                      |
| `--model <id>`              | Model passed to pi for every session. Default: pi's own.                                                                                                            |
| `--thinking <level>`        | Thinking level passed to pi. Default: `medium`.                                                                                                                     |
| `--no-tools`                | Review from the diff alone, without `read`, `grep`, or `find`.                                                                                                      |
| `--types <list>`            | What to look for: `logic`, `syntax`, `style`, or `all`. Default: `logic`. Adding `syntax` or `style` runs one extra session per unit for uncounted notes.           |
| `--impact <signals\|model>` | Also report an [impact level](#impact) (1 to 5): how much is at stake if the change is wrong. `signals` is free code; `model` adds one rubric session.              |
| `--context <text>`          | What this change is meant to do. Gives reviewers stated scope, and adds Alignment to the rubric when `--impact model` is used.                                      |
| `--state <file>`            | Read the last `Result` from this file and write the new one back, so re-runs only review files that moved.                                                          |
| `--comment`                 | Print the Markdown pull request comment to stdout instead of terminal text.                                                                                         |
| `--json`                    | Print the `Result` as JSON.                                                                                                                                         |
| `--plain`                   | Print terminal text directly instead of opening the interactive TUI.                                                                                                |
| `--no-color`                | Disable ANSI colors in output, spinner, and TUI (also honors `NO_COLOR`).                                                                                           |
| `-q, --quiet`               | Hide the live progress spinner on stderr.                                                                                                                           |
| `-v, --verbose`             | Show full second-look confirmations on kept blockers and bodies of syntax/style notes.                                                                              |
| `--min-score <n>`           | Exit 1 when the score is below `n` (1 to 5).                                                                                                                        |
| `-V, --version`             | Print the installed version.                                                                                                                                        |
| `-h, --help`                | Show help (also works as `secondlook threads --help`).                                                                                                              |

### Posting to pull requests (`--post` and `--inline`)

- **`--post` (or `--post summary`):** Finds the latest comment on the PR authored by your authenticated `gh` user starting with `<!-- secondlook -->` and updates it in place via `PATCH`, or creates one if none exists. Re-runs update the same comment instead of spamming the PR.
- **`--post inline` (or `--inline`):** Creates a single GitHub PR review (`event: "COMMENT"`) attaching findings strictly inside PR diff hunks as inline threads on `side: "RIGHT"`. Each inline comment embeds a hidden `<!-- secondlook:<hash> -->` fingerprint so re-runs skip findings that already have an unresolved thread. Findings outside strict diff hunks (such as ±10-line context findings or deleted files) fall back into the review's summary table so GitHub never rejects the batch with a 422.
- **Dirty/unpushed guard:** When posting from a local branch (without `--pr`), `secondlook` refuses before spending any model tokens if the working tree has uncommitted edits (`-dirty`) or if local `HEAD` does not match the PR's head commit on GitHub.
- **Token isolation:** Review subprocesses (`pi -p`) run with `GH_TOKEN` and `GITHUB_TOKEN` stripped from their environment. Posting always runs in host code after all model sessions exit, with model text escaped before it reaches GitHub.

### Exit codes and operational notes

Exit codes: `0` when the review ran, `1` when the score is under `--min-score`, `2` when the review could not run (including every session failing, or empty diff / moved files under `--json`, `--comment`, or `--post`).

- Local runs review what is on disk (tracked uncommitted edits included, marked `-dirty`). New untracked files are listed as skipped until `git add`.
- If tracked files change while a local review runs, terminal output prints a warning; `--json`, `--comment`, and `--post` fail, and `--state` is not written.
- `--pr` checks out the PR head into a detached temporary `git worktree` (inside a matching clone) or a temporary partial clone (`--filter=blob:none --no-checkout`) and cleans it up in `finally`.
- macOS and Linux only for the CLI (Windows installs `pi` as `pi.cmd`). The library has no OS limit.
- Sessions get `read`, `grep`, and `find` and load none of the repository's or your own pi extensions, skills, prompt templates, context files, `SYSTEM.md`, or `APPEND_SYSTEM.md`. On a shared machine, run as a user that cannot read unrelated sensitive files.
- At most 3 sessions run at once; each session times out after 30 minutes.

## `/review` and the `secondlook` tool in pi

Installing with `pi install npm:@nicknisi/secondlook` adds both a slash command for you and a typed tool for the agent:

```
/review                                          review this branch against origin/HEAD
/review main                                     against another base
/review 42                                       review PR #42 in this repo
/review https://github.com/owner/repo/pull/42    review a PR by URL
/review 42 --post inline                         review PR #42 and post inline comments
/review threads --pr 42 --post                   score CodeRabbit threads and post summary
/review --context "dev-only preview"             quoted flags work as expected
```

- A bare first word that looks like a PR number, `owner/repo#number`, or GitHub PR URL becomes `--pr`; `threads` passes through as the subcommand; any other bare first word becomes `--base`.
- Live progress streams into Pi's status bar (never writing raw spinner bytes over Pi's TUI), and the result is sent into the transcript as clean plain text with no ANSI codes so "fix the P1" works immediately as your next prompt.
- The **`secondlook` tool** exposes the same engine directly to the Pi agent (`pr`, `base`, `post: "none" | "summary" | "inline"`, `types`, `impact`, `context`, `model`, `thinking`, `noTools`, `verbose`, `threads`) with streaming `onUpdate` progress and structured `details`.

## GitHub Action

A composite action that runs `secondlook` on a pull request and keeps one `<!-- secondlook -->` comment up to date. For `source: review`, run it on a self-hosted runner with `pi` signed in, plus `gh` and `node`.

```yaml
name: review
on:
  pull_request:
    types: [opened, synchronize, reopened]
concurrency:
  group: review-${{ github.event.pull_request.number }}
  cancel-in-progress: true
permissions:
  contents: read
  pull-requests: write
jobs:
  review:
    # Only branches of this repository. See the warnings below.
    if: github.event.pull_request.head.repo.full_name == github.repository
    runs-on: self-hosted
    steps:
      - uses: actions/checkout@v6
        with:
          ref: ${{ github.event.pull_request.head.sha }}
          fetch-depth: 0
      - uses: nicknisi/secondlook@main
        with:
          min-score: 5
```

| Input       | Default                                 | Meaning                                                                                                                            |
| ----------- | --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| `source`    | `review`                                | `review` runs secondlook's own review. `coderabbit` [scores CodeRabbit's open threads](#a-score-from-coderabbits-threads) instead. |
| `pr`        | the event's pull request                | Pull request number, for events that do not carry one.                                                                             |
| `base`      | the pull request's base commit          | What the change is compared against.                                                                                               |
| `model`     | pi's default                            | Model for the review sessions.                                                                                                     |
| `thinking`  | CLI default (`medium`)                  | Thinking level for the review sessions.                                                                                            |
| `types`     | CLI default (`logic`)                   | Finding types (`logic`, `syntax`, `style`, or `all`).                                                                              |
| `min-score` | none                                    | Fail the job when the score is below this. The comment is posted either way.                                                       |
| `impact`    | none                                    | `signals` or `model`, to add the [impact level](#impact) to the comment.                                                           |
| `context`   | pull request title and body             | Passed as `--context` on every review run (sets reviewer scope, plus Alignment when `impact` is `model`).                          |
| `command`   | `npx --yes @nicknisi/secondlook@latest` | How to start `secondlook`. Point it at an installed copy to skip `npx`.                                                            |
| `state-dir` | `~/.cache/secondlook`                   | Where results are kept between runs so new pushes only review moved files.                                                         |

Check out the PR head commit (`ref: ${{ github.event.pull_request.head.sha }}`) with `fetch-depth: 0` so the comment names the exact PR head and git can find the merge base.

Security notes for self-hosted runners:

- Require maintainer approval for outside-contributor workflows on public repos so fork PRs cannot modify workflow files.
- Run the runner as an OS user without access to unrelated files. `action.sh` strips `GH_TOKEN` and `GITHUB_TOKEN` when starting the review command and posts the comment afterwards with the workflow token.

## A score from CodeRabbit's threads

On repositories CodeRabbit already reviews, score unresolved CodeRabbit threads with no model:

```sh
secondlook threads --pr 270
secondlook threads --pr 270 --post
```

| CodeRabbit severity      | Counted as                                        |
| ------------------------ | ------------------------------------------------- |
| Critical                 | P0                                                |
| Major                    | P1                                                |
| Minor                    | P2                                                |
| Trivial, Info            | Note (listed, not counted in the score).          |
| Unreadable thread format | P1, so an unreadable thread cannot pass as clean. |

`secondlook threads` refuses to score until CodeRabbit's check has actually completed on the PR's head commit (exiting 2 if skipped or still running). It accepts `--pr` or a positional PR number / `owner/repo#number` / URL (defaulting to the current branch's PR), plus `--post`, `--comment`, `--json`, `--min-score`, `--verbose`, and `--help`.

To run it in GitHub Actions without a self-hosted runner:

```yaml
name: score
on:
  pull_request_review:
    types: [submitted]
  pull_request_review_thread:
    types: [resolved, unresolved]
permissions:
  contents: read
  pull-requests: write
jobs:
  score:
    runs-on: ubuntu-latest
    steps:
      - uses: nicknisi/secondlook@main
        with:
          source: coderabbit
```

## How a review runs

1. **Prepare.** Split the diff into files, load [repository rules](#rules-the-repository-already-has) from the base commit, drop ignored files, and carry forward unchanged files from `prior`.
2. **Review.** Pack changed files into units (150k chars max, never splitting a file) and run each lens through `host.run()`. Diff lines are pre-annotated with `[OLD:n]` / `[NEW:n]` line numbers so models do not miscount hunk offsets.
3. **Check.** Every finding must name a file in the diff and a line within 10 lines of a changed hunk (otherwise moved to `dropped`). Duplicate reports on the same line keep the higher priority.
4. **Second look.** Every P0 and P1 goes to a verification pass that must prove the defect from actual code lines and check it against the PR's stated `<description>`. Unproven or out-of-scope blockers downgrade to P2 with `was` and `check`.
5. **Score.** A fixed table in code turns `logic` findings into a 1 to 5 score. No model chooses the number.

### What it looks for

| Type     | What it covers                                                                                                                            | Session   | Counts in score |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------- | --------- | --------------- |
| `logic`  | Defects introduced by the change (wrong behavior, broken callers, races, lost errors, data loss, security holes, weak tests, repo rules). | `general` | Yes             |
| `syntax` | Language or library misuse against documented contracts (opt-in via `--types all` or `--types logic,syntax`).                             | `notes`   | No              |
| `style`  | Naming, structure, or layout mismatch (opt-in via `--types all` or `--types logic,style`).                                                | `notes`   | No              |

### Score

| Score | When (counting `logic` findings only) |
| ----- | ------------------------------------- |
| 5     | No P0 or P1, and at most one P2       |
| 4     | No P0 or P1, and two or more P2       |
| 3     | One P1                                |
| 2     | Two or more P1, or one P0             |
| 1     | Two or more P0                        |

Incomplete reviews (any failed session, invalid JSON reply, or unreviewed file) are capped at 3.

### Impact

The confidence score measures defect risk; impact measures blast radius (1 to 5: `low` 1-2, `medium` 3, `high` 4-5). It is opt-in (`--impact signals` or `--impact model`) and never alters the confidence score.

`impact: 'signals'` starts at 1 and adds deterministically from the full diff (including ignored files like lockfiles):

| Signal                  | Adds | Trigger                                                                                      |
| ----------------------- | ---- | -------------------------------------------------------------------------------------------- |
| `sensitive-area`        | 2    | Path mentions `auth`, `oauth`, `login`, `password`, `secret`, `permissions`, `billing`, etc. |
| `one-way-change`        | 2    | Migration, `.sql`, or `.prisma` file.                                                        |
| `dependencies-or-infra` | 1    | Package manifest/lockfile, CI workflow, Dockerfile, Terraform.                               |
| `public-surface`        | 1    | Exported declaration removed/changed, or API schema changed.                                 |
| `large-change`          | 1    | Over 400 changed non-test lines.                                                             |
| `no-test-change`        | 1    | Source files changed without any test file change.                                           |

`impact: 'model'` adds one rubric session rating impact, verification, rollback cost, error detection, and (when `context` is provided) alignment from 1 to 3. Code computes the score and can only raise the deterministic floor, never lower it.

### Re-review

Pass the previous `Result` as `prior` (or `--state <file>`). Files whose hunks, mode, rules, lenses, and tools are unchanged carry over without spending tokens. Once anything in the diff moves, files with earlier findings re-run so lenses re-check whether those findings still hold; omitted findings move to `dropped`.

## Rules the repository already has

All rule and guidance files are read from the **base commit**, never the working tree, so a PR cannot edit the rules it is checked against. `Result.sources` lists every file read.

| Source                   | What is read                                                                                                        |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| `AGENTS.md`, `CLAUDE.md` | Cascading from repo root down to changed files; symlinks/exact duplicates skipped; files >20k chars passed as refs. |
| `.greptile/`             | Cascading `config.json` (or legacy `greptile.json`), `rules.md`, `files.json`, `disabledRules`, `ignorePatterns`.   |
| `.coderabbit.yaml`       | Root `.coderabbit.yaml` / `.coderabbit.yml`: `reviews.path_instructions` and `reviews.path_filters` (v2 and v3).    |

Rules kept only in a review service's hosted dashboard cannot be read locally unless exported into the repo.

## Library

```ts
import { review, toComment, toText, type Host } from '@nicknisi/secondlook';

const host: Host = {
  tools: ['read', 'grep'],
  async run({ lens, prompt, tools, schema }) {
    const text = await myAgent.run({ prompt, tools });
    return { text, usage: { tokens: 12_000, usd: 0.04 } };
  },
  async readBase(path) {
    return gitCatFileBlob(`${base}:${path}`);
  },
  progress(event) {
    // { stage: 'review' | 'verify' | 'impact', label, state: 'start' | 'done' | 'fail' }
  },
};

const result = await review({ diff, head: 'abc123', context: prDescription }, host);
console.log(toText(result, { color: true, width: 100 }));
```

Produce the diff with `git -c core.quotePath=false diff --no-color --no-ext-diff --no-textconv --no-relative --src-prefix=a/ --dst-prefix=b/ <base> <head>`, and read base files with `git cat-file blob <base>:<path>` (avoid `git show`, which globs missing paths containing `[...]`).

### Input

| Field       | Type                   | Default         | What it does                                                                                            |
| ----------- | ---------------------- | --------------- | ------------------------------------------------------------------------------------------------------- |
| `diff`      | `string`               | required        | Unified diff to review. Empty diffs throw.                                                              |
| `head`      | `string`               | required        | Head commit SHA copied into `Result`.                                                                   |
| `lenses`    | `Lens[]`               | built-in review | Custom review lenses (overrides `types`).                                                               |
| `types`     | `FindingType[]`        | `['logic']`     | Built-in finding types (`logic`, `syntax`, `style`).                                                    |
| `impact`    | `'signals' \| 'model'` | off             | Optional [impact](#impact) level.                                                                       |
| `context`   | `string`               | none            | Stated intent/scope passed to review, second-look, and impact Alignment prompts inside `<description>`. |
| `prior`     | `Result`               | none            | Prior run result for incremental re-review.                                                             |
| `skipRules` | `string[]`             | `[]`            | Rule ids to omit (e.g., already enforced by CI lint).                                                   |
| `unitChars` | `number`               | `150000`        | Max diff characters per session unit.                                                                   |

### Host

| Member             | What it does                                                                                            |
| ------------------ | ------------------------------------------------------------------------------------------------------- |
| `run(request)`     | Runs one read-only model session (`request.lens` is lens name, `verify`, or `impact`) and returns text. |
| `readBase(path)`   | Reads a file at the base commit (or returns `undefined` when missing).                                  |
| `tools`            | Read-only tools granted to sessions: any of `read`, `grep`, `find`, `ast_search`.                       |
| `progress?(event)` | Optional callback receiving `{ stage, label, state }` events as stages start, finish, or fail.          |

### Other exports

- **Formatting:** `toText`, `toComment`, `toInlineBody`, `toReviewSummary`, `inlineMarker`, `findingFingerprint`
- **Diff & Rules:** `parseDiff`, `annotateDiff`, `anchored`, `inDiffHunk`, `diffSnippet`, `loadRules`, `inScope`, `ignores`
- **Scoring & Threads:** `score`, `impactOf`, `fromThreads`, `THREADS_QUERY`

All finding text is treated as untrusted model output: `toText` strips control characters; `toComment` and `toInlineBody` escape Markdown/HTML and insert zero-width spaces after `@` and `#` to prevent mentions and issue references.

## Caveats

- Git still quotes filenames containing tabs, newlines, quotes, or backslashes even with `core.quotePath=false`; findings on such paths are set aside.
- Glob patterns do not match dot-directories like `.github/` via `*` or `**` unless the dot-directory is named explicitly.
- The package main entry (`@nicknisi/secondlook`) is the host-free library; Pi loads `./src/pi.ts` via the `pi.extensions` field in `package.json`.
