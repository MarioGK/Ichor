import { policyStore } from "../policies/store.ts"
import { adminDevice } from "../admin/origin.ts"
import { projectRole } from "../access.ts"
import { allow } from "../allow.ts"
import { live, sessionAccount, type Me } from "../auth.ts"
import { member, seen, seesServer } from "../member.ts"
import { policyScope } from "../policies/scope.ts"
import { MOVES, ORDERS, type Right } from "../rights.ts"
import { seesSetting, type SettingContext } from "../setting-metadata.ts"
import { speech } from "../speech.ts"
import { worker } from "../server-role.ts"
import { shownProjects } from "../project-trash.ts"
import { all, get, state } from "../store.ts"
import type { Project, Quest } from "../types.ts"
import { captureQuestRevision } from "./actions.ts"
import { registry } from "./registry.ts"
import { settingSource } from "./settings.generated.ts"
import type { Context, Entry } from "./types.ts"

type Scope = { project?: string; quest?: string; audience: Context["audience"] }
type Binding = Scope & { policy?: string; me: Me; socket?: object; device?: string; checkTurn?: () => void }
const registered = new Set(registry)
const bindings = new WeakMap<Context, Binding>()
const valid = (s: unknown): s is string => typeof s === "string" && !!s && s.length <= 160 && !/[\s\x00-\x1f]/.test(s)
function deny(): never { throw Error("Control unavailable.") }

function resolve({ policy, me, project, quest, audience, socket, device, checkTurn }: Binding) {
  checkTurn?.()
  if (socket && (!device || device !== adminDevice(socket, me))) deny()
  if (!me || me.trying || !valid(me.session) || !valid(me.id) || !["private", "shared"].includes(audience)) deny()
  const scope = policy && policyScope(policy)
  if (scope && (scope.project !== project || quest || socket || audience !== "private")) deny()
  const actor: Me | undefined = scope ? scope.me : live(me.session)
  if (!actor || actor.trying || actor.id !== me.id || actor.owner !== me.owner) deny()
  const user = scope ? get("user", actor.id) : sessionAccount(actor.session, actor.id)
  if (!user || user.role !== (actor.owner ? "owner" : "guest")) deny()
  if (quest !== undefined && !valid(quest) || project !== undefined && !valid(project)) deny()
  const q = quest ? get("quest", quest) : undefined
  if (quest && (!q || project && project !== q.project)) deny()
  const id = project ?? q?.project
  const p = id ? get("project", id) : undefined
  const role = id && projectRole(actor, id)
  if (q && !p) deny()
  if (id && (!role || !p || !actor.owner && p.archived)) deny()
  if (audience === "shared" && (!p || p.archived)) deny()
  const owner = audience === "private" && actor.owner
  const view = seen(actor)
  const settings: SettingContext = {
    role: owner ? "owner" : p || view.gods.size ? "member" : "guest",
    p: { projectOwner: audience === "private" && role === "owner" },
    live: { get speech() { return speech() }, get project() { return owner ? shownProjects() : [] } },
  }
  return { policy, actor, owner, view, settings, p, q, audience, socket, device, checkTurn }
}
type Access = ReturnType<typeof resolve>

/** Rebuild diagnostic inputs from the store. No command output, addresses, provider
 * identities, free text, raw session rows or credentials enter the evidence bag. */
function evidence({ owner, p, actor, settings, audience }: Access) {
  const server = settings.role === "guest" ? [] : all("server").flatMap(s => {
    const r = s.rented, l = s.load
    if (r && (p ? r.project !== p.id : !owner)) return []
    const ill = p && s.ill?.[p.id]
    return [{
      id: s.id, on: s.on, ssh: null, only: worker(s) ? undefined : "gods",
      load: l && { at: l.at, online: l.online, cores: l.cores, freeGb: l.freeGb,
        totalGb: l.totalGb, load1: l.load1, diskGb: l.diskGb },
      ill: ill && p ? { [p.id]: { since: ill.since, next: ill.next, n: ill.n, why: "" } } : undefined,
      agent: owner && s.agent ? { connected: s.agent.connected, joined: s.agent.joined } : undefined,
      quietThreads: owner ? s.quietThreads : undefined,
      rented: r && { project: r.project, state: r.state, made: r.made, instance: "", drain: r.drain,
        recoveryUntil: r.recoveryUntil, size: owner ? r.size : undefined },
    }]
  })
  const main = owner ? get("settings", "main") : undefined
  const rent = p && main?.rents?.[p.id]
  const usage = (x?: { at: number; day_usd: number; month_usd: number }) =>
    x && { at: x.at, day_usd: x.day_usd, month_usd: x.month_usd }
  const rank = p && owner ? get("user", actor.id)?.inboxPriority?.[p.id] : undefined
  return {
    server, store: state.kind, version: process.env.ICHOR_VERSION,
    user: audience === "private" ? { id: actor.id, inboxPriority: p && rank ? { [p.id]: rank } : {} } : undefined,
    speech: owner && speech(), wordCount: main?.words?.length,
    settings: main && {
      id: "main", rent: main.rent, limits: main.limits, stars: main.stars,
      rent_images: { shared: { tested: main.rent_images?.shared?.tested } },
      rent_state: main.rent_state && { ...usage(main.rent_state), halted: main.rent_state.halted },
      rents: p && rent ? { [p.id]: { own: rent.own, state: usage(rent.state), key: { own: !!rent.key?.own } } } : {},
    },
  }
}

function snapshot(a: Access): Context {
  const { actor, owner, view, p, q, audience } = a
  // Even the global owner speaks with member visibility in a shared conversation.
  const visible = audience === "shared" && p
    ? { ...view, gods: new Set([p.id]), owned: new Set<string>() } : view
  const w = owner ? p : p && member(visible, "project", p) as Project | undefined
  const task = owner ? q : q && member(visible, "quest", q) as Quest | undefined
  if (p && !w || q && !task) deny()
  const project: Project | undefined = w && {
    id: w.id, name: w.name, url: "", branch: w.branch, models: w.models, allowed: w.allowed,
    fallback: w.fallback, rule: w.rule, servers: w.servers, push: w.push, voiceDelivery: w.voiceDelivery,
    ...(owner && !a.policy && w.partyOrder !== undefined && { partyOrder: w.partyOrder }),
    archived: w.archived, projectOwner: a.settings.p?.projectOwner, care: w.care,
  }
  const quest: Quest | undefined = task && {
    id: task.id, project: task.project, n: task.n, title: "", goal: "", round: task.round, state: task.state,
    at: task.at, by: task.by, instead: task.instead, may: task.may,
    ...(owner && { deadlineRev: task.deadlineRev }),
  }
  // Search and explanation need no metrics. Materialize this turn's immutable
  // evidence only on first use by an authorized adapter.
  const base = structuredClone({ me: { ...actor, owner }, project, quest, audience, ...(a.device && { device: a.device }), now: Date.now() })
  // Party projections read the current catalog. They need no account,
  // fleet or other policy evidence from the general diagnostic snapshot.
  if (a.policy) return { ...base, snapshot: {} }
  let data: Context["snapshot"] | undefined
  const result: Context = { ...base, get snapshot() {
    if (!data) {
      const fresh = resolve({ me: actor, project: p?.id, quest: q?.id, audience, socket: a.socket, device: a.device, checkTurn: a.checkTurn })
      const inputs = structuredClone(evidence(fresh))
      // Keep the private ledger out of general evidence and serialized snapshots.
      if (owner && p) Object.defineProperty(inputs, "policyState", { get() {
        const access = current(result)
        if (!access.owner || !access.p || access.p.archived) deny()
        const views = policyStore.inspect(result)
        return {
          current: views.map(({ id, revision, status }) => ({ id, revision, status })),
          effective: views.filter(v => v.status === "active").map(({ id, remaining, nextAllowedAt, expiresAt }) =>
            ({ id, remaining, nextAllowedAt, expiresAt })),
          freshness: "fresh", at: Date.now(), evidence: ["Private workspace policy ledger. Limits and evidence still apply."],
        }
      } })
      data = freeze(inputs)
    }
    return data
  } }
  if (q && p) captureQuestRevision(result, q, p)
  return result
}

function freeze<T>(value: T): T {
  if (value && typeof value === "object" && !Object.isFrozen(value)) {
    Object.freeze(value)
    for (const key of Object.keys(value)) {
      const prop = Object.getOwnPropertyDescriptor(value, key)
      if (prop && "value" in prop) freeze(prop.value)
    }
  }
  return value
}

/** Only the authenticated server turn supplies these arguments. Never accept a serialized Context. */
export function context(me: Me, { project, quest, audience }: Scope, socket?: object, checkTurn?: () => void): Context {
  const binding = { me: { ...me }, project, quest, audience, socket, checkTurn, device: socket && adminDevice(socket, me) }
  const result = freeze(snapshot(resolve(binding)))
  bindings.set(result, { ...binding, project: result.project?.id })
  return result
}

/** Background authority has no session or socket. Only the Party writer and
 * read-only comparison of the other model roles are available. */
export function policyContext(policy: string): Context {
  const binding: Binding = { policy, ...policyScope(policy), audience: "private" }
  const result = freeze(snapshot(resolve(binding)))
  bindings.set(result, binding)
  return result
}

function current(c: Context) {
  const binding = bindings.get(c)
  if (!binding) deny()
  return resolve(binding)
}

// An explicit quest may narrow a workspace turn. A quest turn cannot be retargeted.
function narrow(a: Access, e: Entry, target?: string): Access {
  if (e.scope !== "quest" || a.q || !a.p || !valid(target)) return a
  const q = get("quest", target)
  if (!q || q.project !== a.p.id) deny()
  return { ...a, q }
}

function permits(a: Access, e: Entry, target: string | undefined, change: boolean) {
  const { p, q, actor, owner, settings, audience } = a
  if (a.policy && (change ? !["setting.god.models.party", "setting.god.models.fallback"].includes(e.id) || !e.policyEligible :
    !/^setting[.]god[.]models[.](party|leader|god|helper|judge|fallback)$/.test(e.id))) return false
  if (!registered.has(e) || target !== undefined && !valid(target)) return false
  if (audience === "shared" && (e.scope !== "workspace" && e.scope !== "quest" || e.audience === "own")) return false
  if (!owner) {
    if (e.audience === "owner" || e.audience === "projectOwner" && !settings.p?.projectOwner ||
        e.audience === "member" && settings.role === "guest" || e.audience === "own" && e.scope === "quest" && q?.by !== actor.id) return false
  }
  switch (e.scope) {
    case "workspace": if (!p || target && target !== p.id) return false; break
    case "quest": if (!q || target && target !== q.id) return false; break
    case "server": {
      if (!target) { if (change) return false; break }
      const server = get("server", target)
      if (!server || !owner && !seesServer(server, a.view.gods) || p && server.rented?.project && server.rented.project !== p.id) return false
      break
    }
    case "personal":
      // Only the private review reader accepts a draft ID. The adapter checks authorship and every workspace.
      if (target !== undefined && (change || e.id !== "order.brainstorm.reviewed")) return false
      break
    default: if (target !== undefined) return false
  }
  if (change && (e.risk === "protected" || e.risk === "read" || ["inspect", "protected-ui"].includes(e.adapter.intent.kind))) return false
  for (const s of e.sources) {
    if (s.kind === "setting") {
      if (s.place === "god" && !p || !seesSetting(settingSource(s.place, s.tab, s.item), settings)) return false
    }
    if (owner) continue
    if (s.kind === "move") {
      if (!q || audience === "shared" && MOVES[s.what] !== "member") return false
      allow(actor, "quest", { id: q.id, what: s.what })
    }
    if (s.kind !== "order" || !change && e.sources.some(x => x.kind === "setting")) continue
    const right: Right = ORDERS[s.name]
    if (right.who === "all") continue
    if (right.who === "owner") return false
    if (right.of === "server") {
      if (target) allow(actor, s.name, { id: target, on: true })
      else if (change) return false
      continue
    }
    if (!p) return false
    if (right.who === "projectOwner" && !settings.p?.projectOwner) return false
    if (right.of === "quest") {
      if (!q || s.name === "quest" && !e.sources.some(x => x.kind === "move")) return false
      if (e.id === "order.quest.retryPreview") allow(actor, s.name, { id: q.id, what: "again" })
      else if (s.name === "quest.watch") allow(actor, s.name, { id: q.id })
      else if (s.name !== "quest") allow(actor, s.name, { quest: q.id })
    } else if (right.of === "project") {
      const field = s.field ? { [s.field]: true } : {}
      allow(actor, s.name, s.name === "project" ? { id: p.id, ...field } : { project: p.id, ...field })
    } else if (change) return false
  }
  return true
}

export type Mode = "read" | "explain" | "inspect" | "preview" | "change"
export function authorized(c: Context, entry: Entry, target: string | undefined, mode: Mode): boolean {
  try {
    if (!["read", "explain", "inspect", "preview", "change"].includes(mode)) return false
    return permits(narrow(current(c), entry, target), entry, target, mode === "change" || mode === "preview")
  } catch { return false }
}

/** A synchronous read checks the session once and collects evidence only for a permitted entry. */
export function reader(c: Context) {
  const a = current(c)
  return {
    visible(e: Entry, target?: string) {
      try { return permits(narrow(a, e, target), e, target, false) } catch { return false }
    },
    inspect(e: Entry, target?: string) {
      const fresh = narrow(current(c), e, target)
      if (!permits(fresh, e, target, false)) deny()
      // Device evidence and the private policy ledger are bound to the original context.
      const bound = e.scope === "device" || e.id.startsWith("control.policy.")
      const result = e.adapter.inspect(bound ? c : snapshot(fresh), target)
      if (target && e.id === "control.fleet.capacity" && result.at === undefined) {
        return { ...result, at: get("server", target)?.load?.at }
      }
      return result
    },
  }
}

/** Server-only identity, never taken from a device message or from snapshot data. */
export function preferenceOrigin(c: Context) {
  const a = current(c)
  if (a.audience !== "private" || !a.p || a.p.archived || !c.device ||
    !("socket" in a) || !a.socket || typeof a.socket !== "object") deny()
  return { socket: a.socket, turn: a.actor.owner ? a.p.god : a.p.memberGod, project: a.p.id, revision: a.p.peopleRev }
}
