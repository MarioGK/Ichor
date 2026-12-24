/** Documents in memory, written through to one SQLite file, and told to everybody who listens. */
import { Database } from "bun:sqlite"
import { mkdirSync } from "node:fs"
import type { Change, Docs, Kind } from "./types.ts"

export const home = process.env.ICHOR_HOME ?? `${process.env.HOME}/.local/share/ichor`
mkdirSync(home, { recursive: true, mode: 0o700 })

const db = new Database(`${home}/ichor.db`, { create: true })
db.run("PRAGMA journal_mode = WAL")
db.run("CREATE TABLE IF NOT EXISTS docs (kind TEXT, id TEXT, json TEXT, PRIMARY KEY (kind, id))")
const put = db.query("INSERT INTO docs VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET json = excluded.json")
const drop = db.query("DELETE FROM docs WHERE kind = ? AND id = ?")

const maps: { [K in Kind]: Map<string, Docs[K]> } = { server: new Map(), project: new Map(), message: new Map(), quest: new Map(), task: new Map() }
for (const row of db.query("SELECT kind, id, json FROM docs").all() as { kind: Kind; id: string; json: string }[])
  (maps[row.kind] as Map<string, unknown> | undefined)?.set(row.id, JSON.parse(row.json))

const listeners = new Set<(c: Change) => void>()
export const listen = (f: (c: Change) => void) => (listeners.add(f), () => listeners.delete(f))

export const get = <K extends Kind>(kind: K, id: string) => maps[kind].get(id)
export const all = <K extends Kind>(kind: K) => [...maps[kind].values()] as Docs[K][]

export function save<K extends Kind>(kind: K, doc: Docs[K]) {
  maps[kind].set(doc.id, doc)
  put.run(kind, doc.id, JSON.stringify(doc))
  for (const f of listeners) f({ kind, doc } as Change)
  return doc
}

export function remove(kind: Kind, id: string) {
  maps[kind].delete(id)
  drop.run(kind, id)
  for (const f of listeners) f({ kind, gone: id })
}

export const newId = () => Bun.randomUUIDv7().replaceAll("-", "").slice(0, 20)
