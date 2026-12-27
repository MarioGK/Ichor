/** A pre-upgrade worker record did not distinguish the read before launch from
 * the send itself. Require independent evidence from the original checkout.
 * A missing list entry, a timeout or a timestamp alone never releases a start. */
import { worker } from "../server-role.ts"
import { cli } from "../t3.ts"
import type { Project, Server } from "../types.ts"
import type { WorkerStart } from "./worker-start.ts"

const clean = new Map<string, number>()
export async function legacyUnclaimed(s: Server, p: Project, x: WorkerStart, absent: boolean) {
  const now = Date.now()
  const since = Number.parseInt(x.token.slice(0, 12), 16)
  const key = JSON.stringify([x.token, x.key, s.id, s.ssh, s.rented?.instance, p.id, p.url, p.branch, x.branch])
  for (const [k, at] of clean) if (now - at > 180_000) clean.delete(k)
  // UUIDv7 tokens date the old write. Let even the longest original submission
  // finish. Never run this compatibility path for a new submission.
  if (!absent || x.phase || !/^[a-f0-9]{24}$/.test(x.token) || now - since < 300_000 ||
      !s.on || !s.load?.online || !worker(s) || (s.rented && (s.rented.project !== p.id || s.rented.state !== "awake")) ||
      !/^ichor\/q\d+-(?:plan-\d+|\d+-[a-z0-9]+)$/.test(x.branch)) {
    clean.delete(key)
    return false
  }
  const r = await cli(s, `set -e
cd "$HOME/ichor/projects/$ID"
[ -d .git ]
git rev-parse --verify HEAD >/dev/null
refs=$(git for-each-ref --format='%(refname)' "refs/heads/$BRANCH" "refs/remotes/origin/$BRANCH")
[ -z "$refs" ]
trees=$(git worktree list --porcelain)
[ -n "$trees" ]
if grep -Fxq "branch refs/heads/$BRANCH" <<< "$trees"; then exit 1; fi
echo @unclaimed`, { ID: p.id, BRANCH: x.branch }, "", 10_000)
  if (!r.ok || r.lost || r.out.trim() !== "@unclaimed") { clean.delete(key); return false }
  const at = clean.get(key)
  if (!at) clean.set(key, Date.now())
  return !!at && now - at >= 15_000
}
