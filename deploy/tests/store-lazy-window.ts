/**
 * Proof test for lazy store loading, startup http_409 race elimination, and on-demand older quests:
 * 1. openStore() loads private_kv before public collections so quest listeners (reportOwnerWait)
 *    never enqueue colliding tx.create (HTTP 409) against existing owner_reports rows.
 * 2. openStore() skips bulk `github_events` in private_kv and bulk `proof-*.txt` rows in media,
 *    while still loading non-text media + message/quest-attached text files and supporting on-demand
 *    ensurePrivate() and ensureMedia()/mayReadAsync().
 * 3. Initial WebSocket hello trims finished quests beyond recent window (with `moreQuests`), drops
 *    `proof-*.txt` media, supports `quests.older` pagination & single-quest fetch, enforces member
 *    workspace boundaries, and sends full docs (never partial `set`) if a deferred quest updates.
 */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fakeTs } from "../fake-ts.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-lazy-window-"))
const queryCounts = { media: 0, private_kv: 0 }
let conflicts = 0
const reads = new Map<string, number>()
const replyOnce = new Map<string, (response: Response) => Response | Promise<Response>>()

const ts = fakeTs({
  async intercept(path, respond) {
    if (path.endsWith("/collections/media/query") || path.endsWith("/collections/media/documents")) queryCounts.media++
    if (path.endsWith("/collections/private_kv/query") || path.endsWith("/collections/private_kv/documents")) queryCounts.private_kv++
    const res = await respond()
    const id = path.match(/\/collections\/media\/documents\/([^/]+)$/)?.[1]
    if (id) {
      reads.set(id, (reads.get(id) ?? 0) + 1)
      const reply = replyOnce.get(id)
      replyOnce.delete(id)
      if (reply) return reply(res)
    }
    if (res.status === 409 && path.endsWith("/transactions")) conflicts++
    return res
  },
})

const now = Date.now()
const DAY = 24 * 60 * 60_000
const models = { god: "claudeAgent/a:b", leader: "claudeAgent/a:b", party: "claudeAgent/a:b", judge: "claudeAgent/a:b", helper: "claudeAgent/a:b" }

// Seed users & two workspaces (member belongs only to p1)
ts.seed("user", { id: "owner", name: "Owner", email: "owner@example.invalid", role: "owner", at: 1 })
ts.seed("user", { id: "mem", name: "Member", email: "mem@example.invalid", role: "guest", at: 1 })
ts.seed("project", { id: "p1", name: "Alpha", url: "https://example.invalid/a.git", branch: "main", rule: "any", servers: [], push: "ask", models, members: ["mem"] })
ts.seed("project", { id: "p2", name: "Secret", url: "https://example.invalid/b.git", branch: "main", rule: "any", servers: [], push: "ask", models })

// Seed quest waiting on owner + its existing owner_reports row (exact production http_409 repro!)
ts.seed("quest", {
  id: "q-owner-wait", n: 124, project: "p1", title: "Owner wait quest", goal: "g",
  state: "asking", by: "owner", round: 1, at: now - 10_000,
  plan: { goal: "g", hard: 1, tasks: [{ n: 1, title: "Do it", goal: "g", after: [], touches: ["src/a.ts"] }] },
})
ts.seedPrivate("owner_reports", "q-owner-wait", { reason: "plan", episode: "existing-ep-1" })

// Seed 600 github_events rows that previously bloated private_kv startup
for (let i = 0; i < 600; i++) {
  ts.seedPrivate("github_events", `gh-deliv-${i}`, { id: `gh-deliv-${i}`, at: now - i * 1000 })
}

// Seed 600 proof-*.txt rows + 1 image + 1 user-attached .txt file
for (let i = 0; i < 600; i++) {
  ts.seed("media", { id: `proof${String(i).padStart(4, "0")}`, name: `proof-abc${i}.txt`, type: "text/plain", size: 200, by: "ichor", project: "p1", at: now - i * 1000 })
}
ts.seed("media", { id: "foreign", name: "proof-secret.txt", type: "text/plain", size: 20, by: "ichor", project: "p2", at: now })
ts.seed("media", { id: "img0001", name: "shot.png", type: "image/png", size: 1200, by: "owner", project: "p1", at: now })
ts.seed("media", { id: "txt0001", name: "notes.txt", type: "text/plain", size: 150, by: "owner", project: "p1", at: now })
ts.seed("message", { id: "m1", project: "p1", from: "you", by: "owner", text: "See attached", media: ["txt0001"], at: now })

// Seed 1 open quest, 1 today's delivered quest, and 25 older delivered quests (>48h ago) in p1 + 2 in p2
ts.seed("quest", { id: "q-today", n: 200, project: "p1", title: "Delivered today", goal: "g", state: "delivered", by: "owner", round: 1, at: now - 3_600_000, ended: now - 1_800_000 })
for (let i = 1; i <= 25; i++) {
  const qid = `q-old-${String(i).padStart(2, "0")}`
  const ended = now - (3 + i) * DAY
  ts.seed("quest", { id: qid, n: 100 - i, project: "p1", title: `Old quest ${i}`, goal: "g", state: "delivered", by: "mem", round: 1, at: ended - 60_000, ended })
  ts.seed("task", { id: `${qid}-t1`, quest: qid, n: 1, title: `Task for ${qid}`, goal: "g", state: "done" })
  ts.seed("tavern", { id: `${qid}-n1`, project: "p1", quest: qid, from: "leader", text: `Note for ${qid}`, at: ended })
}
ts.seed("quest", { id: "q-p2-old", n: 1, project: "p2", title: "Secret old quest", goal: "g", state: "delivered", by: "owner", round: 1, at: now - 10 * DAY, ended: now - 10 * DAY })

Object.assign(process.env, ts.env, { ICHOR_HOME: home, ICHOR_TEST: "1" })

try {
  // Import quests.ts BEFORE openStore() so the module-level reportQuest listener is registered during hydration!
  await import("../../src/quests.ts")
  const store = await import("../../src/store.ts")
  const priv = await import("../../src/private-store.ts")
  const shared = await import("../../src/shared.ts")

  await store.openStore()
  await store.settled()
  await priv.settledPrivate()

  // 1. Zero HTTP 409 conflicts and store stays healthy!
  assert.equal(conflicts, 0, "openStore() must never trigger HTTP 409 against existing owner_reports")
  assert.equal(store.state.ok, true, "store.state.ok must remain true after openStore()")
  const reportRow = priv.privateTable<{ reason: string; episode: string }>("owner_reports").get("q-owner-wait")
  assert.equal(reportRow?.episode, "existing-ep-1", "existing owner_reports episode must be preserved")

  // 2. Startup skipped bulk github_events and proof-*.txt rows!
  assert.equal(priv.privateTable("github_events").all().length, 0, "github_events must not be loaded at startup")
  assert.equal(store.all("media").length, 2, "only img0001 and message-attached txt0001 should load at startup, not 600 proof-*.txt")
  assert.ok(store.get("media", "img0001"), "non-text media loaded at startup")
  assert.ok(store.get("media", "txt0001"), "message-attached text/plain media loaded at startup")
  assert.equal(store.get("media", "proof0000"), undefined, "proof-*.txt must NOT be preloaded at startup")
  assert.ok(queryCounts.private_kv <= 2, `private_kv should use <= 2 queries, got ${queryCounts.private_kv}`)
  assert.ok(queryCounts.media <= 2, `media should use <= 2 queries (non-text + referenced getMany), got ${queryCounts.media}`)

  // On-demand lazy reads still work for both github_events and proof-*.txt!
  const ghHit = await priv.ensurePrivate<{ id: string }>("github_events", "gh-deliv-42")
  assert.equal(ghHit?.id, "gh-deliv-42", "ensurePrivate must load a github_events row on demand")
  const ownerMe = { id: "owner", owner: true, session: "s-owner" }
  const memMe = { id: "mem", owner: false, session: "s-mem" }
  const proofDoc = await shared.mayReadAsync(ownerMe, "proof0042")
  assert.equal(proofDoc?.name, "proof-abc42.txt", "mayReadAsync must load proof-*.txt on demand")

  assert.equal(await shared.mayReadAsync(memMe, "foreign"), undefined)
  assert.equal(store.get("media", "foreign")?.project, "p2", "permission checked even after loading")

  // Both interfaces share a fresh read. An outage must neither cache absence nor poison retry.
  replyOnce.set("proof0001", () => Response.json({ error: { code: "busy", message: "busy" } }, { status: 503 }))
  const [failed, legacy] = await Promise.all([store.lookupMedia("proof0001"), store.ensureMedia("proof0001")])
  assert.deepEqual(failed, { status: "unavailable" })
  assert.equal(legacy, undefined)
  assert.equal(reads.get("proof0001"), 1)
  assert.equal(store.get("media", "proof0001"), undefined)
  const [retry, same] = await Promise.all([store.ensureMedia("proof0001"), store.lookupMedia("proof0001")])
  assert.equal(retry?.id, "proof0001")
  assert.deepEqual(same, { status: "found", doc: retry })
  assert.equal(reads.get("proof0001"), 2)
  assert.deepEqual(await store.lookupMedia("absent"), { status: "missing" })
  replyOnce.set("proof0002", () => Response.json({ error: { code: "collection_not_found", message: "unknown collection" } }, { status: 404 }))
  assert.deepEqual(await store.lookupMedia("proof0002"), { status: "unavailable" })

  for (const bad of [{ id: "proof0000" }, { data: null }, { data: { rev: 1 } },
    { data: { ...ts.rawCollection("media").get("proof0003"), id: "proof0000" } }]) {
    replyOnce.set("proof0003", async response => Response.json({ ...await response.json() as Record<string, unknown>, ...bad }))
    assert.deepEqual(await store.lookupMedia("proof0003"), { status: "invalid" })
    assert.equal(store.get("media", "proof0003"), undefined)
  }
  assert.equal((await store.lookupMedia("proof0003")).status, "found")

  // Mutate after fakeTs captured the old row, before the SDK receives it.
  replyOnce.set("proof0004", response => {
    store.remove("media", "proof0004")
    return response
  })
  assert.deepEqual(await store.lookupMedia("proof0004"), { status: "missing" })
  assert.equal(store.get("media", "proof0004"), undefined)

  const replacement = { ...proofDoc!, id: "proof0005", name: "proof-replaced.txt" }
  replyOnce.set(replacement.id, async response => {
    const row = await response.json() as { data: Record<string, unknown> }
    // The captured response is stale. Leave the backing ID free for the new local create.
    ts.rawCollection("media").delete(replacement.id)
    store.saveQuiet("media", replacement)
    // Even a higher remote revision must not overwrite a concurrent local edit.
    return Response.json({ ...row, data: { ...row.data, rev: Number.MAX_SAFE_INTEGER } })
  })
  assert.deepEqual(await store.lookupMedia(replacement.id), { status: "found", doc: replacement })
  assert.equal(store.get("media", replacement.id), replacement)
  await store.settled()
  store.remove("media", replacement.id)
  assert.deepEqual(await store.lookupMedia(replacement.id), { status: "missing" })
  await store.settled()
  assert.deepEqual(await store.lookupMedia(replacement.id), { status: "missing" })
  assert.equal(store.get("media", "proof0000"), undefined)
  assert.equal(reads.has("proof0000"), false, "unrelated proof must stay cold")

  // 3. Initial WebSocket hello trims finished quests & excludes proof-*.txt
  const ownerFrames: Record<string, unknown>[] = []
  const ownerSock = {}
  const cOwner = shared.connect(ownerMe, t => ownerFrames.push(JSON.parse(t)), () => {}, "", ownerSock)
  assert.ok(!("more" in cOwner.start), "initial connect is a full hello")
  const startDocs = cOwner.start.docs!
  // p1: 1 open (q-owner-wait) + 1 today (q-today) + 9 more recent finished = 10 finished total + 1 open = 11 in p1; + 1 in p2 = 12
  const p1Initial = startDocs.quest.filter(q => q.project === "p1")
  assert.equal(p1Initial.length, 11, `expected 1 open + 10 recent finished in p1, got ${p1Initial.length}`)
  assert.deepEqual(cOwner.start.moreQuests, { p1: 16 }, "16 older finished quests in p1 should be deferred")
  assert.ok(!startDocs.media.some(m => m.name.startsWith("proof-")), "hello must never include proof-*.txt media")
  assert.equal(startDocs.task.some(t => t.quest === "q-old-25"), false, "tasks of deferred quests must be deferred")
  assert.equal(startDocs.tavern.some(n => n.quest === "q-old-25"), false, "tavern notes of deferred quests must be deferred")

  // 4. On-demand pagination via olderQuests() loads next batch + tasks + tavern
  const oldestInitial = p1Initial.filter(q => q.state === "delivered").sort((a, b) => (a.ended ?? a.at) - (b.ended ?? b.at))[0]!
  const page1 = await shared.olderQuests(ownerMe, { project: "p1", before: oldestInitial.ended, beforeId: oldestInitial.id, limit: 10 }, ownerSock)
  assert.equal(page1.quests.length, 10)
  assert.equal(page1.tasks.length, 10)
  assert.equal(page1.tavern.length, 10)
  assert.deepEqual(page1.remainingByProject, { p1: 6 })

  // 5. Single-quest fetch by ID loads an unloaded old quest on demand
  const single = await shared.olderQuests(ownerMe, { id: "q-old-25", project: "p1" }, ownerSock)
  assert.deepEqual(single.quests.map(q => q.id), ["q-old-25"])
  assert.deepEqual(single.tasks.map(t => t.quest), ["q-old-25"])

  // 6. Member workspace privacy is enforced on quests.older
  await assert.rejects(() => shared.olderQuests(memMe, { project: "p2" }), /workspace|not there|God/i)
  const memSingle = await shared.olderQuests(memMe, { id: "q-p2-old" })
  assert.equal(memSingle.quests.length, 0, "member must never fetch a quest from another workspace")

  // 7. Updating a still-deferred older quest sends a FULL doc (never a partial `set` that closes the socket)
  ownerFrames.length = 0
  const stillDeferred = store.get("quest", "q-old-24")!
  store.save("quest", { ...stillDeferred, title: "Updated deferred quest" })
  const qMsg = ownerFrames.find(f => f.kind === "quest")
  assert.ok(qMsg && "doc" in qMsg && !("set" in qMsg), "updating a deferred quest must send a full doc, never a partial set")

  // 8. Wire EtaModel round-trip preserves Float64Array tables accurately
  const { serializeEtaModel, deserializeEtaModel } = await import("../../src/eta/wire.ts")
  const sampleModel = {
    count: 15, fullCount: 15,
    taskDurs: Float64Array.from([1.5, 2.5]),
    repairDurs: Float64Array.from([0.5]),
    roleTables: { builder: Float64Array.from([3, 4]) },
    modelMult: { "a/b": 1.1 },
    shortBriefMult: 1,
    medianTaskFiles: 2,
    judgeRoundDurs: Float64Array.from([1]),
    shortCheckDurs: Float64Array.from([0.2]),
    fromJudgeDurs: Float64Array.from([1]),
    fromJudgeAnyDurs: Float64Array.from([1]),
    fromRepairDurs: Float64Array.from([1]),
    fromRepairFaultDurs: Float64Array.from([1]),
    fromRepairJoinDurs: Float64Array.from([1]),
    planDurs: Float64Array.from([0.8]),
    postPlanDurs: Float64Array.from([2]),
    totalWorkDurs: Float64Array.from([5]),
    checkDurs: Float64Array.from([0.3]),
    liveDurs: Float64Array.from([0.4]),
    pExtraSmall: 0.1,
    pExtraMulti: 0.2,
    pExtraByRound: { 1: 0.2 },
    sizeEntries: [{ workMin: 5, hard: 2, taskCount: 1, fileCount: 2, w: 1 }],
  }
  const rt = deserializeEtaModel(JSON.parse(JSON.stringify(serializeEtaModel(sampleModel))))
  assert.ok(rt.taskDurs instanceof Float64Array)
  assert.deepEqual(Array.from(rt.taskDurs), [1.5, 2.5])
  assert.deepEqual(Array.from(rt.roleTables.builder!), [3, 4])

  cOwner.off()
  console.log("ALL store-lazy-window checks passed.")
} finally {
  await ts.close()
  rmSync(home, { recursive: true, force: true })
}
process.exit(0)
