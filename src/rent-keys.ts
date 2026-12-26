/**
 * The keys of Agent 37. A workspace can have its own; one without it uses the shared one (AGENT37_KEY). A machine keeps
 * the key it was made with for its whole life, also after the workspace has another one, so that it can always be
 * measured, put to sleep and ended. The values are only in a file of their own here: never in a document, a log or an answer.
 */
import { Database } from "bun:sqlite"
import { chmodSync } from "node:fs"
import { all, get, home, save, secret } from "./store.ts"
import type { WorkspaceRent } from "./types.ts"

const path = `${home}/rent.db`
const db = new Database(path, { create: true })
chmodSync(path, 0o600)
db.run("PRAGMA journal_mode = WAL")
// Enough with a WAL, and a slow disk does not hold up everything else.
db.run(`PRAGMA synchronous = ${process.env.ICHOR_TEST ? "OFF" : "NORMAL"}`)
// What is deleted is written over, so that a removed key is really gone.
db.run("PRAGMA secure_delete = ON")
db.run("CREATE TABLE IF NOT EXISTS keys (id TEXT PRIMARY KEY, project TEXT, key TEXT, added INTEGER, retired INTEGER)")

type Row = { id: string; project: string; key: string; retired: number | null }
const rows = db.query<Row, []>("SELECT id, project, key, retired FROM keys")
/** In memory, because each choice of a server asks for it. */
let kept = rows.all()
const load = () => { kept = rows.all() }

export const shared = () => secret("AGENT37_KEY")
/** The key that new machines of a workspace are made with. Without `id` it is the shared one. */
export function keyNow(project: string | undefined): { id?: string; own: boolean; key?: string } {
  const own = project ? kept.find(k => k.project === project && k.retired === null) : undefined
  return own ? { id: own.id, own: true, key: own.key } : { own: false, key: shared() }
}
/** The key with this id. An id that is not known gives nothing, and never the shared key instead. */
export const keyOf = (id: string | undefined) => id === undefined ? shared() : kept.find(k => k.id === id)?.key
/** All keys that somebody still has to look after. */
export const keyIds = (): (string | undefined)[] => [...(shared() ? [undefined] : []), ...kept.map(k => k.id)]
/** Takes every key out of words that go somewhere. */
export function hideKeys(text: string) {
  for (const k of [shared(), ...kept.map(k => k.key)]) if (k) text = text.replaceAll(k, "[hidden]")
  return text
}

const FORM = /^[\x21-\x7e]{8,500}$/
export const formed = (key: string) => FORM.test(key)

const machinesOf = (id: string) => all("server").filter(s => s.rented?.key === id).length
/** Machines of a workspace that run with a key it does not use any more. */
export const older = (project: string) => all("server").filter(s => s.rented?.project === project && s.rented.key !== keyNow(project).id).length

/** A retired key is erased as soon as no machine needs it. A machine is in its document before it is ordered. */
export function sweep() {
  const gone = kept.filter(k => k.retired !== null && !machinesOf(k.id))
  if (!gone.length) return
  for (const k of gone) db.run("DELETE FROM keys WHERE id = ?", [k.id])
  db.run("PRAGMA wal_checkpoint(TRUNCATE)")
  load()
}

const retireAll = (project: string) => db.run("UPDATE keys SET retired = ? WHERE project = ? AND retired IS NULL", [Date.now(), project])
export function setKey(project: string, key: string) {
  if (keyNow(project).own && keyNow(project).key === key) return
  db.transaction(() => {
    retireAll(project)
    db.run("INSERT INTO keys VALUES (?, ?, ?, ?, NULL)", [crypto.randomUUID(), project, key, Date.now()])
  })()
  load()
  sweep()
  tellKey(project)
}
/** Back to the shared key. */
export function dropKey(project: string) {
  retireAll(project)
  load()
  sweep()
  tellKey(project)
}

/** Changes what the settings say of a workspace. Reads them again each time, because others save them too. */
export function keep(project: string, change: Partial<WorkspaceRent>) {
  const cur = get("settings", "main")
  if (!cur) return
  const next = { ...cur.rents?.[project], ...change }
  for (const k of Object.keys(next) as (keyof WorkspaceRent)[]) if (next[k] === undefined) delete next[k]
  if (JSON.stringify(next) === JSON.stringify(cur.rents?.[project] ?? {})) return
  save("settings", { ...cur, rents: { ...cur.rents, [project]: next } })
}
/** What the page may know: whether there is an own key, and how many machines still need an older one. */
export function tellKey(project: string, why?: string) {
  const own = keyNow(project).own, old = older(project)
  keep(project, { key: own || old || why ? { own, ...(old && { old }), ...(why && { why }) } : undefined })
}
