import { memoryHeadroom } from "./agent-memory.ts"
import { flushFeedLog, GONE_CAP, loadFeedLog, markFeedLogDirty, setFeedLogSource, type FeedLogState, type GoneEntry } from "./feed-log.ts"
import { isProofMedia } from "./proof-media.ts"
import { LEAST_DISK_GB } from "./server-role.ts"
import { all, get, listen } from "./store.ts"
import { kinds } from "./schema.ts"
import type { Change, Kind, Server } from "./types.ts"

export { flushFeedLog }

export function told(kind: Kind, doc: { id: string }, old: string | undefined, now: string, created?: true): string {
  const arrival = kind === "quest" && created
  const full = () => `{"kind":"${kind}",${arrival ? '"created":true,' : ""}"doc":${now}}`
  if (old === undefined || kind === "message") return full()
  const was = JSON.parse(old) as Record<string, unknown>, is = JSON.parse(now) as Record<string, unknown>
  const set: Record<string, unknown> = {}, drop: string[] = []
  for (const k in is) if (JSON.stringify(is[k]) !== JSON.stringify(was[k])) set[k] = is[k]
  for (const k in was) if (!(k in is)) drop.push(k)
  const text = JSON.stringify({ kind, id: doc.id, set, ...(arrival && { created: true }), ...(drop.length && { drop }) })
  return text.length < now.length ? text : full()
}

const last = new Map<string, string>()
export const unchangedOwnerQuest = (q: { id: string }) => last.get("quest " + q.id) === JSON.stringify(q)
export function toldOwner(c: Change): string {
  if ("gone" in c) { last.delete(`${c.kind} ${c.gone}`); return JSON.stringify(c) }
  if (c.kind === "message") return JSON.stringify(c)
  const key = `${c.kind} ${c.doc.id}`, now = JSON.stringify(c.doc), text = told(c.kind, c.doc, last.get(key), now, c.created)
  last.set(key, now)
  return text
}

const OWNER_ONLY_KINDS = new Set<Kind>(["settings", "room", "schedule", "routine", "habit", "todo"])
const PROJECT_SAFE_GONE = new Set<Kind>(["project", "quest", "task", "leader", "tavern"])

let state: FeedLogState = loadFeedLog()
setFeedLogSource(() => state)

const docProject = new Map<string, string>()
const lastServer = new Map<string, Server>()
let hydrating = false

export function setFeedHydrating(on: boolean) {
  if (on) {
    hydrating = state.seq > 0 && state.hashes.size > 0
    return
  }
  if (!hydrating) return
  hydrating = false
  const present = new Set<string>()
  for (const k of kinds) {
    for (const d of all(k)) present.add(`${k} ${d.id}`)
  }
  let removed = false
  for (const key of [...state.hashes.keys()]) {
    if (present.has(key)) continue
    const space = key.indexOf(" ")
    if (space <= 0) continue
    const kind = key.slice(0, space) as Kind
    const id = key.slice(space + 1)
    state.hashes.delete(key)
    state.changed.delete(key)
    const project = docProject.get(key)
    docProject.delete(key)
    state.seq++
    state.gone.push({ seq: state.seq, kind, id, ...(project && { project }) })
    if (state.gone.length > GONE_CAP) state.forgotten = Math.max(state.forgotten, state.gone.shift()!.seq)
    removed = true
  }
  if (removed) markFeedLogDirty()
}

const isTight = (s: Server) => !!s.load?.online && (memoryHeadroom(s.load) < 0 || (s.load.diskGb !== undefined && s.load.diskGb < LEAST_DISK_GB))
function isPureLoadTick(prev: Server | undefined, next: Server): boolean {
  if (!prev?.load || !next.load) return false
  if (prev.on !== next.on || prev.ssh !== next.ssh || prev.only !== next.only || prev.proxied !== next.proxied || prev.quiet !== next.quiet) return false
  if (prev.ill !== next.ill || prev.rented !== next.rented || prev.quietThreads !== next.quietThreads || prev.agent !== next.agent) return false
  const a = prev.load, b = next.load
  return a.online === b.online && a.cores === b.cores && a.totalGb === b.totalGb && a.error === b.error && isTight(prev) === isTight(next)
}

function projectOfDoc(kind: Kind, doc: { id: string }): string | undefined {
  if (kind === "project") return doc.id
  if (kind === "task") {
    const qid = (doc as { quest?: unknown }).quest
    if (typeof qid !== "string") return undefined
    return docProject.get(`quest ${qid}`) ?? get("quest", qid)?.project
  }
  const proj = (doc as { project?: unknown }).project
  return typeof proj === "string" && proj ? proj : undefined
}

function seedDocProjects() {
  for (const k of kinds) {
    if (OWNER_ONLY_KINDS.has(k) || k === "server" || k === "user") continue
    for (const d of all(k)) {
      const p = projectOfDoc(k, d)
      if (p) docProject.set(`${k} ${d.id}`, p)
    }
  }
}
seedDocProjects()

export function reloadFeedLog(dir?: string) {
  state = loadFeedLog(dir)
  docProject.clear()
  lastServer.clear()
  seedDocProjects()
}

export const changedQuest = (id: string) => {
  state.changed.set("quest " + id, state.seq)
  markFeedLogDirty()
}

listen(c => {
  const id = "gone" in c ? c.gone : c.doc.id
  const key = `${c.kind} ${id}`
  if ("gone" in c) {
    if (c.kind === "server") lastServer.delete(id)
    const project = docProject.get(key)
    docProject.delete(key)
    state.hashes.delete(key)
    state.seq++
    state.changed.delete(key)
    const entry: GoneEntry = { seq: state.seq, kind: c.kind, id, ...(project && { project }) }
    state.gone.push(entry)
    if (state.gone.length > GONE_CAP) state.forgotten = Math.max(state.forgotten, state.gone.shift()!.seq)
    markFeedLogDirty()
    return
  }
  if (c.kind === "media" && isProofMedia(c.doc)) return
  if (c.kind === "server") {
    const prev = lastServer.get(id)
    const next = c.doc as Server
    lastServer.set(id, next)
    if (isPureLoadTick(prev, next)) return
  }
  const project = projectOfDoc(c.kind, c.doc)
  if (project) docProject.set(key, project)
  else docProject.delete(key)
  const hash = Bun.hash(JSON.stringify(c.doc)).toString(36)
  if (hydrating && state.hashes.get(key) === hash) return
  state.hashes.set(key, hash)
  state.seq++
  state.changed.set(key, state.seq)
  markFeedLogDirty()
})

export const mark = (sees: string) => `${state.epoch}.${state.seq}.${Bun.hash(sees).toString(36)}`

type Docs = { [K in Kind]: { id: string }[] }
export function missed(
  old: string | null | undefined,
  sees: string,
  docs: Docs,
  owner: boolean,
  allowedProjects?: ReadonlySet<string>,
): { docs: Partial<Docs>; gone: { kind: Kind; id: string }[] } | undefined {
  const [b, n, s] = (old ?? "").split("."), since = Number(n)
  if (b !== state.epoch || !Number.isInteger(since) || since > state.seq || since < state.forgotten || s !== mark(sees).split(".")[2]) return
  const away = state.gone.filter(g => g.seq > since)
  let safeGone: { kind: Kind; id: string }[]
  if (owner) {
    safeGone = away.map(({ kind, id }) => ({ kind, id }))
  } else {
    safeGone = []
    for (const g of away) {
      if (OWNER_ONLY_KINDS.has(g.kind)) continue
      if (!allowedProjects) return
      if (g.kind === "server" || g.kind === "user" || !g.project) return
      if (!allowedProjects.has(g.project)) continue
      if (!PROJECT_SAFE_GONE.has(g.kind)) return
      safeGone.push({ kind: g.kind, id: g.id })
    }
  }
  const out: Partial<Docs> = {}
  for (const k of Object.keys(docs) as Kind[]) {
    const list = docs[k].filter(d => (state.changed.get(`${k} ${d.id}`) ?? 0) > since)
    if (list.length) out[k] = list
  }
  if ((out.message?.length ?? 0) > 200) return
  return { docs: out, gone: safeGone }
}
