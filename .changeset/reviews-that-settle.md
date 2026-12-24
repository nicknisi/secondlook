---
'@nicknisi/secondlook': minor
---

Scores now match Greptile's far more often, and reviewing again after a fix checks the fix instead of searching the whole change again.

- **A lead reviewer decides what counts.** It checks every report against the code, twice, and decides what holds the merge, what is only worth a comment, and what to leave out. On 30 pull requests it was not tuned on, the first review gives the same score as Greptile on 19 and is within a point on 29. 0.12.0 managed 7 and 12, with 150 blockers to Greptile's 18. The cutoffs depend on the model: see [what makes a blocker](https://secondlook.nisi.sh/concepts/scoring-and-impact/).
- **Earlier findings are checked by name.** The report says what fixed each one, or that it remains. Before, a finding only stayed if a reviewer happened to report it again.
- **Only lines edited since the last review can add findings to the score.** Anything else a reviewer notices in code it already covered is set aside, unless it is a P0 the second look confirms or could not check.
- **The saved review survives more.** A rebase, a force-push, a moved base branch or an edited pull request description used to discard it and start over. Now the changed lines themselves are compared. In the GitHub Action, only a `context` you set yourself starts over.
- **The score follows Greptile's table.** Each P1 after the first takes off a point: one is 4/5, two 3/5, three 2/5, four 1/5. Any P2 is 4/5, and a P0 counts as two P1s. Before, two P1s were already 2/5 and nothing moved until only one was left.
- **`/high-five` checks its last fix** on each round instead of starting over.

**Check your `min-score`.** One P1 is now 4/5, so `min-score: 4` lets it through. Use `min-score: 5` to stop on any finding.

The first review after upgrading is a full one, because older saved reviews don't record which lines they read. For library users, `Result.files` entries have `lines` in place of `hash`, and `Result.setup` is new. Return `model` from `Host.run`, so the second look knows whose scale it is reading.
