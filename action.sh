#!/usr/bin/env bash
# Review the pushed head in a separate worktree, then publish with the workflow token.
set -euo pipefail

: "${PR:?no pull request number: this action runs on pull_request events, or takes one as the pr input}"

state="${STATE_DIR:-$HOME/.cache/secondlook}/$GITHUB_REPOSITORY"
body="$(mktemp)"
checkout=''
scratch=''
install_dir=''
trap '
  rm -f "$body"
  if [ -n "$install_dir" ]; then rm -rf -- "$install_dir"; fi
  if [ -n "$checkout" ]; then
    git -C "$workspace" worktree remove --force "$checkout" || true
  fi
  if [ -n "$scratch" ]; then
    rm -f -- "$scratch/pr-$PR.json"
    rmdir -- "$scratch" || true
  fi
' EXIT

# Both review and token-bearing inline posting run from the PR worktree.
# Accept only a trusted executable or Node with one absolute script, not arbitrary argv.
resolve_override() {
  local executable script
  [[ "$COMMAND" != *$'\n'* && "$COMMAND" != *$'\r'* ]] || return 1
  read -r executable script <<< "$COMMAND"
  case "$executable" in
    node|secondlook) executable=$(type -P "$executable") || return 1 ;;
  esac
  [[ "$executable" = /* && -f "$executable" && -x "$executable" ]] || return 1
  launcher=("$executable")
  case "${executable##*/}" in
    npm|npx|pnpm|pnpx|yarn|yarnpkg|corepack|bun|bunx) return 1 ;;
    node)
      [[ "$script" = /* && "$script" != *[[:space:]]* && -f "$script" ]] || return 1
      launcher+=("$script")
      ;;
    *) [ -z "$script" ] || return 1 ;;
  esac
}

# Never ask npm to resolve a package in the checkout (including during token-bearing posts).
resolve_command() {
  # Also isolate the previous default when a workflow supplied it explicitly.
  if [ -n "${COMMAND:-}" ] && [ "$COMMAND" != 'npx --yes @nicknisi/secondlook@latest' ]; then
    if ! resolve_override; then
      echo 'Unsafe or missing command. Leave it empty, use a trusted absolute executable, or use node /absolute/path/to/bin.js (no package managers or extra arguments).' >&2
      exit 2
    fi
    return
  fi
  install_dir=$(mktemp -d "${RUNNER_TEMP:-/tmp}/secondlook.XXXXXXXX") || exit 2
  (
    cd "$install_dir" && env -i PATH="$PATH" HOME="$PWD" npm install --prefix "$PWD" \
      --ignore-scripts --no-audit --no-fund --no-package-lock @nicknisi/secondlook@latest
  ) || exit 2
  launcher=("$install_dir/node_modules/.bin/secondlook")
  [ -x "${launcher[0]}" ] || { echo 'Missing installed secondlook executable.' >&2; exit 2; }
}

# A full pin needs no checkout in CodeRabbit mode. Named pins are always local refs.
resolve_base() {
  if [ -n "${BASE:-}" ] && ! [[ "$BASE" =~ ^[0-9a-f]{40}$ ]]; then
    BASE=$(git rev-parse --verify --end-of-options "$BASE^{commit}") || exit 2
  fi
}

# A base branch can advance even when the PR head and merge base stay the same.
check_target() {
  local refs
  refs=$(gh pr view "$PR" -R "$GITHUB_REPOSITORY" --json headRefOid,baseRefOid) || exit 2
  if [ -z "${PR_HEAD:-}" ]; then
    PR_HEAD=$(jq -er '.headRefOid' <<< "$refs") || exit 2
  fi
  # Pin the live tip once per run, never again at publish time.
  if [ "${SOURCE:-review}" = review ] && [ -z "${BASE:-}" ]; then
    BASE=$(jq -er '.baseRefOid | select(test("^[0-9a-f]{40}$"))' <<< "$refs") || exit 2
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
    if [ -z "${BASE:-}${EVENT_BASE:-}" ]; then
      echo 'No base to compare against; supply base outside a pull request event.' >&2
      exit 2
    fi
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
    resolve_base
    check_target
    if ! git cat-file -e "$BASE^{commit}" 2>/dev/null; then
      # Fetch only the validated object, without updating branches or following submodules.
      if ! git remote get-url origin >/dev/null ||
        ! GIT_TERMINAL_PROMPT=0 git -c "credential.${GITHUB_SERVER_URL:-https://github.com}.helper=!gh auth git-credential" \
        fetch --no-tags --no-recurse-submodules --no-write-fetch-head origin "$BASE" ||
        ! git cat-file -e "$BASE^{commit}"; then
        echo "Cannot load PR base $BASE from origin; check contents: read and fetch full history." >&2
        exit 2
      fi
    fi
    resolve_command
    mkdir -p "$state"
    state=$(cd "$state" && pwd)
    # Snapshot the cache on its own filesystem. Never reuse another run's worktree or mutable result.
    workspace=$PWD
    scratch=$(mktemp -d "$state/.pr-$PR.XXXXXXXX") || exit 2
    cache="$state/pr-$PR.json"
    result="$scratch/pr-$PR.json"
    if [ -f "$cache" ]; then cp "$cache" "$result"; fi
    git worktree add --quiet --detach "$scratch/checkout" "$PR_HEAD" || exit 2
    checkout="$scratch/checkout"
    cd "$checkout"
    args=(--base "$BASE" --state "$result" --comment)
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
    # Only a configured context is passed as one: changing `--context` starts the review over, editing a description must not.
    # `--context=...` keeps one starting with `-` from looking like another option to parseArgs.
    [ -z "${CONTEXT:-}" ] || args+=("--context=$context")
    # The review reads files a pull request can change. Only publishing needs the workflow token.
    env -u GH_TOKEN -u GITHUB_TOKEN SECONDLOOK_ACTION_PR="$GITHUB_REPOSITORY#$PR" SECONDLOOK_ACTION_CONTEXT="$context" "${launcher[@]}" "${args[@]}" >> "$body" || status=$?
    [ "$status" -le 1 ] || exit "$status"
    # Exit 1 can also mean the launcher failed. Never post a previous run's state in that case.
    if ! score=$(jq -er --arg head "$PR_HEAD" --argjson min "${MIN_SCORE:-0}" --argjson status "$status" \
      'select(.head == $head and ((.score < $min) == ($status == 1))) | .score' "$result") ||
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
    resolve_base
    resolve_command
    "${launcher[@]}" "${args[@]}" >> "$body" || status=$?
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
  "${launcher[@]}" post inline --state "$result" --base "$BASE" --pr "$GITHUB_REPOSITORY#$PR"
  mv -f "$result" "$cache"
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
# Atomic replacement only after successful publication, including low scores.
if [ -n "$scratch" ]; then mv -f "$result" "$cache"; fi
exit "$status"
