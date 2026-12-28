import { MOVES, ORDERS, type OrderName } from "../rights.ts"
import type { ActionWhat } from "../status.ts"
import type { Entry, Exclusion, Source } from "./types.ts"
import * as workspace from "./workspace.ts"
import * as fleet from "./fleet.ts"
import * as work from "./work.ts"
import * as policies from "./policies.ts"
import * as personal from "./personal.ts"
import * as actions from "./actions.ts"

function check(valid: unknown, message: string): asserts valid {
  if (!valid) throw new Error(`Capability registry: ${message}`)
}
const text = (s: unknown) => typeof s === "string" && s.trim().length > 0
const segment = (s: string) => text(s) && /^[\w-]+$/.test(s)
const path = (s: string) => text(s) && s.split(".").every(segment)
const strings = (v: readonly string[]) => Array.isArray(v) && [...v].every(text)

function fields(value: object, ...keys: string[]) {
  check(value && Object.getPrototypeOf(value) === Object.prototype &&
    Reflect.ownKeys(value).length === keys.length && keys.every(key => {
      const property = Object.getOwnPropertyDescriptor(value, key)
      return property?.enumerable && "value" in property
    }), `expected only ${keys.join(", ")}`)
}

/** Source identity includes the order field, even where its spelling matches a dotted order. */
export function sourceKey(source: Source): string {
  switch (source.kind) {
    case "setting":
      fields(source, "kind", "place", "tab", "item")
      check(["ichor", "god"].includes(source.place) && segment(source.tab) && segment(source.item), "invalid setting")
      return `setting.${source.place}.${source.tab}.${source.item}`
    case "order":
      fields(source, "kind", "name", ...(source.field === undefined ? [] : ["field"]))
      check(path(source.name) && Object.hasOwn(ORDERS, source.name), "unknown order")
      if (source.field === undefined) return `order.${source.name}`
      check(path(source.field), "invalid order field")
      return `order.${source.name}:${source.field}`
    case "move":
      fields(source, "kind", "what")
      check(segment(source.what) && Object.hasOwn(MOVES, source.what), "unknown quest move")
      return `move.${source.what}`
    case "control":
      fields(source, "kind", "id")
      check(path(source.id), "invalid control")
      return `control.${source.id}`
    default: throw new Error("Unclassified capability source")
  }
}

function validateEntry(entry: Entry) {
  const { id, adapter, sources, choices } = entry
  fields(entry, "id", "title", "description", "aliases", "consequences", "choices", "link", "scope",
    "audience", "risk", "reversibility", "policyEligible", "sources", "adapter")
  check(path(id) && text(entry.title) && text(entry.description) && text(entry.link) &&
    strings(entry.aliases) && strings(entry.consequences) && entry.consequences.length, `incomplete definition for ${id}`)
  check(Array.isArray(choices), `missing choices for ${id}`)
  for (const choice of choices) {
    fields(choice, "label", "value")
    check(text(choice.label) && choice.value !== undefined, `invalid choice for ${id}`)
  }
  check(["global", "workspace", "quest", "server", "personal", "device"].includes(entry.scope) &&
    ["all", "member", "projectOwner", "owner", "own"].includes(entry.audience) &&
    ["read", "low", "consequential", "protected"].includes(entry.risk) &&
    ["none", "undo", "manual"].includes(entry.reversibility), `invalid classification for ${id}`)
  check(Array.isArray(sources) && sources.length, `missing sources for ${id}`)
  const bases = sources.map(source => sourceKey(source).replace(":", "."))
  check(bases.some(base => id === base || id.startsWith(base + ".")), `unrelated ID ${id}`)

  fields(adapter, "intent", "validate", "inspect", "simulate")
  check([adapter.validate, adapter.inspect, adapter.simulate].every(f => typeof f === "function"), `invalid adapter for ${id}`)
  const intent = adapter.intent
  check(intent && typeof intent === "object", `missing intent for ${id}`)
  if (intent.kind === "move") {
    fields(intent, "kind", "what")
    check(entry.scope === "quest" && sources.some(s => s.kind === "move" && s.what === intent.what), `unbound move for ${id}`)
  } else {
    fields(intent, "kind")
    check(["inspect", "protected-ui", "workspace", "fleet", "work", "personal", "device"].includes(intent.kind),
      `unknown intent for ${id}`)
  }
  check(typeof entry.policyEligible === "boolean" && (!entry.policyEligible ||
    (entry.risk !== "protected" && entry.risk !== "read" && intent.kind !== "inspect" && intent.kind !== "protected-ui")),
    `invalid policy eligibility for ${id}`)
}

/** Pass an independent inventory to check completeness, including controls outside Settings. */
export function buildRegistry(entries: readonly Entry[], excluded: readonly Exclusion[] = [], required: readonly Source[] = []): readonly Entry[] {
  const ids = new Set<string>(), classified = new Set<string>()
  function claim(source: Source) {
    const key = sourceKey(source)
    check(!classified.has(key), `duplicate classification for ${key}`)
    classified.add(key)
  }
  for (const entry of entries) {
    validateEntry(entry)
    check(!ids.has(entry.id), `duplicate ID ${entry.id}`)
    ids.add(entry.id)
    for (const source of entry.sources) claim(source)
  }
  for (const exclusion of excluded) {
    fields(exclusion, "source", "reason", "kind")
    check(["internal", "protected-ui"].includes(exclusion.kind) && text(exclusion.reason), "invalid exclusion")
    claim(exclusion.source)
  }
  for (const source of required) {
    const key = sourceKey(source)
    check(classified.has(key), `unclassified source ${key}`)
  }
  return Object.freeze([...entries])
}

const domains: readonly { entries: readonly Entry[]; exclusions: readonly Exclusion[] }[] = [workspace, fleet, work, policies, personal, actions]
export const exclusions = Object.freeze(domains.flatMap(domain => domain.exclusions))
export const registry = buildRegistry(domains.flatMap(domain => domain.entries), exclusions, [
  ...Object.keys(ORDERS).map((name): Source => ({ kind: "order", name: name as OrderName })),
  ...Object.keys(MOVES).map((what): Source => ({ kind: "move", what: what as ActionWhat })),
])
