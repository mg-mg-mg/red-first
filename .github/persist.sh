#!/usr/bin/env bash
# Commit durable state and public evidence (state/, runs/) back to the control repo.
# Called by the CLI at side-effect boundaries inside GitHub Actions (RED_FIRST_PERSIST=1)
# and once at the end of every tick. Never commits anything outside state/ and runs/.
set -euo pipefail

push_main() {
  local attempt
  for attempt in 1 2 3; do
    if git push -q origin HEAD:main; then
      return 0
    fi
    git fetch -q origin main
    # The runner has no committer identity; pass one to the rebase itself, as the commit below does.
    if ! git -c user.name="red-first-bot" -c user.email="github-actions[bot]@users.noreply.github.com" \
      rebase -q origin/main; then
      git rebase --abort || true
      return 1
    fi
  done
  return 1
}

git add state runs

if ! git diff --cached --quiet; then
  git -c user.name="red-first-bot" -c user.email="github-actions[bot]@users.noreply.github.com" \
    commit -q -m "state: shift evidence $(date -u +%Y-%m-%dT%H:%M:%SZ)"
fi

# Push when there is a new commit, and also when an earlier commit never reached origin
# (for example the previous push failed after the commit was created).
if [[ -n "$(git log --oneline origin/main..HEAD 2>/dev/null)" ]]; then
  if ! push_main; then
    echo "persist: push failed" >&2
    exit 1
  fi
fi

exit 0
