/** Read-only proof of an already detached handoff. Never put a historical
 * machine back in the registry. Git and the live writer guards still run. */
import { isDeepStrictEqual as equal } from "node:util"
import type { CollectionChangeEvent, DatabaseClient } from "@terrascale/sdk"
import { list, usage } from "../agent37.ts"
import type { JoinRow } from "../agents/machine-state.ts"
import { privateTable } from "../private-store.ts"
import type { Used } from "../rent-use.ts"
import { all, db, get } from "../store.ts"
import type { Project, Server } from "../types.ts"
import { freshRead, missing } from "../write-queue.ts"
import type { Kept, KeptTask } from "./kept.ts"
import { originOf, lookupReceipt } from "./legacy-start.ts"
import type { WorkerStart } from "./worker-start.ts"

type Proof = { ok: true; origin: string; current: () => boolean } | { ok: false; why: string }
type Row = Record<string, unknown>
type Change = CollectionChangeEvent<Row>
class Gap extends Error {}
function requireProof(condition: unknown, why: string): asserts condition {
  if (!condition) throw new Gap(why)
}
const historyGap = "Check retained database history for gaps, omitted documents or a restore."
const changed = "Reload the repair. Its confirmed intent or supporting records changed."
const retirement = "Verify the original rental's revocation, leaving record and deletion in order."
const backup = "Check the saved checkout against the original unsent offer and completed builder."
const sleep = "Verify uninterrupted sleep and disconnection on the original rental."
const prior = "Check earlier worker intents for possible submission before starting this repair."
// The same intent is checked again inside the final Git guard. Even an
// equivalent replacement must not silently advance its evidence versions.
const versions = new WeakMap<WorkerStart, string>()
const wire = (x: unknown) => JSON.parse(JSON.stringify(x))
const positive = (x: unknown): x is number => typeof x === "number" && Number.isSafeInteger(x) && x > 0

async function boundary(database: DatabaseClient) {
  const r = await database.get(freshRead)
  requireProof(r.ok && r.data.id && positive(r.data.lastSeq) && Number.isSafeInteger(r.data.restoreEpoch), historyGap)
  return r.data
}

// Seek by time only to locate a conservative starting cursor. Authenticate
// the actual transition by document revisions and contiguous sequence below.
async function start(database: DatabaseClient, end: number, asleep: number, signal: AbortSignal) {
  let low = 0, high = end
  for (let span = 4096; high - low > 1; span *= 2) {
    // A probe may overshoot finite retention. Bisect only while seeking.
    const cursor = low ? Math.floor((low + high) / 2) : Math.max(1, end - span)
    const sub = database.subscribe({ afterSeq: cursor, signal, reconnect: false, resync: false })
    try {
      const next = await sub[Symbol.asyncIterator]().next()
      requireProof(!next.done, historyGap)
      const e = next.value
      if (e.eventType === "overflow" && e.overflowReason === "catchup_unavailable") low = cursor
      else {
        requireProof(e.seq === cursor + 1 && e.eventType !== "overflow" && Number.isFinite(Date.parse(e.timestamp)), historyGap)
        if (Date.parse(e.timestamp) < asleep) return cursor
        high = cursor
      }
    } finally { sub.close() }
  }
  throw new Gap(historyGap)
}

async function replay(database: DatabaseClient, cursor: number, end: number, signal: AbortSignal,
  visit: (e: Change, body: Row | undefined) => void) {
  while (cursor < end) {
    const sub = database.subscribe({ afterSeq: cursor, signal, reconnect: false, resync: false })
    let resume = false
    try {
      const before = cursor
      for await (const e of sub) {
        if (e.eventType === "overflow") {
          requireProof(e.overflowReason === "catchup_limit" && cursor > before, historyGap)
          resume = true
          break
        }
        requireProof(e.seq === ++cursor && !e.documentOmitted && ["insert", "update", "delete"].includes(e.eventType), historyGap)
        const data = e.document?.data ?? e.document
        requireProof(e.eventType === "delete" || (data && typeof data === "object"), historyGap)
        visit(e, e.eventType === "delete" ? undefined : data as Row)
        if (cursor === end) return
      }
    } finally { sub.close() }
    requireProof(resume, historyGap)
  }
}

async function read(database: DatabaseClient, collection: string, id: string) {
  const r = await database.collection(collection).get(id, freshRead)
  if (r.ok) return r.data.data
  requireProof(missing(r.error), changed)
}

export async function verifyRetiredSibling(p: Project, q: Kept, t: KeptTask, intent: WorkerStart): Promise<Proof> {
  try {
    const database = db, m = t.parked?.siblingMerge
    requireProof(database && m?.stamp && m.copy, "Check storage access and the detached sibling merge receipt.")
    const c = m.copy, owner = get("task", m.owner) as KeptTask | undefined, run = owner?.run
    const queued = get("task", t.id) as KeptTask | undefined
    const key = JSON.stringify([p.id, q.id, q.starts ?? 0, [t.id, t.role, t.tries, null, t.branchRetry ?? 0]])
    requireProof(queued && queued.workerStart === intent && intent.phase === "submit" && intent.token &&
      intent.key === key && !t.workerStart && equal(wire(queued), wire({ ...t, workerStart: intent })) &&
      t.quest === q.id && q.project === p.id && t.role === "repair" && t.state === "waiting" && t.tries === 0 &&
      !t.run && !t.sleepCopy && !t.providerRecovery && !t.together && !t.branchRetry, changed)
    requireProof(!t.workerRepairs || (t.workerRepairs.key === key && Number.isSafeInteger(t.workerRepairs.count) &&
      t.workerRepairs.count >= 0 && t.workerRepairs.count < 3), "Check the repair attempt key and three-attempt recovery limit.")
    const agents = q.agents?.filter(a => a.thread === c.thread), agent = agents?.[0]
    const peers = (all("task") as KeptTask[]).filter(x => x.quest === q.id && x.id !== t.id && x.run?.thread === c.thread)
    const first = peers.find(x => x.n === agent?.n)
    requireProof(owner && first && first.role === "builder" && first.state === "done" && first.run &&
      first.proved === c.commit && first.commit === c.commit && first.run.server === c.server &&
      first.run.branch === c.branch && first.run.model === agent?.model && first.run.started === agent?.started &&
      first.run.ended === agent?.ended && positive(first.run.ended) && first.run.started >= c.made &&
      first.run.started <= first.run.ended && owner.quest === q.id && owner.state === "done" &&
      owner.n < t.n && owner.commit === c.commit && owner.proved === c.commit && /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/.test(c.commit) &&
      run && run.thread === c.thread && run.server === c.server && run.branch === c.branch &&
      agent && agents?.length === 1 && agent.role === "builder" && agent.state === "done" &&
      agent.server === c.server && agent.branch === c.branch && agent.model === run.model &&
      positive(run.ended) && (first === owner ? peers.length === 1 :
        peers.length === 2 && owner.role === "repair" && first.n < owner.n && first.run.ended <= run.started &&
        run.seenCount === 1 && !!run.seen) &&
      [c.made, run.started, m.offered, c.asleep].every(positive) && c.made <= run.started && run.started <= run.ended &&
      run.ended <= m.offered && m.offered <= c.asleep && t.parked?.unsentRepair === true &&
      t.parked.thread === c.thread && t.parked.from === c.server && t.parked.branch === c.branch, backup)

    const project = get("project", p.id), quest = get("quest", q.id)
    const joins = privateTable<JoinRow>("agent_joins")
    const matching = () => joins.all().filter(x => x.server === c.server)
    const join = matching()[0]
    requireProof(join && matching().length === 1 && join.via === "rented" && positive(join.id) &&
      positive(join.at) && join.at <= c.made && positive(join.revoked) && join.revoked > c.asleep, retirement)
    const joinId = "agent_joins__k_" + join.id
    // Accounting is corroboration only. Flushes can follow the sleep marker.
    const usageTable = privateTable<Used>("rent_use")
    const rows = () => usageTable.all().filter(x => x.server === c.server)
    const accounting = rows()
    requireProof(accounting.length && accounting.every(x => x.project === p.id && x.made === c.made),
      "Check rental accounting for a different workspace or rental lifetime.")
    const pinned = wire([project, quest, queued, owner, first, join, accounting])
    const local = () => get("project", p.id) === project && project?.url === p.url && project?.branch === p.branch &&
      quest === q && get("quest", q.id) === quest && get("task", t.id) === queued && queued.workerStart === intent &&
      get("task", owner.id) === owner && !get("server", c.server) && matching().length === 1 && matching()[0] === join &&
      get("task", first.id) === first && equal(pinned, wire([project, quest, queued, owner, first, join, rows()]))
    requireProof(local(), changed)
    const signal = AbortSignal.timeout(45_000)
    const head = await boundary(database)
    const from = await start(database, head.lastSeq, c.asleep, signal)
    const pins = new Map<string, Row>()
    const lifecycle: number[] = []
    let sleeping: Server | undefined, disconnected = false, copied = false, detached = false
    let revoked = false, leaving = false, deleted = false, confirmed = false
    let repo = false, generation = false, count = 0, sleepRevision = 0
    const tokens = new Set<string>()
    let lookup: WorkerStart | undefined, submit: WorkerStart | undefined
    const relevant = (e: Change, v?: Row) => {
      switch (e.collection) {
        case "projects": return e.documentId === p.id
        case "quests": return e.documentId === q.id
        case "tasks": return e.documentId === t.id || e.documentId === owner.id || e.documentId === first.id
        case "servers": return e.documentId === c.server
        case "private_kv": return e.documentId === joinId || (v?.ns === "agent_joins" && (v.v as JoinRow)?.server === c.server)
      }
    }
    await replay(database, from, head.lastSeq, signal, (e, v) => {
      if (!relevant(e, v)) return
      const id = e.collection + "/" + e.documentId
      if (!v) {
        requireProof(e.collection === "servers" && leaving && !deleted, retirement)
        deleted = true
        return
      }
      requireProof(positive(v.rev) && v.rev > Number(pins.get(id)?.rev ?? 0), historyGap)
      pins.set(id, v)
      const at = Math.floor(v.rev / 1000)
      if (e.collection === "projects") {
        requireProof(v.url === p.url && v.branch === p.branch, "Check the historical repository URL and branch.")
        repo = true
      } else if (e.collection === "quests") {
        const old = v as unknown as Kept
        requireProof(old.project === p.id && old.n === q.n && old.starts === q.starts && old.commit === q.commit &&
          !old.events?.some(x => x.n === t.n && ["begun", "again", "lost"].includes(x.what)) &&
          equal(old.agents?.filter(a => a.thread === c.thread), wire(agents)), "Check the quest generation and original builder history.")
        generation = true
      } else if (e.collection === "servers") {
        const s = { ...v, id: c.server } as unknown as Server, r = s.rented
        if (!sleeping && at < c.asleep) return
        lifecycle.push(v.rev)
        sleepRevision = v.rev
        requireProof(!deleted && !leaving && r?.instance && r.project === p.id && r.made === c.made &&
          r.idle_since === c.asleep && !r.why && s.on === false && (s.ssh === null || typeof s.ssh === "string"), sleep)
        if (sleeping) requireProof(r.instance === sleeping.rented?.instance && r.key === sleeping.rented?.key &&
          s.ssh === sleeping.ssh && s.only === sleeping.only && s.proxied === sleeping.proxied, sleep)
        if (r.state === "leaving") {
          requireProof(revoked && !s.agent && at >= join.revoked!, retirement)
          leaving = true
        } else {
          requireProof(!revoked && r.state === "asleep" && s.agent?.joined === join.at && !s.agent.revoked &&
            (s.agent.connected === false || (s.agent.connected === true && !disconnected)) &&
            (sleeping || at === c.asleep), sleep)
          sleeping = s
          if (s.agent.connected === false) disconnected = true
        }
      } else if (e.collection === "private_kv") {
        requireProof(detached && !revoked && e.documentId === joinId && v.ns === "agent_joins" &&
          v.k === String(join.id) && equal(v.v, wire(join)) && at >= join.revoked!, retirement)
        revoked = true
      } else if (e.documentId === owner.id || e.documentId === first.id) {
        const peer = e.documentId === owner.id ? owner : first
        requireProof(equal({ ...v, id: peer.id, rev: undefined }, { ...wire(peer), rev: undefined }), backup)
      } else {
        const x = v as unknown as KeptTask
        requireProof(x.quest === q.id && x.n === t.n && x.role === t.role && x.tries === 0, prior)
        if (!detached && !x.parked?.siblingMerge) {
          requireProof(!x.workerStart, prior)
          if (!copied && x.sleepCopy?.asleep !== c.asleep) return
          requireProof(sleeping && at >= c.asleep && equal(x.sleepCopy, wire(c)) && x.together &&
            x.parked?.unsentRepair && equal(x.parked, wire({ ...t.parked, siblingMerge: undefined })) &&
            equal(x.run, wire({ ...run, ended: m.offered })), backup)
          if (!copied) lifecycle.push(v.rev)
          copied = true
          return
        }
        requireProof(copied && disconnected && repo && generation && (detached || (v.rev > sleepRevision && at < join.revoked!)) &&
          equal(x.parked, wire(t.parked)) && !x.run && !x.together && !x.sleepCopy && !x.providerRecovery, backup)
        requireProof(!confirmed && (detached || !x.workerStart), prior)
        if (!detached) lifecycle.push(v.rev)
        detached = true
        const w = x.workerStart
        const used = x.workerRepairs?.count ?? 0
        requireProof((!x.workerRepairs || x.workerRepairs.key === key) && used >= count && used < 3 &&
          Number.isSafeInteger(used), prior)
        const cancelled = (x as KeptTask & { siblingCancelled?: string }).siblingCancelled
        if (submit) {
          // Only the controller's atomic pre-send cancellation may clear a
          // previous submit. A missing intent or a generic wait proves nothing.
          requireProof(!w && cancelled === submit.token && used === count, prior)
          submit = undefined
        }
        if (lookup && !w) requireProof(used === count + 1, prior)
        else if (lookup) requireProof(equal(w, lookup), prior)
        count = used
        if (!w) { lookup = undefined; return }
        requireProof(w.key === key && w.token && deleted && at >= join.revoked! && (!tokens.has(w.token) || lookup?.token === w.token), prior)
        tokens.add(w.token)
        if (w.phase === "lookup" && w.lookupReceipt === lookupReceipt(w)) lookup = w
        else {
          requireProof(w.phase === "submit" && cancelled !== w.token, prior)
          if (w.token === intent.token) {
            requireProof(equal(w, wire(intent)), changed)
            confirmed = true
          } else submit = w
        }
      }
    })
    requireProof(sleeping && copied && detached, backup)
    requireProof(deleted && leaving && revoked, retirement)
    requireProof(!submit && !lookup, prior)
    requireProof(confirmed && local(), changed)
    const historical: Server = sleeping
    const rental = historical.rented!
    const day = (ms: number) => new Date(ms).toISOString().slice(0, 10)
    const bill = await usage(rental.key, day(c.made), day(join.revoked))
    const live = await list(rental.key)
    requireProof(bill.instances?.filter(x => x.id === rental.instance).length === 1 && Array.isArray(live) &&
      live.every(x => x.id && x.id !== rental.instance && x.metadata?.server !== c.server),
      "Check Agent 37 usage and confirm the original instance is gone.")
    await Promise.all([...pins].map(async ([path, body]) => {
      const [collection, id] = path.split("/")
      const now = await read(database, collection!, id!)
      requireProof(collection === "servers" ? !now : equal(now, body), changed)
      if (collection === "tasks" && id === t.id)
        requireProof(equal({ ...body, rev: undefined, id }, { ...wire(queued), rev: undefined }), changed)
    }))
    for (const peer of new Set([owner, first])) {
      if (pins.has("tasks/" + peer.id)) continue
      const row = await read(database, "tasks", peer.id)
      requireProof(row && positive(row.rev) && equal({ ...row, rev: undefined, id: peer.id }, { ...wire(peer), rev: undefined }), backup)
      pins.set("tasks/" + peer.id, row)
    }
    const end = await boundary(database)
    requireProof(end.id === head.id && end.restoreEpoch === head.restoreEpoch && end.lastSeq >= head.lastSeq, historyGap)
    await replay(database, head.lastSeq, end.lastSeq, signal, (e, v) => requireProof(!relevant(e, v), changed))
    const version = JSON.stringify([head.id, head.restoreEpoch, lifecycle, rental.key,
      [...pins].map(([id, row]) => [id, row.rev]).sort()])
    requireProof(!versions.has(intent) || versions.get(intent) === version, changed)
    versions.set(intent, version)
    const current = () => !signal.aborted && local() && !all("server").some(s => s.rented?.instance === rental.instance)
    requireProof(current(), changed)
    return { ok: true, origin: originOf(historical, p), current }
  } catch (error) {
    return { ok: false, why: error instanceof Gap ? error.message : "Check access to retained storage history and Agent 37 rental records." }
  }
}
