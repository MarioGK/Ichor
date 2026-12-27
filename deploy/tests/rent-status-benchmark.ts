/**
 * Offline regression tests for deploy/rent-status-benchmark.ts:
 * verifies statistics, equivalent frozen workload selection, failure accounting,
 * cross-checking, safety gates, opt-in live mode, anonymization, and real
 * production coordinator call counts via createRentalPoller.
 */
import { createRentalPoller } from "../../src/rent-status.ts"
import type { Look } from "../../src/t3.ts"
import type { Run, Server } from "../../src/types.ts"
import {
  assertSafeRemoteSample,
  checkWorkerEligibility,
  crossCheckObservation,
  emptyFailureAccounting,
  formatReport,
  MAX_SAFE_CONCURRENCY,
  OWNER_REFERENCE_RANGES,
  parseArgs,
  percentile,
  recordFailure,
  runBounded,
  runOfflineBenchmark,
  sanitizeDiagnostic,
  selectFrozenWorkload,
  summarizeSamples,
  type WorkloadHostInput,
} from "../rent-status-benchmark.ts"

let failed = 0
const check = (name: string, ok: unknown, detail = "") => {
  console.log(`${ok ? "ok  " : "FAIL"} ${name}${detail ? `: ${detail}` : ""}`)
  if (!ok) failed++
}

// 1. Statistics: median and p95 calculations
{
  check("percentile empty returns null", percentile([], 50) === null)
  check("percentile filters non-finite", percentile([Number.NaN, Number.POSITIVE_INFINITY], 95) === null)

  const single = summarizeSamples([42])
  check(
    "summarizeSamples single value",
    single.count === 1 && single.min === 42 && single.median === 42 && single.p95 === 42 && single.max === 42,
    JSON.stringify(single),
  )

  const odd = summarizeSamples([50, 10, 40, 20, 30])
  check(
    "summarizeSamples odd set median=30 p95=48",
    odd.count === 5 && odd.min === 10 && odd.median === 30 && odd.p95 === 48 && odd.max === 50,
    JSON.stringify(odd),
  )

  const even = summarizeSamples([40, 10, 30, 20])
  check(
    "summarizeSamples even set median=25 p95=38.5",
    even.count === 4 && even.median === 25 && even.p95 === 38.5,
    JSON.stringify(even),
  )

  const hundred = summarizeSamples(Array.from({ length: 100 }, (_, i) => i + 1))
  check(
    "summarizeSamples 1..100 median=50.5 p95=95.05",
    hundred.median === 50.5 && hundred.p95 === 95.05 && hundred.min === 1 && hundred.max === 100,
    JSON.stringify(hundred),
  )
}

// 2. Equivalent frozen workload selection & project isolation & concurrency cap
{
  const inputs: WorkloadHostInput[] = [
    {
      serverId: "rent-b",
      projectId: "proj-b",
      threads: [
        ...Array.from({ length: 16 }, (_, i) => ({
          threadId: `tb-${String(i + 1).padStart(2, "0")}`,
          status: i < 10 ? "running" : "completed",
          updatedAt: `2026-12-26T10:00:${String(10 + i).padStart(2, "0")}Z`,
          projectId: "proj-b",
        })),
        // Foreign project thread and duplicate must be excluded
        { threadId: "foreign-1", status: "running", updatedAt: "2026-12-26T12:00:00Z", projectId: "proj-other" },
        { threadId: "tb-01", status: "running", updatedAt: "2026-12-26T12:00:00Z", projectId: "proj-b" },
      ],
    },
    {
      serverId: "rent-a",
      projectId: "proj-a",
      threads: Array.from({ length: 5 }, (_, i) => ({
        threadId: `ta-${i + 1}`,
        status: "running",
        updatedAt: `2026-12-26T11:00:0${i}Z`,
        projectId: "proj-a",
      })),
    },
  ]

  const w1 = selectFrozenWorkload(inputs, { seed: 1234, concurrency: 25 })
  const w2 = selectFrozenWorkload(inputs, { seed: 1234, concurrency: 25 })

  check("frozen workload is deterministic for same seed", JSON.stringify(w1) === JSON.stringify(w2))
  check("concurrency is strictly clamped to safe cap", w1.concurrency === MAX_SAFE_CONCURRENCY && w1.concurrency < 15)
  check("hosts sorted deterministically", w1.hosts.map(h => h.serverId).join(",") === "rent-a,rent-b")

  const hostA = w1.hosts[0]!
  const hostB = w1.hosts[1]!
  check("host with 5 threads keeps all 5 and marks targetBandMet=false", hostA.threads.length === 5 && !hostA.targetBandMet)
  check("host with 16 threads caps at 14 and marks targetBandMet=true", hostB.threads.length === 14 && hostB.targetBandMet)
  check("foreign project thread excluded", !hostB.threads.some(t => t.threadId === "foreign-1"))
  check("duplicate fanout included in frozen requests", hostB.requests.length === hostB.threads.length + hostB.duplicateFanout && hostB.duplicateFanout > 0)
  check("host/project/thread aliases anonymized", hostA.hostAlias === "host-1" && hostA.projectAlias === "project-1" && hostA.threads[0]!.threadAlias.startsWith("thread-"))
}

// 3. Cross-checking, failure accounting, and redaction
{
  const baseAuth = { state: "busy" as const, runCount: 2, updatedAt: "2026-12-26T10:00:00Z", projectId: "p1" }
  const exact = crossCheckObservation({ state: "busy", runCount: 2, updatedAt: "2026-12-26T10:00:00Z", projectId: "p1" }, baseAuth)
  check("crossCheck exact match", exact.match && !exact.discrepancy && !exact.interveningTransition)

  const wrongProj = crossCheckObservation({ state: "busy", runCount: 2, updatedAt: "2026-12-26T10:00:00Z", projectId: "p2" }, baseAuth)
  check("crossCheck detects project mismatch", wrongProj.discrepancy && wrongProj.reasons.includes("project_mismatch"))

  const wrongState = crossCheckObservation({ state: "done", runCount: 2, updatedAt: "2026-12-26T10:00:00Z", projectId: "p1" }, baseAuth)
  check("crossCheck detects status mismatch", wrongState.discrepancy && !wrongState.interveningTransition && wrongState.reasons.includes("status_mismatch"))

  const authAfter = { state: "done" as const, runCount: 3, updatedAt: "2026-12-26T10:00:05Z", projectId: "p1" }
  const transition = crossCheckObservation({ state: "done", runCount: 3, updatedAt: "2026-12-26T10:00:05Z", projectId: "p1" }, baseAuth, authAfter)
  check("crossCheck reports intervening transition separately", transition.match && !transition.discrepancy && transition.interveningTransition)

  const acc = emptyFailureAccounting()
  recordFailure(acc, "error", "cli_failed")
  recordFailure(acc, "timeout", "cli_timeout")
  recordFailure(acc, "refusal", "not_awake")
  recordFailure(acc, "fallback", "projection_failed")
  recordFailure(acc, "discrepancy", "status_mismatch")
  recordFailure(acc, "interveningTransition")
  check(
    "failure accounting tallies every category explicitly",
    acc.errors === 2 && acc.timeouts === 1 && acc.refusals === 1 && acc.fallbacks === 1 && acc.discrepancies === 1 && acc.interveningTransitions === 1 && acc.errorCodes.cli_timeout === 1,
    JSON.stringify(acc),
  )

  const cleaned = sanitizeDiagnostic("Authorization: Bearer secret_token_12345 failed with ghp_1234567890abcdef at https://api.agent37.com/v1?k=1")
  check(
    "sanitizeDiagnostic strips secrets and URLs",
    !cleaned.includes("secret_token_12345") && !cleaned.includes("ghp_1234567890abcdef") && !cleaned.includes("api.agent37.com"),
    cleaned,
  )
}

// 4. Safety gates & opt-in live mode
{
  const defaultOpts = parseArgs([])
  check("live mode is opt-in by default", defaultOpts.live === false && defaultOpts.rounds === 5 && defaultOpts.concurrency <= MAX_SAFE_CONCURRENCY)

  const liveOpts = parseArgs(["--live", "--rounds", "7", "--concurrency", "99", "--hosts", "r1,r2"])
  check(
    "parseArgs parses --live and clamps concurrency",
    liveOpts.live === true && liveOpts.rounds === 7 && liveOpts.concurrency === MAX_SAFE_CONCURRENCY && liveOpts.hosts?.join(",") === "r1,r2",
    JSON.stringify(liveOpts),
  )

  const awakeWorker: Server = {
    id: "rent-ok",
    ssh: null,
    on: true,
    rented: { instance: "inst-1", state: "awake", made: 1, project: "proj-1" },
  }
  const hasKey = () => true
  const liveRunning = { id: "inst-1", status: "running" }

  check(
    "eligible awake rented worker passes gate",
    checkWorkerEligibility(awakeWorker, { expectedProject: "proj-1", liveInstance: liveRunning, hasKey }).ok,
  )

  const badCases: Array<[string, Server | undefined, Parameters<typeof checkWorkerEligibility>[1], string]> = [
    ["missing server", undefined, { hasKey }, "server_missing"],
    ["disabled server", { ...awakeWorker, on: false }, { hasKey }, "server_disabled"],
    ["gods server", { ...awakeWorker, id: "beta-gods", only: "gods" }, { hasKey }, "not_worker"],
    ["non-rented own server", { id: "gamma", ssh: "gamma", on: true }, { hasKey }, "not_rented"],
    ["sleeping rental", { ...awakeWorker, rented: { ...awakeWorker.rented!, state: "asleep" } }, { hasKey }, "not_awake"],
    ["making rental", { ...awakeWorker, rented: { ...awakeWorker.rented!, state: "making" } }, { hasKey }, "not_awake"],
    ["leaving rental", { ...awakeWorker, rented: { ...awakeWorker.rented!, state: "leaving" } }, { hasKey }, "not_awake"],
    ["draining rental", { ...awakeWorker, rented: { ...awakeWorker.rented!, drain: true } }, { hasKey }, "draining"],
    ["project mismatch", awakeWorker, { expectedProject: "proj-other", hasKey }, "project_mismatch"],
    ["missing key", awakeWorker, { expectedProject: "proj-1", hasKey: () => false }, "missing_key"],
    ["remote instance sleeping", awakeWorker, { expectedProject: "proj-1", liveInstance: { id: "inst-1", status: "sleeping" }, hasKey }, "instance_not_running"],
  ]
  for (const [label, srv, opts, expected] of badCases) {
    const res = checkWorkerEligibility(srv, opts)
    check(`refuses ${label}`, !res.ok && res.reason === expected, JSON.stringify(res))
  }

  // Dynamic recheck before every remote sample catches mid-run sleep transition.
  let dynamicServer: Server = { ...awakeWorker, rented: { ...awakeWorker.rented! } }
  const firstCheck = await assertSafeRemoteSample(() => dynamicServer, "proj-1", {
    getLiveInstance: async () => ({ id: "inst-1", status: "running" }),
    hasKey,
  })
  dynamicServer = { ...dynamicServer, rented: { ...dynamicServer.rented!, state: "asleep" } }
  const secondCheck = await assertSafeRemoteSample(() => dynamicServer, "proj-1", {
    getLiveInstance: async () => ({ id: "inst-1", status: "running" }),
    hasKey,
  })
  check("assertSafeRemoteSample refuses after worker sleeps mid-run", firstCheck.ok && !secondCheck.ok && secondCheck.reason === "not_awake")
}

// 5. Production coordinator call counts offline via createRentalPoller
{
  const srv: Server = {
    id: "coord-rent-1",
    ssh: null,
    on: true,
    rented: { instance: "inst-coord-1", state: "awake", made: 1, project: "proj-coord" },
  }
  const threadIds = Array.from({ length: 8 }, (_, i) => `ct-${i + 1}`)
  // 8 unique threads + 4 duplicates = 12 concurrent requests per round.
  const requestIds = [...threadIds, "ct-1", "ct-2", "ct-3", "ct-4"]
  let nowMs = 1_700_000_000_000
  const started = nowMs - 10_000
  const updatedAt = new Date(nowMs).toISOString()
  let workerCurrent = true
  let failRead = false
  let omitThread: string | undefined
  let readCalls = 0
  let directCalls = 0

  const poller = createRentalPoller({
    now: () => nowMs,
    current: () => workerCurrent,
    read: async (_s, threads) => {
      readCalls++
      await Bun.sleep(4)
      if (failRead) throw new Error("projection boom")
      return {
        elapsedMs: 3.2,
        rows: threads
          .filter(t => t !== omitThread)
          .map(t => ({ thread: t, state: "busy" as const, runs: 2, updatedAt })),
      }
    },
  })

  const callOne = (threadId: string) => {
    const r: Run = { server: srv.id, thread: threadId, link: `http://x/${threadId}`, model: "m/m", started }
    return poller(srv, r, async (): Promise<Look> => {
      directCalls++
      await Bun.sleep(4)
      return { state: "busy", text: "", link: r.link, runCount: 2, updatedAt }
    })
  }

  // Cold round (round 1: trust establishment)
  const coldLooks = await runBounded(requestIds, 4, callOne)
  check("coordinator cold round returns busy for all requests", coldLooks.every(l => l.state === "busy"))

  check("cold round confirms each unique thread once", directCalls === threadIds.length)

  // Warm rounds (rounds 2..4)
  let warmReadCalls = 0
  let warmDirectCalls = 0
  let warmTotalRequests = 0
  for (let r = 2; r <= 4; r++) {
    nowMs += 6_000
    const rBefore = readCalls
    const dBefore = directCalls
    const looks = await runBounded(requestIds, 4, callOne)
    warmReadCalls += readCalls - rBefore
    warmDirectCalls += directCalls - dBefore
    warmTotalRequests += requestIds.length
    if (!looks.every(l => l.state === "busy")) {
      check(`coordinator warm round ${r} all busy`, false)
    }
  }
  check(
    "coordinator warm rounds coalesce read calls below request count",
    warmReadCalls > 0 && warmReadCalls < warmTotalRequests,
    `reads=${warmReadCalls}, reqs=${warmTotalRequests}`,
  )
  check(
    "coordinator warm rounds avoid per-request direct calls",
    warmDirectCalls === 0,
    `direct=${warmDirectCalls}, reqs=${warmTotalRequests}`,
  )

  // Fallback when projection omits a thread
  nowMs += 6_000
  omitThread = "ct-1"
  const dBeforeOmit = directCalls
  const omittedLook = await callOne("ct-1")
  omitThread = undefined
  check("coordinator falls back to direct when thread missing from projection", omittedLook.state === "busy" && directCalls > dBeforeOmit)

  // Fallback when projection throws
  nowMs += 6_000
  failRead = true
  const dBeforeErr = directCalls
  const errLook = await callOne("ct-2")
  failRead = false
  check("coordinator falls back to direct when projection fails", errLook.state === "busy" && directCalls > dBeforeErr)

  // An obsolete worker must receive neither kind of request.
  nowMs += 6_000
  workerCurrent = false
  const readsBeforeStale = readCalls
  const dBeforeStale = directCalls
  const staleLook = await callOne("ct-3")
  workerCurrent = true
  check("coordinator refuses a non-current worker",
    staleLook.state === "unknown" && directCalls === dBeforeStale && readCalls === readsBeforeStale)
}

// 6. Full offline benchmark reproducibility, separated metrics, and anonymization
{
  const rep1 = await runOfflineBenchmark({ rounds: 3, seed: 42, concurrency: 4 })
  const rep2 = await runOfflineBenchmark({ rounds: 3, seed: 42, concurrency: 4 })

  check("offline benchmark produces reproducible paired workloads", JSON.stringify(rep1.workloads) === JSON.stringify(rep2.workloads))
  check("offline benchmark targets 7-14 threads per host", rep1.workloads.length === 2 && rep1.workloads.every(w => w.targetBandMet))
  check("owner reference ranges preserved separately", rep1.ownerReferenceRanges.t3ListMs.min === OWNER_REFERENCE_RANGES.t3ListMs.min && rep1.ownerReferenceNote.includes("reference"))

  const warmBase = rep1.summaries.filter(s => s.mode === "baseline" && s.phase === "warm")
  const warmCand = rep1.summaries.filter(s => s.mode === "candidate" && s.phase === "warm")
  const coldCand = rep1.summaries.filter(s => s.mode === "candidate" && s.phase === "cold")
  const fbSumm = rep1.summaries.filter(s => s.mode === "candidate_fallback")

  check("cold and warm summaries distinguished", coldCand.length === 2 && warmCand.length === 2 && warmBase.length === 2)
  check(
    "timing metrics separated (list/show in baseline, projection in candidate, exec & full wall in both)",
    warmBase.every(s => s.cliListMs.median !== null && s.cliShowMedianMs.median !== null && s.projectionMs.median === null && s.execApiWallMedianMs.median !== null && s.fullPollingWallMs.median !== null)
      && warmCand.every(s => s.projectionMs.median !== null && s.cliListMs.median === null && s.execApiWallMedianMs.median !== null && s.fullPollingWallMs.median !== null),
  )
  check(
    "peak concurrent T3 never exceeds safe cap (no 15-process storm)",
    rep1.rawRounds.every(r => r.processes.peakConcurrentT3 <= MAX_SAFE_CONCURRENCY),
  )
  check(
    "warm candidate reduces process starts and direct calls vs warm baseline",
    warmCand.every((c, i) => (c.processStarts.median ?? 999) < (warmBase[i]!.processStarts.median ?? 0) && c.totals.directCalls < warmBase[i]!.totals.directCalls),
  )
  check(
    "fallback round accounts fallbacks with zero discrepancies",
    fbSumm.length > 0 && fbSumm.every(s => s.totals.fallbacks > 0 && s.totals.discrepancies === 0),
  )
  check(
    "intervening transitions reported separately from discrepancies",
    warmCand.every(s => s.totals.interveningTransitions > 0 && s.totals.discrepancies === 0),
  )

  const text = formatReport(rep1)
  check(
    "formatted report anonymizes hosts, projects, and threads",
    text.includes("host-1") && text.includes("project-1") && !text.includes("offline-rent-1") && !text.includes("proj-alpha") && !text.includes("offline-h1-t01"),
  )
}

if (failed) {
  console.error(`\n${failed} benchmark test(s) failed.`)
  process.exit(1)
}
console.log("\nAll rent-status-benchmark tests passed.")
