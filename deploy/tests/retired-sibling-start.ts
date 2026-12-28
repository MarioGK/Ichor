/** Isolate the launch boundary. The historical replay and real Git fixtures
 * exercise the two readers replaced here. */
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"
import { spyOn } from "bun:test"

const home = mkdtempSync("/tmp/ichor-retired-sibling-")
Object.assign(process.env, { HOME: home, ICHOR_HOME: home, ICHOR_TEST: "1", T3CODE_HOME: home })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE
try {
  const { save, remove, get } = await import("../../src/store.ts")
  const history = await import("../../src/engine/retired-sibling.ts")
  const git = await import("../../src/git.ts")
  const t3 = await import("../../src/t3.ts")
  const { hash } = await import("../../src/engine/kept.ts")
  const { agent } = await import("../../src/engine/threads.ts")
  const { originOf } = await import("../../src/engine/legacy-start.ts")
  const { workerSlot, attemptKey } = await import("../../src/engine/worker-start.ts")
  const { sending } = await import("../../src/thread-sending.ts")
  const model = "codex/gpt-6.3-astra:medium"
  const p = save("project", { id: "demo", name: "Demo", url: "https://example.invalid/demo", branch: "main",
    rule: "any", servers: [], push: "ask", models: { god: model, leader: model, party: model, judge: model, helper: model } })
  const made = Date.now() - 100000, joined = made - 10, asleep = made + 1000
  const s = save("server", { id: "a37-123456", ssh: null, on: false, agent: { joined, connected: false },
    rented: { project: p.id, instance: "original-instance", made, state: "asleep", idle_since: asleep } })
  const base = "a".repeat(64), tip = "b".repeat(64)
  const done = (n: number, digit: string): KeptTask => {
    const commit = digit.repeat(64)
    return { id: "q-" + n, n, quest: "q", state: "done", role: n === 3 ? "builder" : "repair",
      tries: 1, title: "Part", brief: "Part", after: [], commit, proved: commit, base: n === 3 ? undefined : base,
      run: { server: n === 3 ? s.id : "other", branch: "ichor/q124-" + n + "-36gpu", thread: "mcp:t" + n,
        link: "", started: made + n * 10, ended: made + n * 10 + 5, model } }
  }
  const owner = done(3, "c"), left = done(5, "d"), right = done(6, "e")
  const first: KeptTask = { ...owner, n: 2, id: "q-2", run: { ...owner.run!, branch: "ichor/q124-2-abcde",
    started: made + 10, ended: made + 15 } }
  owner.role = "repair"
  owner.run = { ...owner.run!, branch: first.run!.branch, seenCount: 1, seen: "original proof" }
  save("task", first)
  const parts = [owner, left, right]
  for (const x of parts) save("task", x)
  const q = save("quest", { id: "q", n: 124, project: p.id, title: "Repair", goal: "Keep proof", state: "working",
    round: 2, starts: 2, at: made, began: made, commit: base, agents: [first, left, right].map(x => ({
      ...x.run!, role: "builder", state: "done", n: x.n,
    })) } as Kept) as Kept
  const run = owner.run!, offered = made + 40
  const copy = { thread: run.thread, server: s.id, branch: run.branch!, commit: owner.commit!, made, asleep }
  const turns = parts.map(x => [x.id, x.n, x.role, x.commit, x.base, x.run!.thread, x.run!.server, x.run!.branch,
    x.run!.started, x.run!.ended, model, x.run!.seenCount, x.run!.seen])
  const stamp = createHash("sha256").update(JSON.stringify([originOf(s, p), q.id, q.n, q.starts, base, tip,
    "q-7", 7, offered, asleep, first.n, first.run!.started, first.run!.ended, model, turns])).digest("hex")
  const receipt = { copy, offered, stamp, tip, owner: owner.id }
  const t: KeptTask = { id: "q-7", n: 7, role: "repair", state: "waiting", quest: q.id, tries: 0, title: "Fix",
    brief: "Keep the completed work", after: [5, 6], parked: { thread: copy.thread, from: s.id, branch: copy.branch,
      unsentRepair: true, siblingMerge: receipt } }
  t.workerRepairs = { key: attemptKey(q, t), count: 2 }
  save("task", t)
  remove("server", s.id)
  for (const id of ["delta", "epsilon"]) save("server", { id, ssh: id + ".invalid", on: true,
    load: { at: Date.now(), online: true, cores: 4, load1: 0, freeGb: 8, totalGb: 16, diskGb: 100 } })
  const branch = "ichor/q124-7-" + hash("2 ").slice(0, 5)
  const data = { server: "delta", model, branch, base: "origin/" + branch + "-parked", title: t.title, had: 0 }
  const read = () => get("task", t.id) as KeptTask
  const start = () => workerSlot(p, q, read()).submission(data, () => true)
  const refs = [tip + "\trefs/heads/ichor/q124", ...parts.map(x => x.commit + "\trefs/heads/" + x.run!.branch),
    copy.commit + "\trefs/ichor/parked/mcp-t3", copy.commit + "\trefs/heads/" + branch + "-parked"]
  const order: string[] = []
  let missing = true, stale = false, invalidate = false
  spyOn(history, "verifyRetiredSibling").mockImplementation(async (_, now, queued, intent) => {
    order.push("history")
    assert.equal(queued.workerStart, undefined)
    assert.equal(read().workerStart, intent)
    assert.equal(intent?.phase, "submit")
    assert.equal(get("quest", q.id), now)
    if (missing) return { ok: false as const, why: "Missing verified sleep history." }
    const last = order.includes("git")
    return { ok: true as const, origin: originOf(s, p), current: () => !last || !invalidate }
  })
  spyOn(git, "gitRead").mockImplementation(async () => {
    order.push("git")
    const lines = stale && order.length === 4 ? refs.slice(0, -1) : refs
    return { ready: true, ok: true, out: lines.join("\n"), err: "" }
  })
  for (let i = 0; i < 2; i++) {
    const stopped = start()
    await assert.rejects(stopped.beforeSubmit(), /Missing verified sleep history/)
    stopped.cancel(true)
    assert.equal(read().siblingCancelled, stopped.token)
    assert.equal(read().workerStart, undefined)
    assert.equal(read().tries, 0)
    assert.equal(read().workerRepairs?.count, 2)
  }
  missing = false
  order.length = 0
  stale = true
  const moved = start()
  await assert.rejects(moved.beforeSubmit(), /pickup/)
  assert.deepEqual(order, ["history", "git", "history", "git"])
  moved.cancel()
  stale = false
  order.length = 0
  const a = start(), b = start()
  const results = await Promise.allSettled([a.beforeSubmit(), b.beforeSubmit()])
  assert.deepEqual(results.map(r => r.status), ["fulfilled", "rejected"])
  b.cancel()
  assert.equal(read().workerStart?.phase, "submit")
  assert(a.guard())
  invalidate = true
  assert(!a.guard(), "The second provenance read must still be current at the send")
  invalidate = false
  const replacement = { ...read().workerStart!, token: "replacement" }
  save("task", { ...read(), workerStart: replacement } as KeptTask)
  assert(!a.guard())
  a.cancel()
  assert.equal(read().workerStart, replacement)
  assert.notEqual(read().siblingCancelled, a.token)
  save("task", t)
  const late = start()
  await late.beforeSubmit()
  sending.set(left.run!.thread, Promise.resolve())
  assert(!late.guard())
  late.cancel()
  sending.clear()
  save("task", { ...first, proved: base } as KeptTask)
  const changed = start()
  await assert.rejects(changed.beforeSubmit(), /terminal owner/)
  changed.cancel()
  save("task", first)
  console.log("Proof-only reuse, two cancellations, changed pickup, racing starts and final guard checked.")

  let sends = 0
  let outcome: Error = new t3.WorkerStartRefused("No thread started")
  spyOn(t3, "start").mockImplementation(async (_, __, x) => {
    await x.beforeSubmit!()
    if (!x.guard!()) throw new t3.SendCancelled()
    sends++
    throw outcome
  })
  spyOn(t3, "findWorkerStart").mockResolvedValue(null)
  const launch = () => agent(p, "party", q.id, { ...data, task: read(), n: t.n, message: () => "Keep proof" })
  save("task", t)
  let cancelled: string | undefined
  await agent(p, "party", q.id, { ...data, task: read(), n: t.n, message: () => "Keep proof",
    onIntent: token => {
      if (token) {
        cancelled = token
        invalidate = true
      }
    } })
  assert(cancelled)
  assert.equal(read().siblingCancelled, cancelled)
  assert.equal(read().workerStart, undefined)
  assert.equal(sends, 0)
  invalidate = false
  for (const failure of [outcome, new t3.BranchTaken("Existing checkout")]) {
    save("task", t)
    outcome = failure
    const before: number = sends
    const reply = await launch()
    assert("wait" in reply)
    assert.equal(sends, before + 1, JSON.stringify(reply))
    assert.equal(read().workerStart, undefined)
    assert.equal(read().branchRetry, undefined)
    assert.equal(read().siblingCancelled, undefined)
    assert.deepEqual(read().workerRepairs, { ...t.workerRepairs, count: 3 })
    await assert.rejects(start().beforeSubmit(), /three attempts/)
  }
  save("task", t)
  outcome = new t3.WorkerStartUnknown()
  await launch()
  const pending = read().workerStart
  assert.equal(pending?.phase, "submit")
  await launch()
  assert.equal(read().workerStart, pending)
  assert.equal(read().siblingCancelled, undefined)
  assert.equal(read().tries, 0)
  assert.equal(sends, 3)
  console.log("No placement fallback or branch change after refusal, no second send after lost reply.")

  // The reported task exhausted its budget on lookup recovery. It has no
  // pickup failure or pending launch, and no historical cancellation marker.
  const { taskStep } = await import("../../src/engine/part.ts")
  const { taskWaits } = await import("../../src/engine/waits.ts")
  const { retryWork, retryTask } = await import("../../src/engine/retry-preview.ts")
  const exhausted = structuredClone({ ...t, workerRepairs: { key: attemptKey(q, t), count: 3 } })
  save("quest", q)
  save("task", exhausted)
  order.length = 0
  const previous = sends
  for (let i = 0; i < 2; i++) {
    taskWaits.clear()
    await taskStep(q.id, t.id)
    const reason = taskWaits.get(t.id)?.wait
    assert.match(reason ?? "", /Q124 task 7.*3\/3.*zero tries.*no recorded start.*no pending launch/)
    assert.equal(read(), exhausted)
    assert.equal(read().tries, 0)
    assert.equal(read().workerStart, undefined)
    assert.equal(read().run, undefined)
    assert.equal(get("quest", q.id)?.events?.some(e => e.what === "begun" && e.n === t.n) ?? false, false)
    assert.deepEqual(read().parked, t.parked)
    assert.equal(sends, previous)
    assert.deepEqual(order, [])
    console.log(reason, "begun 0, additional sends", sends - previous)
  }
  // A preview for a hypothetical stuck quest retains the parked data but
  // changes the generation included in both the stamp and the attempt key.
  const stuck = { ...q, state: "stuck" as const }
  const preview = retryWork(stuck, [first, ...parts, exhausted])
  const reset = retryTask(exhausted, true)
  assert(reset.kind === "reset" && reset.parked === exhausted.parked)
  assert.equal(preview.starts, 3)
  assert.notEqual(attemptKey({ ...q, starts: preview.starts }, exhausted), exhausted.workerRepairs.key)
  console.log("Retry preview changes starts from", q.starts, "to", preview.starts, "and cannot reuse the stamped generation.")
} finally {
  rmSync(home, { recursive: true, force: true })
}
