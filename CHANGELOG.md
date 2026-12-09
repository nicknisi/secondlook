# @nicknisi/secondlook

## 0.1.0

### Minor Changes

- bfa3581: First release. A local code review with a 1 to 5 score: `secondlook` on the command line, a GitHub Action for a self-hosted runner, `/review` in pi, and `review(input, host)` as a library. It reviews a branch through read-only model sessions, gives every blocking finding a second look before it counts, lists syntax and style notes apart from the bugs that set the score, reads the rules a repository already has (`AGENTS.md`, `CLAUDE.md`, `.greptile/`, `.coderabbit.yaml`), reviews only what moved when given the last result, and can report an impact level (how much is at stake if the change is wrong) beside the score. `secondlook threads` scores a pull request from the review threads CodeRabbit has open on it, with no model.
