/**
 * Deterministic concurrency test and before/after measurement for t3.start() wave scoping.
 * Uses only an isolated temporary ICHOR_HOME and fake byAgent.run boundary (no SSH, Git, T3, or paid calls).
 */
import assert from "node:assert/strict"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Project, Server } from "../../src/types.ts"

const MODEL = "opencode/cliproxy/opencode-go/deepseek-v4.1-flash"
const WAVE = 6
const home = mkdtempSync(join(tmpdir(), "ichor-wave-concurrency-"))
process.env.ICHOR_HOME = home
process.env.ICHOR_TEST = "1"
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE

try {
  const now = Date.now()
  writeFileSync(join(home, "models.json"), JSON.stringify({
    v: 1,
    servers: [{
      id: "w1", at: now, ok: true, more: 0,
      providers: [{
        id: "opencode", driver: "opencode", canRun: true, more: 0,
        models: [{ id: "cliproxy/opencode-go/deepseek-v4.1-flash", key: MODEL, name: "Flash", maker: "DeepSeek", levels: [], favorite: false }],
      }],
    }],
  }))

  await import("../../src/quests.ts")
  const { byAgent, crowd } = await import("../../src/servers.ts")
  const { save, show } = await import("../../src/store.ts")
  const { SendCancelled, start } = await import("../../src/t3.ts")

  const server: Server = save("server", {
    id: "w1", ssh: "w1.invalid", on: true,
    load: { at: now, online: true, cores: 16, load1: 0, freeGb: 20, totalGb: 32, diskGb: 200 },
  })
  const makeProject = (id: string): Project => show("project", {
    id, name: id, url: `https://example.invalid/${id}.git`, branch: "main",
    rule: "only", servers: [server.id], push: "ask",
    models: { god: MODEL, leader: MODEL, party: MODEL, judge: MODEL, helper: MODEL },
  })
  const repoA = makeProject("repo-a")
  const repoB = makeProject("repo-b")
  const repoBurst = makeProject("repo-burst")

  // Helper: wait briefly for async dispatches to settle into awaits.
  const flush = async (ms = 40) => { await Bun.sleep(ms) }

  // --- Scenarios A/B/C: 6 slow unrelated repo-a dispatches + 6 ready repo-b Flash tasks ---
  async function runSlowBlockerScenario(stage: "beforeLookup" | "beforeSubmit" | "ready") {
    let gate = Promise.withResolvers<void>()
    let repoBStarted = 0
    let repoBFinished = 0
    let repoAEntered = 0
    const threads = new Map<string, { projectId: string; threadId: string; title: string; branch: string; link: string; status: string; updatedAt: string }>()
    let seq = 0

    byAgent.run = async (_s, script, env) => {
      if (script.includes("git clone")) {
        if (stage === "ready" && env.ID === repoA.id) {
          repoAEntered++
          await gate.promise
        }
        return { ok: true, out: "", err: "" }
      }
      if (script.includes("thread list")) {
        const rows = [...threads.values()].filter(t => t.projectId === env.ID)
        return { ok: true, out: JSON.stringify(rows), err: "" }
      }
      if (script.includes("thread show")) {
        const found = env.ID ? threads.get(env.ID) : undefined
        return found ? { ok: true, out: JSON.stringify({ thread: found }), err: "" } : { ok: false, out: "", err: "not found" }
      }
      if (script.includes("thread start")) {
        const id = `thr-${stage}-${++seq}`
        if (env.BRANCH?.startsWith("b-")) repoBStarted++
        threads.set(id, {
          projectId: env.BRANCH?.startsWith("b-") ? repoB.id : repoA.id,
          threadId: id, title: env.TITLE ?? "", branch: env.BRANCH ?? "",
          link: `t3://${id}`, status: "running", updatedAt: new Date().toISOString(),
        })
        return { ok: true, out: JSON.stringify({ threadId: id }), err: "" }
      }
      return { ok: false, out: "", err: `unexpected: ${script.slice(0, 80)}` }
    }

    const slowA = Array.from({ length: WAVE }, (_, i) =>
      start(server, repoA, {
        title: `[Q1][T${i + 1}][BUILDER] Slow ${stage} ${i}`,
        branch: `a-${stage}-${i}`,
        base: "origin/main",
        message: "slow",
        model: MODEL,
        ...(stage === "beforeLookup" && { beforeLookup: async () => { repoAEntered++; await gate.promise } }),
        ...(stage === "beforeSubmit" && { beforeSubmit: async () => { repoAEntered++; await gate.promise } }),
        ...(stage === "ready" && { beforeSubmit: async () => {} }),
      }),
    )

    // Ensure all 6 repo-a tasks are parked at the slow stage before launching repo-b.
    await flush(30)
    const fastB = Array.from({ length: WAVE }, (_, i) =>
      start(server, repoB, {
        title: `[Q2][T${i + 1}][BUILDER] Flash ${stage} ${i}`,
        branch: `b-${stage}-${i}`,
        base: "origin/main",
        message: "fast",
        model: MODEL,
        beforeSubmit: async () => {},
      }).then(r => { repoBFinished++; return r }),
    )

    await flush(60)
    const bStartedWhileABlocked = repoBStarted
    const bFinishedWhileABlocked = repoBFinished
    const aEnteredAtCheck = repoAEntered
    gate.resolve()
    await Promise.all([...slowA, ...fastB])
    const leaked = crowd(server.id).agents
    console.log(
      `SCENARIO slow_${stage} a_held=${aEnteredAtCheck} b_started_while_a_held=${bStartedWhileABlocked}/${WAVE} `
      + `b_finished_while_a_held=${bFinishedWhileABlocked}/${WAVE} leaked_reservations=${leaked}`,
    )
    return { aEnteredAtCheck, bStartedWhileABlocked, bFinishedWhileABlocked, leaked }
  }

  // --- Scenario D: 12 ready Flash tasks on the same repo (refreshBatch coalescing + WAVE=6 launch cap) ---
  async function runSameRepoBurst(count = 12, readyMs = 30, startMs = 40) {
    let readyCalls = 0
    let activeStarts = 0
    let peakActiveStarts = 0
    let totalStarts = 0
    const threads = new Map<string, { projectId: string; threadId: string; title: string; branch: string; link: string; status: string; updatedAt: string }>()
    const startedBranches = new Set<string>()
    let seq = 0

    byAgent.run = async (_s, script, env) => {
      if (script.includes("git clone")) {
        readyCalls++
        await Bun.sleep(readyMs)
        return { ok: true, out: "", err: "" }
      }
      if (script.includes("thread list")) {
        return { ok: true, out: JSON.stringify([...threads.values()]), err: "" }
      }
      if (script.includes("thread show")) {
        const found = env.ID ? threads.get(env.ID) : undefined
        return found ? { ok: true, out: JSON.stringify({ thread: found }), err: "" } : { ok: false, out: "", err: "not found" }
      }
      if (script.includes("thread start")) {
        activeStarts++
        totalStarts++
        if (activeStarts > peakActiveStarts) peakActiveStarts = activeStarts
        try {
          await Bun.sleep(startMs)
          const id = `thr-burst-${++seq}`
          startedBranches.add(env.BRANCH ?? "")
          threads.set(id, {
            projectId: repoBurst.id,
            threadId: id, title: env.TITLE ?? "", branch: env.BRANCH ?? "",
            link: `t3://${id}`, status: "running", updatedAt: new Date().toISOString(),
          })
          return { ok: true, out: JSON.stringify({ threadId: id }), err: "" }
        } finally {
          activeStarts--
        }
      }
      return { ok: false, out: "", err: `unexpected: ${script.slice(0, 80)}` }
    }

    const t0 = performance.now()
    const results = await Promise.all(
      Array.from({ length: count }, (_, i) =>
        start(server, repoBurst, {
          title: `[Q3][T${i + 1}][BUILDER] Burst ${i}`,
          branch: `burst-${i}`,
          base: "origin/main",
          message: "burst",
          model: MODEL,
          beforeSubmit: async () => {},
        }),
      ),
    )
    const elapsedMs = Math.round(performance.now() - t0)
    const leaked = crowd(server.id).agents
    console.log(
      `SCENARIO same_repo_burst count=${count} ready_calls=${readyCalls} total_starts=${totalStarts} `
      + `unique_branches=${startedBranches.size} peak_active_starts=${peakActiveStarts} elapsed_ms=${elapsedMs} leaked_reservations=${leaked}`,
    )
    return { readyCalls, totalStarts, uniqueBranches: startedBranches.size, peakActiveStarts, elapsedMs, leaked, results }
  }

  // --- Scenario E: Guard flips false while queued behind 6 active threads.start RPCs ---
  async function runQueuedGuardCancel() {
    const gate = Promise.withResolvers<void>()
    let launchedCancelled = false
    let activeStarts = 0
    const threads = new Map<string, { projectId: string; threadId: string; title: string; branch: string; link: string; status: string; updatedAt: string }>()
    let seq = 0

    byAgent.run = async (_s, script, env) => {
      if (script.includes("git clone")) return { ok: true, out: "", err: "" }
      if (script.includes("thread list")) return { ok: true, out: JSON.stringify([...threads.values()]), err: "" }
      if (script.includes("thread show")) {
        const found = env.ID ? threads.get(env.ID) : undefined
        return found ? { ok: true, out: JSON.stringify({ thread: found }), err: "" } : { ok: false, out: "", err: "not found" }
      }
      if (script.includes("thread start")) {
        if (env.BRANCH === "cancel-me") launchedCancelled = true
        activeStarts++
        try {
          if (env.BRANCH !== "cancel-me") await gate.promise
          const id = `thr-guard-${++seq}`
          threads.set(id, {
            projectId: repoB.id, threadId: id, title: env.TITLE ?? "", branch: env.BRANCH ?? "",
            link: `t3://${id}`, status: "running", updatedAt: new Date().toISOString(),
          })
          return { ok: true, out: JSON.stringify({ threadId: id }), err: "" }
        } finally {
          activeStarts--
        }
      }
      return { ok: false, out: "", err: `unexpected: ${script.slice(0, 80)}` }
    }

    const holders = Array.from({ length: WAVE }, (_, i) =>
      start(server, repoB, {
        title: `[Q4][T${i + 1}][BUILDER] Holder ${i}`,
        branch: `hold-${i}`, base: "origin/main", message: "hold", model: MODEL,
        beforeSubmit: async () => {},
      }),
    )
    await flush(30)
    assert.equal(activeStarts, WAVE, "holders should occupy all 6 launch wave slots")

    let allowed = true
    const queued = start(server, repoB, {
      title: "[Q4][T99][BUILDER] Cancelled while queued",
      branch: "cancel-me", base: "origin/main", message: "cancel", model: MODEL,
      guard: () => allowed,
      beforeSubmit: async () => {},
    })
    await flush(30)
    allowed = false
    gate.resolve()
    const outcome = await queued.then(() => "launched", err => err instanceof SendCancelled ? "cancelled" : String(err))
    await Promise.all(holders)
    const leaked = crowd(server.id).agents
    console.log(`SCENARIO queued_guard_cancel outcome=${outcome} launched_cancelled=${launchedCancelled} leaked_reservations=${leaked}`)
    return { outcome, launchedCancelled, leaked }
  }

  // Run all measurements first so baseline runs print complete before-numbers.
  const slowLookup = await runSlowBlockerScenario("beforeLookup")
  const slowSubmit = await runSlowBlockerScenario("beforeSubmit")
  const slowReady = await runSlowBlockerScenario("ready")
  const burst = await runSameRepoBurst(12, 30, 40)
  const guardCancel = await runQueuedGuardCancel()

  // Assertions (red on unmodified code, green after scoping wave() to launch submission).
  assert.equal(slowLookup.bFinishedWhileABlocked, WAVE, "slow beforeLookup on repo-a must not block ready Flash tasks on repo-b")
  assert.equal(slowSubmit.bFinishedWhileABlocked, WAVE, "slow beforeSubmit on repo-a must not block ready Flash tasks on repo-b")
  assert.equal(slowReady.bFinishedWhileABlocked, WAVE, "slow ready() on repo-a must not block ready Flash tasks on repo-b")
  assert.equal(slowLookup.leaked, 0)
  assert.equal(slowSubmit.leaked, 0)
  assert.equal(slowReady.leaked, 0)

  assert.equal(burst.readyCalls, 1, `expected 1 coalesced ready() refresh for 12 simultaneous same-repo starts, got ${burst.readyCalls}`)
  assert.equal(burst.totalStarts, 12)
  assert.equal(burst.uniqueBranches, 12)
  assert.ok(burst.peakActiveStarts <= WAVE, `launch wave cap violated: ${burst.peakActiveStarts} > ${WAVE}`)
  assert.equal(burst.leaked, 0)

  assert.equal(guardCancel.outcome, "cancelled")
  assert.equal(guardCancel.launchedCancelled, false)
  assert.equal(guardCancel.leaked, 0)

  console.log("PASS wave-launch-concurrency")
} finally {
  byAgentCleanup: {
    const { byAgent } = await import("../../src/servers.ts")
    byAgent.run = undefined
  }
  rmSync(home, { recursive: true, force: true })
}
