/**
 * Documents in memory, told to everybody who listens, and kept at TerraScale.
 * Writes update memory synchronously and flush to TerraScale from an in-memory coalescing queue, and what something
 * else changes at TerraScale arrives live. Without a key Ichor keeps everything in memory alone.
 */
import { mkdirSync, existsSync, readFileSync } from "node:fs"
import { createClient, type DatabaseClient, type SdkError } from "@terrascale/sdk"
import { loadPrivate, openPrivateStore, PRIVATE_COLLECTION, settledPrivate, takePrivateEvent } from "./private-store.ts"
import { deletedQuests } from "./deleted-quests.ts"
import { rememberQuestNumber } from "./quest-numbers.ts"
import { collections, kinds } from "./schema.ts"
import type { Change, Docs, Kind, Project, Quest } from "./types.ts"

export const home = process.env.ICHOR_HOME ?? `${process.env.HOME}/.local/share/ichor`
mkdirSync(home, { recursive: true, mode: 0o700 })
// Read once, before module listeners start. A deployment respects the operator's pause.
export const automationPaused = existsSync(`${home}/automation-paused`)
export const manualOnly = !automationPaused && existsSync(`${home}/manual-only`)

/** A secret comes from the variable, or from the file that `<name>_FILE` names. */
export function secret(name: string): string | undefined {
  const file = process.env[`${name}_FILE`]
  return (process.env[name] ?? (file && existsSync(file) ? readFileSync(file, "utf8") : undefined))?.trim() || undefined
}

const apiKey = secret("TS_KEY")
export const terrascale = apiKey ? createClient({ url: process.env.TS_URL ?? "https://terrascale.tech", apiKey }) : undefined
export const db: DatabaseClient | undefined = terrascale?.db(process.env.TS_DATABASE ?? "main")

type Pending = { kind: Kind; id: string; json: string | null; rev: number }
const pending = new Map<string, Pending>()
let flushing = false

const maps = Object.fromEntries(kinds.map(k => [k, new Map()])) as unknown as { [K in Kind]: Map<string, Docs[K]> }
const revs = new Map<string, number>()
let last = 0
const newRev = () => (last = Math.max(Date.now() * 1000, last + 1))

const listeners = new Set<(c: Change) => void>()
export const listen = (f: (c: Change) => void) => (listeners.add(f), () => void listeners.delete(f))
const tell = (c: Change) => { for (const f of listeners) try { f(c) } catch (e) { console.error("A listener failed", e) } }

export const get = <K extends Kind>(kind: K, id: string) => maps[kind].get(id)
export function taskForQuest(questId: string, taskId: string) {
  const task = get("task", taskId)
  return task?.quest === questId ? task : undefined
}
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
  return keep(kind, preservePeople(kind, doc))
}

/** Every ordinary replacement keeps the current access list, even local-only updates. */
function preservePeople<K extends Kind>(kind: K, doc: Docs[K]): Docs[K] {
  if (kind !== "project") return doc
  const old = maps.project.get(doc.id), next = doc as Project
  // Creation may seed legacy membership, but never grants or a revision.
  const { members, expected } = old ?? next
  const owners = old?.owners, expectedOwners = old?.expectedOwners, peopleRev = old?.peopleRev
  if (members === next.members && expected === next.expected && owners === next.owners && expectedOwners === next.expectedOwners && peopleRev === next.peopleRev) return doc
  return { ...next, members, expected, owners, expectedOwners, peopleRev } as Docs[K]
}

export type OwnerGrant = { invite: string } | { verifiedOwner: string }

/** The one way to change who belongs to a God. Only `access.ts` uses it. */
export function savePeople(project: string, members: string[], expected: string[], owners?: string[], expectedRev?: number,
  grant?: OwnerGrant) {
  const old = maps.project.get(project)
  if (!old) return
  const rev = old.peopleRev ?? 0
  if (expectedRev !== undefined && expectedRev !== rev) throw new Error("People have changed. Refresh and try again.")

  // A grant requires uninterrupted membership, including when an invitation is accepted.
  // A project Owner may since have become global. Keeping that grant is not a new appointment.
  const retained = (id: string) => old.members?.includes(id) && members.includes(id) && id !== "owner"
    && (old.owners?.includes(id) || maps.user.get(id)?.role !== "owner")
  if (owners?.some(id => !retained(id))) {
    throw new Error("Only existing members can become project Owners.")
  }
  const grants = [...new Set((owners ?? old.owners ?? []).filter(retained))]
  // Like membership, a pending grant must survive continuously to carry forward.
  const pendingOwners = (old.expectedOwners ?? []).filter(email => old.expected?.includes(email) && expected.includes(email))
  if (grant) {
    if (expectedRev === undefined) throw new Error("People have changed. Refresh and try again.")
    if ("invite" in grant) {
      if (!expected.includes(grant.invite)) throw new Error("Choose a pending invitation.")
      if (!pendingOwners.includes(grant.invite)) pendingOwners.push(grant.invite)
    } else {
      // Only an explicit verified invitation can add a member and grant a role in one write.
      const id = grant.verifiedOwner
      if (!members.includes(id) || id === "owner" || maps.user.get(id)?.role !== "guest") throw new Error("Choose a verified account.")
      if (!grants.includes(id)) grants.push(id)
    }
  }
  const same = (before: string[] | undefined, after: string[]) =>
    (before?.length ?? 0) === after.length && after.every((id, i) => before?.[i] === id)
  const sameOwners = (old.owners?.length ?? 0) === grants.length && grants.every(id => old.owners?.includes(id))
  if (same(old.members, members) && same(old.expected, expected) && sameOwners && same(old.expectedOwners, pendingOwners)) return old
  return keep("project", {
    ...old,
    members: members.length ? [...members] : undefined,
    expected: expected.length ? [...expected] : undefined,
    expectedOwners: pendingOwners.length ? pendingOwners : undefined,
    owners: grants.length ? grants : undefined,
    peopleRev: rev + 1,
  })
}
// An agent may finish after removal, even creating a task with a new id.
function deleted(kind: Kind, doc: { id: string; quest?: unknown }) {
  const id = kind === "quest" ? doc.id : kind === "task" ? doc.quest : undefined
  return typeof id === "string" && deletedQuests().has(id)
}

function keep<K extends Kind>(kind: K, doc: Docs[K]) {
  if (deleted(kind, doc)) return doc
  maps[kind].set(doc.id, doc)
  write(kind, doc.id, JSON.stringify(doc))
  tell({ kind, doc } as Change)
  return doc
}

/** Stores a document locally and queues it for TerraScale without waking live listeners (for fields stripped from sockets). */
export function saveQuiet<K extends Kind>(kind: K, doc: Docs[K]) {
  if (deleted(kind, doc)) return doc
  doc = preservePeople(kind, doc)
  maps[kind].set(doc.id, doc)
  write(kind, doc.id, JSON.stringify(doc))
  return doc
}

/** For what is worthless a moment later, such as the load of a server: it is told, but not stored. */
export function show<K extends Kind>(kind: K, doc: Docs[K]) {
  if (deleted(kind, doc)) return doc
  doc = preservePeople(kind, doc)
  maps[kind].set(doc.id, doc)
  tell({ kind, doc } as Change)
  return doc
}

export function remove(kind: Kind, id: string) {
  if (kind === "quest") rememberQuestNumber(maps.quest.get(id)?.n)
  if (!maps[kind].delete(id)) return
  write(kind, id, null)
  tell({ kind, gone: id })
}

function write(kind: Kind, id: string, json: string | null) {
  const key = `${kind} ${id}`
  const rev = newRev()
  revs.set(key, rev)
  if (db) { pending.set(key, { kind, id, json, rev }); wake() }
}

// UUIDs of version 7 begin with the time, so the end is what keeps two of the same moment apart.
export const newId = () => { const x = Bun.randomUUIDv7().replaceAll("-", ""); return x.slice(0, 12) + x.slice(-12) }

// --- TerraScale ---

export const state: { kind: "memory" | "terrascale"; ok: boolean; why?: string } = { kind: db ? "terrascale" : "memory", ok: !db }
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
  if (rev <= (revs.get(key) ?? 0) || pending.has(key)) return
  if (deleted(kind, doc)) { write(kind, id, null); return }
  revs.set(key, rev)
  ;(maps[kind] as Map<string, unknown>).set(id, doc)
  tell({ kind, doc } as unknown as Change)
}

/** A coalesced replacement must also be acknowledged. A timeout is a failed
 * barrier, never permission to submit. The caller rechecks the saved identity. */
export async function confirmWrite(kind: Kind, id: string) {
  const key = `${kind} ${id}`, deadline = Date.now() + 15_000
  while (pending.has(key)) {
    if (Date.now() >= deadline) throw new Error("Waiting for storage to confirm the worker start.")
    await Bun.sleep(10)
  }
}

function sentIfSame(x: Pending) {
  const key = `${x.kind} ${x.id}`, cur = pending.get(key)
  if (cur && cur.rev === x.rev) pending.delete(key)
}

async function flush() {
  if (!db) return
  for (;;) {
    if (!pending.size) { state.ok = true; state.why = undefined; await new Promise<void>(done => { wake = done }); wake = () => {}; await Bun.sleep(15); continue }
    const rows = [...pending.values()].sort((a, b) => a.rev - b.rev).slice(0, 200)
    // A request holds at most 2 MiB.
    let size = 0
    const batch = rows.filter((r, i) => (size += r.json?.length ?? 100) < 1_000_000 || i === 0)
    const one = async (part: Pending[]) => {
      const puts = part.filter(r => r.json !== null)
      if (puts.length) {
        const r = await db.transaction(t => { for (const x of puts) t.upsert(collections[x.kind].name, x.id, forStorage(x.json!, x.rev)) })
        if (!r.ok) return r.error
        for (const x of puts) sentIfSame(x)
      }
      for (const x of part) if (x.json === null) {
        const r = await db.collection(collections[x.kind].name).delete(x.id)
        if (!r.ok && r.error.status !== 404) return r.error
        sentIfSame(x)
      }
    }
    flushing = true
    let error: SdkError | undefined
    try {
      error = await one(batch)
      // One document that TerraScale refuses must not hold up the others.
      if (error && error.kind === "http" && !error.retryable && batch.length > 1) {
        let lastErr: SdkError | undefined
        for (const r of batch) {
          const e = await one([r])
          if (e) lastErr = e
        }
        error = lastErr
      }
    } finally {
      flushing = false
    }
    if (error) { state.ok = false; state.why = wrong(error); console.error("TerraScale took not everything:", state.why); await Bun.sleep(error.retryable ? 1_000 : 10_000) }
  }
}

const kindOf = new Map(kinds.map(k => [collections[k].name as string, k]))
async function follow() {
  if (!db) return
  for (;;) {
    // The subscription opens with the first step of the loop. Each time it opens, what changed meanwhile is loaded.
    const sub = db.subscribe({ onOpen: () => void Promise.all([...kinds.map(load), loadPrivate()]).catch(e => console.error(e)) })
    for await (const e of sub) {
      if (e.collection === PRIVATE_COLLECTION) { takePrivateEvent(e); continue }
      const kind = kindOf.get(e.collection), id = e.documentId
      if (!kind || !id) continue
      if (e.eventType === "delete") { if (!pending.has(`${kind} ${id}`)) forget(kind, id) }
      else if (e.document) take(kind, id, e.document)
      else { const r = await db.collection(e.collection).get(id); if (r.ok) take(kind, id, r.data.data) }
    }
    if (sub.error) console.error("The live connection to TerraScale ended:", wrong(sub.error))
    await Bun.sleep(2_000)
  }
}
function forget(kind: Kind, id: string) {
  if (kind === "quest") rememberQuestNumber(maps.quest.get(id)?.n)
  if (!maps[kind].delete(id)) return
  revs.delete(`${kind} ${id}`)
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
  for (const id of maps[kind].keys()) if (!seen.has(id) && !pending.has(`${kind} ${id}`) && (revs.get(`${kind} ${id}`) ?? 0) <= began) forget(kind, id)
}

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
  await Promise.all([...kinds.map(load), openPrivateStore()])
  // Private and public collections load concurrently. Finish any interrupted removal.
  for (const kind of ["task", "quest"] as const) {
    for (const doc of all(kind)) if (deleted(kind, doc)) remove(kind, doc.id)
  }
  state.ok = true
  void flush()
  void follow()
}
/** Waits until TerraScale has everything, for a clean end. */
export async function settled(ms = 5_000) {
  const end = Date.now() + ms
  while (db && (pending.size > 0 || flushing) && Date.now() < end) await Bun.sleep(20)
  await settledPrivate(Math.max(0, end - Date.now()))
}

/** Standalone diagnostics only. No collection creation, deletion replay, listeners or writes. */
export async function readWorkerStore() {
  if (!db) throw new Error("Worker inspection requires the persistent store.")
  for (const kind of ["project", "quest", "task", "routine", "server"] as const) {
    const rows = new Map<string, unknown>()
    for await (const r of db.collection(collections[kind].name).query().limit(500).includeTotal(false).streamItems()) {
      if (!r.ok) throw new Error("Worker records unavailable.")
      rows.set(r.data.id, fromStorage(r.data.id, r.data.data).doc)
    }
    const map = maps[kind] as Map<string, unknown>
    map.clear()
    for (const [id, doc] of rows) map.set(id, doc)
  }
}
