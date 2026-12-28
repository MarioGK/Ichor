import { belongs } from "./access.ts"
import type { Me } from "./auth.ts"
import { deletedQuests } from "./deleted-quests.ts"
import { privateTable } from "./private-store.ts"
import { eta } from "./status/eta.ts"
import { all, get, listen } from "./store.ts"

export type WatchView = { watching: boolean; deadlineAt: number | null }
type Entry = WatchView & { user: string; project: string; quest: string; since: number; generation: string }
const watches = privateTable<Entry>("quest_watch")
const key = (user: string, project: string, quest: string) => JSON.stringify([user, project, quest])
const settings = (row?: Entry): WatchView => ({ watching: row?.watching ?? false, deadlineAt: row?.deadlineAt ?? null })

// The same workspace boundary as memberDoc("quest"), including for another person's wish.
function access(user: string, quest: string) {
  const account = get("user", user), q = get("quest", quest)
  if (!account || !q || deletedQuests().has(quest)) return
  const project = get("project", q.project), owner = account.role === "owner"
  if (!project || project.archived || !belongs({ id: user, owner }, q.project)) return
  return { q, owner }
}

function current(row: Entry) {
  const scope = access(row.user, row.quest)
  return !!scope && scope.q.project === row.project && (row.deadlineAt === null || scope.owner)
}

// Index saved targets independently of milestone subscriptions, including after restart.
const deadlines = new Set<string>()
function indexDeadline(id: string) {
  const q = get("quest", id)
  if (q?.deadline && q.state !== "delivered" && q.state !== "stopped") deadlines.add(id)
  else deadlines.delete(id)
}

// Register only after the initial parallel public/private load has completed.
let listening = false
export function reconcileWatches(): void {
  watches.delWhere(row => !current(row))
  deadlines.clear()
  for (const q of all("quest")) indexDeadline(q.id)
  if (listening) return
  listening = true
  listen(change => {
    const kind = change.kind
    if (kind !== "user" && kind !== "project" && kind !== "quest") return
    const id = "gone" in change ? change.gone : change.doc.id
    if (kind === "quest") indexDeadline(id)
    watches.delWhere(row => row[kind] === id && !current(row))
  })
}

export function watchEntries(quest?: string): Entry[] {
  const entries = watches.all().filter(row => (quest === undefined || row.quest === quest) && current(row))
    .map(row => ({ ...row, deadlineAt: get("quest", row.quest)?.deadlineRev === undefined ? row.deadlineAt : null }))
  if (!deadlines.size) return entries
  const owners = all("user").filter(u => u.role === "owner")
  for (const id of quest === undefined ? deadlines : [quest]) {
    if (!deadlines.has(id)) continue
    for (const { id: user } of owners) {
      const q = access(user, id)?.q
      if (!q?.deadline) continue
      entries.push({ user, project: q.project, quest: id, watching: false, since: 0,
        generation: JSON.stringify(["deadline", user, id, q.deadlineRev]), deadlineAt: q.deadline.at })
    }
  }
  return entries
}

export function watchView(user: string, quest: string): WatchView {
  const scope = access(user, quest)
  const row = scope && watches.get(key(user, scope.q.project, quest))
  const view = settings(row && current(row) ? row : undefined)
  if (scope?.owner && scope.q.deadlineRev !== undefined) view.deadlineAt = scope.q.deadline?.at ?? null
  return view
}

export function saveWatch(me: Me, quest: string, patch: Partial<WatchView>): WatchView {
  const scope = access(me.id, quest)
  if (me.trying || !scope || scope.owner !== me.owner) throw new Error("There is no such quest.")
  if (patch.deadlineAt !== undefined && (!me.owner || (patch.deadlineAt !== null && !eta(scope.q)))) {
    throw new Error("Only the global owner can set a deadline on a quest with estimates.")
  }
  if (patch.deadlineAt !== undefined && scope.q.deadlineRev !== undefined) {
    throw new Error("The deadline changed. Open the deadline editor and review it.")
  }
  if (!listening) reconcileWatches()
  const project = scope.q.project, id = key(me.id, project, quest)
  const old = watches.get(id)
  if (old && (old.user !== me.id || old.quest !== quest || !current(old))) throw new Error("There is no such quest.")
  const previous = settings(old)
  const watching = patch.watching ?? previous.watching
  const deadlineAt = patch.deadlineAt === undefined ? previous.deadlineAt : patch.deadlineAt
  if (watching === previous.watching && deadlineAt === previous.deadlineAt) return watchView(me.id, quest)
  if (!watching && deadlineAt === null) watches.del(id)
  else {
    const keep = old && (!watching || old.watching) ? old : undefined
    watches.set(id, { user: me.id, project, quest, watching, deadlineAt,
      since: keep?.since ?? Date.now(), generation: keep?.generation ?? crypto.randomUUID() })
  }
  return watchView(me.id, quest)
}
