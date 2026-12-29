/** Read-only workspace controls. The server supplies scope, never a project ID from a proposal. */
import { preference } from "../adaptive.ts"
import { flag, list, match, model, no, tiers } from "../asked.ts"
import { projectRole } from "../access.ts"
import { staging } from "../engine/plan-release.ts"
import { changedStars, inheritedStars, modelList } from "../catalog.ts"
import { capacityUntil } from "../model-capacity.ts"
import { angelRoute, CATALOG_FRESH_MS, MODEL_KEY_RE, modelChoices, modelRouteAllowed, splitModel, type ModelList } from "../model-list.ts"
import { changes, sets, TIERS } from "../model-sets.ts"
import { allowedFor, limitUntil, selectModel } from "../models.ts"
import { validateAngelModels } from "../angel-choice.ts"
import { isDeepStrictEqual } from "node:util"
import { goodAddress } from "../going.ts"
import { parseExtraRepos, projectChange } from "../project-change.ts"
import { forMember } from "../quota.ts"
import type { MemberQuota } from "../quota-member.ts"
import type { OrderName } from "../rights.ts"
import { hide, looksSecret } from "../secret.ts"
import { GOD_HOME, worker, workerName } from "../server-role.ts"
import { addressOf } from "../setting-metadata.ts"
import { shownProjects } from "../project-trash.ts"
import { all, get } from "../store.ts"
import { rulesFor } from "../teach.ts"
import type { Project, Tier } from "../types.ts"
import { VOICE_DELIVERY_MODES, voiceDeliveryFor } from "../voice-delivery.ts"
import { settingSource } from "./settings.generated.ts"
import type { Change, Choice, Context, Entry, Exclusion, Observation, Source } from "./types.ts"

const unknown = (why: string): Observation => ({ freshness: "unknown", unknown: why, evidence: [why] })
const known = (current: unknown, effective: unknown, ...evidence: string[]): Observation =>
  ({ current, effective, evidence, freshness: "fresh" })
const order = (name: OrderName, ...fields: string[]): Source[] => fields.length
  ? fields.map(field => ({ kind: "order", name, field })) : [{ kind: "order", name }]
const control = (id: string): Source => ({ kind: "control", id })
const options = (...values: string[]): Choice[] => values.map(value => ({ value, label: value }))
const catalog = (c: Context) => (c.snapshot.catalog as ModelList | undefined) ?? modelList(c.now)
const fresh = (at: number | undefined, now: number) => !!at && at <= now && now - at < CATALOG_FRESH_MS
const role = (t: Tier) => t === "judge" ? "Angel" : t
const route = (s: string) => splitModel(s).key

function quota(c: Context): Observation {
  const { models, at } = (c.snapshot.quota as MemberQuota | undefined) ?? forMember()
  if (!at || !models.length || at > c.now) return unknown("No dated quota reading is available.")
  const room = (r: { left: number; more?: number } | undefined) => r && ({ left: r.left, more: r.more })
  const current = models.map(m => ({ provider: m.id, now: room(m.now), week: room(m.week) }))
  const evidence = ["Provider percentages combine accounts. They cannot prove an individual route can run."]
  return fresh(at, c.now) ? { ...known(current, current, ...evidence), at }
    : { current, at, evidence, freshness: "stale", unknown: "The last reading is at least 30 minutes old." }
}

/** The turn snapshot omits private instructions, repository addresses and quest overrides.
 * Read only the matching document after checking scope. A draft takes precedence. */
function boundQuest(c: Context) {
  const q = c.quest
  if (!q) return
  const saved = get("quest", q.id)
  if (saved && saved.project !== c.project?.id) return no("Quest unavailable.")
  return { ...q, own: q.own ?? saved?.own }
}

function selection(c: Context, tier: Tier, kind: "models" | "allowed" | "own"): Observation {
  const p = c.project!, q = boundQuest(c), list = catalog(c)
  const own = q?.own?.[tier], wanted = own || p.models[tier]
  const current = kind === "own" ? own ?? null : kind === "allowed" ? p.allowed?.[tier] ?? [] : p.models[tier]
  const home = tier === "judge" || tier === "god"
  const relevant = (id: string) => {
    const server = get("server", id)
    if (home) return id === GOD_HOME && (!server || server.on && server.load?.online !== false)
    if (server ? !server.on || server.load?.online === false || !worker(server) || (server.rented && server.rented.project !== p.id) : !workerName(id)) return false
    return p.rule === "any" || p.servers.includes(id) === (p.rule === "only")
  }
  const readings = list.servers.filter(s => relevant(s.id))
  const recent = new Set(readings.filter(s => s.ok && fresh(s.goodAt ?? s.at, c.now)).map(s => s.id))
  const choices = list.models.filter(m => modelRouteAllowed(m.key) && (tier !== "judge" || angelRoute(m.key)) &&
    m.servers.some(s => recent.has(s.id) && s.can && s.listed !== false))
  const eligible = (m: string) => choices.some(row => row.key === route(m) &&
    row.servers.some(s => {
      const level = splitModel(m).level
      return recent.has(s.id) && s.can && s.listed !== false && !(s.until && s.until > c.now)
        && (!level || (s.levels ?? row.levels).includes(level))
    }))
  const active = (until?: number) => until && until > c.now ? until : undefined
  const limit = (m: string) => limitUntil(m, c.now)
  const capacity = (m: string) => active(capacityUntil(m))
  const result = selectModel(p, tier, { own: q?.own, instead: q?.instead, eligible, prefer: preference(p, tier, q?.own) }, limit, capacity)
  const evidence = [
    own ? "Quest override takes precedence." : "Workspace primary before task-specific Teach routing.",
    "Allowed in order: " + allowedFor(p, tier).map(hide).join(", "),
    "Switching: " + (p.fallback ?? "only with a matching rule"),
    "Listed routes and effort levels: " + (choices.map(m => hide([m.key, ...m.levels].join(" "))).join(", ").slice(0, 12_000) || "none verified"),
    "Provider routes have separate accounts. Effort levels share a limit. Dispatch rechecks permissions and slots.",
  ]
  const resets = choices.find(m => m.key === route(wanted))?.servers.flatMap(s =>
    recent.has(s.id) && s.until && s.until > c.now ? [s.until] : []) ?? []
  if (resets.length) evidence.push("First reported server quota reset at " + Math.min(...resets))
  if (limit(wanted)) evidence.push("Usage limit until " + limit(wanted))
  if (capacity(wanted)) evidence.push("Provider overload until " + capacity(wanted))
  if ("wait" in result) evidence.push("Selection waits for " + (result.cause ?? "an available model") + ".")
  const effective = "model" in result ? result.model : null
  const at = Math.max(0, ...readings.map(s => s.goodAt ?? (s.ok ? s.at : 0)))
  const observation = { ...known(current, effective, ...evidence), ...(at ? { at } : {}) }
  if (!recent.size || (effective && !eligible(effective)) || !choices.some(m => m.key === route(wanted))) {
    return { ...observation, effective: undefined, freshness: at && !recent.size ? "stale" : "unknown",
      unknown: "No current usable listing proves this selection. Check provider access, server limits and catalog freshness." }
  }
  return observation
}

type Definition = {
  setting?: ["god" | "ichor", string, string]
  id?: string
  title?: string
  description?: string
  sources: Source[]
  scope?: Entry["scope"]
  audience?: Entry["audience"]
  risk?: Entry["risk"]
  choices?: Choice[]
  aliases?: string[]
  link?: string
  policy?: boolean
  read: (c: Context, target?: string) => Observation
  edit?: (c: Context, change: Change) => Context
}
const overlays = new Map<string, NonNullable<Definition["edit"]>>()
export const entries: Entry[] = []

function define(d: Definition) {
  const s = d.setting && settingSource(...d.setting)
  const id = d.id ?? "setting." + d.setting!.join(".")
  const scope = d.scope ?? (s?.place === "ichor" ? "global" : "workspace")
  const audience = d.audience ?? s?.who ?? "owner"
  const risk = d.risk ?? (d.edit ? "consequential" : "protected")
  const consequences = [d.description ?? s!.help ?? s!.what]
  const sources = [...d.sources]
  if (d.setting) {
    const [place, tab, item] = d.setting
    sources.push({ kind: "setting", place, tab, item })
  }
  function authorized(c: Context) {
    if (c.me.trying || (scope === "quest" && !c.project)) return false
    if (c.audience === "shared") return id === "setting.god.models.fallback" && !!c.project
    if (c.project && !c.me.owner && !projectRole(c.me, c.project.id)) return false
    if (c.quest && c.quest.project !== c.project?.id) return false
    if (scope === "quest" && !c.quest || scope === "workspace" && !c.project) return false
    if (audience === "owner") return c.me.owner
    return c.me.owner || !!c.project || scope === "global" && all("project").some(p => p.members?.includes(c.me.id))
  }
  function inspect(c: Context, target?: string): Observation {
    if (!authorized(c) || (target !== undefined && target !== (scope === "quest" ? c.quest?.id : c.project?.id)))
      return unknown("Unavailable in this scope.")
    const value = d.read(c, target)
    return looksSecret(JSON.stringify(value)) ? unknown("Private information withheld.") : structuredClone(value)
  }
  function apply(c: Context, x: Change) {
    if (c.audience !== "private" || !authorized(c) || x.id !== id || !d.edit || risk === "protected" || risk === "read" || x.value === undefined)
      return no("Unavailable in this scope.")
    if (x.target !== undefined && (scope === "global" || x.target !== (scope === "quest" ? c.quest?.id : c.project?.id)))
      return no("The target does not match.")
    if (looksSecret(JSON.stringify(x.value))) return no("Credentials are not accepted.")
    return d.edit(c, x)
  }
  if (d.edit) overlays.set(id, apply)
  entries.push({
    id, title: d.title ?? s!.name, description: s?.what ?? d.description!,
    aliases: [...(s?.words?.split(/\s+/) ?? []), ...(d.aliases ?? [])],
    consequences, choices: d.choices ?? [], sources, scope, audience, risk,
    link: d.link ?? "#" + addressOf(s!.place, "{project}", s!.tab, s!.item).replace("%7Bproject%7D", "{project}"),
    reversibility: d.edit ? "undo" : risk === "read" ? "none" : "manual", policyEligible: !!d.policy,
    adapter: {
      intent: { kind: risk === "read" ? "inspect" : risk === "protected" ? "protected-ui" : "workspace" },
      inspect,
      validate(c, x) {
        try { apply(c, x); return { ok: true } }
        catch { return { ok: false, reason: "Check the scope, value and permitted choices in Settings." } }
      },
      simulate(c, x) {
        const before = inspect(c, x.target)
        try {
          const after = inspect(apply(c, x), x.target)
          return { id, target: x.target, before, after, consequences, conflicts: [],
            eligible: !!d.policy && before.freshness === "fresh" && after.freshness === "fresh" &&
              !boundQuest(c)?.own?.party && typeof x.value === "string" && after.effective === x.value &&
              (id === "setting.god.models.fallback" ? x.value === "ask" : allowedFor(c.project!, "party").includes(x.value)) }
        } catch {
          return { id, before, after: before, consequences, conflicts: ["This change is unavailable or invalid."], eligible: false }
        }
      },
    },
  })
}

/** Compose a validated draft with subsequent changes. Never put the context in a response. */
export function workspaceOverlay(c: Context, x: Change): Context {
  const apply = overlays.get(x.id) ?? no("No workspace edit.")
  return apply(c, x)
}

function draft(c: Context, fields: Record<string, unknown>): Context {
  const p = c.project!
  return { ...c, project: projectChange(p, { id: p.id, ...fields }, {
    id: p.id, now: c.now, projects: [p], preserveReviewer: true, servers: all("server"), catalog: () => catalog(c),
  }) }
}

define({
  setting: ["god", "models", "fallback"], policy: true, sources: order("project", "fallback"),
  choices: [{ label: "Only with a rule", value: null }, { label: "Ask me", value: "ask" }, { label: "Go on with another", value: "auto" }],
  aliases: ["ask me", "only with a rule", "wait", "go on with another"],
  description: "Ask me waits for a choice or recovery. Clearing switches only for a matching rule without an explicit override. Automatic can borrow another role’s model except for Angel reviews.",
  read(c) {
    const mode = c.project!.fallback
    return known(mode ?? null, mode ?? "rule", mode ? "Explicit workspace choice." : "No saved choice. Only with a rule applies.",
      "New workspaces start on Automatic. Clearing an existing choice removes that default.")
  },
  edit: (c, x) => draft(c, { fallback: x.value }),
})
define({
  id: "order.project.partyOrder", sources: [...order("project", "partyOrder"), control("models.partyOrder")],
  title: "Party assignment order", audience: "owner", risk: "protected", link: "#w/{project}/setup/models/party",
  description: "Choose Auto or Configured order in Party settings. Configured order bypasses Teach cards for future assignments and retries.",
  choices: [{ label: "Auto", value: "auto" }, { label: "Configured order", value: "configured" }],
  read: c => known(c.project!.partyOrder ?? null, c.project!.partyOrder ?? "auto",
    "Auto applies without a saved mode. Explicit quest overrides take precedence."),
})
for (const tier of TIERS) {
  const link = "#w/{project}/setup/models/" + tier
  define({
    setting: ["god", "models", tier], sources: [control("models.primary." + tier),
      ...(tier === "god" ? order("project", "models") : [])],
    policy: tier === "party", aliases: ["provider", "account", "thinking effort", "primary", "route"],
    read: c => selection(c, tier, "models"),
    edit: (c, x) => draft(c, { models: { [tier]: model(x.value) } }),
  })
  define({
    id: tier === "party" ? "order.project.allowed.party" : "control.models.allowed." + tier,
    sources: [control("models.allowed." + tier), ...(tier === "party" ? order("project", "allowed") : [])],
    title: role(tier) + " alternatives", audience: "member", link, aliases: ["allow", "reorder", "backup", "remove"],
    description: "Supply up to 20 routes in order. Effort variants share quota. Listing only the primary prevents borrowing. An Angel never borrows.",
    read: c => selection(c, tier, "allowed"), edit: (c, x) => draft(c, { allowed: { [tier]: x.value } }),
  })
  if (tier === "god") continue
  define({
    id: "order.quest.model." + tier, scope: "quest", link, title: "Override the quest " + role(tier),
    sources: [control("quest.model." + tier), ...(tier === "leader" ? [...order("quest.model"), ...order("quest.model", "id", "tier", "model")] : []),
      ...order("quest.model", tier)],
    description: "Override this quest until cleared. Clearing returns to workspace routing. A matching model wait can reopen work.",
    choices: [{ label: "Use workspace choice", value: null }],
    read: c => selection(c, tier, "own"),
    edit(c, x) {
      const q = boundQuest(c)!
      if (c.project!.archived || staging(get("quest", q.id) ?? q) || q.state === "delivered" || q.state === "stopped") no("Quest unavailable.")
      const own = { ...q.own }
      if (x.value === null) delete own[tier]
      else {
        const chosen = model(x.value)
        if (tier === "judge") validateAngelModels([chosen], catalog(c))
        own[tier] = chosen
      }
      return { ...c, quest: { ...q, own } }
    },
  })
}

/** A preset has no saved name. Its inverse can only describe individual
 * model choices, with the same permissions and validators as the picker. */
export function presetFields(p: Pick<Project, "models">, value: unknown, catalog: ModelList) {
  if (value && typeof value === "object" && !Array.isArray(value)) {
    const patch = value as Record<string, unknown>
    if (patch.restore !== true || Object.keys(patch).some(k => !["restore", "models", "allowed"].includes(k))) no("Invalid model choices.")
    const models = tiers(patch.models, model)
    const allowed = tiers(patch.allowed, v => list(v, 20, model))
    if (!Object.keys(models).length && !Object.keys(allowed).length) no("No model choices.")
    return { models, allowed }
  }
  const set = sets(modelChoices(catalog.models)).find(s => s.id === value) ?? no("Unknown preset.")
  if (set.id === "saving" && !set.models.judge) no("Saving needs Flash on beta.")
  const models = Object.fromEntries(changes(p.models, set).filter(d => !d.same && d.to).map(d => [d.tier, d.to]))
  return { models, allowed: set.allowed }
}

define({
  setting: ["god", "models", "sets"], sources: ["balanced", "best", "saving"].map(id => control("models." + id)),
  choices: options("balanced", "best", "saving"),
  read(c) {
    const p = c.project!
    return known(p.models, { models: p.models, allowed: p.allowed ?? {} }, "Presets save individual choices. No preset name is stored.")
  },
  edit(c, x) {
    return draft(c, presetFields(c.project!, x.value, catalog(c)))
  },
})
define({
  setting: ["god", "models", "voiceDelivery"],
  sources: [...order("project", "voiceDelivery"), control("voiceDelivery.model"), control("voiceDelivery.mode")],
  choices: options(...VOICE_DELIVERY_MODES),
  read(c) {
    const p = c.project!, saved = p.voiceDelivery ?? {}
    const keys = new Set([...Object.keys(saved), ...Object.values(p.models).map(route)])
    return known(saved, Object.fromEntries([...keys].map(k => [k, voiceDeliveryFor(p, k)])),
      "Automatic removes the route preference. Audio requires current hearing and transport evidence on the receiving server. Failure keeps the recording for retry.")
  },
  edit: (c, x) => draft(c, { voiceDelivery: x.value }),
})

function safeAddress(raw: string | undefined) {
  if (!raw) return null
  if (raw.startsWith("git@")) return hide(raw.split(/[?#]/)[0]!)
  try {
    const u = new URL(raw)
    return hide(u.protocol + "//" + u.host + u.pathname)
  } catch { return "Address hidden" }
}
for (const field of ["name", "url", "branch", "push", "live", "routing", "archived"] as const) {
  const tab = field === "push" || field === "live" ? "live" : field === "routing" ? "teach" : field === "archived" ? "archive" : "general"
  const item = field === "live" ? "site" : field === "routing" ? "words" : field === "archived" ? "archive" : field
  define({
    setting: ["god", tab, item], sources: order("project", field),
    choices: field === "push" ? options("ask", "alone") : field === "archived" ? [{ label: "Archive", value: true }, { label: "Bring back", value: false }] : [],
    read(c) {
      const p = c.project!
      const stored = c.me.owner ? get("project", p.id) : undefined
      if (field === "archived") return known(!!p.archived, p.archived ? "resting" : "active", "Bring back in Ichor → Archive. History is retained.")
      if (field === "routing") return known(!!stored?.routing, stored?.routing?.length ?? 0, "Private instruction text is withheld. Matching cards take precedence.")
      const value = field === "url" ? safeAddress(p.url || stored?.url)
        : field === "live" ? safeAddress(Object.hasOwn(p, "live") ? p.live : stored?.live) : hide(p[field])
      return known(value, value ?? "Delivery ends at repository push.", "Saved workspace setting. Connection and deployment status require separate verification.")
    },
    ...(field === "name" || field === "branch" || field === "live" || field === "url" ? {
      edit(c: Context, x: Change) {
        if ((field === "url" || field === "live") && typeof x.value === "string" && /[?#]|:\/\/[^/]*@/.test(x.value)) no("Use a public address.")
        return draft(c, { [field]: x.value })
      },
    } : {}),
  })
}
// The administration journal must be able to replay both sides without
// dropping a field, exposing credentials, or silently assigning a new ID.
function checkRepoRows(value: unknown) {
  if (!Array.isArray(value) || looksSecret(JSON.stringify(value))) return no("Check the repository list.")
  for (const row of value) {
    if (!row || typeof row !== "object" || Array.isArray(row) ||
      Object.entries(row).some(([key, v]) => !["id", "name", "url", "branch", "live"].includes(key) || typeof v !== "string"))
      no("Check the repository fields.")
    if (typeof row.url !== "string" || /[?#\\\x00-\x1f\x7f]|:\/\/[^/]*@/.test(row.url) ||
      row.live && /[?#\\]|:\/\/[^/]*@/.test(row.live)) no("Use a public address.")
    // Apply the live-address host checks to Git's three supported spellings.
    const address = row.url.replace(/^git@([^:/@]+):/, "https://$1/").replace(/^ssh:\/\//, "https://")
    if (!/^https:\/\/[^/]+\/.+/.test(address)) no("Give the address of a Git repository.")
    goodAddress(address)
  }
}

define({
  setting: ["god", "general", "repos"],
  sources: order("project", "repos"),
  read(c) {
    const repos = c.me.owner ? c.project!.repos ?? get("project", c.project!.id)?.repos : undefined
    const list = (repos ?? []).map(r => ({
      id: r.id,
      name: r.name,
      url: safeAddress(r.url),
      branch: r.branch,
      ...(r.live ? { live: safeAddress(r.live) } : {}),
    }))
    return known(list, list.length ? `${list.length} additional ${list.length === 1 ? "repository" : "repositories"}` : "Primary repository only.", "Additional repositories in this workspace are available to the God and quests.")
  },
  edit(c, x) {
    const p = c.project!
    const stored = get("project", p.id) ?? no("Workspace unavailable.")
    const url = p.url || stored.url
    checkRepoRows(x.value)
    const next = draft({ ...c, project: { ...p, url } }, { repos: x.value }).project!
    const repos = next.repos ?? []
    for (const rows of [p.repos ?? stored.repos ?? [], repos]) {
      checkRepoRows(rows)
      if (!isDeepStrictEqual(rows, parseExtraRepos(rows, url, p.name))) no("Check the repository list.")
    }
    // An absent field in a turn means redacted. A cleared draft means [].
    return { ...c, project: { ...next, url: p.url, repos } }
  },
})
define({
  setting: ["ichor", "archive", "back"], sources: [control("archive.restore")],
  read: () => {
    const count = shownProjects().filter(p => p.archived).length
    return known(count, count, "Read archived workspaces here or restore one without deleting its history.")
  },
})
define({
  setting: ["ichor", "archive", "deleted"],
  sources: [...order("project.delete"), ...order("project.delete", "what", "id", "name", "version"), control("archive.delete"), control("archive.putBack")],
  read: () => unknown("Only the owner's Archive page shows deleted projects. Deleting hides an archived project and keeps all its data."),
})
define({
  setting: ["god", "general", "logo"], sources: [...order("logo"), ...order("logo", "pick", "file", "project")],
  choices: options("auto", "file", "own", "none"),
  read(c) {
    const logo = get("project", c.project!.id)?.logo
    return known(logo?.pick ?? null, logo?.pick ?? "auto", logo?.show ? "Picture selected." : "Using the workspace sigil.")
  },
})
define({
  id: "order.project", title: "Add a workspace", scope: "global", link: "#settings/github/app",
  sources: [...order("project"), ...order("project", "id"), control("project.create"), control("add.repos"), control("add.look"), control("add.new")],
  description: "Choose an accessible repository and branch. New workspaces default to main, approval before delivery and automatic model fallback.",
  read: () => unknown("Check the repository and branch in Add a workspace. Access has not been tested."),
})
define({
  setting: ["ichor", "github", "app"], sources: [control("github.state")],
  read: () => unknown("Open GitHub settings and choose Look again to check repository access. No credentials are read here."),
})

for (const place of ["god", "ichor"] as const) {
  const local = place === "god"
  define({
    setting: [place, "teach", "cards"],
    sources: local ? [...order("teach"), ...order("teach", "project", "rules"), control("teach.workspace")] : [control("teach.global")],
    description: "Up to 24 trusted cards. Clearing a workspace inherits global rules. Clearing global rules restores built-in examples.",
    read(c) {
      const p = local ? get("project", c.project!.id) : undefined, settings = get("settings", "main")
      const saved = local ? p?.teach : settings?.teach
      const rules = rulesFor(p, settings)
      return known(saved?.length ?? null, rules.map(r => ({ model: r.model, families: r.families, examples: r.examples.length })),
        p?.teach ? "Workspace cards." : settings?.teach ? "Global cards." : "Built-in cards.", "Private wording is withheld.")
    },
  })
  define({
    setting: [place, "teach", "try"], sources: local ? [...order("teach.try"), ...order("teach.try", "project", "wish")] : [control("teach.try.global")],
    description: "Try it asks a real Leader about a sample wish and saves the last trial. It consumes quota without starting a quest.",
    read(c) {
      const trial = get("settings", "main")?.teachTry
      if (!trial || local && trial.project !== c.project?.id) return unknown("No matching trial was recorded.")
      const lost = trial.state === "asking" && c.now - trial.at >= 5 * 60_000
      if (lost) return { ...unknown("The last request timed out. Try again in Teach models."), freshness: "stale", at: trial.at }
      return { ...known(trial.state, trial.state, "Last saved trial. Sample text and provider details are private."), at: trial.at }
    },
  })
  define({
    id: "order.teach.allow." + (local ? "workspace" : "global"), scope: local ? "workspace" : "global",
    sources: [...order("teach.allow", local ? "workspace" : "global"), ...(local ? [...order("teach.allow"), ...order("teach.allow", "project", "model")] : [])],
    title: local ? "Allow a Party model here" : "Allow a Party model across active workspaces",
    link: local ? "#w/{project}/setup/teach/cards" : "#settings/teach/cards",
    description: "Adds a missing Party alternative. If any affected list is full, nothing changes.",
    read: c => local ? selection(c, "party", "allowed") : unknown("Select a model to check every active workspace’s 20-choice limit."),
  })
}
define({
  id: "order.fresh.after", sources: order("fresh", "project", "after", "drop", "forget"),
  title: "Start fresh", link: "#w/{project}/setup/memory/fresh",
  description: "Choose the conversation boundary and review any messages to drop or memory to forget. These choices require the owner.",
  read: c => known(get("project", c.project!.id)?.fresh?.length ?? 0, "Keep older messages unless explicitly dropped",
    "A stale conversation boundary is refused. Forgetting memory and dropping messages need separate review."),
})
define({
  id: "control.quota", title: "Quota remaining", description: "Inspect aggregate limits and resets. An old reading cannot establish current capacity.",
  scope: "global", audience: "member", risk: "read", sources: [control("quota")], link: "#quota", aliases: ["usage", "limit", "busy", "account"],
  read: quota,
})
function favorites(c: Context) {
  return (c.snapshot.draftStars as string[] | undefined) ?? get("settings", "main")?.stars ??
    catalog(c).models.filter(m => m.star).map(m => m.key)
}
define({
  id: "order.model.star", scope: "global", title: "Favorite models", link: "#settings/teach/cards",
  sources: [...order("model.star"), ...order("model.star", "model", "on")], risk: "low", choices: [{ label: "Star", value: true }, { label: "Unstar", value: false }],
  description: "Choose a model route and turn its star on or off for everyone. Role selections stay unchanged.",
  read(c) {
    const list = favorites(c)
    return known(list, list, "Saved favorites or provider defaults.")
  },
  edit(c, x) {
    if (!get("settings", "main")) no("Settings are not ready.")
    const value = x.value as Record<string, unknown>
    if (!value || typeof value !== "object" || Object.keys(value).some(k => k !== "on" && k !== "model" && k !== "inherit" && k !== "position")) no("Invalid favorite.")
    const key = match(value.model, MODEL_KEY_RE, "Invalid model route.")
    if (value.inherit !== undefined && value.inherit !== true) no("Invalid favorite.")
    const position = value.position
    if (position !== undefined && (value.inherit || typeof position !== "number")) return no("Invalid favorite position.")
    const base = favorites(c), on = flag(value.on)
    const draftStars = value.inherit ? inheritedStars(base, key, on) : changedStars(base, key, on, position)
    return { ...c, snapshot: { ...c.snapshot, draftStars } }
  },
})
define({
  id: "order.model.hear", scope: "global", title: "Check model hearing", link: "#settings/teach/cards",
  sources: [...order("model.hear"), ...order("model.hear", "server", "model")],
  description: "Try again in model details on one or all eligible servers. This sends a hearing probe and can consume quota.",
  read(c) {
    const rows = catalog(c).models.filter(m => m.sound?.at).map(m => ({ route: m.key, at: m.sound!.at, way: m.sound!.way }))
    return { ...unknown("Confirm hearing on the actual receiving server. A summary cannot guarantee delivery."), current: rows }
  },
})

export const exclusions: Exclusion[] = [
  ["github.create", "Creating the GitHub App exchanges credentials through the owner’s browser."],
  ["github.install", "Repository grants require confirmation at GitHub."],
  ["github.revoke", "Remove the installation or its grants directly at GitHub."],
  ["quota.login", "Only the owner enters gateway credentials in the private quota page."],
  ["quota.frame", "Account details and the authenticated quota session stay in the owner’s frame."],
  ["logo.upload", "Choose and upload a local image using the file picker."],
].map(([id, reason]) => ({ source: control(id!), kind: "protected-ui", reason: reason! }))
