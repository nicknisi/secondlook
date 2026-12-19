#!/usr/bin/env bash
# Runs secondlook on the checked-out pull request and keeps one comment with the result up to date.
set -euo pipefail

: "${PR:?no pull request number: this action runs on pull_request events, or takes one as the pr input}"

state="${STATE_DIR:-$HOME/.cache/secondlook}/$GITHUB_REPOSITORY"
body="$(mktemp)"
trap 'rm -f "$body"' EXIT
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
    mkdir -p "$state"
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
    env -u GH_TOKEN -u GITHUB_TOKEN $COMMAND "${args[@]}" >> "$body" || status=$?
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
  # Zero model calls here: posts deduplicated inline hunk comments from the saved Result JSON using the workflow token.
  # shellcheck disable=SC2086
  $COMMAND post inline --state "$state/pr-$PR.json" --base "$BASE" --pr "$GITHUB_REPOSITORY#$PR"
  exit "$status"
fi

comments="repos/$GITHUB_REPOSITORY/issues/$PR/comments"
# Only a comment the workflow token wrote: anyone can post one that starts with the marker.
mine=".[] | select(.user.login == \"github-actions[bot]\" and (.body | startswith(\"$marker\"))) | .id"
id="$(gh api "$comments" --paginate --jq "$mine" | tail -n 1)"
if [ -n "$id" ]; then
  gh api -X PATCH "repos/$GITHUB_REPOSITORY/issues/comments/$id" -F body=@"$body" > /dev/null
else
  gh api -X POST "$comments" -F body=@"$body" > /dev/null
fi
exit "$status"
