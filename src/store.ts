/**
 * Documents in memory, told to everybody who listens, and kept at TerraScale.
 * Writes update memory synchronously and flush to TerraScale from an in-memory coalescing queue, and what something
 * else changes at TerraScale arrives live. Without a key Ichor keeps everything in memory alone.
 */
import { noteProjectWrite } from "./project-revision.ts"
import { noteRevision } from "./write-revision.ts"
import { mkdirSync, existsSync, readFileSync } from "node:fs"
import { createClient, type DatabaseClient, type SdkError } from "@terrascale/sdk"
import { observeStoreStatus } from "./store-status.ts"
import { startSync } from "./store-sync.ts"
import { failureSummary } from "./write-history.ts"
import { freshRead, missing, terraStorage, waitForWrites, writeQueue } from "./write-queue.ts"
import { mediaLookupRead } from "./media-read.ts"
import { isProofMedia } from "./proof-media.ts"
import { loadPrivate, privateCollection, startPrivateWrites, PRIVATE_COLLECTION, privateWriteDiagnostics, privateWriteHistory, privateWritesPending, takePrivateEvent } from "./private-store.ts"
import { deletedQuests } from "./deleted-quests.ts"
import { rememberQuestNumber } from "./quest-numbers.ts"
import { collections, kinds } from "./schema.ts"
import type { Change, Docs, Kind, Media, Project, Quest } from "./types.ts"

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

const MUTATION_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"])
function isEventStream(input: string, init?: RequestInit): boolean {
  if (/\/events(?:[?#]|$)/.test(input)) return true
  const h = init?.headers
  if (!h) return false
  if (h instanceof Headers) return (h.get("accept") ?? "").toLowerCase().includes("text/event-stream")
  if (Array.isArray(h)) return h.some(([k, v]) => k.toLowerCase() === "accept" && v.toLowerCase().includes("text/event-stream"))
  for (const [k, v] of Object.entries(h)) {
    if (k.toLowerCase() === "accept" && String(v).toLowerCase().includes("text/event-stream")) return true
  }
  return false
}
/** Disable Bun keep-alive socket reuse on mutations and non-SSE reads so pooled stale sockets do not trigger ECONNRESET. */
export function terraFetch(input: string, init?: RequestInit): Promise<Response> {
  const method = (init?.method ?? "GET").toUpperCase()
  if (typeof Bun !== "undefined" && (MUTATION_METHODS.has(method) || (method === "GET" && !isEventStream(input, init)))) {
    return globalThis.fetch(input, { ...init, keepalive: false })
  }
  return globalThis.fetch(input, init)
}

const apiKey = secret("TS_KEY")
export const terrascale = apiKey ? createClient({ url: process.env.TS_URL ?? "https://terrascale.tech", apiKey, fetch: terraFetch }) : undefined
export const db: DatabaseClient | undefined = terrascale?.db(process.env.TS_DATABASE ?? "main")

export let initialSnapshotReady = !db

const storage = db ? terraStorage(db) : undefined
const pending = writeQueue((...args) => storageFailure("public", ...args))
const superseded = new Map<string, number>()
const tombstones = new Set<string>()
// Local mutation generations include quiet saves, transient updates and remote
// replacements. Persistence revisions alone miss show(), forget() and reloads.
class Collection<T> extends Map<string, T> {
  generation = 0
  override set(id: string, doc: T) {
    this.generation++
    return super.set(id, doc)
  }
  override delete(id: string) {
    this.generation++
    return super.delete(id)
  }
  override clear() {
    this.generation++
    super.clear()
  }
}
const maps = Object.fromEntries(kinds.map(k => [k, new Collection()])) as unknown as { [K in Kind]: Collection<Docs[K]> }
export const generation = (kind: Kind) => maps[kind].generation
const revs = new Map<string, number>()
let last = 0
const newRev = () => (last = Math.max(Date.now() * 1000, last + 1))

const listeners = new Set<(c: Change) => void>()
export const listen = (f: (c: Change) => void) => (listeners.add(f), () => void listeners.delete(f))
const notify = (c: Change) => { for (const f of listeners) try { f(c) } catch (e) { console.error("A listener failed", e) } }

// A listener can claim a quest synchronously. Finish notifying every listener of
// its creation before delivering nested edits to that same quest.
const arriving = new Map<string, Change[]>()
function tell(c: Change) {
  if (c.kind !== "quest") return notify(c)
  const id = "gone" in c ? c.gone : c.doc.id
  const pending = arriving.get(id)
  if (pending) { pending.push(c); return }
  if ("gone" in c || !c.created) return notify(c)
  const queue: Change[] = [c]
  arriving.set(id, queue)
  try { for (const change of queue) notify(change) }
  finally { arriving.delete(id) }
}

export const get = <K extends Kind>(kind: K, id: string) => maps[kind].get(id)
export function taskForQuest(questId: string, taskId: string) {
  const task = get("task", taskId)
  return task?.quest === questId ? task : undefined
}
export const all = <K extends Kind>(kind: K) => [...maps[kind].values()] as Docs[K][]

/** Saves a document. Who belongs to a God stays as it is: whoever saves an older copy of a workspace must not let somebody in again. */
export function save<K extends Kind>(kind: K, doc: Docs[K]): Docs[K] {
  return saveDocument(kind, doc)
}

/** Only the engine's creation path opts in. Ordinary saves can restore history. */
export function createQuest(doc: Quest): Quest {
  return saveDocument("quest", doc, !maps.quest.has(doc.id))
}

function saveDocument<K extends Kind>(kind: K, doc: Docs[K], created = false): Docs[K] {
  if (kind === "quest") {
    // Persist the transition and its identity in one write, even for direct saves.
    // A stale copy must neither erase a current id nor revive one after recovery.
    const old = maps.quest.get(doc.id), next = doc as Quest
    const outcomeId = next.state === "stuck" || next.state === "stopped"
      ? old?.state === next.state ? old.outcomeId : newId()
      : undefined
    if (next.outcomeId !== outcomeId) doc = { ...next, outcomeId } as Docs[K]
  }
  return keep(kind, preserveGuardedFields(kind, doc), created)
}

/** Ordinary replacements keep independently edited fields, even on local-only updates. */
function preserveGuardedFields<K extends Kind>(kind: K, doc: Docs[K]): Docs[K] {
  if (kind === "quest") {
    const old = maps.quest.get(doc.id), next = doc as Quest
    if (next.deadline === old?.deadline && next.deadlineRev === old?.deadlineRev && next.deadlineAlert === old?.deadlineAlert) return doc
    const { deadline, deadlineRev, deadlineAlert, ...rest } = next
    return (old?.deadlineRev === undefined ? rest
      : { ...rest, deadline: old.deadline, deadlineRev: old.deadlineRev, deadlineAlert: old.deadlineAlert }) as Docs[K]
  }
  if (kind !== "project") return doc
  const old = maps.project.get(doc.id), next = doc as Project
  // Creation may seed legacy membership, but never grants or a revision.
  const { members, expected } = old ?? next
  const owners = old?.owners, expectedOwners = old?.expectedOwners, peopleRev = old?.peopleRev
  if (members === next.members && expected === next.expected && owners === next.owners && expectedOwners === next.expectedOwners && peopleRev === next.peopleRev) return doc
  return { ...next, members, expected, owners, expectedOwners, peopleRev } as Docs[K]
}

/** Compare and replace only the deadline on the latest quest, including a revision on clear. */
export function saveDeadline(id: string, expectedRev: number, deadline: Required<Quest>["deadline"]) {
  const q = maps.quest.get(id)
  if (!q || deleted("quest", q)) throw new Error("There is no such quest.")
  if ((q.deadlineRev ?? 0) !== expectedRev) throw new Error("The deadline changed. Review it and try again.")
  const { deadlineAlert, ...rest } = q
  return keep("quest", { ...rest, deadline, deadlineRev: expectedRev + 1 })
}

/** An observation belongs to one immutable snapshot. Never commit over a newer observation or edit. */
export function saveDeadlineAlert(q: Quest, alert: NonNullable<Quest["deadlineAlert"]>) {
  if (maps.quest.get(q.id) !== q || deleted("quest", q) || !q.deadline || q.deadlineRev !== alert.rev) return
  if (q.state === "delivered" || q.state === "stopped") return
  return keep("quest", { ...q, deadlineAlert: alert })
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

function replaceStored<K extends Kind>(kind: K, doc: Docs[K]) {
  const old = kind === "project" ? maps.project.get(doc.id) : undefined
  const previous = kind === "project" ? documentRevision(kind, doc.id) : 0
  maps[kind].set(doc.id, doc)
  write(kind, doc.id, doc)
  if (kind === "project") noteProjectWrite(old, doc as Project, previous, documentRevision(kind, doc.id))
}

function keep<K extends Kind>(kind: K, doc: Docs[K], created = false) {
  if (deleted(kind, doc)) return doc
  replaceStored(kind, doc)
  tell({ kind, doc, ...(created && { created: true }) } as Change)
  return doc
}

/** Stores a document locally and queues it for TerraScale without waking live listeners (for fields stripped from sockets). */
export function saveQuiet<K extends Kind>(kind: K, doc: Docs[K]) {
  if (deleted(kind, doc)) return doc
  doc = preserveGuardedFields(kind, doc)
  replaceStored(kind, doc)
  return doc
}

/** For what is worthless a moment later, such as the load of a server: it is told, but not stored. */
export function show<K extends Kind>(kind: K, doc: Docs[K]) {
  if (deleted(kind, doc)) return doc
  doc = preserveGuardedFields(kind, doc)
  maps[kind].set(doc.id, doc)
  tell({ kind, doc } as Change)
  return doc
}

/** Keep the room until the references moved in this synchronous pass are durable. */
export function beginRoomMove(id: string) {
  const since = last
  return () => erase("room", id, since)
}

export function remove(kind: Kind, id: string) {
  erase(kind, id)
}

function erase(kind: Kind, id: string, after?: number) {
  if (kind === "quest") rememberQuestNumber(maps.quest.get(id))
  if (kind === "media") cancelMediaRead(id)
  if (!maps[kind].delete(id)) return
  write(kind, id, null, after)
  tell({ kind, gone: id })
}

function write(kind: Kind, id: string, doc: Docs[Kind] | null, after?: number) {
  const key = `${kind} ${id}`
  const rev = newRev()
  noteRevision("public", kind, id, rev)
  const base = tombstones.has(key) ? undefined : revs.get(key)
  revs.set(key, rev)
  if (doc === null) tombstones.add(key)
  else tombstones.delete(key)
  if (db) pending.enqueue({
    key, collection: collections[kind].name, id, rev,
    json: doc === null ? null : JSON.stringify({ ...doc, id: undefined, rev }),
    newer(data, updatedAt) {
      superseded.set(key, Number(data.rev))
      take(kind, id, data, updatedAt)
    },
  }, base, after)
}

// UUIDs of version 7 begin with the time, so the end is what keeps two of the same moment apart.
export const newId = () => { const x = Bun.randomUUIDv7().replaceAll("-", ""); return x.slice(0, 12) + x.slice(-12) }

// --- TerraScale ---

export const state: { kind: "memory" | "terrascale"; ok: boolean; why?: string } = { kind: db ? "terrascale" : "memory", ok: !db }
const failures = new Set<string>()
export function storageFailure(store: "public" | "private", failed: boolean, reason: string, count: number, recovery?: import("./write-history.ts").Recovery) {
  if (failed) {
    failures.add(store)
    console.error(`TerraScale has unconfirmed writes in the ${store} store. class=${reason} pending=${count}`)
  } else {
    failures.delete(store)
    if (recovery) {
      const { incident, elapsedMs, peakPending, mostAttempts, failures } = recovery
      console.info(`TerraScale ${store} queue recovered. incident=${incident} elapsedMs=${elapsedMs} peakPending=${peakPending} mostAttempts=${mostAttempts} failures=${failureSummary(failures)}`)
    }
  }
  state.ok = !failures.size
  state.why = state.ok ? undefined : "TerraScale has unconfirmed writes."
  observeStoreStatus(state)
}
const wrong = (e: SdkError) => `${e.code}: ${e.message}`

/** Declared fields without a value come back as null. */
function fromStorage(id: string, data: Record<string, unknown>) {
  const { rev, ...rest } = data
  for (const k in rest) if (rest[k] === null && k !== "ssh" && !(k === "deadline" && rest.deadlineRev != null)) delete rest[k]
  return { rev: Number(rev ?? 0), doc: { ...rest, id } }
}

/** Takes a document that came from TerraScale, unless this process knows something newer. */
function take(kind: Kind, id: string, data: Record<string, unknown>, updatedAt?: string) {
  const key = `${kind} ${id}`, { rev, doc } = fromStorage(id, data)
  if (!Number.isSafeInteger(rev)) return
  const known = revs.get(key) ?? 0
  const seedable = updatedAt && !(kind === "media" && isProofMedia(doc))
  if (rev <= known) {
    if (seedable && rev === known && rev > 0 && !pending.has(key)) storage?.seedVersion?.(key, rev, updatedAt)
    return
  }
  if (pending.has(key)) return pending.changed(key)
  last = Math.max(last, rev)
  revs.set(key, rev)
  tombstones.delete(key)
  if (seedable) storage?.seedVersion?.(key, rev, updatedAt)
  if (deleted(kind, doc)) { write(kind, id, null); return }
  ;(maps[kind] as Map<string, unknown>).set(id, doc)
  tell({ kind, doc } as unknown as Change)
}

/** Storage has not answered for this save yet. A record that another writer replaced is an ordinary error. */
export class StorageUnconfirmed extends Error {
  override name = "StorageUnconfirmed"
}

/** Whether the latest local save of a document still waits for storage. */
export const isUnsaved = (kind: Kind, id: string) => pending.has(`${kind} ${id}`)

/** A coalesced replacement must also be acknowledged. A timeout is a failed
 * barrier, never permission to submit. The caller rechecks the saved identity. */
export async function confirmWrite(kind: Kind, id: string) {
  const key = `${kind} ${id}`, deadline = Date.now() + 15_000
  const revision = revs.get(key)
  while (pending.has(key)) {
    if (Date.now() >= deadline) throw new StorageUnconfirmed("Waiting for storage to confirm the worker start.")
    await Bun.sleep(10)
  }
  if (revision !== undefined && (superseded.get(key) ?? 0) >= revision) throw new Error("Storage did not confirm the worker start.")
  if (Date.now() >= deadline) throw new StorageUnconfirmed("Storage did not confirm the worker start.")
}

/** Follow pending public writes through local coalescing. A newer remote
 * revision also clears a slot, but cannot certify the local handoff.
 * Callers must recheck the attempt and rental lifecycle after awaiting. */
export async function confirmRepairWrites(ms: number): Promise<boolean> {
  if (!db || !pending.size) return true
  if (!Number.isFinite(ms) || ms <= 0) return false
  const deadline = performance.now() + ms
  const targets = [...pending.keys()].map(key => ({ key, rev: revs.get(key)! }))
  for (;;) {
    let waiting = false
    for (const { key, rev } of targets) {
      if ((superseded.get(key) ?? 0) >= rev) return false
      if (pending.has(key)) waiting = true
    }
    const remaining = deadline - performance.now()
    if (remaining <= 0) return false
    if (!waiting) return true
    await Bun.sleep(Math.min(10, remaining))
  }
}

const kindOf = new Map(kinds.map(k => [collections[k].name as string, k]))
function forget(kind: Kind, id: string) {
  if (kind === "quest") rememberQuestNumber(maps.quest.get(id))
  if (kind === "media") cancelMediaRead(id)
  if (!maps[kind].delete(id)) return
  revs.delete(`${kind} ${id}`)
  tell({ kind, gone: id })
}

type MediaLookup = { status: "found"; doc: Media } | { status: "missing" } | { status: "invalid" } | { status: "unavailable" }
const mediaInFlight = new Map<string, { result: Promise<MediaLookup>; removed: boolean }>()

// A verified remote deletion or local removal can precede the first cache fill.
function cancelMediaRead(id: string) {
  const read = mediaInFlight.get(id)
  if (read) read.removed = true
}

function localMedia(id: string): MediaLookup | undefined {
  const key = `media ${id}`
  if (tombstones.has(key)) return { status: "missing" }
  const doc = maps.media.get(id)
  if (doc) return { status: "found", doc }
  if (mediaInFlight.get(id)?.removed) return { status: "missing" }
  if (pending.has(key)) return { status: "unavailable" }
}

/** Only a document-specific 404 proves absence. A failed read can be retried next tick. */
export async function lookupMedia(id: string): Promise<MediaLookup> {
  if (!id) return { status: "invalid" }
  const local = localMedia(id)
  if (local) return local
  if (!db) return { status: "missing" }
  const active = mediaInFlight.get(id)
  if (active) return active.result
  const result = (async (): Promise<MediaLookup> => {
    let r
    try {
      r = await db.collection(collections.media.name).get(id, mediaLookupRead)
    } catch {
      return localMedia(id) ?? { status: "unavailable" }
    }
    const current = localMedia(id)
    if (current) return current
    if (!r.ok) {
      if (missing(r.error)) return { status: "missing" }
      if (r.error.kind === "invalid" || r.error.status === 400 || r.error.status === 422) return { status: "invalid" }
      return { status: "unavailable" }
    }
    const data = r.data?.data
    if (r.data?.id !== id || !data || typeof data !== "object" || Array.isArray(data)
      || (data.id !== undefined && data.id !== id)
      || !Number.isSafeInteger(data.rev) || Number(data.rev) <= 0
      || typeof data.name !== "string" || typeof data.type !== "string" || typeof data.by !== "string"
      || !Number.isSafeInteger(data.size) || Number(data.size) < 0 || !Number.isFinite(data.at)
      || (data.project != null && typeof data.project !== "string")) return { status: "invalid" }
    take("media", id, data, r.data.updatedAt)
    return localMedia(id) ?? { status: "invalid" }
  })().finally(() => { mediaInFlight.delete(id) })
  mediaInFlight.set(id, { result, removed: false })
  return result
}

export async function ensureMedia(id: string): Promise<Media | undefined> {
  const result = await lookupMedia(id)
  return result.status === "found" ? result.doc : undefined
}

async function load(kind: Kind, removed: ReadonlySet<string>) {
  const unseen = new Map(maps[kind] as Map<string, Docs[Kind]>), writing = pending.keys()
  // Skip bulk text/plain rows (tens of thousands of proof-*.txt files) at startup; user-attached text files are fetched via loadReferencedMedia() and proof outputs on demand via ensureMedia().
  const baseQuery = db!.collection(collections[kind].name).query()
  const filtered = kind === "media" ? baseQuery.where({ type: { neq: "text/plain" } }) : baseQuery
  for await (const r of filtered.limit(500).includeTotal(false).streamItems()) {
    if (!r.ok) throw new Error(`TerraScale does not give ${collections[kind].name}: ${wrong(r.error)}`)
    if (removed.has(collections[kind].name + "/" + r.data.id)) continue
    unseen.delete(r.data.id)
    const key = `${kind} ${r.data.id}`
    if (!writing.has(key) || pending.has(key)) take(kind, r.data.id, r.data.data, r.data.updatedAt)
  }
  // A newer event can have a lower clock than another writer. Compare the actual entry.
  for (const [id, doc] of unseen) {
    if (kind === "media" && (doc as Media).type === "text/plain") continue
    const key = `${kind} ${id}`
    if (maps[kind].get(id) === doc && !writing.has(key) && !pending.has(key)) forget(kind, id)
  }
}

/** Batch-loads any text/plain media documents directly attached to messages or quests (never proof-*.txt outputs). */
async function loadReferencedMedia(removed: ReadonlySet<string>) {
  const needed = new Set<string>()
  for (const m of maps.message.values()) {
    if (m.media) for (const id of m.media) if (!maps.media.has(id) && !removed.has("media/" + id)) needed.add(id)
  }
  for (const q of maps.quest.values()) {
    if (q.media) for (const id of q.media) if (!maps.media.has(id) && !removed.has("media/" + id)) needed.add(id)
  }
  if (!needed.size) return
  const ids = [...needed]
  for (let i = 0; i < ids.length; i += 500) {
    const chunk = ids.slice(i, i + 500)
    const r = await db!.collection(collections.media.name).getMany(chunk)
    if (!r.ok) throw new Error(`TerraScale does not give media: ${wrong(r.error)}`)
    for (const item of r.data) {
      if (!item || removed.has("media/" + item.id)) continue
      const key = `media ${item.id}`
      if (!pending.has(key)) take("media", item.id, item.data, item.updatedAt)
    }
  }
}

async function setup() {
  const definitions = [...kinds.map(k => collections[k]), privateCollection]
  let legacy = false
  for (let n = 1; ; n++) {
    let error: SdkError | undefined
    if (!legacy) {
      const r = await db!.createCollections(definitions, { skipExisting: true })
      if (r.ok) {
        const names = new Set([...r.data.created, ...r.data.existing].map(c => c.name))
        if (!definitions.every(c => names.has(c.name))) throw new Error("Incomplete TerraScale collection setup")
        return
      }
      legacy = r.error.status === 404 || r.error.status === 405
      error = r.error
    }
    if (legacy) {
      const made = await Promise.all(definitions.map(c => db!.createCollection(c)))
      const bad = made.find(r => !r.ok && r.error.status !== 409)
      if (!bad || bad.ok) return
      error = bad.error
    }
    if (error && (n > 30 || (!error.retryable && error.kind === "http" && !error.outcomeUnknown))) {
      throw new Error(`TerraScale is not ready: ${wrong(error)}`)
    }
    await Bun.sleep(1_000)
  }
}

async function snapshot(removed: ReadonlySet<string>) {
  // Load private_kv before public collections so listeners fired during load() (e.g. owner_reports,
  // deleted_quests, quest_numbers) see authoritative private rows and never enqueue colliding creates.
  await loadPrivate(removed)
  const results = await Promise.allSettled(kinds.map(kind => load(kind, removed)))
  for (const result of results) if (result.status === "rejected") throw result.reason
  await loadReferencedMedia(removed)
}

/** Before anything else runs: the collections exist, and every document is here. */
export async function openStore() {
  if (!db) return
  await startSync(db, setup, snapshot, (e, verify) => {
    if (e.collection === PRIVATE_COLLECTION) return takePrivateEvent(e, verify)
    const kind = kindOf.get(e.collection), id = e.documentId
    if (!kind || !id) return
    if (e.eventType !== "delete" && e.document) return take(kind, id, e.document)
    const key = `${kind} ${id}`, before = revs.get(key)
    if (pending.has(key)) {
      if (!tombstones.has(key) || e.eventType !== "delete") pending.changed(key)
      return
    }
    verify(e.collection, id, () => !pending.has(key) && revs.get(key) === before,
      data => take(kind, id, data), () => forget(kind, id))
  })
  // Finish any interrupted removal once both private and public collections are loaded.
  for (const kind of ["task", "quest"] as const) {
    for (const doc of all(kind)) if (deleted(kind, doc)) remove(kind, doc.id)
  }
  state.ok = !failures.size
  observeStoreStatus(state)
  if (storage) pending.start(storage)
  startPrivateWrites()
  initialSnapshotReady = true
}
/** Counts and bounded failure classes only. Safe for operator diagnostics. */
export function storageDiagnostics(includeHistory = false) {
  return { public: pending.diagnostics(), private: privateWriteDiagnostics(),
    ...(includeHistory && { history: { public: pending.history(), private: privateWriteHistory() } }) }
}

export const writesPending = () => pending.size > 0 || privateWritesPending()

/** Waits for both stores up to one shared shutdown deadline. */
export async function settled(ms = 5_000) {
  if (db) await waitForWrites(writesPending, ms)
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

/** Server-only write identity, including quiet saves and local tombstones. Never part of Docs. */
export function documentRevision(kind: Kind, id: string): number {
  return revs.get(`${kind} ${id}`) ?? 0
}
