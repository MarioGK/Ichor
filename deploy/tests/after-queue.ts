/** Every required whole-project check survives scheduling, JSON reload, mixed outcomes and overlapping deliveries. */
import * as afterMod from "../../src/after.ts"
import { afterLanding, type After } from "../../src/after.ts"
import type { Prove } from "../../src/types.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}
const eq = (a: unknown, b: unknown, what: string) =>
  need(JSON.stringify(a) === JSON.stringify(b), `${what}: expected ${JSON.stringify(b)}, got ${JSON.stringify(a)}`)
const reload = <T>(x: T): T => JSON.parse(JSON.stringify(x)) as T

// 1. Existing afterLanding entry point first: must keep the second required command (fails on old checks[0] implementation).
{
  const scheduled = afterLanding(
    {},
    "c1",
    [
      { run: "bun test", before: true, files: ["deploy/tests/after-queue.ts"], minutes: 6 },
      { run: "bun run phone", before: true, files: ["src/after.ts"], exit: 0, minutes: 10 },
    ],
    100,
  )
  need(scheduled, "two required checks must schedule an After record")
  eq(scheduled.commit, "c1", "first check targets the delivered commit")
  eq(scheduled.run, { run: "bun test", minutes: 6 }, "first check strips before/files and keeps minutes")
  need(!("before" in scheduled.run) && !("files" in scheduled.run), "head check omits before and files keys")
  eq(
    scheduled.pending,
    [{ commit: "c1", run: { run: "bun run phone", exit: 0, minutes: 10 }, at: 100 }],
    "second required command must stay queued behind the first",
  )
  const queuedRun = scheduled.pending![0]!.run
  need(!("before" in queuedRun) && !("files" in queuedRun), "pending check omits before and files keys")
}

need(typeof afterMod.finishAfter === "function", "finishAfter must be exported from src/after.ts")
const { finishAfter } = afterMod

// 2. Deduplication in declaration order, distinct exit expectations, and custom key identity.
{
  const checks: Prove[] = [
    { run: "bun test", minutes: 7, before: true, files: ["a.ts"] },
    { run: "bun run phone", minutes: 9 },
    { run: "bun test", exit: 0, minutes: 2 },
    { run: "bun test", exit: 1, minutes: 4, before: true },
    { run: "bun run phone", minutes: 1 },
    { run: "bun test", exit: 1, minutes: 8 },
  ]
  const q = afterLanding({}, "c2", checks, 200)!
  eq(
    q,
    {
      commit: "c2",
      run: { run: "bun test", minutes: 7 },
      at: 200,
      state: "waits",
      pending: [
        { commit: "c2", run: { run: "bun run phone", minutes: 9 }, at: 200 },
        { commit: "c2", run: { run: "bun test", exit: 1, minutes: 4 }, at: 200 },
      ],
    },
    "deduplicates by command+exit in declaration order while preserving distinct exits and first metadata",
  )

  // Custom key function (e.g. normalizing bun run check and bun deploy/check.ts to the same identity).
  const canonical = (what: Prove) => {
    const cmd = what.run === "bun deploy/check.ts" ? "bun run check" : (what.run ?? "")
    return `${cmd}|${what.exit ?? 0}`
  }
  const custom = afterLanding(
    {},
    "c3",
    [{ run: "bun run check", minutes: 12 }, { run: "bun deploy/check.ts", minutes: 3 }, { run: "bun run phone" }],
    300,
    canonical,
  )!
  eq(
    custom,
    {
      commit: "c3",
      run: { run: "bun run check", minutes: 12 },
      at: 300,
      state: "waits",
      pending: [{ commit: "c3", run: { run: "bun run phone" }, at: 300 }],
    },
    "custom key deduplicates equivalent commands in declaration order",
  )
}

// 3. Progress through JSON reload (simulated restart): every command runs once in order, on is cleared, ends ok.
{
  const initial = reload(
    afterLanding(
      { after: { commit: "c0", run: { run: "bun test" }, at: 10, state: "bad", quest: 4 } },
      "c10",
      [{ run: "bun test" }, { run: "bun run phone" }, { run: "bun run check" }],
      1000,
    )!,
  )
  eq(initial.quest, 4, "retains existing repair linkage while new commit starts")
  const ran: string[] = []

  const step1Running: After = reload({ ...initial, on: { server: "s1", since: 1001 } })
  ran.push(`${step1Running.commit}:${step1Running.run.run}`)
  const after1 = reload(finishAfter(step1Running, "ok"))
  eq(
    after1,
    {
      commit: "c10",
      run: { run: "bun run phone" },
      at: 1000,
      state: "waits",
      pending: [{ commit: "c10", run: { run: "bun run check" }, at: 1000 }],
      quest: 4,
    },
    "first ok clears on, advances to second check, and keeps repair linkage until commit finishes",
  )

  const step2Running: After = reload({ ...after1, on: { server: "s2", since: 1002 } })
  ran.push(`${step2Running.commit}:${step2Running.run.run}`)
  const after2 = reload(finishAfter(step2Running, "ok"))
  eq(
    after2,
    {
      commit: "c10",
      run: { run: "bun run check" },
      at: 1000,
      state: "waits",
      quest: 4,
    },
    "second ok clears on and omits empty pending",
  )

  const step3Running: After = reload({ ...after2, on: { server: "s1", since: 1003 } })
  ran.push(`${step3Running.commit}:${step3Running.run.run}`)
  const after3 = reload(finishAfter(step3Running, "ok"))
  eq(
    after3,
    {
      commit: "c10",
      run: { run: "bun run check" },
      at: 1000,
      state: "ok",
    },
    "final ok ends ok and clears prior repair linkage",
  )
  eq(ran, ["c10:bun test", "c10:bun run phone", "c10:bun run check"], "each command ran exactly once in order")
}

// 4. Mixed outcomes within one commit: failure carries across siblings and ends bad even when later checks pass.
{
  const start = reload(
    afterLanding({}, "c20", [{ run: "bun test" }, { run: "bun run phone" }, { run: "bun run check" }], 2000)!,
  )
  const afterBad = reload(finishAfter({ ...start, on: { server: "s1", since: 2001 } }, "bad", 19))
  eq(
    afterBad,
    {
      commit: "c20",
      run: { run: "bun run phone" },
      at: 2000,
      state: "waits",
      pending: [{ commit: "c20", run: { run: "bun run check" }, at: 2000 }],
      failed: true,
      quest: 19,
    },
    "first failure sets failed: true, records repair quest, clears on, and continues to next sibling",
  )

  const afterMidOk = reload(finishAfter({ ...afterBad, on: { server: "s1", since: 2002 } }, "ok"))
  eq(
    afterMidOk,
    {
      commit: "c20",
      run: { run: "bun run check" },
      at: 2000,
      state: "waits",
      failed: true,
      quest: 19,
    },
    "middle ok keeps failed: true and repair quest across remaining siblings",
  )

  const afterLastOk = reload(finishAfter({ ...afterMidOk, on: { server: "s1", since: 2003 } }, "ok"))
  eq(
    afterLastOk,
    {
      commit: "c20",
      run: { run: "bun run check" },
      at: 2000,
      state: "bad",
      quest: 19,
    },
    "final ok still ends bad because an earlier sibling failed, keeping repair quest",
  )

  // First ok, last bad also ends bad with its repair quest.
  const start2 = reload(afterLanding({}, "c21", [{ run: "bun test" }, { run: "bun run phone" }], 2100)!)
  const mid = reload(finishAfter(start2, "ok"))
  eq(mid.failed, undefined, "passing first check does not set failed")
  const endBad = reload(finishAfter({ ...mid, on: { server: "s2", since: 2101 } }, "bad", 22))
  eq(
    endBad,
    { commit: "c21", run: { run: "bun run phone" }, at: 2100, state: "bad", quest: 22 },
    "failing last sibling ends bad with repair quest and no on",
  )
}

// 5. Overlapping deliveries: preserve running head + pending tail, keep per-commit dedup, reset failure at commit boundary.
{
  const c1Start = reload(
    afterLanding({}, "c30", [{ run: "bun test" }, { run: "bun run phone" }, { run: "bun run check" }], 3000)!,
  )
  const c1AfterFail = reload(finishAfter({ ...c1Start, on: { server: "s1", since: 3001 } }, "bad", 31))
  const c1Running: After = reload({ ...c1AfterFail, on: { server: "s2", since: 3002 } })
  const snapshotBefore = JSON.stringify(c1Running)

  // Commit c31 lands while c30's second check is still running and a third check is still pending.
  const combined = reload(
    afterLanding(
      { after: c1Running },
      "c31",
      [{ run: "bun run phone", before: true }, { run: "bun run check", minutes: 8 }],
      3100,
    )!,
  )
  eq(JSON.stringify(c1Running), snapshotBefore, "afterLanding does not mutate the existing After record")
  eq(
    combined,
    {
      commit: "c30",
      run: { run: "bun run phone" },
      at: 3000,
      state: "waits",
      pending: [
        { commit: "c30", run: { run: "bun run check" }, at: 3000 },
        { commit: "c31", run: { run: "bun run phone" }, at: 3100 },
        { commit: "c31", run: { run: "bun run check", minutes: 8 }, at: 3100 },
      ],
      failed: true,
      quest: 31,
      on: { server: "s2", since: 3002 },
    },
    "overlapping landing preserves unfinished head, pending tail, on, failed, quest, and queues new commit's checks",
  )

  // Re-landing the same commit c31 with duplicate + new check deduplicates only within c31.
  const withMoreOnC31 = reload(
    afterLanding({ after: combined }, "c31", [{ run: "bun run check" }, { run: "bun test" }], 3150)!,
  )
  eq(
    withMoreOnC31.pending,
    [
      { commit: "c30", run: { run: "bun run check" }, at: 3000 },
      { commit: "c31", run: { run: "bun run phone" }, at: 3100 },
      { commit: "c31", run: { run: "bun run check", minutes: 8 }, at: 3100 },
      { commit: "c31", run: { run: "bun test" }, at: 3150 },
    ],
    "same-commit additions deduplicate against pending checks of that commit without duplicating",
  )

  // Finishing c30's second check advances to c30's pending third check, keeping failed: true and clearing on.
  const atC30Last = reload(finishAfter(withMoreOnC31, "ok"))
  eq(
    atC30Last,
    {
      commit: "c30",
      run: { run: "bun run check" },
      at: 3000,
      state: "waits",
      pending: [
        { commit: "c31", run: { run: "bun run phone" }, at: 3100 },
        { commit: "c31", run: { run: "bun run check", minutes: 8 }, at: 3100 },
        { commit: "c31", run: { run: "bun test" }, at: 3150 },
      ],
      failed: true,
      quest: 31,
    },
    "advancing within c30 keeps failed: true and preserves queued c31 checks",
  )

  // Finishing c30's last check crosses the commit boundary to c31: resets failed, retains quest 31.
  const atC31First = reload(finishAfter({ ...atC30Last, on: { server: "s1", since: 3003 } }, "ok"))
  eq(
    atC31First,
    {
      commit: "c31",
      run: { run: "bun run phone" },
      at: 3100,
      state: "waits",
      pending: [
        { commit: "c31", run: { run: "bun run check", minutes: 8 }, at: 3100 },
        { commit: "c31", run: { run: "bun test" }, at: 3150 },
      ],
      quest: 31,
    },
    "crossing commit boundary resets aggregate failed while keeping open repair quest",
  )
  need(atC31First.failed === undefined && atC31First.on === undefined, "boundary clears failed and on")

  // All checks of c31 pass -> ends ok and clears repair quest 31.
  const atC31Second = reload(finishAfter(atC31First, "ok"))
  const atC31Third = reload(finishAfter(atC31Second, "ok"))
  const c31Done = reload(finishAfter(atC31Third, "ok"))
  eq(
    c31Done,
    { commit: "c31", run: { run: "bun test" }, at: 3150, state: "ok" },
    "passing every check of newer commit finishes ok after earlier commit failed",
  )

  // Overlapping delivery with no declared checks keeps unfinished work and appends single-check fallback for new commit.
  const active = reload(afterLanding({}, "c40", [{ run: "bun test" }, { run: "bun run phone" }], 4000)!)
  const fallbackOverlap = reload(afterLanding({ after: active }, "c41", [], 4100)!)
  eq(
    fallbackOverlap,
    {
      commit: "c40",
      run: { run: "bun test" },
      at: 4000,
      state: "waits",
      pending: [
        { commit: "c40", run: { run: "bun run phone" }, at: 4000 },
        { commit: "c41", run: { run: "bun test" }, at: 4100 },
      ],
    },
    "empty checks on overlapping commit preserve unfinished queue and append single-check fallback",
  )
}

// 6. Legacy single-item records require no migration and preserve single-check fallback.
{
  eq(afterLanding({}, "c50", []), undefined, "no known check and empty checks returns undefined")

  const legacyWaits: After = reload({ commit: "c50", run: { run: "bun run check" }, at: 5000, state: "waits" })
  eq(
    reload(finishAfter(legacyWaits, "ok")),
    { commit: "c50", run: { run: "bun run check" }, at: 5000, state: "ok" },
    "legacy waiting record completes ok without migration",
  )
  eq(
    reload(finishAfter({ ...legacyWaits, on: { server: "s1", since: 5001 } }, "bad", 55)),
    { commit: "c50", run: { run: "bun run check" }, at: 5000, state: "bad", quest: 55 },
    "legacy waiting record completes bad with repair quest and clears on",
  )

  const legacyBad: After = reload({ commit: "c50", run: { run: "bun run check" }, at: 5000, state: "bad", quest: 7 })
  eq(
    afterLanding({ after: legacyBad }, "c51", [], 5100),
    { commit: "c51", run: { run: "bun run check" }, at: 5100, state: "waits", quest: 7 },
    "legacy finished record falls back to single known check and keeps repair linkage",
  )

  const legacyOverlap = afterLanding({ after: legacyWaits }, "c51", [{ run: "bun test" }, { run: "bun run phone" }], 5100)!
  eq(
    legacyOverlap,
    {
      commit: "c50",
      run: { run: "bun run check" },
      at: 5000,
      state: "waits",
      pending: [
        { commit: "c51", run: { run: "bun test" }, at: 5100 },
        { commit: "c51", run: { run: "bun run phone" }, at: 5100 },
      ],
    },
    "legacy waiting record stays ahead of newly landed checks",
  )
}

console.log("After queue checks: passed.")
process.exit(0)
