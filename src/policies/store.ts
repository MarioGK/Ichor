/** Private, append-only policy ledger. A lifecycle decision and a reservation
 * compete for the same next slot. No queued replacement can erase either. */
import { isDeepStrictEqual as equal } from "node:util"
import { parseRequest, validId } from "../admin/input.ts"
import { assertObservedEpisode } from "./episodes.ts"
import type { Change, Context } from "../capabilities/types.ts"
import { MODEL_SPEC_RE, modelRouteAllowed } from "../model-list.ts"
import { unchangedPolicyChoices } from "../project-revision.ts"
import { documentRevision } from "../store.ts"
import { createPrivateOnce, privateTable } from "../private-store.ts"
import type {
  PolicyBudget, PolicyCommand, PolicyEvidence, PolicyHistory, PolicyResult, PolicyTerms, PolicyView,
} from "../policy-protocol.ts"

function check(ok: unknown): asserts ok {
  if (!ok) throw Error("Policy unavailable. Check the terms, limits and current review.")
}

// Reuse the administration boundary for bounded, canonical, secret-free JSON.
function copy<T>(value: T): T {
  return parseRequest({ requestId: "policy", changes: [{ id: "policy", value }] }).changes[0]!.value as T
}
function fields(value: unknown, keys: string) {
  const expected = keys.split(" ")
  check(value && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === expected.length && expected.every(k => Object.hasOwn(value, k)))
}
const day = 86_400_000
function quantity(n: number, max: number, min = 1) {
  check(Number.isSafeInteger(n) && n >= min && n <= max)
}
function route(value: unknown) {
  check(typeof value === "string" && MODEL_SPEC_RE.test(value) && modelRouteAllowed(value))
}

export function validateTerms(input: unknown, project: string): PolicyTerms {
  const t = copy(input) as PolicyTerms
  fields(t, "actions budget conditions cooldownMs durationMs maxActions project" +
    (t?.recoveryMs === undefined ? "" : " recoveryMs"))
  check(validId(project) && t.project === project)
  quantity(t.maxActions, 1000)
  fields(t.budget, "changes usdCents")
  quantity(t.budget.changes, 1000, 0)
  check(t.budget.usdCents === 0)
  quantity(t.durationMs, 365 * day)
  quantity(t.cooldownMs, 365 * day)
  if (t.recoveryMs !== undefined) quantity(t.recoveryMs, 365 * day)
  check(Array.isArray(t.actions) && t.actions.length > 0 && t.actions.length <= 20)
  const fallback = t.actions[0]?.id === "setting.god.models.fallback"
  check(Array.isArray(t.conditions) && t.conditions.length === (fallback ? 1 : 2))
  const quota = t.conditions.find(c => c?.kind === "partyQuotaExhausted")
  const available = t.conditions.find(c => c?.kind === "replacementAvailable")
  check(quota)
  fields(quota, "kind sustainedMs")
  quantity(quota.sustainedMs, 30 * day)
  const seen = new Set<unknown>()
  for (const x of t.actions) {
    fields(x, x?.target === undefined ? "id value" : "id target value")
    check(x.target === undefined || x.target === project)
    if (fallback) {
      check(t.actions.length === 1 && x.value === "ask")
      return { ...t, conditions: [quota] }
    }
    check(x.id === "setting.god.models.party")
    route(x.value)
    check(!seen.has(x.value))
    seen.add(x.value)
  }
  check(available)
  fields(available, "kind")
  return { ...t, conditions: [quota, available] }
}

type Decision = Exclude<PolicyCommand, { action: "inspect" | "undo" }>
type State = Pick<PolicyView, "terms" | "revision" | "status" | "review" | "authorizedAt" | "expiresAt">
export type PolicyReservationInput = {
  policyId: string; revision: number; occurrenceId: string; change: Change; evidence: PolicyEvidence; cost: PolicyBudget
}
export type Reservation = Readonly<{ policyId: string; token: string }>
type Settlement = { result: PolicyResult; operationId?: string }
type Row = {
  workspaceSlot?: number
  actor: string; project: string; id: string; slot: number; nonce: string; at: number; revision: number
} & (
  | { kind: "decision"; command: Decision; state: State; projectRevision?: number }
  | { kind: "reserve"; input: PolicyReservationInput; reviewId: string }
  | { kind: "settle"; token: string; outcome: Settlement }
)
type Entry = Extract<Row, { kind: "reserve" }>
type Ledger = { rows: Row[]; view: PolicyView; entries: Entry[]; outcomes: Map<string, Settlement> }
const namespace = "policy_events"
const rows = privateTable<Row>(namespace)
const slotKey = (id: string, slot: number) => id + "." + slot
const hash = (x: unknown) => new Bun.CryptoHasher("sha256").update(JSON.stringify(x)).digest("hex")
function scope(c: Context) {
  check(c.audience === "private" && c.me.owner === true && !c.me.trying && !c.project?.archived && validId(c.me.id) && c.project &&
    validId(c.project.id) && (!c.quest || c.quest.project === c.project.id))
  return { actor: c.me.id, project: c.project.id }
}

// Keep the original manual configuration boundary private and durable. A
// later review of the same policy revision gets its own independent baseline.
export function reviewedRevision(id: string, reviewId: string) {
  for (const row of rows.all()) {
    if (row.id === id && row.kind === "decision" && row.command.action === "review" &&
        row.state.review?.id === reviewId) return row.projectRevision
  }
}

function read(c: Context, id: string, now: number): Ledger | undefined {
  const { actor, project } = scope(c)
  check(validId(id))
  const events = rows.all().filter(r => r.id === id).sort((a, b) => a.slot - b.slot)
  if (!events.length) return
  let state: State | undefined
  const entries: Entry[] = [], history: PolicyHistory[] = []
  const outcomes = new Map<string, Settlement>()
  let changes = 0, nextAllowedAt: number | null = null
  for (const [i, r] of events.entries()) {
    check(r.slot === i && actor === r.actor && project === r.project)
    const base = { at: r.at, revision: r.revision }
    if (r.kind === "decision") {
      state = r.state
      history.push({ ...base, action: r.command.action })
    } else if (r.kind === "reserve") {
      check(state)
      entries.push(r)
      changes += r.input.cost.changes
      nextAllowedAt = r.at + state.terms.cooldownMs
      history.push({ ...base, action: "reserve", change: r.input.change, evidence: r.input.evidence, result: "pending" })
    } else {
      outcomes.set(r.token, r.outcome)
      history.push({ ...base, action: "settle", ...r.outcome })
    }
  }
  check(state)
  const { terms, expiresAt } = state
  const last = entries.at(-1)
  if (last) nextAllowedAt = Math.max(nextAllowedAt ?? 0, last.at + terms.cooldownMs)
  const view: PolicyView = {
    ...state, id, history, nextAllowedAt, evidence: last?.input.evidence ?? null,
    status: expiresAt !== null && now >= expiresAt ? "expired" : state.status,
    remaining: { actions: Math.max(0, terms.maxActions - entries.length),
      changes: Math.max(0, terms.budget.changes - changes), usdCents: 0 },
  }
  return { rows: events, entries, outcomes, view }
}

function decide(command: Decision, previous: PolicyView | undefined, at: number): State {
  const inactive = { review: null, authorizedAt: null, expiresAt: null }
  if (command.action === "draft") {
    check(!previous)
    return { ...inactive, status: "draft", terms: command.terms, revision: 1 }
  }
  check(previous && previous.revision === command.revision && previous.status !== "revoked")
  const { revision, terms, status, review } = previous
  switch (command.action) {
    case "edit": return { ...inactive, revision: revision + 1, terms: command.terms, status: "draft" }
    case "pause":
    case "revoke":
      return { ...inactive, revision: revision + 1, terms, status: command.action === "pause" ? "paused" : "revoked" }
    case "review":
      check(status !== "active" && equal(validateTerms(terms, command.project), terms))
      return { ...inactive, revision, terms, status: "reviewed", review: { id: crypto.randomUUID(), revision, terms, at } }
    case "authorize":
      check(status === "reviewed" && review && review.id === command.reviewId && review.revision === revision &&
        equal(review.terms, terms) && equal(validateTerms(terms, command.project), terms))
      return { revision, terms, status: "active", review, authorizedAt: at, expiresAt: at + terms.durationMs }
  }
}

function active(ledger: Ledger | undefined, revision: number, now: number) {
  check(ledger && ledger.view.status === "active" && ledger.view.revision === revision)
  const { review, terms, authorizedAt, expiresAt } = ledger.view
  check(review && authorizedAt !== null && now >= authorizedAt && review.revision === revision && equal(review.terms, terms) &&
    equal(validateTerms(terms, ledger.rows[0]!.project), terms) && expiresAt === authorizedAt + terms.durationMs)
  exclusive(terms.project, ledger.view.id, now)
  return review.id
}

function eligible(input: PolicyReservationInput, ledger: Ledger, now: number) {
  const { view } = ledger
  const { occurrenceId, change, cost, evidence: e } = input
  fields(input, "change cost evidence occurrenceId policyId revision")
  check(typeof occurrenceId === "string" && /^[\w.:/-]{1,200}$/.test(occurrenceId))
  fields(cost, "changes usdCents")
  check(cost.changes === 1 && cost.usdCents === 0 && view.remaining.actions && view.remaining.changes &&
    now >= (view.nextAllowedAt ?? 0) && view.terms.actions.some(x => equal(x, change)))
  const party = change.id === "setting.god.models.party"
  fields(e, "exhaustedSince model observedAt" + (party ? " replacement" : ""))
  route(e.model)
  if (party) {
    route(e.replacement)
    check(e.model !== e.replacement && e.replacement === change.value)
  }
  quantity(e.observedAt, now, 0)
  quantity(e.exhaustedSince, e.observedAt, 0)
  assertObservedEpisode(view.terms, occurrenceId, e.model)
  const quota = view.terms.conditions[0]
  check(quota?.kind === "partyQuotaExhausted" && e.observedAt - e.exhaustedSince >= quota.sustainedMs &&
    now - e.observedAt <= 60_000 && e.observedAt >= view.authorizedAt!)
}

// Every non-draft event competes for the same next workspace slot, including
// stops and settlements. Legacy events retain their policy-local keys.
function workspace(project: string) {
  const events = rows.all().filter(r => r.project === project)
  const slots = events.filter(r => r.workspaceSlot !== undefined).sort((a, b) => a.workspaceSlot! - b.workspaceSlot!)
  check(slots.every((r, i) => r.workspaceSlot === i))
  return { events, next: slots.length }
}

function exclusive(project: string, id: string, now: number) {
  const latest = new Map<string, Extract<Row, { kind: "decision" }>>()
  for (const r of workspace(project).events) {
    if (r.kind === "decision" && r.id !== id && (latest.get(r.id)?.slot ?? -1) < r.slot) latest.set(r.id, r)
  }
  for (const { state } of latest.values())
    check(state.status !== "active" || state.expiresAt !== null && state.expiresAt <= now)
}

function availableEpisode(project: string, occurrenceId: string) {
  const { events } = workspace(project)
  const resolved = new Set(events.flatMap(r => r.kind === "settle" && r.outcome.result !== "uncertain" ? [r.token] : []))
  for (const r of events) if (r.kind === "reserve")
    check(resolved.has(r.nonce) && r.input.occurrenceId !== occurrenceId)
}

export function createPolicyStore(clock: () => number = Date.now) {
  // Only the original invocation receives a dispatch handle. Recovery can
  // settle a handle reconstructed from storage, never use it for dispatch.
  const live = new WeakSet<Reservation>()
  function inspect(c: Context, id?: string): PolicyView[] {
    const { actor, project } = scope(c)
    const ids = id === undefined ? new Set(rows.all().filter(r => r.actor === actor && r.project === project).map(r => r.id)) : [id]
    return Array.from(ids, key => {
      const ledger = read(c, key, clock())
      check(ledger)
      return structuredClone(ledger.view)
    })
  }

  async function append(c: Context, id: string, build: (ledger: Ledger | undefined, at: number) => Row | null) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const at = clock(), ledger = read(c, id, at)
      const row = build(ledger, at)
      if (!row) return
      let winner: Row
      try {
        let key = slotKey(id, row.slot)
        if (row.slot > 0) {
          row.workspaceSlot = workspace(row.project).next
          key = "workspace." + hash(row.project) + "." + row.workspaceSlot
        }
        winner = await createPrivateOnce(namespace, key, row)
      } catch { throw Error("Policy storage unavailable. Inspect history before continuing.") }
      if (winner.nonce === row.nonce) return row
      // Re-evaluate against the winning event, including a concurrent stop.
    }
    throw Error("Policy changed. Inspect it again.")
  }
  function decision<A extends Decision["action"]>(action: A) {
    return async (c: Context, input: Extract<Decision, { action: A }>): Promise<PolicyView> => {
      const command: Decision = { ...copy<Decision>(input) }
      const owner = scope(c)
      const projectRevision = documentRevision("project", owner.project)
      check(command.action === action && command.project === owner.project && validId(command.requestId))
      const keys = ["action", "project", "requestId"]
      if (command.action !== "draft") {
        check(validId(command.id) && Number.isSafeInteger(command.revision) && command.revision > 0)
        keys.push("id", "revision")
      }
      if (command.action === "authorize") keys.push("reviewId")
      if (command.action === "draft" || command.action === "edit") {
        keys.push("terms")
        command.terms = validateTerms(command.terms, owner.project)
      }
      fields(command, keys.sort().join(" "))
      const id = command.action === "draft" ? hash([owner.actor, owner.project, command.requestId]) : command.id
      await append(c, id, (ledger, at) => {
        const prior = ledger?.rows.find(r => r.kind === "decision" && r.command.requestId === command.requestId)
        if (prior) {
          check(prior.kind === "decision" && equal(prior.command, command))
          return null
        }
        const state = decide(command, ledger?.view, at)
        if (command.action === "authorize") {
          exclusive(owner.project, id, at)
          const baseline = reviewedRevision(id, command.reviewId)
          check(baseline !== undefined && unchangedPolicyChoices(owner.project, baseline, documentRevision("project", owner.project)))
        }
        return { ...owner, id, at, slot: ledger?.rows.length ?? 0, nonce: crypto.randomUUID(),
          revision: state.revision, kind: "decision", command, state,
          ...(command.action === "review" && { projectRevision }) }
      })
      return inspect(c, id)[0]!
    }
  }

  function assertCurrent(c: Context, reservation: Reservation): true {
    check(live.has(reservation))
    const now = clock(), ledger = read(c, reservation.policyId, now)
    const entry = ledger?.entries.find(r => r.nonce === reservation.token)
    check(ledger && entry && !ledger.outcomes.has(entry.nonce) &&
      active(ledger, entry.revision, now) === entry.reviewId && now >= entry.at &&
      now - entry.input.evidence.observedAt <= 60_000)
    assertObservedEpisode(ledger.view.terms, entry.input.occurrenceId, entry.input.evidence.model)
    return true
  }
  async function reserve(c: Context, raw: PolicyReservationInput): Promise<Reservation> {
    const input = copy(raw)
    const { policyId: id, revision } = input
    const now = clock()
    const reviewId = active(read(c, id, now), revision, now)
    const row = await append(c, id, (ledger, at) => {
      check(ledger && active(ledger, revision, at) === reviewId)
      availableEpisode(ledger.view.terms.project, input.occurrenceId)
      eligible(input, ledger, at)
      return { ...scope(c), id, at, slot: ledger.rows.length, nonce: crypto.randomUUID(),
        revision, kind: "reserve", input, reviewId }
    })
    check(row)
    const reservation = Object.freeze({ policyId: id, token: row.nonce })
    live.add(reservation)
    assertCurrent(c, reservation)
    return reservation
  }
  async function settle(c: Context, reservation: Reservation, value: Settlement) {
    const { policyId: id, token } = reservation
    const outcome = copy(value)
    fields(outcome, outcome.operationId === undefined ? "result" : "operationId result")
    check(["verified", "conflicted", "uncertain"].includes(outcome.result) &&
      (outcome.operationId === undefined || validId(outcome.operationId)))
    await append(c, id, (ledger, at) => {
      const entry = ledger?.entries.find(r => r.nonce === token)
      check(ledger && entry)
      const prior = ledger.outcomes.get(token)
      if (equal(prior, outcome)) return null
      check(!prior || prior.result === "uncertain" && (!prior.operationId || prior.operationId === outcome.operationId))
      return { ...scope(c), id, at, slot: ledger.rows.length, nonce: crypto.randomUUID(),
        revision: entry.revision, kind: "settle", token, outcome }
    })
    live.delete(reservation)
    return inspect(c, id)[0]!
  }
  function recover(c: Context, id?: string) {
    return inspect(c, id).flatMap(view => {
      const ledger = read(c, view.id, clock())!
      return ledger.entries.flatMap(entry => {
        const outcome = ledger.outcomes.get(entry.nonce)
        if (outcome && outcome.result !== "uncertain") return []
        return [{ ...structuredClone(entry.input), reservation: { policyId: view.id, token: entry.nonce },
          operationId: outcome?.operationId, result: outcome?.result ?? "pending" }]
      })
    })
  }
  return { inspect, draft: decision("draft"), edit: decision("edit"), review: decision("review"),
    authorize: decision("authorize"), pause: decision("pause"), revoke: decision("revoke"),
    reserve, assertCurrent, settle, recover }
}

export const policyStore = createPolicyStore()
