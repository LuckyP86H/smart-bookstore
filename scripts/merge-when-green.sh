#!/usr/bin/env bash
# Merge a PR only when every check on its current head has passed (plan §16.5).
# Usage: scripts/merge-when-green.sh <pr-number> <reviewed-head-sha>
#
# The Cloudflare "Workers Builds" check registers late, so `gh pr checks
# --watch` can return before it exists. This refuses unless the checks listed
# in REQUIRED are present and every check is in the pass or skipping bucket.
# It never uses `--auto`. The merge itself pins the reviewed head.
set -euo pipefail
pr="${1:?pr number}"; sha="${2:?reviewed head sha}"
REQUIRED=("CI Success" "Workers Builds: smart-bookstore")

head=$(gh pr view "$pr" --json headRefOid -q .headRefOid)
[[ "$head" == "$sha"* ]] || { echo "head is $head, not the reviewed $sha" >&2; exit 1; }

checks=$(gh pr checks "$pr" --json name,bucket 2>/dev/null || true)
for name in "${REQUIRED[@]}"; do
  jq -e --arg n "$name" 'any(.[]; .name == $n)' <<<"$checks" >/dev/null \
    || { echo "check not reported yet: $name" >&2; exit 1; }
done
bad=$(jq -r '.[] | select(.bucket != "pass" and .bucket != "skipping")
             | "\(.name)=\(.bucket)"' <<<"$checks")
[[ -z "$bad" ]] || { echo "not green: $bad" >&2; exit 1; }

gh pr merge "$pr" --merge --match-head-commit "$head"
