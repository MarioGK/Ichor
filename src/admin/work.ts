import { sha } from "../auth.ts"
import { authorized } from "../capabilities/access.ts"
import type { Change, Context } from "../capabilities/types.ts"
import { entries } from "../capabilities/work.ts"
import { defaultZone, parseWhen, setHabit } from "../habits.ts"
import { setProject } from "../orders/project.ts"
import { DEFAULT_WHEN, SCHEDULE_IDS, setSchedule } from "../schedules.ts"
import { confirmWrite, documentRevision, get } from "../store.ts"
import { parseOwnerWhen, setOwnerTodo } from "../todos.ts"
import type { Habit, Schedule } from "../types.ts"
import type { Writer } from "./contracts.ts"

const care = "setting.god.routines.night"
type Work = typeof care | "order.schedule" | "order.habit" | "order.todo"
function stale(): never { throw new Error("Review this control again in its private workspace.") }

function access(c: Context, x: Change, id: Work, edit = false) {
  const e = entries.find(entry => entry.id === id)
  if (!e || x.id !== id || c.audience !== "private" || !c.me.owner || c.snapshot.planFirst ||
    !authorized(c, e, x.target, "change") || (edit && !e.adapter.validate(c, x).ok)) stale()
}

function selection(x: Change) {
  if (!x.value || typeof x.value !== "object" || !("id" in x.value) || typeof x.value.id !== "string") stale()
  return x.value as Record<string, unknown> & { id: string }
}

function observe(c: Context, x: Change, id: Work) {
  access(c, x, id)
  const p = c.project && get("project", c.project.id)
  if (p?.archived || (!p && id !== "order.schedule")) stale()
  if (id === care && p) return {
    resource: { kind: "project" as const, id: p.id },
    value: p.care ?? null, revision: sha(JSON.stringify([p.id, p.care, p.peopleRev, documentRevision("project", p.id)])),
    evidence: ["Workspace care switch. Automatic runs also require enabled schedules."],
  }
  const selected = selection(x).id
  if (id === "order.todo") {
    const t = get("todo", selected)
    if (!t || t.project !== p?.id || t.state !== "open") stale()
    const link = t.when && ("after" in t.when ? t.when.after : "with" in t.when ? t.when.with : undefined)
    const when = link && get("quest", link)?.project !== t.project ? "broken link" : structuredClone(t.when ?? null)
    return {
      resource: { kind: "todo" as const, id: t.id },
      value: { changed: t.changed, when, due: !!t.due },
      revision: sha(JSON.stringify([t, documentRevision("todo", t.id)])), evidence: ["Open item and saved reminder. No wake delivery is implied."],
    }
  }
  const sid = SCHEDULE_IDS.find(key => key === selected)
  const saved = id === "order.schedule" ? sid && get("schedule", sid) : get("habit", selected)
  if (id === "order.habit" && (!saved || !("project" in saved) || saved.project !== p?.id)) stale()
  const row = saved ?? (sid && { on: false, tz: defaultZone(), when: DEFAULT_WHEN[sid], model: undefined })
  if (!row) stale()
  const kind = id === "order.schedule" ? "schedule" as const : "habit" as const
  return {
    resource: { kind, id: selected },
    value: timing(row), revision: sha(JSON.stringify([selected, saved ?? row, documentRevision(kind, selected)])),
    evidence: ["Saved schedule configuration only. Check run history for dispatch and completion."],
  }
}

function timing(row: Pick<Schedule | Habit, "on" | "when" | "tz" | "model">) {
  return { on: row.on, tz: row.tz, when: parseWhen(row.when), model: row.model ?? null }
}
const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b)

function requested(a: ReturnType<typeof timing>, patch: Record<string, unknown>) {
  return {
    on: patch.on ?? a.on, tz: patch.tz ?? a.tz,
    when: patch.when === undefined ? a.when : parseWhen(patch.when),
    model: patch.model === undefined ? a.model : patch.model,
  }
}

function work(id: Work): Writer {
  return {
    ids: [id],
    async read(c, x) {
      const { value, revision, evidence } = observe(c, x, id)
      return { value, revision, evidence }
    },
    async apply(c, x, guard) {
      const live = guard.recheck()
      if (live.me.id !== c.me.id || live.project?.id !== c.project?.id) stale()
      access(live, x, id, true)
      const { resource, value } = observe(live, x, id)
      const now = Date.now()
      if (id === care) {
        if (value === x.value) stale()
        const project = get("project", resource.id)
        setProject({ id: resource.id, care: x.value }, () => {
          const fresh = guard.recheck()
          if (fresh.me.session !== live.me.session || fresh.project?.id !== resource.id ||
            get("project", resource.id) !== project) stale()
          access(fresh, x, id, true)
        })
      } else {
        const { id: key, when, on, tz, model, changed } = selection(x)
        if (id === "order.todo") {
          const t = get("todo", key)
          if (!t || t.changed !== changed || t.state !== "open" || t.project !== live.project?.id) stale()
          const next = when === null ? undefined : parseOwnerWhen(when, t.project, now)
          if (same(t.when, next)) stale()
          setOwnerTodo({ id: key, when }, Math.max(now, t.changed + 1))
        } else {
          if (same(value, requested(value as ReturnType<typeof timing>, selection(x)))) stale()
          if (id === "order.habit") setHabit({ id: key, on, when, tz, model }, live.me.id, now)
          else setSchedule({ id: key, on, when, tz, model }, now)
        }
      }
      const written = get(resource.kind, resource.id)
      await confirmWrite(resource.kind, resource.id)
      if (!written || written !== get(resource.kind, resource.id)) stale()
    },
    verify(before, after, x) {
      if (x.id !== id || before.revision === after.revision || same(before.value, after.value)) return false
      if (id === care) return typeof x.value === "boolean" && after.value === x.value
      const patch = selection(x)
      if (id === "order.todo") {
        type Reminder = { changed: number; when: unknown; due: boolean }
        const a = before.value as Reminder, b = after.value as Reminder
        const when = patch.when
        const expected = when && typeof when === "object" && "at" in when && typeof when.at === "number"
          ? { at: Math.floor(when.at) } : when
        return a.changed === patch.changed && b.changed > a.changed && !b.due &&
          !same(a.when, expected) && same(b.when, expected)
      }
      const a = before.value as ReturnType<typeof timing>
      return same(after.value, requested(a, patch))
    },
  }
}

// All four controls advertise manual recovery. Replaying an old time can
// dispatch a wish or close an active wake, so it is never an automatic inverse.
export const workWriters: readonly Writer[] = [
  work(care), work("order.schedule"), work("order.habit"), work("order.todo"),
]
