/**
 * Focused regression proof for quiet-thread settlement, quest-thread and T3 client reliability:
 * 1. t3.send detects queued arrival on retry (no duplicate send) and clears stale hear state after lost/invalid replies.
 * 2. t3.threadInfo marks transient transport/SQLite errors as unavailable so recoverTerminalThreads defers without burning repairTries.
 * 3. t3-commands detects unsupported subcommands on stdout even when stderr has login-shell noise.
 * 4. Scheduled prepareSettlement().settle() never records a gone thread as restorable in routine.threads.
 * 5. recoverQuestThreads isolates a failing job (e.g. server changed) so sibling pending receipts still recover.
 * 6. settlementRecovery resets backoff to 2s when a new intent arrives while verify() is already running.
 * 7. care() respects disabled thread cleanup when deciding whether to probe lifecyclePending intents on startup.
 * 8. watchCleanup stops infinite 5-minute polling for already-settled open-quest threads (receipt pruned or external settle)
 *    and shares the @local host key with thread-pending.ts.
 * 9. Multi-repo open-quest initial inventories load in parallel (up to 4 per host).
 */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Kept, KeptTask } from "../../src/engine/kept.ts"
import type { Ran } from "../../src/servers.ts"
import type { Run } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-settlement-rel-"))
process.on("exit", () => rmSync(home, { recursive: true, force: true }))
Object.assign(process.env, {
  ICHOR_HOME: home,
  HOME: home,
  T3CODE_HOME: join(home, ".t3"),
  ICHOR_TEST: "1",
  TS_KEY: "",
})
delete process.env.TS_KEY_FILE
delete process.env.TS_URL
delete process.env.TS_DATABASE

const { all, get, remove, save } = await import("../../src/store.ts")
const { byAgent } = await import("../../src/servers.ts")
const t3 = await import("../../src/t3.ts")
const hear = await import("../../src/hear.ts")
const { createThreadCommands } = await import("../../src/t3-commands.ts")
const { prepareSettlement, recoverQuestThreads } = await import("../../src/thread-pending.ts")
const { settlementRecovery } = await import("../../src/engine/settlement-recovery.ts")
const { recoverTerminalThreads } = await import("../../src/cleanup.ts")
const { watchCleanup } = await import("../../src/engine/cleanup-wake.ts")
const { settleFinishedQuestThreads } = await import("../../src/quest-thread.ts")
const { care } = await import("../../src/care.ts")

const ok = (data: unknown): Ran => ({ ok: true, out: JSON.stringify(data), err: "" })
const failures: string[] = []
async function check(name: string, fn: () => Promise<void> | void) {
  try {
    await fn()
    console.log(`PASS ${name}`)
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    console.error(`FAIL ${name}: ${msg}`)
    failures.push(`${name}: ${msg}`)
  }
}

const at = Date.now() - 10_000
const stamp = new Date(at).toISOString()
const load = { at, online: true, cores: 4, load1: 0, freeGb: 2, totalGb: 4 }
const server = save("server", { id: "srv-rel", ssh: "rel.invalid", on: true, load, agent: { joined: at } })
const project = save("project", {
  id: "proj-rel", name: "Rel", branch: "main", url: home, push: "ask", rule: "any",
  servers: [], models: { leader: "", party: "", judge: "", helper: "", god: "" },
})
save("schedule", { id: "threads", on: true, tz: "UTC", when: { days: [1], every: 360 }, from: at })

// --- Mode for repeated paired multi-repo benchmark ---
const benchArg = process.argv.find(a => a.startsWith("--bench-multirepo"))
if (benchArg) {
  const multi = save("project", {
    ...project,
    id: "proj-multi",
    repos: [
      { id: "r2", name: "R2", url: home + "/r2", branch: "main" },
      { id: "r3", name: "R3", url: home + "/r3", branch: "main" },
      { id: "r4", name: "R4", url: home + "/r4", branch: "main" },
    ],
  })
  const q = save("quest", {
    id: "q-mr", n: 901, project: multi.id, title: "Multi", goal: "G",
    state: "working", at, round: 1, threads: ["mr-1", "mr-2", "mr-3", "mr-4"],
  } as Kept)
  const repos: (string | undefined)[] = [undefined, "r2", "r3", "r4"]
  for (let i = 0; i < repos.length; i++) {
    const id = `mr-${i + 1}`, branch = `ichor/q901-${i + 1}-abc`
    save("task", {
      id, quest: q.id, n: i + 1, title: `T${i + 1}`, brief: "", role: "scout",
      after: [], state: "done", tries: 1, summary: "ok", repo: repos[i],
      run: { server: server.id, thread: id, branch, repo: repos[i], link: "", started: at - 100, ended: at, model: "test" },
    } satisfies KeptTask)
  }
  let inFlight = 0, maxInFlight = 0, reads = 0
  byAgent.run = async (_s, _script, env) => {
    if (env.FAST_INVENTORY) {
      reads++
      inFlight++
      maxInFlight = Math.max(maxInFlight, inFlight)
      await Bun.sleep(40)
      inFlight--
      return ok({ ok: true, threads: [] })
    }
    return ok([])
  }
  const t0 = performance.now()
  await settleFinishedQuestThreads(q.id)
  const elapsedMs = performance.now() - t0
  console.log(JSON.stringify({ elapsedMs: Number(elapsedMs.toFixed(2)), reads, maxInFlight }))
  process.exit(0)
}

// 1. Queued arrival on retry prevents duplicate send
await check("send-queued-arrival-prevents-duplicate", async () => {
  const run: Run = { server: server.id, thread: "q-send-1", link: "local", model: "codex/test", started: at }
  let sends = 0, queued = 0
  byAgent.run = async (_s, script) => {
    if (script.includes("thread show")) {
      return ok({
        thread: {
          threadId: run.thread, title: "Task", status: "running", runCount: 1,
          queuedMessageCount: queued, link: "local", updatedAt: stamp,
        },
        messages: [],
      })
    }
    if (script.includes("thread send")) {
      sends++
      queued = 1 // Accepted into queue before transport timed out!
      return { ok: false, out: "", err: "Connection timed out" }
    }
    return ok({})
  }
  const origSleep = Bun.sleep
  ;(Bun as { sleep: typeof Bun.sleep }).sleep = async () => {}
  try {
    await t3.send(run, "follow up message")
  } finally {
    ;(Bun as { sleep: typeof Bun.sleep }).sleep = origSleep
  }
  assert.equal(sends, 1, `expected 1 send without duplicate after queued arrival, got ${sends}`)
})

// 2. Lost, invalid, or unreadable send reply clears stale hear word without retrying
await check("send-uncertain-clears-stale-hear-state", async () => {
  const run: Run = { server: server.id, thread: "hear-stale-1", link: "local", model: "codex/test", started: at }
  // Seed a proven "done" word in hear.ts
  const fakeLine = { server: server.id, send() {}, end() {}, last: Date.now(), open: true, proven: true, wrong: 0 }
  hear.heard(run)
  let gen = 1

  for (const [label, reply] of [
    ["lost-unexited", { ok: false, out: "", err: "socket dropped", lost: true as const }],
    ["invalid-json", { ok: true, out: JSON.stringify({ threadId: "wrong-thread", delivery: "queued", runId: "r2" }), err: "" }],
    ["unreadable-json", { ok: true, out: "not-json-at-all", err: "" }],
  ] as const) {
    hear.take(server.id, fakeLine, JSON.stringify({ id: run.thread, n: gen, state: "done", runs: 1, role: "assistant", text: "old done" }))
    assert.equal(hear.word(run)?.state, "done", `${label}: fixture must seed done word at gen=${gen}`)
    let sends = 0
    byAgent.run = async (_s, script) => {
      if (script.includes("thread show")) {
        return ok({ thread: { threadId: run.thread, title: "Task", status: "completed", runCount: 1, link: "local", updatedAt: stamp }, messages: [] })
      }
      if (script.includes("thread send")) {
        sends++
        return reply
      }
      return ok({})
    }
    await assert.rejects(() => t3.send(run, "next turn"), t3.AgentFailure)
    assert.equal(sends, 1, `${label}: must not retry uncertain send`)
    assert.equal(hear.word(run), undefined, `${label}: must clear stale hear word`)
    // Confirm unsure incremented w.n by verifying replay with the old generation is rejected
    hear.take(server.id, fakeLine, JSON.stringify({ id: run.thread, n: gen, state: "done", runs: 1, role: "assistant", text: "stale replay" }))
    assert.equal(hear.word(run), undefined, `${label}: stale replay with old generation must be ignored`)
    gen++
  }
})

// 3. t3.threadInfo marks passing transport/SQLite errors as unavailable so recoverTerminalThreads defers without burning repairTries
await check("threadInfo-transient-errors-preserve-repairTries", async () => {
  for (const err of ["SQLITE_BUSY: database is locked", "ssh: Connection timed out", "ECONNRESET"]) {
    byAgent.run = async () => ({ ok: false, out: "", err })
    const info = await t3.threadInfo(server, "th-transient", true)
    assert.equal(info.ok, false)
    assert.equal(info.gone, false)
    assert.equal(info.unavailable, true, `expected unavailable=true for ${err}, got ${JSON.stringify(info)}`)
  }
  // Identity/moved errors must remain non-unavailable (fail closed)
  byAgent.run = async () => ok({ thread: { threadId: "other-id", status: "completed", updatedAt: stamp } })
  const wrong = await t3.threadInfo(server, "th-transient", true)
  assert.equal(wrong.ok, false)
  assert.equal(wrong.unavailable, undefined)

  // Verify recoverTerminalThreads defers instead of incrementing repairTries on SQLITE_BUSY
  const q = save("quest", {
    id: "q-tr-1", n: 801, project: project.id, title: "TR", goal: "G",
    state: "delivered", closed: true, cleaned: true, at, ended: at, round: 1,
    threads: ["th-tr-1"],
    cleanup: { tries: 7, at, left: [{ kind: "thread", server: server.id, thread: "th-tr-1", title: "[Q801][T1][BUILDER] T", why: "busy" }] },
  } as Kept)
  const row = {
    threadId: "th-tr-1", projectId: "ws", title: "[Q801][T1][BUILDER] T",
    branch: "ichor/q801-1-abc", status: "completed", link: "", createdAt: stamp, updatedAt: stamp, settled: false, activeRunId: null,
  }
  byAgent.run = async (_s, script, env) => {
    if (env.FAST_INVENTORY) return ok({ ok: true, threads: [row] })
    if (script.includes("thread show")) return { ok: false, out: "", err: "SQLITE_BUSY: database is locked" }
    throw Error(`Unexpected command: ${script}`)
  }
  const outcome = await recoverTerminalThreads(q, new Set([row.threadId]))
  const left = get("quest", q.id)?.cleanup?.left[0]
  remove("quest", q.id)
  assert.equal(outcome, "deferred", `expected deferred on SQLITE_BUSY, got ${outcome}`)
  assert.equal(left?.kind === "thread" ? left.repairTries : undefined, undefined, "SQLITE_BUSY must not burn repairTries")
})

// 4. t3-commands detects unsupported subcommand on stdout even with stderr shell noise
await check("t3-commands-unsupported-stdout-with-stderr-noise", async () => {
  const cmds = createThreadCommands(
    async () => ({ ok: false, out: "Unknown subcommand: settle\n", err: "bash: no job control in this shell\n" }),
    t3.read,
  )
  const res = await cmds.settle(server, "th-1", true)
  assert.equal(res.ok, false)
  if (!res.ok) assert.equal(res.kind, "unsupported")

  // JSON-containing stdout must still NOT match unsupported even with shell noise
  const cmdsJson = createThreadCommands(
    async () => ({ ok: false, out: '{"thread":{"title":"Unknown subcommand: settle"}}', err: "bash: no job control in this shell\n" }),
    t3.read,
  )
  const resJson = await cmdsJson.settle(server, "th-1", true)
  assert.equal(resJson.ok, false)
  if (!resJson.ok) assert.equal(resJson.kind, "invalid")
})

// 5. Scheduled prepareSettlement().settle() never records a gone thread as restorable
await check("prepareSettlement-gone-not-recorded-as-restorable", async () => {
  const r = save("routine", { id: "rt-gone-1", project: "", kind: "threads", state: "running", at })
  const item = { server: server.id, thread: "th-gone-1", title: "[Q802][T1][SCOUT] Gone" }
  byAgent.run = async (_s, script) => {
    if (script.includes("thread settle")) return { ok: false, out: "", err: "Thread was not found." }
    if (script.includes("thread show")) return { ok: false, out: "", err: "Thread was not found." }
    throw Error(`Unexpected: ${script}`)
  }
  using pending = await prepareSettlement(r.id, item)
  const res = await pending.settle()
  const after = get("routine", r.id)
  remove("routine", r.id)
  assert.equal(res.ok, false, "gone thread must not be reported as settled receipt")
  assert.equal(res.unsure, false, "gone thread is confirmed not restorable, not unsure")
  assert.equal(after?.threads?.length ?? 0, 0, "gone thread must not be saved as restorable in routine.threads")
  assert.equal(after?.pendingThread, undefined, "gone thread intent must be cleared")
})

// 6. recoverQuestThreads isolates per-job errors so sibling pending receipts still recover
await check("recoverQuestThreads-isolates-job-error", async () => {
  const sA = save("server", { id: "srv-iso-a", ssh: "iso-a.invalid", on: true, load, agent: { joined: at } })
  const sB = save("server", { id: "srv-iso-b", ssh: "iso-b.invalid", on: true, load, agent: { joined: at } })
  const itemA = { server: sA.id, thread: "th-iso-a", title: "A" }
  const itemB = { server: sB.id, thread: "th-iso-b", title: "B" }
  const r = save("routine", { id: "rt-iso", project: "", kind: "threads", state: "done", at, lifecyclePending: [itemA, itemB] })
  // Make sA change ssh while sA's first item is holding the lock so recoverQuestThreads hits acquire() mismatch
  let releaseA!: () => void
  const heldA = new Promise<void>(resolve => { releaseA = resolve })
  const enteredA = Promise.withResolvers<void>()
  byAgent.run = async (s, script) => {
    if (script.includes("thread show") && s.id === sB.id) {
      enteredA.resolve()
      await heldA
      return ok({ thread: { threadId: itemB.thread, status: "completed", settled: true, updatedAt: stamp } })
    }
    if (script.includes("thread show") && s.id === sA.id) {
      return ok({ thread: { threadId: itemA.thread, status: "completed", settled: true, updatedAt: stamp } })
    }
    throw Error(`Unexpected: ${script}`)
  }
  const { withQuestThread } = await import("../../src/thread-pending.ts")
  const blocker = withQuestThread(sA.id, itemA.thread, async () => {
    await enteredA.promise
    save("server", { ...sA, ssh: "iso-a-moved.invalid" })
    releaseA()
  })
  await recoverQuestThreads()
  await blocker
  const after = get("routine", r.id)
  remove("routine", r.id)
  remove("server", sA.id)
  remove("server", sB.id)
  assert.ok(after?.threads?.some(x => x.thread === itemB.thread), "sibling receipt on sB must still recover when sA throws")
})

// 7. settlementRecovery resets backoff to 2s when a new intent arrives mid-run
await check("settlementRecovery-resets-backoff-on-midrun-addition", async () => {
  const s = save("server", { id: "srv-sr", ssh: "sr.invalid", on: true, load, agent: { joined: at } })
  const item1 = { server: s.id, thread: "th-sr-1", title: "1" }
  const item2 = { server: s.id, thread: "th-sr-2", title: "2" }
  const r = save("routine", { id: "rt-sr", project: "", kind: "threads", state: "done", at, lifecyclePending: [item1] })
  const scheduled: number[] = []
  const origSetTimeout = globalThis.setTimeout
  const runDone = Promise.withResolvers<void>()
  let calls = 0
  byAgent.run = async (_s, script, env) => {
    if (script.includes("thread show") && env.ID === item1.thread) {
      calls++
      if (calls === 2) {
        // Simulate a brand new intent arriving while verify() is in flight
        save("routine", { ...r, lifecyclePending: [item1, item2] })
        rec.changed(true)
        await Bun.sleep(5)
      }
      return { ok: false, out: "", err: "unavailable", lost: true }
    }
    return { ok: false, out: "", err: "unavailable", lost: true }
  }
  globalThis.setTimeout = new Proxy(origSetTimeout, {
    apply(target, thisArg, args) {
      if (typeof args[1] === "number" && args[1] >= 2_000) {
        scheduled.push(args[1])
        args[1] = 10
        if (scheduled.length >= 3) runDone.resolve()
      }
      return Reflect.apply(target, thisArg, args)
    },
  })
  const rec = settlementRecovery(() => {})
  try {
    rec.changed(true)
    await runDone.promise
  } finally {
    rec.stop()
    globalThis.setTimeout = origSetTimeout
    remove("routine", r.id)
    remove("server", s.id)
  }
  assert.equal(scheduled[0], 2_000, `first delay should be 2000ms, got ${JSON.stringify(scheduled)}`)
  assert.equal(scheduled[1], 5_000, `second delay should be 5000ms, got ${JSON.stringify(scheduled)}`)
  assert.equal(scheduled[2], 2_000, `delay after mid-run addition should reset to 2000ms, got ${JSON.stringify(scheduled)}`)
})

// 8. care() respects disabled schedule.threads on startup
await check("care-skips-recovery-when-schedule-disabled", async () => {
  save("schedule", { id: "threads", on: false, tz: "UTC", when: { days: [1], every: 360 }, from: at })
  const item = { server: server.id, thread: "th-care-off", title: "CareOff" }
  const r = save("routine", { id: "rt-care-off", project: "", kind: "threads", state: "done", at, lifecyclePending: [item] })
  let calls = 0
  byAgent.run = async () => { calls++; return ok({ thread: { threadId: item.thread, status: "completed", settled: true, updatedAt: stamp } }) }
  care()
  await Bun.sleep(40)
  remove("routine", r.id)
  save("schedule", { id: "threads", on: true, tz: "UTC", when: { days: [1], every: 360 }, from: at })
  assert.equal(calls, 0, `care() must not probe workers when schedule.threads is off, got ${calls}`)
})

// 9. watchCleanup stops infinite 5-minute reconcile polling when thread is already settled (receipt pruned) + @local key
await check("watchCleanup-stops-reconcile-for-already-settled-thread", async () => {
  const localSrv = save("server", { id: "local-a", ssh: null, on: true, load, agent: { joined: at } })
  const localAlias = save("server", { id: "local-b", ssh: null, on: true, load, agent: { joined: at } })
  const row = {
    threadId: "ext-settled-1", projectId: "ws", title: "[Q803][T1][SCOUT] Done",
    branch: "ichor/q803-1-abc", status: "completed", link: "", createdAt: stamp, updatedAt: stamp,
    settled: true, activeRunId: null,
  }
  const q = save("quest", {
    id: "q-ext-803", n: 803, project: project.id, title: "Ext", goal: "G",
    state: "working", at, round: 1, threads: [row.threadId],
  } as Kept)
  save("task", {
    id: "q-ext-803-1", quest: q.id, n: 1, title: "Done", brief: "", role: "scout",
    after: [], state: "done", tries: 1, summary: "Saved",
    run: { server: localSrv.id, thread: row.threadId, branch: row.branch, link: "", started: at - 100, ended: at, model: "test" },
  } satisfies KeptTask)
  // Test 9a: no routine receipt exists (external settle or evicted past 40-receipt cap)
  let fastReads = 0
  const delays: number[] = []
  byAgent.run = async (_s, _script, env) => {
    if (env.FAST_INVENTORY) { fastReads++; return ok({ ok: true, threads: [row] }) }
    throw Error("Unexpected command")
  }
  const origSetTimeout = globalThis.setTimeout
  globalThis.setTimeout = new Proxy(origSetTimeout, {
    apply(target, thisArg, args) {
      if (typeof args[1] === "number" && args[1] >= 2_000 && (new Error().stack ?? "").includes("cleanup-wake.ts")) {
        delays.push(args[1])
        args[1] = 10
      }
      return Reflect.apply(target, thisArg, args)
    },
  })
  const stop = watchCleanup([q], () => {})
  try {
    await Bun.sleep(60)
  } finally {
    stop()
    globalThis.setTimeout = origSetTimeout
    remove("task", "q-ext-803-1")
    remove("quest", q.id)
  }
  assert.equal(fastReads, 1, `already-settled thread without receipt must be read once, got ${fastReads} (delays=${JSON.stringify(delays)})`)
  assert.equal(delays.length, 0, `already-settled thread must not schedule retry timers, got ${JSON.stringify(delays)}`)

  // Test 9b: receipt recorded on local-b (ssh undefined) suppresses retries for local-a (ssh undefined) via @local key
  const rowAlias = { ...row, threadId: "local-alias-1", title: "[Q804][T1][SCOUT] Local", branch: "ichor/q804-1-abc", settled: false }
  const qAlias = save("quest", {
    id: "q-ext-804", n: 804, project: project.id, title: "Alias", goal: "G",
    state: "working", at, round: 1, threads: [rowAlias.threadId],
  } as Kept)
  save("task", {
    id: "q-ext-804-1", quest: qAlias.id, n: 1, title: "Local", brief: "", role: "scout",
    after: [], state: "done", tries: 1, summary: "Saved",
    run: { server: localSrv.id, thread: rowAlias.threadId, branch: rowAlias.branch, link: "", started: at - 100, ended: at, model: "test" },
  } satisfies KeptTask)
  const rAlias = save("routine", {
    id: "rt-local-alias", project: "", kind: "threads", state: "done", at: at + 100, ended: at + 100,
    threads: [{ server: localAlias.id, thread: rowAlias.threadId, title: rowAlias.title }],
  })
  let aliasReads = 0
  const aliasDelays: number[] = []
  byAgent.run = async (_s, _script, env) => {
    if (env.FAST_INVENTORY) { aliasReads++; return ok({ ok: true, threads: [rowAlias] }) }
    throw Error("Unexpected command")
  }
  globalThis.setTimeout = new Proxy(origSetTimeout, {
    apply(target, thisArg, args) {
      if (typeof args[1] === "number" && args[1] >= 2_000 && (new Error().stack ?? "").includes("cleanup-wake.ts")) {
        aliasDelays.push(args[1])
        args[1] = 10
      }
      return Reflect.apply(target, thisArg, args)
    },
  })
  const stopAlias = watchCleanup([qAlias], () => {})
  try {
    await Bun.sleep(60)
  } finally {
    stopAlias()
    globalThis.setTimeout = origSetTimeout
    remove("routine", rAlias.id)
    remove("task", "q-ext-804-1")
    remove("quest", qAlias.id)
    remove("server", localSrv.id)
    remove("server", localAlias.id)
  }
  assert.equal(aliasDelays.length, 0, `@local receipt on sibling alias must suppress retries (reads=${aliasReads}, delays=${JSON.stringify(aliasDelays)})`)
})

if (failures.length) {
  console.error(`\n${failures.length} check(s) failed:\n- ${failures.join("\n- ")}`)
  process.exit(1)
}
console.log("\nALL settlement-reliability checks PASSED")
