---
'@nicknisi/secondlook': minor
---

Reviewing again after a fix now checks the fix instead of searching the whole change again.

- **Earlier findings are checked by name.** The report says what fixed each one, or that it remains. Before, a finding only stayed if a reviewer happened to report it again.
- **Only lines edited since the last review can add findings to the score.** Anything else a reviewer notices in code it already covered is set aside, unless it is a confirmed P0.
- **The saved review survives more.** A rebase, a force-push, a moved base branch or an edited pull request description used to discard it and start over. Now the changed lines themselves are compared.
- **The score follows Greptile's table.** Each P1 after the first takes off a point: one is 4/5, two 3/5, three 2/5, four 1/5. Any P2 is 4/5. Before, two P1s were already 2/5 and nothing moved until only one was left.
- **Blockers are rated for likelihood and harm.** A minor problem, or a rare one that does no lasting damage, becomes a P2.
- **`/high-five` checks its last fix** on each round instead of starting over.

**Check your `min-score`.** One P1 is now 4/5, so `min-score: 4` lets it through. Use `min-score: 5` to stop on any finding.

The first review after upgrading is a full one, because older saved reviews don't record which lines they read. For library users, `Result.files` entries have `lines` in place of `hash`, and `Result.setup` is new.
