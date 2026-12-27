#!/usr/bin/env bash
# One-off historical proof. Keep current main as the independent Cathedral model baseline.
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"
# Q47's second merge already had lost-push recovery. Use the first merge's first parent.
merge=2f4e47d3d6e277752ab5cd79e82350c14ee877bdb918a0e3c1d36f42609cb615
before=fc0c3b936199572ab1dace34a92a87c79f468ae3fff6cf715721efbf235951dc
git merge-base --is-ancestor "$merge" HEAD
[[ $(git rev-parse "$merge^1") == "$before" ]]
git diff --quiet "$before" HEAD -- package.json bun.lock

old=$(mktemp -d)
trap 'rm -rf "$old"' EXIT
fixture=deploy/tests/reconcile-delivery.ts
git archive "$before" src package.json tsconfig.json | tar -x -C "$old"
mkdir -p "$old/deploy/tests"
cp "$fixture" "$old/$fixture"
ln -s "$PWD/node_modules" "$old/node_modules"

echo "Before $before"
status=0
(cd "$old" && bun "$fixture") >"$old/output" 2>&1 || status=$?
cat "$old/output"
echo "Before exit $status"
# Missing imports, setup errors and unrelated assertions cannot establish the regression.
[[ $status == 1 ]]
grep -Fxq 'Remote accepted the push, tracking state is stuck' "$old/output"
grep -Fq 'lost acknowledgement must not fail the release' "$old/output"

echo "After $(git rev-parse HEAD)"
bun "$fixture"
