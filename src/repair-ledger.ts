import { privateTable } from "./private-store.ts"
import type { RepairDiagnosis } from "./repair-policy.ts"
import { hide } from "./secret.ts"
import { get } from "./store.ts"
import type { Quest } from "./types.ts"

type Outcome = "sent" | "cancelled" | "uncertain"
type Attempt = {
  token: string
  wake?: number
  detail: string
  outcome: "pending" | Exclude<Outcome, "cancelled">
}
type Incident = {
  progress: number
  legacy: string[]
  attempts: Attempt[]
  cancelled: string[]
}

const limit = 3
const incidents = privateTable<Incident>("repair_ledger")
// Ichor has one engine. Only that process can still be delivering a pending intent.
const active = new Map<string, { id: string; token: string; snapshot: Quest }>()
const digest = (value: string) => new Bun.CryptoHasher("sha256").update(value).digest("hex")
const identity = (q: Quest, d: RepairDiagnosis) => digest(JSON.stringify([q.project, q.id, d.key]))
const safe = (s: string) => hide(s)
  .replace(/\b(bearer\s+|(?:password|secret|token|api[_-]?key)["']?\s*[:=]\s*["']?)[^\s"']+/gi, "$1(hidden)")
  .replace(/\s+/g, " ").trim().slice(0, 240)

function progressOf(q: Quest) {
  return (q.events ?? []).reduce((at, e) =>
    e.what === "passed" || e.what === "delivered" ? Math.max(at, e.at) : at, 0)
}

// The short log and reason totals describe the same attempts. A reconnect was
// historically written as an "error" wait, even with a transport diagnosis.
function legacyHistory(q: Quest, d: RepairDiagnosis, row: Incident) {
  const help = q.help
  if (!help) return row.legacy
  const matches = (key: string) => key === d.key || key === d.cause || d.key.startsWith(key + ":")
    || (key === "error" && /reconnect|connection|transport|network|ECONN|ETIMEDOUT|EAI_AGAIN/i.test(d.key + " " + d.cause))
  const reasons = help.reasons.filter(r => matches(r.key))
  const tried = (help.tried ?? []).filter(t => !t.lost && (
    t.key ? matches(t.key) : help.reasons.length === 1 && reasons.length === 1
  ))
  const recent = tried.filter(t => !row.progress || t.at > row.progress)
  // A repair may also have been logged by the existing wake handler.
  const mirrored = new Set(row.attempts.map(a => a.wake))
  const actions = recent.filter(t => !mirrored.has(t.n)).map(t => safe([t.do, t.text].join(" ")))
  const total = reasons.reduce((n, r) => n + r.tries, 0)
  const count = Math.min(limit, Math.max(actions.length, total - (tried.length - actions.length)))
  while (actions.length < count) actions.unshift("Earlier recovery attempt")
  return actions.length > row.legacy.length ? actions.slice(-limit) : row.legacy
}

function current(q: Quest, d: RepairDiagnosis) {
  if (get("quest", q.id) !== q || !d.key.trim()) return
  const id = identity(q, d)
  const saved = incidents.get(id)
  const progress = progressOf(q)
  const row: Incident = saved && saved.progress >= progress ? saved
    : { progress, attempts: [], cancelled: [], legacy: [] }
  const owner = active.get(q.id)
  const abandoned = (a: Attempt) => a.outcome === "pending" && (owner?.id !== id || owner.token !== a.token)
  const legacy = legacyHistory(q, d, row)
  if (row.attempts.some(abandoned) || legacy !== row.legacy || (saved && saved !== row)) {
    return incidents.set(id, {
      ...row, legacy,
      attempts: row.attempts.map(a => abandoned(a)
        ? { ...a, outcome: "uncertain" as const } : a),
    })
  }
  return row
}

const full = (row: Incident) => row.legacy.length + row.attempts.length >= limit

export function reserveRepair(q: Quest, d: RepairDiagnosis, token: string): boolean {
  if (!token.trim() || active.has(q.id)) return false
  const row = current(q, d)
  const hash = digest(token)
  if (!row || full(row) || row.cancelled.includes(hash) || row.attempts.some(a => a.token === hash)) return false
  const id = identity(q, d)
  const detail = [d.cause, d.evidence, d.action].map(safe).join(" — ")
  const attempt: Attempt = { token: hash, wake: q.help?.n, detail, outcome: "pending" }
  incidents.set(id, { ...row, attempts: [...row.attempts, attempt] })
  active.set(q.id, { id, token: hash, snapshot: q })
  return true
}

// The question writer replaces the quest exactly once to persist its intent.
// Keep every later write (including a racing answer) invalidating the send.
export function bindRepairQuestion(before: Quest, saved: Quest, d: RepairDiagnosis, token: string): boolean {
  const request = saved.questions?.find(x => x.state === "closed" && x.why === "System repair pending")
  if (!request || request.sent || request.answer !== undefined || !("atRunCount" in request)
    || token !== `agent:${request.id}:${request.atRunCount}`) return false
  const owner = active.get(before.id)
  if (!owner || owner.snapshot !== before || owner.id !== identity(saved, d) || owner.token !== digest(token)
    || get("quest", before.id) !== saved) return false
  owner.snapshot = saved
  return true
}

export function pendingRepair(q: Quest, d: RepairDiagnosis, token: string): boolean {
  const row = current(q, d)
  // A fresh lookup after an owner answer cannot authorize the old send either.
  return active.get(q.id)?.snapshot === q && !!row?.attempts.some(a => a.outcome === "pending" && a.token === digest(token))
}

export function finishRepair(q: Quest, d: RepairDiagnosis, token: string, outcome: Outcome): void {
  // Delivery can itself replace the quest. Finalize only the original intent,
  // never write the caller's old snapshot back over a newer record.
  const id = identity(q, d)
  const hash = digest(token)
  const owner = active.get(q.id)
  if (owner?.id !== id || owner.token !== hash) return
  const row = incidents.get(id)
  active.delete(q.id)
  const attempt = row?.attempts.find(a => a.token === hash && a.outcome === "pending")
  if (!row || !attempt) return
  if (outcome === "cancelled") {
    incidents.set(id, { ...row, attempts: row.attempts.filter(a => a !== attempt), cancelled: [...row.cancelled, hash] })
  } else {
    incidents.set(id, { ...row, attempts: row.attempts.map(a => a === attempt ? { ...a, outcome } : a) })
  }
}

export function repairExhausted(q: Quest, d: RepairDiagnosis): boolean {
  const row = current(q, d)
  return !row || full(row)
}

export function repairHistory(q: Quest, d: RepairDiagnosis): readonly string[] {
  const row = current(q, d)
  return row ? [...row.legacy, ...row.attempts.map(a => `${a.detail} (${a.outcome})`)] : []
}

export function claimEscalation(q: Quest, d: RepairDiagnosis): string {
  const row = current(q, d)
  if (!row || !full(row) || active.has(q.id)) return ""
  return "repair-" + digest(identity(q, d) + ":" + row.progress).slice(0, 40)
}
