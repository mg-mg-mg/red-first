#!/usr/bin/env bash
# Commit durable state and public evidence (state/, runs/) back to the control repo.
# Called by the CLI at side-effect boundaries inside GitHub Actions (RED_FIRST_PERSIST=1)
# and once at the end of every tick. Never commits anything outside state/ and runs/.
set -euo pipefail

git add state runs

if git diff --cached --quiet; then
  exit 0
fi

git -c user.name="red-first-bot" -c user.email="github-actions[bot]@users.noreply.github.com" \
  commit -q -m "state: shift evidence $(date -u +%Y-%m-%dT%H:%M:%SZ)"

for attempt in 1 2 3; do
  if git push -q origin HEAD:main; then
    exit 0
  fi
  git fetch -q origin main
  if ! git rebase -q origin/main; then
    git rebase --abort || true
    echo "persist: rebase conflict, leaving state to the next tick" >&2
    exit 1
  fi
done

echo "persist: push failed after 3 attempts" >&2
exit 1
