<picture>
  <source media="(prefers-color-scheme: dark)" srcset="./assets/banner-dark.svg" />
  <source media="(prefers-color-scheme: light)" srcset="./assets/banner-light.svg" />
  <img alt="secondlook: code review that checks its own work" src="./assets/banner-light.svg" width="420" />
</picture>

A local code review that checks its own work. It reviews a branch or GitHub pull request through read-only model sessions, runs a second pass to verify every blocking finding against the actual code, and scores the change from 1 to 5. It reads what your repository already has (`AGENTS.md`, `CLAUDE.md`, `.greptile/`, `.coderabbit.yaml`) from the base commit, with no config folder of its own.

**Full documentation:** [secondlook.nisi.sh](https://secondlook.nisi.sh)

Four ways to run it, all on the same engine:

- **[CLI & Stateful TUI](https://secondlook.nisi.sh/guides/cli-and-tui/):** `secondlook` (or `sl`) with automatic `.git/secondlook/` state, two-pane keyboard TUI (triage, fix with `pi` or `$EDITOR`, incremental re-review, PR posting), and zero-model `status` / `fix` / `post` subcommands.
- **[Pi Integration](https://secondlook.nisi.sh/guides/pi-integration/):** `/review` and the typed `secondlook` tool inside [pi](https://www.npmjs.com/package/@earendil-works/pi-coding-agent).
- **[GitHub Action](https://secondlook.nisi.sh/guides/github-action/):** Automated sticky PR comments on self-hosted runners, or CodeRabbit thread scoring on `ubuntu-latest`.
- **[TypeScript Library](https://secondlook.nisi.sh/reference/library/):** `import { review } from '@nicknisi/secondlook'` as a host-free engine with zero `pi`, git, or disk imports.

## Install

```bash
npm install -g @nicknisi/secondlook     # standalone CLI (secondlook / sl)
mise use -g npm:@nicknisi/secondlook    # or via mise
pi install npm:@nicknisi/secondlook     # /review command + secondlook tool in pi
```

The CLI and Pi extension run review sessions through [`pi`](https://www.npmjs.com/package/@earendil-works/pi-coding-agent), and PR workflows use [`gh`](https://cli.github.com/). The library imports neither (enforced by `src/boundary.test.ts`).

## Quickstart

```bash
# Open the stateful TUI (resumes saved .git/secondlook/ review, or runs live)
sl

# Force an incremental (or --fresh) review of a branch or GitHub PR
sl review
sl 42
sl https://github.com/owner/repo/pull/42

# Check saved status, fix open findings, or post to GitHub without re-running the model
sl status
sl fix
sl post inline

# Score CodeRabbit's unresolved review threads with no model
sl threads --pr 42
```

## Documentation

- [Quickstart](https://secondlook.nisi.sh/getting-started/quickstart/)
- [CLI & Interactive TUI](https://secondlook.nisi.sh/guides/cli-and-tui/)
- [Posting to Pull Requests](https://secondlook.nisi.sh/guides/posting-to-prs/)
- [Pi Integration](https://secondlook.nisi.sh/guides/pi-integration/)
- [GitHub Action](https://secondlook.nisi.sh/guides/github-action/)
- [CodeRabbit Thread Scoring](https://secondlook.nisi.sh/guides/coderabbit-threads/)
- [How a Review Runs](https://secondlook.nisi.sh/concepts/how-it-works/)
- [Scoring & Impact](https://secondlook.nisi.sh/concepts/scoring-and-impact/)
- [Repository Rules](https://secondlook.nisi.sh/concepts/repository-rules/)
- [Incremental Re-review](https://secondlook.nisi.sh/concepts/incremental-rereview/)
- [Security Model](https://secondlook.nisi.sh/concepts/security/)
- [CLI Flags & Exit Codes](https://secondlook.nisi.sh/reference/cli/)
- [TypeScript Library Reference](https://secondlook.nisi.sh/reference/library/)

## License

MIT
