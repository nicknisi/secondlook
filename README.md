<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/banner-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="./assets/banner-light.svg" />
  <img alt="secondlook: code review that checks its own work" src="./assets/banner-light.svg" width="420" />
</picture>

Bring-your-own-model code review that checks its own work. Use it as your only PR reviewer on personal repos without paying a $24 to $30/month bot subscription, or run it locally before pushing as a second opinion alongside Greptile or CodeRabbit at work.

A normal `sl` run checks correctness and edge cases in parallel. On larger changes the integration reviewer then checks the full diff with a list of ranges that have no report yet. It can regroup files to see producers and consumers together, without adding discovery sessions. A lead reviewer then checks the whole list against the code and decides what is worth raising and what should hold the merge, and that gives you one score from 1 to 5. Use `--quick` for a lower-cost review with one general reviewer. It reads what your repository already has (`AGENTS.md`, `CLAUDE.md`, `.greptile/`, `.coderabbit.yaml`) from the base commit, with no config folder of its own.

**Full documentation:** [secondlook.nisi.sh](https://secondlook.nisi.sh)

## Pick your first run

| Goal                                               | First command                                                                                                      | Prerequisites                                                                          | Payoff                                                                                                                             |
| -------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| **Replace a paid PR bot (personal repos)**         | `sl` locally, or add the [`ubuntu-latest` Action](#github-action-no-self-hosted-runner-needed) with `post: inline` | Node >= 22 + one of: `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `claude`, `codex`, or `pi` | Verified inline PR reviews using your existing API key or coding-agent plan, reading your `AGENTS.md` / `CLAUDE.md` automatically. |
| **Catch blockers before pushing (Greptile repos)** | `sl review` on your branch                                                                                         | Node >= 22 + any backend above                                                         | Reviews locally against supported `.greptile/` repo rules before you push. Dashboard-only learnings do not carry over.             |
| **Triage a CodeRabbit PR (zero tokens)**           | `sl threads --pr 42`                                                                                               | Authenticated [`gh`](https://cli.github.com/) CLI (no model needed)                    | Organizes unresolved CodeRabbit threads by severity into a 1 to 5 score with no model call and nothing posted.                     |

## Install

```bash
npm install -g @nicknisi/secondlook     # standalone CLI (secondlook / sl)
mise use -g npm:@nicknisi/secondlook    # or via mise
pi install npm:@nicknisi/secondlook     # /review, /high-five, and the secondlook tool in pi
```

## Backends (auto-detected)

You do not need `pi` installed to run `secondlook`. By default (`--backend auto`), secondlook picks the first available backend in this order (override with `--backend <name>` or `SECONDLOOK_BACKEND`):

| Backend     | How it authenticates                                                   | Notes                                                                                                                                              |
| ----------- | ---------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pi`        | `pi /login` or provider env var                                        | Isolated `pi -p` sessions; works with subscriptions and 20+ providers                                                                              |
| `claude`    | Signed-in Claude Code CLI                                              | Isolated `claude -p` (`Read,Grep,Glob` only; settings, hooks, skills, and MCP disabled)                                                            |
| `codex`     | Signed-in Codex CLI                                                    | Isolated `codex exec` (`--sandbox read-only`, `--ephemeral`, user config and working-tree `AGENTS.md` disabled)                                    |
| `anthropic` | `ANTHROPIC_API_KEY` (optional `ANTHROPIC_BASE_URL`, `ANTHROPIC_MODEL`) | Built-in direct Messages API with repo-confined read-only tools. Zero extra CLI install; works on macOS, Linux, and Windows                        |
| `openai`    | `OPENAI_API_KEY` (optional `OPENAI_BASE_URL`, `OPENAI_MODEL`)          | Built-in direct Chat Completions API with repo-confined read-only tools. Also works with OpenRouter, Ollama, and other OpenAI-compatible endpoints |

PR workflows (including the dashboard, `--pr`, `--post`, `--inline`, `sl threads`) also use [`gh`](https://cli.github.com/). The TypeScript library (`@nicknisi/secondlook`) imports none of these (enforced by `src/boundary.test.ts`).

## Quickstart

```bash
sl doctor                       # local backend and key checks; no model calls
sl config                       # show saved and effective backend / model
sl models --list                # show the effective reviewer lineup
sl models                       # edit one reviewer interactively on a TTY

sl                              # local tracked changes, no target picker
sl -C ../another-checkout        # same in another checkout
sl browse                       # open PR picker on a TTY
sl -R owner/repo                # works outside Git

sl --branch                     # resume or start a branch review
sl review                       # run an incremental branch review now
sl review --quick               # use one logic reviewer instead of three
sl review --sweep               # one thorough review, all eligible files, no fix loop
sl 42                           # skip the dashboard
sl owner/repo#42 --backend claude --model sonnet  # one run only
sl https://github.com/owner/repo/pull/42

# Check saved status, fix open findings, or post to GitHub without re-running the model
sl status
sl show                         # last saved report here
sl findings                     # numbered open findings and stable short IDs
sl fix 1,3 --print              # preview the prompt for just those two
sl dismiss 2                    # local triage only
sl history                      # recent targets
sl again                        # same target and review settings, never reposts
sl fix                          # launches pi, claude, or codex (or --copy / --print / --editor)
sl post inline                  # post the saved local review for this branch
sl findings owner/repo#42        # look up IDs for a saved PR review
sl post inline owner/repo#42 --select a1b2c3d4,e5f6abcd  # replace with the displayed IDs

# Triage unresolved CodeRabbit threads with no model
sl threads --pr 42
```

Bare `sl` reviews the local working tree, including unpushed commits, staged changes, and unstaged tracked edits. It uses the current open PR’s base and context when available, then falls back to `origin/HEAD`, remote or local `main`/`master`, or `HEAD` for working changes only. Use `--base ref` to override. Untracked paths are skipped. `sl --json` and `sl --plain` work without a TTY.

`sl https://github.com/owner/repo/pull/42` reviews the pushed head from any directory. In the TUI, use Space to toggle findings (open logic findings start checked), `i` to preview inline comments, then `y` to confirm or `n` to cancel. Check the displayed `gh` account and target. `s` posts a full summary instead. A changed PR head or base requires re-review.

`sl post` and `--post` authorize a headless post. Without a target, `sl post` uses the current branch’s saved review, even if `sl show` displayed a different PR. The exception is `sl post inline --select`, which uses the same latest review as `sl findings` and accepts finding IDs instead of list numbers. For a saved PR review, name the PR explicitly. Personal notes stay out of sticky summaries and default inline posts. Explicitly selected notes outside a hunk go in the public inline review body. Check them in the TUI or use `sl post inline --pr owner/repo#42 --all` to publish **all** open findings and notes.

Browsing and quitting make no model calls. A number needs a unique GitHub remote, `GH_REPO`, or `--repo owner/repo`. Flags override `SECONDLOOK_BACKEND` and `SECONDLOOK_MODEL`, then saved defaults. Interactive Pi reviews require an explicit model.

## Choose a model per reviewer

By default, every reviewer uses the same auto-detected backend. To specialize a reviewer, set a default, then override just that role:

```bash
sl config --backend claude --model sonnet
sl models edge-cases --backend claude --model claude-opus-5-5
sl models verify --thinking high
sl models edge-cases --reset   # inherit the default again
```

`general`, `edge-cases`, `integration`, `verify`, `notes`, and `impact` can each set a backend, model, or thinking level. A one-off `--backend` or `--model` replaces model routing for that run; `--thinking` overrides effort for all roles. Local reports distinguish requested settings from backend-reported values. GitHub comments exclude routing and cost. [Configuration and diagnostics](https://secondlook.nisi.sh/reference/cli/#reviewer-settings)

## Personal preferences

Add a `preferences` array to your existing `~/.config/secondlook/config.json` (or `$XDG_CONFIG_HOME/secondlook/config.json`). This is a synthetic example, not a built-in opinion:

```json
{
  "backend": "auto",
  "preferences": [
    {
      "id": "example",
      "project": "owner/repo",
      "paths": ["src/**/*.ts", "!src/generated/**"],
      "instruction": "Flag numeric timeouts without a unit in the variable name."
    }
  ]
}
```

Use an exact GitHub repository or absolute checkout root. Omit `paths` for the whole project. Each matching preference adds a separate diff-only pass on eligible files with the default runner. Its notes do not change the logic review or score. Codex cannot disable tools, so matching preferences are skipped with a warning when it is the default runner. If a preference pass fails, `sl again` can reuse the scored review on compatible incremental runs. Replaying a sweep runs the full review again. `sl config` lists scopes, `sl findings --all` includes notes. Set `"enabled": false` or use `sl --no-preferences` for one review. `sl show` is a historical snapshot. `sl again` re-evaluates the current config, preserving an explicit opt-out.

## Follow-up reviews

Fix what you agree with, then rerun `sl`, `sl <url>` or `sl again`. A second review does not start the search over:

- **It checks every earlier finding by name** and says what fixed it, or what is still missing.
- **It reviews only the lines you edited since.** A new finding has to point at one of those edits, or name the edit that caused it. Anything else it notices in code it already reviewed is set aside and does not change the score, unless it is a P0 that the second look confirms (or could not check, in which case the next run asks again).

So the score goes up as you fix things, and only a bug in a fix can bring it back down. Edits are found by comparing the changed lines themselves, so a rebase, an amended commit, a moved base branch or a new pull request description costs nothing. Changing the reviewers, their models or `--context` starts a full review, and so does `--fresh`.

Pi session receipts separate provider cache reads and writes from input and output when the provider reports them. Those cache reads are not secondlook file-cache hits. The progress line counts every report the reviewers made. The score counts only what the lead reviewer kept.

To evaluate reviewer changes on the same code, see the [first-pass benchmark](bench/README.md). `pnpm bench:review pr28` lists the reference cases offline. Only `--live` calls the configured models.

## One thorough review, not a fix loop

Use `sl review --sweep` or `/review --sweep` in Pi when you want one consolidated list before editing. Sweep reads the tracked diff afresh, asks all three logic reviewers to check every hunk, and checks blockers for duplicate root causes. One pass can use several model calls. It does not guarantee every bug is found. Unlike `/high-five`, it does not edit or retry.

In Pi, run `/review findings`, then `/review fix 1,3` or `/review fix P1` to have the current agent address just those findings. Use `/review again` after editing. It checks each earlier finding and lists it as fixed or remaining.

For a bounded fix loop, run `/high-five [base]` in a trusted Pi session at the repository root. It tests approved JS/TS expression changes in a disposable copy, then applies passing changes locally and re-reviews. It stops within five reviews, never stages or posts, and refuses unsupported test scripts. See the [Pi guide](https://secondlook.nisi.sh/guides/pi-integration/#fix-local-findings-with-high-five) for the exact limits.

## GitHub Action (no self-hosted runner needed)

This repo’s [opt-in workflow](.github/workflows/secondlook.yml) uses the reviewer from the base commit. After it lands on the base branch, set the `ANTHROPIC_API_KEY` secret and `SECONDLOOK_ENABLED=true` repository variable to enable paid reviews of non-draft, same-repo PRs. It posts inline and fails below 4/5.

Run verified inline PR reviews on standard `ubuntu-latest` runners with one API key secret and `actions/cache` for incremental re-reviews:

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
    if: github.event.pull_request.head.repo.full_name == github.repository
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v6
        with:
          fetch-depth: 0
          persist-credentials: false
      - uses: actions/cache@v4
        with:
          path: ~/.cache/secondlook
          key: secondlook-pr-${{ github.event.pull_request.number }}-${{ github.sha }}
          restore-keys: |
            secondlook-pr-${{ github.event.pull_request.number }}-
      - uses: nicknisi/secondlook@main
        with:
          post: inline
          min-score: 5
        env:
          ANTHROPIC_API_KEY: ${{ secrets.ANTHROPIC_API_KEY }}
```

Also supports `OPENAI_API_KEY`, sticky `post: summary` comments, self-hosted runners (using `pi`, `claude`, or `codex` subscriptions), and `source: coderabbit` (zero-model thread scoring). See the [GitHub Action guide](https://secondlook.nisi.sh/guides/github-action/).

## Rules compatibility

secondlook reads existing repo guidance from the **base commit** only. See the full [Repository Rules compatibility table](https://secondlook.nisi.sh/concepts/repository-rules/#compatibility) for exact honored vs. ignored settings:

- **`AGENTS.md` / `CLAUDE.md`**: Honored (cascading root to leaf).
- **`.greptile/`** (`config.json`, `rules.md`, `files.json`, legacy `greptile.json`): Repo rules, scopes, `disabledRules`, `instructions`, `ignorePatterns`, and file refs honored; web dashboard learnings and hosted integrations do not carry over.
- **`.coderabbit.yaml`**: `path_filters` (v2/v3) and `path_instructions` honored; hosted bot settings (`auto_review`, `chat`, `tools`, dashboard learnings) are ignored.

## Four ways to run it

- **[CLI & Stateful TUI](https://secondlook.nisi.sh/guides/cli-and-tui/):** `secondlook` (or `sl`) with saved branch and PR reviews, two-pane keyboard TUI, incremental re-review, and zero-model `status` / `fix` / `post` subcommands.
- **[GitHub Action](https://secondlook.nisi.sh/guides/github-action/):** Automated inline PR threads or sticky summary comments on `ubuntu-latest` (direct API keys) or self-hosted runners, plus zero-model CodeRabbit thread scoring.
- **[Pi Integration](https://secondlook.nisi.sh/guides/pi-integration/):** Use `/review` for a read-only review or `/high-five` to have [pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent) fix, test, and re-review local changes until 5/5 (up to five reviews).
- **[TypeScript Library](https://secondlook.nisi.sh/reference/library/):** `import { review } from '@nicknisi/secondlook'` as a host-free engine with zero CLI, git, or disk imports.

## Documentation

- [Quickstart](https://secondlook.nisi.sh/getting-started/quickstart/)
- [CLI & Interactive TUI](https://secondlook.nisi.sh/guides/cli-and-tui/)
- [Posting to Pull Requests](https://secondlook.nisi.sh/guides/posting-to-prs/)
- [Pi Integration](https://secondlook.nisi.sh/guides/pi-integration/)
- [GitHub Action](https://secondlook.nisi.sh/guides/github-action/)
- [CodeRabbit Thread Scoring](https://secondlook.nisi.sh/guides/coderabbit-threads/)
- [How a Review Runs](https://secondlook.nisi.sh/concepts/how-it-works/)
- [Scoring & Impact](https://secondlook.nisi.sh/concepts/scoring-and-impact/)
- [Repository Rules & Compatibility](https://secondlook.nisi.sh/concepts/repository-rules/)
- [Incremental Re-review](https://secondlook.nisi.sh/concepts/incremental-rereview/)
- [Security Model](https://secondlook.nisi.sh/concepts/security/)
- [CLI Flags & Exit Codes](https://secondlook.nisi.sh/reference/cli/)
- [TypeScript Library Reference](https://secondlook.nisi.sh/reference/library/)

## License

MIT
