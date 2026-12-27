/** Owner-initiated inspection of the original disk after a rental image update. */
import { origin } from "./auth.ts"
import type { KeptTask } from "./engine/kept.ts"
import * as relay from "./relay.ts"
import { all, get } from "./store.ts"
import type { Project, Server } from "./types.ts"
import { retainedOn, sleepingCopy } from "./worker-backup.ts"

export function parkedWork(s: Server, p: Project) {
  const rental = s.rented
  if (!rental?.instance || rental.project !== p.id || !rental.from || s.agent?.revoked) return false
  return (all("task") as KeptTask[]).some(t => {
    if (retainedOn(t, s)) return true
    const r = t.run, old = t.parked, launch = t.workerStart
    if (t.state !== "waiting" || !r?.ended || !r.thread || !r.branch || r.server !== s.id ||
        !(r.started >= rental.made) || old?.thread !== r.thread || old.branch !== r.branch || old.snapshot ||
        (launch && launch.server !== s.id) || sleepingCopy(p, t)) return false
    const q = get("quest", t.quest)
    if (q?.project !== p.id || q.state !== "working") return false
    // Older launch records can omit the source. Both original records must identify this disk.
    if (!old.from) return !!launch
    return old.from === s.id && !!(old.verifyTerminal || old.unsentRepair || launch)
  })
}

export const recoveryRental = (s: Server) => !s.on && s.rented?.state === "awake" &&
  !!s.rented.drain && (s.rented.recoveryUntil ?? 0) > Date.now()

// Concurrent verified pickups share one park-only pass. Issuing another would revoke the first.
// Never install credentials on the machine. Normal sleep rotates the pass for its final backup.
const passes = new Map<string, { until: number; token: string }>()
export function recoveryPass(s: Server, project: string, issue = true) {
  const r = s.rented, current = get("server", s.id)
  if (!current || !r?.recoveryUntil || !recoveryRental(current) || current.rented?.instance !== r.instance ||
      current.rented.recoveryUntil !== r.recoveryUntil || current.rented.project !== project) return
  const now = Date.now()
  for (const [id, pass] of passes) if (pass.until <= now) passes.delete(id)
  const prior = passes.get(r.instance)
  if (prior?.until === r.recoveryUntil) return { origin, token: prior.token }
  if (!issue) return
  const token = relay.issue(r.instance, "park", r.recoveryUntil - now)
  passes.set(r.instance, { until: r.recoveryUntil, token })
  return { origin, token }
}

// Inspect the existing T3 database. Keep a live service, settings and projects untouched.
export const inspectT3 = `set -e
export PATH="$HOME/.ichor/bin:$HOME/.npm-global/bin:$PATH"
up() { [ "$(curl -s -m 2 -o /dev/null -w '%{http_code}' http://127.0.0.1:3773/)" = 200 ]; }
if ! up; then
  cd "$HOME"
  nohup setsid t3 serve --host 127.0.0.1 --port 3773 --no-browser >>~/.ichor/t3.log 2>&1 </dev/null &
  for i in $(seq 60); do up && break; sleep 1; done
fi
up && echo "@recovery-t3"`
