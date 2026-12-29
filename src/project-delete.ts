/** Deletes an archived project into the trash, and puts it back in the archive. One private row decides: nothing else is changed. */
import { again, no } from "./asked.ts"
import { live, type Me } from "./auth.ts"
import { confirmPrivate, privateRevision } from "./private-store.ts"
import { inTrash, projectOf, trash, TRASH } from "./project-trash.ts"
import { reviewOf, seraphRuns } from "./seraphim.ts"
import { all, documentRevision, get, save } from "./store.ts"
import type { Kind, Project, Quest, Run } from "./types.ts"

export type Impact = {
  id: string
  name: string
  /** What was looked at. Deleting needs the same again. */
  version: string
  quests: number
  unfinished: { n: number; title: string }[]
  unfinishedCount: number
  messages: number
  leaders: number
  routines: number
  people: number
  /** Why it cannot be deleted now, with what to do. */
  blockers: string[]
}
export type InTrash = { id: string; name: string; at: number }

const SHOWN = 5
// Proof files load on demand, so media may differ without any change of the project.
const COUNTED = ["quest", "task", "message", "leader", "routine", "habit", "todo", "tavern"] as const satisfies readonly Kind[]
const RELEASING = new Set(["pushing", "going"])

/** The session is checked again here: a sign-out or a changed owner counts at once. */
function owner(me: Me) {
  const now = live(me.session)
  if (!me.owner || me.trying || !now?.owner || now.trying || now.id !== me.id) no("Only the owner can do that. Sign in again.")
}

const releasing = (q: Quest) => RELEASING.has(q.state)
  || ((q.state === "paused" || q.state === "stuck") && RELEASING.has(q.before ?? ""))
  || q.undo?.state === "taking" || q.undo?.state === "bringing"
const list = (quests: Quest[]) => quests.slice(0, SHOWN).map(q => `Q${q.n}`).join(", ") + (quests.length > SHOWN ? ` and ${quests.length - SHOWN} more` : "")

function blockers(p: Project, quests: Quest[]): string[] {
  const ids = new Set(quests.map(q => q.id)), why: string[] = []
  const works = (r: Run | undefined) => !!r && !r.ended
  const runs = [p.god, p.memberGod,
    ...quests.flatMap(q => [q.leader, q.judge, q.short?.by, ...seraphRuns(q)]),
    ...all("task").filter(t => ids.has(t.quest)).flatMap(t => [t.run, t.check]),
    ...all("routine").filter(r => r.project === p.id && r.state === "running").map(r => r.run)].filter(works).length
  if (runs) why.push(`${runs === 1 ? "An agent is" : `${runs} agents are`} still at work. Bring it back, let the work end or stop it, then archive it again.`)
  if (quests.some(q => reviewOf(q)?.checks.some(check => check.launch != null))) why.push("An Angel is waiting for a worker to start. Wait for the launch to finish.")
  const out = quests.filter(releasing)
  if (out.length) why.push(`A release or take-back is not finished (${list(out)}). Bring it back and finish it first.`)
  const rented = all("server").filter(s => s.rented?.project === p.id).length
  if (rented) why.push(`${rented === 1 ? "A rented server still belongs" : `${rented} rented servers still belong`} to it. Check Servers and wait for the rental to end.`)
  return why
}

/** What deleting would hide, and whether it is possible now. Without waiting, so that it can be asked again right before the change. */
function look(p: Project): Impact {
  const hash = new Bun.CryptoHasher("sha256").update(`${p.id}\0${p.name}\0${p.archived}\0${documentRevision("project", p.id)}`)
  // Deleted and put back: what was seen before counts no more.
  hash.update(`\0${privateRevision(TRASH, p.id)}`)
  const mine = Object.fromEntries(COUNTED.map(kind => {
    const docs = all(kind).filter(d => projectOf(kind, d) === p.id)
    for (const line of docs.map(d => `\0${kind} ${d.id} ${documentRevision(kind, d.id)}`).sort()) hash.update(line)
    return [kind, docs]
  })) as unknown as Record<(typeof COUNTED)[number], unknown[]>
  const quests = mine.quest as Quest[]
  const open = quests.filter(q => q.state !== "delivered" && q.state !== "stopped").sort((a, b) => a.n - b.n)
  const why = blockers(p, quests)
  hash.update(`\0${why.join("\0")}`)
  return {
    id: p.id, name: p.name, version: hash.digest("hex").slice(0, 32),
    quests: quests.length, unfinished: open.slice(0, SHOWN).map(q => ({ n: q.n, title: q.title })), unfinishedCount: open.length,
    messages: (mine.message as { wake?: unknown }[]).filter(m => !m.wake).length,
    leaders: mine.leader.length, routines: mine.habit.length,
    people: (p.members?.length ?? 0) + (p.expected?.length ?? 0),
    blockers: why,
  }
}

function archivedProject(id: string): Project {
  const p = get("project", id)
  if (!p || inTrash(id)) return no("There is no such workspace.")
  if (!p.archived) return no("This project is not archived any more. Archive it before you delete it.")
  return p
}

async function confirmed(id: string) {
  // The change is queued and tried again by itself. The same request again only waits for it.
  try { await confirmPrivate(TRASH, id) }
  catch { again("Storage has not confirmed this yet. Try again in a moment.") }
}

export function deleteImpact(me: Me, id: string): Impact {
  owner(me)
  return look(archivedProject(id))
}

export function inTheTrash(me: Me): InTrash[] {
  owner(me)
  return trash().entries().filter(([id]) => get("project", id)).map(([id, x]) => ({ id, name: x.name, at: x.at })).sort((a, b) => b.at - a.at)
}

/** `moved` tells the open pages. It runs once, in the same step as the change. */
export async function deleteProject(me: Me, x: { id: string; name: string; version: string }, moved: (id: string) => void) {
  owner(me)
  const before = trash().get(x.id)
  if (before) {
    // A retry after a lost answer.
    if (before.name.trim() !== x.name.trim()) no("The name does not match.")
    return confirmed(x.id)
  }
  // No await between these checks and the marker.
  const p = archivedProject(x.id), now = look(p)
  if (p.name.trim() !== x.name.trim()) no("The name does not match. Type it exactly as shown.")
  if (now.version !== x.version) no("This project changed since you looked. Check it again before you delete it.")
  if (now.blockers.length) no(now.blockers[0]!)
  trash().set(p.id, { name: p.name, at: Date.now(), by: me.id, archived: p.archived! })
  moved(p.id)
  await confirmed(p.id)
}

/** Back into the archive, not to work: bringing it back to work stays a step of its own. */
export async function restoreProject(me: Me, id: string, moved: (id: string) => void) {
  owner(me)
  const p = get("project", id)
  if (!p) return no("There is no such workspace.")
  if (inTrash(id)) {
    trash().del(id)
    // A new revision, also after a restart: a delete that was sent before cannot count again.
    save("project", { ...p })
    moved(id)
  }
  await confirmed(id)
}
