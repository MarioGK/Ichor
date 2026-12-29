/**
 * Regression and adversarial tests for safe scheduler wakeup fixes in
 * src/quests.ts, src/engine/together.ts, and src/engine/land.ts.
 */
import assert from "node:assert/strict"
import { spyOn } from "bun:test"
import type { Kept } from "../../src/engine/kept.ts"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const home = mkdtempSync(join(tmpdir(), "ichor-sched-wake-"))
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE

let haltEngine: (() => void) | undefined
try {
  const store = await import("../../src/store.ts")
  const quests = await import("../../src/quests.ts")
  haltEngine = quests.haltEngine
  const together = await import("../../src/engine/together.ts")
  const landMod = await import("../../src/engine/land.ts")
  const shopMod = await import("../../src/shop.ts")
  const gitMod = await import("../../src/git.ts")
  const hear = await import("../../src/hear.ts")
  const typecheck = await import("../../src/ichor-typecheck.ts")
  const proving = await import("../../src/proving.ts")
  const angelMod = await import("../../src/engine/angel-place.ts")
  const { writeQuest } = await import("../../src/engine/record.ts")
  const { BALANCED } = await import("../../src/model-sets.ts")
  const { save, remove, all, get } = store
  const saveKept = (quest: Kept): Kept => save("quest", quest)
  const readKept = (id: string): Kept | undefined => get("quest", id)

  shopMod.began.from = Date.now() - 120_000

  const COMMIT_A = "a".repeat(40)
  const COMMIT_B = "b".repeat(40)
  const TREE_A = "c".repeat(40)
  const MAIN_A = "d".repeat(40)

  const clearAll = () => {
    for (const t of all("task")) remove("task", t.id)
    for (const q of all("quest")) remove("quest", q.id)
    for (const p of all("project")) remove("project", p.id)
    for (const s of all("server")) remove("server", s.id)
    together.testing.clear()
    together.landWaits.clear()
    quests.busy.clear()
    quests.fails.clear()
  }

  const setupOneShop = () => {
    clearAll()
    const now = Date.now()
    save("server", {
      id: "w1", ssh: null, on: true,
      load: { at: now, online: true, cores: 4, load1: 0, freeGb: 16, totalGb: 32, diskGb: 100 },
    })
    return save("project", {
      id: "p1", name: "Sched", url: "https://example.invalid/sched", branch: "main",
      rule: "only", servers: ["w1"], push: "alone", models: BALANCED,
    })
  }

  const withTickLoop = async (fn: () => Promise<void>) => {
    let stop = false
    const loop = (async () => {
      while (!stop) {
        await hear.ended(1_500)
        if (stop) break
        quests.tick()
      }
    })()
    try { await fn() } finally {
      stop = true
      hear.wakeEngine()
      await loop
    }
  }

  const expectWake = async (action: () => void, label: string) => {
    const beat = hear.ended(1_500).then(() => true)
    await Bun.sleep(5)
    action()
    assert.equal(await Promise.race([beat, Bun.sleep(400).then(() => false)]), true, label)
  }

  const expectQuiet = async (action: () => void, label: string) => {
    const beat = hear.ended(1_500).then(() => true)
    await Bun.sleep(5)
    action()
    assert.equal(await Promise.race([beat, Bun.sleep(120).then(() => false)]), false, label)
  }

  const typecheckSpy = spyOn(typecheck, "needsIchorTypecheck").mockReturnValue(false)
  try {
    // 1. Adversarial no-wake check: wakeShopWaiters() is silent when nothing waits.
    setupOneShop()
    await expectQuiet(() => together.wakeShopWaiters(), "wakeShopWaiters woke engine with no waiters")

    // 2. Workshop handoff after sift() early exit wakes queued Q2 well below TICK_MS (1500ms).
    {
      const p = setupOneShop()
      const now = Date.now()
      save("quest", { id: "q1", n: 1, project: p.id, title: "Q1", goal: "g1", state: "judging", round: 1, at: now - 10_000, commit: COMMIT_A })
      save("task", { id: "t1", quest: "q1", n: 1, title: "T1", brief: "b", role: "builder", after: [], state: "done", tries: 1, prove: [{ run: "echo 1" }] })
      save("quest", { id: "q2", n: 2, project: p.id, title: "Q2", goal: "g2", state: "judging", round: 1, at: now - 5_000, commit: COMMIT_B })
      save("task", { id: "t2", quest: "q2", n: 1, title: "T2", brief: "b", role: "builder", after: [], state: "done", tries: 1, prove: [{ run: "echo 2" }] })
      let q1ReleasedAt = 0
      let q2StartedAt = 0
      const gitSpy = spyOn(gitMod, "git").mockImplementation(async (_p, _cmd, env) => {
        if (env?.N === "1") {
          await Bun.sleep(40)
          save("quest", { ...get("quest", "q1")!, state: "paused", before: "judging" })
          q1ReleasedAt = Date.now()
          return { ready: false, ok: false, out: "", err: "paused" }
        }
        if (env?.N === "2") {
          if (!q2StartedAt) q2StartedAt = Date.now()
          return { ready: false, ok: false, out: "", err: "done" }
        }
        return { ready: false, ok: false, out: "", err: "other" }
      })
      try {
        await withTickLoop(async () => {
          together.testTick(p)
          for (const end = Date.now() + 2_000; Date.now() < end && !q2StartedAt;) await Bun.sleep(5)
        })
        assert.ok(q1ReleasedAt && q2StartedAt, "Q2 must start after Q1 releases workshop")
        assert.ok(q2StartedAt - q1ReleasedAt < 600, `Expected immediate handoff (<600ms), got ${q2StartedAt - q1ReleasedAt}ms`)
      } finally {
        gitSpy.mockRestore()
      }
    }

    // 3. Workshop handoff after testLanding() wait wakes queued Q2 immediately.
    {
      const p = setupOneShop()
      const now = Date.now()
      const q1 = saveKept({ id: "q1", n: 1, project: p.id, title: "Q1", goal: "g1", state: "pushing", round: 1, at: now - 10_000, commit: COMMIT_A, passed: COMMIT_A })
      save("task", { id: "t1", quest: "q1", n: 1, title: "T1", brief: "b", role: "builder", after: [], state: "done", tries: 1, prove: [{ run: "echo 1" }] })
      save("quest", { id: "q2", n: 2, project: p.id, title: "Q2", goal: "g2", state: "judging", round: 1, at: now - 5_000, commit: COMMIT_B })
      save("task", { id: "t2", quest: "q2", n: 1, title: "T2", brief: "b", role: "builder", after: [], state: "done", tries: 1, prove: [{ run: "echo 2" }] })
      const joined = { head: COMMIT_A, tree: TREE_A, main: MAIN_A, subject: "", in: [1], there: [], later: [], clash: new Map(), files: new Map(), forks: new Map(), included: new Set<string>(), older: false, newer: true, said: "" }
      let q1ReleasedAt = 0
      let q2StartedAt = 0
      const proveSpy = spyOn(proving, "prove").mockImplementation(async () => {
        await Bun.sleep(40)
        // Pause Q1 once it releases the workshop so release priority (expectRelease) does not re-reserve the sole shop.
        save("quest", { ...get("quest", "q1")!, state: "paused", before: "pushing" })
        return { wait: "temporary proof wait" }
      })
      const gitSpy = spyOn(gitMod, "git").mockImplementation(async (_p, _cmd, env) => {
        if (env?.N === "2" && !q2StartedAt) q2StartedAt = Date.now()
        return { ready: false, ok: false, out: "", err: "q2 started" }
      })
      try {
        await withTickLoop(async () => {
          const landing = landMod.testLanding(p, [q1], joined, () => true).then(res => { q1ReleasedAt = Date.now(); return res })
          await Bun.sleep(5)
          together.testTick(p)
          assert.equal(await landing, false)
          for (const end = Date.now() + 2_000; Date.now() < end && !q2StartedAt;) await Bun.sleep(5)
        })
        assert.ok(q1ReleasedAt && q2StartedAt, "Q2 must start after testLanding releases workshop")
        assert.ok(q2StartedAt - q1ReleasedAt < 600, `Expected immediate handoff (<600ms), got ${q2StartedAt - q1ReleasedAt}ms`)
      } finally {
        proveSpy.mockRestore()
        gitSpy.mockRestore()
      }
    }

    // 4. wakeShopWaiters() fires when landWaits is set (release waiting for workshop).
    setupOneShop()
    together.landWaits.set("p1", Date.now())
    await expectWake(() => together.wakeShopWaiters(), "wakeShopWaiters must wake when landWaits is non-empty")
    together.landWaits.clear()

    // 5. rerunQuestIfBusy() is a strict no-op when idle (never bypasses admitLine or wakes peers).
    {
      const p = setupOneShop()
      const now = Date.now()
      save("quest", { id: "q-unbegun", n: 1, project: p.id, title: "Q", goal: "g", state: "working", round: 1, at: now, clock: { from: now } })
      save("task", { id: "t-unbegun", quest: "q-unbegun", n: 1, title: "T", brief: "b", role: "builder", after: [], state: "waiting", tries: 0 })
      let gitCalls = 0
      const gitSpy = spyOn(gitMod, "git").mockImplementation(async () => { gitCalls++; return { ready: false, ok: false, out: "", err: "nope" } })
      try {
        await expectQuiet(() => quests.rerunQuestIfBusy("q-unbegun"), "rerunQuestIfBusy must stay quiet when idle")
        await Bun.sleep(20)
        assert.equal(gitCalls, 0, "rerunQuestIfBusy must not run an idle quest")
        assert.equal(readKept("q-unbegun")?.began, undefined, "rerunQuestIfBusy must not admit an unbegun quest")
      } finally {
        gitSpy.mockRestore()
      }
    }

    // 6. rerunQuestIfBusy() re-runs an in-flight judging quest as soon as it finishes (no 1500ms wait).
    {
      const p = setupOneShop()
      const now = Date.now()
      save("quest", { id: "q1", n: 1, project: p.id, title: "Q1", goal: "g1", state: "judging", round: 1, at: now - 10_000, clock: { from: now - 10_000 } })
      save("task", { id: "t1", quest: "q1", n: 1, title: "T1", brief: "b", role: "builder", after: [], state: "done", tries: 1 })
      let releaseBusy!: () => void
      let busyReleasedAt = 0
      let rerunAt = 0
      let gitCalls = 0
      const gitSpy = spyOn(gitMod, "git").mockImplementation(async () => {
        if (++gitCalls === 1) {
          await new Promise<void>(r => { releaseBusy = r })
          busyReleasedAt = Date.now()
        }
        return { ready: false, ok: false, out: "", err: "slow" }
      })
      const angelSpy = spyOn(angelMod, "angelPlace").mockImplementation(async () => {
        if (!rerunAt) rerunAt = Date.now()
        return { wait: "measured" }
      })
      try {
        await withTickLoop(async () => {
          quests.wakeQuest("q1")
          for (let j = 0; j < 200 && !releaseBusy; j++) await Bun.sleep(5)
          assert.ok(releaseBusy, "judging did not enter git")
          writeQuest(readKept("q1")!, { commit: COMMIT_A, provedCommit: COMMIT_A })
          quests.rerunQuestIfBusy("q1")
          await Bun.sleep(60)
          releaseBusy()
          for (const end = Date.now() + 2_000; Date.now() < end && !rerunAt;) await Bun.sleep(5)
        })
        assert.ok(busyReleasedAt && rerunAt, "Angel placement must run right after busy judging finishes")
        assert.ok(rerunAt - busyReleasedAt < 600, `Expected immediate rerun (<600ms), got ${rerunAt - busyReleasedAt}ms`)
      } finally {
        gitSpy.mockRestore()
        angelSpy.mockRestore()
      }
    }

    // 7. New pushing quest arriving while land(p) is busy wakes immediately after Q1 exits;
    //    no rerun happens when land(p) fails or no new quest arrives.
    {
      const p = setupOneShop()
      const now = Date.now()
      saveKept({ id: "q1", n: 1, project: p.id, title: "Q1", goal: "g1", state: "pushing", round: 1, at: now - 10_000, commit: COMMIT_A, passed: COMMIT_A })
      let q1EndedAt = 0
      let q2LandStartedAt = 0
      let q2Calls = 0
      const gitSpy = spyOn(gitMod, "git").mockImplementation(async (_p, _cmd, env) => {
        if (env?.LIST?.startsWith("1 ")) {
          await Bun.sleep(80)
          q1EndedAt = Date.now()
          return { ready: false, ok: false, out: "", err: "q1 waited" }
        }
        if (env?.LIST?.includes("2 ")) {
          q2Calls++
          if (!q2LandStartedAt) q2LandStartedAt = Date.now()
          return { ready: false, ok: false, out: "", err: "q2 started" }
        }
        return { ready: false, ok: false, out: "", err: "other" }
      })
      try {
        await withTickLoop(async () => {
          landMod.landTick(p)
          await Bun.sleep(20)
          const q2 = saveKept({ id: "q2", n: 2, project: p.id, title: "Q2", goal: "g2", state: "judging", round: 1, at: now - 5_000, commit: COMMIT_B, passed: COMMIT_B })
          writeQuest(q2, { state: "pushing" })
          save("quest", { ...get("quest", "q1")!, state: "paused", before: "pushing" })
          await Bun.sleep(40)
          for (const end = Date.now() + 2_000; Date.now() < end && !q2LandStartedAt;) await Bun.sleep(5)
        })
        assert.ok(q1EndedAt && q2LandStartedAt, "Q2 land must start after Q1 finishes")
        assert.ok(q2LandStartedAt - q1EndedAt < 600, `Expected immediate land handoff (<600ms), got ${q2LandStartedAt - q1EndedAt}ms`)
        assert.equal(q2Calls, 1, "Q2 must not spin-loop after returning git wait")
      } finally {
        gitSpy.mockRestore()
      }
    }

    // 8. Adversarial no-spin check: land(p) throwing an error clears landRerun and stays quiet.
    {
      const p = setupOneShop()
      const now = Date.now()
      saveKept({ id: "q1", n: 1, project: p.id, title: "Q1", goal: "g1", state: "pushing", round: 1, at: now - 10_000, commit: COMMIT_A, passed: COMMIT_A })
      const gitSpy = spyOn(gitMod, "git").mockImplementation(async () => {
        await Bun.sleep(40)
        throw new Error("simulated land failure")
      })
      try {
        landMod.landTick(p)
        await Bun.sleep(10)
        saveKept({ id: "q2", n: 2, project: p.id, title: "Q2", goal: "g2", state: "pushing", round: 1, at: now - 5_000, commit: COMMIT_B, passed: COMMIT_B })
        landMod.landTick(p) // arms landRerun while Q1 is busy
        await expectQuiet(() => {}, "failed land(p) must not trigger immediate rerun loop")
      } finally {
        gitSpy.mockRestore()
      }
    }

    console.log("PASS deploy/tests/scheduler-wakeups.ts")
  } finally {
    typecheckSpy.mockRestore()
  }
} finally {
  haltEngine?.()
  rmSync(home, { recursive: true, force: true })
}
