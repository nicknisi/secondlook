---
'@nicknisi/secondlook': minor
---

Upgrade the Pi extension (`src/pi.ts`) with an animated tracking-eyes working widget above the editor for both `/review` and the `secondlook` tool (leaving Pi's global working spinner untouched), branded expandable message and tool renderers, real Escape cancellation via `AbortSignal`, `/review` subcommand passthrough (`status`, `post`, `review`, `threads`) with argument autocomplete, a `fresh` parameter on the `secondlook` tool, and clean `session_shutdown` timer teardown.
