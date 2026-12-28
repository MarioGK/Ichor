import { createHash } from "node:crypto"
import type { RepairTurn } from "./engine/repair-turns.ts"
import type { KeptTask } from "./engine/kept.ts"
import { noteRepairRead, readRepair, repairAttempt, type RepairEvidence } from "./repair-evidence.ts"
import { all, confirmRepairWrites, get, save } from "./store.ts"
import { byAgent, run } from "./servers.ts"
import type { Project, Run, Server } from "./types.ts"
import { failedRepairCheckout } from "./worker-terminal-probe.ts"

// Storage can reorder document fields across restarts.
export const digest = (data: unknown) => createHash("sha256").update(JSON.stringify(data, (_, value) =>
  value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value)).digest("hex")
export const rentalIdentity = (s: Server) => digest([s.id, s.rented?.project, s.rented?.instance, s.rented?.made])

export type FailedRepair = {
  seal: string; starts: number; brief: string; identity: string; rental: string; runId: string; answer: string; reason: string
  author: number; authorEnd: number; saved: string; checkout: string; history: string
  turnsVersion?: 1; turns?: readonly Readonly<RepairTurn>[]
  asleep?: number; removed?: number
  resume?: { dependency: string; delivery: string; starts: number; at: number; brief: string }
}

// Bind the result, checkout, and original ownership as a single receipt even
// when resume and rental cleanup happen on opposite sides of a restart.
export function receiptSeal(f: Omit<FailedRepair, "seal">) {
  const fields = [f.starts, f.brief, f.identity, f.rental, f.runId, f.answer, f.reason, f.author, f.authorEnd, f.saved, f.checkout, f.history]
  if (f.turns === undefined && f.turnsVersion === undefined) return digest(fields)
  return digest([...fields, "repair-turns", f.turnsVersion, f.turns])
}

export async function cleanRepair(s: Server, p: Project, r: Run, author: number, authorEnd: number, runId: string, turns?: FailedRepair["turns"]) {
  return probeRepair(s, p, r, author, authorEnd, runId, turns)
}

async function probeRepair(s: Server, p: Project, r: Run, author: number, authorEnd: number, runId: string,
  turns: FailedRepair["turns"], sealed?: FailedRepair, guard?: () => void, ms = 15_000) {
  if (!r.branch || !r.ended || s.rented?.state !== "awake" || s.rented.project !== p.id || !s.rented.instance) return
  if (turns === undefined && r.seenCount !== 1) return
  let evidence = ""
  if (turns !== undefined) {
    if (!Array.isArray(turns) || turns.length < 3 || turns.length !== (r.seenCount ?? 0) + 1 ||
        turns.some((turn, i) => {
          if (!turn || turn.ordinal !== i + 1) return true
          const { seal, ...entry } = turn
          return seal !== digest([turns[i - 1]?.seal, entry])
        })) return
    // At sleep compare the projection directly with the sealed answer and
    // checkout. A new observation must never replace either of them.
    let terminal = sealed && { answer: sealed.answer, checkout: sealed.checkout }
    if (!terminal) {
      const { writerDetails, answer } = await import("./t3.ts")
      const details = await writerDetails(s, r.thread), last = details?.messages?.at(-1)
      if (!details || details.thread.threadId !== r.thread || details.thread.latestRunId !== runId ||
          details.thread.branch !== r.branch || !details.thread.worktreePath || details.thread.status !== "completed" ||
          details.thread.activeRunId !== null || details.thread.runCount !== turns.length ||
          last?.role !== "assistant" || last.runId !== runId || !last.text || answer<{ done?: unknown }>(last.text)?.done !== false) return
      terminal = { answer: digest(last.text), checkout: createHash("sha256").update(details.thread.worktreePath).digest("hex") }
    }
    evidence = JSON.stringify({ version: 1, turns, ...terminal })
  }
  // A draining worker must never fall back to a paid Agent 37 exec.
  const execute = guard ? byAgent.run : run
  const result = await execute?.(s, failedRepairCheckout, {
    ID: p.id, THREAD: r.thread, BRANCH: r.branch, URL: p.url, RUN_ID: runId,
    AUTHOR: String(author), AUTHOR_END: String(authorEnd), START: String(r.started), END: String(r.ended),
    GIT_OPTIONAL_LOCKS: "0", ...(evidence && { REPAIR_TURNS: evidence, GIT_NO_REPLACE_OBJECTS: "1", GIT_TERMINAL_PROMPT: "0" }),
  }, "", ms, guard)
  if (!result) return
  noteRepairRead(result)
  const m = /^@clean ([0-9a-f]{40}|[0-9a-f]{64}) ([0-9a-f]{64}) ([0-9a-f]{64})$/.exec(result.out.trim())
  if (result.ok && !result.lost && m) return { saved: m[1]!, checkout: m[2]!, history: m[3]!, ...(evidence && { turnsVersion: 1 as const }) }
}

type Task = KeptTask & { repairEvidence?: RepairEvidence }
type Candidate = { id: string; attempt: string; rental: string; seal: string }

// Freeze membership before ordinary backup, never the task document. The
// dependency may be delivered during any of the worker or provider calls.
export function repairCandidates(s: Server): Candidate[] {
  const rental = rentalIdentity(s)
  return (all("task") as Task[]).flatMap(t => {
    const f = t.failedRepair
    return f?.rental === rental && !f.removed && t.run?.server === s.id && t.run.ended &&
      (t.state === "stuck" || t.state === "waiting") && !t.workerStart
      ? [{ id: t.id, attempt: repairAttempt(t, t.run), rental, seal: f.seal }] : []
  })
}

function live(c: Candidate) {
  const t = get("task", c.id) as Task | undefined, f = t?.failedRepair, e = t?.repairEvidence
  if (!t?.run?.ended || t.role !== "repair" || t.workerStart || (t.state !== "stuck" && t.state !== "waiting") ||
      repairAttempt(t, t.run) !== c.attempt || !f || f.removed || f.rental !== c.rental ||
      f.seal !== c.seal || receiptSeal(f) !== c.seal || (f.turns === undefined ? f.turnsVersion !== undefined : f.turnsVersion !== 1) ||
      (e && (e.attempt !== c.attempt || e.rental !== c.rental || (e.seal && e.seal !== c.seal)))) return
  return { t, f, e, run: t.run }
}

function write(t: Task, repairEvidence: RepairEvidence, failedRepair = t.failedRepair, ms = 15_000) {
  save("task", { ...t, failedRepair, repairEvidence } as Task)
  return confirmRepairWrites(ms)
}

const ticket = (c: Candidate, cycle: string) => digest([c, cycle])
const pendingSleep = "Sleep of the original rental is unconfirmed."
const pendingRemoval = "Removal of the original sleeping rental is unconfirmed."
const incomplete = "The original worker could not confirm the final checkout before sleep."

export function blockRepairBackup(candidates: Candidate[], reason = "Ordinary backup did not finish safely.") {
  return Promise.all(candidates.map(c => {
    const a = live(c)
    if (!a || a.e?.reason || a.f.asleep) return
    return write(a.t, { attempt: c.attempt, seal: c.seal, rental: c.rental, stage: "backup", reads: a.e?.stage === "backup" ? a.e.reads : 0, reason })
  }))
}

export async function beforeRepairSleep(s: Server, deadline = Date.now() + 120_000,
  quiet = () => true, candidates = repairCandidates(s), interruptedCycle?: string) {
  const p = s.rented?.project && get("project", s.rented.project)
  if (!p) return []
  const verified: string[] = []
  const cycle = s.rented?.sleepCycle ?? crypto.randomUUID()
  const available = () => {
    const now = get("server", s.id)
    return now?.rented?.state === "awake" && now.rented.sleepCycle === s.rented?.sleepCycle &&
      rentalIdentity(now) === rentalIdentity(s) && now.agent?.joined === s.agent?.joined &&
      get("project", p.id)?.url === p.url &&
      !now.agent?.revoked && now.agent?.connected !== false && quiet()
  }
  for (const c of candidates) {
    const start = live(c)
    if (!start || start.f.asleep || !available()) continue
    const old = start.e
    // A crash can leave the checkout verified but the server still awake.
    // Repeat the ordinary backup and spend only the remaining read budget.
    const interrupted = old?.stage === "sleep" && !!interruptedCycle && old.cycle === interruptedCycle
    if (old && (!interrupted && (old.stage !== "capture" && old.stage !== "backup" || old.reason) ||
        !Number.isInteger(old.reads) || old.reads < 0 || old.reads > 3)) continue
    const prior = old?.stage === "backup" || interrupted ? old : undefined
    const until = Math.min(deadline, prior?.deadline ?? deadline)
    let reads = prior?.reads ?? 0
    // The original two-turn API also serves read-only checkout inspections
    // outside retirement. Those calls have no rental cycle to consume.
    const inspection = !s.rented?.sleepCycle && !old && !start.f.turns
    let expected = digest(old ?? null)
    const current = () => {
      const a = live(c)
      if (a && available() && digest(a.e ?? null) === expected) return a
    }
    const guard = () => {
      if (!current() || Date.now() >= until) throw new Error(incomplete)
    }
    let reason = incomplete
    while (reads < 3 && Date.now() < until) {
      const a = current()
      if (!a) break
      const reservation: RepairEvidence = { attempt: c.attempt, rental: c.rental, seal: c.seal,
        cycle, stage: "backup", reads: ++reads, deadline: until }
      if (!inspection) {
        expected = digest(reservation)
        if (!await write(a.t, reservation, a.f, until - Date.now())) break
      }
      const { f, run } = a
      const result = await readRepair(async () => {
        guard()
        return probeRepair(s, p, run, f.author, f.authorEnd, f.runId, f.turns, f, guard, Math.min(15_000, until - Date.now()))
      })
      const after = current()
      if (!after || Date.now() >= until) break
      if (result.transient) {
        reason = "The worker connection was lost while checking the saved repair."
        continue
      }
      const copy = result.value
      if (!copy || copy.saved !== f.saved || copy.checkout !== f.checkout || copy.history !== f.history) {
        reason = "The terminal history, clean checkout or saved repair revision could not be verified."
        break
      }
      const request: RepairEvidence = { ...reservation, stage: "sleep", reason: pendingSleep, verified: true }
      expected = digest(request)
      if (await write(after.t, request, after.f, until - Date.now()) && current() && Date.now() < until)
        verified.push(ticket(c, cycle))
      break
    }
    const left = current()
    if (left && !inspection && left.e?.stage !== "sleep")
      await write(left.t, { attempt: c.attempt, rental: c.rental, seal: c.seal, stage: "backup", cycle, reads, reason })
  }
  return verified
}

export function recordRepairSleep(s: Server, verified?: string[]) {
  const now = get("server", s.id), r = now?.rented
  if (!now || !r?.idle_since || r.state !== "asleep" || r.why || rentalIdentity(now) !== rentalIdentity(s) ||
      (r.sleepCycle && (s.rented?.state !== "asleep" || s.rented.idle_since !== r.idle_since)) ||
      r.sleepCycle !== s.rented?.sleepCycle || (!r.sleepCycle && !verified)) return
  const asleep = r.idle_since, proof = r.sleepCycle ? r.sleepProof : verified
  return Promise.all(repairCandidates(s).map(c => {
    const a = live(c), e = a?.e
    if (!a || a.f.asleep || e?.stage !== "sleep" || !e.verified || !e.cycle || e.seal !== c.seal ||
        (r.sleepCycle && e.cycle !== r.sleepCycle) || !proof?.includes(ticket(c, e.cycle))) return
    return write(a.t, { ...e, stage: "removal", reason: pendingRemoval, confirmed: undefined }, { ...a.f, asleep })
  }))
}

export function recordRepairRemoval(s: Server) {
  const now = get("server", s.id), r = s.rented
  if (!r || (r.state !== "asleep" && r.state !== "leaving") || r.why || !r.idle_since ||
      !now || now.rented?.state !== "leaving" || now.rented.why || rentalIdentity(now) !== rentalIdentity(s) ||
      now.rented.sleepCycle !== r.sleepCycle || now.rented.idle_since !== r.idle_since) return
  return Promise.all(repairCandidates(s).map(c => {
    const a = live(c), e = a?.e
    if (!a || e?.stage !== "removal" || e.confirmed || !e.verified || !e.cycle || e.seal !== c.seal ||
        (!r.sleepCycle && r.state !== "asleep") ||
        (r.sleepCycle && (e.cycle !== r.sleepCycle || !now.rented?.sleepProof?.includes(ticket(c, e.cycle)))) || a.f.asleep !== r.idle_since) return
    const removed = Date.now()
    return write(a.t, { ...e, confirmed: removed, reason: undefined }, { ...a.f, removed })
  }))
}
