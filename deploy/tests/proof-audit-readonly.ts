/**
 * Fast isolated regression for connected TerraScale CLI startup of `deploy/proof-audit.ts`:
 * - starts a local fake TerraScale HTTP server serving remote projects, quests, tasks (with 3 P6
 *   declarations across builder + 2 repairs), media metadata, and `ichor_media` file bytes
 * - seeds a local SQLite `ichor.db` with 5 pending writes in `outbox` and unrelated local records in `docs`
 * - runs `bun deploy/proof-audit.ts` with `TS_URL` and `TS_KEY` (and `TS_KEY_FILE`) configured
 * - asserts ZERO `createCollection`, ZERO `createBucket`, ZERO `transaction`/write/upsert/delete,
 *   ZERO `subscribe` calls, and byte-for-byte unchanged local `docs` and `outbox` tables
 * - verifies all 3 P6 declarations, effective selection, cache provenance, sanitized old/new logs,
 *   no secret disclosure, and guest mode privacy.
 */
import { Database } from "bun:sqlite"
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import type { Project, Proof, ProofRun, Quest, Task } from "../../src/types.ts"
import { tracker } from "../side.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function eq(actual: unknown, expected: unknown, what: string) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
  }
}

const track = tracker()
const tmp = mkdtempSync("/tmp/ichor-audit-ro-")
track.addDir(tmp)

const ichorHome = `${tmp}/ichor`
mkdirSync(ichorHome, { recursive: true, mode: 0o700 })

// Seed local SQLite with unrelated local records AND 5 pending queued writes in outbox.
const dbPath = `${ichorHome}/ichor.db`
{
  const db = new Database(dbPath, { create: true })
  db.run("CREATE TABLE IF NOT EXISTS docs (kind TEXT, id TEXT, json TEXT, PRIMARY KEY (kind, id))")
  db.run("CREATE TABLE IF NOT EXISTS outbox (kind TEXT, id TEXT, json TEXT, rev INTEGER, PRIMARY KEY (kind, id))")
  db.run("INSERT INTO docs VALUES (?, ?, ?)", [
    "message",
    "msg-local-unrelated",
    JSON.stringify({
      id: "msg-local-unrelated",
      project: "proj-local-only",
      from: "you",
      text: "Unrelated local message must not be removed by audit",
      at: 1000,
    }),
  ])
  db.run("INSERT INTO docs VALUES (?, ?, ?)", [
    "quest",
    "q-local-unrelated",
    JSON.stringify({
      id: "q-local-unrelated",
      n: 500,
      project: "proj-local-only",
      title: "Unrelated local quest",
      goal: "Must remain intact",
      state: "posted",
      round: 1,
      at: 1000,
    }),
  ])
  for (let i = 1; i <= 5; i++) {
    db.run("INSERT INTO outbox VALUES (?, ?, ?, ?)", [
      "message",
      `msg-pending-${i}`,
      JSON.stringify({
        id: `msg-pending-${i}`,
        project: "proj-local-only",
        from: "you",
        text: `Pending outbox write ${i}`,
        at: 2000 + i,
      }),
      i,
    ])
  }
  db.close()
}

function snapshotLocalDb() {
  const db = new Database(dbPath, { readonly: true })
  try {
    return {
      docs: db.query("SELECT kind, id, json FROM docs ORDER BY kind, id").all(),
      outbox: db.query("SELECT kind, id, json, rev FROM outbox ORDER BY rev, kind, id").all(),
    }
  } finally {
    db.close()
  }
}

const localBefore = snapshotLocalDb()
eq(localBefore.docs.length, 2, "seeded 2 unrelated local docs")
eq(localBefore.outbox.length, 5, "seeded 5 pending outbox writes")

// Build synthetic Quest 96 + 3 P6 declarations on the fake TerraScale server.
const secretToken = ["sk", "live", "CONNECTEDAUDIT9876543210abcd"].join("_")
const cBase = "1111222233334444555566667777888899990000"
const cHead = "aaaa0000bbbb1111cccc2222dddd3333eeee4444"
const baseTree = "bbbb1111cccc2222dddd3333eeee4444ffff5555"
const headTree = "cccc2222dddd3333eeee4444ffff555500001111"
const sharedBeforeKey = "deadbeef".repeat(8)
const trainCmd = 'bun deploy/trial.ts "the train: finished quests that wait are joined"'
const trainFile1 = "deploy/trials/the-train-finished-quests-that-wait-are-joined.ts"
const trainFile2 = "deploy/trials/the-train-finished-quests-that-wait-are-joined-shared-change.ts"
const oldMediaId = "mediaold96p6"
const newMediaId = "medianew96p6"

const mkRun = (over: Partial<ProofRun>): ProofRun => ({
  key: "k",
  commit: cHead,
  tree: headTree,
  code: 0,
  ms: 1000,
  at: 1000,
  server: "alpha",
  last: "PASS",
  ...over,
})

const remoteProject: Project = {
  id: "proj-ichor",
  name: "Ichor",
  url: "https://example.invalid/ichor.git",
  branch: "main",
  rule: "any",
  servers: [],
  push: "alone",
  models: { god: "m", leader: "m", party: "m", judge: "m", helper: "m" },
}

const remoteQuest: Quest = {
  id: "q-96",
  n: 96,
  project: remoteProject.id,
  title: "Take it back: a quest joined with others",
  goal: "Train undo",
  base: cBase,
  commit: cHead,
  state: "stuck",
  round: 9,
  at: 10_000,
  proofs: [
    { id: "P1", n: 1, what: { run: "echo p1" }, state: "ok" },
    { id: "P2", n: 1, what: { run: "echo p2" }, state: "ok" },
    { id: "P3", n: 2, what: { run: "echo p3" }, state: "ok" },
    { id: "P4", n: 2, what: { run: "echo p4" }, state: "ok" },
    { id: "P5", n: 2, what: { run: "echo p5" }, state: "ok" },
    {
      id: "P6",
      n: 3,
      what: { run: trainCmd, before: true, files: ["deploy/trial.ts"] },
      state: "bad",
      why: "It also passes on the code from before, so it proves nothing.",
      now: mkRun({
        key: "cafe0001".repeat(8),
        commit: cHead,
        requested: cHead,
        tree: headTree,
        code: 0,
        ms: 5200,
        reused: false,
        cache: "fresh",
        last: "CONNECTED_NEW_LOG: PASS",
        out: newMediaId,
      }),
      before: mkRun({
        key: sharedBeforeKey,
        commit: cBase,
        tree: baseTree,
        code: 0,
        ms: 10400,
        last: "CONNECTED_OLD_LOG: PASS",
        out: oldMediaId,
      }),
    },
  ],
  asked: [{ of: 1, what: "Train undo", there: false, saw: "P6 passed on both", proofs: ["P6"] }],
}

const mkTask = (over: Partial<Task> & { n: number }): Task => ({
  id: `q96-t${over.n}`,
  quest: remoteQuest.id,
  title: `Task ${over.n}`,
  brief: "brief",
  role: "builder",
  after: [],
  state: "done",
  tries: 1,
  ...over,
})

const remoteTasks: Task[] = [
  mkTask({ n: 1, prove: [{ run: "echo p1" }, { run: "echo p2" }] }),
  mkTask({ n: 2, prove: [{ run: "echo p3" }, { run: "echo p4" }, { run: "echo p5" }] }),
  mkTask({
    n: 3,
    role: "builder",
    base: cBase,
    prove: [{ run: trainCmd, before: true, files: ["deploy/trial.ts"] }],
    proofs: [{
      id: "P1",
      n: 3,
      what: { run: trainCmd, before: true, files: ["deploy/trial.ts"] },
      state: "bad",
      before: mkRun({ key: sharedBeforeKey, commit: cBase, tree: baseTree, code: 0, out: oldMediaId }),
    } satisfies Proof],
  }),
  mkTask({
    n: 4,
    role: "repair",
    base: "44440000".repeat(5),
    prove: [{ run: trainCmd, before: true, files: ["src/undo-train.ts", trainFile1] }],
  }),
  mkTask({
    n: 5,
    role: "repair",
    base: "55550000".repeat(5),
    prove: [{ run: trainCmd, before: true, files: [trainFile1, trainFile2] }],
  }),
]

const remoteMediaMeta = [
  { id: oldMediaId, name: "old.txt", type: "text/plain", size: 120, by: "ichor", at: 1000, project: remoteProject.id },
  { id: newMediaId, name: "new.txt", type: "text/plain", size: 120, by: "ichor", at: 1000, project: remoteProject.id },
]

const remoteCollections: Record<string, { id: string }[]> = {
  projects: [remoteProject],
  quests: [remoteQuest],
  tasks: remoteTasks,
  media: remoteMediaMeta,
}

const remoteFiles: Record<string, string> = {
  [oldMediaId]: `$ ${trainCmd}\nexit 0 · 10.4s · alpha · ${cBase.slice(0, 8)}\n\nCONNECTED_OLD_LOG: PASS old scenario token=${secretToken}\n`,
  [newMediaId]: `$ ${trainCmd}\nexit 0 · 5.2s · alpha · ${cHead.slice(0, 8)}\n\nCONNECTED_NEW_LOG: PASS new shared scenario token=${secretToken}\n`,
}

const stats = {
  createCollections: 0,
  createBuckets: 0,
  transactions: 0,
  upserts: 0,
  subscribes: 0,
  otherWrites: [] as string[],
  collectionReads: [] as string[],
  fileReads: [] as string[],
}

const fakeTs = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  async fetch(req) {
    const url = new URL(req.url)
    const path = url.pathname
    const method = req.method

    // Collection creation
    if (method === "POST" && /^\/databases\/[^/]+\/collections$/.test(path)) {
      stats.createCollections++
      const body = await req.json().catch(() => ({})) as { name?: string }
      return Response.json({ name: body.name ?? "unknown" }, { status: 201 })
    }
    // Transactions (outbox flush)
    if (method === "POST" && /^\/databases\/[^/]+\/transactions$/.test(path)) {
      stats.transactions++
      const body = await req.json().catch(() => ({})) as { operations?: unknown[]; ops?: unknown[] }
      const ops = Array.isArray(body.operations) ? body.operations : Array.isArray(body.ops) ? body.ops : []
      stats.upserts += ops.length || 1
      return Response.json({ results: ops.map(() => ({ ok: true })) })
    }
    // Bucket creation
    if (method === "POST" && /^\/buckets(?:\/[^/]+)?$/.test(path)) {
      stats.createBuckets++
      return Response.json({ name: "ichor_media" }, { status: 201 })
    }
    // Live subscriptions
    if (/\/events$/.test(path)) {
      stats.subscribes++
      return new Response("", { headers: { "content-type": "text/event-stream" } })
    }
    // Read-only collection query (GET .../documents or POST .../query)
    const colQuery = /^\/databases\/[^/]+\/collections\/([^/]+)\/(?:documents|query)$/.exec(path)
    if (colQuery && (method === "GET" || (method === "POST" && path.endsWith("/query")))) {
      const col = decodeURIComponent(colQuery[1]!)
      stats.collectionReads.push(col)
      const items = (remoteCollections[col] ?? []).map(doc => {
        const { id, ...rest } = doc as Record<string, unknown>
        return { id: String(id), data: { ...rest, rev: 100 } }
      })
      return Response.json({ items, hasMore: false, nextCursor: null })
    }
    // Read-only single document get
    const docGet = /^\/databases\/[^/]+\/collections\/([^/]+)\/documents\/([^/]+)$/.exec(path)
    if (method === "GET" && docGet) {
      const col = decodeURIComponent(docGet[1]!)
      const id = decodeURIComponent(docGet[2]!)
      const found = (remoteCollections[col] ?? []).find(d => d.id === id)
      if (!found) return new Response("Not found", { status: 404 })
      const { id: _id, ...rest } = found as Record<string, unknown>
      return Response.json({ id, data: { ...rest, rev: 100 } })
    }
    // Read-only media object download
    const objGet = /^\/buckets\/ichor_media\/objects\/([^/]+)$/.exec(path)
    if (method === "GET" && objGet) {
      const id = decodeURIComponent(objGet[1]!)
      stats.fileReads.push(id)
      const text = remoteFiles[id]
      if (text === undefined) return new Response("Not found", { status: 404 })
      return new Response(text, { headers: { "content-type": "text/plain; charset=utf-8" } })
    }
    // Any other write
    if (method !== "GET" && method !== "HEAD") {
      stats.otherWrites.push(`${method} ${path}`)
      return Response.json({ ok: true })
    }
    return new Response("Not found", { status: 404 })
  },
})

const auditScript = join(import.meta.dir, "../proof-audit.ts")

async function runAuditCli(args: string[], extraEnv: Record<string, string>) {
  const proc = Bun.spawn([process.execPath, auditScript, ...args], {
    env: {
      PATH: process.env.PATH!,
      HOME: tmp,
      ICHOR_HOME: ichorHome,
      TS_URL: `http://127.0.0.1:${fakeTs.port}`,
      TS_DATABASE: "main",
      ...extraEnv,
    },
    stdout: "pipe",
    stderr: "pipe",
  })
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ])
  return { stdout, stderr, exitCode }
}

try {
  // 1. Connected CLI startup with TS_KEY set
  const resText = await runAuditCli(["96", "P6", "--project", "Ichor"], { TS_KEY: "fake-terrascale-api-key" })
  eq(resText.exitCode, 0, `connected CLI failed: ${resText.stderr}`)

  // Strictly read-only assertions on the TerraScale server
  eq(stats.createCollections, 0, `audit must never create collections, saw ${stats.createCollections}`)
  eq(stats.createBuckets, 0, `audit must never create buckets, saw ${stats.createBuckets}`)
  eq(stats.transactions, 0, `audit must never run transactions, saw ${stats.transactions}`)
  eq(stats.upserts, 0, `audit must never flush upserts, saw ${stats.upserts}`)
  eq(stats.subscribes, 0, `audit must never subscribe to live events, saw ${stats.subscribes}`)
  eq(stats.otherWrites, [], `audit must never issue write requests, saw ${JSON.stringify(stats.otherWrites)}`)
  eq([...stats.collectionReads].sort(), ["projects", "quests", "tasks"], "audit reads only projects, quests, and tasks")
  eq([...stats.fileReads].sort(), [newMediaId, oldMediaId], "audit reads only the referenced old and new media logs")

  // Local SQLite docs (including unrelated records) and pending outbox writes must be untouched
  eq(snapshotLocalDb(), localBefore, "connected audit must not modify local docs or flush/empty outbox")

  // Output assertions: all 3 P6 tasks, provenance, both sanitized logs, zero secrets
  need(resText.stdout.includes("T3 [builder") && resText.stdout.includes("T4 [repair") && resText.stdout.includes("T5 [repair"), `CLI missing duplicate tasks:\n${resText.stdout}`)
  need(resText.stdout.includes("LEGACY_NO_PROVENANCE") && resText.stdout.includes(sharedBeforeKey), `CLI missing cache provenance:\n${resText.stdout}`)
  need(resText.stdout.includes("Old log") && resText.stdout.includes("CONNECTED_OLD_LOG"), `CLI missing Old log:\n${resText.stdout}`)
  need(resText.stdout.includes("New log") && resText.stdout.includes("CONNECTED_NEW_LOG"), `CLI missing New log:\n${resText.stdout}`)
  need(!resText.stdout.includes(secretToken) && !resText.stdout.includes("CONNECTEDAUDIT") && resText.stdout.includes("(hidden)"), `CLI leaked secret:\n${resText.stdout}`)

  // 2. Connected CLI with TS_KEY_FILE and --json
  const keyFile = `${tmp}/ts.key`
  writeFileSync(keyFile, "fake-terrascale-file-key\n")
  const resJson = await runAuditCli(["96", "P6", "--project", "Ichor", "--json"], { TS_KEY_FILE: keyFile })
  eq(resJson.exitCode, 0, `connected --json CLI failed: ${resJson.stderr}`)
  need(!resJson.stdout.includes(secretToken) && !resJson.stdout.includes("CONNECTEDAUDIT"), "connected --json leaked secret")
  const parsed = JSON.parse(resJson.stdout)
  eq(parsed.duplicateTasks, [3, 4, 5], "--json duplicateTasks")
  eq(parsed.duplicateCount, 4, "--json duplicateCount (3 prove + 1 task proof)")
  eq(parsed.effective?.id, "P6", "--json effective ID")
  eq(parsed.effective?.n, 3, "--json effective owner T3")
  eq(parsed.effective?.resolvedBase, cBase, "--json effective resolved base")
  need(parsed.storedQuestProofs[0]?.logs?.old?.text?.includes("CONNECTED_OLD_LOG"), "--json preserves old log")
  need(parsed.storedQuestProofs[0]?.logs?.new?.text?.includes("CONNECTED_NEW_LOG"), "--json preserves new log")

  // 3. Connected CLI with --guest must not fetch private media or disclose logs/commands/secrets
  const fileReadsBeforeGuest = stats.fileReads.length
  const resGuest = await runAuditCli(["96", "P6", "--project", "Ichor", "--guest"], { TS_KEY: "fake-terrascale-api-key" })
  eq(resGuest.exitCode, 0, `connected --guest CLI failed: ${resGuest.stderr}`)
  eq(stats.fileReads.length, fileReadsBeforeGuest, "guest mode must not fetch private media objects")
  need(!resGuest.stdout.includes("CONNECTED_OLD_LOG") && !resGuest.stdout.includes("CONNECTED_NEW_LOG") && !resGuest.stdout.includes("trial.ts") && !resGuest.stdout.includes("CONNECTEDAUDIT"), `guest CLI leaked private info:\n${resGuest.stdout}`)

  // Final check: still zero write/create/subscribe calls and untouched local DB
  eq(stats.createCollections, 0, "still zero createCollection calls")
  eq(stats.createBuckets, 0, "still zero createBucket calls")
  eq(stats.transactions, 0, "still zero transaction calls")
  eq(stats.upserts, 0, "still zero upsert calls")
  eq(stats.subscribes, 0, "still zero subscribe calls")
  eq(stats.otherWrites, [], "still zero other write calls")
  eq(snapshotLocalDb(), localBefore, "local docs and outbox still byte-for-byte unchanged")
} finally {
  fakeTs.stop(true)
  if (!track.cleanDir(tmp)) {
    console.error("Temporary folder was left behind:", tmp)
    process.exit(1)
  }
}

console.log("All proof-audit-readonly tests passed.")
process.exit(0)
