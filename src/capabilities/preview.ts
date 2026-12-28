import { modelList } from "../catalog.ts"
import type { Server } from "../types.ts"
import { authorized } from "./access.ts"
import { workspaceOverlay } from "./workspace.ts"
import { looksSecret } from "../secret.ts"
import { registry } from "./registry.ts"
import { isDeepStrictEqual } from "node:util"
import type { Change, Context, Entry, Observation, Preview } from "./types.ts"

const unsafe = new Set(["__proto__", "constructor", "prototype"])
function invalid(): never { throw new TypeError("Invalid capability proposal.") }

// Only bounded JSON data crosses this boundary. Examine descriptors before reading
// fields so even an in-process caller cannot run a getter while parsing a proposal.
function parseData(input: unknown) {
  let remaining = 65_536, nodes = 4096
  function visit(value: unknown, depth: number): void {
    if (--nodes < 0 || depth > 10) invalid()
    if (typeof value === "string") {
      if (value.length > 8192 || (remaining -= value.length) < 0) invalid()
      return
    }
    if (value === null || typeof value === "boolean" || Number.isFinite(value)) return
    if (typeof value !== "object") invalid()
    const array = Array.isArray(value), proto = Object.getPrototypeOf(value)
    if (array ? proto !== Array.prototype : proto !== null && proto !== Object.prototype) invalid()
    const keys = Reflect.ownKeys(value)
    if (keys.length > 257 || (array && keys.length !== value.length + 1)) invalid()
    for (const key of keys) {
      if (array && key === "length") continue
      if (typeof key !== "string" || unsafe.has(key) || key.length > 256 || (remaining -= key.length) < 0) invalid()
      if (array && (!/^(0|[1-9]\d*)$/.test(key) || Number(key) >= value.length)) invalid()
      const field = Object.getOwnPropertyDescriptor(value, key)
      if (!field?.enumerable || !("value" in field)) invalid()
      visit(field.value, depth + 1)
    }
  }
  visit(input, 0)
}

function fields(input: unknown, allowed: string[]): asserts input is Record<string, unknown> {
  if (!input || typeof input !== "object" || Array.isArray(input) || Object.keys(input).some(k => !allowed.includes(k))) invalid()
}

function label(value: unknown, max: number): string {
  if (typeof value !== "string" || !value || value.length > max || looksSecret(value) || value.trim() !== value || /[\x00-\x1f\x7f]/.test(value) || unsafe.has(value)) invalid()
  return value
}

function changes(input: unknown): Change[] {
  if (!Array.isArray(input) || !input.length || input.length > 32) invalid()
  return input.map((item: unknown) => {
    fields(item, ["id", "target", "value"])
    if (!Object.hasOwn(item, "value") || looksSecret(JSON.stringify(item.value))) invalid()
    const id = label(item.id, 128)
    const target = Object.hasOwn(item, "target") ? { target: label(item.target, 256) } : {}
    return { id, ...target, value: structuredClone(item.value) }
  })
}

function freeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const child of Object.values(value)) freeze(child)
  }
  return value
}

type Item = Preview & { noOp: boolean; status: "blocked" | "unknown" | "unchanged" | "changed" }
type Step = { entry: Entry; change: Change; result: Preview }
const keyOf = ({ id, target }: Pick<Change, "id" | "target">) => JSON.stringify([id, target])
const uncertain = (o: Observation) => o.freshness !== "fresh" || !!o.unknown || o.effective === undefined
const same = (a: Observation, b: Observation) =>
  isDeepStrictEqual(a.current, b.current) && isDeepStrictEqual(a.effective, b.effective)

// Fleet adapters validate the shape and server identity before this projection.
// Keep the other servers in the draft so a placement rule sees every toggle.
function fleetOverlay(c: Context, { id, target, value }: Change): Context {
  if (id === "setting.god.servers.rule" && c.project && (value === "any" || value === "only" || value === "but"))
    return { ...c, project: { ...c.project, rule: value } }
  if (id === "setting.god.servers.servers" && c.project && Array.isArray(value))
    return { ...c, project: { ...c.project, servers: [...value] } }
  const servers = c.snapshot.server as readonly Server[] | undefined
  if (!servers || !target) invalid()
  const server = servers.map(s => {
    if (s.id !== target) return s
    if (id === "setting.ichor.servers.use" && typeof value === "boolean") return { ...s, on: value }
    if (id === "order.server.quiet") return { ...s, quietThreads: value }
    return invalid()
  })
  if (id !== "setting.ichor.servers.use" || value !== false)
    return { ...c, snapshot: { ...c.snapshot, server } }
  const list = (c.snapshot.catalog as ReturnType<typeof modelList> | undefined) ?? modelList(c.now)
  const catalog = { ...list, servers: list.servers.filter(s => s.id !== target) }
  return { ...c, snapshot: { ...c.snapshot, server, catalog: structuredClone(catalog) } }
}

function simulate(authority: Context, proposal: Change[]) {
  const allowed = proposal.map(change => {
    const entry = registry.find(e => e.id === change.id)
    return entry && authorized(authority, entry, change.target, "preview") ? entry : undefined
  })
  // Quest revisions belong to the authenticated context, outside its public
  // projection. A structured clone loses that binding and fails the stage check.
  const inputFor = (entry: Entry, draft: Context) =>
    entry.scope === "device" || entry.adapter.intent.kind === "move" ? authority : draft
  const base = allowed.some(Boolean) ? freeze(structuredClone(authority)) : authority
  let context = base
  const steps: Step[] = [], items: Item[] = []
  const targets = proposal.map((change, index) => {
    const scope = allowed[index]?.scope
    return keyOf({ id: change.id, target: change.target ??
      (scope === "workspace" ? base.project?.id : scope === "quest" ? base.quest?.id : undefined) })
  })
  function block(change: Change, reason: string) {
    const empty: Observation = { evidence: [], freshness: "unknown" }
    items.push({ id: change.id, target: change.target, before: empty, after: empty, eligible: false,
      status: "blocked", noOp: false, conflicts: [reason], consequences: [] })
  }
  for (const [index, change] of proposal.entries()) {
    const entry = allowed[index]
    if (!entry) {
      block(change, "This change is unavailable in this scope.")
      continue
    }
    const { adapter } = entry
    if (entry.risk === "protected" || entry.risk === "read" || ["protected-ui", "inspect"].includes(adapter.intent.kind)) {
      block(change, "This control cannot be changed here.")
      continue
    }
    const preset = "setting.god.models.sets"
    if (proposal.some(other => other !== change &&
      [change.id, other.id].includes(preset) &&
      /^(setting[.]god[.]models|order[.]project[.]allowed|control[.]models[.]allowed)[.](god|party|leader|judge|helper)$/.test(change.id === preset ? other.id : change.id))) {
      block(change, "Choose a preset or individual model edits in one proposal.")
      continue
    }
    if (targets.indexOf(targets[index]!) !== targets.lastIndexOf(targets[index]!)) {
      block(change, "Choose one value per target.")
      continue
    }
    try {
      const draft = inputFor(entry, context)
      const valid = adapter.validate(draft, change)
      if (!valid.ok) { block(change, valid.reason); continue }
      const result = adapter.simulate(draft, change)
      if (adapter.intent.kind !== "fleet" && result.conflicts.length) { block(change, result.conflicts.join(" ")); continue }
      if (adapter.intent.kind === "workspace") context = freeze(workspaceOverlay(context, change))
      else if (adapter.intent.kind === "fleet") context = freeze(fleetOverlay(context, change))
      else if (adapter.intent.kind === "move" && steps.some(s => s.entry.adapter.intent.kind === "move")) {
        block(change, "Preview one quest transition at a time.")
        continue
      }
      steps.push({ entry, change, result })
    } catch {
      block(change, "Could not validate this change.")
    }
  }

  // Never use simulated state to grant authority. Re-evaluate dependencies after
  // the last edit, keeping the original baseline for every before value.
  for (const { entry, change, result } of steps) {
    try {
      const { adapter } = entry
      const draft = inputFor(entry, context)
      const valid = adapter.validate(draft, change)
      if (!valid.ok) { block(change, valid.reason); continue }
      const before = adapter.inspect(inputFor(entry, base), change.target)
      const combined = adapter.simulate(draft, change)
      if (combined.conflicts.length) { block(change, combined.conflicts.join(" ")); continue }
      const after = adapter.intent.kind === "workspace" || adapter.intent.kind === "fleet"
        ? adapter.inspect(draft, change.target) : combined.after
      const json = JSON.stringify([before, after])
      if (json.length > 65536 || looksSecret(json)) { block(change, "Evidence unavailable."); continue }
      if (adapter.intent.kind === "workspace" && !isDeepStrictEqual(result.after.current, after.current)) {
        block(change, "Another change overwrites this selection.")
        continue
      }
      const consequences = new Set([...entry.consequences, ...result.consequences, ...combined.consequences])
      if (!same(result.after, after)) consequences.add("Other changes in this proposal affect the result.")
      const noOp = same(before, after)
      const unknown = uncertain(before) || uncertain(after)
      items.push({ id: change.id, target: change.target, before, after, noOp: !unknown && noOp,
        status: unknown ? "unknown" : noOp ? "unchanged" : "changed",
        consequences: [...consequences], conflicts: [],
        eligible: !unknown && !noOp && entry.policyEligible && result.eligible && combined.eligible })
    } catch {
      block(change, "Could not verify the combined result.")
    }
  }
  // A fallback, override or worker restriction can change Party dispatch even
  // when the proposal leaves the primary field untouched.
  const effects: { id: string; before: Observation; after: Observation }[] = []
  if (steps.some(s => ["workspace", "fleet"].includes(s.entry.adapter.intent.kind))) {
    for (const role of ["party", "leader", "helper", "god", "judge"]) {
      const id = "setting.god.models." + role
      if (items.some(item => item.id === id)) continue
      const entry = registry.find(e => e.id === id)
      if (!entry || !authorized(authority, entry, undefined, "inspect")) continue
      try {
        const before = entry.adapter.inspect(base), after = entry.adapter.inspect(context)
        if (same(before, after) && before.freshness === after.freshness) continue
        const data = JSON.stringify([before, after])
        if (data.length > 65536 || looksSecret(data)) invalid()
        effects.push({ id, before, after })
      } catch {
        const missing: Observation = { freshness: "unknown", evidence: [], unknown: "Evidence unavailable." }
        effects.push({ id, before: missing, after: missing })
      }
    }
  }
  const blocked = items.filter(i => i.status === "blocked")
  const unknown = items.filter(i => i.status === "unknown")
  const changed = items.filter(i => i.status === "changed")
  const ok = !blocked.length && !unknown.length && !effects.some(e => uncertain(e.before) || uncertain(e.after))
  return { ok, eligible: ok && changed.length > 0 && changed.every(i => i.eligible), items, blocked, unknown, effects,
    consequences: [...new Set(items.flatMap(i => i.consequences))] }
}

export function preview(context: Context, input: unknown) {
  parseData(input)
  return simulate(context, freeze(changes(input)))
}

export function compare(context: Context, input: unknown) {
  parseData(input)
  if (!Array.isArray(input) || input.length < 2 || input.length > 8) invalid()
  const names = new Set<string>()
  const proposals = input.map((item: unknown) => {
    fields(item, ["name", "changes"])
    const name = label(item.name, 80)
    if (names.has(name)) invalid()
    names.add(name)
    return { name, changes: freeze(changes(item.changes)) }
  })
  const alternatives = proposals.map(p => ({ name: p.name, ...simulate(context, p.changes) }))
  const rows = alternatives.map(a => [...a.items, ...a.effects.map(effect => ({
    ...effect, target: undefined, status: uncertain(effect.after) ? "unknown" : "changed",
  }))])
  function targetKey(item: Pick<Change, "id" | "target">) {
    const scope = registry.find(e => e.id === item.id)?.scope
    const bound = scope === "workspace" ? context.project?.id : scope === "quest" ? context.quest?.id : undefined
    return keyOf({ id: item.id, target: item.target ?? bound })
  }
  const targets = new Map(rows.flatMap(items => items.map(i => [targetKey(i), i] as const)))
  const differences = [...targets].flatMap(([key, { id, target, before }]) => {
    const values = alternatives.map((a, index) => {
      const item = rows[index]!.find(i => targetKey(i) === key)
      return { name: a.name, status: item?.status ?? "unchanged", after: item?.after ?? before }
    })
    const first = values[0]!
    return values.every(v => v.status === first.status && same(v.after, first.after)) ? [] : [{ id, target, values }]
  })
  return { alternatives, differences }
}
