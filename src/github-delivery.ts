/** A signed delivery is accepted only after its private receipt has a known winner. */
import { createPrivateOnce, privateTable } from "./private-store.ts"

type Receipt = { id: string; at: number; claim?: string }
type Push = { repo: string; ref: string; commit: string; subject: string }
type Event = { kind: "push"; push: Push } | { kind: "installation" | "ignored" }

const record = (x: unknown): x is Record<string, unknown> => !!x && typeof x === "object" && !Array.isArray(x)

/** Parse before reserving the delivery ID, including the fields the listener will use. */
export function githubEvent(name: string, body: Uint8Array, form: boolean): Event | undefined {
  if (!/^[a-z][a-z0-9_]*$/.test(name)) return
  let x: unknown
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(body)
    const payload = form ? new URLSearchParams(text).getAll("payload") : [text]
    if (payload.length !== 1) return
    x = JSON.parse(payload[0]!)
  } catch { return }
  if (!record(x)) return
  if (name.startsWith("installation")) {
    if (typeof x.action !== "string" || !x.action.trim()) return
    return { kind: "installation" }
  }
  if (name !== "push") return { kind: "ignored" }
  const repo = record(x.repository) ? x.repository.full_name : undefined
  const { ref, after, deleted, head_commit: head } = x
  if (typeof repo !== "string" || !/^[\w.-]+\/[\w.-]+$/.test(repo)
    || typeof ref !== "string" || !/^refs\/[^\s/]+\/\S+$/.test(ref)
    || typeof after !== "string" || !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/.test(after)
    || (deleted !== undefined && typeof deleted !== "boolean")
    || (head != null && (!record(head) || (head.message !== undefined && typeof head.message !== "string")))) return
  if (deleted) return { kind: "ignored" }
  if (/^0+$/.test(after)) return
  const subject = record(head) && typeof head.message === "string" ? head.message.slice(0, 200).split("\n")[0]! : ""
  return { kind: "push", push: { repo, ref, commit: after, subject } }
}

const receipts = privateTable<Receipt>("github_events")
const active = new Map<string, Promise<boolean>>()
const uncertain = new Map<string, Receipt>()
const week = 7 * 24 * 3_600_000
let sweepAt = 0
function valid(row: Receipt, id: string) {
  return row.id === id && Number.isSafeInteger(row.at) && row.at > 0
    && (row.claim === undefined || (typeof row.claim === "string" && row.claim.length > 0))
}

async function reserve(id: string) {
  const now = Date.now()
  if (now >= sweepAt) {
    sweepAt = now + 60_000
    for (const [key, row] of uncertain) if (row.at < now - week && !active.has(key)) uncertain.delete(key)
    receipts.delWhere((row, key) => valid(row, key) && row.at < now - week && !active.has(key) && !uncertain.has(key))
  }
  // The nonce distinguishes two processes even when their clocks agree. Keep
  // it on an inconclusive read so a redelivery can recover this process's
  // committed Create. A live event alone is never proof of persistence.
  const candidate = uncertain.get(id) ?? { id, at: now, claim: crypto.randomUUID() }
  uncertain.set(id, candidate)
  const winner = await createPrivateOnce("github_events", id, candidate)
  if (!valid(winner, id)) throw new Error("Invalid delivery receipt")
  uncertain.delete(id)
  return winner.claim === candidate.claim
}

/** Concurrent copies share a verdict, including uncertainty. Only the first may dispatch. */
export async function claimDelivery(id: string) {
  const inflight = active.get(id)
  if (inflight) {
    await inflight
    return false
  }
  const result = reserve(id)
  active.set(id, result)
  try { return await result } finally { active.delete(id) }
}
