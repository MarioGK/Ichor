/** Server-only. The executor supplies typed effects and an independent read-back.
 * Immutable rows separate ownership, durable evidence and the final receipt. */
import { isDeepStrictEqual } from "node:util"
import { onlyChatSince } from "../project-revision.ts"
import { deviceValue } from "../admin-device-protocol.ts"
import { preferenceField } from "../capabilities/personal.ts"
import { authorized } from "../capabilities/access.ts"
import { registry } from "../capabilities/registry.ts"
import type { Context } from "../capabilities/types.ts"
import { confirmPrivate, createPrivateOnce, privateRevision, privateTable } from "../private-store.ts"
import { confirmWrite, documentRevision, newId } from "../store.ts"
import type { AdminBinding } from "./binding.ts"
import { policyGrant } from "../policies/execute.ts"
import { parseRequest, quietEndpoints } from "./input.ts"
import { writtenRevision } from "../write-revision.ts"
import type { Kind } from "../types.ts"

export type AdminTarget = { kind: Kind; id: string } | { ns: string; id: string }
export type AdminPhase = "prepared" | "applying" | "verified" | "conflicted" | "uncertain" | "reversed"
type Value = string | number | boolean | null | readonly Value[] | { readonly [key: string]: Value }
export type AdminIntent = {
  requestId: string
  /** Canonical typed request digest supplied by the executor. */
  identity: string
  source: "human" | "god" | "policy"
  turn: string
  origin?: string
  policy?: string
  undoOf?: string
  items: readonly {
    id: string
    target?: string
    resource: AdminTarget
    revision: number
    before?: unknown
    after?: unknown
    reversible?: boolean
  }[]
}
type Item = {
  id: string; target?: string; resource: string; revision: number
  before?: Value; after?: Value; inverse?: Value
}
type Intent = {
  operationId: string; requestId: string; identity: string; actor: string; workspace?: string
  source: AdminIntent["source"]; turn: string; origin?: string; policy?: string
  reason: "requested" | "policy" | "undo"; undoOf?: string; at: number; items: Item[]
}
type Outcome =
  | { phase: "verified"; revision: number; pair?: { second: number; saved: string; binding: string }; at: number; evidence: "confirmed-write-and-readback" }
  | { phase: "conflicted"; revision?: never; at: number; evidence: "guard-refused" }
export type AdminRecord = Omit<Intent, "items"> & {
  items: (Item & { phase: AdminPhase; result?: Outcome; reversedBy?: string; attempts: number })[]
}

const intents = "admin_intent", claims = "admin_claim", evidence = "admin_evidence"
const receipts = "admin_receipt", attempts = "admin_attempt", reversals = "admin_reversed"
const rows = privateTable<Intent>(intents)
const hash = (value: unknown) => new Bun.CryptoHasher("sha256").update(JSON.stringify(value)).digest("hex")
const key = (op: string, index: number) => op + "." + index
const resourceKey = (r: AdminTarget) => hash("ns" in r ? ["private", r.ns, r.id] : ["public", r.kind, r.id])
const unavailable = () => new Error("Administration change unavailable. Review the setting again.")
const active = new Set<string>()
export const adminRevision = (r: AdminTarget) => "ns" in r ? privateRevision(r.ns, r.id) : documentRevision(r.kind, r.id)
const confirm = (r: AdminTarget) => "ns" in r ? confirmPrivate(r.ns, r.id) : confirmWrite(r.kind, r.id)

async function once<T extends Record<string, unknown>>(ns: string, id: string, value: T) {
  try {
    const winner = await createPrivateOnce(ns, id, value)
    await confirmPrivate(ns, id)
    return winner
  } catch { throw unavailable() }
}

export function permittedRecord(c: Context, row: Intent) {
  return row.actor === c.me.id && row.workspace === c.project?.id && row.items.every(item => {
    const entry = registry.find(e => e.id === item.id)
    return entry && (entry.scope !== "device" || !!c.device && row.origin === hash(c.device)) &&
      authorized(c, entry, item.target, "change")
  })
}

function count(k: string) {
  let n = 0
  while (n < 3 && privateTable(attempts).has(key(k, n))) n++
  return n
}

function pairBinding(row: Intent, revision: number, second: number, saved: string) {
  return hash([row.operationId, row.identity, row.items.map(x => [x.id, x.resource, x.revision, x.before, x.after]),
    revision, second, saved])
}

// One immutable proof and receipt serve both items. A scalar or truncated
// proof at the same key must never certify either endpoint.
function complete(row: Intent, proof: Outcome) {
  if (proof.phase !== "verified" || !(proof.revision > row.items[0]!.revision)) return false
  const pair = proof.pair
  return !!pair && Number.isSafeInteger(proof.revision) && Number.isSafeInteger(pair.second) &&
    pair.second > row.items[1]!.revision && /^[a-f0-9]{64}$/.test(pair.saved) &&
    proof.evidence === "confirmed-write-and-readback" &&
    pair.binding === pairBinding(row, proof.revision, pair.second, pair.saved)
}

function record(row: Intent): AdminRecord {
  return structuredClone({ ...row, items: row.items.map((item, i) => {
    const paired = quietEndpoints(row.items)
    const k = key(row.operationId, paired ? 0 : i)
    let result = privateTable<Outcome>(receipts).get(k)
    if (paired && result?.phase === "verified") {
      if (!complete(row, result)) result = undefined
      else if (i) result = { ...result, revision: result.pair!.second }
    }
    const reversedBy = privateTable<{ operation: string }>(reversals).get(k)?.operation
    const phase: AdminPhase = reversedBy && (!paired || result?.phase === "verified") ? "reversed" : result?.phase ??
      (privateTable("admin_uncertain").has(k) ? "uncertain" : privateTable(claims).has(k) ? "applying" : "prepared")
    return { ...item, phase, result, reversedBy, attempts: count(k) }
  }) })
}

export function getAdmin(c: Context, operationId: string) {
  const row = rows.get(operationId)
  if (c.audience === "private" && row && permittedRecord(c, row)) return record(row)
}

export function listAdmin(c: Context) {
  if (c.audience !== "private") return []
  return rows.all().filter(row => permittedRecord(c, row)).sort((a, b) => b.at - a.at).map(record)
}

// Only retain a workspace proposal that passes both the bounded, secret-free
// request parser and its own field validator. Never persist an observation.
function workspaceValue(c: Context, item: AdminIntent["items"][number], value: unknown): Value | undefined {
  const { id, target } = item
  const entry = registry.find(e => e.id === id)
  if (entry?.adapter.intent.kind !== "workspace" || !item.reversible) return
  try {
    const x = parseRequest({ requestId: "receipt", changes: [{ id, ...(target && { target }), value }] }).changes[0]!
    if (entry.adapter.validate(c, x).ok) return x.value as Value
  } catch { /* Unrepresentable values cannot authorize Undo. */ }
}

function safe(id: string, value: unknown): Value | undefined {
  const field = preferenceField(id)
  if (field) return deviceValue(field, value) ? value : undefined
  if (value === null || typeof value === "boolean" || typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value === "string" && registry.find(e => e.id === id)?.choices.some(choice => choice.value === value)) return value
}

export async function beginAdmin(c: Context, input: AdminIntent, binding?: AdminBinding): Promise<AdminRecord> {
  const grant = binding && policyGrant(binding)
  if (input.source === "policy" || input.policy !== undefined || grant) {
    const item = input.items[0]
    if (!grant || input.source !== "policy" || input.policy !== grant.policy || input.undoOf ||
        input.requestId !== grant.requestId || input.turn !== grant.requestId || input.items.length !== 1 ||
        !item || item.id !== grant.change.id || item.target !== grant.change.target ||
        item.revision !== grant.write.revision || item.before !== grant.write.previous ||
        item.after !== grant.change.value || !item.reversible || !("kind" in item.resource) ||
        item.resource.kind !== "project" || item.resource.id !== c.project?.id) throw unavailable()
    grant.check(c, grant.change)
  }
  if (!input.items.length || !input.requestId || !input.turn || !/^[a-f0-9]{64}$/.test(input.identity) ||
      !["human", "god", "policy"].includes(input.source) || input.undoOf && !/^[a-f0-9]{64}$/.test(input.undoOf)) throw unavailable()
  if (input.items.length > 1 && input.items.some(x => preferenceField(x.id))) {
    if (!quietEndpoints(input.items) || input.items.every(x => x.before === x.after) || !c.device || c.audience !== "private" ||
      !input.items.every(x => "ns" in x.resource && x.resource.ns === "admin_device" &&
        x.resource.id === c.device + "." + preferenceField(x.id) &&
        safe(x.id, x.before) !== undefined && safe(x.id, x.after) !== undefined)) throw unavailable()
  }
  const requestId = hash(input.requestId)
  const operationId = hash([c.me.id, requestId])
  const items = input.items.map(item => {
    const entry = registry.find(e => e.id === item.id)
    if (!entry || !authorized(c, entry, item.target, "change") ||
        !Number.isSafeInteger(item.revision) || item.revision < 0) throw unavailable()
    const retain = (value: unknown) => entry.adapter.intent.kind === "workspace" && item.reversible
      ? workspaceValue(c, item, value) : safe(item.id, value)
    const before = retain(item.before), after = retain(item.after)
    if (grant && (before === undefined || after === undefined)) throw unavailable()
    return { id: item.id, target: item.target ?? (entry.scope === "quest" ? c.quest?.id : undefined),
      resource: resourceKey(item.resource), revision: item.revision, before, after,
      inverse: item.reversible && after !== undefined ? before : undefined }
  })
  const candidate: Intent = {
    operationId, requestId, actor: c.me.id, workspace: c.project?.id, source: input.source,
    turn: hash(input.turn), origin: c.device ? hash(c.device) : input.origin ? hash(input.origin) : undefined,
    policy: input.policy ? hash(input.policy) : undefined, undoOf: input.undoOf,
    reason: input.undoOf ? "undo" : input.policy ? "policy" : "requested",
    identity: hash(input.identity), at: Date.now(), items,
  }
  const winner = await once(intents, operationId, candidate)
  if (!isDeepStrictEqual(winner, JSON.parse(JSON.stringify({ ...candidate, at: winner.at }))) ||
      !permittedRecord(c, winner)) throw unavailable()
  return record(winner)
}

export function unchangedForUndo(resource: AdminTarget, verified: number | undefined, revision: number) {
  return verified === revision || verified !== undefined && "kind" in resource && resource.kind === "project" &&
    onlyChatSince(resource.id, verified, revision)
}

function inverseMatches(row: Intent, i: number, resource: AdminTarget) {
  if (!row.undoOf) return true
  const original = rows.get(row.undoOf), item = row.items[i]!
  if (!original || original.actor !== row.actor || original.workspace !== row.workspace) return false
  const old = record(original).items[i]
  return old?.phase === "verified" && old.inverse !== undefined && isDeepStrictEqual(old.inverse, item.after) &&
    isDeepStrictEqual(old.after, item.before) && old.resource === item.resource && old.id === item.id &&
    old.target === item.target && unchangedForUndo(resource, old.result?.revision, item.revision)
}

async function finish(row: Intent, i: number, outcome: Outcome) {
  const k = key(row.operationId, i)
  const saved = await once(receipts, k, outcome)
  if (saved.phase === "verified" && row.undoOf) {
    await once(reversals, key(row.undoOf, i), { operation: row.operationId })
  }
}

export type AdminEffect = {
  resource: AdminTarget
  quiet?: { second: AdminTarget; saved(): string }
  /** Recheck exact preview, authority and confirmation synchronously before dispatch. */
  ready(): boolean
  /** Only a guarded writer can prove it never reached its synchronous save. */
  refused?(): boolean
  apply(): void | Promise<void>
  verify(): boolean | Promise<boolean>
}

// A target remains locked across a restart, even if a writer already changed
// its revision. Only a durable terminal receipt permits a successor.
async function acquire(resource: string, k: string) {
  const table = privateTable<{ k: string }>("admin_target")
  let slot = resource
  for (;;) {
    const owner = table.get(slot) ?? await once("admin_target", slot, { k })
    if (owner.k === k) return true
    if (!privateTable(receipts).has(owner.k)) return false
    slot = hash([resource, owner.k])
  }
}

/** Only the winning invocation can dispatch. An interrupted claim is never reissued. */
export async function advanceAdmin(c: Context, operationId: string, i: number, effect: AdminEffect): Promise<AdminRecord> {
  if (!Number.isSafeInteger(i) || i < 0) throw unavailable()
  const resource = structuredClone(effect.resource)
  const row = rows.get(operationId), item = row?.items[i]
  if (!row || !item || !permittedRecord(c, row) || item.resource !== resourceKey(resource)) throw unavailable()
  const paired = quietEndpoints(row.items)
  const second = effect.quiet && structuredClone(effect.quiet.second)
  if (paired ? i !== 0 || !second || row.items[1]!.resource !== resourceKey(second) : !!second) throw unavailable()
  const k = key(operationId, i), nonce = newId()
  if (active.has(k)) return record(row)
  active.add(k)
  try {
    const claim = await once(claims, k, { nonce })
    if (claim.nonce !== nonce) {
      const proof = privateTable<Outcome>(evidence).get(k)
      if (proof && !privateTable(receipts).has(k) && count(k) < 3) await reconcile(row, i, count(k))
    } else {
      const locked = await acquire(item.resource, k) && (!second || await acquire(row.items[1]!.resource, k))
      if (second) await confirm(second)
      await confirm(resource)
      if (!locked || second && (!inverseMatches(row, 1, second) || adminRevision(second) !== row.items[1]!.revision) ||
          !inverseMatches(row, i, resource) || !permittedRecord(c, row) ||
          adminRevision(resource) !== item.revision || effect.ready() !== true) {
        await finish(row, i, { phase: "conflicted", at: Date.now(), evidence: "guard-refused" })
      } else if (second && effect.quiet) {
        await effect.apply()
        if (!await effect.verify() || !permittedRecord(c, row) || !("ns" in resource) || !("ns" in second) ||
          adminRevision(resource) !== item.revision || adminRevision(second) !== row.items[1]!.revision) throw unavailable()
        // These are private concurrency markers, never browser mutations or
        // independent evidence. Both must settle before publishing one proof.
        const saved = effect.quiet.saved()
        const mark = (r: { ns: string; id: string }) => {
          privateTable(r.ns).set(r.id, { operation: operationId, at: Date.now() })
          return adminRevision(r)
        }
        const revision = mark(resource), other = mark(second)
        await Promise.all([confirm(resource), confirm(second)])
        if (revision !== adminRevision(resource) || other !== adminRevision(second)) throw unavailable()
        const binding = pairBinding(row, revision, other, saved)
        const proof = await once<Outcome>(evidence, k, { phase: "verified", revision, at: Date.now(),
          evidence: "confirmed-write-and-readback", pair: { second: other, saved, binding } })
        if (!complete(row, proof)) throw unavailable()
        await finish(row, i, proof)
      } else {
        const revision = await writtenRevision("ns" in resource
          ? { store: "private", collection: resource.ns, id: resource.id }
          : { store: "public", collection: resource.kind, id: resource.id }, async () => {
            try { await effect.apply() }
            catch (error) {
              if (row.source !== "policy" || !effect.refused?.()) throw error
            }
          })
        if (!revision && row.source === "policy" && effect.refused?.()) {
          await finish(row, i, { phase: "conflicted", at: Date.now(), evidence: "guard-refused" })
          return record(row)
        }
        await confirm(resource)
        if (!revision || revision <= item.revision || (await effect.verify()) !== true || revision !== adminRevision(resource)) throw unavailable()
        const proof = await once<Outcome>(evidence, k, { phase: "verified", revision, at: Date.now(), evidence: "confirmed-write-and-readback" })
        await finish(row, i, proof)
      }
    }
  } catch {
    if (privateTable(claims).has(k)) await once("admin_uncertain", k, { at: Date.now() })
    throw unavailable()
  } finally { active.delete(k) }
  if (!permittedRecord(c, row)) throw unavailable()
  return record(row)
}

async function reconcile(row: Intent, i: number, attempt: number) {
  const k = key(row.operationId, i), nonce = newId()
  if ((await once(attempts, key(k, attempt), { nonce })).nonce !== nonce) return
  const proof = privateTable<Outcome>(evidence).get(k)
  if (proof?.phase === "verified" && proof.revision && proof.revision > row.items[i]!.revision &&
    (!quietEndpoints(row.items) || complete(row, proof)))
    await finish(row, i, proof)
  else await once("admin_uncertain", k, { at: Date.now() })
}

/** Called only after both snapshots have loaded. Repair receipts, never replay effects. */
export async function recoverAdmin() {
  for (const row of rows.all()) for (const [i, item] of record(row).items.entries()) {
    if (i && quietEndpoints(row.items)) continue
    const k = key(row.operationId, i)
    if (active.has(k) || item.attempts >= 3 || item.phase === "prepared" || item.phase === "reversed" ||
        item.phase === "conflicted" || item.phase === "verified" && (!row.undoOf ||
          privateTable(reversals).has(key(row.undoOf, i)))) continue
    active.add(k)
    try {
      await reconcile(row, i, item.attempts)
    } catch { /* A missing receipt remains unresolved. Never log adapter or storage errors. */ }
    finally { active.delete(k) }
  }
}

export async function startAdminRecovery() {
  await recoverAdmin()
  const { recoverPolicies } = await import("../policies/execute.ts")
  await recoverPolicies()
}
