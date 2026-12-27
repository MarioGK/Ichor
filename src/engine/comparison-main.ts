import { gitRead } from "../git.ts"
import type { Joined } from "../together.ts"
import type { Project, Task } from "../types.ts"
import type { Kept } from "./kept.ts"
import { recoverRelease } from "./release-inclusion.ts"

const sha = (s?: string): s is string => !!s && /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(s)

// A repair can have a fresh head even though the original builders are already on main.
const INCLUDED = `
# A saved builder range can span several fast-forwarded commits.
while read -r b c; do
  [ -n "$b" ] || continue
  git merge-base --is-ancestor "$b" "$c" 2>/dev/null || continue
  start=$(git rev-list --first-parent --reverse "$b..$c" | head -1)
  if [ -n "$start" ] && [ "$(git rev-parse "$start^1")" = "$b" ]; then
    WORK="$WORK $start"
  fi
done <<< "$RANGES"
# A discarded review tip can be absent from the clone. Only tolerate it
# when another commit proves inclusion and main's history is complete.
missing=no
included=no
for c in $WORK; do
  if ! git cat-file -e "$c^{commit}" 2>/dev/null; then missing=yes
  elif git merge-base --is-ancestor "$c" "$OLD"; then
    echo "@included $c"
    included=yes
  elif [ "$?" != 1 ]; then exit 2
  fi
done
if [ "$missing" = yes ]; then
  [ "$included" = yes ]
  [ "$(git rev-parse --is-shallow-repository)" = false ]
  git rev-list --count "$OLD" >/dev/null
fi`

// Find the first commit along main containing ANY original part. The first parent
// of a grouped merge is the old main, even when the quest entered via a side parent.
const BEFORE = `
git merge-base --is-ancestor "$OLD" "$HEAD_SHA"
for c in $WORK; do git merge-base --is-ancestor "$c" "$OLD"; done
for b in $SAVED; do
  git rev-list --first-parent "$OLD" | grep -Fx "$b" >/dev/null || continue
  for c in $WORK; do
    if git merge-base --is-ancestor "$c" "$b"; then continue 2
    elif [ "$?" != 1 ]; then exit 2
    fi
  done
  echo "@base $b"
  exit 0
done
first=$(
  {
    for c in $WORK; do
      echo "$c"
      git rev-list --ancestry-path "$c..$OLD"
    done
    echo MAIN
    git rev-list --first-parent "$OLD"
  } | awk '/^MAIN$/ { main=1; next } !main { seen[$1]=1; next } $1 in seen { first=$1 } END { print first }'
)
[ -n "$first" ]
parent=$(git rev-parse --verify "$first^1")
for c in $WORK; do
  if git merge-base --is-ancestor "$c" "$parent"; then exit 2
  elif [ "$?" != 1 ]; then exit 2
  fi
done
echo "@base $parent"`

/** Undefined keeps the ordinary main. Empty explicitly blocks fallback to a contaminated main. */
export async function comparisonMain(p: Project, q: Kept, tasks: Task[], j: Joined): Promise<string | undefined> {
  const original = tasks.filter(t => t.state === "done" && t.role !== "repair" && t.role !== "scout")
  const required = [q.commit, ...original.map(t => t.commit)].filter(sha)
  const work = [...new Set([q.tip, q.passed, ...required].filter(sha))]
  if (!sha(j.main) || !sha(j.head) || !work.length) return ""
  const ranges = original.flatMap(t => sha(t.base) && sha(t.commit) ? [`${t.base} ${t.commit}`] : [])
  const check = await gitRead(p, INCLUDED, {
    OLD: j.main, WORK: work.join(" "), RANGES: ranges.join("\n"),
  }, { need: [j.main, ...required] })
  if (!check.ready || !check.ok) return ""
  const included = [...check.out.matchAll(/^@included (\w+)$/gm)].map(m => m[1]!)
  if (!included.length && !j.there.includes(q.n)) return undefined

  const release = await recoverRelease(p, q)
  if (release && sha(release.tip) && !included.includes(release.tip) && j.there.includes(q.n)) included.push(release.tip)
  if (!included.length) return ""
  const saved = [q.base, release?.base, ...original.filter(t => t.commit && included.includes(t.commit)).map(t => t.base)]
  const result = await gitRead(p, BEFORE, {
    OLD: j.main, HEAD_SHA: j.head, WORK: [...new Set(included)].join(" "), SAVED: saved.filter(sha).join(" "),
  }, { need: [j.main, j.head] })
  return result.ready && result.ok ? /^@base (\w+)$/m.exec(result.out)?.[1] ?? "" : ""
}
