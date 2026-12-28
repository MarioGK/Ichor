import { deviceValue } from "../admin-device-protocol.ts"
import { preferenceField } from "../capabilities/personal.ts"
import { explain, inspect, search } from "../capabilities/read.ts"
import { authorized, reader } from "../capabilities/access.ts"
import { registry } from "../capabilities/registry.ts"
import type { Context, Entry } from "../capabilities/types.ts"
import { SCHEDULE_IDS } from "../schedules.ts"
import { MAX_EVERY, MIN_EVERY } from "../when.ts"
import { writers } from "./writers.ts"

const entries = new Map(registry.map(e => [e.id, e]))
const string = { type: "string" }
const boolean = { type: "boolean" }
const model = { ...string, description: "Listed provider/model route with optional effort. Check current availability." }
const clear = { type: "null" }
const time = { ...string, pattern: "^([01][0-9]|2[0-3]):[0-5][0-9]$" }
const days = { type: "array", minItems: 1, maxItems: 7, items: { type: "integer", minimum: 0, maximum: 6 } }
const object = (properties: Record<string, unknown>, required = Object.keys(properties)) =>
  ({ type: "object", properties, required, additionalProperties: false })

// Describe only the forward change. Restore payloads belong to the verified inverse.
// These schemas guide discovery. The bound preview still validates every change.
function valueSchema(e: Entry) {
  const { id, choices, adapter: { intent } } = e
  const options = { enum: choices.map(x => structuredClone(x.value)) }
  switch (intent.kind) {
    case "move": return intent.what === "model" ? model : { const: true }
    case "device": {
      const field = preferenceField(id)
      if (field === "volume") return { type: "integer", minimum: 0, maximum: 100 }
      if (field === "from" || field === "to") return time
      if (field && choices.length && choices.every(x => deviceValue(field, x.value))) return options
      break
    }
    case "personal": if (id === "order.inbox.priority") return options
      break
    case "fleet":
      if (id === "setting.god.servers.servers") return { type: "array", maxItems: 100, items: { ...string, description: "Owned worker ID" } }
      if (id === "order.server.quiet") return object({ on: boolean, days: { type: "integer", minimum: 1, maximum: 365 } })
      if (id === "setting.god.servers.rule" || id === "setting.ichor.servers.use") return options
      break
    case "work":
      if (id === "setting.god.routines.night") return options
      if (id === "order.todo") return object({
        id: { ...string, description: "Open item ID from current" },
        changed: { type: "integer", description: "Copy changed from that same item" },
        when: { oneOf: [clear, object({ at: { type: "integer", description: "Future Unix milliseconds" } }),
          object({ after: { ...string, description: "Open quest ID in this workspace" } })] },
      })
      if (id === "order.schedule" || id === "order.habit") {
        const schedule = id === "order.schedule"
        return { ...object({
          id: schedule ? { enum: [...SCHEDULE_IDS] } : { ...string, description: "Existing routine ID from current" },
          on: boolean, tz: { ...string, description: "IANA time zone" },
          when: { oneOf: [object({ days, at: time }), object({ days, every: { type: "integer", minimum: MIN_EVERY, maximum: MAX_EVERY, description: "Minutes" },
            from: time, to: time }, ["days", "every"])] },
          model: { oneOf: [model, clear] },
        }, ["id"]), minProperties: 2,
        ...(schedule && { not: { properties: { id: { const: "threads" } }, required: ["model"] } }) }
      }
      break
    case "workspace":
      if (id === "order.model.star") return object({ model: string, on: boolean })
      if (id === "setting.god.models.voiceDelivery") return object({ model, mode: options })
      if (id === "setting.god.models.fallback" || id === "setting.god.models.sets") return options
      if (id.startsWith("order.quest.model.")) return { oneOf: [model, clear] }
      if (id.startsWith("control.models.allowed.") || id === "order.project.allowed.party")
        return { type: "array", items: model, maxItems: 20 }
      if (id.startsWith("setting.god.models.")) return model
      if (id === "setting.god.general.name") return { ...string, maxLength: 80 }
      if (id === "setting.god.general.branch") return { ...string, pattern: "^(?!-)(?!.*\\.\\.)[\\w./-]{1,200}$" }
      if (id === "setting.god.general.url" || id === "setting.god.live.site")
        return { ...string, maxLength: 2000, description: "Public address without credentials, query or fragment." }
  }
  throw Error("Missing change schema for " + id)
}

function changeSchema(e: Entry, target?: string) {
  const scoped = e.scope === "quest" || e.scope === "server"
  return object({ id: { const: e.id }, ...(scoped && { target: target ? { const: target } : string }),
    value: structuredClone(valueSchema(e)) }, scoped ? ["id", "target", "value"] : ["id", "value"])
}

function mode(c: Context, e: Entry, allowed: boolean, target?: string) {
  if (e.risk === "protected") return "human"
  if (!writers.has(e.id) || c.audience !== "private" || c.project?.archived ||
      (preferenceField(e.id) === "called" && c.me.owner)) return "read-only"
  return allowed || (e.scope === "server" && !target) ? "one-off" : "read-only"
}

// Bounded by the reviewed registry. No observations, session data or adapter functions
// in the bulk index. Resolve current authority again on every search and explanation.
export function catalogFor(c: Context) {
  try {
    const access = reader(c)
    return registry.filter(e => access.visible(e)).map(e => {
      const kind = mode(c, e, authorized(c, e, undefined, "change"))
      const target = e.scope === "quest" ? c.quest?.id : undefined
      return { id: e.id, title: e.title, scope: e.scope, risk: e.risk, intent: e.adapter.intent.kind,
        mode: kind, standingPolicy: "unsupported", ...(kind === "one-off" && { change: changeSchema(e, target) }) }
    })
  } catch { return [] }
}

const humanSteps = new Map([
  ["move.push", "Review the changes and proof on the quest, then use its release approval control."],
  ["setting.god.live.push", "Review whether publishing must wait for approval and choose the delivery rule there."],
  ["setting.god.rent.key", "Only the owner can enter and verify the provider key there. Keep it out of chat."],
  ["setting.ichor.rent.on", "Review the hourly cost and spending limits before enabling rentals there."],
  ["setting.god.rent.on", "Review the workspace wallet and limits before allowing paid workers there."],
  ["setting.ichor.notifications.on", "Enable notifications there and answer the browser permission prompt on this device."],
])

function detail(c: Context, info: NonNullable<ReturnType<typeof explain>>, target?: string) {
  const e = entries.get(info.id)!
  const kind = mode(c, e, info.canChange, target)
  const restriction = kind === "human" ? `Open “${info.title}” in Ichor. ${humanSteps.get(e.id) ?? info.consequences[0] ?? info.description}`
    : e.risk === "read" ? "Inspection only."
    : c.audience !== "private" ? "Use a private conversation for changes."
    : e.scope === "server" && !target ? "Select a visible server ID as target."
    : preferenceField(e.id) === "called" && c.me.owner ? "Mention alerts are for members."
    : kind === "read-only" || !info.canChange ? "Ask an authorized owner to review this control."
    : e.scope === "device" ? "Change one preference at a time. The originating device must acknowledge and verify it."
    : e.risk === "consequential" ? "Preview and obtain confirmation for this exact change." : undefined
  const canChange = kind === "one-off" && info.canChange && c.audience === "private"
  return { ...info, ...(kind === "human" && { choices: [] }), canChange, mode: kind, intent: e.adapter.intent.kind, standingPolicy: "unsupported", restriction,
    ...(kind === "one-off" && { change: changeSchema(e, target ?? (e.scope === "quest" ? c.quest?.id : undefined)) }) }
}

export function describeControl(c: Context, id: string, target?: string) {
  const info = explain(c, id, target)
  if (!info) return
  const row = detail(c, info, target)
  if (row.mode === "human") return row
  const state = inspect(c, id, target)
  if (!state) return
  const { current, effective, freshness, evidence, unknown, at, ageMs, source } = state
  const choices = row.choices.map(choice => {
    const entry = entries.get(id)!
    // Some choices are fields of a compound value, not complete proposals.
    if (!row.canChange || row.intent === "device" || ["order.model.star", "setting.god.models.voiceDelivery",
      "order.habit", "order.schedule"].includes(id) || (entry.scope === "quest" && !c.quest)) return choice
    const result = entry.adapter.validate(c, { id, ...(target && { target }), value: choice.value })
    return result.ok ? { ...choice, disabled: false } : { ...choice, disabled: true, reason: result.reason }
  })
  const unavailable = row.intent === "move" && effective !== "preview"
  return { ...row, ...(unavailable && { canChange: false, restriction: unknown ?? evidence[0] ?? "Check the quest stage." }),
    choices, current, effective, freshness, evidence, unknown, at, ageMs, source,
    savedAvailable: current !== undefined, effectiveAvailable: effective !== undefined,
    ...(id === "setting.god.models.fallback" && { cause: "The setting alone cannot establish why a particular run switched." }) }
}

function intentQuery(query: string) {
  if (/^(setting|order|move|control)\./.test(query)) return query
  if (/\b(switch(?:ed|ing)?|swap(?:ped|ping)?|replace(?:d|ment)?)\b/i.test(query) &&
      /\b(models?|quota|limits?|instead|why did it switch)\b/i.test(query)) return "model fallback"
  if (/\b(rent|rental|agent ?37)\b/i.test(query) && /\b(key|credential)\b/i.test(query)) return "setting.god.rent.key"
  if (/\b(to[ -]?dos?|remind me|reminders?)\b/i.test(query)) return "order.todo"
  if (/\b(memory|learn|learning|thread cleanup)\b/i.test(query) && /\b(pause|resume|schedule|nightly)\b/i.test(query)) return "order.schedule"
  if (/\b(bigger|larger|smaller)\b/i.test(query) && /\b(font|text|type)\b/i.test(query)) return "setting.ichor.look.read"
  return query
}

// Only a caller with conversation context can resolve “it”. Never cache the
// last user's selection or infer permission to execute from a search phrase.
export function searchControls(c: Context, query: string, previousId?: string) {
  if (typeof query !== "string" || query.length > 256 || /[\x00-\x1f]/.test(query)) return []
  const followUp = /^(what would happen if i changed it|undo that|why did it switch)[?.!]*$/i.test(query.trim())
  if (followUp && previousId && !entries.has(previousId)) return []
  return search(c, followUp && previousId ? previousId : intentQuery(query)).map(info => detail(c, info))
}
