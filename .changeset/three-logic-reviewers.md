---
'@nicknisi/secondlook': minor
---

Run three independent logic reviewers per uncached batch by default to check correctness, edge cases, and integration in one review. This uses two additional model sessions per batch. Use `--quick` in the CLI or `/review`, or `quick: true` in the GitHub Action, Pi tool, or TypeScript API, to keep the previous single-reviewer cost. Both modes still verify blockers before scoring.
