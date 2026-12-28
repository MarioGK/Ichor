import { isDeepStrictEqual as equal } from "node:util"
import { allow } from "../allow.ts"
import { flag, line, match, model, no, text } from "../asked.ts"
import { sha } from "../auth.ts"
import { authorized } from "../capabilities/access.ts"
import type { Change, Context } from "../capabilities/types.ts"
import { entries, presetFields } from "../capabilities/workspace.ts"
import { modelList, setStar } from "../catalog.ts"
import { MODEL_KEY_RE, splitModel } from "../model-list.ts"
import { TIERS } from "../model-sets.ts"
import { setProject } from "../orders/project.ts"
import { orders as quests } from "../orders/quest.ts"
import { parseExtraRepos } from "../project-change.ts"
import { goodAddress } from "../going.ts"
import { looksSecret } from "../secret.ts"
import { confirmWrite, get } from "../store.ts"
import type { Project, ProjectRepo, Tier } from "../types.ts"
import { voiceDeliveryFor } from "../voice-delivery.ts"
import type { Observed, Writer } from "./contracts.ts"

const fallback = "setting.god.models.fallback"
const voice = "setting.god.models.voiceDelivery"
const preset = "setting.god.models.sets"
const star = "order.model.star"
const fields = new Map<string, "fallback" | "name" | "url" | "branch" | "live" | "repos">([
  [fallback, "fallback"], ["setting.god.general.name", "name"], ["setting.god.general.url", "url"],
  ["setting.god.general.branch", "branch"], ["setting.god.general.repos", "repos"], ["setting.god.live.site", "live"],
])
const primary = new Map(TIERS.map(t => ["setting.god.models." + t, t] as const))
const alternatives = new Map(TIERS.map(t => [t === "party" ? "order.project.allowed.party" : "control.models.allowed." + t, t] as const))
const overrides = new Map(TIERS.filter(t => t !== "god").map(t => ["order.quest.model." + t, t] as const))
const ids = [...fields.keys(), ...primary.keys(), ...alternatives.keys(), ...overrides.keys(), voice, preset, star]

function deny(): never { return no("Check the current workspace and permitted choices in Settings.") }
function resolve(c: Context, x: Change) {
  const entry = entries.find(e => e.id === x.id)
  if (!entry || !ids.includes(x.id) || !authorized(c, entry, x.target, "change")) deny()
  const project = c.project && get("project", c.project.id)
  const questId = c.quest?.id ?? (overrides.has(x.id) ? x.target : undefined)
  const quest = questId ? get("quest", questId) : undefined
  if (x.id !== star && (!project || project.archived)) deny()
  if (questId && (!quest || quest.project !== project?.id)) deny()
  const fresh = { ...c, project, quest, now: Date.now(), snapshot: {} }
  if (!entry.adapter.validate(fresh, x).ok) deny()
  return { entry, fresh }
}

function favorite(x: Change) {
  const v = x.value as Record<string, unknown>
  return { model: match(v.model, MODEL_KEY_RE, "Invalid route."), on: flag(v.on), inherit: v.inherit === true,
    position: typeof v.position === "number" ? v.position : undefined }
}
function voiceRoute(x: Change) {
  return splitModel(model((x.value as Record<string, unknown>).model)).key
}
function patch(p: Project, x: Change): Record<string, unknown> {
  const field = fields.get(x.id), tier = primary.get(x.id), alt = alternatives.get(x.id)
  if (field) return { [field]: x.value }
  if (tier) return { models: { [tier]: model(x.value) } }
  if (alt) return { allowed: { [alt]: x.value } }
  if (x.id === voice) return { voiceDelivery: x.value }
  if (x.id === preset) return presetFields(p, x.value, modelList())
  return deny()
}

type Choices = { models: Project["models"]; allowed: NonNullable<Project["allowed"]> }
function saved(p: Project, x: Change) {
  const field = fields.get(x.id), tier = primary.get(x.id), alt = alternatives.get(x.id)
  if (field) {
    // resolve() validates that the saved list can be replayed exactly.
    if (field === "repos") return p.repos ?? []
    const value = p[field] ?? null
    // A masked address cannot safely become an inverse or appear in history.
    if ((field === "url" || field === "live") && value && /[?#]|:\/\/[^/]*@/.test(value)) deny()
    return value
  }
  if (tier) return p.models[tier]
  if (alt) return p.allowed?.[alt] ?? []
  if (x.id === voice) return voiceDeliveryFor(p, voiceRoute(x))
  if (x.id === preset) return { models: p.models, allowed: p.allowed ?? {} }
  return deny()
}

type Reading = { proposedRepos?: ProjectRepo[]; saved: unknown; effective: unknown; inherited?: boolean; position?: number; count?: number }
const reading = (o: Observed) => o.value as Reading

function observe(c: Context, x: Change): Observed {
  const { entry, fresh } = resolve(c, x)
  const { project: p, quest: q } = fresh
  const inspected = entry.adapter.inspect(fresh, x.target)
  let current: unknown, identity: unknown, position: number | undefined, count: number | undefined
  const tier = overrides.get(x.id)
  if (x.id === star) {
    const key = favorite(x)
    const stars = get("settings", "main")?.stars ?? modelList().models.filter(m => m.star).map(m => m.key)
    count = stars.length
    position = stars.indexOf(key.model)
    current = position >= 0
    identity = [key.model, stars]
  } else if (tier) {
    current = q!.own?.[tier] ?? null
    identity = [q!.id, q!.state, q!.round, q!.wants]
  } else {
    current = saved(p!, x)
    const args = { id: p!.id, ...patch(p!, x) }
    if (!c.me.owner) allow(c.me, "project", args)
    identity = x.id === voice ? voiceRoute(x) : null
  }
  const effective = x.id === voice || x.id === star ? current : inspected.effective ?? null
  // Bind the canonical proposal to this authorized read. Verification and
  // receipts need neither the primary address nor a second workspace lookup.
  const value = { saved: current, effective,
    ...(fields.get(x.id) === "repos" && { proposedRepos: parseExtraRepos(x.value, p!.url, p!.name) }),
    ...(x.id === star && { position, count, inherited: !get("settings", "main")?.stars }) }
  if (current === undefined || looksSecret(JSON.stringify(value))) deny()
  return {
    value: structuredClone(value),
    revision: sha(JSON.stringify([x.id, p?.id, identity, value])),
    evidence: inspected.evidence,
  }
}

function expectedChoices(old: Choices, x: Change): Choices {
  const patch = presetFields(old, x.value, modelList())
  return { models: { ...old.models, ...patch.models }, allowed: { ...old.allowed, ...patch.allowed } }
}

function expected(r: Reading, x: Change) {
  if (x.id === preset) return expectedChoices(r.saved as Choices, x)
  if (x.id === voice) return (x.value as Record<string, unknown>).mode
  if (x.id === star) return favorite(x).on
  if (fields.get(x.id) === "repos") return r.proposedRepos ?? deny()
  if (fields.get(x.id) === "name") return line(x.value, 80)
  if (fields.get(x.id) === "live") {
    const address = text(x.value, 2000).trim()
    return address ? goodAddress(address) : null
  }
  return x.value
}

function restoreChoices(r: Reading, x: Change) {
  const old = r.saved as Choices, next = expectedChoices(old, x)
  const models: Partial<Record<Tier, string>> = {}, allowed: Choices["allowed"] = {}
  for (const t of TIERS) {
    if (old.models[t] !== next.models[t]) models[t] = old.models[t]
    if (!equal(old.allowed[t], next.allowed[t])) allowed[t] = old.allowed[t] ?? []
  }
  return { restore: true, models, allowed }
}

// Store the exact forward edit in the same form as the reverse edit. A
// preset name can resolve differently later, and a removed star has an index.
export function workspaceReceipt(before: Observed, x: Change, back: Change) {
  const r = reading(before)
  if (x.id === preset) return restoreChoices({ ...r, saved: expectedChoices(r.saved as Choices, x) }, back)
  if (x.id === star) {
    const { model, on, position, inherit } = favorite(x)
    return on && !inherit ? { model, on, position: position ?? r.count } : x.value
  }
  if (x.id === voice) return { model: voiceRoute(x), mode: expected(r, x) }
  if (fields.get(x.id) === "live") return expected(r, x) ?? ""
  return expected(r, x)
}

export const workspaceWriters: readonly Writer[] = [{
  ids,
  async read(c, x) {
    const { fresh } = resolve(c, x)
    if (x.id === star) await confirmWrite("settings", "main")
    else if (overrides.has(x.id)) await confirmWrite("quest", fresh.quest!.id)
    else await confirmWrite("project", fresh.project!.id)
    return observe(c, x)
  },
  async apply(c, x, guard) {
    const { fresh } = resolve(c, x)
    const before = observe(c, x), r = reading(before)
    if (equal(r.saved, expected(r, x))) deny()
    function check() {
      const live = guard.recheck()
      if (live.me.id !== c.me.id || live.me.session !== c.me.session || live.project?.id !== c.project?.id ||
        observe(live, x).revision !== before.revision) deny()
      return live.me
    }
    const tier = overrides.get(x.id)
    if (x.id === star) {
      const args = favorite(x)
      check()
      setStar(args.model, args.on, args.inherit, args.position)
      await confirmWrite("settings", "main")
    } else if (tier) {
      const args = { id: fresh.quest!.id, tier, model: x.value }
      quests["quest.model"](args, check())
      await confirmWrite("quest", args.id)
    } else {
      const args = { id: fresh.project!.id, ...patch(fresh.project!, x) }
      setProject(args, next => {
        const me = check()
        if (get("project", args.id) !== fresh.project) deny()
        if (!me.owner) allow(me, "project", args)
        guard.beforeSave?.(next)
      })
      await confirmWrite("project", args.id)
    }
  },
  verify(before, after, x) {
    const r = reading(before), next = expected(r, x)
    if (equal(r.saved, next) || !equal(reading(after).saved, next)) return false
    if (fields.get(x.id) === "repos") return equal(reading(after).proposedRepos, next)
    if (x.id !== star) return true
    const { inherit, position } = favorite(x)
    return reading(after).inherited === inherit && (position === undefined || reading(after).position === position)
  },
  inverse(before, x) {
    const r = reading(before)
    const value = x.id === voice ? { model: voiceRoute(x), mode: r.saved }
      : x.id === star ? { model: favorite(x).model, on: r.saved, ...(r.inherited ? { inherit: true } : r.saved ? { position: r.position } : {}) }
      : x.id === preset ? restoreChoices(r, x)
      : fields.get(x.id) === "live" ? r.saved ?? "" : r.saved
    return { ...x, value }
  },
}]
