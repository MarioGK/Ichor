import { onlyQuestions } from "../ask.ts"
import { canRun } from "../catalog.ts"
import { decideLine } from "../line.ts"
import { agentCapacity, place } from "../servers.ts"
import { get } from "../store.ts"
import { stepIsHeld } from "../stuck.ts"
import { supportsTask } from "../task-dispatch.ts"
import { routeAngel } from "../task-routing.ts"
import type { Quest } from "../types.ts"
import { reviewServer } from "./angel-place.ts"
import { eligibleBuilder } from "./builder-dispatch.ts"
import { hasLiveAgent, type Kept, type KeptTask, tasksOf } from "./kept.ts"
import { lineSnapshot } from "./line.ts"
import { planWait } from "./plan-release.ts"
import { planBlockers } from "./planning.ts"
import { readyTasks } from "./ready-tasks.ts"
import { builtWith, decisionFor, pickFor } from "./threads.ts"

/** Snapshot for chat. Probe placement without reserving a worker or requesting a rental. */
export function coverageReadiness(quest: Quest): "ready" | "waiting" {
  const q: Kept = quest
  const p = get("project", q.project)
  if (!p || p.archived || planWait(q) || q.resuming || q.undo?.state === "taking" || q.undo?.state === "bringing") return "waiting"
  if (q.state === "delivered") return "ready"
  if (!["posted", "planning", "working", "judging", "pushing", "going"].includes(q.state)) return "waiting"
  const tasks = tasksOf(q) as KeptTask[]
  if (onlyQuestions(q, tasks)) return "waiting"
  const live = tasks.filter(t => !t.providerRecovery?.why || t.providerRecovery.thread !== t.run?.thread)
  if (hasLiveAgent(q, live)) return "ready"
  if (q.wait?.owner || q.wait?.cause === "git" || q.voiceHold || q.workerStart) return "waiting"
  if (q.state === "planning" || (q.state === "posted" && !q.small)) {
    if (stepIsHeld(q, "leader") || planBlockers(q).length) return "waiting"
    const m = pickFor(p, "leader", q)
    return "wait" in m || "full" in place(p, q.id, m.model, s => canRun(s, m.model), true) ? "waiting" : "ready"
  }
  if (q.state === "judging") {
    if (stepIsHeld(q, "judge")) return "waiting"
    const m = routeAngel(p, q, builtWith(q.id))
    return "wait" in m || "wait" in reviewServer(p, m.model, q.id) ? "waiting" : "ready"
  }
  if (q.state !== "working" && q.state !== "posted") return q.wait ? "waiting" : "ready"
  if (!q.small && q.began === undefined) {
    const decision = decideLine(lineSnapshot().lineQuests, {
      now: Date.now(),
      agentsFit: id => {
        const project = get("project", id)
        return project ? agentCapacity(project) : 0
      },
    }).find(d => d.id === q.id)
    if (decision && decision.action !== "admit") return "waiting"
  }
  if (tasks.length && tasks.every(t => t.state === "done")) return q.wait ? "waiting" : "ready"
  // Admission prepares the branch before dispatch. File locks are already in task.after.
  const admitted = q.began === undefined ? { ...q, began: Date.now(), behind: undefined, resetBranch: undefined } : q
  return readyTasks(tasks).some(t => {
    if (!eligibleBuilder(admitted, t) || t.workerStart || (t.providerRecovery?.retryAt ?? 0) > Date.now()) return false
    const m = decisionFor(p, q, t)
    return !("wait" in m) && !("full" in place(p, q.id, m.model, s => supportsTask(s, m.model), true))
  }) ? "ready" : "waiting"
}
