/** Read only the turn's authorized snapshot. Nothing here imports the order handlers or the worker runtime. */
import { AGENT_GB, memoryHeadroom } from "../agent-memory.ts"
import { effectiveRental, globalRental, rentFields, workspaceRental } from "../fleet-change.ts"
import { hourly, SHAPES, TYPES } from "../rent-sizes.ts"
import { allowed, forGods, LEAST_DISK_GB, worker } from "../server-role.ts"
import { usable } from "../startup-memory.ts"
import type { Server, Settings } from "../types.ts"
import type { OrderName } from "../rights.ts"
import { settingSource } from "./settings.generated.ts"
import type { Adapter, Choice, Context, Entry, Exclusion, Observation, Source } from "./types.ts"

const order = (name: OrderName, field?: string): Source => ({ kind: "order", name, ...(field && { field }) })
const control = (id: string): Source => ({ kind: "control", id })
const setting = (place: "ichor" | "god", tab: string, item: string): Source => ({ kind: "setting", place, tab, item })
const protectedStep = (source: Source, reason: string): Exclusion => ({ source, kind: "protected-ui", reason })
export const exclusions: Exclusion[] = [
  protectedStep(order("agent.code"), "The one-time pairing command carries a credential. Generate it on Servers."),
  protectedStep(order("agent.revoke"), "Taking back the key disconnects the agent and stops automatic pairing."),
  protectedStep(order("rent.key"), "Only the owner can enter and verify a provider credential in Servers."),
  protectedStep(order("rent.key.gone"), "Removing a key can end machines that depend on it."),
  protectedStep(order("rent.console"), "Only the requesting owner session may receive live command output."),
  protectedStep(control("rent.console.command"), "A shell command can change files or expose credentials."),
  protectedStep(control("rent.console.health"), "Health runs commands on an awake rental."),
  protectedStep(control("rent.console.logs"), "Private logs return only to the requesting owner socket."),
  protectedStep(control("rent.console.models"), "Testing models makes real provider requests."),
  protectedStep(control("rent.copyIp"), "The network address stays on the owner's device."),
  protectedStep(control("server.pair"), "Pair without SSH and Pair again create a single-use login."),
  protectedStep(order("server", "ssh"), "The destination is private and can initiate automatic agent setup."),
  protectedStep(order("server", "gods"), "Only beta-gods may host Gods and Angels."),
  protectedStep(control("servers.rent.go"), "Resuming all rentals may incur new charges."),
  protectedStep(control("server.ssh"), "Changing the SSH destination can install and pair an agent."),
  protectedStep(control("server.gods"), "The dedicated God and Angel placement cannot be reassigned."),
  protectedStep(order("rent.wake"), "A wake can incur charges and requires fresh wallet and capacity checks."),
  protectedStep(control("servers.rent.recover"), "Only the owner can confirm the hourly rate to recover the original disk."),
  protectedStep(order("rent.go"), "Restarting rentals can immediately resume spending."),
  protectedStep(order("rent.end"), "Ending all machines may destroy disks after backup."),
  protectedStep(order("rent.archive"), "Only the owner can check a private archive and retire the exact approved sleeping disk."),
  protectedStep(order("rent.retire"), "Ending one named machine destroys its disk. Only the operator can name it."),
  protectedStep(order("server.gone"), "Removal revokes access and can retire a rented machine."),
  { source: order("watch.servers"), kind: "internal", reason: "Subscription heartbeat that gates live server and container telemetry to the open Servers page." },
]

type Snapshot = { server?: readonly Server[]; servers?: readonly Server[]; settings?: Settings | Settings[] }
function snapshot(c: Context) {
  const data = c.snapshot as Snapshot
  const main = Array.isArray(data.settings) ? data.settings.find(s => s.id === "main") : data.settings
  const servers = (data.server ?? data.servers)?.filter(s => !s.rented || (c.project ? s.rented.project === c.project.id : c.me.owner))
  return { main, servers }
}
const unknown = (why: string): Observation => ({ freshness: "unknown", evidence: [], unknown: why })
const denied = "This selection is unavailable in this conversation."
const yesNo = [{ label: "On", value: true }, { label: "Off", value: false }]
const choices = (values: readonly string[]) => values.map(value => ({ label: value, value }))
const approved = "Estimates only. Spending, key changes and machine operations require the owner's controls."
const placement = "Owned workers take new work first. Only listed workers can run under Only. Gods wait for beta-gods; Angels run on eligible owned workers or beta-gods."

function capacity(c: Context, s: Server, main?: Settings) {
  const p = c.project, r = s.rented, l = s.load
  function state() {
    if (!worker(s)) return "reserved"
    if (p && !allowed(p, s)) return "excluded"
    if (r?.drain || r?.recoveryUntil) return "draining"
    if (r && r.state !== "awake") return r.state
    if (!s.on) return "disabled"
    if (p && s.ill?.[p.id]) return "workspace unavailable"
    if (!l) return "unknown"
    if (!l.online) return "offline"
    if (!usable(l, c.now)) return "stale or invalid"
    if (l.diskGb !== undefined && l.diskGb < LEAST_DISK_GB) return "low disk"
    if (memoryHeadroom(l) / AGENT_GB + 1e-9 < 1) return "low memory"
    if (r && p && main) {
      const rules = effectiveRental(globalRental(main.rent, {}), main.rents?.[p.id]?.own)
      if (rules.use === "tests") return "tests only"
      if (!rules.on || main.rent_state?.halted) return "renting disabled"
    }
    return r ? "awake, eligibility unverified" : "available before reservations"
  }
  return { id: s.id, rented: !!r, on: s.on, state: state(),
    ...(l && usable(l, c.now) && { at: l.at, freeGb: l.freeGb, diskGb: l.diskGb, cores: l.cores, load: l.load1 }),
    ...(c.me.owner && c.audience === "private" && { connected: s.agent?.connected ?? null, ...(r?.size && { hourlyUsd: hourly(r.size, r.state === "asleep") }) }) }
}

type Rent = Settings["rent"]
type Field = typeof rentFields[number]
function rental(c: Context, main: Settings, local: boolean, item: string, patch?: Record<string, unknown>): Observation {
  const space = c.project && main.rents?.[c.project.id]
  const all = globalRental(main.rent, local ? {} : patch ?? {})
  const own = local && patch ? workspaceRental(all, space?.own, patch) : space?.own
  const r = local ? effectiveRental(all, own) : all
  const total = main.rent_state, usage = local ? space?.state : total
  const day = all.all_day_usd ?? all.day_usd, month = all.all_month_usd ?? all.month_usd
  const halted = !!total?.halted
  const evidence = [approved, "Sleeping disks still cost money. Global limits apply across workspaces."]
  if (local) evidence.push(!all.on ? "Global renting is off." : own?.on === false ? "This workspace opted out." : "Unset fields follow global settings.")
  if (halted) evidence.push("The owner stopped all rentals.")
  if (total && (total.day_usd >= day || total.month_usd >= month)) evidence.push("The shared spending cap is reached.")
  if (local && usage && (usage.day_usd >= r.day_usd || usage.month_usd >= r.month_usd)) evidence.push("The workspace spending cap is reached.")
  if (r.day_usd > day || r.month_usd > month) evidence.push("The shared cap can stop renting before the workspace cap.")
  const field = (v?: Partial<Rent>) => item === "size" ? { cpu: v?.cpu ?? null, memory_gb: v?.memory_gb ?? null }
    : item === "stop" ? halted : item === "key" ? !!space?.key?.own : item === "tools" ? main.rent_images?.shared?.tested ?? null
    : v?.[item as Field] ?? null
  const at = local ? usage && total && Math.min(usage.at, total.at) : usage?.at
  const freshness = !at || at > c.now ? "unknown" : c.now - at >= 60_000 ? "stale" : "fresh"
  if (freshness !== "fresh") evidence.push("Spending readings are stale or missing. Remaining budget is unknown.")
  return { current: field(local ? own : patch ? all : main.rent),
    effective: { value: field({ ...r, all_day_usd: day, all_month_usd: month, on: r.on && !halted }),
      enabled: r.on && !halted, dayUsd: Math.min(day, r.day_usd), monthUsd: Math.min(month, r.month_usd),
      sharedDayUsd: day, sharedMonthUsd: month, spentDayUsd: usage?.day_usd, spentMonthUsd: usage?.month_usd,
      sharedSpentDayUsd: total?.day_usd, sharedSpentMonthUsd: total?.month_usd,
      hourlyUsd: hourly(r), asleepHourlyUsd: hourly(r, true) },
    freshness, at, evidence, unknown: "Live wallet, provider availability and pending charges were not checked." }
}

type Spec = Pick<Entry, "id" | "sources" | "title" | "description" | "scope" | "audience" | "risk" | "link" | "consequences"> &
  { item: string; rent?: boolean; aliases?: string[]; choices?: Choice[] }
function define(spec: Spec): Entry {
  const { item, rent, id, risk, scope, consequences, ...rest } = spec
  const local = scope === "workspace"
  const previewRental = rent && (item === "size" || rentFields.some(k => k === item))
  const permitted = (c: Context) => (c.me.owner || (!!c.project && spec.audience === "member")) &&
    (!local || !!c.project) && (spec.audience !== "owner" || c.audience === "private")
  function inspect(c: Context, target?: string, patch?: Record<string, unknown>): Observation {
    if (!permitted(c) || (local && target !== undefined && target !== c.project?.id)) return unknown(denied)
    if (scope === "quest") return unknown("See the original quest thread for delivery and reply status.")
    if (scope === "global" && target !== undefined) return unknown(denied)
    const { main, servers } = snapshot(c)
    if (rent && item !== "machines") return main ? rental(c, main, local, item, patch) : unknown("Rental settings are unavailable.")
    const p = c.project
    const selected = servers?.filter(s => (!rent || s.rented) && (scope !== "server" || !target || s.id === target))
    if (!selected || (target && scope === "server" && !selected.length)) return unknown(denied)
    const rows = selected.map(s => capacity(c, s, main))
    const current = item === "rule" ? p?.rule : item === "servers" ? p?.servers.filter(id => selected.some(s => !s.rented && s.id === id))
      : item === "quiet" ? selected.filter(s => !s.rented).map(s => ({ id: s.id, on: s.quietThreads?.on ?? false, days: s.quietThreads?.days ?? 7 }))
      : rows.map(({ id, on }) => ({ id, on }))
    return { current, effective: rows, evidence: [placement, "Readings expire after 60 seconds. Memory reserves and pending starts reduce free slots."],
      freshness: rows.some(r => r.state === "stale or invalid") ? "stale" : !rows.length || rows.some(r => !r.at) ? "unknown" : "fresh",
      unknown: "Reservations, model availability and rental account eligibility are not verified by load readings." }
  }
  function project(c: Context, target: string | undefined, value: unknown): Observation {
    const { servers, main } = snapshot(c)
    const fail = (msg: string): never => { throw Error(msg) }
    if (!permitted(c) || (local && target !== undefined && target !== c.project?.id) || (scope === "global" && target !== undefined)) fail(denied)
    if (risk === "read" || risk === "protected" && !previewRental) fail("Use the protected control in Ichor.")
    if (rent) {
      if (!main || !previewRental) fail("Choose a rental setting.")
      let patch: Record<string, unknown> = { [item]: value }
      if (item === "size") {
        if (value === null) patch = { cpu: null, memory_gb: null }
        else if (value && typeof value === "object" && "cpu" in value && "memory_gb" in value &&
          Object.keys(value).length === 2 && typeof value.cpu === "number" && typeof value.memory_gb === "number")
          patch = { cpu: value.cpu, memory_gb: value.memory_gb }
        else fail("Choose an offered CPU and memory combination.")
      }
      if (value === undefined) fail("Supply a value or clear the override.")
      return inspect(c, target, patch)
    }
    if (!servers) return fail(denied)
    if (local && c.project) {
      const p = c.project
      if (item === "rule" && (value === "any" || value === "only" || value === "but"))
        return inspect({ ...c, project: { ...p, rule: value } }, target)
      if (item === "servers" && Array.isArray(value) && value.length <= 100 &&
          value.every(v => typeof v === "string" && servers.some(s => s.id === v && worker(s) && !s.rented)))
        return inspect({ ...c, project: { ...p, servers: [...value] } }, target)
      return fail("Choose any, only or but, and select owned workers. Beta is reserved.")
    }
    const s = servers.find(s => s.id === target)
    if (!s || (!worker(s) && !forGods(s))) return fail(denied)
    if (s.rented && (item !== "use" || s.rented.state !== "awake")) return fail(denied)
    let next: Server
    if (item === "use" && typeof value === "boolean") next = { ...s, on: value }
    else if (item === "quiet" && value && typeof value === "object" && "on" in value && typeof value.on === "boolean" &&
      "days" in value && typeof value.days === "number" && Number.isInteger(value.days) && value.days >= 1 && value.days <= 365 && Object.keys(value).length === 2)
      next = { ...s, quietThreads: { on: value.on, days: value.days } }
    else return fail("Choose on or off. Quiet threads also need 1 to 365 whole days.")
    return inspect({ ...c, snapshot: { ...c.snapshot, server: [next] } }, target)
  }
  const adapter: Adapter = {
    intent: { kind: risk === "read" ? "inspect" : risk === "protected" && !previewRental ? "protected-ui" : "fleet" },
    inspect,
    validate(c, change) {
      if (change.id !== id) return { ok: false, reason: denied }
      try { project(c, change.target, change.value) }
      catch { return { ok: false, reason: "Unavailable selection or invalid value for this control." } }
      return { ok: true }
    },
    simulate(c, change) {
      const { target, value } = change
      const before = inspect(c, target), valid = adapter.validate(c, change)
      const after = valid.ok ? project(c, target, value) : before
      const conflicts = valid.ok ? [] : [valid.reason]
      if (valid.ok && rent) {
        const main = snapshot(c).main!
        const limits = after.effective as { dayUsd: number; monthUsd: number; sharedDayUsd: number; sharedMonthUsd: number }
        const all = globalRental(main.rent, {})
        const r = effectiveRental(all, local ? main.rents?.[c.project!.id]?.own : undefined)
        if ((item === "day_usd" && typeof value === "number" && value > r.day_usd) ||
          (item === "month_usd" && typeof value === "number" && value > r.month_usd) ||
          limits.dayUsd > r.day_usd || limits.monthUsd > r.month_usd ||
          limits.sharedDayUsd > (all.all_day_usd ?? all.day_usd) || limits.sharedMonthUsd > (all.all_month_usd ?? all.month_usd))
          conflicts.push("Raising a spending cap requires separate owner approval.")
        conflicts.push(...after.evidence.filter(e => e.includes("cap")))
      }
      if (valid.ok && local && !rent && Array.isArray(after.effective) && !after.effective.some(s => s.state === "available before reservations"))
        conflicts.push("No owned worker currently shows room for new work.")
      if (valid.ok && item === "use" && !rent && value === false) {
        const s = snapshot(c).servers?.find(s => s.id === target)
        if (s && forGods(s)) conflicts.push("God conversations and Angel reviews will wait for beta-gods.")
      }
      return { id, target, before, after, conflicts, consequences, eligible: !conflicts.length && risk !== "protected" }
    },
  }
  return { aliases: [], choices: [], ...rest, id, scope, risk, consequences, adapter,
    policyEligible: false, reversibility: risk === "read" ? "none" : "manual" }
}

function fieldEntry(place: "ichor" | "god", tab: "servers" | "rent", item: string, ...more: Source[]) {
  const meta = settingSource(place, tab, item), local = place === "god", rent = tab === "rent"
  const read = ["tools", "machines"].includes(item)
  const options = item === "rule" ? [{ label: "On any", value: "any" }, { label: "Only on these", value: "only" }, { label: "Not on these", value: "but" }] : item === "type" ? choices(TYPES)
    : item === "size" ? SHAPES.map(({ cpu, memory_gb }) => ({ label: cpu + " cores, " + memory_gb + " GB", value: { cpu, memory_gb } }))
    : item === "use" && rent ? choices(["both", "tests", "write"]) : ["use", "on", "adaptive"].includes(item) ? yesNo : []
  return define({ id: ["setting", place, tab, item].join("."), item, rent,
    sources: [setting(place, tab, item), ...more], title: meta.name, description: meta.what,
    scope: local ? "workspace" : item === "use" && !rent ? "server" : "global", audience: meta.who,
    link: rent ? "#servers" : (local ? "#w/{project}/setup/" : "#settings/") + tab + "/" + item,
    aliases: [meta.words || meta.tabName], choices: local && rent && !read && item !== "key" ? [...options, { label: "Follow global settings", value: null }] : options,
    consequences: [meta.help || meta.what, rent ? approved : placement,
      ...(!rent && item === "use" ? ["Pausing a machine affects every workspace using it."] : [])],
    risk: read ? "read" : rent || ["add", "remove"].includes(item) ? "protected" : "consequential" })
}

const rentalFields = (local: boolean) => {
  const name = local ? "rent.of" : "rent"
  const fields = ["on", "day_usd", "month_usd", "type", "size", "disk_gb", "machines",
    ...(local ? ["key"] : ["all_day_usd", "all_month_usd", "tools", "use", "adaptive", "wait_s", "idle_min", "delete_days", "stop"])]
  return fields.map(item => {
    const sources: Source[] = []
    if (item === "on") sources.push(order(name))
    if (item === "size") sources.push(order(name, "cpu"), order(name, "memory_gb"))
    if (rentFields.some(k => k === item)) sources.push(order(name, item))
    if (!local && item === "stop") sources.push(order("rent.stop"), control("servers.rent.stop"))
    return fieldEntry(local ? "god" : "ichor", "rent", item, ...sources)
  })
}
export const entries: Entry[] = [
  fieldEntry("god", "servers", "rule", order("project", "rule"), control("workspace.placement")),
  fieldEntry("god", "servers", "servers", order("project", "servers"), control("workspace.workers")),
  fieldEntry("ichor", "servers", "use", order("server"), order("server", "on"), control("servers.toggle")),
  fieldEntry("ichor", "servers", "add", control("servers.add")),
  fieldEntry("ichor", "servers", "remove", control("servers.remove")),
  ...rentalFields(false), ...rentalFields(true),
  ...(["rent", "rent.of"] as const).flatMap(name => {
    const local = name === "rent.of"
    return (local ? ["use", "adaptive", "wait_s", "idle_min", "delete_days", "always"] : ["always"]).map(item => {
      const meta = item === "always" ? undefined : settingSource("ichor", "rent", item)
      return define({ id: "order." + name + "." + item, sources: [order(name, item)], item, rent: true,
        title: meta?.name ?? "Rent alongside owned machines", description: meta?.what ?? "Allow paid workers before owned capacity fills.",
        scope: local ? "workspace" : "global", audience: "owner", risk: "protected",
        link: "#servers",
        choices: item === "use" ? choices(["both", "tests", "write"]) : ["always", "adaptive"].includes(item) ? yesNo : [],
        consequences: [meta?.help ?? "Using rentals immediately can increase spending.", approved] })
    })
  }),
  define({ id: "control.fleet.capacity", item: "capacity", title: "Worker capacity", description: "Why is work waiting for a machine?",
    sources: [control("fleet.capacity"), control("servers.machines")], aliases: ["offline", "memory", "disk", "load", "slots", "reserved"],
    scope: "server", audience: "member", risk: "read", link: "#servers", consequences: [placement] }),
  define({ id: "order.agent.list", item: "connections", title: "Who joined", description: "Inspect machine agent connections.",
    sources: [order("agent.list"), control("servers.connections")], scope: "server", audience: "owner", risk: "read", link: "#servers",
    consequences: ["A connected agent can be idle. Connection alone does not establish capacity."] }),
  define({ id: "order.server.quiet", item: "quiet", title: "Settle quiet threads", description: "Set the number of quiet days on an owned server.",
    sources: [order("server.quiet"), order("server.quiet", "on"), order("server.quiet", "days"), control("server.quiet.days")], scope: "server", audience: "owner", risk: "consequential", link: "#schedules",
    consequences: ["After 1 to 365 quiet days, eligible threads can be settled automatically."] }),
  define({ id: "order.agent.say", item: "say", title: "Message a quest agent", description: "Send a follow-up to a specific quest thread.",
    sources: [order("agent.say")], scope: "quest", audience: "owner", risk: "protected", link: "#w/{project}/quest/{quest}",
    consequences: ["A follow-up can change work in progress. Open the original thread to send it."] }),
  define({ id: "order.rent.sleep", item: "machines", rent: true, title: "Sleep after work", description: "Drain an awake rental.",
    sources: [order("rent.sleep")], scope: "server", audience: "owner", risk: "protected", link: "#servers",
    consequences: ["Active jobs finish first. Disk charges continue and new work can wake it again."] }),
]
