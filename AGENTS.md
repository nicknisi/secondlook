# secondlook: agent instructions

A local code review with a 1 to 5 score. One engine, run as a command line (`secondlook`), a GitHub Action (`action.yml`), or `/review` in pi (`src/pi.ts`).

## Layout

- `src/rules.ts` reads what a repository already says about itself: `AGENTS.md`, `CLAUDE.md`, `REVIEW.md`, `.greptile/`, `.coderabbit.yaml`.
- `src/core.ts` is the public API. `review(input, host)` does no I/O: the caller passes a `Host` that runs model sessions and reads files at the base commit.
- `src/cli.ts` is the host for the command line. It takes the diff from git and runs each session as a `pi -p` process. `src/pi.ts` and `action.sh` both go through it.
- Tests sit beside the code as `*.test.ts`.

## Rules

- **The engine imports nothing from a host.** Engine files import their own files, node, and the `yaml` parser. `src/boundary.test.ts` checks it. Do not widen it to make a change easier.
- **Rules and guidance are read from the base commit**, never from the working tree, so a change can't edit what it is reviewed against.
- **Text a model wrote is untrusted.** `src/format.ts` escapes it before it goes into a pull request comment.
- **A bug fix comes with a test that fails without it.**
- Conventional commits (`feat:`, `fix:`, `docs:`, `chore:`). PR titles too: CI checks them.
- Add a changeset (`pnpm changeset`) for any user-facing change.

## Checks

```bash
pnpm install
pnpm format        # oxfmt (format:check to verify)
pnpm lint          # oxlint
pnpm typecheck     # tsgo
pnpm build
pnpm test          # vitest
```

A review that calls a real model costs money. Unit tests never do: they use a fake host.
