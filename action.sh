#!/usr/bin/env bash
# Review the pushed head in a separate worktree, then publish with the workflow token.
set -euo pipefail

: "${PR:?no pull request number: this action runs on pull_request events, or takes one as the pr input}"

state="${STATE_DIR:-$HOME/.cache/secondlook}/$GITHUB_REPOSITORY"
body="$(mktemp)"
checkout=''
trap '
  rm -f "$body"
  if [ -n "$checkout" ]; then
    git -C "$workspace" worktree remove --force "$checkout" || true
  fi
' EXIT

# A base branch can advance even when the PR head and merge base stay the same.
check_target() {
  local refs
  refs=$(gh pr view "$PR" -R "$GITHUB_REPOSITORY" --json headRefOid,baseRefOid) || exit 2
  if [ -z "${PR_HEAD:-}" ]; then
    PR_HEAD=$(jq -er '.headRefOid' <<< "$refs") || exit 2
  fi
  if ! [[ "$PR_HEAD" =~ ^[0-9a-f]{40}$ ]] || ! jq -e --arg head "$PR_HEAD" --arg base "${BASE:-}" \
    '.headRefOid == $head and ($base == "" or .baseRefOid == $base)' <<< "$refs" > /dev/null; then
    echo 'Pull request head or base changed; refusing to post a stale review.' >&2
    exit 2
  fi
}

# Marks the comment as this action's, so the next run updates it instead of adding another.
marker='<!-- secondlook -->'

post="${POST:-summary}"
case "$post" in
  summary|inline) ;;
  *)
    echo "post must be summary or inline, not \"$post\"" >&2
    exit 2
    ;;
esac

echo "$marker" > "$body"
status=0
case "${SOURCE:-review}" in
  review)
    : "${BASE:?no base to compare against}"
    case "${NO_TOOLS:-false}" in
      true)
        # Auto or saved reviewer routes could select Codex, which cannot disable tools.
        case "${BACKEND:-}" in
          pi|claude|anthropic|openai) ;;
          *) echo "no-tools requires an explicit pi, claude, anthropic, or openai backend" >&2; exit 2 ;;
        esac
        state="$state/no-tools"
        ;;
      false) ;;
      *) echo "no-tools must be true or false" >&2; exit 2 ;;
    esac
    [[ "$PR" =~ ^[1-9][0-9]*$ ]] || exit 2
    BASE=$(git rev-parse --verify --end-of-options "$BASE^{commit}") || exit 2
    check_target
    mkdir -p "$state"
    state=$(cd "$state" && pwd)
    # A stable path keeps the CLI cache usable. Never reset or clean the caller's checkout.
    workspace=$PWD
    git worktree add --quiet --detach "$state/pr-$PR.checkout" "$PR_HEAD" || exit 2
    checkout="$state/pr-$PR.checkout"
    cd "$checkout"
    args=(--base "$BASE" --state "$state/pr-$PR.json" --comment)
    [ "${NO_TOOLS:-false}" != true ] || args+=(--no-tools)
    [ -z "${BACKEND:-}" ] || args+=(--backend "$BACKEND")
    [ -z "${MODEL:-}" ] || args+=(--model "$MODEL")
    [ -z "${THINKING:-}" ] || args+=(--thinking "$THINKING")
    [ "${QUICK:-false}" != true ] || args+=(--quick)
    [ -z "${TYPES:-}" ] || args+=(--types "$TYPES")
    [ -z "${MIN_SCORE:-}" ] || args+=(--min-score "$MIN_SCORE")
    [ -z "${IMPACT:-}" ] || args+=(--impact "$IMPACT")
    context="${CONTEXT:-}"
    if [ -z "$context" ]; then
      if [ -n "${PR_TITLE:-}" ] && [ -n "${PR_BODY:-}" ]; then
        context="${PR_TITLE}"$'\n\n'"${PR_BODY}"
      else
        context="${PR_TITLE:-}${PR_BODY:-}"
      fi
    fi
    # `--context=...` keeps a title or body starting with `-` from looking like another option to parseArgs.
    [ -z "$context" ] || args+=("--context=$context")
    # COMMAND is split on spaces on purpose: it is a command line written in the workflow file.
    # It runs without the workflow token: the review reads files a pull request can change, and what it writes is posted below.
    # shellcheck disable=SC2086
    env -u GH_TOKEN -u GITHUB_TOKEN SECONDLOOK_ACTION_PR="$GITHUB_REPOSITORY#$PR" $COMMAND "${args[@]}" >> "$body" || status=$?
    [ "$status" -le 1 ] || exit "$status"
    # Exit 1 can also mean the launcher failed. Never post a previous run's state in that case.
    if ! score=$(jq -er --arg head "$PR_HEAD" --argjson min "${MIN_SCORE:-0}" --argjson status "$status" \
      'select(.head == $head and ((.score < $min) == ($status == 1))) | .score' "$state/pr-$PR.json") ||
       ! grep -Fxq "## Confidence Score: $score/5" "$body"; then
      echo 'Review did not produce a matching result.' >&2
      exit 2
    fi
    ;;
  coderabbit)
    if [ "$post" = "inline" ]; then
      echo "post=inline is supported only when source is review" >&2
      exit 2
    fi
    # No model runs here and no file of the pull request is read: it asks GitHub for the review threads, which takes the token.
    args=(threads --pr "$PR" --comment)
    [ -z "${MIN_SCORE:-}" ] || args+=(--min-score "$MIN_SCORE")
    # shellcheck disable=SC2086
    $COMMAND "${args[@]}" >> "$body" || status=$?
    ;;
  *)
    echo "source must be review or coderabbit, not \"$SOURCE\"" >&2
    exit 2
    ;;
esac
# 1 means the score is under min-score, which still gets posted. Anything higher means the review did not run.
[ "$status" -le 1 ] || exit "$status"

if [ "$post" = "inline" ]; then
  check_target
  # Zero model calls here: posts deduplicated inline hunk comments from the saved Result JSON using the workflow token.
  # shellcheck disable=SC2086
  $COMMAND post inline --state "$state/pr-$PR.json" --base "$BASE" --pr "$GITHUB_REPOSITORY#$PR"
  exit "$status"
fi

comments="repos/$GITHUB_REPOSITORY/issues/$PR/comments"
# Only a comment the workflow token wrote: anyone can post one that starts with the marker.
mine=".[] | select(.user.login == \"github-actions[bot]\" and (.body | startswith(\"$marker\"))) | .id"
id="$(gh api "$comments" --paginate --jq "$mine" | tail -n 1)"
check_target
if [ "${SOURCE:-review}" = coderabbit ] && ! grep -Fxq "<sub>Last reviewed commit: $PR_HEAD</sub>" "$body"; then
  echo 'No matching CodeRabbit result for the latest PR head.' >&2
  exit 2
fi
if [ -n "$id" ]; then
  gh api -X PATCH "repos/$GITHUB_REPOSITORY/issues/comments/$id" -F body=@"$body" > /dev/null
else
  gh api -X POST "$comments" -F body=@"$body" > /dev/null
fi
exit "$status"
