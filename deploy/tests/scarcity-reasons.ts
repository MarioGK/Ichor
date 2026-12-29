/** Verifies false scarcity fixes: stale/future loads, draining rentals, blocked landings, firstClaim priority wait, startup-memory outlier preservation, rented workshop stacking, run() exit 137, angel-place reasons, and Q103/Q124 recovery-review wait rendering. */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const dir = mkdtempSync(join(tmpdir(), "ichor-scarcity-"))
process.env.ICHOR_HOME = dir
process.env.ICHOR_EMPTY = "1"
process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE

try {
  const store = await import("../../src/store.ts")
  await store.openStore()
  const { place, PRIORITY_WAIT, SHORT_MEMORY, clearFirstClaim, claimTiming, run } = await import("../../src/servers.ts")
  const { began, shopOpen, shopWait, takeShop } = await import("../../src/shop.ts")
  const { landWaits, testTick } = await import("../../src/engine/together.ts")
  const { measured, observe } = await import("../../src/startup-memory.ts")
  const { pickupHold } = await import("../../src/engine/parked-pickup.ts")
  const { ownerWaitNow, ownerWaitYou, roomWaitNow } = await import("../../src/status/waits.ts")
  const { say, WAIT_SHOP } = await import("../../src/status.ts")
  const { reviewServer } = await import("../../src/engine/angel-place.ts")
  const { mark: markIll } = await import("../../src/ill.ts")
  const { GOD_HOME } = await import("../../src/server-role.ts")
  const { attemptKey } = await import("../../src/engine/worker-start.ts")
  type Project = import("../../src/types.ts").Project
  type Quest = import("../../src/types.ts").Quest
  type Server = import("../../src/types.ts").Server
  type Load = NonNullable<Server["load"]>
  type Kept = import("../../src/engine/kept.ts").Kept
  type KeptTask = import("../../src/engine/kept.ts").KeptTask

  const { defaults } = await import("../../src/rent-money.ts")
  store.save("settings", { id: "main", rent: { ...defaults, on: false } })
  const models = { god: "m", leader: "m", party: "m", judge: "m", helper: "m" }
  const makeProject = (id: string, rule: Project["rule"] = "any", servers: string[] = []): Project =>
    store.save("project", { id, name: id, url: `u-${id}`, branch: "main", rule, servers, push: "alone", models } as Project)

  const clearServers = () => { for (const s of store.all("server")) store.remove("server", s.id) }
  const clearQuests = () => { for (const q of store.all("quest")) store.remove("quest", q.id) }
  const now = Date.now()
  function okLoad(overrides: Partial<Load> = {}): Load {
    return {
      at: now, online: true, cores: 8, load1: 0.5, freeGb: 16, totalGb: 32, diskGb: 100, ...overrides,
    }
  }

  // --- (a) shopWait() with stale/future load.at, draining rentals, blocked landing, early restart ---
  {
    clearServers()
    const p = makeProject("p-shop")

    store.save("server", { id: "stale-own", ssh: null, on: true, load: okLoad({ at: now - 120_000 }) })
    const stale = shopWait(p)
    assert.equal(stale.wait, "The servers are being measured.")
    assert.ok(!/short of memory or disk/i.test(stale.wait))

    clearServers()
    store.save("server", { id: "future-own", ssh: null, on: true, load: okLoad({ at: now + 10_000 }) })
    const future = shopWait(p)
    assert.equal(future.wait, "The servers are being measured.")
    assert.ok(!/short of memory or disk/i.test(future.wait))

    clearServers()
    store.save("server", {
      id: "rent-drain", ssh: null, on: true,
      rented: { instance: "i-drain", state: "awake", made: 1, project: p.id, shop: true, drain: true },
      load: okLoad(),
    })
    const draining = shopWait(p)
    assert.equal(draining.wait, "Waiting for a free workshop server.")
    assert.ok(!/short of memory or disk/i.test(draining.wait))

    // testTick() blocked by landWaits must NOT report "short of memory or disk"
    clearServers()
    clearQuests()
    store.save("server", { id: "own-free", ssh: null, on: true, load: okLoad() })
    const qBlocked = store.save("quest", {
      id: "q-land-blocked", project: p.id, n: 10, title: "Land blocked", goal: "g",
      state: "judging", round: 1, at: now, commit: "a".repeat(40),
    } as Kept)
    store.save("task", {
      id: "t-land-blocked", quest: qBlocked.id, n: 1, title: "t", brief: "b", role: "builder",
      done_means: "d", after: [], state: "done", tries: 1, prove: [{ run: "bun test" }],
    } as KeptTask)
    landWaits.set(makeProject("other", "only", ["own-free"]).id, now)
    began.from = now - 60_000
    testTick(p)
    landWaits.clear()
    const afterBlocked = store.get("quest", qBlocked.id)!
    assert.equal(afterBlocked.why, "A release check goes live first.")
    assert.ok(!/short of memory or disk/i.test(afterBlocked.why ?? ""))

    // testTick() early restart preference waiting for original server must NOT report "short of memory or disk"
    clearServers()
    store.save("server", { id: "prev-srv", ssh: null, on: true })
    store.save("quest", {
      ...qBlocked, id: "q-early", n: 11, why: undefined, wait: undefined,
      trying: { server: "prev-srv", commits: `11 ${"a".repeat(40)}`, join: "j1", at: now - 5_000 } as never,
    } as Kept)
    store.save("task", {
      id: "t-early", quest: "q-early", n: 1, title: "t", brief: "b", role: "builder",
      done_means: "d", after: [], state: "done", tries: 1, prove: [{ run: "bun test" }],
    } as KeptTask)
    store.remove("quest", qBlocked.id)
    store.remove("task", "t-land-blocked")
    began.from = now
    testTick(p)
    const afterEarly = store.get("quest", "q-early")!
    assert.equal(afterEarly.why, WAIT_SHOP)
    assert.ok(!/short of memory or disk/i.test(afterEarly.why ?? ""))
    began.from = now - 60_000
  }

  // --- (b) place() with stale/future load.at & firstClaim; startup-memory outlier preservation; run() exit 137 ---
  {
    clearServers()
    clearQuests()
    clearFirstClaim()
    const p1 = makeProject("p-place-1", "only", ["s-1"])
    const p2 = makeProject("p-place-2", "any", [])

    // Stale load.at (both !quest and quest)
    store.save("server", { id: "s-1", ssh: null, on: true, load: okLoad({ at: now - 120_000 }) })
    const q1 = store.save("quest", { id: "q-p1", project: p1.id, n: 1, title: "t", goal: "g", state: "working", round: 1, at: now } as Quest)
    const staleNoQ = place(p1)
    assert.ok("full" in staleNoQ && staleNoQ.full === "The servers are being measured.", JSON.stringify(staleNoQ))
    const staleQ = place(p1, q1.id)
    assert.ok("full" in staleQ && staleQ.full === "The servers are being measured.", JSON.stringify(staleQ))

    // Future load.at (both !quest and quest)
    store.save("server", { id: "s-1", ssh: null, on: true, load: okLoad({ at: now + 10_000 }) })
    const futureNoQ = place(p1)
    assert.ok("full" in futureNoQ && futureNoQ.full === "The servers are being measured.", JSON.stringify(futureNoQ))
    const futureQ = place(p1, q1.id)
    assert.ok("full" in futureQ && futureQ.full === "The servers are being measured.", JSON.stringify(futureQ))

    // firstClaim returns PRIORITY_WAIT instead of SHORT_MEMORY
    clearFirstClaim()
    claimTiming.ms = 10_000
    store.save("server", { id: "s-1", ssh: null, on: true, load: okLoad({ freeGb: 0.5, totalGb: 32 }) })
    const qMarked = store.save("quest", {
      id: "q-first", project: p1.id, n: 2, title: "First", goal: "g",
      state: "working", round: 1, at: now, first: { at: now, with: [] },
    } as Quest)
    const qOther = store.save("quest", {
      id: "q-other", project: p2.id, n: 3, title: "Other", goal: "g",
      state: "working", round: 1, at: now,
    } as Quest)
    const claimRes = place(p1, qMarked.id)
    assert.ok("full" in claimRes && claimRes.full === SHORT_MEMORY, JSON.stringify(claimRes))
    store.save("server", { id: "s-1", ssh: null, on: true, load: okLoad({ freeGb: 16, totalGb: 32 }) })
    const blockedByFirst = place(p2, qOther.id)
    assert.ok("full" in blockedByFirst && blockedByFirst.full === PRIORITY_WAIT, JSON.stringify(blockedByFirst))
    assert.notEqual(blockedByFirst.full, SHORT_MEMORY)
    clearFirstClaim()

    // startup-memory: single rejected/delayed sample preserves settled history
    const realNow = Date.now
    let clock = realNow()
    try {
      Date.now = () => clock
      const id = "mem-outlier-srv"
      const t0 = Date.now()
      const s1 = { at: t0 - 3_000, online: true, cores: 4, load1: 0.5, freeGb: 8, totalGb: 16, diskGb: 100 }
      assert.equal(observe(id, undefined, s1, true), true)
      clock += 2_100
      const t1 = Date.now()
      const s2 = { at: t1 - 100, online: true, cores: 4, load1: 0.5, freeGb: 8, totalGb: 16, diskGb: 100 }
      clock++ // The report can arrive a millisecond after the sample.
      assert.equal(observe(id, s1, s2, true), true)
      const started = s1.at - 12_000
      assert.equal(measured(id, s2, started, t1), false, "receipt is newer than the sample clock")
      assert.equal(measured(id, s2, started, Date.now()), true, "baseline settled before outlier")
      const delayed = { at: t1 - 10_000, online: true, cores: 4, load1: 0.5, freeGb: 8, totalGb: 16, diskGb: 100 }
      assert.equal(observe(id, s2, delayed, true), false, "outlier rejected")
      assert.equal(measured(id, s2, started, Date.now()), true, "history preserved after single rejected outlier")
      const s3 = { at: Date.now() - 50, online: true, cores: 4, load1: 0.5, freeGb: 8, totalGb: 16, diskGb: 100 }
      assert.equal(observe(id, s2, s3, true), true, "next valid sample accepted")
      assert.equal(measured(id, s3, started, Date.now()), true, "settled window continues across outlier")
    } finally { Date.now = realNow }

    // run(): non-timed-out exit 137 must NOT claim "It took too long."
    const localSrv: Server = { id: "local", ssh: null, on: true }
    const killed = await run(localSrv, "exit 137", {}, "", 10_000)
    assert.equal(killed.ok, false)
    assert.ok(!/took too long/i.test(killed.err), `unexpected timeout message: ${killed.err}`)
  }

  // --- (c) Q103/Q124 recovery-review waits ---
  {
    const p = store.get("project", "p-place-1")!
    const q124: Kept = {
      id: "q124", project: p.id, n: 124, title: "Repair", goal: "g",
      state: "working", round: 1, at: now, starts: 2, events: [],
    }
    const baseTask: KeptTask = {
      id: "t124-7", quest: q124.id, n: 7, title: "Repair 7", brief: "b", role: "repair",
      done_means: "d", after: [], state: "waiting", tries: 0,
      parked: {
        thread: "th-1", branch: "ichor/q124-7-abc", unsentRepair: true,
        siblingMerge: { copy: { commit: "b".repeat(40), ref: "refs/ichor/x" }, from: "s1", branch: "ichor/q124-7-abc" } as never,
      },
    }
    const capped: KeptTask = { ...baseTask, workerRepairs: { key: attemptKey(q124, baseTask), count: 3 } }
    const hold124 = pickupHold(q124, capped)
    assert.ok(hold124)
    assert.equal(hold124.cause, "owner")
    assert.equal(hold124.owner, true)
    assert.match(hold124.wait, /Q124 task 7 used all three attempts at automatic recovery/)

    const exhausted: KeptTask = { ...baseTask, parked: { thread: "th-2", branch: "ichor/q124-7-def" }, workerRepairs: { key: attemptKey(q124, baseTask), count: 3 } }
    const holdStopped = pickupHold(q124, exhausted)
    assert.ok(holdStopped)
    assert.equal(holdStopped.cause, "owner")
    assert.equal(holdStopped.owner, true)
    assert.match(holdStopped.wait, /Automatic recovery stopped after three attempts/)

    const q103Why = "Missing the exact failed turn and final clean checkout receipt. Keep the branch protected for recovery review."
    for (const [label, why] of [["Q124", hold124.wait], ["Q103", q103Why]] as const) {
      const qRoom: Quest = { ...q124, why, events: [{ at: now, what: "waits", cause: "room", why }] }
      const qOwner: Quest = { ...q124, why, events: [{ at: now, what: "waits", cause: "owner", why }] }
      assert.equal(roomWaitNow(qRoom, "working"), why, `${label} roomWaitNow shows recovery message`)
      assert.equal(ownerWaitNow(qOwner), why, `${label} ownerWaitNow shows recovery message`)
      assert.match(ownerWaitYou(qOwner), /recovery records/i, `${label} ownerWaitYou gives recovery guidance`)
      const rendered = say(qOwner, [capped], { now })
      assert.notEqual(rendered.now, "Waiting for a free server to run the next task.", `${label} say() must not blame free servers`)
      assert.equal(rendered.group, "you", `${label} owner wait surfaces to owner`)
    }
  }

  // --- (d) open(s) prevents stacking 2 heavy workshops onto a loaded 4c/8GB rental ---
  {
    clearServers()
    const p = makeProject("p-rent")
    const rentedBase = (load: NonNullable<Server["load"]>): Server => store.save("server", {
      id: "a37-22f012", ssh: null, on: true,
      rented: { instance: "i-22f012", state: "awake", made: 1, project: p.id, shop: true },
      load,
    })

    // Respect the owner's rent-off hold even when an awake rental has room.
    const r0 = rentedBase(okLoad({ cores: 4, totalGb: 8, freeGb: 6.5, load1: 0.4 }))
    assert.equal(shopOpen(r0), false, "rent-off owner hold blocks new rented workshops")

    const prevSettings = store.get("settings", "main")
    store.save("settings", { ...prevSettings, id: "main", rent: { ...defaults, on: true } })
    try {
      // First heavy workshop starts on an idle 4c/8GB rental.
      assert.equal(shopOpen(r0), true)
      const job1 = takeShop(p, "Suite 1")
      assert.ok(job1 && job1.server.id === "a37-22f012")

      // With 1 active job and high load1 (>= 4 * 0.5), a 2nd job is refused.
      const rLoaded = rentedBase(okLoad({ cores: 4, totalGb: 8, freeGb: 6.0, load1: 2.0 }))
      assert.equal(shopOpen(rLoaded), false, "loaded 4c/8GB rental rejects 2nd heavy workshop")
      assert.equal(takeShop(p, "Suite 2"), undefined)

      // With 1 active job and low freeGb (< 4.5), a 2nd job is refused.
      const rLowMem = rentedBase(okLoad({ cores: 4, totalGb: 8, freeGb: 4.2, load1: 0.2 }))
      assert.equal(shopOpen(rLowMem), false, "low-memory 4c/8GB rental rejects 2nd heavy workshop")

      // Even with light load1 and plenty of memory, NEW_CORES=2 blocks stacking within 45s.
      const rFresh = rentedBase(okLoad({ cores: 4, totalGb: 8, freeGb: 6.5, load1: 1.5 }))
      assert.equal(shopOpen(rFresh), false, "freshly-started workshop reserves 2 cores for 45s")

      job1.leave()
    } finally {
      if (prevSettings) store.save("settings", prevSettings)
      else store.remove("settings", "main")
    }
  }

  // --- (e) angel-place reviewServer() distinguishes offline/disabled, ill, unmeasured, and full ---
  {
    clearServers()
    const p = makeProject("p-angel")
    store.save("server", { id: GOD_HOME, ssh: null, on: false, only: "gods", load: okLoad() })
    const disabled = reviewServer(p, "claudeAgent/x")
    assert.ok("wait" in disabled && /unavailable/i.test(disabled.wait))

    store.save("server", { id: GOD_HOME, ssh: null, on: true, only: "gods", load: okLoad({ at: now - 120_000 }) })
    const staleBeta = reviewServer(p, "claudeAgent/x")
    assert.ok("wait" in staleBeta && /measured/i.test(staleBeta.wait))

    store.save("server", { id: GOD_HOME, ssh: null, on: true, only: "gods", load: okLoad({ online: false }) })
    const downBeta = reviewServer(p, "claudeAgent/x")
    assert.ok("wait" in downBeta && /does not answer/i.test(downBeta.wait))

    store.save("server", { id: GOD_HOME, ssh: null, on: true, only: "gods", load: okLoad({ totalGb: 4.9, freeGb: 0.5 }) })
    const fullBeta = reviewServer(p, "claudeAgent/x")
    assert.ok("wait" in fullBeta && /full/i.test(fullBeta.wait))

    markIll(GOD_HOME, p.id, "boom")
    const illBeta = reviewServer(p, "claudeAgent/x")
    assert.ok("wait" in illBeta && /recovering/i.test(illBeta.wait))
  }

  console.log("scarcity-reasons: all checks passed")
} finally {
  rmSync(dir, { recursive: true, force: true })
}
