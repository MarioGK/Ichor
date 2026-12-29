/** Continue verified work after its original server is gone.
 *
 * A missing server never proves that a worker stopped. The receipts here were written while
 * it still answered: the exact turn had ended and its files were already on the remote. */
import { git } from "../git.ts"
import { sameGitObjectFormat } from "../git-object-format.ts"
import { disconnectedOnlyAgent } from "../server-role.ts"
import { parkedRef } from "../park.ts"
import { confirmWrite, get, save, taskForQuest } from "../store.ts"
import type { Project, Run } from "../types.ts"
import { sleepingCopy } from "../worker-backup.ts"
import type { Kept, KeptTask } from "./kept.ts"

const commit = (id?: string): id is string => !!id && sameGitObjectFormat(id) && !/^0+$/.test(id)

/** Unmeasured servers are not gone: right after a restart nothing has reported yet. */
export function sourceGone(r: Pick<Run, "server" | "started">) {
  const s = get("server", r.server)
  if (!s || disconnectedOnlyAgent(s)) return true
  if (s.rented) return s.rented.made > r.started || s.rented.state === "asleep" || s.rented.state === "leaving" || s.load?.online === false
  return !s.on || s.load?.online === false
}

/** Repairs in a borrowed checkout have their own, stricter receipts. */
function verifiedRun(t: KeptTask) {
  const r = t.run, old = t.parked, claim = t.providerRecovery
  if (t.state !== "waiting" || !r?.ended || !r.thread || !r.branch || !old?.verifyTerminal ||
      old.thread !== r.thread || old.branch !== r.branch || old.from !== r.server ||
      t.failedRepair || t.repairEvidence || t.collisionRetry || t.retainedRental || old.unsentRepair || old.siblingMerge) return
  if (claim && (claim.stop || claim.phase === "preserving" || claim.thread !== r.thread || claim.started !== r.started ||
      (claim.server && claim.server !== r.server) || (claim.branch && claim.branch !== r.branch))) return
  return r
}

function sleepReceipt(t: KeptTask, r: Run) {
  const c = t.sleepCopy
  return c && c.thread === r.thread && c.branch === r.branch && c.server === r.server &&
    c.made <= r.started && c.asleep >= r.started && commit(c.commit) ? c : undefined
}

function handoffCopy(t: KeptTask) {
  const r = verifiedRun(t)
  if (!r || !sourceGone(r)) return
  const snapshot = t.parked!.snapshot, slept = sleepReceipt(t, r)
  if (snapshot) return commit(snapshot) && t.providerRecovery?.runId && (!t.sleepCopy || slept?.commit === snapshot) ? snapshot : undefined
  // While the same rental exists, sleepingCopy decides: a wake invalidates its receipt.
  const rental = get("server", r.server)?.rented
  return slept && (!get("server", r.server) || (rental && rental.made !== slept.made)) ? slept.commit : undefined
}

/** The exact remote checkpoint of a finished writer that can no longer be asked. */
export const savedCopy = (p: Project, t: KeptTask) => sleepingCopy(p, t) ?? handoffCopy(t)

const SAME = `export GIT_NO_REPLACE_OBJECTS=1 GIT_TERMINAL_PROMPT=0
[ "$(git remote get-url --all origin)" = "$URL" ]
refs=$(git ls-remote --refs origin "$WRITER" "$SLEPT")
[ "$(printf '%s\\n' "$refs" | sort)" = "$(printf '%s\\t%s\\n%s\\t%s\\n' "$SNAPSHOT" "$WRITER" "$COPY" "$SLEPT" | sort)" ]
git cat-file -e "$SNAPSHOT^{commit}" 2>/dev/null || git fetch -q --no-tags origin "$WRITER"
git cat-file -e "$COPY^{commit}" 2>/dev/null || git fetch -q --no-tags origin "$SLEPT"
[ "$(git rev-parse "$SNAPSHOT^{tree}")" = "$(git rev-parse "$COPY^{tree}")" ]
head=$(git rev-parse "$SNAPSHOT~3")
[ "$COPY" = "$head" ] || [ "$(git rev-parse "$COPY^@")" = "$head" ]
echo @same`
const compared = new WeakMap<KeptTask, number>()

/** A provider snapshot keeps three layers and a sleep backup keeps one, so the same dirty
 * checkout has two commit IDs. Drop the second receipt only when Git proves both equal. */
export async function matchSleepCopy(p: Project, q: Kept, t: KeptTask) {
  const r = verifiedRun(t), snapshot = t.parked?.snapshot
  const slept = r && sleepReceipt(t, r)
  if (!r || !slept || !commit(snapshot) || slept.commit === snapshot || !sourceGone(r) || (compared.get(t) ?? 0) > Date.now()) return
  compared.set(t, Date.now() + 60_000)
  const result = await git(p, SAME, { URL: p.url, SNAPSHOT: snapshot, COPY: slept.commit,
    WRITER: parkedRef({ thread: "writer-" + snapshot }), SLEPT: parkedRef(r) }).catch(() => undefined)
  if (!result?.ready || !result.ok || result.lost || !/^@same$/m.test(result.out) || taskForQuest(q.id, t.id) !== t) return
  const next = save("task", { ...t, sleepCopy: undefined } as KeptTask) as KeptTask
  await confirmWrite("task", t.id)
  return taskForQuest(q.id, t.id) === next ? next : undefined
}

/** Kept after adoption, so that losing this server later cannot block the next retry. */
export function withHandoff(t: KeptTask): KeptTask["handoffs"] {
  const r = verifiedRun(t), saved = t.providerRecovery?.saved
  if (!r || !commit(saved)) return t.handoffs
  return [...(t.handoffs ?? []).filter(x => x.thread !== r.thread),
    { thread: r.thread, server: r.server, branch: r.branch!, started: r.started, commit: saved }]
}

export const handedOff = (t: KeptTask, x: { thread: string; server: string; branch: string; started: number }) =>
  t.run?.thread === x.thread ? undefined : t.handoffs?.find(h =>
    h.thread === x.thread && h.server === x.server && h.branch === x.branch && h.started === x.started)?.commit
