/** Real process boundaries, file bodies and workshop admission. Cold cases pause the metadata lookup. */
import assert from "node:assert/strict"
import { mock } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import type { Kept } from "../../src/engine/kept.ts"
import type { Media, ProofRun, Task } from "../../src/types.ts"

const coldCases = ["rival", "test-first", "stale", "blocked", "offline"]
const home = process.argv[2]
if (!home) {
  const root = mkdtempSync("/tmp/ichor-checkpoint-")
  try {
    for (const step of ["build", "1", "2", "3", "4", ...coldCases, "race", "gone"]) {
      // Simulate signing key rotation before each refresh child to exercise checkpoint recovery.
      if (step !== "build") rmSync(root + "/tsc-signing.key", { force: true })
      const child = Bun.spawnSync([process.execPath, import.meta.path, root, step], { stdout: "inherit", stderr: "inherit" })
      assert.equal(child.exitCode, 0, step)
    }
  } finally { rmSync(root, { recursive: true, force: true }) }
  process.exit(0)
}

delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
process.env.ICHOR_HOME = home
process.env.ICHOR_EMPTY = process.env.ICHOR_TEST = "1"
process.env.ICHOR_REPO = "https://example.invalid/ichor.git"
writeFileSync(home + "/automation-paused", "")
const step = process.argv[3]!
const store = await import("../../src/store.ts")
const { get, save, all, remove } = store
const cold = coldCases.includes(step)
const backing = new Map<string, Media>()
const requests: string[] = []
const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>()
if (cold) {
  // Barrier at metadata retrieval. Bodies still come from the original files.
  const lookupMedia: typeof store.lookupMedia = async id => {
    const existing = get("media", id)
    if (existing) return { status: "found", doc: existing }
    requests.push(id)
    entered.resolve()
    await release.promise
    if (step === "offline" && requests.length === 1) return { status: "unavailable" }
    const doc = backing.get(id)
    return doc ? { status: "found", doc: save("media", doc) } : { status: "missing" }
  }
  mock.module("../../src/store.ts", () => ({ ...store, lookupMedia }))
}
const { keep } = await import("../../src/media.ts")
const p = save("project", { id: "ichor", name: "Ichor", branch: "main", url: process.env.ICHOR_REPO,
  rule: "any", servers: [], push: "alone", models: { god: "m", leader: "m", party: "m", judge: "m", helper: "m" } })
const server = save("server", { id: "local", on: true, ssh: null,
  load: { at: Date.now(), online: true, cores: 8, load1: 0, freeGb: 32, totalGb: 64, diskGb: 100 } })
const sha = (n: number) => n.toString(16).padStart(40, "0")
const head = sha(1), tree = sha(100), base = sha(11)
const now = (n: number) => get("quest", "q" + n) as Kept
const put = (q: Kept) => save("quest", q) as Kept
let joins = 0, planned = 0, calls = 0, offline = false
let during: (() => void) | undefined
const gitModule = await import("../../src/git.ts")
const git: typeof gitModule.git = async (_, script, env) => {
  joins++
  assert.equal(env?.N, "1", script)
  assert.equal(env?.COMMIT, sha(1), script)
  return { ready: true, ok: true, err: "", out: `@main ${base}\n@head ${head} ${tree}\n@in 1` }
}
mock.module("../../src/git.ts", () => ({ ...gitModule, git }))
const proving = await import("../../src/proving.ts")
const { shopBusy, takeShop } = await import("../../src/shop.ts")
const run = (out: string): ProofRun => ({
  key: "proof", requested: head, commit: head, tree, comparisonMain: base, code: 7,
  out, last: "expected", ms: 3, at: Date.now(), server: server.id, reused: false, cache: "fresh",
})
const prove: typeof proving.prove = async (_, x) => {
  planned++
  const out = await keep(new TextEncoder().encode("exit 7\n\nexpected"), { name: "proof.txt", project: p.id, by: "ichor", type: "text/plain" })
  return { proofs: x.wants.map(what => what.run === "bun deploy/tests/admin-coverage.ts"
    ? { id: "P2", what, state: "ok" as const, now: { ...run(out.id), code: 0 } }
    : ({ id: "P1", what, state: "ok" as const, now: run(out.id),
    before: { ...run(out.id), code: 1, key: "before", requested: base, commit: base, tree: sha(12), files: [], from: head } })) }
}
const independentTypecheck: typeof proving.independentTypecheck = async (_, on, commit, actualTree) => {
  calls++
  assert(shopBusy(on.id))
  assert.equal(commit, head)
  assert.equal(actualTree, tree)
  during?.()
  if (step === "gone") return { wait: "Missing commit", cause: "git", missingCandidate: true }
  if (offline) return { wait: "Offline", cause: "room" }
  return { run: { ...run("compiler"), code: 0, comparisonMain: undefined } }
}
mock.module("../../src/proving.ts", () => ({ ...proving, prove, independentTypecheck }))
const { testing, testTick, landWaits } = await import("../../src/engine/together.ts")
const { busy } = await import("../../src/quests.ts")
const { judging } = await import("../../src/engine/judging.ts")
const { candidate } = await import("../../src/ichor-review-proof.ts")
const { markMainMoved } = await import("../../src/engine/turn.ts")
async function tick() {
  testTick(p)
  assert.deepEqual([...testing].sort(), ["q1"])
  testTick(p)
  await drain()
}
async function drain() {
  for (let i = 0; i < 500 && (testing.size || busy.size); i++) await Bun.sleep(5)
  assert.equal(testing.size + busy.size, 0)
  assert(!shopBusy(server.id))
}
const file = home + "/saved.json"
if (step === "build") {
  put({ id: "q1", n: 1, at: 1, project: p.id, state: "judging",
    title: "Queued", goal: "Check", round: 1, commit: sha(1) })
  save("task", { id: "part", quest: "q1", n: 1, role: "repair", base, title: "Repair", brief: "Repair",
    state: "done", tries: 1, after: [], prove: [{ run: "bun deploy/example.ts", exit: 7, before: true }] })
  await tick()
  assert.deepEqual([joins, planned, calls], [1, 1, 1])
  put({ ...now(1), why: "Waiting for beta", wait: { at: 123, n: 1, key: "beta" } })
} else {
  const saved: { quests: Kept[]; tasks: Task[]; media: Media[] } = JSON.parse(readFileSync(cold ? file + ".group" : file, "utf8"))
  for (const m of saved.media) if (cold) backing.set(m.id, m); else save("media", m)
  for (const task of saved.tasks) save("task", task)
  for (const q of saved.quests) put(q)
  const before = now(1)
  assert(!candidate(before), "A rotated signing key cannot accept a prior receipt")
  if (cold) {
    const rival = step === "rival" ? judging(p, before) : undefined
    testTick(p)
    assert(testing.has(before.id))
    await entered.promise
    assert(!shopBusy(server.id), "Evidence retrieval held the workshop")
    assert.deepEqual(requests, [before.proofs![0]!.now!.out])
    testTick(p)
    await judging(p, before)
    assert.deepEqual(now(1), before)
    assert.deepEqual([joins, planned, calls], [0, 0, 0])
    if (step === "stale") put({ ...now(2), passed: sha(5) })
    if (step === "blocked") landWaits.set(p.id, Date.now())
    release.resolve()
    await rival
    await drain()
    assert.deepEqual([joins, planned], [0, 0])
    if (step === "blocked" || step === "offline") {
      assert.deepEqual(now(1), before)
      assert.equal(calls, 0)
      landWaits.clear()
      await tick()
    }
    if (step === "stale") {
      assert.equal(calls, 0)
      assert.deepEqual(now(1), before)
      assert.equal(now(2).passed, sha(5))
      assert.equal(requests.length, 1)
    } else {
      assert.equal(calls, 1)
      assert(candidate(now(1)))
      assert.deepEqual(now(1).proofs![0], before.proofs![0])
      const first = before.proofs![0]!.now!.out
      assert.deepEqual(requests, [...(step === "offline" ? [first] : []), first, now(2).proofs![0]!.now!.out])
      assert.equal(now(2).proofs!.at(-1)?.now?.key, now(1).proofs!.at(-1)?.now?.key)
    }
    console.log(step, "cold checkpoint group", { joins, planned, calls, requests: requests.length })
    process.exit(0)
  }
  await judging(p, before)
  assert.deepEqual(now(1).tested, before.tested, "The first judging tick discarded the checked quest")
  assert.equal(now(1).provedCommit, before.commit)
  assert.equal(calls, 0)
  const held = takeShop(p, "Occupied")
  assert(held)
  testTick(p)
  assert.equal(testing.size, 0)
  assert.deepEqual(now(1).wait, before.wait)
  held.leave()
  const { refreshGroup, available } = await import("../../src/engine/review-checkpoint.ts")
  assert(refreshGroup(now(1)))
  const task = get("task", "part")!
  for (const patch of [{ commit: sha(3) }, { reviewTask: 2 }, { round: 2 }, { project: "other" },
    { tested: { ...before.tested!, with: [2, 1] } }, { tested: { ...before.tested!, with: [1, 1] } },
    { tested: { ...before.tested!, ref: "other" } }, { tested: { ...before.tested!, base: sha(13) } },
    { tested: { ...before.tested!, tree: sha(14) } }, { tested: { ...before.tested!, commit: sha(15) } },
    { reviewCheckpoint: undefined }, { proofs: [] }]) {
    put({ ...before, ...patch })
    assert(!refreshGroup(now(1)))
  }
  put(before)
  save("task", { ...task, prove: [{ ...task.prove![0]!, exit: 0 }] })
  assert(!refreshGroup(now(1)))
  save("task", task)
  const [pr, guard, compiler] = before.proofs!
  assert(pr?.before && pr.now && guard?.now?.code === 0 && compiler)
  for (const change of [{ now: { ...pr.now, code: 0 } }, { now: { ...pr.now, late: true } },
    { now: { ...pr.now, comparisonMain: sha(17) } }, { before: { ...pr.before, code: 124 } },
    { before: { ...pr.before, from: sha(18) } }, { before: undefined }]) {
    put({ ...before, proofs: [{ ...pr, ...change }, guard, compiler] })
    assert(!refreshGroup(now(1)))
  }
  put(before)
  const media = saved.media[0]!
  const snapshot = refreshGroup(now(1))!
  remove("media", media.id)
  assert(!refreshGroup(now(1)))
  assert.equal(await available(snapshot), false)
  save("media", media)
  if (step === "gone") {
    await tick()
    assert.equal(now(1).provedCommit, undefined)
    assert.equal(now(1).tested, undefined)
    assert(now(1).moved)
    console.log("Unavailable candidate returned to normal verification")
    process.exit(0)
  }
  if (step === "race") {
    during = () => { put({ ...now(1), reviewTask: 3 }) }
    await tick()
    assert.equal(calls, 1)
    assert.deepEqual(now(1).proofs, before.proofs)
    assert(!candidate(now(1)))
    console.log("Late compiler result discarded after requirement change")
    process.exit(0)
  }
  if (step === "1") {
    offline = true
    await tick()
    assert.deepEqual(now(1).wait, before.wait)
    assert.deepEqual(now(1).proofs, before.proofs)
    offline = false
  }
  during = () => markMainMoved(p, undefined, "during " + step)
  await tick()
  assert.deepEqual([joins, planned, calls], [0, 0, step === "1" ? 2 : 1])
  assert.deepEqual(now(1).proofs![0], pr)
  assert.deepEqual(now(1).tested, before.tested)
  assert.deepEqual(now(1).wait, before.wait)
  assert.equal(now(1).moved?.by, "during " + step)
  assert.notEqual(now(1).proofs!.at(-1)?.now?.key, compiler.now?.key)
}
markMainMoved(p, undefined, "unrelated deployment")
assert(candidate(now(1)))
if (step === "4") {
  const { checkpoints, refreshGroup } = await import("../../src/engine/review-checkpoint.ts")
  const first = now(1)
  const lead = { ...first, tested: { ...first.tested!, with: [1] }, turn: { at: Date.now(), files: [], with: [2] } }
  const extra = await keep(new TextEncoder().encode("exit 7\n\nexpected"), { name: "rider.txt", project: p.id, by: "ichor", type: "text/plain" })
  const rider = put({ id: "q2", n: 2, at: 2, project: p.id, state: "judging", title: "Rider", goal: "Ride",
    round: 1, commit: undefined, provedCommit: undefined, tested: undefined,
    reviewCheckpoint: undefined, ride: 1, passed: sha(2), clash: { files: [] },
    proofs: [{ ...first.proofs![0]!, now: run(extra.id) }, first.proofs!.at(-1)!] })
  const saved = checkpoints(p, [lead], [rider])
  put({ ...lead, reviewCheckpoint: saved.get(lead.id) })
  assert(refreshGroup(now(1)))
  writeFileSync(file + ".group", JSON.stringify({ quests: all("quest"), tasks: all("task"), media: all("media") }))
  put({ ...rider, passed: sha(5) })
  assert(!refreshGroup(now(1)))
  assert(!candidate(now(1)))
  remove("quest", "q2")
  put(first)
}
console.log(step, "eligible with moved", now(1).tested?.commit, { joins, planned, calls })
writeFileSync(file, JSON.stringify({ quests: all("quest"), tasks: all("task"), media: all("media") }))
