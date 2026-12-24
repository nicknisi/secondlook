---
'@nicknisi/secondlook': patch
---

Register the `secondlook` Pi tool with `exposure: "deferred"` so it loads on demand via `tool_search`, and move parameter usage details onto its tool description to keep global system-prompt rules lean.
