/**
 * Deterministic assertions for the pure thread cleanup history projection and
 * scheduleStatus consistency (`src/web/schedule-status.ts`, `src/web/schedules.tsx`).
 */
import assert from "node:assert/strict"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { resolve } from "node:path"
import type { Project, Routine, Schedule } from "../../src/types.ts"
import type { ThreadRoutine } from "../../src/web/schedule-status.ts"

const { scheduleStatus, projectThreadHistory } = await import("../../src/web/schedule-status.ts")

const REPO = resolve(import.meta.dir, "../..")
const base = Date.UTC(2026, 11, 27, 17, 0)
const min = (m: number) => base + m * 60_000

const activeSchedule = (overrides: Partial<Schedule> = {}): Schedule => ({
  id: "threads",
  on: true,
  tz: "UTC",
  from: base - 86_400_000,
  when: { days: [0, 1, 2, 3, 4, 5, 6], every: 30 },
  ...overrides,
})

function run(id: string, overrides: Partial<ThreadRoutine> = {}): ThreadRoutine {
  return { id, project: "", kind: "threads", state: "interrupted", at: base, ...overrides }
}

// 1. Active recovery even at restartAttempt === 0 (via resumes or threadProgress.root).
{
  const schedule = activeSchedule()
  const prev = run("prev-0", { at: min(0), ended: min(1), pausedForDeploy: true, retryAt: min(5), restartAttempt: 0 })
  const active = run("rec-0", {
    at: min(5),
    state: "running",
    restartAttempt: 0,
    resumes: "prev-0",
    threadProgress: { root: "prev-0", completed: ["t-1"] },
  })
  // Exercise the original schedule API before using the new history projection.
  const st = scheduleStatus("threads", schedule, [prev, active], [])
  assert.equal(st.running, true)
  assert.equal(st.failed, false, "An active cleanup resuming after an update must not show as failed")
  assert.equal(st.recovering, true)

  const proj = projectThreadHistory([prev, active], schedule, [])
  assert.equal(proj.byId.get("prev-0")?.status, "superseded")
  assert.equal(proj.byId.get("prev-0")?.supersededBy, "rec-0")
  assert.equal(proj.byId.get("prev-0")?.retryAt, undefined)
  assert.equal(proj.byId.get("rec-0")?.status, "recovering")
  assert.equal(proj.summary.recovering, 1)
  assert.equal(proj.summary.superseded, 1)
}

// 2. Update pause awaiting retry (including deploy pause past normal retryLimit).
{
  const schedule = activeSchedule({ last: min(10) })
  const r0 = run("upd-0", {
    at: min(10),
    ended: min(11),
    pausedForDeploy: true,
    retryAt: min(15),
    restartAttempt: 0,
    why: "Paused for an Ichor update.",
  })
  const proj = projectThreadHistory([r0], schedule, [])
  assert.equal(proj.byId.get("upd-0")?.status, "paused_for_update")
  assert.equal(proj.byId.get("upd-0")?.retryAt, min(15))
  assert.equal(proj.summary.pausedForUpdate, 1)

  const st = scheduleStatus("threads", schedule, [r0], [])
  assert.equal(st.failed, false)
  assert.equal(st.retryAt, min(15))
  assert.equal(st.retryReason, "Paused for an Ichor update.")

  const r3Deploy = run("upd-3", {
    at: min(20),
    ended: min(21),
    pausedForDeploy: true,
    retryAt: min(25),
    restartAttempt: 3,
  })
  const proj3 = projectThreadHistory([r3Deploy], schedule, [])
  assert.equal(proj3.byId.get("upd-3")?.status, "paused_for_update")
  assert.equal(proj3.byId.get("upd-3")?.retryAt, min(25))
}

// 3. Confirmed recovered interruption via exact `resumes` chain (multi-hop, even if final is manual).
{
  const schedule = activeSchedule()
  const r1 = run("hop-1", { at: min(0), ended: min(1), slot: min(0), pausedForDeploy: true })
  const r2 = run("hop-2", { at: min(5), ended: min(6), slot: min(0), resumes: "hop-1", pausedForDeploy: true })
  const r3 = run("hop-3", { at: min(10), ended: min(12), manual: true, state: "done", resumes: "hop-2", changes: ["Done."] })
  const proj = projectThreadHistory([r3, r1, r2], schedule, [])
  assert.equal(proj.byId.get("hop-1")?.status, "recovered")
  assert.equal(proj.byId.get("hop-1")?.recoveredBy, "hop-3")
  assert.equal(proj.byId.get("hop-2")?.status, "recovered")
  assert.equal(proj.byId.get("hop-2")?.recoveredBy, "hop-3")
  assert.equal(proj.byId.get("hop-3")?.status, "done")
  assert.equal(proj.summary.recovered, 2)
}

// 4. Confirmed recovered interruption via `threadProgress.root` when root record is missing.
{
  const schedule = activeSchedule()
  const a = run("root-a", { at: min(0), ended: min(1), threadProgress: { root: "pruned-root", completed: [] } })
  const b = run("root-b", { at: min(10), ended: min(12), state: "done", threadProgress: { root: "pruned-root", completed: ["t-1"] } })
  const proj = projectThreadHistory([a, b], schedule, [])
  assert.equal(proj.byId.get("root-a")?.status, "recovered")
  assert.equal(proj.byId.get("root-a")?.rootId, "pruned-root")
  assert.equal(proj.byId.get("root-a")?.recoveredBy, "root-b")
}

// 5. Conservative legacy matching: NEVER infer recovery from unrelated slot, manual run, missing slot or earlier done.
{
  const schedule = activeSchedule()
  const slotA = run("slot-a", { at: min(0), ended: min(1), slot: min(0), retryAt: min(5), pausedForDeploy: true })
  const unrelatedSlotB = run("slot-b", { at: min(30), ended: min(32), slot: min(30), state: "done" })
  const unrelatedManual = run("manual-ok", { at: min(40), ended: min(42), manual: true, state: "done" })
  const noSlotA = run("noslot-a", { at: min(50), ended: min(51), retryAt: min(55) })
  const noSlotB = run("noslot-b", { at: min(60), ended: min(62), state: "done" })
  const earlierDone = run("done-first", { at: min(90), ended: min(91), slot: min(90), state: "done" })
  const laterCut = run("cut-after", { at: min(95), ended: min(96), slot: min(90), retryAt: min(100) })

  assert.equal(projectThreadHistory([slotA], schedule, []).byId.get("slot-a")?.status, "paused_for_update")
  assert.equal(projectThreadHistory([noSlotA], schedule, []).byId.get("noslot-a")?.status, "waiting")
  const proj = projectThreadHistory([slotA, unrelatedSlotB, unrelatedManual, noSlotA, noSlotB, earlierDone, laterCut], schedule, [])
  // A later success cancels the wait without proving this slot recovered.
  for (const id of ["slot-a", "noslot-a"]) {
    assert.equal(proj.byId.get(id)?.status, "unresolved")
    assert.equal(proj.byId.get(id)?.retryAt, undefined)
  }
  assert.equal(proj.byId.get("cut-after")?.status, "waiting")
  assert.equal(proj.summary.recovered, 0)
}

// 6. Legacy matching within identical explicit slot + manual identity works, and NEVER hides a genuine failure.
{
  const schedule = activeSchedule()
  const cut = run("leg-cut", { at: min(0), ended: min(1), slot: min(0), pausedForDeploy: true })
  const fail = run("leg-fail", { at: min(5), ended: min(6), slot: min(0), state: "failed", restartAttempt: 1, why: "Could not reach gamma." })
  const ok = run("leg-ok", { at: min(15), ended: min(17), slot: min(0), state: "done" })
  const proj = projectThreadHistory([cut, fail, ok], schedule, [])
  assert.equal(proj.byId.get("leg-cut")?.status, "recovered")
  assert.equal(proj.byId.get("leg-fail")?.status, "failed")
  assert.equal(proj.byId.get("leg-fail")?.retryAt, undefined)
  assert.match(proj.byId.get("leg-fail")?.note ?? "", /later run in this slot succeeded/i)
}

// 7. Unresolved interruption vs exhausted failure vs queued retry.
{
  const schedule = activeSchedule({ last: min(12), slot: min(10), next: min(40) })
  const unresolved = run("unres", { at: min(0), ended: min(1), restartAttempt: 3, slot: min(0) })
  const projU = projectThreadHistory([unresolved], schedule, [])
  assert.equal(projU.byId.get("unres")?.status, "unresolved")
  assert.equal(projU.byId.get("unres")?.retryAt, undefined)

  const queued = run("q-fail", { manual: false, at: min(10), ended: min(11), restartAttempt: 1, slot: min(10), state: "failed", why: "SSH down." })
  const projQ = projectThreadHistory([queued], schedule, [])
  assert.equal(projQ.byId.get("q-fail")?.status, "failed")
  assert.equal(projQ.byId.get("q-fail")?.retryAt, min(16))
  const stQ = scheduleStatus("threads", schedule, [queued], [])
  assert.equal(stQ.failed, false)
  assert.equal(stQ.retryAt, min(16))

  // The scheduler uses the slot owner, not the summary timestamp, to decide.
  const home = mkdtempSync("/tmp/ichor-thread-status-")
  process.env.ICHOR_HOME = home
  delete process.env.TS_KEY
  delete process.env.TS_KEY_FILE
  try {
    const { save } = await import("../../src/store.ts")
    const { recoveries } = await import("../../src/schedule-recovery.ts")
    save("schedule", schedule)
    save("routine", queued)
    assert.deepEqual(recoveries().map(j => [j.source.id, j.due]), [[queued.id, stQ.retryAt]])

    const newer = run("new-slot", { manual: false, slot: min(40), at: min(40), ended: min(41), state: "failed", restartAttempt: 3 })
    save("routine", newer)
    assert.deepEqual(recoveries(), [])
    const superseded = scheduleStatus("threads", schedule, [queued, newer], [])
    assert.equal(superseded.threadHistory?.byId.get(queued.id)?.retryAt, undefined)
    assert.equal(superseded.threadHistory?.byId.get(queued.id)?.status, "failed")
    assert.equal(superseded.retryAt, undefined)
    assert.equal(superseded.failed, true)
  } finally {
    rmSync(home, { recursive: true, force: true })
  }

  const secondFail = run("q-fail-2", { at: min(16), ended: min(17), restartAttempt: 2, slot: min(10), state: "failed", why: "Still down." })
  const stExhausted = scheduleStatus("threads", activeSchedule({ last: min(16) }), [queued, secondFail], [])
  assert.equal(stExhausted.failed, true)
  assert.equal(stExhausted.retryAt, undefined)
}

// 8. December 27 burst: 36 interrupted, 3 done, 1 active recovery at restartAttempt 0. Raw input untouched.
{
  const schedule = activeSchedule({ last: min(375) })
  const raw: ThreadRoutine[] = []
  for (let i = 0; i < 36; i++) {
    const group = Math.floor(i / 12)
    raw.push(run(`dec-int-${i}`, {
      at: min(i * 10),
      ended: min(i * 10 + 2),
      slot: min(group * 120),
      restartAttempt: i % 3,
      pausedForDeploy: true,
      why: "Paused for an Ichor update.",
      ...(i > 0 && i % 12 !== 0 ? { resumes: `dec-int-${i - 1}` } : {}),
    }))
  }
  // Recover first two groups of 12 (24 interruptions recovered).
  raw.push(run("dec-done-0", { at: min(115), ended: min(119), slot: min(0), state: "done", resumes: "dec-int-11" }))
  raw.push(run("dec-done-1", { at: min(235), ended: min(239), slot: min(120), state: "done", resumes: "dec-int-23" }))
  // Unrelated manual completion.
  raw.push(run("dec-done-2", { at: min(365), ended: min(366), manual: true, state: "done" }))
  // Active recovery for third group at restartAttempt 0.
  raw.push(run("dec-active", { at: min(375), state: "running", slot: min(240), restartAttempt: 0, resumes: "dec-int-35" }))

  const snapshot = JSON.stringify(raw)
  const proj = projectThreadHistory(raw, schedule, [])
  assert.equal(JSON.stringify(raw), snapshot, "Projection must never mutate raw history")
  assert.equal(proj.summary.total, 40)
  assert.equal(proj.ordered.length, 40)
  assert.equal(proj.summary.recovered, 24)
  assert.equal(proj.summary.superseded, 12)
  assert.equal(proj.summary.recovering, 1)
  assert.equal(proj.summary.done, 3)

  const st = scheduleStatus("threads", schedule, raw, [])
  assert.equal(st.running, true)
  assert.equal(st.recovering, true)
  assert.equal(st.failed, false)
  assert.equal(st.threadHistory?.ordered.length, 40)
}

// 9. Cycle safety & paused/manual consistency.
{
  const schedule = activeSchedule({ on: false })
  const a = run("cyc-a", { at: min(0), resumes: "cyc-b" })
  const b = run("cyc-b", { at: min(1), resumes: "cyc-a" })
  const proj = projectThreadHistory([a, b], schedule, [])
  assert.equal(proj.byId.size, 2)
  assert.equal(proj.byId.get("cyc-b")?.status, "unresolved")

  const manualFail = run("man-fail", { at: min(10), ended: min(11), manual: true, state: "failed", why: "Boom." })
  const stManual = scheduleStatus("threads", schedule, [a, manualFail], [])
  assert.equal(stManual.failed, true)
  assert.equal(stManual.summary, "Failed: Boom.")
}

// 10. Non-threads schedules stay unchanged.
{
  const projects: Project[] = [{
    id: "ichor", name: "Ichor", url: "https://example.invalid/i.git", branch: "main", rule: "any", servers: [], push: "ask",
    models: { god: "a/b:low", leader: "a/b:low", party: "a/b:low", judge: "a/b:low", helper: "a/b:low" },
  }]
  const memSched = activeSchedule({ id: "memory", last: min(1) })
  const rMem: Routine = { id: "m1", project: "ichor", kind: "tidy", state: "failed", at: min(2), ended: min(3), why: "Timeout." }
  const stMem = scheduleStatus("memory", memSched, [rMem], projects)
  assert.equal(stMem.threadHistory, undefined)
  assert.equal(stMem.failed, true)
  assert.equal(stMem.workspaceFailures.length, 1)
}

// 11. Schedules page removes fixed 10-row cutoff and shows pendingThread uncertainty.
{
  const src = readFileSync(resolve(REPO, "src/web/schedules.tsx"), "utf8")
  assert.equal(src.includes("runs.slice(0, 10)"), false, "Fixed 10-row cutoff must be replaced with progressive disclosure")
  assert.equal(src.includes("orderedRuns.length > THREAD_PAGE_INITIAL"), true, "Expected progressive disclosure toggle")
  assert.equal(src.includes("pendingThread"), true, "Expected pendingThread uncertainty rendering")
}

console.log("PASS thread-status: projection, recovery matching, zero-attempt active recovery, December pattern, cycle safety, paused/manual, and disclosure checks.")
