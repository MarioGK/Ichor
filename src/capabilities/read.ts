import { looksSecret } from "../secret.ts"
import { addressOf } from "../setting-metadata.ts"
import { authorized, reader } from "./access.ts"
import { rank } from "./rank.ts"
import { registry } from "./registry.ts"
import type { Context, Entry, Observation } from "./types.ts"

export { authorized, context } from "./access.ts"

function describe(c: Context, e: Entry, target?: string) {
  const { id, title, description, scope, risk, reversibility, choices, consequences, policyEligible } = e
  const setting = e.sources.find(s => s.kind === "setting")
  const project = encodeURIComponent(c.project?.id ?? "")
  const quest = encodeURIComponent(c.quest?.id ?? (scope === "quest" ? target : undefined) ?? "")
  const link = setting ? "#" + addressOf(setting.place, c.project?.id, setting.tab, setting.item)
    : e.link.replaceAll("{project}", project).replaceAll(":workspace", project)
      .replaceAll("{quest}", quest).replaceAll(":quest", quest)
  const appliesTo = scope === "workspace" ? c.project?.id : scope === "quest" ? c.quest?.id ?? target
    : scope === "server" ? target ?? "visible servers" : scope
  return { id, title, description, scope, appliesTo, risk, reversibility, choices: structuredClone(choices),
    consequences: [...consequences], policyEligible, link, canChange: authorized(c, e, target, "change") }
}

export function search(c: Context, query: string) {
  try {
    const access = reader(c)
    return rank(query, registry.filter(e => access.visible(e))).map(e => describe(c, e))
  } catch { return [] }
}

function lookup(c: Context, id: string, target?: string) {
  if (typeof id !== "string" || id.length > 160) return
  const access = reader(c)
  const entry = registry.find(e => access.visible(e, target) && e.id === id)
  if (entry) return { entry, access }
}

export function explain(c: Context, id: string, target?: string) {
  try {
    const found = lookup(c, id, target)
    if (found) return describe(c, found.entry, target)
  } catch { /* A missing and a forbidden control have the same result. */ }
}

function observation(o: Observation, e: Entry) {
  const { current, effective, at, evidence, freshness, unknown } = o
  const now = Date.now()
  const ageMs = at !== undefined && Number.isSafeInteger(at) && at > 0 && at <= now ? now - at : undefined
  const source = effective === undefined ? "unknown" : e.scope === "device" ? "device"
    : e.id === "control.fleet.capacity" ? "worker readings and workspace placement"
    : e.id === "setting.god.models.fallback" && current == null ? "model routing rules"
    : e.scope
  const result = { current, effective, source, evidence, freshness, at, ageMs,
    unknown: unknown ?? (effective === undefined ? "Effective value unavailable." : undefined) }
  const json = JSON.stringify(result)
  if (json.length > 32768 || looksSecret(json)) throw Error("Evidence unavailable.")
  return structuredClone(result)
}

export function inspect(c: Context, id: string, target?: string) {
  try {
    const found = lookup(c, id, target)
    if (!found) return
    const detail = describe(c, found.entry, target)
    try {
      return { ...detail, ...observation(found.access.inspect(found.entry, target), found.entry) }
    } catch {
      return { ...detail, ...observation({ freshness: "unknown", evidence: [], unknown: "Evidence unavailable." }, found.entry) }
    }
  } catch { /* Do not echo supplied identifiers or provider errors. */ }
}
