import { legacyUnclaimed } from "./legacy-start.ts"
import { isIll } from "../ill.ts"
import type { Wait } from "../models.ts"
import { rentOf } from "../rent-money.ts"
import { crowd, rentedCan, room, takes } from "../servers.ts"
import { confirmWrite, get, newId, save } from "../store.ts"
import { stepIsHeld } from "../stuck.ts"
import * as t3 from "../t3.ts"
import type { Project, Run, Server, Task } from "../types.ts"
import type { Kept, KeptTask } from "./kept.ts"

export type Selection = Pick<Task, "model" | "modelSource" | "modelWhy" | "rule" | "stands">
export type WorkerStart = Pick<Run, "server" | "model" | "here" | "picked" | "went"> & {
  phase?: "lookup" | "submit"
  key: string
  token: string
  title: string
  branch: string
  base: string
  had: number
  fields?: Selection
}

// Model, host, title and current permissions are deliberately absent from this key.
export function attemptKey(q: Kept, t?: KeptTask) {
  return JSON.stringify([q.project, q.id, q.starts ?? 0, t
    ? [t.id, t.role, t.tries, t.run?.thread, t.branchRetry ?? 0] : "leader"])
}

export const checking = (server: string): Wait => ({
  wait: `Checking whether the agent started on ${server}. Waiting for a matching thread before continuing.`, cause: "room",
})

export function workerSlot(p: Project, q: Kept, t?: KeptTask) {
  const key = attemptKey(q, t)
  let expected = t
  const quest = () => get("quest", q.id) as Kept | undefined
  const task = () => t && get("task", t.id) as KeptTask | undefined
  const pending = () => (t ? task() : quest())?.workerStart
  function current() {
    const now = quest(), part = task(), project = get("project", p.id)
    if (!project || project.archived || project.url !== p.url || project.branch !== p.branch ||
        !now || now.project !== p.id || now.resuming || attemptKey(now, part) !== key) return false
    return t ? now.state === "working" && !!part && part.quest === q.id && part.state === "waiting" && part.n === t.n
      && part.brief === t.brief && part.title === t.title && part.parked?.thread === t.parked?.thread
      && !stepIsHeld(now, "task", part.n)
      : now.state === "planning" && !now.leader && !stepIsHeld(now, "leader")
  }
  const unchanged = () => task() === expected && current()
  function eligible(s: Server, model: string) {
    const project = get("project", p.id), server = get("server", s.id)
    // Placement already counted the reservation. Recheck the measurement
    // without charging the last available slot for this start a second time.
    if (!project || !server?.on || server.ssh !== s.ssh || server.proxied !== s.proxied) return false
    const load = crowd(server.id, q.id)
    return room(server, q.id, { ...load, memoryPending: Math.max(0, load.memoryPending - 1) }) > 0
      && takes(project, server) && !isIll(server, p.id) && server.rented?.instance === s.rented?.instance
      && (!server.rented || (server.rented.state === "awake" && !server.rented.drain
        && rentedCan(model) && rentOf(p.id).use !== "tests"))
  }
  function write(workerStart?: WorkerStart) {
    const part = task(), now = quest()
    if (part) {
      // Only our own intent writes may advance the queued task snapshot.
      const next = save("task", { ...part, workerStart } as KeptTask)
      if (part === expected) expected = next
    } else if (!t && now) save("quest", { ...now, workerStart } as Kept)
  }
  const confirm = () => t ? confirmWrite("task", t.id) : confirmWrite("quest", q.id)
  function submission(data: Omit<WorkerStart, "key" | "token" | "phase">, allowed: () => boolean) {
    const record = { ...data, key, token: newId() }
    let submitted = false
    const owns = () => pending()?.token === record.token
    const guard = () => {
      const recovery = task()?.providerRecovery
      if (t?.run && !recovery) return false
      if (recovery && (!recovery.token || recovery.token !== t?.providerRecovery?.token ||
          recovery.phase !== "waiting" || recovery.why || (recovery.retryAt ?? 0) > Date.now())) return false
      return unchanged() && (owns() || (!submitted && !pending())) && allowed()
    }
    // A preflight lookup can itself be ambiguous. Pin that identity too.
    const uncertain = async () => {
      if (!pending() && current()) {
        write({ ...record, phase: submitted ? "submit" : "lookup" })
        await confirm()
      }
    }
    const cancel = () => { if (owns()) write(undefined) }
    async function beforeSubmit() {
      if (!guard()) throw new t3.SendCancelled("The worker assignment changed.")
      write({ ...record, phase: "submit" })
      try { await confirm() } catch { throw new t3.SendCancelled("Waiting for storage to confirm the worker start.") }
      if (!owns() || !guard()) throw new t3.SendCancelled("The worker assignment changed.")
      submitted = true
    }
    return { guard, beforeSubmit, cancel, uncertain, submitted: () => submitted }
  }
  return { current, unchanged, eligible, submission, pending, clear: () => write(undefined) }
}

export type WorkerSlot = ReturnType<typeof workerSlot>

/** A missing list entry can be a delayed reply. Only the adapter's exact match
 * can be adopted. The caller replaces the intent and Run in one document write. */
export async function recoverWorker(p: Project, q: Kept, record: WorkerStart, t?: KeptTask): Promise<Run | Wait> {
  const slot = workerSlot(p, q, t), server = get("server", record.server)
  const same = () => slot.current() && slot.pending()?.token === record.token && attemptKey(q, t) === record.key
  if (!server || !same()) return checking(record.server)
  const run = await t3.findWorkerStart(server, p, record).catch(() => undefined)
  const current = get("server", record.server)
  if (!current || current.ssh !== server.ssh || current.rented?.instance !== server.rented?.instance || !same()) return checking(record.server)
  if ((run === null && record.phase === "lookup") ||
      (!record.phase && await legacyUnclaimed(current, p, record, run === null))) {
    const latest = get("server", record.server)
    if (same() && latest && latest.ssh === current.ssh && latest.rented?.instance === current.rented?.instance) {
      slot.clear()
      return { wait: "The original worker has no matching launch. Returning to the queue.", cause: "room" }
    }
  }
  if (!run || run.server !== record.server || run.branch !== record.branch || !same()) return checking(record.server)
  return { ...run, here: record.here, picked: record.picked, went: record.went }
}
