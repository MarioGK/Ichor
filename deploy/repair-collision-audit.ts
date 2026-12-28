// On the controller with the joined quest sources and normal worker-store environment:
// bun deploy/repair-collision-audit.ts --project 01a2aa13fb9b396f1200307f --quest 100 --task 11
// A separate process cannot see live send reservations. This never authorizes a launch.
import { inspectCollision } from "../src/engine/historical-collision.ts"
import type { Kept, KeptTask } from "../src/engine/kept.ts"
import { pickupAllowed } from "../src/engine/parked-pickup.ts"
import { repairStamp } from "../src/engine/unsent-repair.ts"
import { workerSlot } from "../src/engine/worker-start.ts"
import { all, get, readWorkerStore } from "../src/store.ts"

export async function auditRepair(args: string[], refresh = readWorkerStore, output: (line: string) => void = console.log) {
  const [projectFlag, id, questFlag, quest, taskFlag, task] = args
  if (args.length !== 6 || projectFlag !== "--project" || !id?.trim() || questFlag !== "--quest" ||
      taskFlag !== "--task" || ![quest, task].every(v => v && /^[1-9]\d*$/.test(v) && Number.isSafeInteger(Number(v)))) {
    output("bun deploy/repair-collision-audit.ts --project ID --quest N --task N")
    return 2
  }
  const passed: string[] = []
  let gate = "store"
  const enter = (next: string) => { passed.push(gate); gate = next }
  const blocked = () => { output(JSON.stringify({ passed, blocked: gate })); return 1 }
  try {
    let previous: string | undefined
    for (let i = 0; i < 2; i++) {
      await refresh()
      const p = get("project", id)
      const quests = all("quest").filter(q => q.project === id && q.n === Number(quest)) as Kept[]
      const q = quests[0]
      const tasks = all("task").filter(t => t.quest === q?.id && t.n === Number(task)) as KeptTask[]
      const t = tasks[0], x = t?.workerStart, s = x && get("server", x.server)
      if (!p || !q || !t || !s || !x || quests.length !== 1 || tasks.length !== 1) return blocked()
      enter("eligibility")
      if (s.rented || t.collisionRetry || x.phase !== "lookup" || !t.parked?.unsentRepair) return blocked()
      const slot = workerSlot(p, q, t), stamp = repairStamp(p, q, t, x)
      const current = () => !!stamp && slot.unchanged() && pickupAllowed(q, t) && repairStamp(p, q, t, x) === stamp
      if (!current()) return blocked()
      const proof = await inspectCollision(s, p, q, t, x, current, enter)
      if (!proof || !current()) return blocked()
      if (i) {
        enter("freshness")
        if (previous !== proof) return blocked()
      } else {
        previous = proof
        enter("reread")
      }
    }
    passed.push(gate)
    output(JSON.stringify({ passed, blocked: null, liveReservations: "unobserved" }))
    return 0
  } catch { return blocked() }
}

if (import.meta.main) process.exitCode = await auditRepair(process.argv.slice(2))
