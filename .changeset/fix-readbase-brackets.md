---
'@nicknisi/secondlook': patch
---

Fix base rule lookups failing on paths containing brackets (such as Next.js `[id]` dynamic routes) by reading base blobs with `git cat-file blob` instead of `git show`.
