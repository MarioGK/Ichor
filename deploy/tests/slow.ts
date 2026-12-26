/** Pure slowness, silent-end, and signs-of-life checks for quest 53. */
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { Happened, Project, Proof, Quest, QuestState, Run, Task } from "../../src/types.ts"

const ownHome = !process.env.ICHOR_SLOW_SUB
if (ownHome) {
  const tmp = mkdtempSync(join(tmpdir(), "ichor-slow-"))
  try {
    const r = Bun.spawnSync([process.execPath, import.meta.path], {
      env: {
        ...process.env,
        HOME: tmp,
        ICHOR_HOME: tmp,
        T3CODE_HOME: join(tmp, ".t3"),
        ICHOR_TEST: "1",
        ICHOR_SLOW_SUB: "1",
      },
      stdout: "inherit",
      stderr: "inherit",
    })
    rmSync(tmp, { recursive: true, force: true })
    process.exit(r.exitCode ?? 1)
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

const home = process.env.ICHOR_HOME!
process.env.ICHOR_TEST = "1"

const {
  OWNER_ENDED_TWICE,
  OWNER_SLOW_FIXED,
  OWNER_SLOW_USUAL,
  endedStepKey,
  endedTwice,
  held,
  heldStep,
  isCaseHeld,
  limitOf,
  limitWords,
  ownerSlowLine,
  quietFor,
  readLife,
  slowSteps,
  slowTiming,
  usualOf,
} = await import("../../src/slow.ts")
const { HOUR, replacedWhy } = await import("../../src/clock.ts")
const { caseLookingLine } = await import("../../src/slow-words.ts")
const { save } = await import("../../src/store.ts")
const t3 = await import("../../src/t3.ts")

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const MIN = 60_000
const T0 = 1_700_000_000_000

const mkRun = (id: string, started: number, ended?: number, extra: Partial<Run> = {}): Run => ({
  server: "local",
  thread: id,
  link: `t3://${id}`,
  model: "claude/opus:high",
  started,
  ...(ended !== undefined && { ended }),
  ...extra,
})

const mkQuest = (id: string, over: Partial<Quest> = {}): Quest => ({
  id,
  n: 1,
  project: "p1",
  title: "Test quest",
  goal: "Test goal",
  state: "working",
  round: 1,
  at: T0,
  ...over,
})

const mkTask = (id: string, quest: string, n: number, over: Partial<Task> = {}): Task => ({
  id,
  quest,
  n,
  title: `Task ${n}`,
  brief: "Do work",
  role: "builder",
  after: [],
  state: "done",
  tries: 1,
  ...over,
})

// 0. Static constraint check: src/slow.ts imports none of quests, god, or stuck.
  const slowSrc = readFileSync(join(import.meta.dir, "../../src/slow.ts"), "utf8")
  need(!/from\s+["']\.\/(quests|god|stuck)\.ts["']/.test(slowSrc), "src/slow.ts must not import quests.ts, god.ts, or stuck.ts")

  // Verify slowTiming defaults match the specification and sit below HOUR.
  need(slowTiming.factor === 3, "factor must be 3")
  need(slowTiming.leastMs === 10 * MIN, "leastMs must be 10 minutes")
  need(slowTiming.fixedMs.plan === 10 * MIN, "plan fixed limit must be 10 minutes")
  need(slowTiming.fixedMs.build === 20 * MIN, "build fixed limit must be 20 minutes")
  need(slowTiming.fixedMs.repair === 20 * MIN, "repair fixed limit must be 20 minutes")
  need(slowTiming.fixedMs.check === 20 * MIN, "check fixed limit must be 20 minutes")
  need(slowTiming.fixedMs.judge === 14 * MIN, "judge fixed limit must be 14 minutes")
  need(slowTiming.fixedMs.prepare === 20 * MIN, "prepare fixed limit must be 20 minutes")
  need(slowTiming.scoutMs === 90 * MIN, "scout fixed limit must be 90 minutes")
  need(slowTiming.fixedMs.plan < HOUR.plan, "plan fixed limit must be below HOUR.plan")
  need(slowTiming.fixedMs.build < HOUR.write, "build fixed limit must be below HOUR.write")
  need(slowTiming.fixedMs.repair < HOUR.write, "repair fixed limit must be below HOUR.write")
  need(slowTiming.fixedMs.judge < HOUR.angel, "judge fixed limit must be below HOUR.angel")
  need(slowTiming.minSamples === 5 && slowTiming.maxSamples === 30, "sample bounds must be 5..30")
  need(slowTiming.lookMs === 60_000 && slowTiming.cacheMs === 10 * MIN, "look/cache timings must be 60s / 10m")
  need(slowTiming.quietMs === 20 * MIN && slowTiming.holdMs === 10 * MIN, "quiet/hold timings must be 20m / 10m")

  // 1. usualOf & limitOf: 4 runs -> fixed limit and no usual; 5 runs -> median; >30 runs -> newest 30 only; caps & scout.
  {
    const q1 = mkQuest("q1", { project: "p1", state: "delivered" })
    const four = [10, 20, 30, 40].map((m, i) =>
      mkTask(`t-${i}`, "q1", i + 1, { run: mkRun(`r-${i}`, T0 + i * 100 * MIN, T0 + (i * 100 + m) * MIN) }),
    )
    need(usualOf("build", "p1", [q1], four) === undefined, "4 runs must return undefined")
    const lim4 = limitOf("build", usualOf("build", "p1", [q1], four))
    need(!lim4.fromHistory && lim4.ms === 20 * MIN && lim4.usual === undefined, `4 runs must use fixed limit 20m, got ${JSON.stringify(lim4)}`)

    const five = [...four, mkTask("t-4", "q1", 5, { run: mkRun("r-4", T0 + 500 * MIN, T0 + 550 * MIN) })]
    const u5 = usualOf("build", "p1", [q1], five)
    need(u5 && u5.count === 5 && u5.median === 30 * MIN, `Median of [10,20,30,40,50]m must be 30m (count 5), got ${JSON.stringify(u5)}`)
    const lim5 = limitOf("build", u5)
    need(!lim5.fromHistory && lim5.ms === 20 * MIN && lim5.usual === 30 * MIN && lim5.count === 5, `Usual 30m build must cap at 20m with fromHistory false, got ${JSON.stringify(lim5)}`)

    // Usual 12m build -> capped at 20m, fromHistory still true because 12 < 20.
    const lim12 = limitOf("build", { median: 12 * MIN, count: 6 })
    need(lim12.fromHistory && lim12.ms === 20 * MIN && lim12.usual === 12 * MIN && lim12.count === 6,
      `Usual 12m build must give 20m with fromHistory true, got ${JSON.stringify(lim12)}`)

    // Usual 20m build -> at limit -> fromHistory false.
    const lim20 = limitOf("build", { median: 20 * MIN, count: 7 })
    need(!lim20.fromHistory && lim20.ms === 20 * MIN && lim20.usual === 20 * MIN && lim20.count === 7,
      `Usual 20m build must give 20m with fromHistory false, got ${JSON.stringify(lim20)}`)

    // Usual 25m build -> above limit -> 20m, fromHistory false, keeps usual & count, new limitWords.
    const lim25 = limitOf("build", { median: 25 * MIN, count: 8 })
    need(!lim25.fromHistory && lim25.ms === 20 * MIN && lim25.usual === 25 * MIN && lim25.count === 8,
      `Usual 25m build must give 20m with fromHistory false, got ${JSON.stringify(lim25)}`)
    const words25 = limitWords(lim25)
    need(words25 === "The limit of 20 minutes has passed (usual here: 25 minutes, from 8 runs)",
      `Unexpected capped limitWords: ${words25}`)
    need(!words25.startsWith("usual here:"), `Capped limitWords must not start with 'usual here:': ${words25}`)
    need(caseLookingLine({ what: "slow", line: words25 }) === OWNER_SLOW_FIXED,
      `caseLookingLine for capped limitWords must be OWNER_SLOW_FIXED`)

    // Plan and judge caps; check and prepare stay uncapped; scout keeps 90m and uncapped 3x usual.
    const limPlan = limitOf("plan", { median: 8 * MIN, count: 5 })
    need(limPlan.fromHistory && limPlan.ms === 10 * MIN, `Usual 8m plan must cap at 10m with fromHistory true, got ${JSON.stringify(limPlan)}`)
    const limPlanHigh = limitOf("plan", { median: 10 * MIN, count: 5 })
    need(!limPlanHigh.fromHistory && limPlanHigh.ms === 10 * MIN, `Usual 10m plan must have fromHistory false, got ${JSON.stringify(limPlanHigh)}`)
    const limJudge = limitOf("judge", { median: 8 * MIN, count: 5 })
    need(limJudge.fromHistory && limJudge.ms === 14 * MIN, `Usual 8m judge must cap at 14m with fromHistory true, got ${JSON.stringify(limJudge)}`)
    const limJudgeHigh = limitOf("judge", { median: 15 * MIN, count: 5 })
    need(!limJudgeHigh.fromHistory && limJudgeHigh.ms === 14 * MIN, `Usual 15m judge must have fromHistory false, got ${JSON.stringify(limJudgeHigh)}`)
    const limCheck = limitOf("check", { median: 15 * MIN, count: 5 })
    need(limCheck.fromHistory && limCheck.ms === 45 * MIN, `check must remain uncapped at 3x usual, got ${JSON.stringify(limCheck)}`)
    const limPrepare = limitOf("prepare", { median: 15 * MIN, count: 5 })
    need(limPrepare.fromHistory && limPrepare.ms === 45 * MIN, `prepare must remain uncapped at 3x usual, got ${JSON.stringify(limPrepare)}`)
    const limScoutNoHist = limitOf("build", undefined, { scout: true })
    need(!limScoutNoHist.fromHistory && limScoutNoHist.ms === 90 * MIN, `Scout without history must keep 90m, got ${JSON.stringify(limScoutNoHist)}`)
    const limScoutHist = limitOf("build", { median: 40 * MIN, count: 6 }, { scout: true })
    need(limScoutHist.fromHistory && limScoutHist.ms === 120 * MIN, `Scout with 40m usual must keep uncapped 120m, got ${JSON.stringify(limScoutHist)}`)

    // More than 30 runs: 10 old runs of 100m, then 30 newer runs of 12m (with varying values around 12m).
    const many: Task[] = []
    for (let i = 0; i < 10; i++) {
      const s = T0 + i * 200 * MIN
      many.push(mkTask(`old-${i}`, "q1", i + 1, { run: mkRun(`ro-${i}`, s, s + 100 * MIN) }))
    }
    for (let i = 0; i < 30; i++) {
      const s = T0 + (10 + i) * 200 * MIN
      const dur = (10 + (i % 5)) * MIN // 6 each of 10,11,12,13,14 -> median 12m
      many.push(mkTask(`new-${i}`, "q1", 11 + i, { run: mkRun(`rn-${i}`, s, s + dur) }))
    }
    const u30 = usualOf("build", "p1", [q1], many)
    need(u30 && u30.count === 30 && u30.median === 12 * MIN, `Newest 30 runs must ignore 10 older 100m runs and give 12m, got ${JSON.stringify(u30)}`)
  }

  // 2. Runs of another workspace do not count; tasks sent back ('again') do not count; floor is 10 minutes.
  {
    const qOther = mkQuest("q-other", { project: "p2", state: "delivered" })
    const otherTasks = [1, 2, 3, 4, 5, 6].map(i =>
      mkTask(`ot-${i}`, "q-other", i, { run: mkRun(`or-${i}`, T0 + i * 50 * MIN, T0 + (i * 50 + 25) * MIN) }),
    )
    need(usualOf("build", "p1", [qOther], otherTasks) === undefined, "Runs from another workspace must not count")

    // 5 tasks in p1, but task 3 has an 'again' event on its quest -> only 4 valid samples -> undefined.
    const qAgain = mkQuest("q-again", {
      project: "p1",
      state: "delivered",
      events: [{ at: T0 + 10 * MIN, what: "again", n: 3, cause: "fault", why: "check failed" }],
    })
    const tasksWithAgain = [1, 2, 3, 4, 5].map(i =>
      mkTask(`ta-${i}`, "q-again", i, { run: mkRun(`ra-${i}`, T0 + i * 50 * MIN, T0 + (i * 50 + 20) * MIN) }),
    )
    need(usualOf("build", "p1", [qAgain], tasksWithAgain) === undefined, "Task sent back with 'again' must not count as a sample")

    // Add a 6th clean task (and keep task 3 short at 1m) -> median must exclude task 3.
    const sixTasks = [
      ...tasksWithAgain.map(t => (t.n === 3 ? { ...t, run: mkRun("ra-3", T0 + 150 * MIN, T0 + 151 * MIN) } : t)),
      mkTask("ta-6", "q-again", 6, { run: mkRun("ra-6", T0 + 300 * MIN, T0 + 340 * MIN) }),
    ]
    const uClean = usualOf("build", "p1", [qAgain], sixTasks)
    need(uClean && uClean.count === 5 && uClean.median === 20 * MIN, `Expected 5 clean tasks (excluding n=3), got ${JSON.stringify(uClean)}`)

    // Never under 10 minutes: median 2m -> 3 * 2m = 6m -> clamped to 10m.
    const fastTasks = [1, 2, 3, 4, 5].map(i =>
      mkTask(`ft-${i}`, "q1", i, { role: "repair", run: mkRun(`fr-${i}`, T0 + i * 20 * MIN, T0 + (i * 20 + 2) * MIN) }),
    )
    const uFast = usualOf("repair", "p1", [mkQuest("q1", { project: "p1" })], fastTasks)
    need(uFast && uFast.median === 2 * MIN, `Expected 2m median for repair, got ${JSON.stringify(uFast)}`)
    const limFast = limitOf("repair", uFast)
    need(limFast.fromHistory && limFast.ms === 10 * MIN, `Limit must never be under 10m, got ${limFast.ms / MIN}m`)
  }

  // 3. usualOf for plan, check, judge (including short.by dedup), and prepare.
  {
    const planQuests = [1, 2, 3, 4, 5].map(i =>
      mkQuest(`qp-${i}`, {
        project: "p1",
        plan: { summary: "ok", tests: [], risks: [], assumed: [] },
        leader: mkRun(`lp-${i}`, T0 + i * 30 * MIN, T0 + (i * 30 + i * 2) * MIN),
      }),
    )
    // Add one quest whose leader ended without plan being taken -> must not count.
    planQuests.push(mkQuest("qp-no", { project: "p1", leader: mkRun("lp-no", T0, T0 + 99 * MIN) }))
    const uPlan = usualOf("plan", "p1", planQuests, [])
    need(uPlan && uPlan.count === 5 && uPlan.median === 6 * MIN, `Plan usual expected 6m (count 5), got ${JSON.stringify(uPlan)}`)

    // Checks: 5 real checks + 1 unusable check ("Nobody else checked it...") that must not count.
    const qChk = mkQuest("q-chk", { project: "p1" })
    const checks = [1, 2, 3, 4, 5].map(i =>
      mkTask(`ck-${i}`, "q-chk", i, {
        checked: "Checked by another and passed.",
        check: mkRun(`cr-${i}`, T0 + i * 20 * MIN, T0 + (i * 20 + 4) * MIN),
      }),
    )
    checks.push(mkTask("ck-bad", "q-chk", 6, {
      checked: "Nobody else checked it (the helper gave no usable answer); the Angel still tries the whole.",
      check: mkRun("cr-bad", T0 + 200 * MIN, T0 + 290 * MIN),
    }))
    const uCheck = usualOf("check", "p1", [qChk], checks)
    need(uCheck && uCheck.count === 5 && uCheck.median === 4 * MIN, `Check usual expected 4m (count 5), got ${JSON.stringify(uCheck)}`)

    // Judge: 4 delivered quests (one with short.by same thread as judge -> counted once, one with distinct short.by -> both count -> 5 total).
    const sameThread = mkRun("j-same", T0 + 100 * MIN, T0 + 115 * MIN)
    const judgeQuests = [
      mkQuest("qj-1", { state: "delivered", judge: mkRun("j-1", T0, T0 + 10 * MIN) }),
      mkQuest("qj-2", { state: "delivered", judge: mkRun("j-2", T0 + 50 * MIN, T0 + 62 * MIN) }),
      mkQuest("qj-3", { state: "delivered", judge: sameThread, short: { judged: "abc", by: sameThread } }),
      mkQuest("qj-4", {
        state: "delivered",
        judge: mkRun("j-4", T0 + 200 * MIN, T0 + 220 * MIN),
        short: { judged: "def", by: mkRun("j-4-short", T0 + 180 * MIN, T0 + 194 * MIN) },
      }),
      // Stopped without verdict -> must not count.
      mkQuest("qj-stopped", { state: "stopped", judge: mkRun("j-stop", T0 + 300 * MIN, T0 + 399 * MIN) }),
    ]
    const uJudge = usualOf("judge", "p1", judgeQuests, [])
    // Samples: 10, 12, 15, 14, 20 -> sorted [10, 12, 14, 15, 20] -> median 14m, count 5.
    need(uJudge && uJudge.count === 5 && uJudge.median === 14 * MIN, `Judge usual expected 14m (count 5), got ${JSON.stringify(uJudge)}`)

    // Prepare: 5 clean step->next events, plus a step followed by waits(room) that must be ignored, plus a step followed by waits(git) then on.
    const prepQuest = mkQuest("q-prep", {
      events: [
        { at: T0, what: "step", step: "branch" },
        { at: T0 + 2 * MIN, what: "leader" },
        { at: T0 + 10 * MIN, what: "step", step: "start" },
        { at: T0 + 14 * MIN, what: "begun", n: 1 },
        { at: T0 + 20 * MIN, what: "step", step: "join" },
        { at: T0 + 21 * MIN, what: "waits", cause: "room", why: "All servers are full." },
        { at: T0 + 120 * MIN, what: "on" }, // room wait must NOT pollute prepare median
        { at: T0 + 130 * MIN, what: "step", step: "join" },
        { at: T0 + 131 * MIN, what: "waits", cause: "git", why: "git busy" },
        { at: T0 + 136 * MIN, what: "on" }, // git wait skipped -> 6m
        { at: T0 + 140 * MIN, what: "step", step: "start" },
        { at: T0 + 148 * MIN, what: "judge" },
        { at: T0 + 150 * MIN, what: "step", step: "send" },
        { at: T0 + 160 * MIN, what: "delivered" },
      ],
    })
    const uPrep = usualOf("prepare", "p1", [prepQuest], [])
    // Samples: 2, 4, 6, 8, 10 -> median 6m, count 5.
    need(uPrep && uPrep.count === 5 && uPrep.median === 6 * MIN, `Prepare usual expected 6m (count 5), got ${JSON.stringify(uPrep)}`)
  }

  // 4. slowSteps: agent clocks, prepare waits/wants/proofs/git, and all never-cases.
  {
    const now = T0 + 120 * MIN
    const noUsual = () => undefined

    // Agent run clock uses now - run.started (not quest.at, so earlier waiting does not count).
    const qBuild = mkQuest("qb", { at: T0, state: "working" })
    const tFresh = mkTask("tb1", "qb", 1, { state: "running", run: mkRun("thr-1", now - 15 * MIN) })
    need(slowSteps(qBuild, [tFresh], noUsual, now).length === 0, "15m build under 20m fixed limit must not fire")

    const tSlow = mkTask("tb2", "qb", 2, { state: "running", run: mkRun("thr-2", now - 25 * MIN) })
    const tAsked: Task = { ...tFresh, run: { ...tFresh.run!, asked: { state: "sent", since: now - 25 * MIN } } }
    need(slowSteps(qBuild, [tAsked], noUsual, now)[0]?.since === now - 25 * MIN, "to be asked for its answer must give a builder no new time")
    const resBuild = slowSteps(qBuild, [tFresh, tSlow], noUsual, now)
    need(resBuild.length === 1, `Expected 1 slow step, got ${resBuild.length}`)
    need(
      resBuild[0]!.kind === "build" && resBuild[0]!.n === 2 && resBuild[0]!.thread === "thr-2"
        && resBuild[0]!.server === "local" && resBuild[0]!.limit === 20 * MIN
        && !resBuild[0]!.fromHistory && resBuild[0]!.key === "build:thr-2",
      `Unexpected slow build step: ${JSON.stringify(resBuild[0])}`,
    )

    // Scout keeps 90m fixed limit and uncapped 3x usual.
    const tScoutOk = mkTask("ts1", "qb", 5, { role: "scout", state: "running", run: mkRun("thr-s1", now - 30 * MIN) })
    need(slowSteps(qBuild, [tScoutOk], noUsual, now).length === 0, "30m scout under 90m fixed limit must not fire")
    const tScoutSlow = mkTask("ts2", "qb", 6, { role: "scout", state: "running", run: mkRun("thr-s2", now - 95 * MIN) })
    const resScout = slowSteps(qBuild, [tScoutSlow], noUsual, now)
    need(resScout.length === 1 && resScout[0]!.kind === "build" && resScout[0]!.limit === 90 * MIN && !resScout[0]!.fromHistory,
      `95m scout must fire at 90m fixed limit: ${JSON.stringify(resScout[0])}`)
    const tScoutHistOk = mkTask("ts3", "qb", 7, { role: "scout", state: "running", run: mkRun("thr-s3", now - 100 * MIN) })
    need(slowSteps(qBuild, [tScoutHistOk], { build: { median: 40 * MIN, count: 6 } }, now).length === 0,
      "100m scout with 40m usual (120m limit) must not fire")

    // With history: repair usual 15m -> capped at 20m (15 < 20 so fromHistory true); build usual 25m -> 20m (fromHistory false).
    const tRep = mkTask("tr1", "qb", 3, { role: "repair", state: "running", run: mkRun("thr-rep", now - 22 * MIN) })
    const resRep = slowSteps(qBuild, [tRep], { repair: { median: 15 * MIN, count: 8 } }, now)
    need(
      resRep.length === 1 && resRep[0]!.kind === "repair" && resRep[0]!.limit === 20 * MIN
        && resRep[0]!.fromHistory && resRep[0]!.usual === 15 * MIN && resRep[0]!.count === 8
        && resRep[0]!.key === "repair:thr-rep",
      `Unexpected slow repair step: ${JSON.stringify(resRep[0])}`,
    )
    const resBuild25 = slowSteps(qBuild, [tSlow], { build: { median: 25 * MIN, count: 8 } }, now)
    need(
      resBuild25.length === 1 && resBuild25[0]!.limit === 20 * MIN && !resBuild25[0]!.fromHistory
        && resBuild25[0]!.usual === 25 * MIN && resBuild25[0]!.count === 8
        && limitWords(resBuild25[0]!) === "The limit of 20 minutes has passed (usual here: 25 minutes, from 8 runs)",
      `Unexpected build step with usual 25m: ${JSON.stringify(resBuild25[0])}`,
    )

    // Check, plan, judge slow steps.
    const tChk = mkTask("tc1", "qb", 4, { state: "running", run: mkRun("b", T0, T0 + 5 * MIN), check: mkRun("thr-chk", now - 25 * MIN) })
    const resChk = slowSteps(qBuild, [tChk], noUsual, now)
    need(resChk.length === 1 && resChk[0]!.kind === "check" && resChk[0]!.key === "check:thr-chk", "Slow check must fire at 25m > 20m")

    const qPlanOk = mkQuest("qp-ok", { state: "planning", leader: mkRun("thr-plan-ok", now - 9 * MIN) })
    need(slowSteps(qPlanOk, [], noUsual, now).length === 0, "9m plan under 10m fixed limit must not fire")
    const qPlan = mkQuest("qp", { state: "planning", leader: mkRun("thr-plan", now - 11 * MIN) })
    const resPlan = slowSteps(qPlan, [], noUsual, now)
    need(resPlan.length === 1 && resPlan[0]!.kind === "plan" && resPlan[0]!.limit === 10 * MIN && resPlan[0]!.key === "plan:thr-plan", "Slow plan must fire at 11m > 10m")

    const qJudgeOk = mkQuest("qj-ok", { state: "judging", judge: mkRun("thr-j-ok", now - 13 * MIN) })
    need(slowSteps(qJudgeOk, [], noUsual, now).length === 0, "13m judge under 14m fixed limit must not fire")
    const qJudge = mkQuest("qj", { state: "judging", judge: mkRun("thr-j", now - 15 * MIN) })
    const resJudge = slowSteps(qJudge, [], noUsual, now)
    need(resJudge.length === 1 && resJudge[0]!.kind === "judge" && resJudge[0]!.limit === 14 * MIN && resJudge[0]!.key === "judge:thr-j", "Slow judge must fire at 15m > 14m")

    // Prepare: does NOT count while waiting for room, quest, owner, limit, quest.wants, or running/waiting proof.
    const evAt = now - 30 * MIN
    for (const cause of ["room", "quest", "owner", "limit"] as const) {
      const qWait = mkQuest(`qw-${cause}`, {
        state: "working",
        events: [{ at: evAt, what: "waits", cause, why: "waiting" }],
      })
      need(slowSteps(qWait, [], noUsual, now).length === 0, `Prepare must not count while waiting for ${cause}`)
    }
    const qWants = mkQuest("q-wants", {
      state: "planning",
      wants: { tier: "leader", model: "a/b", models: [{ model: "c/d" }] },
      events: [{ at: evAt, what: "step", step: "start" }],
    })
    need(slowSteps(qWants, [], noUsual, now).length === 0, "Prepare must not count while quest.wants is set")

    for (const st of ["waits", "runs"] as const) {
      const proof: Proof = { id: "pr1", what: { run: "bun test" }, state: st }
      const qProof = mkQuest(`q-pr-${st}`, { state: "judging", proofs: [proof], events: [{ at: evAt, what: "step", step: "join" }] })
      need(slowSteps(qProof, [], noUsual, now).length === 0, `Prepare must not count while quest proof has state ${st}`)

      const qTaskProof = mkQuest(`q-tpr-${st}`, { state: "working", events: [{ at: evAt, what: "step", step: "join" }] })
      const tProof = mkTask("tp1", qTaskProof.id, 1, { state: "waiting", proofs: [proof] })
      need(slowSteps(qTaskProof, [tProof], noUsual, now).length === 0, `Prepare must not count while task proof has state ${st}`)
    }

    // Finished proofs (ok/bad/none) do NOT suppress prepare.
    const qDoneProof = mkQuest("q-pr-ok", {
      state: "judging",
      proofs: [{ id: "pr2", what: { run: "bun test" }, state: "ok" }],
      events: [{ at: evAt, what: "step", step: "join" }],
    })
    const resPrepOk = slowSteps(qDoneProof, [], noUsual, now)
    need(resPrepOk.length === 1 && resPrepOk[0]!.kind === "prepare" && resPrepOk[0]!.key === `prepare:${evAt}`, "Prepare must fire when proofs are done")

    // Prepare DOES count for wait with cause 'git' and wait without a cause.
    const qGit = mkQuest("q-git", {
      state: "pushing",
      events: [{ at: evAt, what: "waits", cause: "git", why: "git lock" }],
    })
    const resGit = slowSteps(qGit, [], noUsual, now)
    need(resGit.length === 1 && resGit[0]!.kind === "prepare" && resGit[0]!.since === evAt && resGit[0]!.key === `prepare:${evAt}`, "Prepare must count during git wait")

    const qNoCause = mkQuest("q-nocause", {
      state: "posted",
      events: [{ at: evAt, what: "waits", why: "The servers are being measured." }],
    })
    const resNoCause = slowSteps(qNoCause, [], noUsual, now)
    need(resNoCause.length === 1 && resNoCause[0]!.kind === "prepare", "Prepare must count during wait without a cause")

    // Stale quest.behind without an open 'quest' wait does not suppress prepare.
    const qBehindNoWait = mkQuest("q-behind-nowait", {
      state: "working",
      behind: [99],
      events: [{ at: evAt, what: "step", step: "join" }],
    })
    const resBehindNoWait = slowSteps(qBehindNoWait, [], noUsual, now)
    need(resBehindNoWait.length === 1 && resBehindNoWait[0]!.kind === "prepare", "Prepare must count when quest.behind is set without an open quest wait")

    // Active (non-slow) agent suppresses prepare even if last event was long ago.
    const qWithAgent = mkQuest("q-agent", {
      state: "planning",
      leader: mkRun("thr-ok", now - 5 * MIN),
      events: [{ at: evAt, what: "step", step: "start" }],
    })
    need(slowSteps(qWithAgent, [], noUsual, now).length === 0, "Prepare must not fire while an agent is running")

    // Never-cases: asking, push?, paused, delivered, stopped, stuck, going, and archived workspaces.
    const neverStates: QuestState[] = ["asking", "push?", "paused", "delivered", "stopped", "stuck", "going"]
    for (const st of neverStates) {
      const qNever = mkQuest(`q-never-${st}`, {
        state: st,
        leader: mkRun(`l-${st}`, T0),
        judge: mkRun(`j-${st}`, T0),
        events: [{ at: T0, what: "step", step: "branch" }],
      })
      const tNever = mkTask(`t-never-${st}`, qNever.id, 1, { state: "running", run: mkRun(`r-${st}`, T0) })
      need(slowSteps(qNever, [tNever], noUsual, now).length === 0, `State ${st} must never produce a slow step`)
    }
    const qArch = mkQuest("q-arch", { state: "working", events: [{ at: T0, what: "step", step: "join" }] })
    const tArch = mkTask("t-arch", "q-arch", 1, { state: "running", run: mkRun("r-arch", T0) })
    need(slowSteps(qArch, [tArch], noUsual, now, true).length === 0, "Archived workspace (boolean) must never produce a slow step")
    need(slowSteps(qArch, [tArch], noUsual, now, { archived: T0 }).length === 0, "Archived workspace (project) must never produce a slow step")
  }

  // 5. endedTwice: every cause, resets by each real result, limit neither counts nor resets, plan validation excluded.
  {
    // Every cause & real event shapes:
    // - leader lost (answer + server), with limit in between (neither counts nor resets)
    // - task again (only n, answer + inferred server from old event without cause)
    // - check lost (who: check, n, answer + answer)
    // - judge lost (who: judge, server + answer)
    const evs: Happened[] = [
      { at: T0 + 1 * MIN, what: "lost", who: "leader", cause: "answer", why: "The Leader made no plan: empty" },
      { at: T0 + 2 * MIN, what: "lost", who: "leader", cause: "limit", why: "The model reached its limit." },
      { at: T0 + 3 * MIN, what: "lost", who: "leader", cause: "server", why: "Server did not answer." },
      { at: T0 + 4 * MIN, what: "again", n: 1, cause: "answer", why: "It ended without a result." },
      { at: T0 + 5 * MIN, what: "lost", who: "task", n: 1, why: "The server did not answer for three minutes." }, // old event: inferCause -> server
      { at: T0 + 6 * MIN, what: "lost", who: "check", n: 2, cause: "answer", why: "The helper gave no usable answer." },
      { at: T0 + 7 * MIN, what: "lost", who: "check", n: 2, why: "No usable answer." }, // inferCause -> answer
      { at: T0 + 8 * MIN, what: "lost", who: "judge", cause: "server", why: "Lost server" },
      { at: T0 + 9 * MIN, what: "lost", who: "judge", cause: "answer", why: "Angel gave no verdict" },
    ]
    const cases = endedTwice(mkQuest("q-e1", { events: evs }), [])
    need(cases.length === 4, `Expected 4 endedTwice cases, got ${cases.length}: ${JSON.stringify(cases)}`)
    const byStep = new Map(cases.map(c => [c.n === undefined ? c.step : `${c.step}:${c.n}`, c]))

    const cLeader = byStep.get("leader")!
    need(
      cLeader.causes[0] === "answer" && cLeader.causes[1] === "server"
        && cLeader.at === T0 + 3 * MIN && cLeader.key === `leader:${T0 + 1 * MIN}`
        && cLeader.reasons[0] === "The Leader made no plan: empty" && cLeader.reasons[1] === "Server did not answer.",
      `Unexpected leader case: ${JSON.stringify(cLeader)}`,
    )
    const cTask = byStep.get("task:1")!
    need(
      cTask.n === 1 && cTask.causes[0] === "answer" && cTask.causes[1] === "server"
        && cTask.at === T0 + 5 * MIN && cTask.key === `task:1:${T0 + 4 * MIN}`,
      `Unexpected task case: ${JSON.stringify(cTask)}`,
    )
    const cCheck = byStep.get("check:2")!
    need(
      cCheck.n === 2 && cCheck.causes[0] === "answer" && cCheck.causes[1] === "answer"
        && cCheck.at === T0 + 7 * MIN && cCheck.key === `check:2:${T0 + 6 * MIN}`,
      `Unexpected check case: ${JSON.stringify(cCheck)}`,
    )
    const cJudge = byStep.get("judge")!
    need(
      cJudge.causes[0] === "server" && cJudge.causes[1] === "answer"
        && cJudge.at === T0 + 9 * MIN && cJudge.key === `judge:${T0 + 8 * MIN}`,
      `Unexpected judge case: ${JSON.stringify(cJudge)}`,
    )

    // Resets by each kind of real result: planned, passed, back, done, again(fault), again(merge), resumed, stopped.
    const resetTests: [string, Happened[]][] = [
      ["planned resets leader", [
        { at: T0 + 1, what: "lost", who: "leader", cause: "answer", why: "empty" },
        { at: T0 + 2, what: "planned" },
        { at: T0 + 3, what: "lost", who: "leader", cause: "answer", why: "empty" },
      ]],
      ["passed resets judge", [
        { at: T0 + 1, what: "lost", who: "judge", cause: "answer", why: "empty" },
        { at: T0 + 2, what: "passed" },
        { at: T0 + 3, what: "lost", who: "judge", cause: "answer", why: "empty" },
      ]],
      ["back resets judge", [
        { at: T0 + 1, what: "lost", who: "judge", cause: "server", why: "down" },
        { at: T0 + 2, what: "back", cause: "fault", why: "bug" },
        { at: T0 + 3, what: "lost", who: "judge", cause: "server", why: "down" },
      ]],
      ["done resets task and check", [
        { at: T0 + 1, what: "again", n: 1, cause: "answer", why: "empty" },
        { at: T0 + 2, what: "lost", who: "check", n: 1, cause: "answer", why: "empty" },
        { at: T0 + 3, what: "done", n: 1 },
        { at: T0 + 4, what: "again", n: 1, cause: "answer", why: "empty" },
        { at: T0 + 5, what: "lost", who: "check", n: 1, cause: "answer", why: "empty" },
      ]],
      ["again(fault) resets task", [
        { at: T0 + 1, what: "again", n: 1, cause: "answer", why: "empty" },
        { at: T0 + 2, what: "again", n: 1, cause: "fault", why: "tests failed" },
        { at: T0 + 3, what: "again", n: 1, cause: "answer", why: "empty" },
      ]],
      ["again(merge) resets task and judge", [
        { at: T0 + 1, what: "again", n: 1, cause: "answer", why: "empty" },
        { at: T0 + 2, what: "again", n: 1, cause: "merge", why: "conflict" },
        { at: T0 + 3, what: "again", n: 1, cause: "answer", why: "empty" },
        { at: T0 + 4, what: "lost", who: "judge", cause: "server", why: "down" },
        { at: T0 + 5, what: "again", who: "judge", cause: "merge", why: "main moved" },
        { at: T0 + 6, what: "lost", who: "judge", cause: "server", why: "down" },
      ]],
      ["resumed resets all", [
        { at: T0 + 1, what: "lost", who: "leader", cause: "answer", why: "empty" },
        { at: T0 + 2, what: "resumed" },
        { at: T0 + 3, what: "lost", who: "leader", cause: "answer", why: "empty" },
      ]],
      ["stopped resets all", [
        { at: T0 + 1, what: "again", n: 1, cause: "answer", why: "empty" },
        { at: T0 + 2, what: "stopped" },
        { at: T0 + 3, what: "again", n: 1, cause: "answer", why: "empty" },
      ]],
    ]
    for (const [label, events] of resetTests) {
      const got = endedTwice(mkQuest("q-reset", { events }), [])
      need(got.length === 0, `${label}: expected 0 cases, got ${JSON.stringify(got)}`)
    }

    // Plan validation events do not count (the Leader did answer).
    const planValidEvents: Happened[] = [
      { at: T0 + 1, what: "lost", who: "leader", cause: "answer", why: "The plan was too long: 25 tasks" },
      { at: T0 + 2, what: "lost", who: "leader", cause: "answer", why: "The plan had no usable proof: missing run" },
      { at: T0 + 3, what: "lost", who: "leader", cause: "answer", why: "The plan needs changes: too long; no proof" },
      { at: T0 + 4, what: "lost", who: "leader", cause: "answer", why: "The Leader made no plan: empty" },
    ]
    need(endedTwice(mkQuest("q-pv", { events: planValidEvents }), []).length === 0, "Plan validation rejections must not count toward endedTwice")

    // Clock replacements neither count nor reset for leader, task, and judge.
    for (const [who, n] of [["leader", undefined], ["task", 1], ["judge", undefined]] as const) {
      const repWhy = replacedWhy(who)
      const ev = (at: number, why: string): Happened => ({
        at,
        what: "lost",
        who,
        ...(n !== undefined && { n }),
        cause: "answer",
        why,
      })
      need(
        endedTwice(mkQuest(`q-clk-1-${who}`, { events: [ev(T0 + 1, repWhy), ev(T0 + 2, "Empty answer")] })).length === 0,
        `${who}: one clock replacement plus one real silent end must not form a case`,
      )
      need(
        endedTwice(mkQuest(`q-clk-2-${who}`, { events: [ev(T0 + 1, "Empty answer"), ev(T0 + 2, repWhy)] })).length === 0,
        `${who}: one real silent end plus one clock replacement must not form a case`,
      )
      const twoReal = endedTwice(mkQuest(`q-clk-3-${who}`, {
        events: [ev(T0 + 1, "First silent end"), ev(T0 + 2, repWhy), ev(T0 + 3, "Second silent end")],
      }))
      need(
        twoReal.length === 1 && twoReal[0]!.step === who && twoReal[0]!.reasons[0] === "First silent end" && twoReal[0]!.reasons[1] === "Second silent end",
        `${who}: clock replacement between two real silent ends must neither count nor reset: ${JSON.stringify(twoReal)}`,
      )
    }
    need(
      endedTwice(mkQuest("q-clk-oldnum", {
        events: [
          { at: T0 + 1, what: "lost", who: "task", n: 2, cause: "answer", why: "It took longer than 45 minutes, so another one goes on with it." },
          { at: T0 + 2, what: "again", n: 2, cause: "answer", why: "No JSON" },
        ],
      })).length === 0,
      "Clock replacement with any minute count must be skipped by endedTwice",
    )

    // 6. held: true for answer on non-check < 10m; false for >= 10m, server, or check.
    need(held(cJudge, cJudge.at + 5 * MIN), "held must be true for judge ending with answer < 10m ago")
    need(!held(cJudge, cJudge.at + 10 * MIN), "held must be false at 10m")
    need(!held(cLeader, cLeader.at + 1 * MIN), "held must be false when second end has cause server")
    need(!held(cTask, cTask.at + 1 * MIN), "held must be false for task when second end has cause server")
    need(!held(cCheck, cCheck.at + 1 * MIN), "held must be false for check even when cause is answer")
    const taskAnswer = { ...cTask, causes: ["server", "answer"] as ["server", "answer"] }
    need(held(taskAnswer, taskAnswer.at + 9 * MIN), "held must be true for task when second end is answer < 10m")

    // 6b. Pure stored-data hold (isCaseHeld / heldStep): without decision, with decision, with open question, after 10m, and twiceReset.
    const twiceEvents: Happened[] = [
      { at: T0 + 1 * MIN, what: "again", n: 1, cause: "answer", why: "It ended without a result." },
      { at: T0 + 2 * MIN, what: "again", n: 1, cause: "answer", why: "It ended without a result." },
    ]
    const qNoDecision = mkQuest("q-hold-raw", { state: "working", events: twiceEvents })
    const cNoDecision = endedTwice(qNoDecision)[0]!
    need(cNoDecision.key === `task:1:${T0 + 1 * MIN}`, `Unexpected twice key: ${cNoDecision.key}`)

    // Without a decision (not yet in looked): held < 10m, released at >= 10m.
    need(isCaseHeld(qNoDecision, cNoDecision, cNoDecision.at + 5 * MIN), "Unseen key must be held before 10m")
    need(heldStep(qNoDecision, "task", 1, cNoDecision.at + 5 * MIN)?.key === cNoDecision.key, "heldStep must find unseen held task")
    need(!isCaseHeld(qNoDecision, cNoDecision, cNoDecision.at + 10 * MIN), "Unseen key must not be held after 10m")
    need(heldStep(qNoDecision, "task", 1, cNoDecision.at + 10 * MIN) === undefined, "heldStep must release after 10m")

    // While God is looking (key in looked AND active help.case): held < 10m, released at >= 10m.
    const twiceCase = {
      what: "twice" as const,
      key: cNoDecision.key,
      step: "task" as const,
      n: 1,
      since: cNoDecision.at,
      line: "stopped twice without a result (answer, answer)",
      reasons: cNoDecision.reasons,
      causes: cNoDecision.causes,
    }
    const qLooking = mkQuest("q-hold-look", {
      state: "working",
      events: twiceEvents,
      looked: [cNoDecision.key],
      help: { state: "looking", n: 1, reasons: [], total: 0, case: twiceCase },
    })
    need(isCaseHeld(qLooking, cNoDecision, cNoDecision.at + 5 * MIN), "Active looking case must stay held before 10m")
    need(!isCaseHeld(qLooking, cNoDecision, cNoDecision.at + 10 * MIN), "Active looking case must release at 10m")

    // With a decision (key in looked, help.case cleared): NOT held even right away.
    const qDecided = mkQuest("q-hold-decided", {
      state: "working",
      events: twiceEvents,
      looked: [cNoDecision.key],
      help: { state: "looking", n: 1, reasons: [], total: 0 },
    })
    need(!isCaseHeld(qDecided, cNoDecision, cNoDecision.at + 1 * MIN), "Decided key must not be held")
    need(heldStep(qDecided, "task", 1, cNoDecision.at + 1 * MIN) === undefined, "heldStep must be undefined after decision")

    // With an open question for this key: stays held BEFORE 10m AND AFTER 10m!
    const qOpenQuestion = mkQuest("q-hold-asked", {
      state: "working",
      events: twiceEvents,
      looked: [cNoDecision.key],
      help: { state: "asked", n: 1, reasons: [], total: 0, question: "Try with smaller scope? Yes or no.", case: twiceCase },
    })
    need(isCaseHeld(qOpenQuestion, cNoDecision, cNoDecision.at + 5 * MIN), "Open question must stay held before 10m")
    need(isCaseHeld(qOpenQuestion, cNoDecision, cNoDecision.at + 60 * MIN), "Open question must stay held even after 10m")
    need(heldStep(qOpenQuestion, "task", 1, cNoDecision.at + 60 * MIN)?.key === cNoDecision.key, "heldStep must keep open question held after 10m")

    // With pending 'smaller' waiting for other tasks: stays held even after 10m.
    const qPendingSmaller = mkQuest("q-hold-smaller", {
      state: "working",
      events: twiceEvents,
      looked: [cNoDecision.key],
      help: {
        state: "looking",
        n: 1,
        reasons: [],
        total: 0,
        case: twiceCase,
        pending: { n: 1, do: "smaller", text: "Split task 1" },
      },
    })
    need(isCaseHeld(qPendingSmaller, cNoDecision, cNoDecision.at + 60 * MIN), "Pending smaller must stay held until other tasks finish")

    // Non-held cases (server cause, check step) are never held by isCaseHeld.
    need(!isCaseHeld(qNoDecision, cLeader, cLeader.at + 1 * MIN), "server second end must not be held by isCaseHeld")
    need(!isCaseHeld(qNoDecision, cCheck, cCheck.at + 1 * MIN), "check step must not be held by isCaseHeld")

    // twiceReset resets ONLY that step's streak without 'resumed'; two new ends form a new case with a new key.
    const multiEvents: Happened[] = [
      { at: T0 + 1 * MIN, what: "again", n: 1, cause: "answer", why: "e1" },
      { at: T0 + 1 * MIN, what: "again", n: 2, cause: "answer", why: "t2-e1" },
      { at: T0 + 2 * MIN, what: "again", n: 1, cause: "answer", why: "e2" },
    ]
    const qResetOne = mkQuest("q-twice-reset", {
      state: "working",
      events: multiEvents,
      twiceReset: { [endedStepKey("task", 1)]: T0 + 2 * MIN },
    })
    need(endedTwice(qResetOne).length === 0, "twiceReset for task:1 must clear task 1 streak")
    const qResetTask2Second = mkQuest("q-twice-reset-2", {
      state: "working",
      events: [...multiEvents, { at: T0 + 3 * MIN, what: "again", n: 2, cause: "answer", why: "t2-e2" }],
      twiceReset: { [endedStepKey("task", 1)]: T0 + 2 * MIN },
    })
    const afterT2 = endedTwice(qResetTask2Second)
    need(afterT2.length === 1 && afterT2[0]!.step === "task" && afterT2[0]!.n === 2,
      `Resetting task:1 must leave task:2 streak intact: ${JSON.stringify(afterT2)}`)
    const qResetNewPair = mkQuest("q-twice-reset-new", {
      state: "working",
      events: [
        ...multiEvents,
        { at: T0 + 4 * MIN, what: "again", n: 1, cause: "answer", why: "e3" },
        { at: T0 + 5 * MIN, what: "again", n: 1, cause: "answer", why: "e4" },
      ],
      twiceReset: { [endedStepKey("task", 1)]: T0 + 2 * MIN },
    })
    const newPair = endedTwice(qResetNewPair).find(x => x.step === "task" && x.n === 1)
    need(!!newPair && newPair.key === `task:1:${T0 + 4 * MIN}` && newPair.reasons[0] === "e3" && newPair.reasons[1] === "e4",
      `Two new ends after twiceReset must form a new case with a new key: ${JSON.stringify(newPair)}`)
  }

  // 7. limitWords & owner sentences (no digits in any owner sentence).
  {
    const wHist = limitWords({ limit: 93 * MIN, usual: 31 * MIN, count: 12, fromHistory: true })
    need(wHist === "usual here: 31 minutes, from 12 runs", `Unexpected history limitWords: ${wHist}`)
    const wFixed = limitWords({ limit: 20 * MIN, fromHistory: false })
    need(
      wFixed === "There is too little history here to say what is usual; the fixed limit of 20 minutes has passed",
      `Unexpected fixed limitWords: ${wFixed}`,
    )
    const wCapped = limitWords({ limit: 20 * MIN, usual: 25 * MIN, count: 8, fromHistory: false })
    need(
      wCapped === "The limit of 20 minutes has passed (usual here: 25 minutes, from 8 runs)",
      `Unexpected capped limitWords: ${wCapped}`,
    )

    need(ownerSlowLine(true) === "This takes longer than usual, and the God is looking into it.", "Unexpected ownerSlowLine(true)")
    need(ownerSlowLine(false) === "This takes long, and the God is looking into it.", "Unexpected ownerSlowLine(false)")
    need(OWNER_ENDED_TWICE === "An agent stopped twice without a result, and the God is looking into it.", "Unexpected OWNER_ENDED_TWICE")
    for (const sentence of [OWNER_SLOW_USUAL, OWNER_SLOW_FIXED, OWNER_ENDED_TWICE, ownerSlowLine(true), ownerSlowLine(false)]) {
      need(!/\d/.test(sentence), `Owner sentence must never contain a digit: ${sentence}`)
    }
  }

  // 8. quietFor: alive if any < 20m, quiet only when all 3 known and >= 20m, else unknown.
  {
    const now = T0 + 60 * MIN
    need(quietFor({ threadAt: now - 5 * MIN }, now) === "alive", "Young thread alone must be alive")
    need(quietFor({ threadAt: now - 30 * MIN, commitAt: now - 10 * MIN, fileAt: now - 40 * MIN }, now) === "alive", "Any sign < 20m must be alive")
    need(quietFor({ threadAt: now - 30 * MIN, commitAt: now - 25 * MIN, fileAt: now - 20 * MIN }, now) === "quiet", "All 3 signs >= 20m must be quiet")
    need(quietFor({ threadAt: now - 30 * MIN, commitAt: now - 25 * MIN }, now) === "unknown", "Missing fileAt must be unknown, never quiet")
    need(quietFor({ commitAt: now - 30 * MIN, fileAt: now - 25 * MIN }, now) === "unknown", "Missing threadAt must be unknown, never quiet")
    need(quietFor({ threadAt: now - 30 * MIN, fileAt: now - 25 * MIN }, now) === "unknown", "Missing commitAt must be unknown, never quiet")
    need(quietFor({}, now) === "unknown", "All unknown signs must return unknown")
  }

  // 9. t3.look updatedAt + readLife against a real temporary git worktree and against a missing folder.
  {
    save("server", { id: "local", ssh: null, on: true })

    // Install a tiny fake `t3` in T3CODE_HOME so bash -lc picks it up via server-runtime.json.
    const t3Home = process.env.T3CODE_HOME!
    mkdirSync(join(t3Home, "userdata"), { recursive: true })
    mkdirSync(join(t3Home, "runtime", "versions", "test"), { recursive: true })
    writeFileSync(join(t3Home, "userdata", "server-runtime.json"), JSON.stringify({ serverVersion: "test" }))
    const fakeT3 = join(t3Home, "runtime", "versions", "test", "t3")
    const threadUpdated = "2026-12-25T15:30:00.000Z"
    const recentUpdated = new Date(Date.now() - 5_000).toISOString()
    writeFileSync(
      fakeT3,
      `#!/usr/bin/env bash
id="$3"
case "$id" in
  thr-busy) echo '{"thread":{"status":"running","link":"t3://b","updatedAt":"${threadUpdated}","runCount":2},"messages":[]}' ;;
  thr-pending) echo '{"thread":{"status":"idle","link":"t3://p","updatedAt":"${threadUpdated}","pendingRequestCount":1,"runCount":1},"messages":[]}' ;;
  thr-err) echo '{"thread":{"status":"error","link":"t3://e","updatedAt":"${threadUpdated}","runCount":1},"error":"boom","messages":[]}' ;;
  thr-user) echo '{"thread":{"status":"idle","link":"t3://u","updatedAt":"${recentUpdated}","runCount":1},"messages":[{"role":"user","text":"hi"}]}' ;;
  thr-done) echo '{"thread":{"status":"completed","link":"t3://d","updatedAt":"${threadUpdated}","runCount":3},"messages":[{"role":"assistant","text":"ok"}]}' ;;
  *) echo "thread no longer available" >&2; exit 1 ;;
esac
`,
    )
    chmodSync(fakeT3, 0o755)

    for (const [tid, wantState, wantAt] of [
      ["thr-busy", "busy", threadUpdated],
      ["thr-pending", "asks", threadUpdated],
      ["thr-err", "failed", threadUpdated],
      ["thr-user", "busy", recentUpdated],
      ["thr-done", "done", threadUpdated],
      ["thr-gone", "failed", undefined],
    ] as const) {
      const l = await t3.look(mkRun(tid, T0))
      need(l.state === wantState && l.updatedAt === wantAt, `t3.look(${tid}) expected (${wantState}, ${wantAt}), got ${JSON.stringify(l)}`)
      if (tid === "thr-pending") {
        need(
          l.pendingRequestCount === 1
            && Array.isArray(l.pendingQuestionRequestIds) && l.pendingQuestionRequestIds.length === 0
            && !l.approval
            && l.why === "The agent waits for an answer that Ichor cannot read.",
          `t3.look(thr-pending) unexpected asks details: ${JSON.stringify(l)}`,
        )
      }
    }

    // Build a real temporary git clone at $HOME/ichor/projects/proj-life and a linked worktree for branch ichor/q53-wt.
    const projId = "proj-life"
    const repoDir = join(home, "ichor", "projects", projId)
    const wtDir = join(home, "wt-q53")
    mkdirSync(repoDir, { recursive: true })

    const gitEnv = {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.com",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.com",
    }
    const gitRun = (cwd: string, args: string[], extraEnv: Record<string, string> = {}) => {
      const r = Bun.spawnSync(["git", ...args], { cwd, env: { ...gitEnv, ...extraEnv }, stdout: "pipe", stderr: "pipe" })
      need(r.exitCode === 0, `git ${args.join(" ")} failed: ${r.stderr.toString()}`)
    }

    const commitSec = 1_700_050_000
    gitRun(repoDir, ["init", "-b", "main"])
    writeFileSync(join(repoDir, "README.md"), "hello\n")
    gitRun(repoDir, ["add", "."])
    gitRun(repoDir, ["commit", "-m", "init"], {
      GIT_AUTHOR_DATE: `${commitSec - 3600} +0000`,
      GIT_COMMITTER_DATE: `${commitSec - 3600} +0000`,
    })
    gitRun(repoDir, ["worktree", "add", "-b", "ichor/q53-wt", wtDir])
    writeFileSync(join(wtDir, "src.ts"), "export const x = 1\n")
    gitRun(wtDir, ["add", "."])
    gitRun(wtDir, ["commit", "-m", "work"], {
      GIT_AUTHOR_DATE: `${commitSec} +0000`,
      GIT_COMMITTER_DATE: `${commitSec} +0000`,
    })

    // Set known mtimes: older README.md, newer src.ts, and EVEN NEWER files in node_modules/ that must be ignored!
    const oldTime = new Date(1_700_050_000_000)
    const workFileTime = new Date(1_700_055_000_000)
    const ignoredTime = new Date(1_700_060_000_000)
    utimesSync(join(wtDir, "README.md"), oldTime, oldTime)
    utimesSync(join(wtDir, "src.ts"), workFileTime, workFileTime)
    mkdirSync(join(wtDir, "node_modules", "pkg"), { recursive: true })
    writeFileSync(join(wtDir, "node_modules", "pkg", "index.js"), "ignored\n")
    utimesSync(join(wtDir, "node_modules", "pkg", "index.js"), ignoredTime, ignoredTime)
    utimesSync(join(wtDir, ".git"), ignoredTime, ignoredTime)

    const proj = { id: projId } as Project
    const life = await readLife(mkRun("thr-busy", T0, undefined, { branch: "ichor/q53-wt" }), proj)
    need(life.state === "busy", `Expected state 'busy', got ${JSON.stringify(life)}`)
    need(life.threadAt === Date.parse(threadUpdated), `Unexpected threadAt: ${life.threadAt}`)
    need(life.commitAt === commitSec * 1_000, `Expected commitAt ${commitSec * 1_000}, got ${life.commitAt}`)
    need(life.file === "src.ts", `Expected newest non-ignored file 'src.ts', got ${JSON.stringify(life)}`)
    need(life.fileAt !== undefined && Math.abs(life.fileAt - workFileTime.getTime()) <= 1_000, `Unexpected fileAt: ${life.fileAt}`)

    // Missing project folder: never throws, commitAt and fileAt are undefined.
    const missingLife = await readLife(mkRun("thr-busy", T0, undefined, { branch: "ichor/q53-wt" }), "no-such-project")
    need(
      missingLife.state === "busy" && missingLife.threadAt === Date.parse(threadUpdated)
        && missingLife.commitAt === undefined && missingLife.fileAt === undefined && missingLife.file === undefined,
      `Missing folder should return undefined commit/file signs without throwing, got ${JSON.stringify(missingLife)}`,
    )
    need(quietFor(missingLife, Date.parse(threadUpdated) + 30 * MIN) === "unknown", "Missing folder with old thread must be unknown, never quiet")

    // Missing server: never throws; t3.look reports failed (gone server) with undefined signs and unknown quietness.
    const noServerLife = await readLife(mkRun("thr-busy", T0, undefined, { server: "ghost", branch: "ichor/q53-wt" }), proj)
    need(
      noServerLife.state === "failed" && noServerLife.threadAt === undefined
        && noServerLife.commitAt === undefined && noServerLife.fileAt === undefined,
      `Missing server must return failed with undefined signs without throwing, got ${JSON.stringify(noServerLife)}`,
    )
    need(quietFor(noServerLife, T0 + 30 * MIN) === "unknown", "Missing server must be unknown, never quiet")
  }

  // 10. Status, glance, needs, guest isolation, wake files, and applyWakeAnswer for slow cases.
  {
    const status = await import("../../src/status.ts")
    const glance = await import("../../src/web/game/glance.ts")
    const needs = await import("../../src/needs.ts")
    const stuck = await import("../../src/stuck.ts")
    const shared = await import("../../src/shared.ts")
    const prompts = await import("../../src/prompts.ts")
    const store = await import("../../src/store.ts")

    // prompts.GOD must stay within limit.
    need(prompts.GOD.length <= prompts.GOD_LIMIT, `GOD exceeded limit: ${prompts.GOD.length}`)

    const models = {
      god: "claudeAgent/claude-opus-5-6:medium",
      leader: "claudeAgent/claude-opus-5-6:high",
      party: "claudeAgent/claude-opus-5-6:medium",
      judge: "claudeAgent/claude-opus-5-6:high",
      helper: "claudeAgent/claude-haiku-5-5:low",
    }
    const owner = store.save("user", { id: "u-slow-owner", name: "Owner", email: "o@test.invalid", role: "owner", at: 1 })
    const guestUser = store.save("user", { id: "u-slow-guest", name: "Guest", email: "g@test.invalid", role: "guest", at: 2 })
    const outUser = store.save("user", { id: "u-slow-out", name: "Outsider", email: "out@test.invalid", role: "guest", at: 3 })
    const guestMe: import("../../src/auth.ts").Me = { id: guestUser.id, owner: false, session: "sess-g" }
    const outMe: import("../../src/auth.ts").Me = { id: outUser.id, owner: false, session: "sess-o" }
    const proj = store.save("project", {
      id: "proj-slow-unit",
      name: "SlowProj",
      url: `${home}/missing.git`,
      branch: "main",
      rule: "any",
      servers: [],
      push: "alone",
      models,
      allowed: { party: ["claudeAgent/claude-sonnet-4-6:medium"], judge: ["claudeAgent/claude-opus-5-6:high"] },
    })
    store.savePeople(proj.id, [guestUser.id], [])

    const openStates: QuestState[] = ["posted", "planning", "working", "judging", "pushing"]
    for (const st of openStates) {
      for (const fromHistory of [true, false]) {
        const expected = ownerSlowLine(fromHistory)
        const qCase = mkQuest(`q-case-${st}-${fromHistory}`, {
          project: proj.id,
          state: st,
          help: {
            state: "looking",
            n: 1,
            reasons: [],
            total: 0,
            case: {
              what: "slow",
              key: `build:thr-${st}`,
              step: "build",
              n: 1,
              thread: `thr-${st}`,
              server: "local",
              since: T0,
              line: fromHistory ? "usual here: 10 minutes, from 6 runs" : "There is too little history here to say what is usual; the fixed limit of 90 minutes has passed",
              fromHistory,
            },
          },
        })
        const s = status.say(qCase, [])
        need(s.now === expected, `${st} (${fromHistory}): expected "${expected}", got "${s.now}"`)
        need(!s.needs && s.group === "run" && s.you === "You have nothing to do." && !s.act, `${st}: looking must be group run, nothing to do, no act: ${JSON.stringify(s)}`)
        need(!/\d/.test(s.now), `${st}: owner looking sentence must have no digits: ${s.now}`)

        const gl = glance.questGlance(qCase, { tasks: [], project: proj, now: T0 + 1000 })
        need(gl.why === expected && gl.tone === "run" && !gl.you, `${st}: glance looking mismatch: ${JSON.stringify({ why: gl.why, tone: gl.tone, you: gl.you })}`)

        // Notifications: none while looking.
        need(!needs.needsYou(qCase), `${st}: needsYou must be false while looking`)
        const nList = needs.openNeeds({ quests: [qCase], tasks: [], messages: [], projects: [proj], users: [owner, guestUser] })
        need(nList.length === 0, `${st}: expected 0 needs while looking, got ${nList.length}`)

        // Guest sees nothing of help/looking; member sees quest state without internal fields; outsider sees nothing.
        const gs = status.say(qCase, [], { guest: true })
        need(gs.now !== expected, `${st}: guest must not see slow looking sentence`)
        const ggl = glance.questGlance(qCase, { tasks: [], project: proj, now: T0 + 1000, guest: true })
        need(!ggl.why && !ggl.you, `${st}: guest glance must hide slow case`)
        const gDoc = shared.view(guestMe, "quest", qCase) as Quest | undefined
        need(!!gDoc && gDoc.help?.state === qCase.help?.state && !gDoc.looked && !gDoc.godNote && !gDoc.twiceReset && !gDoc.help?.pending && !gDoc.help?.case?.thread && !gDoc.help?.case?.run && !gDoc.help?.case?.line,
          `${st}: member quest view must strip looked/godNote/twiceReset/pending/thread/run/line`)
        need(shared.view(outMe, "quest", qCase) === undefined, `${st}: outsider must not see quest`)
      }
    }

    // Stale quest-51 help (state: "looking", NO case) on a working quest must NOT change sentence or block detection.
    const qStale = mkQuest("q-stale-help", {
      project: proj.id,
      state: "working",
      help: { state: "looking", n: 2, reasons: [{ key: "plans:fault|a.ts", tries: 1 }], total: 1 },
    })
    const tStale = mkTask("t-stale-1", qStale.id, 1, { state: "running", run: mkRun("thr-stale", T0) })
    const sStale = status.say(qStale, [tStale])
    need(sStale.now !== OWNER_SLOW_FIXED && sStale.now !== OWNER_SLOW_USUAL && !sStale.now.includes("looking into it"),
      `Stale quest-51 help without case must not change status sentence: ${sStale.now}`)
    const glStale = glance.questGlance(qStale, { tasks: [tStale], project: proj, now: T0 + 1000 })
    need(glStale.state !== "Looking" && glStale.why !== OWNER_SLOW_FIXED && glStale.why !== OWNER_SLOW_USUAL,
      `Stale quest-51 help without case must not change glance: ${JSON.stringify({ state: glStale.state, why: glStale.why })}`)

    // Slow case asked: question shown, needsYou true, exactly 1 need without 'Try again', guest sees nothing.
    const longQuestion = "The builder for the payment webhook has been quiet for over an hour. Restart it with the smaller test suite instead? Yes or no."
    const qAskedSlow = store.save("quest", mkQuest("q-slow-asked", {
      n: 42,
      project: proj.id,
      state: "working",
      help: {
        state: "asked",
        n: 3,
        reasons: [],
        total: 0,
        question: longQuestion,
        case: {
          what: "slow",
          key: "build:thr-ask",
          step: "build",
          n: 1,
          thread: "thr-ask",
          server: "local",
          since: T0,
          line: "usual here: 5 minutes, from 5 runs",
          fromHistory: true,
        },
      },
    }))
    const fixMsg = store.save("message", {
      id: stuck.fixChatId(qAskedSlow.id, 3),
      project: proj.id,
      from: "god",
      quest: qAskedSlow.id,
      asks: true,
      text: `Quest 42 takes long.\n${longQuestion}`,
      at: T0 + 1000,
    })
    const sAsked = status.say(qAskedSlow, [])
    need(sAsked.needs && sAsked.group === "you" && sAsked.now === longQuestion && !sAsked.act,
      `Slow asked status must need owner with question and no Try again act: ${JSON.stringify(sAsked)}`)
    const glAsked = glance.questGlance(qAskedSlow, { tasks: [], project: proj, now: T0 + 2000 })
    need(!!glAsked.you && glAsked.you.text === longQuestion && !glAsked.you.moves.some(m => m.id === "again"),
      `Slow asked glance must show question without Try again move: ${JSON.stringify(glAsked.you)}`)
    const askedNeeds = needs.openNeeds({
      quests: [qAskedSlow],
      tasks: [],
      messages: [fixMsg],
      projects: [proj],
      users: [owner, guestUser],
    })
    need(askedNeeds.length === 1, `Expected exactly 1 need when slow case asks, got ${askedNeeds.length}: ${JSON.stringify(askedNeeds)}`)
    need(askedNeeds[0]!.body === longQuestion, `Need body must hold the question text: ${askedNeeds[0]!.body}`)
    need(!askedNeeds[0]!.answers.some(a => a.do === "again" || /try again/i.test(a.label)),
      `Slow ask need must never offer Try again: ${JSON.stringify(askedNeeds[0]!.answers)}`)
    const memberAskedQ = shared.view(guestMe, "quest", qAskedSlow) as Quest | undefined
    need(memberAskedQ && !needs.needsYou(memberAskedQ), "Owner-only slow question must not need a member.")
    need(needs.openNeeds({
      quests: [qAskedSlow],
      tasks: [],
      messages: [fixMsg],
      projects: [proj],
      users: [owner, guestUser],
      member: guestUser.id,
    }).length === 0, "Member must get 0 needs for an owner-only slow question.")
    need(shared.view(outMe, "message", fixMsg) === undefined, "Outsider must never see fix chat message.")

    // Wake note formatting & buildWakeFiles (now.md, 00-start.md non-stuck heading, Angel never Judge).
    const qJudgeSlow = store.save("quest", mkQuest("q-slow-judge", {
      n: 43,
      project: proj.id,
      state: "judging",
      judge: mkRun("thr-j-slow", T0),
      help: {
        state: "looking",
        n: 1,
        reasons: [],
        total: 0,
        case: {
          what: "slow",
          key: "judge:thr-j-slow",
          step: "judge",
          thread: "thr-j-slow",
          server: "local",
          since: T0,
          line: "usual here: 8 minutes, from 5 runs",
          fromHistory: true,
        },
      },
    }))
    const wnJudge = store.save("message", {
      id: stuck.wakeNoteId(qJudgeSlow.id, 1),
      project: proj.id,
      from: "you",
      text: "placeholder",
      at: T0 + 1000,
      note: "open",
      wake: { quest: qJudgeSlow.id, n: 1 },
    })
    const formatted = stuck.formatWakeNote(wnJudge, "/tmp/wake-dir")
    need(formatted.split("\n").length === 2, `Slow wake note must be 2 lines: ${formatted}`)
    need(formatted.includes("Angel") && !/\bJudge\b/i.test(formatted), `Slow wake note must say Angel, never Judge: ${formatted}`)
    need(formatted.includes("/tmp/wake-dir") && formatted.includes("wait"), `Slow wake note must hold folder and wait meaning: ${formatted}`)
    need(!formatted.includes("usual here") && !formatted.includes("8 minutes"), `Slow wake note must not put timing/reasons in prompt: ${formatted}`)
    need(!formatted.includes("smaller"), `Slow wake note must not offer smaller: ${formatted}`)
    need(stuck.isWakeActive(wnJudge), "isWakeActive must be true for active slow case")

    const wakeFiles = await stuck.buildWakeFiles(proj, qJudgeSlow, wnJudge.id, { skipRemote: true })
    const startFile = wakeFiles.find(f => f.rel === "00-start.md")?.content ?? ""
    const nowFile = wakeFiles.find(f => f.rel === "now.md")?.content ?? ""
    need(!!nowFile, "buildWakeFiles must include now.md for slow case")
    need(startFile.includes("- now.md"), "00-start.md must list now.md")
    need(!startFile.includes("# Stuck Quest"), `00-start.md must not call non-stuck quest stuck:\n${startFile.slice(0, 300)}`)
    need(nowFile.includes("usual here: 8 minutes, from 5 runs"), `now.md must contain limitWords():\n${nowFile}`)
    need(nowFile.includes('Ichor replaces this agent after 20 minutes, unless the answer is "wait".'),
      `now.md for slow judge must tell the God about HOUR.angel replacement:\n${nowFile}`)

    // applyWakeAnswer rejections (smaller, prepare+repair, unallowed model), wait (one line, no try bump), fallbackAsk (no question!).
    const rSmaller = stuck.applyWakeAnswer(proj, wnJudge, { fix: { do: "smaller", text: "split" }, reply: "Splitting" })
    need(!rSmaller.ok, "smaller must be rejected for slow step")
    const rBadModel = stuck.applyWakeAnswer(proj, wnJudge, { fix: { do: "model", model: "unknown/expensive:high", text: "switch" }, reply: "Switching" })
    need(!rBadModel.ok, "unallowed model must be rejected for slow step")

    // Prepare case: repair/model rejected, fallbackAsk posts one line without asking a question.
    const qPrepSlow = store.save("quest", mkQuest("q-slow-prep", {
      n: 44,
      project: proj.id,
      state: "posted",
      events: [{ at: T0, what: "step", step: "branch" }],
      help: {
        state: "looking",
        n: 1,
        reasons: [],
        total: 0,
        case: {
          what: "slow",
          key: `prepare:${T0}`,
          step: "prepare",
          since: T0,
          line: "There is too little history here to say what is usual; the fixed limit of 20 minutes has passed",
          fromHistory: false,
        },
      },
    }))
    const wnPrep = store.save("message", {
      id: stuck.wakeNoteId(qPrepSlow.id, 1),
      project: proj.id,
      from: "you",
      text: "prep",
      at: T0 + 1000,
      note: "open",
      wake: { quest: qPrepSlow.id, n: 1 },
    })
    need(!stuck.applyWakeAnswer(proj, wnPrep, { fix: { do: "repair", text: "restart" }, reply: "r" }).ok, "prepare must reject repair")
    need(!stuck.applyWakeAnswer(proj, wnPrep, { fix: { do: "model", model: models.party, text: "m" }, reply: "r" }).ok, "prepare must reject model")
    stuck.fallbackAsk(qPrepSlow.id, 1)
    const afterMiss = store.get("quest", qPrepSlow.id)!
    const missMsg = store.get("message", stuck.fixChatId(qPrepSlow.id, 1))
    need(!afterMiss.help?.case && !afterMiss.help?.question && afterMiss.help?.state !== "asked",
      `After last miss on slow step, no question may be asked: ${JSON.stringify(afterMiss.help)}`)
    need(!afterMiss.goOn?.length, `fallbackAsk must not record goOn: ${JSON.stringify(afterMiss.goOn)}`)
    need(!!missMsg && !missMsg.asks && !missMsg.text.includes("\n") && /could not find out why/i.test(missMsg.text),
      `After last miss on slow step, one non-asking line must be posted: ${JSON.stringify(missMsg)}`)

    // Wait ignores after/minutes, writes one line <= 200 chars, does not count as a try, and records goOn.
    const rWait = stuck.applyWakeAnswer(proj, wnJudge, {
      fix: { do: "wait", after: 1, minutes: 45 },
      reply: "The Angel is running the full phone suite, right to wait.\nSecond line ignored.",
    })
    need(rWait.ok, `wait should succeed: ${JSON.stringify(rWait)}`)
    const afterWait = store.get("quest", qJudgeSlow.id)!
    const waitMsg = store.get("message", stuck.fixChatId(qJudgeSlow.id, 1))
    need(!afterWait.help?.case && afterWait.help?.total === 0 && afterWait.help.reasons.length === 0,
      `wait must not count as a try and must drop case: ${JSON.stringify(afterWait.help)}`)
    need(afterWait.goOn?.includes("judge:thr-j-slow"), `wait must record hCase.key in goOn: ${JSON.stringify(afterWait.goOn)}`)
    need(waitMsg?.text === "The Angel is running the full phone suite, right to wait." && !waitMsg.asks,
      `wait must save exactly the first line (<=200 chars): ${JSON.stringify(waitMsg)}`)

    // executeSlowPending non-quiet branches record goOn (both "owner" and "takes long but still works").
    {
      const qExecOwner = store.save("quest", mkQuest("q-exec-owner", {
        n: 49,
        project: proj.id,
        state: "planning",
        leader: mkRun("thr-user", T0),
        help: {
          state: "looking",
          n: 1,
          reasons: [],
          total: 0,
          case: {
            what: "slow",
            key: "plan:thr-user",
            step: "plan",
            thread: "thr-user",
            server: "local",
            since: T0,
            line: "usual here: 3 minutes, from 5 runs",
            fromHistory: true,
          },
          pending: { n: 1, do: "owner", text: "Keep going with option A" },
        },
      }))
      let forwarded = ""
      await stuck.executeSlowPending(qExecOwner.id, (_q, _c, text) => { forwarded = text })
      const afterExecOwner = store.get("quest", qExecOwner.id)!
      need(forwarded === "Keep going with option A", `Expected forwarded owner answer, got ${forwarded}`)
      need(afterExecOwner.goOn?.includes("plan:thr-user"), `executeSlowPending(owner) must record goOn: ${JSON.stringify(afterExecOwner.goOn)}`)

      const qExecAlive = store.save("quest", mkQuest("q-exec-alive", {
        n: 50,
        project: proj.id,
        state: "planning",
        leader: mkRun("thr-user", T0),
        help: {
          state: "looking",
          n: 1,
          reasons: [],
          total: 0,
          case: {
            what: "slow",
            key: "plan:thr-user",
            step: "plan",
            thread: "thr-user",
            server: "local",
            since: T0,
            line: "usual here: 3 minutes, from 5 runs",
            fromHistory: true,
          },
          pending: { n: 1, do: "repair", text: "Try again" },
        },
      }))
      await stuck.executeSlowPending(qExecAlive.id)
      const afterExecAlive = store.get("quest", qExecAlive.id)!
      need(afterExecAlive.goOn?.includes("plan:thr-user"), `executeSlowPending(alive) must record goOn: ${JSON.stringify(afterExecAlive.goOn)}`)
    }

    // now.md for slow plan (15m), build (30m), repair (30m), scout (no clock line), prepare (no clock line).
    {
      const filesFor = (q: Quest) => {
        const n = q.help!.n
        const id = stuck.wakeNoteId(q.id, n)
        store.save("message", { id, project: q.project, from: "you", text: "wake", at: T0, note: "open", wake: { quest: q.id, n } })
        return stuck.buildWakeFiles(proj, q, id, { skipRemote: true })
      }
      const qBuildNow = store.save("quest", mkQuest("q-now-build", {
        n: 51,
        project: proj.id,
        state: "working",
        help: {
          state: "looking",
          n: 1,
          reasons: [],
          total: 0,
          case: { what: "slow", key: "build:thr-b", step: "build", n: 1, thread: "thr-b", server: "local", since: T0, line: "slow" },
        },
      }))
      store.save("task", mkTask("t-now-b1", qBuildNow.id, 1, { state: "running", role: "builder", run: mkRun("thr-b", T0) }))
      const bFiles = await filesFor(qBuildNow)
      const bNow = bFiles.find(f => f.rel === "now.md")?.content ?? ""
      need(bNow.includes('Ichor replaces this agent after 30 minutes, unless the answer is "wait".'), `Slow build now.md missing 30m line:\n${bNow}`)

      const qScoutNow = store.save("quest", mkQuest("q-now-scout", {
        n: 52,
        project: proj.id,
        state: "working",
        help: {
          state: "looking",
          n: 1,
          reasons: [],
          total: 0,
          case: { what: "slow", key: "build:thr-sc", step: "build", n: 1, thread: "thr-sc", server: "local", since: T0, line: "slow" },
        },
      }))
      store.save("task", mkTask("t-now-sc1", qScoutNow.id, 1, { state: "running", role: "scout", run: mkRun("thr-sc", T0) }))
      const scFiles = await filesFor(qScoutNow)
      const scNow = scFiles.find(f => f.rel === "now.md")?.content ?? ""
      need(!scNow.includes("Ichor replaces this agent"), `Slow scout now.md must not claim clock replacement:\n${scNow}`)

      const qPlanNow = store.save("quest", mkQuest("q-now-plan", {
        n: 53,
        project: proj.id,
        state: "planning",
        leader: mkRun("thr-pl", T0),
        help: {
          state: "looking",
          n: 1,
          reasons: [],
          total: 0,
          case: { what: "slow", key: "plan:thr-pl", step: "plan", thread: "thr-pl", server: "local", since: T0, line: "slow" },
        },
      }))
      const plFiles = await filesFor(qPlanNow)
      const plNow = plFiles.find(f => f.rel === "now.md")?.content ?? ""
      need(plNow.includes('Ichor replaces this agent after 15 minutes, unless the answer is "wait".'), `Slow plan now.md missing 15m line:\n${plNow}`)
    }

    // clockMayReplace: every branch and priority order.
    {
      const r = mkRun("thr-cmr", T0)
      const key = "build:thr-cmr"
      const slowCase = { what: "slow" as const, key, step: "build" as const, n: 1, thread: r.thread, server: "local", since: T0, line: "slow" }

      // 1. slowHelp.on === false -> always true
      const prevOn = stuck.slowHelp.on
      stuck.slowHelp.on = false
      need(stuck.clockMayReplace(mkQuest("cmr-off", { goOn: [key] }), "build", r, 0) === true, "clockMayReplace must return true when slowHelp.on is false")
      stuck.slowHelp.on = true

      // 2. goOn has key -> false (even if also in looked and overMs >= holdMs)
      need(
        stuck.clockMayReplace(mkQuest("cmr-goon", { goOn: [key], looked: [key] }), "build", r, 60 * MIN) === false,
        "clockMayReplace must return false when key is in goOn",
      )

      // 3. active slow help.case with this key (looking, asked, or pending) -> false (even if also in looked and overMs >= holdMs)
      need(
        stuck.clockMayReplace(mkQuest("cmr-look", { looked: [key], help: { state: "looking", n: 1, reasons: [], total: 0, case: slowCase } }), "build", r, 60 * MIN) === false,
        "clockMayReplace must return false while God is looking at slow case",
      )
      need(
        stuck.clockMayReplace(mkQuest("cmr-ask", { looked: [key], help: { state: "asked", n: 1, reasons: [], total: 0, question: "Wait?", case: slowCase } }), "build", r, 60 * MIN) === false,
        "clockMayReplace must return false while slow case asks owner",
      )
      need(
        stuck.clockMayReplace(mkQuest("cmr-pend", { looked: [key], help: { state: "looking", n: 1, reasons: [], total: 0, case: slowCase, pending: { n: 1, do: "repair", text: "fix" } } }), "build", r, 60 * MIN) === false,
        "clockMayReplace must return false while slow case has pending decision",
      )

      // 4. looked has key (not in goOn, no active slow case) -> true even when overMs = 0
      need(
        stuck.clockMayReplace(mkQuest("cmr-looked", { looked: [key] }), "build", r, 0) === true,
        "clockMayReplace must return true when key is in looked with no goOn/active case",
      )

      // 5. God has not looked yet -> false below holdMs, true at/above holdMs
      need(
        stuck.clockMayReplace(mkQuest("cmr-unseen-low"), "build", r, slowTiming.holdMs - 1) === false,
        "clockMayReplace must return false before holdMs when God has not looked yet",
      )
      need(
        stuck.clockMayReplace(mkQuest("cmr-unseen-ok"), "build", r, slowTiming.holdMs) === true,
        "clockMayReplace must return true at holdMs when God has not looked yet",
      )
      // Works for plan, repair, judge keys too.
      need(stuck.clockMayReplace(mkQuest("cmr-plan", { goOn: ["plan:thr-cmr"] }), "plan", r, 60 * MIN) === false, "clockMayReplace plan key")
      need(stuck.clockMayReplace(mkQuest("cmr-rep", { goOn: ["repair:thr-cmr"] }), "repair", r, 60 * MIN) === false, "clockMayReplace repair key")
      need(stuck.clockMayReplace(mkQuest("cmr-judge", { goOn: ["judge:thr-cmr"] }), "judge", r, 60 * MIN) === false, "clockMayReplace judge key")

      stuck.slowHelp.on = prevOn
    }

    // isCaseStillActive for step "prepare": an "added" event after c.since keeps it alive; any other later event ends it.
    {
      const prepCase = {
        what: "slow" as const,
        key: `prepare:${T0}`,
        step: "prepare" as const,
        since: T0,
        line: "There is too little history here to say what is usual; the fixed limit of 20 minutes has passed",
        fromHistory: false,
      }
      const qPrepBase = mkQuest("q-prep-note", {
        project: proj.id,
        state: "posted",
        events: [{ at: T0, what: "step", step: "branch" }],
      })
      need(stuck.isCaseStillActive(qPrepBase, prepCase), "prepare case must be active before later events")
      const qPrepAdded = {
        ...qPrepBase,
        events: [...qPrepBase.events!, { at: T0 + 5 * MIN, what: "added" as const, who: guestUser.id }],
      }
      need(stuck.isCaseStillActive(qPrepAdded, prepCase), "member note ('added' event) must keep prepare case alive")
      const qPrepProgress = {
        ...qPrepAdded,
        events: [...qPrepAdded.events, { at: T0 + 6 * MIN, what: "step" as const, step: "start" as const }],
      }
      need(!stuck.isCaseStillActive(qPrepProgress, prepCase), "any non-'added' later event must end prepare case")
    }

    // After 2 restarts for the same step, onQuestCase sets mustAsk = true and only 'ask' is accepted.
    const qLimit = store.save("quest", mkQuest("q-slow-limit", {
      n: 45,
      project: proj.id,
      state: "judging",
      judge: mkRun("thr-j-lim", T0),
      help: { state: "looking", n: 2, reasons: [{ key: "slow:judge", tries: 2 }], total: 2 },
    }))
    const limHelp = stuck.onQuestCase(qLimit, {
      what: "slow",
      key: "judge:thr-j-lim",
      step: "judge",
      thread: "thr-j-lim",
      server: "local",
      since: T0,
      line: "usual here: 8 minutes, from 5 runs",
      fromHistory: true,
    })
    need(limHelp.mustAsk === true && limHelp.n === 3, `Expected mustAsk:true and n:3 after 2 restarts, got ${JSON.stringify(limHelp)}`)
    store.save("quest", { ...qLimit, help: limHelp })
    const wnLim = store.save("message", {
      id: stuck.wakeNoteId(qLimit.id, 3),
      project: proj.id,
      from: "you",
      text: "lim",
      at: T0 + 1000,
      note: "open",
      wake: { quest: qLimit.id, n: 3 },
    })
    need(!stuck.applyWakeAnswer(proj, wnLim, { fix: { do: "wait" }, reply: "wait" }).ok, "mustAsk must reject non-ask actions")
    need(stuck.applyWakeAnswer(proj, wnLim, { fix: { do: "ask", text: "Keep waiting for the Angel? Yes or no." }, reply: "Keep waiting?" }).ok, "mustAsk must accept ask")

    // 11. Ended-twice case: owner sentence, guest isolation, now.md, applyWakeAnswer (wait, repair, smaller, model, fallbackAsk, mustAsk, moved-on).
    {
      const qTwiceLook = store.save("quest", mkQuest("q-twice-look", {
        n: 46,
        project: proj.id,
        state: "working",
        events: [
          { at: T0 + 1 * MIN, what: "again", n: 1, cause: "answer", why: "First missing JSON" },
          { at: T0 + 2 * MIN, what: "again", n: 1, cause: "answer", why: "Second missing JSON" },
        ],
        looked: [`task:1:${T0 + 1 * MIN}`],
        help: {
          state: "looking",
          n: 1,
          reasons: [],
          total: 0,
          case: {
            what: "twice",
            key: `task:1:${T0 + 1 * MIN}`,
            step: "task",
            n: 1,
            since: T0 + 2 * MIN,
            line: "stopped twice without a result (answer, answer)",
            reasons: ["First missing JSON", "Second missing JSON"],
            causes: ["answer", "answer"],
          },
        },
      }))
      store.save("task", mkTask("t-twice-look-1", qTwiceLook.id, 1, {
        state: "stuck",
        tries: 2,
        run: mkRun("thr-tw-1", T0 + 1 * MIN, T0 + 2 * MIN, { branch: "ichor/q46-1-abc" }),
      }))

      // Owner sees OWNER_ENDED_TWICE, nothing to do, 0 needs; guest sees nothing.
      const stTw = status.say(qTwiceLook, [store.get("task", "t-twice-look-1")!])
      need(stTw.now === OWNER_ENDED_TWICE && !stTw.needs && stTw.group === "run" && stTw.you === "You have nothing to do." && !stTw.act,
        `Twice looking status mismatch: ${JSON.stringify(stTw)}`)
      const glTw = glance.questGlance(qTwiceLook, { tasks: [store.get("task", "t-twice-look-1")!], project: proj, now: T0 + 3 * MIN })
      need(glTw.why === OWNER_ENDED_TWICE && glTw.tone === "run" && !glTw.you,
        `Twice looking glance mismatch: ${JSON.stringify({ why: glTw.why, tone: glTw.tone, you: glTw.you })}`)
      need(!needs.needsYou(qTwiceLook), "needsYou must be false while looking into ended-twice")
      need(status.say(qTwiceLook, [], { guest: true }).now !== OWNER_ENDED_TWICE, "Guest must not see ended-twice sentence")
      need(!glance.questGlance(qTwiceLook, { tasks: [], project: proj, now: T0 + 3 * MIN, guest: true }).why, "Guest glance must hide twice case")

      // Switch off -> nothing held.
      const prevSlowHelp = stuck.slowHelp.on
      stuck.slowHelp.on = false
      need(!stuck.stepIsHeld(qTwiceLook, "task", 1, T0 + 3 * MIN), "With switch off, stepIsHeld must be false")
      stuck.slowHelp.on = true
      need(stuck.stepIsHeld(qTwiceLook, "task", 1, T0 + 3 * MIN), "With switch on, stepIsHeld must be true")
      stuck.slowHelp.on = prevSlowHelp

      // Wake note & buildWakeFiles for twice task: offers smaller, now.md gives step + reasons + causes.
      const wnTw = store.save("message", {
        id: stuck.wakeNoteId(qTwiceLook.id, 1),
        project: proj.id,
        from: "you",
        text: "twice",
        at: T0 + 2 * MIN,
        note: "open",
        wake: { quest: qTwiceLook.id, n: 1 },
      })
      const fmtTw = stuck.formatWakeNote(wnTw, "/tmp/tw-dir")
      need(fmtTw.split("\n").length === 2 && fmtTw.includes("stopped twice") && fmtTw.includes("smaller") && !fmtTw.includes("First missing JSON"),
        `Twice task wake note mismatch: ${fmtTw}`)
      const twFiles = await stuck.buildWakeFiles(proj, qTwiceLook, wnTw.id, { skipRemote: true })
      const twNow = twFiles.find(f => f.rel === "now.md")?.content ?? ""
      need(twNow.includes("task 1") && twNow.includes("First missing JSON") && twNow.includes("Second missing JSON") && twNow.includes("Cause: answer"),
        `Twice now.md must include step, reasons and causes:\n${twNow}`)

      // Repair on twice task resets tries to 0, parks pushed branch, adds OVERRIDE_LINE, sets twiceReset, bumps reasons/total.
      const rRepTask = stuck.applyWakeAnswer(proj, wnTw, {
        fix: { do: "repair", text: "End with one JSON block." },
        reply: "Task 1 ended twice without JSON.\nRestarting from its branch.",
      })
      need(rRepTask.ok, `Twice task repair should succeed: ${JSON.stringify(rRepTask)}`)
      const tRepAfter = store.get("task", "t-twice-look-1") as import("../../src/quests.ts").KeptTask
      const qRepAfter = store.get("quest", qTwiceLook.id)!
      need(tRepAfter.state === "waiting" && tRepAfter.tries === 0 && tRepAfter.parked?.branch === "ichor/q46-1-abc"
        && tRepAfter.brief.includes(stuck.OVERRIDE_LINE) && tRepAfter.brief.includes("End with one JSON block."),
        `Twice task repair must reset task via shared reset: ${JSON.stringify(tRepAfter)}`)
      need(!qRepAfter.help?.case && qRepAfter.help?.total === 1
        && qRepAfter.twiceReset?.[endedStepKey("task", 1)] === T0 + 2 * MIN,
        `Twice task repair must clear case, bump total, and set twiceReset: ${JSON.stringify({ help: qRepAfter.help, twiceReset: qRepAfter.twiceReset })}`)
      need(endedTwice(qRepAfter).length === 0, "twiceReset must clear endedTwice streak without resumed event")

      // Leader twice case: smaller rejected, Angel/Leader wake note omits smaller, fallbackAsk posts 1 non-asking line.
      const qTwiceLeader = store.save("quest", mkQuest("q-twice-leader", {
        n: 47,
        project: proj.id,
        state: "planning",
        tries: 2,
        events: [
          { at: T0 + 1 * MIN, what: "lost", who: "leader", cause: "answer", why: "Empty leader 1" },
          { at: T0 + 2 * MIN, what: "lost", who: "leader", cause: "answer", why: "Empty leader 2" },
        ],
        looked: [`leader:${T0 + 1 * MIN}`],
        help: {
          state: "looking",
          n: 1,
          reasons: [],
          total: 0,
          case: {
            what: "twice",
            key: `leader:${T0 + 1 * MIN}`,
            step: "leader",
            since: T0 + 2 * MIN,
            line: "stopped twice without a result (answer, answer)",
            reasons: ["Empty leader 1", "Empty leader 2"],
            causes: ["answer", "answer"],
          },
        },
      }))
      const wnLead = store.save("message", {
        id: stuck.wakeNoteId(qTwiceLeader.id, 1),
        project: proj.id,
        from: "you",
        text: "lead",
        at: T0 + 2 * MIN,
        note: "open",
        wake: { quest: qTwiceLeader.id, n: 1 },
      })
      need(!stuck.formatWakeNote(wnLead, "/tmp/ld").includes("smaller"), "Leader twice wake note must not offer smaller")
      need(!stuck.applyWakeAnswer(proj, wnLead, { fix: { do: "smaller", text: "split" }, reply: "r" }).ok,
        "smaller must be rejected for leader twice case")
      stuck.fallbackAsk(qTwiceLeader.id, 1)
      const qLeadAfter = store.get("quest", qTwiceLeader.id)!
      const leadMissMsg = store.get("message", stuck.fixChatId(qTwiceLeader.id, 1))
      need(!qLeadAfter.help?.case && !qLeadAfter.help?.question && qLeadAfter.help?.state !== "asked",
        `After last miss on twice case, no question may be asked: ${JSON.stringify(qLeadAfter.help)}`)
      need(!!leadMissMsg && !leadMissMsg.asks && !leadMissMsg.text.includes("\n") && /could not find out why the agent stopped/i.test(leadMissMsg.text),
        `After last miss on twice case, one non-asking line must be posted: ${JSON.stringify(leadMissMsg)}`)
      need(heldStep(qLeadAfter, "leader", undefined, T0 + 3 * MIN) === undefined, "Hold must end after last miss")

      // Non-held check case that already moved on: applyWakeAnswer closes note, drops case, writes no chat line.
      const qCheckMoved = store.save("quest", mkQuest("q-twice-check-moved", {
        n: 48,
        project: proj.id,
        state: "judging",
        looked: [`check:1:${T0 + 1 * MIN}`],
        help: {
          state: "looking",
          n: 1,
          reasons: [],
          total: 0,
          case: {
            what: "twice",
            key: `check:1:${T0 + 1 * MIN}`,
            step: "check",
            n: 1,
            since: T0 + 2 * MIN,
            line: "stopped twice without a result (answer, answer)",
            reasons: ["No JSON", "No JSON"],
            causes: ["answer", "answer"],
          },
        },
      }))
      const wnChk = store.save("message", {
        id: stuck.wakeNoteId(qCheckMoved.id, 1),
        project: proj.id,
        from: "you",
        text: "chk",
        at: T0 + 2 * MIN,
        note: "open",
        wake: { quest: qCheckMoved.id, n: 1 },
      })
      need(stuck.isWakeActive(wnChk), "Non-held check wake note must stay active so God is woken once")
      const rMoved = stuck.applyWakeAnswer(proj, wnChk, { fix: { do: "repair", text: "retry check" }, reply: "Retrying check." })
      need(rMoved.ok, "applyWakeAnswer on moved-on check must return ok")
      need(store.get("message", wnChk.id)?.note === "done", "Moved-on wake note must be closed")
      need(!store.get("quest", qCheckMoved.id)?.help?.case, "Moved-on case must be cleared")
      need(!store.get("message", stuck.fixChatId(qCheckMoved.id, 1)), "Moved-on step must do nothing and post no chat line")
    }
  }

  console.log("All slowness, silent-end, and signs-of-life checks passed.")
process.exit(0)
