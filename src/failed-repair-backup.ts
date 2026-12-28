import { createHash } from "node:crypto"
import type { RepairTurn } from "./engine/repair-turns.ts"
import type { KeptTask } from "./engine/kept.ts"
import { all, get, save } from "./store.ts"
import { run } from "./servers.ts"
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
  turns: FailedRepair["turns"], sealed?: FailedRepair) {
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
  const result = await run(s, failedRepairCheckout, {
    ID: p.id, THREAD: r.thread, BRANCH: r.branch, URL: p.url, RUN_ID: runId,
    AUTHOR: String(author), AUTHOR_END: String(authorEnd), START: String(r.started), END: String(r.ended),
    GIT_OPTIONAL_LOCKS: "0", ...(evidence && { REPAIR_TURNS: evidence, GIT_NO_REPLACE_OBJECTS: "1", GIT_TERMINAL_PROMPT: "0" }),
  }, "", 15_000)
  const m = /^@clean ([0-9a-f]{40}|[0-9a-f]{64}) ([0-9a-f]{64}) ([0-9a-f]{64})$/.exec(result.out.trim())
  if (result.ok && !result.lost && m) return { saved: m[1]!, checkout: m[2]!, history: m[3]!, ...(evidence && { turnsVersion: 1 as const }) }
}

function candidates(s: Server) {
  const rental = rentalIdentity(s)
  return (all("task") as KeptTask[]).filter(t => t.failedRepair?.rental === rental &&
    !t.failedRepair?.removed && t.run?.server === s.id && t.run.ended && (t.state === "stuck" || t.state === "waiting"))
}

// Only successful sleep followed by confirmed deletion of this same disk
// counts. A missing server document or an inventory lookup cannot substitute.
export async function beforeRepairSleep(s: Server) {
  const p = s.rented?.project && get("project", s.rented.project)
  if (!p) return []
  const verified: string[] = []
  for (const t of candidates(s)) {
    const current = get("server", s.id)
    if (!current || current.rented?.state !== "awake" || rentalIdentity(current) !== rentalIdentity(s)) return []
    const f = t.failedRepair!
    if (f.seal !== receiptSeal(f) || (f.turns === undefined ? f.turnsVersion !== undefined : f.turnsVersion !== 1)) continue
    const copy = await probeRepair(s, p, t.run!, f.author, f.authorEnd, f.runId, f.turns, f).catch(() => undefined)
    if (copy && copy.saved === f.saved && copy.checkout === f.checkout && copy.history === f.history)
      verified.push(digest([t.id, receiptSeal(f)]))
  }
  return verified
}

export function recordRepairSleep(s: Server, verified: string[]) {
  const now = get("server", s.id), r = now?.rented
  if (!now || !r?.idle_since || r.state !== "asleep" || r.why || rentalIdentity(now) !== rentalIdentity(s)) return
  for (const t of candidates(s)) {
    const f = t.failedRepair!
    if (verified.includes(digest([t.id, receiptSeal(f)])))
      save("task", { ...t, failedRepair: { ...f, asleep: r.idle_since } } as KeptTask)
  }
}

export function recordRepairRemoval(s: Server) {
  const now = get("server", s.id)
  if (s.rented?.state !== "asleep" || s.rented.why || !s.rented.idle_since ||
      !now || now.rented?.state !== "leaving" || rentalIdentity(now) !== rentalIdentity(s)) return
  for (const t of candidates(s)) {
    const f = t.failedRepair!
    if (f.asleep === s.rented.idle_since)
      save("task", { ...t, failedRepair: { ...f, removed: Date.now() } } as KeptTask)
  }
}
