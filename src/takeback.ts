/** Takes a quest back from main with a new commit (never force) and brings its work back onto the quest branch. */
import { undoRange } from "./shapes.ts"
import { git } from "./git.ts"
import type { Project } from "./types.ts"

export type TakeBackInput = {
  from?: string
  commit: string
  n: number
  title: string
}

export type TakeBackResult =
  | { back: string }
  | { why: "waits" | "unknown" | "empty" | "conflict" | "failed"; err?: string }

export type BringBackInput = {
  branch: string
  back: string
  n: number
  title: string
}

export type BringBackResult =
  | { head: string; files: string[] }
  | { why: "waits" | "unknown" | "failed"; err?: string }

const cleanTitle = (title: string) => title.replace(/\s+/g, " ").trim().slice(0, 120)

const TAKE_BACK = `git merge --abort 2>/dev/null || true
git rebase --abort 2>/dev/null || true
git cherry-pick --abort 2>/dev/null || true
git revert --abort 2>/dev/null || true
git clean -fdq 2>/dev/null || true

case "$FROM" in ""|-*) echo "@unknown"; exit 0 ;; esac
case "$COMMIT" in ""|-*) echo "@unknown"; exit 0 ;; esac

git cat-file -e "$FROM^{commit}" 2>/dev/null || git fetch -q origin "$FROM" 2>/dev/null || true
git cat-file -e "$COMMIT^{commit}" 2>/dev/null || git fetch -q origin "$COMMIT" 2>/dev/null || true
from_sha=$(git rev-parse -q --verify "$FROM^{commit}" 2>/dev/null || true)
commit_sha=$(git rev-parse -q --verify "$COMMIT^{commit}" 2>/dev/null || true)
if [ -z "$from_sha" ] || [ -z "$commit_sha" ] || [ "$from_sha" = "$commit_sha" ]; then
  echo "@unknown"
  exit 0
fi
if ! git merge-base --is-ancestor "$from_sha" "$commit_sha" 2>/dev/null; then
  echo "@unknown"
  exit 0
fi
if ! git rev-parse -q --verify "refs/remotes/origin/$MAIN" >/dev/null 2>&1; then
  echo "Remote branch origin/$MAIN was not found." >&2
  echo "@failed"
  exit 0
fi

patch=""
cleanup() { if [ -n "$patch" ]; then rm -f "$patch"; fi; }
trap cleanup EXIT

for attempt in 1 2 3 4 5; do
  existing=$(git log -E --grep="^Ichor-Takes-Back: $commit_sha$" --format=%H -n 1 "$from_sha..origin/$MAIN" 2>/dev/null || true)
  if [ -n "$existing" ]; then
    echo "@back $existing"
    exit 0
  fi
  git checkout -q --detach "origin/$MAIN"
  git reset -q --hard "origin/$MAIN"
  git clean -fdq
  patch=$(mktemp)
  ${undoRange("commit_sha")}
  git diff --binary "$patch_from" "$patch_tip" > "$patch"
  if [ ! -s "$patch" ]; then
    rm -f "$patch"; patch=""
    echo "@empty"
    exit 0
  fi
  if ! git apply -R --index --3way "$patch" >/dev/null 2>&1 || [ -n "$(git ls-files -u)" ]; then
    rm -f "$patch"; patch=""
    git reset -q --hard "origin/$MAIN" 2>/dev/null || true
    git clean -fdq 2>/dev/null || true
    echo "@conflict"
    exit 0
  fi
  rm -f "$patch"; patch=""
  if git diff --cached --quiet; then
    git reset -q --hard "origin/$MAIN" 2>/dev/null || true
    git clean -fdq 2>/dev/null || true
    echo "@empty"
    exit 0
  fi
  msg="Take back quest $N"
  if [ -n "$TITLE" ]; then msg="$msg: $TITLE"; fi
  git commit -q -m "$msg" -m "Ichor-Takes-Back: $commit_sha"
  back=$(git rev-parse HEAD)
  if push_err=$(git push -q origin "$back:refs/heads/$MAIN" 2>&1); then
    echo "@back $back"
    exit 0
  fi
  old_main=$(git rev-parse "origin/$MAIN")
  git fetch -q --prune origin
  new_main=$(git rev-parse -q --verify "refs/remotes/origin/$MAIN" 2>/dev/null || true)
  if [ "$old_main" = "$new_main" ]; then
    git reset -q --hard "origin/$MAIN" 2>/dev/null || true
    git clean -fdq 2>/dev/null || true
    printf '%s\\n' "$push_err" >&2
    echo "@failed"
    exit 0
  fi
done
existing=$(git log -E --grep="^Ichor-Takes-Back: $commit_sha$" --format=%H -n 1 "$from_sha..origin/$MAIN" 2>/dev/null || true)
git reset -q --hard "origin/$MAIN" 2>/dev/null || true
git clean -fdq 2>/dev/null || true
if [ -n "$existing" ]; then
  echo "@back $existing"
  exit 0
fi
echo "Could not push takeback after 5 attempts because $MAIN kept moving." >&2
echo "@failed"
`

const BRING_BACK = `git merge --abort 2>/dev/null || true
git rebase --abort 2>/dev/null || true
git cherry-pick --abort 2>/dev/null || true
git revert --abort 2>/dev/null || true
git clean -fdq 2>/dev/null || true

case "$BACK" in ""|-*) echo "@unknown"; exit 0 ;; esac
git check-ref-format "refs/heads/$BRANCH" >/dev/null 2>&1 || { echo "@unknown"; exit 0; }

git cat-file -e "$BACK^{commit}" 2>/dev/null || git fetch -q origin "$BACK" 2>/dev/null || true
back_sha=$(git rev-parse -q --verify "$BACK^{commit}" 2>/dev/null || true)
if [ -z "$back_sha" ]; then
  echo "@unknown"
  exit 0
fi

emit_files() {
  target="$1"
  if git rev-parse -q --verify "refs/remotes/origin/$MAIN" >/dev/null 2>&1; then
    git -c core.quotepath=false diff --name-only "origin/$MAIN...$target" 2>/dev/null | sed 's/^/@file /' || true
  else
    git -c core.quotepath=false diff --name-only "$back_sha..$target" 2>/dev/null | sed 's/^/@file /' || true
  fi
}

branch_head=$(git rev-parse -q --verify "refs/remotes/origin/$BRANCH" 2>/dev/null || true)
if [ -n "$branch_head" ]; then
  already=$(git log -E --grep="^Ichor-Brings-Back: $back_sha$" --format=%H -n 1 "$back_sha..$branch_head" 2>/dev/null || true)
  if [ -n "$already" ]; then
    emit_files "$branch_head"
    echo "@head $branch_head"
    exit 0
  fi
  if ! git merge-base --is-ancestor "$branch_head" "$back_sha" 2>/dev/null; then
    echo "Branch $BRANCH holds commits that $back_sha does not." >&2
    echo "@failed"
    exit 0
  fi
fi

git checkout -q --detach "$back_sha"
git reset -q --hard "$back_sha"
git clean -fdq
if ! git revert --no-commit "$back_sha" >/dev/null 2>&1; then
  git revert --abort 2>/dev/null || true
  git reset -q --hard "$back_sha" 2>/dev/null || true
  git clean -fdq 2>/dev/null || true
  echo "Could not revert takeback commit $back_sha." >&2
  echo "@failed"
  exit 0
fi
if git diff --cached --quiet; then
  git revert --abort 2>/dev/null || true
  git reset -q --hard "$back_sha" 2>/dev/null || true
  git clean -fdq 2>/dev/null || true
  echo "Reverting $back_sha produced no changes." >&2
  echo "@failed"
  exit 0
fi
msg="Bring back quest $N"
if [ -n "$TITLE" ]; then msg="$msg: $TITLE"; fi
git commit -q -m "$msg" -m "Ichor-Brings-Back: $back_sha"
head=$(git rev-parse HEAD)
if push_err=$(git push -q origin "$head:refs/heads/$BRANCH" 2>&1); then
  emit_files "$head"
  echo "@head $head"
  exit 0
fi

git fetch -q --prune origin
branch_head=$(git rev-parse -q --verify "refs/remotes/origin/$BRANCH" 2>/dev/null || true)
if [ -n "$branch_head" ]; then
  already=$(git log -E --grep="^Ichor-Brings-Back: $back_sha$" --format=%H -n 1 "$back_sha..$branch_head" 2>/dev/null || true)
  if [ -n "$already" ]; then
    git reset -q --hard "$back_sha" 2>/dev/null || true
    git clean -fdq 2>/dev/null || true
    emit_files "$branch_head"
    echo "@head $branch_head"
    exit 0
  fi
fi
git reset -q --hard "$back_sha" 2>/dev/null || true
git clean -fdq 2>/dev/null || true
printf '%s\\n' "$push_err" >&2
echo "@failed"
`

/**
 * Reverses `from..commit` on `origin/<main>` with a new commit carrying `Ichor-Takes-Back: <commit>`,
 * pushing without force (retrying up to 5 times if main moves). Idempotent across restarts.
 */
export async function takeBack(p: Project, input: TakeBackInput): Promise<TakeBackResult> {
  const from = input.from?.trim() ?? ""
  const commit = input.commit?.trim() ?? ""
  if (!from || !commit) return { why: "unknown" }

  const g = await git(p, TAKE_BACK, {
    FROM: from,
    COMMIT: commit,
    N: `${input.n}`,
    TITLE: cleanTitle(input.title),
  })
  if (!g.ready) return { why: "waits", err: g.err || undefined }
  const back = /^@back ([0-9a-f]{40,64})$/m.exec(g.out)?.[1]
  if (g.ok && back) return { back }
  if (/^@unknown$/m.test(g.out)) return { why: "unknown" }
  if (/^@empty$/m.test(g.out)) return { why: "empty" }
  if (/^@conflict$/m.test(g.out)) return { why: "conflict" }
  return { why: "failed", err: g.err || g.out || "Could not take the quest back." }
}

/**
 * Puts a taken-back quest's work back on its quest branch by reverting `back` on top of `back` itself
 * with `Ichor-Brings-Back: <back>`, pushing without force. Idempotent across restarts.
 */
export async function bringBack(p: Project, input: BringBackInput): Promise<BringBackResult> {
  const branch = input.branch?.trim() ?? ""
  const back = input.back?.trim() ?? ""
  if (!branch || !back) return { why: "unknown" }

  const g = await git(p, BRING_BACK, {
    BRANCH: branch,
    BACK: back,
    N: `${input.n}`,
    TITLE: cleanTitle(input.title),
  })
  if (!g.ready) return { why: "waits", err: g.err || undefined }
  const head = /^@head ([0-9a-f]{40,64})$/m.exec(g.out)?.[1]
  if (g.ok && head) {
    const files = [...g.out.matchAll(/^@file (.+)$/gm)].map(m => m[1]!.trim()).filter(Boolean)
    return { head, files }
  }
  if (/^@unknown$/m.test(g.out)) return { why: "unknown" }
  return { why: "failed", err: g.err || g.out || "Could not bring the quest back." }
}

const APART = `git merge --abort 2>/dev/null || true
for c in "$BACK" "$BASE" "$TIP"; do
  case "$c" in ""|-*) echo "@unknown"; exit 0 ;; esac
  git cat-file -e "$c^{commit}" 2>/dev/null || git fetch -q origin "$c" 2>/dev/null || true
  git rev-parse -q --verify "$c^{commit}" >/dev/null || { echo "@unknown"; exit 0; }
done
git check-ref-format "refs/heads/$BRANCH" >/dev/null 2>&1 || { echo "@unknown"; exit 0; }
have=$(git log -E --grep="^Ichor-Apart: $BACK$" --format=%H -n 1 "$BACK..refs/remotes/origin/$BRANCH" 2>/dev/null || true)
if [ -n "$have" ]; then echo "@head $(git rev-parse "refs/remotes/origin/$BRANCH")"; exit 0; fi
git checkout -q --detach "$BACK"; git reset -q --hard "$BACK"; git clean -fdq
patch=$(mktemp); trap 'rm -f "$patch"' EXIT
  git diff --binary "$BASE...$TIP" > "$patch"
[ -s "$patch" ] || { echo "@unknown"; exit 0; }
git apply --index --3way "$patch" >/dev/null 2>&1 && [ -z "$(git ls-files -u)" ] || { git reset -q --hard "$BACK"; echo "@conflict"; exit 0; }
git commit -q -m "Quest $N alone: $TITLE" -m "Ichor-Apart: $BACK"
git push -q origin "HEAD:refs/heads/$BRANCH" && echo "@head $(git rev-parse HEAD)"
`

/** Of several that were taken back together, puts only the work of this quest on its branch again, on top of the taking back. Never force. */
export async function apart(p: Project, x: { branch: string; base?: string; tip?: string; back: string; n: number; title: string }): Promise<BringBackResult> {
  const g = await git(p, APART, { BRANCH: x.branch, BASE: x.base ?? "", TIP: x.tip ?? "", BACK: x.back, N: `${x.n}`, TITLE: cleanTitle(x.title) })
  if (!g.ready) return { why: "waits", err: g.err || undefined }
  const head = /^@head ([0-9a-f]{40,64})$/m.exec(g.out)?.[1]
  return g.ok && head ? { head, files: [] } : { why: /^@unknown$/m.test(g.out) ? "unknown" : "failed", err: g.err || undefined }
}
