/**
 * Documents in memory, told to everybody who listens, and kept at TerraScale.
 * A change is first written to a small file here, so nothing is lost while TerraScale does not answer, and what
 * something else changes at TerraScale arrives live. Without a key Ichor keeps everything in that file alone.
 */
import { Database } from "bun:sqlite"
import { existsSync, mkdirSync, readFileSync } from "node:fs"
import { createClient, type DatabaseClient, type SdkError } from "@terrascale/sdk"
import { collections, kinds } from "./schema.ts"
import type { Change, Docs, Kind, Project, Quest } from "./types.ts"

export const home = process.env.ICHOR_HOME ?? `${process.env.HOME}/.local/share/ichor`
mkdirSync(home, { recursive: true, mode: 0o700 })

/** A secret comes from the variable, or from the file that `<name>_FILE` names. */
export function secret(name: string): string | undefined {
  const file = process.env[`${name}_FILE`]
  return (process.env[name] ?? (file && existsSync(file) ? readFileSync(file, "utf8") : undefined))?.trim() || undefined
}

const apiKey = secret("TS_KEY")
export const terrascale = apiKey ? createClient({ url: process.env.TS_URL ?? "https://terrascale.tech", apiKey }) : undefined
const db: DatabaseClient | undefined = terrascale?.db(process.env.TS_DATABASE ?? "main")

const file = new Database(`${home}/ichor.db`, { create: true })
file.run("PRAGMA journal_mode = WAL")
if (process.env.ICHOR_TEST) file.run("PRAGMA synchronous = OFF")
file.run("CREATE TABLE IF NOT EXISTS docs (kind TEXT, id TEXT, json TEXT, PRIMARY KEY (kind, id))")
// What TerraScale does not have yet. `json` is NULL for a document that is gone.
file.run("CREATE TABLE IF NOT EXISTS outbox (kind TEXT, id TEXT, json TEXT, rev INTEGER, PRIMARY KEY (kind, id))")
const put = file.query("INSERT INTO docs VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET json = excluded.json")
const drop = file.query("DELETE FROM docs WHERE kind = ? AND id = ?")
const queue = file.query("INSERT INTO outbox VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET json = excluded.json, rev = excluded.rev")
const sent = file.query("DELETE FROM outbox WHERE kind = ? AND id = ? AND rev = ?")
const waits = file.query("SELECT 1 FROM outbox WHERE kind = ? AND id = ?")
type Row = { kind: Kind; id: string; json: string | null; rev: number }
const next = file.query<Row, []>("SELECT kind, id, json, rev FROM outbox ORDER BY rev LIMIT 200")

const maps = Object.fromEntries(kinds.map(k => [k, new Map()])) as unknown as { [K in Kind]: Map<string, Docs[K]> }
const revs = new Map<string, number>()
let last = 0
const newRev = () => (last = Math.max(Date.now() * 1000, last + 1))

const listeners = new Set<(c: Change) => void>()
export const listen = (f: (c: Change) => void) => (listeners.add(f), () => void listeners.delete(f))
const tell = (c: Change) => { for (const f of listeners) try { f(c) } catch (e) { console.error("A listener failed", e) } }

export const get = <K extends Kind>(kind: K, id: string) => maps[kind].get(id)
export const all = <K extends Kind>(kind: K) => [...maps[kind].values()] as Docs[K][]

/** Saves a document. Who belongs to a God stays as it is: whoever saves an older copy of a workspace must not let somebody in again. */
export function save<K extends Kind>(kind: K, doc: Docs[K]): Docs[K] {
  if (kind === "quest") {
    // Persist the transition and its identity in one write, even for direct saves.
    // A stale copy must neither erase a current id nor revive one after recovery.
    const old = maps.quest.get(doc.id), next = doc as Quest
    const outcomeId = next.state === "stuck" || next.state === "stopped"
      ? old?.state === next.state ? old.outcomeId : newId()
      : undefined
    if (next.outcomeId !== outcomeId) return keep(kind, { ...next, outcomeId } as Docs[K])
  }
  if (kind === "project") {
    const old = maps.project.get(doc.id), next = doc as Project
    if (old && (old.members !== next.members || old.expected !== next.expected)) return keep(kind, { ...next, members: old.members, expected: old.expected } as Docs[K])
  }
  return keep(kind, doc)
}
/** The one way to change who belongs to a God. Only `access.ts` uses it. */
export function savePeople(project: string, members: string[], expected: string[]) {
  const old = maps.project.get(project)
  return old && keep("project", { ...old, members: members.length ? members : undefined, expected: expected.length ? expected : undefined })
}
function keep<K extends Kind>(kind: K, doc: Docs[K]) {
  maps[kind].set(doc.id, doc)
  write(kind, doc.id, JSON.stringify(doc))
  tell({ kind, doc } as Change)
  return doc
}

/** Stores a document locally and queues it for TerraScale without waking live listeners (for fields stripped from sockets). */
export function saveQuiet<K extends Kind>(kind: K, doc: Docs[K]) {
  maps[kind].set(doc.id, doc)
  write(kind, doc.id, JSON.stringify(doc))
  return doc
}

/** For what is worthless a moment later, such as the load of a server: it is told, but not stored. */
export function show<K extends Kind>(kind: K, doc: Docs[K]) {
  maps[kind].set(doc.id, doc)
  tell({ kind, doc } as Change)
  return doc
}

export function remove(kind: Kind, id: string) {
  if (!maps[kind].delete(id)) return
  write(kind, id, null)
  tell({ kind, gone: id })
}

const write = file.transaction((kind: Kind, id: string, json: string | null) => {
  const rev = newRev()
  revs.set(`${kind} ${id}`, rev)
  if (json === null) drop.run(kind, id)
  else put.run(kind, id, json)
  if (db) { queue.run(kind, id, json, rev); wake() }
})

// UUIDs of version 7 begin with the time, so the end is what keeps two of the same moment apart.
export const newId = () => { const x = Bun.randomUUIDv7().replaceAll("-", ""); return x.slice(0, 12) + x.slice(-12) }

// --- TerraScale ---

export const state: { kind: "file" | "terrascale"; ok: boolean; why?: string } = { kind: db ? "terrascale" : "file", ok: !db }
let wake = () => {}
const wrong = (e: SdkError) => `${e.code}: ${e.message}`

const forStorage = (json: string, rev: number) => { const { id: _, ...data } = JSON.parse(json); return { ...data, rev } }
/** Declared fields without a value come back as null. */
function fromStorage(id: string, data: Record<string, unknown>) {
  const { rev, ...rest } = data
  for (const k in rest) if (rest[k] === null && k !== "ssh") delete rest[k]
  return { rev: Number(rev ?? 0), doc: { ...rest, id } }
}

/** Takes a document that came from TerraScale, unless this process knows something newer. */
function take(kind: Kind, id: string, data: Record<string, unknown>) {
  const key = `${kind} ${id}`, { rev, doc } = fromStorage(id, data)
  if (rev <= (revs.get(key) ?? 0) || waits.get(kind, id)) return
  revs.set(key, rev)
  ;(maps[kind] as Map<string, unknown>).set(id, doc)
  put.run(kind, id, JSON.stringify(doc))
  tell({ kind, doc } as unknown as Change)
}

async function flush() {
  if (!db) return
  for (;;) {
    const rows = next.all()
    if (!rows.length) { state.ok = true; state.why = undefined; await new Promise<void>(done => { wake = done }); wake = () => {}; await Bun.sleep(15); continue }
    // A request holds at most 2 MiB.
    let size = 0
    const batch = rows.filter((r, i) => (size += r.json?.length ?? 100) < 1_000_000 || i === 0)
    const one = async (part: Row[]) => {
      const puts = part.filter(r => r.json !== null)
      if (puts.length) {
        const r = await db.transaction(t => { for (const x of puts) t.upsert(collections[x.kind].name, x.id, forStorage(x.json!, x.rev)) })
        if (!r.ok) return r.error
        for (const x of puts) sent.run(x.kind, x.id, x.rev)
      }
      for (const x of part) if (x.json === null) {
        const r = await db.collection(collections[x.kind].name).delete(x.id)
        if (!r.ok && r.error.status !== 404) return r.error
        sent.run(x.kind, x.id, x.rev)
      }
    }
    let error = await one(batch)
    // One document that TerraScale refuses must not hold up the others.
    if (error && error.kind === "http" && !error.retryable && batch.length > 1) for (const r of batch) error = (await one([r])) ?? error
    if (error) { state.ok = false; state.why = wrong(error); console.error("TerraScale took not everything:", state.why); await Bun.sleep(error.retryable ? 1_000 : 10_000) }
  }
}

const kindOf = new Map(kinds.map(k => [collections[k].name as string, k]))
async function follow() {
  if (!db) return
  for (;;) {
    // The subscription opens with the first step of the loop. Each time it opens, what changed meanwhile is loaded.
    const sub = db.subscribe({ onOpen: () => void Promise.all(kinds.map(load)).catch(e => console.error(e)) })
    for await (const e of sub) {
      const kind = kindOf.get(e.collection), id = e.documentId
      if (!kind || !id) continue
      if (e.eventType === "delete") { if (!waits.get(kind, id)) forget(kind, id) }
      else if (e.document) take(kind, id, e.document)
      else { const r = await db.collection(e.collection).get(id); if (r.ok) take(kind, id, r.data.data) }
    }
    if (sub.error) console.error("The live connection to TerraScale ended:", wrong(sub.error))
    await Bun.sleep(2_000)
  }
}
function forget(kind: Kind, id: string) {
  if (!maps[kind].delete(id)) return
  revs.delete(`${kind} ${id}`)
  drop.run(kind, id)
  tell({ kind, gone: id })
}

async function load(kind: Kind) {
  const seen = new Set<string>(), began = last
  for await (const r of db!.collection(collections[kind].name).query().limit(500).includeTotal(false).streamItems()) {
    if (!r.ok) throw new Error(`TerraScale does not give ${collections[kind].name}: ${wrong(r.error)}`)
    seen.add(r.data.id)
    take(kind, r.data.id, r.data.data)
  }
  // What was removed meanwhile, but not what was made here since.
  for (const id of maps[kind].keys()) if (!seen.has(id) && !waits.get(kind, id) && (revs.get(`${kind} ${id}`) ?? 0) <= began) forget(kind, id)
}

for (const r of file.query<Row, []>("SELECT kind, id, json, 0 AS rev FROM docs").all()) (maps[r.kind] as Map<string, unknown> | undefined)?.set(r.id, JSON.parse(r.json!))
for (const r of next.all()) { revs.set(`${r.kind} ${r.id}`, r.rev); last = Math.max(last, r.rev) }

/** Before anything else runs: the collections exist, and every document is here. */
export async function openStore() {
  if (!db) return
  for (let n = 1; ; n++) {
    const made = await Promise.all(kinds.map(k => db.createCollection(collections[k])))
    const bad = made.find(r => !r.ok && r.error.status !== 409)
    if (!bad) break
    if (n > 30 || (!bad.ok && !bad.error.retryable && bad.error.kind === "http")) throw new Error(`TerraScale is not ready: ${bad.ok ? "" : wrong(bad.error)}`)
    await Bun.sleep(1_000)
  }
  await Promise.all(kinds.map(load))
  state.ok = true
  void flush()
  void follow()
}
/** Waits until TerraScale has everything, for a clean end. */
export async function settled(ms = 5_000) {
  for (const end = Date.now() + ms; db && next.get() && Date.now() < end;) await Bun.sleep(20)
}
