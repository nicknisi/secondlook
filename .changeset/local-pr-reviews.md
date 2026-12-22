---
'@nicknisi/secondlook': minor
---

Run a local review by default with `sl`, browse PRs with `sl browse`, and check the target and account before posting. Review pushed PR heads in Actions, add scoped personal preference notes, and run bounded, test-checked local fixes with Pi's `/high-five`.

Use the integration reviewer to check for missed issues within a single review. Combine verified duplicates across batches, preserve distinct same-line blockers, and show severity changes even when the score stays the same. Keep personal notes private by default and recheck the confirmed posting account immediately before writing.

Reuse complete reviews on verified fast-forward pushes, recheck affected JS/TS callers, and break down Pi token usage. Use stable finding IDs instead of list numbers with `sl post inline --select` across CLI invocations. Protect approvals and edits from stale state, keep local dismissals when the PR base advances, check the exact tested files and branch before applying fixes, and refuse unsafe relative Action launchers.

**Breaking change for custom Action commands:** The Action no longer accepts arbitrary package launchers, relative scripts or extra arguments. Leave `command` empty for the isolated latest release or point it at a trusted absolute executable installed outside the checkout to pin a version.
