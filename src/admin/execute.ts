import { isDeepStrictEqual as equal } from "node:util"
import { onlyChatSince } from "../project-revision.ts"
import { policyGrant } from "../policies/execute.ts"
import { sha } from "../auth.ts"
import { authorized, context, explain } from "../capabilities/read.ts"
import { preview } from "../capabilities/preview.ts"
import { registry } from "../capabilities/registry.ts"
import type { Change, Context, Entry } from "../capabilities/types.ts"
import { looksSecret } from "../secret.ts"
import { automationPaused } from "../store.ts"
import type { AdminItem, AdminRequest, AdminResult } from "../admin-protocol.ts"
import type { Observed, Writer } from "./contracts.ts"
import { adminOrigin, resolveAdmin, type AdminBinding } from "./binding.ts"
import { preferenceField } from "../capabilities/personal.ts"
import { deviceValue } from "../admin-device-protocol.ts"
import { beginAdmin, advanceAdmin, adminRevision, getAdmin, unchangedForUndo, permittedRecord, type AdminRecord, type AdminTarget } from "./journal.ts"
import { workspaceReceipt, workspaceWriters } from "./workspace.ts"
import { hasChangeSchema } from "./mcp-catalog.ts"
import { writers } from "./writers.ts"
import { quietChannel } from "./quiet.ts"
import { parseRequest, quietEndpoints, requireAdmin, validId } from "./input.ts"

const unavailable = "Review the current control and your access, then request a fresh preview."
const failure = (requestId = "", reason = unavailable): AdminResult =>
  ({ requestId, status: "blocked", items: [], reason, undo: false })
const controls = new Map(registry.map(e => [e.id, e]))
const lifetime = 5 * 60_000

function live(binding: AdminBinding) {
  const c = resolveAdmin(binding)
  requireAdmin(!automationPaused && !c.me.trying && c.audience === "private")
  const { origin, source, turn } = adminOrigin(binding)
  requireAdmin(origin && source && turn)
  const who = { actor: c.me.id, workspace: c.project?.id, quest: c.quest?.id, origin, source, turn }
  const key = sha(JSON.stringify([who, c.me.session, c.me.owner, c.project?.projectOwner, c.device]))
  return { c, who, key }
}

function permitted(c: Context, x: Change) {
  const entry = controls.get(x.id)
  requireAdmin(entry && authorized(c, entry, x.target, "change") && entry.adapter.validate(c, x).ok)
  const writer: Writer | undefined = writers.get(x.id)
  requireAdmin(writer && writer.ids.includes(x.id))
  return { entry, writer }
}

function safe<T>(data: T): T {
  const json = JSON.stringify(data)
  requireAdmin(json && json.length <= 131072 && !looksSecret(json) &&
    !/"(?:password|secret|token|apiKey|credential|bearer|session|order)"\s*:|\bbearer\s+\S+/i.test(json))
  return JSON.parse(json)
}

function observed(o: Observed): Observed {
  requireAdmin(typeof o.revision === "string" && o.revision.length && o.revision.length <= 256 &&
    Array.isArray(o.evidence) && o.evidence.every(s => typeof s === "string"))
  return safe({ value: o.value, revision: o.revision, evidence: o.evidence })
}

function projection(c: Context, changes: readonly Change[]) {
  const p = preview(c, changes)
  requireAdmin(!p.blocked.length && p.items.length === changes.length)
  requireAdmin(p.ok || p.unknown.length && p.unknown.every(i => {
    // Some moves can predict admission but not the later engine state.
    if (controls.get(i.id)?.adapter.intent.kind === "move") return i.before.freshness === "fresh"
    // Reservations are never guaranteed. Confirm only the saved fleet setting,
    // keeping the capacity caveat and the full projection in the fingerprint.
    const entry = controls.get(i.id)
    if (entry?.adapter.intent.kind === "fleet" && entry.risk === "consequential")
      return i.before.current !== undefined && i.after.current !== undefined &&
        !equal(i.before.current, i.after.current)
    // A verified saved preference can change even when its effective
    // playback or motion depends on the page. Preserve that uncertainty.
    const field = preferenceField(i.id)
    if (quietEndpoints(changes)) return field && deviceValue(field, i.before.current) &&
      deviceValue(field, i.after.current) && i.after.current === changes.find(x => x.id === i.id)?.value
    return changes.length === 1 && field && deviceValue(field, i.before.current) &&
      deviceValue(field, i.after.current) && i.after.current === changes[0]!.value &&
      i.before.current !== i.after.current
  }) && !p.effects.length)
  const state = (o: { current?: unknown; effective?: unknown; freshness: string; unknown?: string }) =>
    [o.current, o.effective, o.freshness, o.unknown]
  const fingerprint = sha(JSON.stringify([
    p.items.map(i => [i.id, i.target, state(i.before), state(i.after), i.consequences]),
    p.effects.map(i => [i.id, state(i.before), state(i.after)]),
  ]))
  return { p, fingerprint }
}

// The document revision detects change-away-and-back even when a writer's
// logical revision is a digest of the selected value.
function resourceFor(c: Context, entry: Entry, x: Change): AdminTarget {
  if (entry.scope === "device") return { ns: "admin_device", id: c.device + "." + preferenceField(x.id) }
  if (entry.scope === "personal") return { kind: "user", id: c.me.id }
  if (entry.scope === "quest") return { kind: "quest", id: x.target ?? c.quest!.id }
  if (entry.scope === "server") return { kind: "server", id: x.target! }
  if (x.id === "order.schedule" || x.id === "order.habit") {
    const id = (x.value as { id: string }).id
    return { kind: x.id === "order.schedule" ? "schedule" : "habit", id }
  }
  if (entry.scope === "global") return { kind: "settings", id: "main" }
  return { kind: "project", id: c.project!.id }
}

type Step = { fingerprint: string; resource: AdminTarget; revision: number; entry: Entry; writer: Writer; x: Change; before: Observed }
type Plan = {
  binding: AdminBinding
  handedOff?: ReturnType<typeof live>["who"]
  device?: Context
  quietRevision?: string
  request: AdminRequest
  key: string
  steps: Step[]
  fingerprint: string
  result: AdminResult
  undoOf?: string
}
const pending = new Map<string, Plan>()

function current(binding: AdminBinding, key: string, changes: readonly Change[] = [], originalQuest?: string): Context {
  const a = live(binding)
  requireAdmin(a.key === key)
  const quest = originalQuest ?? changes.find(x => controls.get(x.id)?.scope === "quest")?.target
  if (!quest || a.c.quest) return a.c
  requireAdmin(a.c.project)
  // The live binding remains authoritative. A workspace may narrow to a quest
  // only inside that workspace, including when the same number exists elsewhere.
  return context(a.c.me, { project: a.c.project.id, quest, audience: a.c.audience },
    undefined, () => current(binding, key))
}

async function prepare(binding: AdminBinding, request: AdminRequest, undoOf?: string): Promise<Plan> {
  const { key } = live(binding)
  const { changes, requestId } = request
  const c = current(binding, key, changes)
  // Only a journal-backed inverse can proceed without a forward schema.
  requireAdmin(undoOf || changes.every(x => hasChangeSchema(x.id)))
  // Device validation consumes evidence bound to this exact Context. Obtain it
  // from the authenticated reader before asking Q131 for a projection.
  const deviceChange = changes.find(x => controls.get(x.id)?.scope === "device")
  const device = deviceChange ? c : undefined
  const pair = quietEndpoints(changes) ? quietChannel(c, changes, () => current(binding, key, changes)) : undefined
  const baseline = pair ? await pair.read() : undefined
  if (baseline) {
    requireAdmin(device && baseline.some((o, i) => o.value !== changes[i]!.value))
  } else if (deviceChange) {
    const entry = controls.get(deviceChange.id)!, field = preferenceField(entry.id)
    requireAdmin(changes.length === 1 && field && deviceValue(field, deviceChange.value) &&
      authorized(c, entry, deviceChange.target, "change"))
    await writers.get(entry.id)!.read(c, deviceChange)
    current(binding, key, changes)
  }
  const { p, fingerprint } = projection(c, changes)
  const checks = changes.map(x => ({ ...permitted(c, x), x }))
  const steps: Step[] = [], items: AdminItem[] = []
  for (const [index, check] of checks.entries()) {
    const { entry, writer, x } = check
    const fresh = device ?? current(binding, key, changes)
    permitted(fresh, x)
    const resource = resourceFor(fresh, entry, x), revision = adminRevision(resource)
    const before = observed(baseline?.[index] ?? await writer.read(fresh, x))
    const next = current(binding, key, changes)
    policyGrant(binding)?.check(next, x)
    const info = explain(next, x.id, x.target)
    requireAdmin(info?.canChange)
    requireAdmin(revision === adminRevision(resource))
    // The journal claims a document revision. Two writes to that same
    // revision cannot both succeed, so refuse the conflict before either.
    requireAdmin(!steps.some(s => equal(s.resource, resource)))
    steps.push({ ...check, before, resource, revision, fingerprint: pair ? fingerprint : projection(fresh, [x]).fingerprint })
    const item = p.items[index]!
    requireAdmin(pair || !item.noOp || entry.adapter.intent.kind === "move")
    items.push({ id: x.id, target: info.appliesTo, scope: entry.scope, title: info.title,
      status: "preview", before: before.value, proposed: x.value, evidence: before.evidence,
      consequences: [...item.consequences, ...p.effects.map(e => e.id + " effective value changes to " + JSON.stringify(e.after.effective))],
      reason: item.after.unknown ?? "", link: info.link, undo: false })
  }
  requireAdmin(projection(device ?? current(binding, key, changes), changes).fingerprint === fingerprint)
  const confirm = steps.some(s => s.entry.risk === "consequential")
  const origin = adminOrigin(binding)
  const deadline = Date.now() + lifetime
  const expiresAt = origin.source === "policy" ? deadline : Math.min(deadline, origin.expires)
  const result = safe<AdminResult>({ requestId, previewId: crypto.randomUUID(), expiresAt,
    status: confirm ? "confirmation" : "preview", items, undo: false,
    reason: confirm ? "Confirm these exact changes. Earlier changes may remain if a later one fails." : "Ready to apply." })
  return { binding, device, quietRevision: pair?.revision, request, key, steps, fingerprint, result, undoOf }
}

function remember(plan: Plan) {
  for (const [id, item] of pending) if (item.result.expiresAt! <= Date.now()) pending.delete(id)
  requireAdmin(pending.size < 512)
  pending.set(plan.result.previewId!, plan)
  return structuredClone(plan.result)
}

function restricted(binding: AdminBinding, request: AdminRequest): AdminResult | undefined {
  const { c } = live(binding)
  for (const x of request.changes) {
    const entry = controls.get(x.id)
    if (!entry || (entry.risk !== "read" && entry.risk !== "protected")) continue
    const info = explain(c, x.id, x.target)
    requireAdmin(info)
    const reason = entry.risk === "read" ? "This control is read-only. Open it to inspect the current state." :
      "Review this protected step in Ichor. " + info.consequences.join(" ")
    return safe<AdminResult>({ ...failure(request.requestId, reason), items: [{
      id: x.id, scope: info.scope, title: info.title, link: info.link, status: "blocked",
      consequences: info.consequences, reason, evidence: [], undo: false,
    }] })
  }
}

export async function previewAdmin(binding: AdminBinding, changes: readonly Change[], requireReview = false): Promise<AdminResult> {
  const requestId = crypto.randomUUID()
  try {
    const request = parseRequest({ requestId, changes })
    const blocked = restricted(binding, request)
    if (blocked) return blocked
    const plan = await prepare(binding, request)
    if (requireReview && plan.result.status === "preview") {
      plan.result.status = "confirmation"
      plan.result.reason = "Check this interpretation before applying the change."
    }
    return remember(plan)
  } catch { return failure(requestId) }
}

/** Move the server-owned plan once. The page gets no God handle or Context.
 * Presentation is optional and never supplies a target, value or permission. */
export function transferConfirmation(original: AdminBinding, page: AdminBinding, result: AdminResult) {
  const { presentation, ...review } = result
  const plan = review.previewId && pending.get(review.previewId)
  requireAdmin(plan && plan.binding === original && !plan.handedOff &&
    review.status === "confirmation" && equal(review, plan.result) && plan.result.expiresAt! > Date.now() &&
    (!presentation?.kind || presentation.kind === "change"))
  const { who, key } = live(original)
  requireAdmin(who.source === "god" && key === plan.key)
  human(page, original)
  const next = live(page)
  // Never transfer evidence bound to the expired model context. The new
  // page must read the same value and revision again before any write.
  pending.set(plan.result.previewId!, { ...plan, binding: page, key: next.key, handedOff: who,
    device: plan.device ? next.c : undefined })
}

function take(binding: AdminBinding, id: string) {
  requireAdmin(validId(id))
  const plan = pending.get(id)
  requireAdmin(plan && live(plan.binding).key === plan.key)
  if (binding !== plan.binding) human(binding, plan.binding)
  pending.delete(id)
  requireAdmin(plan.result.expiresAt! > Date.now())
  if (plan.handedOff) {
    // Freeze the current persistence revision before the first await. Every
    // subsequent read, journal claim and writer guard still requires it exactly.
    return { ...plan, steps: plan.steps.map(step => {
      const r = step.resource
      if (!("kind" in r) || r.kind !== "project") return step
      const revision = adminRevision(r)
      requireAdmin(revision === step.revision || onlyChatSince(r.id, step.revision, revision))
      return { ...step, revision }
    }) }
  }
  return plan
}

export function cancelAdmin(binding: AdminBinding, id: string): AdminResult {
  try {
    const plan = take(binding, id)
    return { ...failure(plan.request.requestId, "Cancelled."), status: "cancelled" }
  } catch { return failure() }
}

// Validate both live handles at handoff. Afterwards only the exact page binding can take the plan.
function human(binding: AdminBinding, original: AdminBinding) {
  const a = live(binding), b = live(original)
  requireAdmin((original === binding || b.who.source === "god") && a.who.source === "human" && a.who.origin === b.who.origin &&
    a.c.me.session === b.c.me.session && a.c.me.id === b.c.me.id &&
    a.c.project?.id === b.c.project?.id && a.c.device === b.c.device)
}

export async function executeReserved(binding: AdminBinding): Promise<AdminResult> {
  const grant = policyGrant(binding)
  requireAdmin(grant)
  const c = resolveAdmin(binding)
  grant.check(c, grant.change)
  const request = parseRequest({ requestId: grant.requestId, changes: [grant.change] })
  return run(await prepare(binding, request))
}

function sameReading(a: Observed, b: Observed) {
  return a.revision === b.revision && equal(a.value, b.value)
}

function inverse({ writer, before, x }: Step) {
  if (!writer.inverse) return
  try {
    const change = writer.inverse(before, x)
    const checked = parseRequest({ requestId: "inverse", changes: [change] }).changes[0]!
    if (checked.id === x.id && checked.target === x.target) return checked
  } catch { /* A missing safe inverse does not invalidate an observed effect. */ }
}

function scalar(value: unknown) {
  if (value === null || typeof value === "string" || typeof value === "boolean" || typeof value === "number") return value
}

const digest = (x: unknown) => sha(JSON.stringify(x))

/** Shared by private history and idempotent retries. Journal values are
 * deliberately narrower than those displayed in a live preview. */
export function adminReceipt(c: Context, record: AdminRecord): AdminResult {
  requireAdmin(c.audience === "private" && permittedRecord(c, record))
  const items = record.items.map((row): AdminItem => {
    const info = explain(c, row.id, row.target)
    requireAdmin(info?.canChange)
    const verified = row.phase === "verified" || row.phase === "reversed"
    const status = verified ? "verified" : row.phase === "conflicted" ? "conflict" :
      row.phase === "uncertain" ? "uncertain" : row.phase === "prepared" ? "skipped" : "pending"
    return { id: row.id, title: info.title, scope: info.scope, target: info.appliesTo, link: info.link,
      status, before: row.before, proposed: row.after, after: verified ? row.after : undefined,
      consequences: info.consequences, undo: row.phase === "verified" && row.inverse !== undefined,
      reason: row.phase === "reversed" ? "Already undone." : verified ? "Verified against saved state." :
        status === "conflict" ? unavailable : "Check saved state before retrying.",
      evidence: row.result ? [row.result.evidence] : [] }
  })
  const n = items.filter(i => i.status === "verified").length
  const status = n === items.length ? "verified" : n ? "partial" : items.some(i => i.status === "uncertain") ?
    "uncertain" : items.some(i => i.status === "conflict") ? "conflict" : "pending"
  const devicePending = status !== "verified" && items.some(i => i.scope === "device")
  return { requestId: record.requestId, operationId: record.operationId, status, items,
    undo: status === "verified" && items.every(i => i.undo),
    reason: status === "verified" ? "Verified against saved state." : devicePending ?
      "Check Settings on the original device before trying again." : "Review each result before retrying." }
}

function prior(binding: AdminBinding, request: AdminRequest, undoOf?: string, who = live(binding).who) {
  const { c } = live(binding)
  const operationId = digest([c.me.id, digest(request.requestId)])
  const record = getAdmin(c, operationId)
  if (!record) return
  requireAdmin(record.identity === digest(digest([who, request.changes, undoOf])))
  return { ...adminReceipt(c, record), requestId: request.requestId }
}

async function run(plan: Plan, approver?: AdminBinding): Promise<AdminResult> {
  const { binding, request, steps, key, undoOf } = plan
  const { requestId, changes } = request
  const who = plan.handedOff ?? live(binding).who
  const grant = policyGrant(binding)
  if (grant) requireAdmin(!approver && !undoOf && requestId === grant.requestId &&
    steps.length === 1 && workspaceWriters.includes(steps[0]!.writer) && equal(changes, [grant.change]))
  const refresh = () => current(binding, key, changes, who.quest)
  const check = () => {
    if (approver) human(approver, binding)
    requireAdmin(plan.result.expiresAt! > Date.now())
    const fresh = refresh()
    requireAdmin(undoOf || changes.every(x => hasChangeSchema(x.id)))
    grant?.check(fresh, changes[0]!)
    return plan.device ?? fresh
  }
  requireAdmin(approver || plan.result.status !== "confirmation" || grant)
  const paired = quietEndpoints(changes)
  if (paired) requireAdmin(plan.device && plan.quietRevision && (!plan.handedOff || approver) &&
    steps.every(s => s.entry.scope === "device"))
  if (!paired && plan.device && plan.handedOff) {
    const step = steps[0]!
    requireAdmin(approver && steps.length === 1 && step.entry.scope === "device")
    const observation = observed(await step.writer.read(check(), step.x))
    requireAdmin(sameReading(step.before, observation))
  }
  const replay = prior(binding, request, undoOf, who)
  if (replay) return replay
  const exact = () => {
    const c = check()
    requireAdmin(projection(c, changes).fingerprint === plan.fingerprint &&
      steps.every(s => s.revision === adminRevision(s.resource)))
    return c
  }
  // Re-read the full batch before dispatching even the first item.
  const checkPair = async (guard: () => Context) => {
    const channel = quietChannel(guard(), changes, guard)
    const latest = await channel.read(plan.quietRevision)
    requireAdmin(steps.every((s, i) => sameReading(s.before, latest[i]!)))
    return channel
  }
  if (paired) await checkPair(check)
  else for (const s of steps) {
    const latest = observed(await s.writer.read(exact(), s.x))
    requireAdmin(sameReading(s.before, latest))
  }
  let record = await beginAdmin(exact(), {
    requestId, identity: digest([who, changes, undoOf]), undoOf,
    source: who.source, turn: who.turn, origin: who.origin, policy: grant?.policy,
    items: steps.map(s => {
      const back = inverse(s)
      const workspace = s.entry.adapter.intent.kind === "workspace" && back
      return { id: s.x.id, target: s.x.target, resource: s.resource, revision: s.revision,
        before: workspace ? workspace.value : scalar(back ? back.value : s.before.value),
        after: workspace ? workspaceReceipt(s.before, s.x, workspace) : scalar(s.x.value), reversible: !!back }
    }),
  }, binding)
  const { operationId } = record
  const readings = new Map<number, Observed>()
  if (paired) {
    const recheck = () => {
      const c = exact()
      requireAdmin(steps.every(s => permitted(c, s.x).writer === s.writer))
      return c
    }
    let saved: string | undefined
    try {
      record = await advanceAdmin(check(), operationId, 0, {
        resource: steps[0]!.resource,
        quiet: { second: steps[1]!.resource, saved() { requireAdmin(saved); return saved } },
        ready() {
          try { recheck(); return true } catch { return false }
        },
        async apply() {
          const channel = await checkPair(recheck)
          const after = await channel.save()
          requireAdmin(channel.revision)
          saved = digest(channel.revision)
          after.forEach((o, i) => readings.set(i, observed(o)))
        },
        verify() {
          const c = check()
          return steps.every((s, i) => authorized(c, s.entry, undefined, "inspect") &&
            s.writer.verify(s.before, readings.get(i)!, s.x))
        },
      })
    } catch {
      record = getAdmin(refresh(), operationId)!
      requireAdmin(record)
      for (const item of record.items) {
        item.phase = "uncertain"
        delete item.result
      }
    }
  } else for (const [index, step] of steps.entries()) {
    const { x, writer, before, resource, revision, entry } = step
    const recheck = () => {
      const c = check()
      const currentWriter = permitted(c, x).writer
      requireAdmin(currentWriter === writer && adminRevision(resource) === revision)
      if (!index) exact()
      else requireAdmin(projection(c, [x]).fingerprint === step.fingerprint)
      return c
    }
    let dispatched = false
    try {
      // A stop after intent creation must reach the journal's ready guard so
      // the refusal is durable and does not strand the resource lock.
      record = await advanceAdmin(grant ? refresh() : check(), operationId, index, {
        resource,
        refused: grant ? () => !dispatched : undefined,
        ready() {
          try { recheck(); return true } catch { return false }
        },
        async apply() {
          const latest = observed(await writer.read(recheck(), x))
          requireAdmin(sameReading(before, latest))
          await writer.apply(recheck(), x, {
            operation: operationId, recheck,
            beforeSave: grant ? next => {
              requireAdmin(!dispatched)
              grant.check(recheck(), x, next)
              dispatched = true
            } : undefined,
          })
          const c = refresh()
          requireAdmin(authorized(c, entry, x.target, "inspect"))
        },
        async verify() {
          const c = refresh()
          requireAdmin(authorized(c, entry, x.target, "inspect"))
          const after = observed(await writer.read(c, x))
          requireAdmin(authorized(refresh(), entry, x.target, "inspect"))
          if (grant && !dispatched || writer.verify(before, after, x) !== true) return false
          grant?.write.verify()
          readings.set(index, after)
          return true
        },
      })
      refresh()
      if (record.items[index]?.phase !== "verified") break
    } catch {
      const latest = getAdmin(refresh(), operationId)
      requireAdmin(latest)
      // A storage error can leave speculative local evidence. Never present it
      // as a confirmed receipt until the journal has reconciled it.
      record = latest
      const failed = record.items[index]!
      failed.phase = "uncertain"
      delete failed.result
      break
    }
  }
  const result = adminReceipt(refresh(), record)
  result.requestId = requestId
  for (const [i, item] of result.items.entries()) {
    const after = readings.get(i)
    if (item.status === "verified" && after) {
      item.before = steps[i]!.before.value
      item.after = after.value
      item.evidence = after.evidence
    }
  }
  return result
}

export async function confirmAdmin(binding: AdminBinding, previewId: string): Promise<AdminResult> {
  try {
    requireAdmin(live(binding).who.source === "human")
    return await run(take(binding, previewId), binding)
  } catch { return failure() }
}

export async function executeAdmin(binding: AdminBinding, input: AdminRequest): Promise<AdminResult> {
  let requestId = ""
  try {
    const request = parseRequest(input)
    requestId = request.requestId
    if (request.previewId) {
      const plan = pending.get(request.previewId)
      requireAdmin(plan && !plan.handedOff && plan.key === live(binding).key && plan.request.requestId === requestId &&
        equal(plan.request.changes, request.changes) && plan.result.expiresAt! > Date.now())
      if (plan.result.status === "confirmation") return structuredClone(plan.result)
      return await run(take(binding, request.previewId))
    }
    const receipt = restricted(binding, request) ?? prior(binding, request)
    if (receipt) return receipt
    const plan = await prepare(binding, request)
    if (plan.result.status === "confirmation") return remember(plan)
    return await run(plan)
  } catch { return failure(requestId) }
}

export async function undoAdmin(binding: AdminBinding, operationId: string): Promise<AdminResult> {
  try {
    requireAdmin(validId(operationId))
    const { c, key } = live(binding)
    const record = getAdmin(c, operationId)
    requireAdmin(record && adminReceipt(c, record).undo)
    const changes = record.items.map(i => ({ id: i.id, ...(i.target && { target: i.target }), value: i.inverse }))
    const request = parseRequest({ requestId: sha("undo:" + operationId), changes })
    const plan = await prepare(binding, request, operationId)
    if (quietEndpoints(changes)) {
      const result = record.items[0]!.result
      requireAdmin(result?.phase === "verified" && plan.quietRevision &&
        result.pair?.saved === digest(plan.quietRevision) &&
        plan.steps.every((s, i) => s.before.value === record.items[i]!.after))
    }
    requireAdmin(plan.key === key && plan.steps.every((s, i) => unchangedForUndo(s.resource, record.items[i]!.result?.revision, s.revision)))
    if (plan.result.status === "confirmation") return remember(plan)
    return await run(plan)
  } catch { return failure() }
}
