---
'@nicknisi/secondlook': minor
---

Load `REVIEW.md` from the base commit alongside `AGENTS.md` and `CLAUDE.md` (with the same 20k guide budget), and cap non-blocking `P2`/nit findings at 5 by default (`Input.maxP2`, prioritizing logic `P2`s ahead of syntax/style notes and surfacing overflow under `dropped` with `CAPPED`).
