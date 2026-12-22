# First-pass benchmark

These are regression cases, not a blind measure of recall on other projects. The targets are two immutable PR #28 commits with a common base and description. The `pr28` list comes from bugs reported in an earlier run, so that run has a selection advantage. `followup` covers failures confirmed on a later revision. Controls describe behavior already protected on each revision. Neither the target list nor the grades are passed to the reviewer.

From the repository root, with the commits available locally:

```sh
pnpm bench:review pr28                          # list defects and controls, free
pnpm bench:review followup                      # second snapshot, free
pnpm bench:review pr28 /path/to/result.json     # inspect an existing report, free
pnpm build && pnpm bench:review pr28 --live     # one paid review, never posts
```

`--live` checks out the exact head in a disposable local clone. It invokes the built CLI with the fixed base and context, your current reviewer settings, `--fresh --no-preferences --json` and a separate state directory. Keep the printed result file private. If the PR commits aren't present, fetch the PR history before running; a shallow checkout or a squash commit alone may not contain them. Do not change the target to the current branch to get around missing history.

## Grade by behavior, not wording

Read the full evidence and compare it to the code and tests. Create a separate JSON object keyed by **each finding's full ID in that run**. Use a defect key for a match, a control key for a warning contradicting that control, the JSON boolean `false` for another verified false alarm (the string `"false"` also works), and `"other"` for an unclassified finding. To count repeated out-of-set concerns, give them the same `other:short-name` label. Don't reuse an earlier run's grades: different bugs can occupy the same code anchor.

```json
{ "0123456789ab": "actor", "123456789abc": "other", "abcdef123456": "page", "abcdef123457": false }
```

```sh
pnpm bench:review pr28 /path/to/result.json /path/to/grades.json
```

The grader counts each known defect once. It reports misses, repeats, other concerns, confirmed false alarms and false blockers, time, tokens, and reported cost. It rejects mismatched snapshots, partial coverage, sweeps and cache hits. A zero false-alarm count does not certify unclassified findings. Hold the model lineup, tools, context, base and head fixed across comparisons. Record `sessions` from each run; compare more than one sample before claiming a consistent improvement. A higher confidence score isn't the success criterion.

The offline test suite never calls a paid provider. `src/cli.test.ts`, `src/pi.test.ts`, `src/workflows.test.ts`, `src/action.test.ts` and `src/review.test.ts` contain the executable checks behind these labels, including the index race, missing manifest, stale base, identity and duplicate-chain cases.
