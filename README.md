<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/banner-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="./assets/banner-light.svg" />
  <img alt="secondlook: code review that checks its own work" src="./assets/banner-light.svg" width="420" />
</picture>

A local code review. It reviews a branch against its base, double-checks anything it would block on, and gives the change a 1 to 5 score with findings. It always runs a built-in review, and adds what the repository already says about itself: `AGENTS.md` and `CLAUDE.md`, `.greptile/` rules, and a `.coderabbit.yaml`. It has no config folder of its own.

There are three ways to run it, all on the same engine:

- **`/review`** in a pi session.
- **`secondlook`** on the command line, for scripts and CI. A [GitHub Action](#github-action) wraps it for pull requests.
- **`import { review } from '@nicknisi/secondlook'`** as a library, for another host. The engine does not run models, read files, or touch git itself. The caller passes in a `Host` that does those things, so pi, another agent harness, an eval harness and a unit test can all use the same engine without depending on each other.

> **Status: new.** It is unit-tested and has been run end to end on small changes. No recall or precision numbers are published for it yet.

## Install

```bash
pi install npm:@nicknisi/secondlook     # /review in pi
npm install -g @nicknisi/secondlook     # the secondlook command
```

Both need the [`pi`](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) CLI on the machine, because review sessions run through it. The library does not: it imports nothing from pi, and a test (`boundary.test.ts`) fails if that changes.

## `/review` in pi

```
/review                                          review this branch against origin/HEAD
/review main                                     against another base
/review --pr 42                                  review pull request #42 in this repo
/review https://github.com/owner/repo/pull/42    review a pull request by URL
/review main --model anthropic/claude-sonnet-4-5 --no-tools
```

A first word that is a GitHub pull request URL or `owner/repo#number` is treated as `--pr`; any other bare first word is the base. Everything else is passed on as [command line](#command-line) options. The command runs in the session's directory.

It reviews the branch as it is on disk, so edits you have not committed are included. A new file needs a `git add` first. Asked for while the agent is working, it waits for that turn to end.

While it runs, the status line says so. The result is added to the transcript as a message the model can see, so "fix the P1" works as your next prompt. It does not start a turn on its own, and if the agent is busy when the review ends, the message is added after that turn. A failure shows as a notice.

The review sessions are separate `pi -p` processes that load none of your extensions. They use pi's default model unless you pass `--model`, not the session's current one. If you quit pi during a review, sessions that already started run to their end.

## Library

```ts
import { review, type Host } from '@nicknisi/secondlook';

const host: Host = {
  // Read-only tools your review sessions get. `[]` is allowed.
  tools: ['read', 'grep'],

  // Run one model session and return its final text.
  async run({ lens, prompt, tools, schema }) {
    const text = await myAgent.run({ prompt, tools });
    return { text, usage: { tokens: 12_000, usd: 0.04 } };
  },

  // A file as it was at the base commit, or undefined if it did not exist.
  async readBase(path) {
    return gitShow(`${base}:${path}`);
  },
};

const result = await review({ diff, head: 'abc123' }, host);
// { version: 1, head, score: 4, findings: [...], dropped: [...], coverage: {...}, files: [...], tools, usage }
```

Produce the diff with `git -c core.quotePath=false diff <base>..<head>` and the default `a/` and `b/` prefixes.

### Input

| Field       | Type                   | Default             | What it does                                                                                                                                                                    |
| ----------- | ---------------------- | ------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `diff`      | `string`               | required            | The unified diff to review. A diff with no files throws instead of scoring clean.                                                                                               |
| `head`      | `string`               | required            | The head commit. Copied into the result so a host can tell which commit a score belongs to.                                                                                     |
| `lenses`    | `Lens[]`               | the built-in review | Each lens is a name plus instructions, and runs over every unit of the diff. A lens reports `logic` findings unless its `types` says otherwise.                                 |
| `types`     | `FindingType[]`        | `['logic']`         | What the built-in review looks for: `logic`, `syntax`, `style`. Pass all three to opt into syntax/style notes. Not used when `lenses` is given.                                 |
| `impact`    | `'signals' \| 'model'` | off                 | Also report an [impact level](#impact). `signals` is plain code. `model` adds one session.                                                                                      |
| `context`   | `string`               | none                | What this change is meant to do (for example a pull request title and description). Sets stated scope for reviewers, and adds Alignment to the rubric when `impact` is `model`. |
| `prior`     | `Result`               | none                | The last result for this change. Files whose review would be the same are carried over, not re-run.                                                                             |
| `skipRules` | `string[]`             | `[]`                | Rule ids to leave out of prompts, for rules a CI lint check already enforces.                                                                                                   |
| `unitChars` | `number`               | `150000`            | Largest diff sent to one session. Whole files are packed into units, and a file is never split.                                                                                 |

### Host

| Member           | What it does                                                                                                                                                             |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `run(request)`   | Runs one read-only model session. `request.lens` is the lens name, or `verify` for the second look, so a host can use a different model for each. Return the final text. |
| `readBase(path)` | Returns a file at the base commit. Rules are read from the base so a change cannot edit the rules it is reviewed against.                                                |
| `tools`          | The read-only tools sessions get: any of `read`, `grep`, `find`, `ast_search`. The prompt tells the model which ones it has.                                             |

The engine starts every session at once (lenses times units). A host that needs a concurrency limit should queue inside `run()`.

`request.schema` is a JSON Schema for the reply, for hosts that can enforce one. The engine parses and checks the reply either way.

## Command line

```sh
secondlook --base origin/main                        # review this branch against main
secondlook --pr 42                                   # review PR #42 in this repo (leaves working tree untouched)
secondlook https://github.com/owner/repo/pull/42     # review any GitHub PR by URL
secondlook --base origin/main --comment              # print the pull request comment instead
secondlook --base "$BASE_SHA" --state review.json --min-score 5
```

`secondlook` reviews the current branch as it is on disk against a base (its commits plus uncommitted changes to files git tracks), or reviews any GitHub pull request via `--pr` (or a PR URL / `owner/repo#number` argument). For a PR, it uses `gh` to read the PR's base/head commits, title, and description, checks out the PR head into a temporary worktree (if you are in a clone of that repo) or temporary partial clone, reviews it without touching your working tree, and cleans up afterwards. Each review session runs through the `pi` CLI, so it uses whatever models pi is signed in to on that machine.

| Option                      | Meaning                                                                                                                                               |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| `--pr <ref>`                | Review a GitHub pull request: number, `owner/repo#number`, or URL. Needs `gh`. Uses the PR title and body as `--context` unless `--context` is given. |
| `--base <ref>`              | What the change is compared against. Default `origin/HEAD`. The review starts from the merge base of this and `HEAD`. Cannot be used with `--pr`.     |
| `--model <id>`              | Passed to pi for every session. Default: pi's own.                                                                                                    |
| `--thinking <level>`        | Thinking level passed to pi. Default: `medium`.                                                                                                       |
| `--no-tools`                | Review from the diff alone.                                                                                                                           |
| `--types <list>`            | What to look for: any of `logic`, `syntax`, `style`, or `all`. Default: `logic`. Adding `syntax` or `style` runs one extra session per unit.          |
| `--impact <signals\|model>` | Also report an [impact level](#impact): how much is at stake if the change is wrong. `signals` costs nothing, `model` adds one session.               |
| `--context <text>`          | What this change is meant to do. Gives reviewers the stated scope, and adds Alignment to the rubric when `--impact model` is used.                    |
| `--state <file>`            | Read the last result from this file and write the new one to it, so a re-run reviews only the files that moved.                                       |
| `--comment`                 | Print the pull request comment (Markdown) instead of terminal text.                                                                                   |
| `--json`                    | Print the `Result` as JSON.                                                                                                                           |
| `-v, --verbose`             | Show full second-look confirmations on kept blockers and bodies of syntax/style notes.                                                                |
| `--min-score <n>`           | Exit 1 when the score is below `n`.                                                                                                                   |

Exit codes: 0 when the review ran, 1 when the score is under `--min-score`, 2 when the review could not run. That includes every session failing, for example when pi is not signed in. With `--json` or `--comment` it also includes nothing to review, and files that changed during the run.

Things to know:

- It reviews what is on disk, because that is what the review sessions read. Uncommitted changes to tracked files are included, and the result's `head` then ends in `-dirty`. A new file git does not track yet is left out, and the terminal output says how many were. `git add` it to include it. To review another branch, check it out first, in a `git worktree` if you don't want to leave yours.
- If a file changes while the review runs, part of the review may rest on another version. The terminal output ends with a note saying so, `--json` and `--comment` fail instead, and the result is not written to `--state`.
- macOS and Linux only for now. On Windows, npm installs pi as `pi.cmd`, which this does not start. The library has no such limit.
- It needs the history back to the merge base, so a CI checkout must not be shallow (`fetch-depth: 0`).
- Sessions get `read`, `grep` and `find`, and load none of the repository's or your own pi extensions, skills, prompt templates, context files, `SYSTEM.md` or `APPEND_SYSTEM.md`. A change under review could otherwise bring its own and steer the reviewer.
- pi's `read` is not limited to the repository. On a machine that reviews other people's changes, run it as a user that cannot read your own files.
- At most 3 sessions run at once, and a session is stopped after 30 minutes.

## GitHub Action

A composite action that runs `secondlook` on a pull request and keeps one comment with the result up to date. It is meant for a self-hosted runner: the machine needs `pi` signed in to a model, plus `gh` and `node`.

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
| `pr`        | the event's pull request                | The pull request number, for events that do not carry one.                                                                         |
| `base`      | the pull request's base commit          | What the change is compared against.                                                                                               |
| `model`     | pi's default                            | Model for the review sessions.                                                                                                     |
| `min-score` | none                                    | Fail the job when the score is below this. The comment is posted either way.                                                       |
| `impact`    | none                                    | `signals` or `model`, to add the [impact level](#impact) to the comment.                                                           |
| `context`   | pull request title and body             | What the pull request is meant to do, passed as `--context` when `impact` is `model`.                                              |
| `command`   | `npx --yes @nicknisi/secondlook@latest` | How to start `secondlook`. Point it at an installed copy to skip `npx`.                                                            |
| `state-dir` | `~/.cache/secondlook`                   | Where results are kept between runs, so a new push reviews only what moved. This needs a runner that keeps its disk.               |

The comment is written with the workflow token, so its author is `github-actions[bot]`. It starts with `Confidence Score: N/5` and names the reviewed commit, so a tool that reads Greptile's summary comment can read this one once it is told that author's name. Later runs update the same comment.

Check out the pull request's head commit, as shown. With the default merge commit, the comment would name a commit that is not the pull request's head.

Two warnings for a runner on your own machine:

- A self-hosted runner runs whatever the workflow says, and a pull request from a fork can change the workflow. On a public repository, keep GitHub's approval requirement for outside contributors on. The `if:` above only keeps out forks that left it in place.
- The review sessions can read any file the runner's user can read, and what they report ends up in a public comment. Run the runner as a user that cannot read your own files. The action starts the review without the workflow token (`GH_TOKEN`, `GITHUB_TOKEN`) in its environment. The model provider's credentials that pi needs are still there.

> **Status.** The script behind the action is tested against a stand-in for `gh` (`src/action.test.ts`). The action itself has not run on a GitHub runner yet.

## A score from CodeRabbit's threads

On a repository CodeRabbit already reviews, there is a way to get the same 1 to 5 score without running a model at all. CodeRabbit posts findings but no score, so this reads the review threads it has open on a pull request and puts them through the same score table:

```sh
secondlook threads --pr 270
```

| CodeRabbit calls it     | Counted as                                        |
| ----------------------- | ------------------------------------------------- |
| Critical                | P0                                                |
| Major                   | P1                                                |
| Minor                   | P2                                                |
| Trivial, Info           | A note. Listed, not counted.                      |
| Anything it cannot read | P1, so an unreadable thread cannot pass as clean. |

Only threads CodeRabbit started and that are still unresolved count. Resolving a thread is what clears it.

**It gives no score until CodeRabbit has finished reviewing the head commit.** No open threads on a commit nobody looked at would otherwise read as a 5. CodeRabbit skips a push when it is rate limited, and on pull requests whose base is not the default branch, and its check on the commit says so. In those cases the command exits 2 with the reason.

It takes `--comment`, `--json` and `--min-score` like a review does, and needs the `gh` CLI. `--pr` (or a positional argument) accepts a number, `owner/repo#number`, or GitHub pull request URL. Without one it uses the current branch's pull request.

To post it, use the action with `source: coderabbit`. No model runs, so this needs no self-hosted runner. It runs when a review comes in or a thread is resolved:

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

This score is only as good as CodeRabbit's review. It is a stand-in for repositories that already have CodeRabbit, until secondlook's own review is trusted enough to replace it there. This workflow file is unrun, like the action.

## What it looks for

The built-in review needs no setup. It looks for the three kinds of problem Greptile's review looks for by default, in two sessions:

| Type     | What it is                                                                                                                                                                                                                                 | Session   | Counts toward the score |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------- | ----------------------- |
| `logic`  | A defect the change introduces: wrong behavior, callers it breaks, races, lost error handling, data loss, security holes, tests that would still pass with the change broken. Also anything that breaks one of the repository's own rules. | `general` | Yes                     |
| `syntax` | The language or one of its libraries used against its contract or documented best practice.                                                                                                                                                | `notes`   | No                      |
| `style`  | Naming, structure or layout that does not match the code around it.                                                                                                                                                                        | `notes`   | No                      |

Syntax and style findings are notes, off by default so reviews stay fast and focused on bugs. Pass `--types all` (or `types: ['logic', 'syntax', 'style']`) to include them. Notes are listed under the findings, are always P2, get no second look, and never change the score, so a 5 keeps meaning that no bug is known. Looking for them runs in a separate session so it takes nothing from the search for bugs.

## How a review runs

1. **Prepare.** Split the diff into files, load the [rules the repository has](#rules-the-repository-already-has) for each file from the base commit, drop ignored files, and set aside files whose review would be unchanged since `prior`.
2. **Review.** Pack the remaining files into units and run every lens on every unit through `host.run()`.
3. **Check.** A finding must name a file in the change and a line within 10 lines of a changed hunk, or it moves to `dropped` with the reason. For a file the diff shows no lines of (deleted, renamed without edits, or binary), any line will do. Two reports of the same line count once, and the one that loses also moves to `dropped`. A reply in which no finding names a file and a line counts as a failed session.
4. **Second look.** Every P0 and P1 goes to one more session that has to name the lines that prove it. A finding it does not keep is downgraded to P2, with `was` holding the old priority and `check` holding the reason.
5. **Score.** A fixed table in code turns the `logic` findings into the score. No model picks the number.

### Score

| Score | When, counting `logic` findings only |
| ----- | ------------------------------------ |
| 5     | No P0 or P1, and at most one P2      |
| 4     | No P0 or P1, and two or more P2      |
| 3     | One P1                               |
| 2     | Two or more P1, or one P0            |
| 1     | Two or more P0                       |

A review never scores above 3 if a session failed, a reply was not valid JSON, or a file went unreviewed. `coverage.failed` says which.

These thresholds are a starting guess. They have not been tuned against real reviews.

### Impact

The score says how sure the review is that the change is right. It says nothing about how much a mistake would cost, and a change can score 5 and still be one a person should read. The impact level is that second number: 1 to 5, in a band of low (1 and 2), medium (3) or high (4 and 5), with the reasons. It is off unless asked for, and it never changes the score. What to do with it (skip human review at low, require it at high, or ignore it) is the caller's decision.

`impact: 'signals'` computes it from the diff, in code. It starts at 1 and adds:

| Signal                  | Adds | When                                                                                                                    |
| ----------------------- | ---- | ----------------------------------------------------------------------------------------------------------------------- |
| `sensitive-area`        | 2    | A path has a word such as `auth`, `oauth`, `login`, `password`, `secret`, `permissions`, `billing` or `payments` in it. |
| `one-way-change`        | 2    | A migration, or a `.sql` or `.prisma` file.                                                                             |
| `dependencies-or-infra` | 1    | A package manifest or lock file, a CI workflow, a Dockerfile, Terraform.                                                |
| `public-surface`        | 1    | An exported declaration was removed or changed, or an API schema file changed.                                          |
| `large-change`          | 1    | More than 400 changed lines of code, not counting tests.                                                                |
| `no-test-change`        | 1    | Source files changed and no test file did.                                                                              |

Files the review ignores still count here: a lock file is a dependency change whether or not anyone reads it.

`impact: 'model'` adds one session that fills in a merge-risk rubric (impact, verification, rollback cost and error detection, plus alignment when `context` is given, each rated 1 to 3). Code does the arithmetic on its verdicts, and the result can only raise the level the signals gave, never lower it. So nothing written in the change or its description can talk the level down. All category verdicts are kept in `impact.rubric` and shown in both output forms, including the ones that passed. If that session fails, the level is the signals' alone and `impact.error` says why.

The signals, their points and the cut-offs are a first guess. They have not been fitted to which changes later needed a revert or a fix. A signal for files that were reverted before is not built, since it needs the repository's history.

### Re-review

Pass the previous `Result` back as `prior`. A file is carried over only when its hunks, its mode, the rules that apply to it, the lenses and the host's tools are all the same as last time, and either it had no findings or nothing in the change has moved.

A finding can rest on another file, such as a caller that has been fixed since. So once anything in the change moves, files with findings are reviewed again. Each lens is shown its own earlier findings for the files it reads again and has to report one again for it to stand. One it does not report again moves to `dropped`, so the result says what went away. If that session fails, the earlier findings stand.

A file that has only notes is not read again for that reason. A finding from a lens that is not running this time (for example a bug, in a run with `--types style`) stands as it is, since nobody was asked about it.

Files in a unit where a session failed are not recorded, so they are reviewed again on the next run.

The engine keeps no state. Where the result is stored is up to the host.

## Rules the repository already has

There is nothing to set up, and no config folder of its own. The review reads the files a repository already has for this, as they were at the base commit, so a change cannot edit what it is reviewed against. Every source adds to the built-in review. The only thing a source can take away is a file, through its ignore list.

| Source                   | What is read                                                                                                      |
| ------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| `AGENTS.md`, `CLAUDE.md` | The whole file, as guidance for the directory it is in and everything under it.                                   |
| `.greptile/`             | Rules with their scopes, `rules.md`, `instructions`, context files and ignore patterns, at every directory level. |
| `.coderabbit.yaml`       | `reviews.path_instructions` and `reviews.path_filters`, from the repository root.                                 |

The result names the files it used in `sources`, and both output forms print them, so a file that was not picked up (for example `claude.md`, which is not `CLAUDE.md`) shows.

### `AGENTS.md` and `CLAUDE.md`

- One in a subdirectory applies only to files under that directory. They add up from the root down.
- The text goes into the prompt as guidance to hold the change to. These files are written for whoever works on the code, so the prompt says that an instruction such as "run the tests before committing" is for the author, not for the reviewer.
- A file that only points at the other one (a symlink, or a single `@AGENTS.md` line) is left out, and so is an exact copy. Other `@path` imports are not followed.
- A file over 20,000 characters is not put in the prompt. It is listed as a file for the reviewer to read, which needs the `read` tool.

### `.greptile/`

Read the way [Greptile documents its cascade](https://www.greptile.com/docs/code-review/greptile-config):

- Every directory from the repo root down to the changed file can hold a `.greptile/` folder with `config.json`, `rules.md` and `files.json`. A directory with a legacy `greptile.json` and no `.greptile/` folder is read too.
- Rules, `rules.md` text, `instructions` and `files.json` entries add up from the root down.
- `scope` globs are relative to the directory holding the `.greptile/` folder. A leading `!` excludes.
- `disabledRules` in a child turns off a parent rule by id. A rule with `enabled: false` is off.
- `ignorePatterns` follows `.gitignore` matching, and the nearest folder that sets it replaces its parents'.
- `files.json` entries are listed in the prompt as files to read. Their contents are not inlined.

`strictness`, `commentTypes`, `effort` and the output section settings configure Greptile's own reviewer and are not read. How Greptile matches `ignorePatterns` in detail has not been compared against `greptile config --json` output, so treat this part as unverified against the real thing.

### `.coderabbit.yaml`

Read from the repository root (`.coderabbit.yml` too), the way [CodeRabbit documents it](https://docs.coderabbit.ai/pr-reviews/which-files):

- `reviews.path_instructions`: each entry's `instructions` go to the files its `path` glob matches.
- `reviews.path_filters`: a pattern starting with `!` leaves files out. Once the list has any pattern without `!`, only files matching one of those are reviewed. A `!` pattern always wins. A version 3 file keeps this list at `reviews.behavior.path_filters`, and it is read from there too.
- A file left out by either this list or a `.greptile/` ignore pattern stays out. Neither can put back a file the other left out.

Not read: CodeRabbit's roughly 150 built-in exclusions (lock files, build output, images and so on), `knowledge_base.code_guidelines.filePatterns`, `tone_instructions`, `profile`, and where a version 3 file keeps its path instructions. The loader has been run over six public repositories' config files, and has not been compared with what CodeRabbit itself does with them.

### Limits that apply to all three

- **Anything kept only in a review service's dashboard** (rules, learnings, a generated knowledge base) is not in the repository, so it cannot be seen. Export it into a file first.
- Glob patterns do not match dot-directories such as `.github/` with `*` or `**` (node's `path.matchesGlob` defaults). A pattern that names the directory, such as `.changeset/*.md`, does.
- A config file that cannot be parsed throws, naming the file, instead of reviewing without its rules.

## Result

```ts
interface Result {
  version: 1;
  head: string;
  score: 1 | 2 | 3 | 4 | 5;
  findings: Finding[]; // { priority, type, path, line, title, why, lens, check?, was? }
  dropped: { finding: Finding; reason: string }[];
  coverage: { files: number; reviewed: number; cached: number; failed: { lens: string; error: string }[] };
  files: { path: string; hash: string }[];
  tools: Tool[];
  impact?: {
    level;
    band;
    by;
    reasons: { signal; detail; from }[];
    rubric?: { category; verdict; label; why }[];
    error?;
  }; // only when asked for
  origin?: string; // set when the findings came from somewhere else, such as CodeRabbit's threads
  sources: string[]; // the rule and guidance files used
  usage: { ms: number; runs: number; tokens: number; usd: number };
}
```

`usage.tokens` and `usage.usd` are sums of what the host reported from `run()`, and stay 0 if it reports nothing.

### Showing a result

```ts
import { toComment, toText } from '@nicknisi/secondlook';

console.log(toText(result, { color: true, width: 100 })); // for a terminal (pass verbose: true for full notes/confirmations)
await postComment(toComment(result)); // Markdown for a pull request, posted by the host
```

`toComment` starts with `Confidence Score: N/5` and `Last reviewed commit: <head>`, the two lines tools that read Greptile's summary comment look for. Both come before any finding, so a finding's text can't pose as either. Pass the full commit hash as `head` if a tool should match the comment to a commit.

Finding text is written by a model that read the code under review, so both functions treat it as untrusted. It is cut to one line with control characters removed. In the comment, Markdown and HTML characters are escaped, and `@` and `#` are followed by a zero-width space so they don't mention people or link issues. Bare URLs still become links.

## Other exports

`loadRules`, `inScope`, `ignores`, `parseDiff`, `annotateDiff`, `anchored`, `score`, `impactOf`, `fromThreads` and `THREADS_QUERY` are exported for hosts that want one piece, for example to show which rules apply to a path.

## Caveats

- Diff paths must be unquoted (`core.quotePath=false`). Git's quoted form is not decoded, and git still quotes a file name that has a tab, a newline, a double quote or a backslash in it, whatever that setting says. A finding on such a file is set aside as not being a file under review.
- Two findings a few lines apart about the same problem count as two.
- The package's main entry is the engine. The pi extension is `src/pi.ts`, which pi finds through the `pi` field in `package.json`.
