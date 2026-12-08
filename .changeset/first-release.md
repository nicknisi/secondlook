---
'secondlook': minor
---

First release. A local code review with a 1 to 5 score: `secondlook` on the command line, a GitHub Action for a self-hosted runner, `/review` in pi, and `review(input, host)` as a library. It reviews a branch through read-only model sessions, gives every blocking finding a second look before it counts, reads a repository's `.greptile/` rules, and reviews only what moved when given the last result.
