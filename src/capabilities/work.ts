import { projectRole } from "../access.ts"
import { defaultZone, parseWhen } from "../habits.ts"
import { member, seen } from "../member.ts"
import type { OrderName } from "../rights.ts"
import { scheduleModel, supportedRoutineModel } from "../schedule-model.ts"
import { DEFAULT_WHEN, SCHEDULE_IDS } from "../schedules.ts"
import { looksSecret } from "../secret.ts"
import { addressOf } from "../setting-metadata.ts"
import { all, automationPaused, get, manualOnly } from "../store.ts"
import { parseOwnerWhen } from "../todos.ts"
import type { Habit, Project, Schedule, When } from "../types.ts"
import { nextRun, validZone } from "../when.ts"
import { settingSource } from "./settings.generated.ts"
import type { Change, Context, Entry, Exclusion, Observation, Source } from "./types.ts"

const order = (name: OrderName, field?: string): Source => ({ kind: "order", name, ...(field && { field }) })
const orderFields: Partial<Record<OrderName, string[]>> = {
  "people.add": ["project", "email", "role", "peopleRev"],
  "people.inviteOwner": ["project", "email", "peopleRev"],
  "people.unadd": ["email", "peopleRev"],
  "people.role": ["project", "user", "role", "peopleRev"],
  "people.remove": ["user", "peopleRev"],
  "memory.add": ["project", "text"], "memory.forget": ["project", "memory"],
  "leader.forget": ["id", "memory", "skill"],
  home: ["url"], "home.local": ["project", "ask", "op", "path", "commit", "base", "text"],
  "home.read": ["ask", "path", "version", "withPrev"], "home.list": ["ask"],
  "home.save": ["ask", "ops", "why", "strict", "id"], "home.history": ["ask", "path"],
  "home.takeBack": ["ask", "version"], "home.refresh": ["ask"],
  "skills.draft": ["action", "source", "revision", "name", "text"],
  "skills.text": ["name"], "skills.accept": ["name", "hash"], "skills.take": ["name", "server", "hash"],
  schedule: ["id", "on", "when", "tz", "model"], "schedule.run": ["id", "project"],
  "routine.undo": ["id"], suggestion: ["id", "what"],
  habit: ["id", "project", "text", "on", "when", "tz", "model", "tidyOnly"], "habit.gone": ["id"],
  todo: ["id", "project", "text", "state", "when", "top"],
}
const control = (id: string): Source => ({ kind: "control", id })
const unavailable = (unknown: string): Observation => ({ freshness: "unknown", evidence: [], unknown })
const denied = () => unavailable("Unavailable for this recipient or target. Refresh the private view.")
const fact = (current: unknown, reason: string, effective: unknown = current): Observation =>
  ({ current, effective, evidence: [reason], freshness: "fresh" })

type View = { c: Context; p?: Project; target?: string }
type Read = (view: View, change?: Change) => Observation
type Definition = Pick<Entry, "id" | "title" | "description" | "sources" | "scope" | "audience" | "link"> &
  Partial<Pick<Entry, "aliases" | "choices" | "reversibility">> & { consequence: string; read?: Read; edit?: boolean; inspectOnly?: boolean }

function define(d: Definition): Entry {
  const consequences = [d.consequence]
  const risk = d.inspectOnly ? "read" : d.edit ? "consequential" : "protected"
  function observe(c: Context, target?: string, change?: Change): Observation {
    const { me } = c
    if (me.trying || c.audience !== "private" || (d.audience === "owner" && !me.owner)) return denied()
    const p = d.scope === "workspace" && c.project ? get("project", c.project.id) : undefined
    if (d.scope === "workspace") {
      if (!p || !c.project) return denied()
      const role = projectRole(me, p.id)
      if (!role || (!me.owner && p.archived) || (d.audience === "projectOwner" && role !== "owner")) return denied()
      if (c.project.peopleRev !== undefined && c.project.peopleRev !== (p.peopleRev ?? 0))
        return { freshness: "stale", evidence: [], unknown: "Membership changed. Refresh People." }
      if (change && p.archived) return denied()
    }
    if (target !== undefined && (!p || target !== p.id)) return denied()
    if (change && !d.edit) return unavailable(d.inspectOnly ? "This is a read-only view." : d.consequence)
    if (change && (change.id !== d.id || change.value === undefined)) return denied()
    if (!d.read) return unavailable(d.consequence)
    try {
      return d.read({ c, p }, change)
    } catch {
      return unavailable("Check the days, time zone, provider and effort against the available schedule choices.")
    }
  }
  return {
    id: d.id, title: d.title, description: d.description, link: d.link,
    sources: d.sources.flatMap(s => s.kind === "order" && !s.field
      ? [s, ...(orderFields[s.name] ?? []).map(field => order(s.name, field))] : [s]),
    scope: d.scope, audience: d.audience, aliases: d.aliases ?? [], consequences, choices: d.choices ?? [],
    risk, reversibility: d.reversibility ?? "none", policyEligible: false,
    adapter: {
      intent: { kind: d.edit ? "work" : d.inspectOnly ? "inspect" : "protected-ui" },
      inspect: (c, target) => observe(c, target),
      validate(c, change) {
        const result = observe(c, change.target, change)
        return result.freshness === "fresh" ? { ok: true } : { ok: false, reason: result.unknown ?? d.consequence }
      },
      simulate(c, change) {
        const before = observe(c, change.target)
        const after = observe(c, change.target, change)
        const eligible = before.freshness === "fresh" && after.freshness === "fresh"
        return { id: d.id, ...(eligible && change.target && { target: change.target }), before, after,
          consequences, conflicts: eligible ? [] : [after.unknown ?? before.unknown ?? d.consequence], eligible }
      },
    },
  }
}

const people: Read = ({ c, p, target }) => {
  if (!p || target !== undefined) return denied()
  const role = projectRole(c.me, p.id)
  const members = p.members ?? []
  const pending = p.expected ?? []
  const owners = pending.filter(address => p.expectedOwners?.includes(address)).length
  return fact({
    role: c.me.owner ? "global owner" : role === "owner" ? "project Owner" : "Member",
    members: members.length,
    ...(role === "owner" && { projectOwners: members.filter(id => p.owners?.includes(id)).length,
      pendingMembers: pending.length - owners }),
    ...(c.me.owner && { pendingOwners: owners, peopleRev: p.peopleRev ?? 0 }),
  }, "Current membership grants access. Pending invitations grant nothing until verified sign-in.")
}

const memory: Read = ({ c, p, target }) => {
  if (!p || target !== undefined) return denied()
  const visible = c.me.owner ? p : member(seen(c.me), "project", p) as Project | undefined
  return visible ? fact(visible.memory?.length ?? 0, "Count of visible notes. Open Memory to review their wording.") : denied()
}

const care: Read = ({ c, p, target }, change) => {
  if (!p || target !== undefined || (change && typeof change.value !== "boolean")) return denied()
  if (change && c.project?.care !== p.care) return unavailable("Care changed. Refresh the workspace.")
  const value = change ? change.value : p.care ?? null
  const enabled = value !== false && !p.archived && !automationPaused && !manualOnly
  function active(id: "memory" | "learn") {
    const overlay = c.snapshot.overlay
    const key = JSON.stringify(["order.schedule", null])
    const proposed = overlay && typeof overlay === "object" ? Reflect.get(overlay, key) : undefined
    if (Array.isArray(proposed)) return proposed.some(row => row.id === id && row.on === true)
    return !!get("schedule", id)?.on
  }
  return fact(value, "Care defaults on. Automatic work also needs an active workspace, automation and an enabled schedule.", {
    enabled, memory: enabled && active("memory"), learn: enabled && active("learn"),
  })
}

function fields(value: unknown, keys: string[]): value is Record<string, unknown> {
  return !!value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype &&
    Object.keys(value).length > 0 && Reflect.ownKeys(value).every(k => {
      const field = Object.getOwnPropertyDescriptor(value, k)
      return typeof k === "string" && keys.includes(k) && field?.enumerable && "value" in field && field.value !== undefined
    })
}

// Never call ensureDefaults, setSchedule or setHabit while projecting. They persist even some defaults.
const timing: Read = ({ c, p, target }, change) => {
  const id = SCHEDULE_IDS.find(id => id === target)
  const saved = p && target ? get("habit", target) : undefined
  if (p && (!saved || saved.project !== p.id)) return denied()
  const old: Schedule | Habit | undefined = p ? saved : id && (get("schedule", id) ??
    { id, on: false, when: DEFAULT_WHEN[id], tz: defaultZone(), from: c.now })
  if (!old) return denied()
  const threads = !p && id === "threads"
  const patch = change?.value
  let { when, tz, on, model } = old
  if (change) {
    if (!fields(patch, ["when", "tz", "on", "model"])) return denied()
    if ("on" in patch) {
      if (typeof patch.on !== "boolean") return denied()
      on = patch.on
    }
    if ("tz" in patch) {
      if (!validZone(patch.tz)) return denied()
      tz = patch.tz
    }
    if ("when" in patch) {
      if (!fields(patch.when, ["days", "at", "every", "from", "to"])) return denied()
      when = parseWhen(patch.when)
    }
    if ("model" in patch) {
      if (threads || (typeof patch.model === "string" && looksSecret(patch.model))) return denied()
      model = scheduleModel(patch.model)
    }
  }
  if (!validZone(tz)) return denied()
  const safeWhen: When = parseWhen(when)
  const reset = !old.on || tz !== old.tz || JSON.stringify(when) !== JSON.stringify(old.when)
  const next = !on ? null : change && (reset || old.next === undefined)
    ? nextRun(safeWhen, tz, !reset && "from" in old ? old.from : c.now) : old.next ?? null
  const choice = threads ? undefined : !model ? null : supportedRoutineModel(model) && !looksSecret(model) ? model : "unknown"
  const enabled = on && !automationPaused && !manualOnly && !p?.archived
  return {
    ...fact({ on, when: safeWhen, tz, ...(threads ? {} : { model: choice }), ...(saved && { tidyOnly: !!saved.tidyOnly }) },
      threads ? "Thread cleanup uses fixed rules and no model." : "A cleared choice uses the ordinary default. Check Requested and Confirmed in run history for actual use. Capacity can delay dispatch.",
      { enabled, next: enabled ? next : null, ...(threads ? {} : { requested: choice ?? "ordinary default" }) }),
    ...(choice === "unknown" && { unknown: "The saved model could not be identified safely." }),
  }
}

const priorities: Read = ({ p, target, c }, change) => {
  if (!p) return denied()
  const t = target && get("todo", target)
  if (!t || t.project !== p.id || t.state !== "open") return denied()
  let when = t.when
  if (change) {
    const x = change.value
    if (!fields(x, ["changed", "when"]) || x.changed !== t.changed || !("when" in x)) return denied()
    try {
      when = x.when === null ? undefined : parseOwnerWhen(x.when, p.id, c.now)
    } catch {
      return unavailable("Choose a future time or an open quest in this workspace.")
    }
  }
  let projected: unknown = null
  if (when && "at" in when) projected = { at: when.at }
  else if (when && "now" in when) projected = "now"
  else if (when) {
    const q = get("quest", "after" in when ? when.after : when.with)
    projected = q?.project === p.id ? { trigger: "after" in when ? "after" : "tracking", quest: q.n } : "broken link"
  }
  return fact({ changed: t.changed, when: projected, due: change && JSON.stringify(t.when) !== JSON.stringify(when) ? false : !!t.due },
    "Use the current changed timestamp. Only an open quest in this workspace can trigger a new follow-up.")
}

// The outer target is always the authorized workspace (or absent globally).
// Select a record only from that scope, so a guessed ID never widens access.
function collection(kind: "habit" | "schedule" | "todo", read: Read): Read {
  return ({ c, p }, change) => {
    const ids = kind === "schedule" ? SCHEDULE_IDS : kind === "habit"
      ? all("habit").filter(h => h.project === p?.id).map(h => h.id)
      : all("todo").filter(t => t.project === p?.id && t.state === "open").map(t => t.id)
    let selected: string | undefined, edit: Change | undefined
    if (change) {
      if (!fields(change.value, kind === "todo" ? ["id", "changed", "when"] : ["id", "on", "tz", "when", "model"])) return denied()
      const { id, ...value } = change.value
      if (typeof id !== "string" || !ids.some(key => key === id)) return denied()
      selected = id
      edit = { ...change, value }
    }
    const current: object[] = [], effective: object[] = []
    const evidence = new Set<string>()
    for (const id of ids) {
      if (!/^[\w.-]{1,80}$/.test(id) || looksSecret(id)) return denied()
      const row = read({ c, p, target: id }, id === selected ? edit : undefined)
      if (row.freshness !== "fresh" || row.unknown) return unavailable(row.unknown ?? "Refresh this list.")
      current.push({ id, ...row.current as object })
      effective.push({ id, ...row.effective as object })
      for (const line of row.evidence) evidence.add(line)
    }
    if (!ids.length) evidence.add(kind === "todo" ? "No open private priorities." : "No recurring wishes here.")
    return { current, effective, freshness: "fresh", evidence: [...evidence] }
  }
}

const library: Read = ({ target }) => target !== undefined ? denied() : {
  ...fact({ connected: !!get("settings", "main")?.home }, "Disconnecting preserves each God’s private local Git history."),
  unknown: "Check sync and pending writes in the shared library. No repository address or content is included.",
}

const schedules: Read = ({ c, p, target }) => {
  if (!p || target !== undefined) return denied()
  if (!c.me.owner) return fact("history", "Members can open workspace history. Only the global owner manages schedules.")
  const wishes = all("habit").filter(h => h.project === p.id)
  return fact({ routines: wishes.length, on: wishes.filter(h => h.on).length },
    "Run now can dispatch a paused wish. Turning it off only stops future automatic dispatch.")
}

const switches = [{ label: "On", value: true }, { label: "Off", value: false }]
function setting(tab: string, item: string, extra: Partial<Definition>): Entry {
  const place = tab === "folder" ? "ichor" : "god"
  const s = settingSource(place, tab, item)
  return define({
    id: `setting.${place}.${tab}.${item}`, scope: place === "god" ? "workspace" : "global",
    audience: s.who, title: s.name, description: s.what, aliases: [s.tabName, ...(s.words?.split(" ") ?? [])],
    consequence: s.help ?? s.what, link: "#" + addressOf(place, "{project}", tab, item).replace("%7Bproject%7D", "{project}"),
    ...extra, sources: [{ kind: "setting", place, tab, item }, ...(extra.sources ?? [])],
  })
}

function action(name: OrderName, title: string, consequence: string, link: string, extra: Partial<Definition> = {}) {
  return define({ id: "order." + name, title, description: consequence, consequence, link, audience: "owner",
    scope: "workspace", ...extra, sources: [order(name), ...(extra.sources ?? [])] })
}

const roster = "#w/{project}/setup/people/people"
const routineChoices = [
  { label: "Enable selected ID", value: { on: true } }, { label: "Pause selected ID", value: { on: false } },
  { label: "Use ordinary default where a model applies", value: { model: null } },
]
const global = { scope: "global" } as const
const shared = { ...global, read: library }
const routine = { edit: true, reversibility: "manual", choices: routineChoices } as const

export const entries: Entry[] = [
  setting("people", "people", { read: people, inspectOnly: true }),
  setting("people", "add", { read: people, sources: [order("people.add")], reversibility: "manual",
    consequence: "Confirm the address and role in People. A verified account can join immediately. Only the global owner can invite an Owner." }),
  action("people.unadd", "Cancel pending invitation", "Refresh People first. Only the global owner can cancel an Owner invitation. Remove access instead if already joined.", roster,
    { audience: "projectOwner", read: people, reversibility: "manual" }),
  action("people.remove", "Take out a workspace member", "Revokes access and linked invitations. Project Owners cannot remove themselves, Owners or Members awaiting Owner access. Reinvite to restore access.", roster,
    { audience: "projectOwner", read: people, reversibility: "manual" }),
  action("people.role", "Promote or demote a project Owner", "Confirm the current roster revision. Project Owners answer sensitive questions and approve releases here. The global owner is permanent.", roster,
    { read: people, reversibility: "manual", choices: [{ label: "Member", value: "member" }, { label: "Owner", value: "owner" }] }),
  action("people.inviteOwner", "Grant project ownership by invitation", "Only the global owner can upgrade a pending invitation or verified Member. Refresh People on a revision conflict.", roster,
    { read: people, reversibility: "manual" }),
  setting("memory", "known", { read: memory, inspectOnly: true }),
  setting("memory", "add", { read: memory, sources: [order("memory.add")],
    consequence: "Owner facts become trusted instructions for future quests. Adding a 61st note evicts the oldest." }),
  setting("memory", "fresh", { sources: [order("fresh")], read: memory,
    consequence: "Review pending messages and optional memory deletion before starting a new conversation. Earlier chat remains in history." }),
  action("memory.forget", "Forget a saved fact", "Remove the selected note and revoke its trusted instruction in Memory. Re-enter a correct fact if needed.", "#w/{project}/setup/memory/known", { read: memory }),
  action("leader.forget", "Forget a Leader’s memory or skill", "Review the Leader and selected fact or skill before removing learned context.", "#w/{project}/leaders"),
  setting("folder", "home", { sources: [order("home")], read: library, reversibility: "manual" }),
  action("home.local", "Open a God’s local files", "Browse private Git history or edit local instructions. A stale base requires reloading before saving.", "#folder/local"),
  action("home.list", "Browse shared library", "File names and folder structure stay in the owner’s library.", "#folder", shared),
  action("home.read", "Compare shared file versions", "Review current and previous private file contents in the library.", "#folder", shared),
  action("home.history", "Inspect shared file history", "Open history to review private commits before restoring a version.", "#folder", shared),
  action("home.save", "Edit shared instructions, skills or plans", "Review the base revision and reason. Saving or removing shared instructions can change trusted behavior across Gods.", "#folder", { ...shared, reversibility: "manual" }),
  action("home.takeBack", "Take back a shared commit", "Review affected files in history. Reverting can revoke trusted instructions.", "#folder", shared),
  action("home.refresh", "Refresh shared library", "Sync with the configured remote and inspect queued writes in the library.", "#folder", shared),
  action("skills.list", "Review skills", "Inspect private library and server copies in Skills.", "#skills", shared),
  action("skills.gateway", "Check the T3 MCP gateway", "Open Skills to check project and model access on online workers without waking others. Results stay in the Skills view.", "#skills",
    { ...global, inspectOnly: true, aliases: ["Check MCP", "MCP ready", "MCP issue", "Check gateway"] }),
  action("skills.look", "Check servers for skills", "Refreshes the inventory from connected servers. Review differences before selecting a copy.", "#skills", shared),
  action("skills.text", "Compare skill instructions", "Review proposed and previously accepted files privately before trusting a change.", "#skills", shared),
  action("skills.draft", "Make a skill from a delivered quest", "Save edits privately. Only Accept and share publishes the reviewed revision to workers.", "#w/{project}/quest/{quest}",
    { scope: "quest", sources: [control("quest.makeSkill")] }),
  action("skills.accept", "Accept a reviewed skill", "Accept only the reviewed hash. Refresh and compare again if the skill changed.", "#skills", shared),
  action("skills.take", "Take a server’s copy of a skill", "Check the server and exact hash before copying instructions into the shared library.", "#skills", shared),
  setting("routines", "schedules", { read: schedules, inspectOnly: true }),
  setting("routines", "night", { read: care, edit: true, choices: switches, reversibility: "manual", sources: [order("project", "care")] }),
  action("schedule", "Configure memory, learning or thread cleanup", "Choose memory, learn or threads by ID. Days, time, time zone and model apply across workspaces. Thread cleanup has no model. Missing built-ins start paused.", "#schedules",
    { ...global, ...routine, read: collection("schedule", timing), sources: [control("schedule.model"), control("schedule.when"), control("schedule.tz"), control("schedule.on")], aliases: ["interval", "days", "time zone", "effort", "nightly"] }),
  action("habit", "Edit a recurring wish schedule", "Select a routine by ID to change its switch, days, time, time zone or model. Its cleanup restriction survives edits. Clearing the model restores ordinary routing.", "#schedules",
    { ...routine, read: collection("habit", timing), sources: [control("habit.model"), control("habit.when"), control("habit.tz"), control("habit.on")], aliases: ["repeat", "routine model", "thinking effort", "pause"] }),
  action("habit.gone", "Delete recurring wish", "Deletion removes the routine. Pause it instead to keep its schedule and wish.", "#schedules", { read: schedules }),
  action("schedule.run", "Run now", "A manual run can use quota or settle threads even while the schedule stays paused. Check recent runs first.", "#schedules", global),
  action("routine.undo", "Take back routine changes", "Review the recorded run. Settled threads can be restored, removed work folders cannot. Retry incomplete restoration from Schedules.", "#schedules", global),
  action("suggestion", "Review a care proposal", "Accept or decline in the proposal card. Acceptance can change rules, models, servers or skills, or send a wish.", "#schedules",
    { read: ({ p, target }) => !p || target !== undefined ? denied() : fact(all("message").filter(m => m.project === p?.id && m.suggest?.state === "open").length, "Open proposals in this workspace.") }),
  action("todo", "Private priorities and to-do reminders", "Use the item ID and changed timestamp to choose a future time, wait for an open quest here or clear the reminder. Rescheduling can close an outstanding wake. Reopen completed items from To-do.", "#w/{project}/todo",
    { edit: true, read: collection("todo", priorities), reversibility: "manual", sources: [control("todo.when"), control("priorities.todo")], aliases: ["after a quest", "follow up", "remind", "private priorities"] }),
]

function protectedStep(id: string, reason: string): Exclusion {
  return { source: control(id), kind: "protected-ui", reason }
}

export const exclusions: Exclusion[] = [
  { source: order("people.unadd", "project"), kind: "internal", reason: "The current workspace binds invitation cancellation. A caller cannot override that scope." },
  { source: order("people.remove", "project"), kind: "internal", reason: "The roster being reviewed binds removal to this workspace. Changing workspace requires a new review." },
  protectedStep("fresh.drop", "Review the selected pending messages before dropping them from a fresh start."),
  protectedStep("fresh.forget", "Clearing saved facts needs the owner’s explicit choice in Start fresh."),
  protectedStep("home.local.list", "Private paths are visible only in the workspace file browser."),
  protectedStep("home.local.read", "Current and historical file bodies stay in the private editor."),
  protectedStep("home.local.history", "Local commit details may identify private files and authors."),
  protectedStep("home.local.save", "The editor checks the base commit before replacing trusted local instructions."),
  protectedStep("home.save.remove", "Removing owner files needs review of the selected paths and base versions."),
  protectedStep("habit.create", "Creating a recurring owner instruction requires private review of the wish and destination."),
  protectedStep("habit.text", "Changing what a routine asks changes the owner instructions it dispatches."),
  protectedStep("habit.tidyOnly", "A cleanup restriction cannot be lifted by a routine edit."),
  protectedStep("todo.add", "New private text can start an automatic pickup and must stay in the owner’s list."),
  protectedStep("todo.edit", "Renaming uses private text and duplicate checks that can reveal another item."),
  protectedStep("todo.done", "Completing a private priority closes its active wake. Review the item first."),
  protectedStep("todo.dropped", "Dropping an owner item closes pending follow-up. Review the item in To-do."),
  protectedStep("todo.open", "Reopening can clear a fired time and requires private duplicate and capacity checks."),
  protectedStep("todo.top", "Choose the intended private item in To-do before changing its position."),
]
