/**
 * Before/after regression fixture for concurrent full TypeScript compiler admission.
 * Recreates the Dec 28 a37-226949 worker profile (4 cores, 8 GB RAM, load1 2.4, freeGb 5/4/3)
 * using only APIs present on the original revision, mocked byAgent.run replies and isolated state.
 * Never contacts live workers, rents capacity, runs real compilers or overrides scheduler timing.
 */
import assert from "node:assert/strict"
import { createHash } from "node:crypto"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Load, Proof, Server } from "../../src/types.ts"

const home = mkdtempSync(join(tmpdir(), "ichor-compiler-capacity-"))
Object.assign(process.env, { ICHOR_HOME: home, ICHOR_REPO: home, ICHOR_TEST: "1" })
delete process.env.TS_KEY
delete process.env.TS_KEY_FILE

const COLD_PEAK_GB = 2_853_988 / 1024 ** 2
const REPEATS_PER_PROFILE = 3
const INCIDENT_PROFILES = [5, 4, 3] as const

const hex40 = (seed: string) => createHash("sha1").update(seed).digest("hex")

function median(values: readonly number[]): number {
  if (!values.length) return 0
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 === 1 ? sorted[mid]! : Math.round((sorted[mid - 1]! + sorted[mid]!) / 2)
}

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error(`Timed out after ${ms}ms waiting for ${label}`)), ms)
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

async function waitUntil(pred: () => boolean, ms: number, stepMs = 5): Promise<boolean> {
  const deadline = Date.now() + ms
  while (Date.now() < deadline) {
    if (pred()) return true
    await Bun.sleep(stepMs)
  }
  return pred()
}

function makeLoad(freeGb: number, totalGb = 8, cores = 4, load1 = 2.4, at = Date.now(), diskGb = 32): Load {
  return { at, online: true, cores, load1, freeGb, totalGb, diskGb }
}

const activeReleasers = new Set<() => void>()
function releaseAllHeld() {
  for (const fn of [...activeReleasers]) {
    try { fn() } catch {}
    activeReleasers.delete(fn)
  }
}

let restoreAgentRun: (() => void) | undefined

try {
  const { prove, perServer } = await import("../../src/proving.ts")
  const { queued } = await import("../../src/shop.ts")
  const { runIchorTypecheck, validIchorTypecheck } = await import("../../src/ichor-typecheck.ts")
  const { save, show, remove } = await import("../../src/store.ts")
  const { byAgent, crowd, reserve } = await import("../../src/servers.ts")
  const { AGENT_GB, memoryHeadroom } = await import("../../src/agent-memory.ts")

  const prevRun = byAgent.run
  restoreAgentRun = () => { byAgent.run = prevRun }

  const p = save("project", {
    id: "ichor-cap-test",
    name: "Ichor",
    url: home,
    branch: "main",
    rule: "only",
    servers: ["a37-226949"],
    push: "ask",
    models: { god: "", leader: "", party: "", judge: "", helper: "" },
  })

  const makeRental = (id: string, load: Load): Server => show("server", {
    id,
    on: true,
    ssh: null,
    load,
    rented: {
      instance: `inst-${id}`,
      state: "awake",
      made: Date.now() - 60_000,
      project: p.id,
      shop: true,
    },
    agent: { joined: Date.now() - 60_000, connected: true },
  })

  const setLoad = (worker: Server, load: Load): Server => show("server", { ...worker, load })

  const replyPrep = (commit: string, tree: string) => ({
    ok: true,
    out: `@commit-sha ${commit}\n@commit-tree ${tree}\n@prep-ok\n`,
    err: "",
  })

  const replyCompilerOk = (env: Record<string, string>, ms: number) => ({
    ok: true,
    err: "",
    out: `@prepared ${env.KEY}\n@executed ${env.KEY}\n@prov 3\n@commit ${env.CHECKOUT}\n@tree ${env.EXPECTED_TREE}\n@code 0\n@late 0\n@ms ${ms}\n@size 0\n@all \n@proof-done\n`,
  })

  const replyOrdinaryOk = (env: Record<string, string>, tree: string, ms: number) => ({
    ok: true,
    err: "",
    out: `@prov 3\n@commit ${env.CHECKOUT}\n@tree ${tree}\n@code 0\n@late 0\n@ms ${ms}\n@size 0\n@all \n@proof-done\n`,
  })

  const worker = makeRental("a37-226949", makeLoad(5, 8, 4, 2.4))
  const baseSlots = perServer(worker.id)
  assert.ok(baseSlots >= 3 && baseSlots <= 6, `a37-226949 (4-core 8 GB rental) base slots must be in [3, 6], got ${baseSlots}`)

  type TrialMetrics = {
    freeGb: number
    repeat: number
    headroomGb: number
    reserveGb: number
    prepStarts: number
    execStarts: number
    peakUnderPressure: number
    peakOverall: number
    peakQueue: number
    modeledDemandGb: number
    reserveBreachGb: number
    fifoMatch: boolean
    validReceipts: number
    elapsedMs: number
    simCompletionsPer100ms: number
    recoveredFromZero: boolean
  }

  async function runIncidentTrial(freeGb: number, repeat: number): Promise<TrialMetrics> {
    const load = makeLoad(freeGb, 8, 4, 2.4)
    const current = setLoad(worker, load)
    const reserveGb = Math.min(4, load.totalGb * 0.2)
    const headroomGb = memoryHeadroom(load)

    const candidates = Array.from({ length: 6 }, (_, i) => ({
      index: i,
      commit: hex40(`incident-f${freeGb}-r${repeat}-c${i}`),
      tree: hex40(`incident-f${freeGb}-r${repeat}-t${i}`),
    }))
    const treeByCommit = new Map(candidates.map(c => [c.commit, c.tree]))
    const indexByCommit = new Map(candidates.map(c => [c.commit, c.index]))

    let prepStarts = 0
    let execStarts = 0
    let active = 0
    let peak = 0
    let peakQueue = 0
    const prepOrder: number[] = []
    const startOrder: number[] = []
    const held: { index: number; gate: ReturnType<typeof Promise.withResolvers<void>> }[] = []

    const releaseAll = () => {
      while (held.length > 0) held.shift()!.gate.resolve()
    }
    activeReleasers.add(releaseAll)

    byAgent.run = async (_, _script, env) => {
      if (env.COMMIT) {
        prepStarts++
        const idx = indexByCommit.get(env.COMMIT) ?? -1
        prepOrder.push(idx)
        return replyPrep(env.COMMIT, treeByCommit.get(env.COMMIT) ?? hex40("fallback"))
      }
      assert.ok(env.COVERAGE, "incident trial expects only compiler executions")
      execStarts++
      active++
      peak = Math.max(peak, active)
      peakQueue = Math.max(peakQueue, queued.get(current.id) ?? 0)
      const idx = indexByCommit.get(env.CHECKOUT ?? "") ?? -1
      startOrder.push(idx)
      const gate = Promise.withResolvers<void>()
      held.push({ index: idx, gate })
      try {
        await gate.promise
        await Bun.sleep(20)
      } finally {
        active--
      }
      return replyCompilerOk(env, 20)
    }

    const t0 = performance.now()
    const calls = candidates.map(c => runIchorTypecheck(p, current, c.commit, c.tree))
    try {
      await waitUntil(() => prepStarts === 6, 3_000)
      await waitUntil(() => active === 6, 80)
      const peakUnderPressure = peak
      peakQueue = Math.max(peakQueue, queued.get(current.id) ?? 0)

      let recoveredFromZero = false
      if (execStarts === 0) {
        recoveredFromZero = true
        setLoad(current, makeLoad(5, 8, 4, 2.4))
      }

      let released = 0
      while (released < 6) {
        const ready = await waitUntil(() => held.length > 0, 4_000)
        assert.ok(ready, `expected queued compiler execution ${released + 1}/6 to start for freeGb=${freeGb}`)
        peakQueue = Math.max(peakQueue, queued.get(current.id) ?? 0)
        const batch = held.splice(0, held.length)
        for (const item of batch) {
          item.gate.resolve()
          released++
        }
        await Bun.sleep(30)
      }

      const results = await withTimeout(Promise.all(calls), 10_000, `incident trial freeGb=${freeGb} repeat=${repeat}`)
      const elapsedMs = Math.max(1, Math.round(performance.now() - t0))
      const validReceipts = results.filter((res, i): res is Proof =>
        "now" in res && validIchorTypecheck([res], candidates[i]!.commit, candidates[i]!.tree),
      ).length
      const modeledDemandGb = Number((peakUnderPressure * COLD_PEAK_GB).toFixed(2))
      const reserveBreachGb = Number(Math.max(0, modeledDemandGb - headroomGb).toFixed(2))
      const fifoMatch = startOrder.length === 6 && startOrder.every((idx, pos) => idx === prepOrder[pos])
      const simCompletionsPer100ms = Number(((validReceipts / elapsedMs) * 100).toFixed(2))

      const metrics = {
        freeGb,
        repeat,
        headroomGb: Number(headroomGb.toFixed(2)),
        reserveGb: Number(reserveGb.toFixed(2)),
        prepStarts,
        execStarts,
        peakUnderPressure,
        peakOverall: peak,
        peakQueue,
        modeledDemandGb,
        reserveBreachGb,
        fifoMatch,
        validReceipts,
        elapsedMs,
        simCompletionsPer100ms,
        recoveredFromZero,
      }
      console.log("Incident trial", JSON.stringify({ ...metrics, prepOrder, startOrder }))
      return metrics
    } finally {
      releaseAll()
      activeReleasers.delete(releaseAll)
    }
  }

  // 1. Run all three Dec 28 profiles (5, 4, 3 GB) x 3 repeats BEFORE asserting capacity failures
  // so the before-revision run prints all three old peaks of 6 before failing.
  const incidentResults = new Map<number, TrialMetrics[]>()
  for (const freeGb of INCIDENT_PROFILES) {
    const runs: TrialMetrics[] = []
    for (let r = 1; r <= REPEATS_PER_PROFILE; r++) {
      runs.push(await runIncidentTrial(freeGb, r))
    }
    incidentResults.set(freeGb, runs)
  }

  console.log("=== Incident Attribution & Limits ===")
  console.log("Beta Dec 28 17:43 UTC observation: 6 workshop jobs on a37-226949 (4 cores, 8 GB RAM); b1189017871a primary incomplete response 200598 ms, then primary execution timeout 107068 ms after deployment.")
  console.log("Isolated local compile: b11890178 exited 0 in 145.5s and already used 2 GB partway through (partial lower bound only).")
  console.log("Cold check be485977d exited 0 in 140.55s, peak RSS 2853988 KiB. Demand model uses this full-run peak.")
  console.log("Scheduler fixture scope: reproduces simultaneous admission of 6 concurrent runIchorTypecheck calls vs bounded memory admission. Simulated throughput is fixture-only and establishes neither OOM nor a live speedup.")

  console.log("=== Dec 28 a37-226949 Profile Summary (3 repeats per freeGb, 6 concurrent runIchorTypecheck) ===")
  for (const freeGb of INCIDENT_PROFILES) {
    const runs = incidentResults.get(freeGb)!
    const peaks = runs.map(r => r.peakUnderPressure)
    const overallPeaks = runs.map(r => r.peakOverall)
    const queues = runs.map(r => r.peakQueue)
    const breaches = runs.map(r => r.reserveBreachGb)
    const medMs = median(runs.map(r => r.elapsedMs))
    const medRate = Number(median(runs.map(r => Math.round(r.simCompletionsPer100ms * 100))) / 100)
    console.log(
      `freeGb=${freeGb} headroom=${runs[0]!.headroomGb}GB reserve=${runs[0]!.reserveGb}GB | ` +
      `peaks=[${peaks.join(",")}] overallPeaks=[${overallPeaks.join(",")}] queues=[${queues.join(",")}] ` +
      `modeledDemandGb=[${runs.map(r => r.modeledDemandGb).join(",")}] reserveBreachGb=[${breaches.join(",")}] ` +
      `fifo=${runs.every(r => r.fifoMatch)} receipts=${runs.map(r => r.validReceipts).join("/")} ` +
      `simMedianMs=${medMs} simCompletionsPer100ms=${medRate}`,
    )
  }

  // Assert Dec 28 incident capacity bounds after recording all three profiles.
  for (const freeGb of INCIDENT_PROFILES) {
    const runs = incidentResults.get(freeGb)!
    for (const r of runs) {
      assert.equal(r.prepStarts, 6, `freeGb=${freeGb} repeat=${r.repeat}: all 6 preparations must run`)
      assert.equal(r.execStarts, 6, `freeGb=${freeGb} repeat=${r.repeat}: all 6 compiler executions must run`)
      assert.equal(r.validReceipts, 6, `freeGb=${freeGb} repeat=${r.repeat}: all 6 receipts must be valid`)
      assert.equal(r.fifoMatch, true, `freeGb=${freeGb} repeat=${r.repeat}: compiler starts must preserve FIFO order`)
      assert.ok(
        r.peakUnderPressure <= 1 && r.peakOverall <= 1,
        `freeGb=${freeGb} repeat=${r.repeat}: peak active compiler executions was ${r.peakUnderPressure} (overall ${r.peakOverall}), expected <= 1 for 8 GB worker`,
      )
      assert.equal(r.reserveBreachGb, 0, `freeGb=${freeGb}: modeled compiler demand exceeded headroom`)
      if (freeGb < 5) {
        assert.equal(r.peakUnderPressure, 0, `freeGb=${freeGb}: ${r.headroomGb} GiB cannot cover the cold peak`)
        assert.equal(r.peakQueue, 6)
        assert.equal(r.recoveredFromZero, true)
        assert.equal(r.peakOverall, 1, "fresh 5 GiB reading must resume one compiler at a time")
      }
      if (freeGb === 5) {
        assert.equal(r.peakUnderPressure, 1, `freeGb=5 repeat=${r.repeat}: 3.4GB headroom must admit 1 compiler immediately`)
        assert.equal(r.peakQueue, 5, `freeGb=5 repeat=${r.repeat}: 5 remaining compilers must queue`)
      }
    }
  }
  assert.equal(queued.get(worker.id) ?? 0, 0, "queue must drain to 0 after incident trials")

  // 2. Single-job control on a37-226949 (freeGb=5)
  {
    const current = setLoad(worker, makeLoad(5, 8, 4, 2.4))
    const commit = hex40("single-job-commit")
    const tree = hex40("single-job-tree")
    let preps = 0
    let execs = 0
    let peak = 0
    let active = 0
    byAgent.run = async (_, _script, env) => {
      if (env.COMMIT) { preps++; return replyPrep(commit, tree) }
      execs++
      peak = Math.max(peak, ++active)
      await Bun.sleep(15)
      active--
      return replyCompilerOk(env, 15)
    }
    const res = await withTimeout(runIchorTypecheck(p, current, commit, tree), 5_000, "single-job control")
    assert.ok("now" in res && validIchorTypecheck([res], commit, tree), "single-job control must return a valid receipt")
    assert.equal(preps, 1)
    assert.equal(execs, 1)
    assert.equal(peak, 1)
    assert.equal(queued.get(current.id) ?? 0, 0)
    console.log("Control single-job: passed (peak=1, queued=0)")
  }

  // 3. High-capacity control (8 cores, 32 GB total, 24 GB free -> parallel compilation preserved)
  const highCap = makeRental("high-cap-worker", makeLoad(24, 32, 8, 1.0, Date.now(), 80))
  try {
    const candidates = Array.from({ length: 3 }, (_, i) => ({
      commit: hex40(`highcap-c${i}`),
      tree: hex40(`highcap-t${i}`),
    }))
    const treeByCommit = new Map(candidates.map(c => [c.commit, c.tree]))
    let active = 0
    let peak = 0
    const gate = Promise.withResolvers<void>()
    const release = () => gate.resolve()
    activeReleasers.add(release)
    byAgent.run = async (_, _script, env) => {
      if (env.COMMIT) return replyPrep(env.COMMIT, treeByCommit.get(env.COMMIT)!)
      peak = Math.max(peak, ++active)
      try { await gate.promise; await Bun.sleep(15) } finally { active-- }
      return replyCompilerOk(env, 15)
    }
    const calls = candidates.map(c => runIchorTypecheck(p, highCap, c.commit, c.tree))
    await waitUntil(() => active >= 2, 1_000)
    await Bun.sleep(40)
    const observedPeak = peak
    release()
    activeReleasers.delete(release)
    const results = await withTimeout(Promise.all(calls), 5_000, "high-capacity control")
    assert.ok(observedPeak >= 2, `high-capacity worker (24GB free / 32GB total) must run compilers in parallel, got peak=${observedPeak}`)
    results.forEach((res, i) => {
      assert.ok("now" in res && validIchorTypecheck([res], candidates[i]!.commit, candidates[i]!.tree))
    })
    console.log(`Control high-capacity: passed (peak=${observedPeak}/3 in parallel)`)
  } finally {
    remove("server", highCap.id)
  }

  // 4. Another worker isolation: busy a37-226949 must not block worker-b
  const workerB = show("server", {
    id: "worker-b",
    on: true,
    ssh: null,
    load: makeLoad(12, 16, 4, 0.5, Date.now(), 60),
  })
  try {
    const current = setLoad(worker, makeLoad(5, 8, 4, 2.4))
    const aCands = [0, 1].map(i => ({ commit: hex40(`iso-a-c${i}`), tree: hex40(`iso-a-t${i}`) }))
    const bCand = { commit: hex40("iso-b-c"), tree: hex40("iso-b-t") }
    const treeByCommit = new Map([...aCands, bCand].map(c => [c.commit, c.tree]))
    const gateA = Promise.withResolvers<void>()
    const releaseA = () => gateA.resolve()
    activeReleasers.add(releaseA)
    let aActive = 0
    let aPeak = 0
    let bFinishedWhileAHeld = false

    byAgent.run = async (srv, _script, env) => {
      if (env.COMMIT) return replyPrep(env.COMMIT, treeByCommit.get(env.COMMIT)!)
      if (srv.id === current.id) {
        aPeak = Math.max(aPeak, ++aActive)
        try { await gateA.promise; await Bun.sleep(15) } finally { aActive-- }
        return replyCompilerOk(env, 15)
      }
      await Bun.sleep(15)
      return replyCompilerOk(env, 15)
    }

    const callsA = aCands.map(c => runIchorTypecheck(p, current, c.commit, c.tree))
    await waitUntil(() => aActive === 1, 1_000)
    const resB = await withTimeout(runIchorTypecheck(p, workerB, bCand.commit, bCand.tree), 3_000, "worker-b isolation")
    assert.ok("now" in resB && validIchorTypecheck([resB], bCand.commit, bCand.tree), "worker-b must succeed independently")
    bFinishedWhileAHeld = aActive === 1
    releaseA()
    activeReleasers.delete(releaseA)
    const resA = await withTimeout(Promise.all(callsA), 5_000, "worker-a completion after isolation")
    assert.equal(bFinishedWhileAHeld, true, "worker-b must finish while a37-226949 is still holding its barrier")
    assert.equal(aPeak, 1, "a37-226949 must remain bounded at peak=1 during isolation check")
    resA.forEach((res, i) => assert.ok("now" in res && validIchorTypecheck([res], aCands[i]!.commit, aCands[i]!.tree)))
    console.log("Control another-worker isolation: passed")
  } finally {
    remove("server", workerB.id)
  }

  // 5. Mixed ordinary backlog: ordinary proofs keep progressing while concurrent compilers stay bounded
  {
    const current = setLoad(worker, makeLoad(5, 8, 4, 2.4))
    const batchCommit = hex40("mixed-ord-commit")
    const batchTree = hex40("mixed-ord-tree")
    const compCands = [0, 1, 2].map(i => ({ commit: hex40(`mixed-c${i}`), tree: hex40(`mixed-t${i}`) }))
    const treeByCommit = new Map([[batchCommit, batchTree], ...compCands.map(c => [c.commit, c.tree] as const)])

    let compActive = 0
    let compPeak = 0
    let ordActive = 0
    let ordPeak = 0
    let totalActive = 0
    let totalPeak = 0

    byAgent.run = async (_, _script, env) => {
      if (env.COMMIT) return replyPrep(env.COMMIT, treeByCommit.get(env.COMMIT)!)
      totalActive++
      totalPeak = Math.max(totalPeak, totalActive)
      if (env.COVERAGE) {
        compPeak = Math.max(compPeak, ++compActive)
        try { await Bun.sleep(30) } finally { compActive--; totalActive-- }
        return replyCompilerOk(env, 30)
      }
      ordPeak = Math.max(ordPeak, ++ordActive)
      try { await Bun.sleep(25) } finally { ordActive--; totalActive-- }
      return replyOrdinaryOk(env, batchTree, 25)
    }

    const wants = Array.from({ length: 4 }, (_, i) => ({ run: `mixed-ordinary-${i}` }))
    const [batchRes, ...compRes] = await withTimeout(
      Promise.all([
        prove(p, { on: current, commit: batchCommit, wants }),
        ...compCands.map(c => runIchorTypecheck(p, current, c.commit, c.tree)),
      ]),
      10_000,
      "mixed ordinary backlog",
    )
    assert.ok("proofs" in batchRes && batchRes.proofs.every(pr => pr.state === "ok"), "ordinary backlog must pass")
    compRes.forEach((res, i) => assert.ok("now" in res && validIchorTypecheck([res], compCands[i]!.commit, compCands[i]!.tree)))
    assert.equal(compPeak, 1, `mixed backlog must cap compilers at 1, got ${compPeak}`)
    assert.ok(ordPeak >= 1 && totalPeak >= 2, `ordinary proofs must run alongside compiler (ordPeak=${ordPeak}, totalPeak=${totalPeak})`)
    console.log(`Mixed ordinary backlog: passed (compPeak=${compPeak}, ordPeak=${ordPeak}, totalPeak=${totalPeak})`)
  }

  // 6. Saturated base slots through the real 2-second extra-slot tick (lookForRoom / roomForMore)
  {
    const current = setLoad(worker, makeLoad(5, 8, 4, 1.0, Date.now(), 32))
    const batchCommit = hex40("extra-slot-ord-commit")
    const batchTree = hex40("extra-slot-ord-tree")
    const c1 = { commit: hex40("extra-slot-c1"), tree: hex40("extra-slot-t1") }
    const c2 = { commit: hex40("extra-slot-c2"), tree: hex40("extra-slot-t2") }
    const treeByCommit = new Map([[batchCommit, batchTree], [c1.commit, c1.tree], [c2.commit, c2.tree]])

    const gate = Promise.withResolvers<void>()
    const release = () => gate.resolve()
    activeReleasers.add(release)
    let compActive = 0
    let compPeak = 0
    let ordActive = 0
    let totalActive = 0

    byAgent.run = async (_, _script, env) => {
      if (env.COMMIT) return replyPrep(env.COMMIT, treeByCommit.get(env.COMMIT)!)
      totalActive++
      if (env.COVERAGE) {
        compPeak = Math.max(compPeak, ++compActive)
        try { await gate.promise; await Bun.sleep(15) } finally { compActive--; totalActive-- }
        return replyCompilerOk(env, 15)
      }
      ordActive++
      try { await gate.promise; await Bun.sleep(15) } finally { ordActive--; totalActive-- }
      return replyOrdinaryOk(env, batchTree, 15)
    }

    const ordSlots = Math.max(1, baseSlots - 1)
    const firstCompiler = runIchorTypecheck(p, current, c1.commit, c1.tree)
    await waitUntil(() => compActive === 1, 1_000)
    const wants = Array.from({ length: ordSlots }, (_, i) => ({ run: `extra-slot-ord-${i}` }))
    const ordBatch = prove(p, { on: current, commit: batchCommit, wants })
    await waitUntil(() => totalActive === baseSlots && ordActive === ordSlots, 2_000)
    const secondCompiler = runIchorTypecheck(p, current, c2.commit, c2.tree)
    await waitUntil(() => (queued.get(current.id) ?? 0) >= 1, 1_000)

    // Wait past one real 2-second lookForRoom() extra-slot tick without overriding timing.
    await Bun.sleep(2_300)
    const peakDuringExtraTick = compPeak
    release()
    activeReleasers.delete(release)

    const [r1, r2, batchRes] = await withTimeout(
      Promise.all([firstCompiler, secondCompiler, ordBatch]),
      8_000,
      "saturated base slots extra-slot tick",
    )
    assert.equal(peakDuringExtraTick, 1, `real extra-slot tick must not admit a second compiler at freeGb=5 (peak=${peakDuringExtraTick})`)
    assert.ok("now" in r1 && validIchorTypecheck([r1], c1.commit, c1.tree))
    assert.ok("now" in r2 && validIchorTypecheck([r2], c2.commit, c2.tree))
    assert.ok("proofs" in batchRes && batchRes.proofs.every(pr => pr.state === "ok"))
    assert.equal(queued.get(current.id) ?? 0, 0)
    console.log("Saturated base slots + real extra-slot tick: passed (compPeak=1 across 2.3s tick)")
  }

  // 7. Unchanged reading and stale reading then fresh recovery
  {
    // 7a. Unchanged reading while first compiler is running
    const current = setLoad(worker, makeLoad(5, 8, 4, 2.4))
    const cands = [0, 1].map(i => ({ commit: hex40(`unchanged-c${i}`), tree: hex40(`unchanged-t${i}`) }))
    const treeByCommit = new Map(cands.map(c => [c.commit, c.tree]))
    const gate = Promise.withResolvers<void>()
    const release = () => gate.resolve()
    activeReleasers.add(release)
    let active = 0
    let peak = 0
    byAgent.run = async (_, _script, env) => {
      if (env.COMMIT) return replyPrep(env.COMMIT, treeByCommit.get(env.COMMIT)!)
      peak = Math.max(peak, ++active)
      try { await gate.promise; await Bun.sleep(15) } finally { active-- }
      return replyCompilerOk(env, 15)
    }
    const calls = cands.map(c => runIchorTypecheck(p, current, c.commit, c.tree))
    await waitUntil(() => active === 1, 1_000)
    await Bun.sleep(60)
    assert.equal(peak, 1, "unchanged freeGb=5 reading must still block second concurrent compiler")
    release()
    activeReleasers.delete(release)
    const results = await withTimeout(Promise.all(calls), 5_000, "unchanged reading drain")
    results.forEach((res, i) => assert.ok("now" in res && validIchorTypecheck([res], cands[i]!.commit, cands[i]!.tree)))

    // 7b. Stale reading (>60s old) with high freeGb=7 must not admit 2 compilers; fresh reading recovers cleanly
    const stale = setLoad(worker, makeLoad(7, 8, 4, 0.5, Date.now() - 120_000, 32))
    const staleCands = [0, 1].map(i => ({ commit: hex40(`stale-c${i}`), tree: hex40(`stale-t${i}`) }))
    const staleTrees = new Map(staleCands.map(c => [c.commit, c.tree]))
    const staleGate = Promise.withResolvers<void>()
    const releaseStale = () => staleGate.resolve()
    activeReleasers.add(releaseStale)
    let staleActive = 0
    let stalePeak = 0
    byAgent.run = async (_, _script, env) => {
      if (env.COMMIT) return replyPrep(env.COMMIT, staleTrees.get(env.COMMIT)!)
      stalePeak = Math.max(stalePeak, ++staleActive)
      try { await staleGate.promise; await Bun.sleep(15) } finally { staleActive-- }
      return replyCompilerOk(env, 15)
    }
    const staleCalls = staleCands.map(c => runIchorTypecheck(p, stale, c.commit, c.tree))
    await Bun.sleep(80)
    const peakWhileStale = stalePeak
    assert.ok(peakWhileStale <= 1, `stale reading (freeGb=7, 120s old) must not admit 2 concurrent compilers, got ${peakWhileStale}`)
    setLoad(stale, makeLoad(5, 8, 4, 2.4, Date.now(), 32))
    releaseStale()
    activeReleasers.delete(releaseStale)
    const staleResults = await withTimeout(Promise.all(staleCalls), 6_000, "fresh recovery after stale reading")
    staleResults.forEach((res, i) => assert.ok("now" in res && validIchorTypecheck([res], staleCands[i]!.commit, staleCands[i]!.tree)))
    assert.equal(queued.get(worker.id) ?? 0, 0)
    console.log(`Unchanged & stale->fresh recovery: passed (peakWhileStale=${peakWhileStale})`)
  }

  // 8. Outstanding agent charges (reserve() deducts AGENT_GB per pending agent)
  {
    // A large rental can run two compilers at 6 GiB headroom. Four pending
    // agents leave 3.6 GiB, without the small-rental cap masking the charge.
    const current = makeRental("agent-charge-worker", makeLoad(10, 32, 8, 1.0))
    const holds = [reserve(current.id), reserve(current.id), reserve(current.id), reserve(current.id)]
    const releaseHolds = () => { while (holds.length) holds.pop()!() }
    activeReleasers.add(releaseHolds)
    try {
      assert.equal(crowd(current.id).memoryPending, 4, "four pending agent reservations must be counted")
      const effectiveHeadroom = memoryHeadroom(current.load!) - 4 * AGENT_GB
      assert.ok(effectiveHeadroom >= 3 && effectiveHeadroom < 6, "effective headroom must allow 1 compiler, not 2")

      const cands = [0, 1].map(i => ({ commit: hex40(`agent-charge-c${i}`), tree: hex40(`agent-charge-t${i}`) }))
      const trees = new Map(cands.map(c => [c.commit, c.tree]))
      const gate = Promise.withResolvers<void>()
      const releaseGate = () => gate.resolve()
      activeReleasers.add(releaseGate)
      let active = 0
      let peak = 0
      byAgent.run = async (_, _script, env) => {
        if (env.COMMIT) return replyPrep(env.COMMIT, trees.get(env.COMMIT)!)
        peak = Math.max(peak, ++active)
        try { await gate.promise; await Bun.sleep(15) } finally { active-- }
        return replyCompilerOk(env, 15)
      }
      const calls = cands.map(c => runIchorTypecheck(p, current, c.commit, c.tree))
      await waitUntil(() => active >= 1, 1_000)
      await Bun.sleep(60)
      const peakWithAgentCharges = peak
      releaseGate()
      activeReleasers.delete(releaseGate)
      const results = await withTimeout(Promise.all(calls), 5_000, "outstanding agent charges")
      assert.equal(peakWithAgentCharges, 1, `4 pending agent charges (2.4GB) must cap concurrent compilers at 1, got ${peakWithAgentCharges}`)
      results.forEach((res, i) => assert.ok("now" in res && validIchorTypecheck([res], cands[i]!.commit, cands[i]!.tree)))
      console.log("Outstanding agent charges: passed (peak=1 with 4 pending agent holds)")
    } finally {
      releaseHolds()
      activeReleasers.delete(releaseHolds)
      remove("server", current.id)
    }
    assert.equal(crowd(current.id).memoryPending, 0)
  }

  // 9. Capacity release after rejection, execution timeout and incomplete reply
  {
    const current = setLoad(worker, makeLoad(5, 8, 4, 2.4))
    const failCases = [
      { kind: "rejection", commit: hex40("fail-rej-c"), tree: hex40("fail-rej-t") },
      { kind: "timeout", commit: hex40("fail-to-c"), tree: hex40("fail-to-t") },
      { kind: "incomplete", commit: hex40("fail-inc-c"), tree: hex40("fail-inc-t") },
    ] as const
    const okCands = [0, 1].map(i => ({ commit: hex40(`after-fail-ok-c${i}`), tree: hex40(`after-fail-ok-t${i}`) }))
    const trees = new Map([
      ...failCases.map(c => [c.commit, c.tree] as const),
      ...okCands.map(c => [c.commit, c.tree] as const),
    ])
    const modeByCommit = new Map<string, string>(failCases.map(c => [c.commit, c.kind]))

    let active = 0
    let peak = 0
    byAgent.run = async (_, _script, env) => {
      if (env.COMMIT) return replyPrep(env.COMMIT, trees.get(env.COMMIT)!)
      peak = Math.max(peak, ++active)
      const mode = modeByCommit.get(env.CHECKOUT ?? "")
      try {
        await Bun.sleep(15)
        if (mode === "rejection") throw new Error("simulated transport rejection")
        if (mode === "timeout") return { ok: false, out: "", err: "It took too long." }
        if (mode === "incomplete") return { ok: true, out: `@prepared ${env.KEY}\n@code 0\n`, err: "" }
        return replyCompilerOk(env, 15)
      } finally {
        active--
      }
    }

    const failedResults = await withTimeout(
      Promise.all(failCases.map(c => runIchorTypecheck(p, current, c.commit, c.tree))),
      6_000,
      "failure capacity release",
    )
    for (const res of failedResults) {
      assert.ok("wait" in res, "failed compiler attempts without owned retry worker must return wait")
    }
    assert.equal(peak, 1, "failing concurrent compiler attempts must still respect peak=1")
    assert.equal(queued.get(current.id) ?? 0, 0)

    peak = 0
    const followUp = await withTimeout(
      Promise.all(okCands.map(c => runIchorTypecheck(p, current, c.commit, c.tree))),
      5_000,
      "post-failure recovery",
    )
    followUp.forEach((res, i) => assert.ok("now" in res && validIchorTypecheck([res], okCands[i]!.commit, okCands[i]!.tree)))
    assert.equal(peak, 1, "post-failure compiler calls must be admitted cleanly with peak=1")
    console.log("Capacity release after rejection/timeout/incomplete: passed")
  }

  // 10. Continuing arrivals without starvation
  {
    const current = setLoad(worker, makeLoad(5, 8, 4, 2.4))
    const ordCommit = hex40("nostarve-ord-c")
    const ordTree = hex40("nostarve-ord-t")
    const compCands = Array.from({ length: 5 }, (_, i) => ({ commit: hex40(`nostarve-c${i}`), tree: hex40(`nostarve-t${i}`) }))
    const trees = new Map([[ordCommit, ordTree], ...compCands.map(c => [c.commit, c.tree] as const)])
    const indexByCommit = new Map(compCands.map((c, i) => [c.commit, i]))

    let compActive = 0
    let compPeak = 0
    const compOrder: number[] = []
    byAgent.run = async (_, _script, env) => {
      if (env.COMMIT) return replyPrep(env.COMMIT, trees.get(env.COMMIT)!)
      if (env.COVERAGE) {
        compPeak = Math.max(compPeak, ++compActive)
        compOrder.push(indexByCommit.get(env.CHECKOUT ?? "") ?? -1)
        try { await Bun.sleep(20) } finally { compActive-- }
        return replyCompilerOk(env, 20)
      }
      await Bun.sleep(15)
      return replyOrdinaryOk(env, ordTree, 15)
    }

    const tasks: Promise<unknown>[] = []
    for (let i = 0; i < 3; i++) {
      tasks.push(runIchorTypecheck(p, current, compCands[i]!.commit, compCands[i]!.tree))
    }
    for (let wave = 0; wave < 3; wave++) {
      await Bun.sleep(15)
      tasks.push(prove(p, { on: current, commit: ordCommit, wants: [{ run: `stream-ord-${wave}-a` }, { run: `stream-ord-${wave}-b` }] }))
      if (wave < 2) {
        tasks.push(runIchorTypecheck(p, current, compCands[3 + wave]!.commit, compCands[3 + wave]!.tree))
      }
    }
    const done = await withTimeout(Promise.all(tasks), 10_000, "continuing arrivals without starvation")
    assert.equal(compPeak, 1, `continuing arrivals must keep compiler peak <= 1, got ${compPeak}`)
    assert.equal(compOrder.length, 5)
    assert.deepEqual(compOrder, [0, 1, 2, 3, 4], "continuing compiler arrivals must preserve FIFO order without starvation")
    for (const item of done) {
      if (item && typeof item === "object" && "proofs" in item) {
        assert.ok((item as { proofs: Proof[] }).proofs.every(pr => pr.state === "ok"))
      } else if (item && typeof item === "object" && "now" in item) {
        const pr = item as Proof
        const idx = indexByCommit.get(pr.now?.commit ?? "")
        assert.ok(idx !== undefined && validIchorTypecheck([pr], compCands[idx]!.commit, compCands[idx]!.tree))
      } else {
        assert.fail(`unexpected result in continuing arrivals: ${JSON.stringify(item)}`)
      }
    }
    assert.equal(queued.get(current.id) ?? 0, 0)
    console.log("Continuing arrivals without starvation: passed (5 compilers + 6 ordinary commands)")
  }

  // 11. Pressure model comparison: with vs without contention, varying concurrency independently from injected failures
  {
    const current = setLoad(worker, makeLoad(5, 8, 4, 2.4))
    const runPressureMode = async (mode: "no-contention" | "mixed-contention" | "injected-failures") => {
      const ordCommit = hex40(`pressure-${mode}-ord-c`)
      const ordTree = hex40(`pressure-${mode}-ord-t`)
      const cands = Array.from({ length: 6 }, (_, i) => ({
        commit: hex40(`pressure-${mode}-c${i}`),
        tree: hex40(`pressure-${mode}-t${i}`),
      }))
      const trees = new Map([[ordCommit, ordTree], ...cands.map(c => [c.commit, c.tree] as const)])
      const failCommits = new Map<string, "timeout" | "incomplete">()
      if (mode === "injected-failures") {
        failCommits.set(cands[1]!.commit, "timeout")
        failCommits.set(cands[4]!.commit, "incomplete")
      }

      let compActive = 0
      let compPeak = 0
      let ordActive = 0
      let ordPeak = 0
      byAgent.run = async (_, _script, env) => {
        if (env.COMMIT) return replyPrep(env.COMMIT, trees.get(env.COMMIT)!)
        if (env.COVERAGE) {
          compPeak = Math.max(compPeak, ++compActive)
          try {
            await Bun.sleep(20)
            const fault = failCommits.get(env.CHECKOUT ?? "")
            if (fault === "timeout") return { ok: false, out: "", err: "It took too long." }
            if (fault === "incomplete") return { ok: true, out: `@prepared ${env.KEY}\n@code 0\n`, err: "" }
            return replyCompilerOk(env, 20)
          } finally {
            compActive--
          }
        }
        ordPeak = Math.max(ordPeak, ++ordActive)
        try { await Bun.sleep(20) } finally { ordActive-- }
        return replyOrdinaryOk(env, ordTree, 20)
      }

      const t0 = performance.now()
      const compPromises = cands.map(c => runIchorTypecheck(p, current, c.commit, c.tree))
      const ordPromise = mode === "mixed-contention"
        ? prove(p, { on: current, commit: ordCommit, wants: Array.from({ length: 6 }, (_, i) => ({ run: `pressure-ord-${i}` })) })
        : undefined
      const [compResults, ordResult] = await withTimeout(
        Promise.all([Promise.all(compPromises), ordPromise]),
        10_000,
        `pressure model ${mode}`,
      )
      const elapsedMs = Math.max(1, Math.round(performance.now() - t0))
      const validReceipts = compResults.filter((res, i): res is Proof =>
        "now" in res && validIchorTypecheck([res], cands[i]!.commit, cands[i]!.tree),
      ).length
      const waits = compResults.filter(res => "wait" in res).length
      const simCompletionsPer100ms = Number(((validReceipts / elapsedMs) * 100).toFixed(2))
      if (ordResult) {
        assert.ok("proofs" in ordResult && ordResult.proofs.every(pr => pr.state === "ok"))
      }
      assert.equal(compPeak, 1, `pressure mode ${mode} must cap compiler concurrency at 1, got ${compPeak}`)
      assert.equal(validReceipts, mode === "injected-failures" ? 4 : 6)
      assert.equal(waits, mode === "injected-failures" ? 2 : 0)
      assert.equal(queued.get(current.id) ?? 0, 0)
      return { mode, compPeak, ordPeak, validReceipts, waits, elapsedMs, simCompletionsPer100ms }
    }

    const modes = [
      await runPressureMode("no-contention"),
      await runPressureMode("mixed-contention"),
      await runPressureMode("injected-failures"),
    ]
    console.log("=== Simulated Pressure Model Comparison (fixture-only, not real compiler speed) ===")
    for (const m of modes) {
      console.log(
        `mode=${m.mode} compPeak=${m.compPeak} ordPeak=${m.ordPeak} validReceipts=${m.validReceipts} ` +
        `injectedWaits=${m.waits} simElapsedMs=${m.elapsedMs} simCompletionsPer100ms=${m.simCompletionsPer100ms}`,
      )
    }
  }

  // 12. Split-queue FIFO regression (reproduces a7bd10e87 bypass: arrival 123 -> execution 132)
  // Fill all base slots with held ordinary commands (3 on a 4-core 8 GB rental), queue compilers 1 and 2,
  // release one ordinary command to admit compiler 1, queue compiler 3 while 1 runs, then release compiler 1
  // while the remaining ordinary commands stay blocked: compiler 2 must run before compiler 3 (123, not 132).
  {
    const current = setLoad(worker, makeLoad(5, 8, 4, 2.4))
    const fullSlots = perServer(current.id)
    const ordCommit = hex40("fifo-split-ord-commit")
    const ordTree = hex40("fifo-split-ord-tree")
    const cands = [1, 2, 3].map(n => ({
      n,
      commit: hex40(`fifo-split-c${n}`),
      tree: hex40(`fifo-split-t${n}`),
    }))
    const trees = new Map([[ordCommit, ordTree], ...cands.map(c => [c.commit, c.tree] as const)])
    const numByCommit = new Map(cands.map(c => [c.commit, c.n]))

    const ordGates = Array.from({ length: fullSlots }, () => Promise.withResolvers<void>())
    const compGates = new Map<number, ReturnType<typeof Promise.withResolvers<void>>>(
      cands.map(c => [c.n, Promise.withResolvers<void>()]),
    )
    const releaseAllFifo = () => {
      for (const g of ordGates) g.resolve()
      for (const g of compGates.values()) g.resolve()
    }
    activeReleasers.add(releaseAllFifo)

    let ordActive = 0
    let ordStarted = 0
    let compPrepCount = 0
    let compActive = 0
    let compPeak = 0
    const execOrder: number[] = []

    byAgent.run = async (_, _script, env) => {
      if (env.COMMIT) {
        if (numByCommit.has(env.COMMIT)) compPrepCount++
        return replyPrep(env.COMMIT, trees.get(env.COMMIT)!)
      }
      if (env.COVERAGE) {
        const n = numByCommit.get(env.CHECKOUT ?? "") ?? -1
        execOrder.push(n)
        compPeak = Math.max(compPeak, ++compActive)
        try {
          await compGates.get(n)!.promise
          await Bun.sleep(15)
        } finally {
          compActive--
        }
        return replyCompilerOk(env, 15)
      }
      const idx = ordStarted++
      ordActive++
      try {
        await ordGates[idx]!.promise
        await Bun.sleep(10)
      } finally {
        ordActive--
      }
      return replyOrdinaryOk(env, ordTree, 10)
    }

    try {
      const wants = Array.from({ length: fullSlots }, (_, i) => ({ run: `fifo-split-ord-${i}` }))
      const ordBatch = prove(p, { on: current, commit: ordCommit, wants })
      assert.ok(await waitUntil(() => ordActive === fullSlots, 2_000), `expected ${fullSlots} ordinary commands to fill base slots`)

      const c1Call = runIchorTypecheck(p, current, cands[0]!.commit, cands[0]!.tree)
      assert.ok(await waitUntil(() => compPrepCount === 1 && (queued.get(current.id) ?? 0) >= 1, 2_000), "compiler 1 must queue while full")
      const c2Call = runIchorTypecheck(p, current, cands[1]!.commit, cands[1]!.tree)
      assert.ok(await waitUntil(() => compPrepCount === 2 && (queued.get(current.id) ?? 0) >= 2, 2_000), "compiler 2 must queue behind compiler 1")
      assert.equal(compActive, 0, "no compiler may start while all base slots are occupied")

      // Release one ordinary command -> admits compiler 1 while remaining ordinary commands stay blocked.
      ordGates[0]!.resolve()
      assert.ok(await waitUntil(() => compActive === 1 && execOrder.length === 1, 2_000), "compiler 1 must start after one ordinary slot frees")
      assert.equal(execOrder[0], 1, `expected compiler 1 to start first, got ${execOrder[0]}`)

      // Queue compiler 3 while compiler 1 is running and compiler 2 is still waiting.
      const c3Call = runIchorTypecheck(p, current, cands[2]!.commit, cands[2]!.tree)
      assert.ok(await waitUntil(() => compPrepCount === 3, 2_000), "compiler 3 prep must complete while compiler 1 runs")
      await Bun.sleep(30)
      assert.equal(compPeak, 1, "compiler 3 must wait while compiler 1 holds compiler capacity")

      // Release compiler 1 while the other ordinary commands remain blocked.
      compGates.get(1)!.resolve()
      assert.ok(await waitUntil(() => execOrder.length === 2, 3_000), "next queued compiler must start after compiler 1 finishes")
      const secondStarted = execOrder[1]!
      compGates.get(secondStarted)!.resolve()
      assert.ok(await waitUntil(() => execOrder.length === 3, 3_000), "final queued compiler must start after second finishes")
      const thirdStarted = execOrder[2]!
      compGates.get(thirdStarted)!.resolve()

      const compResults = await withTimeout(Promise.all([c1Call, c2Call, c3Call]), 5_000, "split-queue FIFO compiler completion")
      for (let i = 1; i < ordGates.length; i++) ordGates[i]!.resolve()
      const ordResult = await withTimeout(ordBatch, 5_000, "split-queue FIFO ordinary completion")

      const validCount = compResults.filter((res, i): res is Proof =>
        "now" in res && validIchorTypecheck([res], cands[i]!.commit, cands[i]!.tree),
      ).length
      console.log(`FIFO split-queue check (baseSlots=${fullSlots}): compiler arrival 123 execution ${execOrder.join("")} valid ${validCount} peak ${compPeak}`)
      assert.ok("proofs" in ordResult && ordResult.proofs.every(pr => pr.state === "ok"), "blocked ordinary commands must finish cleanly")
      assert.equal(validCount, 3, "all three compiler receipts must be valid")
      assert.equal(compPeak, 1, `split-queue FIFO check must keep compiler peak at 1, got ${compPeak}`)
      assert.deepEqual(execOrder, [1, 2, 3], `compiler FIFO order violated: arrival 123 execution ${execOrder.join("")}`)
      assert.equal(queued.get(current.id) ?? 0, 0)
    } finally {
      releaseAllFifo()
      activeReleasers.delete(releaseAllFifo)
    }
  }

  console.log("Compiler capacity regression: all profiles, controls, recovery, FIFO and pressure checks passed")
} finally {
  releaseAllHeld()
  restoreAgentRun?.()
  rmSync(home, { recursive: true, force: true })
}
