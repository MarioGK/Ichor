import { createHash } from "node:crypto"
import { worker } from "../server-role.ts"
import { cli } from "../t3.ts"
import type { Project, Server } from "../types.ts"
import type { WorkerStart } from "./worker-start.ts"

// Keep addresses and repository credentials out of quest and task documents.
const digest = (parts: unknown[]) => createHash("sha256").update(JSON.stringify(parts)).digest("hex")
export function originOf(s: Server, p: Project) {
  return digest([p.id, p.url, p.branch, s.id, s.ssh, s.proxied, s.only, s.agent?.joined,
    s.rented?.instance, s.rented?.made, s.rented?.project])
}

// Written only by the failed preflight path. Never infer this receipt for an
// older record from its age, missing refs, or a worker's current identity.
export function lookupReceipt(x: WorkerStart) {
  return digest([x.key, x.token, x.origin, x.server, x.branch, x.base, x.title, x.model])
}

const clean = new WeakMap<WorkerStart, { at: number; checkout: string }>()
export function interruptLegacyCheck(record: WorkerStart) {
  clean.delete(record)
}

export async function legacyUnclaimed(s: Server, p: Project, x: WorkerStart, absent: boolean, current: () => boolean) {
  const now = Date.now(), key = x.token
  const previous = clean.get(x)
  const first = previous && now - previous.at <= 180_000 ? previous : undefined
  clean.delete(x)
  if (!absent || x.phase || x.origin !== originOf(s, p) || x.lookupReceipt !== lookupReceipt(x) ||
      !/^[a-f0-9]{24}$/.test(key) || now - Number.parseInt(key.slice(0, 12), 16) < 300_000 ||
      !s.on || !s.load?.online || !worker(s) || (s.rented && (s.rented.project !== p.id || s.rented.state !== "awake")) ||
      !/^ichor\/q\d+-(?:plan-\d+|\d+-[a-z0-9]+)$/.test(x.branch)) return false

  const r = await cli(s, `set -eo pipefail
cd "$HOME/ichor/projects/$ID"
[ -d .git ]
head=$(git rev-parse --verify HEAD)
repo=$(stat -c '%d:%i' .git)
origin=$(git config remote.origin.url)
[ "$origin" = "$URL" ]
dirty=$(git status --porcelain --untracked-files=all)
[ -z "$dirty" ]
refs=$(git for-each-ref --format='%(refname)' "refs/heads/$BRANCH" "refs/remotes/origin/$BRANCH")
[ -z "$refs" ]
trees=$(git worktree list --porcelain)
[ -n "$trees" ]
if grep -Fxq "branch refs/heads/$BRANCH" <<< "$trees"; then exit 1; else [ "$?" = 1 ]; fi
printf '%s\\n' "$head" "$repo" "$origin" "$trees" | sha256sum | awk '{print "@unclaimed " $1}'`,
    { ID: p.id, BRANCH: x.branch, URL: p.url }, "", 10_000).catch(() => undefined)
  if (!current() || !r?.ok || r.lost || !/^@unclaimed [a-f0-9]{64}$/.test(r.out.trim())) return false
  const checkout = digest([x.lookupReceipt, r.out.trim()])
  if (first?.checkout === checkout && now - first.at >= 15_000) return true
  clean.set(x, first?.checkout === checkout ? first : { checkout, at: Date.now() })
  return false
}
