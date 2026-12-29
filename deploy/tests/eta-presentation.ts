/**
 * Focused deterministic checks for the ETA presentation promise:
 * - structured displayed minutes match the actual full and short ETA strings
 * - absent values stay absent (conditional about has no cap, at most has no midpoint)
 * - rounding boundaries, hours wording, upper-only, conditional starts and dependencies
 * - Live versus Done targets and excluded or unknown estimates (no presentation)
 * - repeated formatting is side-effect free and records no observation
 */
import * as etaModule from "../../src/status/eta.ts"
import type { EtaPresentation } from "../../src/status/eta.ts"
import type { EtaModel, Forecast } from "../../src/eta.ts"
import type { Quest, Task } from "../../src/types.ts"
import type { Usual } from "../../src/status/shared.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

const eta = etaModule.eta

need(
  typeof etaModule.ETA_ESTIMATOR_VERSION === "string" && etaModule.ETA_ESTIMATOR_VERSION.length > 0,
  "ETA formatter must export an explicit estimator version",
)
const ETA_ESTIMATOR_VERSION = etaModule.ETA_ESTIMATOR_VERSION

function eq(actual: unknown, expected: unknown, what: string) {
  if (!Object.is(actual, expected)) {
    throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
  }
}

const has = (obj: object, key: string) => Object.prototype.hasOwnProperty.call(obj, key)

const M = 60_000
const T0 = Date.parse("2026-05-01T00:00:00Z")
const EMPTY = new Float64Array(0)

function controlledModel(over: Partial<EtaModel> = {}): EtaModel {
  return {
    count: 10,
    fullCount: 10,
    taskDurs: EMPTY,
    repairDurs: EMPTY,
    roleTables: {},
    modelMult: {},
    shortBriefMult: 1,
    medianTaskFiles: 1,
    judgeRoundDurs: Float64Array.of(10, 10),
    shortCheckDurs: EMPTY,
    fromJudgeDurs: Float64Array.of(10, 10),
    fromJudgeAnyDurs: EMPTY,
    fromRepairDurs: EMPTY,
    fromRepairFaultDurs: EMPTY,
    fromRepairJoinDurs: EMPTY,
    planDurs: Float64Array.of(4, 6),
    postPlanDurs: Float64Array.of(10, 20),
    totalWorkDurs: Float64Array.of(10, 20),
    checkDurs: EMPTY,
    liveDurs: Float64Array.of(10, 20),
    pExtraSmall: 0.5,
    pExtraMulti: 0.5,
    pExtraByRound: {},
    sizeEntries: [],
    useTaskFeatures: false,
    useElapsed: false,
    useRoundHazard: false,
    ...over,
  }
}

function controlledForecast(
  openQuests: Quest[],
  over: Partial<EtaModel> = {},
  chosen: Forecast["chosen"] = "kept",
): Forecast {
  return {
    project: "p",
    count: 10,
    chosen,
    model: controlledModel(over),
    openQuests,
    openTasksByQuest: new Map(),
  }
}

function makeQuest(over: Partial<Quest> & { id: string; n: number; state: Quest["state"] }): Quest {
  return {
    project: "p",
    title: over.id,
    goal: "goal",
    at: T0,
    round: 1,
    plan: { summary: "plan", tests: [], risks: [], assumed: [], hard: 3 },
    events: [{ at: T0, what: "posted" }],
    ...over,
  }
}

function shownMinutes(raw: string): number {
  const mins = /^(\d+) min$/.exec(raw)
  if (mins) return Number(mins[1])
  const hours = /^(\d+) h(?: (\d+))?$/.exec(raw)
  if (hours) return Number(hours[1]) * 60 + Number(hours[2] ?? 0)
  throw new Error(`Unrecognized displayed amount: ${JSON.stringify(raw)}`)
}

function displayMinutes(mins: number): string {
  if (mins < 60) return `${mins} min`
  const h = Math.floor(mins / 60)
  const rem = mins % 60
  return rem ? `${h} h ${rem}` : `${h} h`
}

type Shown = { middleMin?: number; upperMin?: number }

function parseFullText(text: string): Shown {
  const head = text.split(", with ")[0]!
  let m = /^(?:Live|Done) in at most (.+?) after (?:your Go|you decide)$/.exec(head)
  if (m) return { upperMin: shownMinutes(m[1]!) }
  m = /^(?:Live|Done) in at most (.+)$/.exec(head)
  if (m) return { upperMin: shownMinutes(m[1]!) }
  m = /^(?:Live|Done) about (.+) after (?:your Go|you decide)$/.exec(head)
  if (m) return { middleMin: shownMinutes(m[1]!) }
  m = /^(?:Live|Done) in about (.+?), at most (.+)$/.exec(head)
  if (m) return { middleMin: shownMinutes(m[1]!), upperMin: shownMinutes(m[2]!) }
  throw new Error(`Unrecognized full ETA text: ${JSON.stringify(text)}`)
}

function parseShortText(short: string): Shown {
  if (short.startsWith("about ")) return { middleMin: shownMinutes(short.slice("about ".length)) }
  if (short.startsWith("at most ")) return { upperMin: shownMinutes(short.slice("at most ".length)) }
  throw new Error(`Unrecognized short ETA text: ${JSON.stringify(short)}`)
}

function checkPure(
  label: string,
  q: Quest,
  tasks: Task[],
  usualMap: Usual,
  opts: Parameters<typeof eta>[3],
) {
  const beforeQ = JSON.stringify(q)
  const beforeTasks = JSON.stringify(tasks)
  const beforeUsual = JSON.stringify(usualMap)
  const first = eta(q, tasks, usualMap, opts)
  const second = eta(q, tasks, usualMap, opts)
  eq(JSON.stringify(second), JSON.stringify(first), `${label}: repeated calculation must match`)
  eq(JSON.stringify(q), beforeQ, `${label}: formatting must not mutate the quest or add an observation`)
  eq(JSON.stringify(tasks), beforeTasks, `${label}: formatting must not mutate tasks`)
  eq(JSON.stringify(usualMap), beforeUsual, `${label}: formatting must not mutate the forecast`)
  return first
}

function expectPresentation(
  label: string,
  q: Quest,
  est: NonNullable<ReturnType<typeof eta>>,
  expected: {
    start: EtaPresentation["start"]
    target: EtaPresentation["target"]
    version: string
    fullText: string
    shortText: string
  },
) {
  need(est.known, `${label}: expected a known estimate`)
  const p = est.presentation
  const sp = est.shortPresentation
  need(p, `${label}: missing presentation`)
  need(sp, `${label}: missing shortPresentation`)
  eq(p.quest, q.id, `${label}: presentation quest`)
  eq(sp.quest, q.id, `${label}: shortPresentation quest`)
  eq(p.start, expected.start, `${label}: full start`)
  eq(sp.start, expected.start, `${label}: short start`)
  eq(p.target, expected.target, `${label}: full target`)
  eq(sp.target, expected.target, `${label}: short target`)
  eq(p.version, expected.version, `${label}: full version`)
  eq(sp.version, expected.version, `${label}: short version`)
  eq(est.text, expected.fullText, `${label}: full wording`)
  eq(est.short, expected.shortText, `${label}: short wording`)

  const fullShown = parseFullText(est.text)
  const shortShown = parseShortText(est.short!)
  eq(p.middleMin, fullShown.middleMin, `${label}: full middleMin must match full text`)
  eq(p.upperMin, fullShown.upperMin, `${label}: full upperMin must match full text`)
  eq(sp.middleMin, shortShown.middleMin, `${label}: short middleMin must match short text`)
  eq(sp.upperMin, shortShown.upperMin, `${label}: short upperMin must match short text`)
  for (const [obj, shown, part] of [[p, fullShown, "full"], [sp, shortShown, "short"]] as const) {
    eq(has(obj, "middleMin"), shown.middleMin !== undefined, `${label}: ${part} middleMin presence`)
    eq(has(obj, "upperMin"), shown.upperMin !== undefined, `${label}: ${part} upperMin presence`)
  }
  return { p, sp, fullShown, shortShown }
}

// 1. Rounding boundaries and hours wording preserve raw estimates and match both strings.
{
  const cases = [
    { mid: 19, high: 20, midMin: 19, upperMin: 20 },
    { mid: 20, high: 20, midMin: 20, upperMin: 20 },
    { mid: 22, high: 24, midMin: 20, upperMin: 25 },
    { mid: 23, high: 25, midMin: 25, upperMin: 25 },
    { mid: 27, high: 28, midMin: 25, upperMin: 30 },
    { mid: 55, high: 55, midMin: 55, upperMin: 55 },
    { mid: 58, high: 60, midMin: 60, upperMin: 60 },
    { mid: 60, high: 64, midMin: 60, upperMin: 65 },
    { mid: 63, high: 65, midMin: 65, upperMin: 65 },
    { mid: 65, high: 65, midMin: 65, upperMin: 65 },
    { mid: 119, high: 120, midMin: 120, upperMin: 120 },
    { mid: 123, high: 125, midMin: 125, upperMin: 125 },
  ]
  for (let i = 0; i < cases.length; i++) {
    const c = cases[i]!
    const lowValue = 2 * c.mid - c.high
    need(lowValue > 0 && c.high <= 2 * lowValue, `rounding case ${c.mid}/${c.high} needs arithmetic midpoint`)
    const q = makeQuest({ id: `round-${c.mid}-${c.high}`, n: i + 1, state: "going" })
    const forecast = controlledForecast([q], { liveDurs: Float64Array.of(lowValue, c.high) })
    const label = `rounding ${c.mid}->${c.high}`
    const est = checkPure(label, q, [], { forecast, live: true }, { now: T0, live: true })
    need(est && est.known, `${label}: expected known estimate`)
    eq(est.middle, c.mid * M, `${label}: raw middle preserved`)
    eq(est.high, c.high * M, `${label}: raw high preserved`)
    eq(est.stepText, undefined, `${label}: matching Live estimate appears once`)
    const { p, sp } = expectPresentation(label, q, est, {
      start: "shown",
      target: "live",
      version: `${ETA_ESTIMATOR_VERSION}:kept`,
      fullText: `Live in about ${displayMinutes(c.midMin)}, at most ${displayMinutes(c.upperMin)}`,
      shortText: `about ${displayMinutes(c.midMin)}`,
    })
    eq(p.middleMin, c.midMin, `${label}: displayed midpoint`)
    eq(p.upperMin, c.upperMin, `${label}: displayed upper bound`)
    eq(sp.middleMin, c.midMin, `${label}: short midpoint`)
    eq(sp.upperMin, undefined, `${label}: short upper bound absent`)
    need(!has(sp, "upperMin"), `${label}: short upper bound key omitted`)
  }
}

// 2. Upper-only text has no midpoint; version includes the explicit estimator way.
{
  const q = makeQuest({ id: "at-most", n: 30, state: "going" })
  const forecast = controlledForecast([q], { liveDurs: Float64Array.of(1, 118) }, "dag-hazard")
  const est = checkPure("upper-only", q, [], { forecast, live: true }, { now: T0, live: true })
  need(est && est.known && est.atMostOnly, "upper-only: expected known at-most-only estimate")
  eq(est.high, 118 * M, "upper-only: raw high preserved")
  eq(est.stepText, undefined, "upper-only: matching Live bound appears once")
  const done = checkPure("Done", q, [], { forecast }, { now: T0, live: false })
  eq(done?.stepText, "Live: at most 2 h", "Done and Live stay distinct even with equal bounds")
  const { p, sp } = expectPresentation("upper-only", q, est, {
    start: "shown",
    target: "live",
    version: `${ETA_ESTIMATOR_VERSION}:dag-hazard`,
    fullText: "Live in at most 2 h",
    shortText: "at most 2 h",
  })
  eq(p.middleMin, undefined, "upper-only: full midpoint absent")
  eq(p.upperMin, 120, "upper-only: rounded upper bound")
  eq(sp.middleMin, undefined, "upper-only: short midpoint absent")
  eq(sp.upperMin, 120, "upper-only: short upper bound")
  need(!has(p, "middleMin"), "upper-only: full midpoint key omitted")
  need(!has(sp, "middleMin"), "upper-only: short midpoint key omitted")
}

// 3. Conditional starts: after your Go, after you decide, and Live/Done targets.
{
  const asking = makeQuest({ id: "asking", n: 31, state: "asking" })
  const askForecast = controlledForecast([asking], {
    postPlanDurs: Float64Array.of(10, 20),
  })
  const askEta = checkPure("asking", asking, [], { forecast: askForecast, live: true }, { now: T0, live: true })
  need(askEta && askEta.known, "asking: expected known estimate")
  eq(askEta.middle, 15 * M, "asking: raw middle preserved")
  eq(askEta.high, 20 * M, "asking: raw high preserved")
  const askShown = expectPresentation("asking", asking, askEta, {
    start: "go",
    target: "live",
    version: `${ETA_ESTIMATOR_VERSION}:kept`,
    fullText: "Live about 15 min after your Go",
    shortText: "about 15 min",
  })
  eq(askShown.p.middleMin, 15, "asking: displayed midpoint")
  eq(askShown.p.upperMin, undefined, "asking: hidden cap is not presented")
  eq(askShown.sp.middleMin, 15, "asking: short carries shown midpoint")
  eq(askShown.sp.upperMin, undefined, "asking: short has no hidden cap")
  need(!has(askShown.p, "upperMin"), "asking: full cap key omitted")
  need(!has(askShown.sp, "upperMin"), "asking: short cap key omitted")

  const askDone = checkPure("asking Done", asking, [], { forecast: askForecast, live: true }, { now: T0, live: false })
  need(askDone && askDone.known, "asking Done: expected known estimate")
  expectPresentation("asking Done", asking, askDone, {
    start: "go",
    target: "done",
    version: `${ETA_ESTIMATOR_VERSION}:kept`,
    fullText: "Done about 15 min after your Go",
    shortText: "about 15 min",
  })

  const deciding = makeQuest({ id: "deciding", n: 32, state: "push?" })
  const decideForecast = controlledForecast([deciding], { liveDurs: Float64Array.of(10, 20) })
  const decideEta = checkPure("decision", deciding, [], { forecast: decideForecast, live: true }, { now: T0, live: true })
  need(decideEta && decideEta.known, "decision: expected known estimate")
  const decideShown = expectPresentation("decision", deciding, decideEta, {
    start: "decision",
    target: "live",
    version: `${ETA_ESTIMATOR_VERSION}:kept`,
    fullText: "Live about 15 min after you decide",
    shortText: "about 15 min",
  })
  eq(decideShown.p.middleMin, 15, "decision: displayed midpoint")
  eq(decideEta.stepText, "Live: about 15 min more, at most 20 min", "decision: step still shows the cap")
  eq(decideShown.p.upperMin, undefined, "decision: hidden cap absent")
  eq(decideShown.sp.start, "decision", "decision: short keeps start condition")
  need(!has(decideShown.p, "upperMin"), "decision: full cap key omitted")

  const decidingAtMost = makeQuest({ id: "deciding-at-most", n: 33, state: "push?" })
  const decideWide = controlledForecast([decidingAtMost], { liveDurs: Float64Array.of(1, 118) })
  const decideAtMostEta = checkPure("decision upper-only", decidingAtMost, [], { forecast: decideWide, live: true }, { now: T0, live: true })
  need(decideAtMostEta && decideAtMostEta.known && decideAtMostEta.atMostOnly, "decision upper-only: expected at-most-only")
  const decideAtMostShown = expectPresentation("decision upper-only", decidingAtMost, decideAtMostEta, {
    start: "decision",
    target: "live",
    version: `${ETA_ESTIMATOR_VERSION}:kept`,
    fullText: "Live in at most 2 h after you decide",
    shortText: "at most 2 h",
  })
  eq(decideAtMostShown.p.middleMin, undefined, "decision upper-only: no midpoint")
  eq(decideAtMostShown.p.upperMin, 120, "decision upper-only: upper bound")
  eq(decideAtMostShown.sp.start, "decision", "decision upper-only: short keeps start")
}

// 4. Dependency waiting is included in the presented totals.
{
  const blocker = makeQuest({ id: "dep-blocker", n: 31, state: "going" })
  const waiting = makeQuest({ id: "dep-waiting", n: 32, state: "going", behind: [31] })
  const forecast = controlledForecast([waiting, blocker], { liveDurs: Float64Array.of(10, 20) })
  const u: Usual = { forecast, live: true }
  const blockEta = checkPure("blocker", blocker, [], u, { now: T0, live: true })
  need(blockEta && blockEta.known, "dependency blocker: expected known estimate")
  eq(blockEta.middle, 15 * M, "dependency blocker: raw middle")
  const depEta = checkPure("dependency", waiting, [], u, { now: T0, live: true })
  need(depEta && depEta.known, "dependency: expected known estimate")
  eq(depEta.middle, 30 * M, "dependency: raw middle includes waiting")
  eq(depEta.high, 40 * M, "dependency: raw high includes waiting")
  eq(depEta.waitsFor, 15 * M, "dependency: waitsFor preserved")
  eq(depEta.stepText, "Live: about 15 min more, at most 20 min", "dependency: keep the shorter step estimate")
  const shown = expectPresentation("dependency", waiting, depEta, {
    start: "shown",
    target: "live",
    version: `${ETA_ESTIMATOR_VERSION}:kept`,
    fullText: "Live in about 30 min, at most 40 min, with about 15 min of waiting for Quest 31",
    shortText: "about 30 min",
  })
  eq(shown.p.middleMin, 30, "dependency: displayed midpoint includes wait")
  eq(shown.p.upperMin, 40, "dependency: displayed upper bound includes wait")
  eq(shown.sp.middleMin, 30, "dependency: short midpoint includes wait")
  need(shown.p.middleMin! > 15, "dependency: total midpoint exceeds the blocker alone")
}

// 5. Live versus Done target, including usualMap fallback and options override.
{
  const q = makeQuest({ id: "targets", n: 40, state: "working" })
  const forecast = controlledForecast([q], { postPlanDurs: Float64Array.of(10, 20) })

  const liveEta = checkPure("live target", q, [], { forecast, live: true }, { now: T0 })
  need(liveEta && liveEta.known, "live target: expected known estimate")
  expectPresentation("live target", q, liveEta, {
    start: "shown",
    target: "live",
    version: `${ETA_ESTIMATOR_VERSION}:kept`,
    fullText: "Live in about 15 min, at most 20 min",
    shortText: "about 15 min",
  })

  const doneByArg = checkPure("done target", q, [], { forecast, live: true }, { now: T0, live: false })
  need(doneByArg && doneByArg.known, "done target: expected known estimate")
  expectPresentation("done target", q, doneByArg, {
    start: "shown",
    target: "done",
    version: `${ETA_ESTIMATOR_VERSION}:kept`,
    fullText: "Done in about 15 min, at most 20 min",
    shortText: "about 15 min",
  })

  const doneByUsual = checkPure("done usual", q, [], { forecast, live: false }, { now: T0 })
  need(doneByUsual && doneByUsual.known, "done usual: expected known estimate")
  expectPresentation("done usual", q, doneByUsual, {
    start: "shown",
    target: "done",
    version: `${ETA_ESTIMATOR_VERSION}:kept`,
    fullText: "Done in about 15 min, at most 20 min",
    shortText: "about 15 min",
  })
}

// 6. Unknown and excluded estimates have no presentation.
{
  const q = makeQuest({ id: "excluded", n: 50, state: "working" })
  const tooEarly = checkPure("too early", q, [], {}, { now: T0, live: true })
  need(tooEarly && !tooEarly.known, "too early: expected unknown estimate")
  eq(tooEarly.text, "Too early to say", "too early: wording preserved")
  need(!has(tooEarly, "presentation"), "too early: no full presentation")
  need(!has(tooEarly, "shortPresentation"), "too early: no short presentation")
  eq(tooEarly.presentation, undefined, "too early: presentation undefined")

  const blocked = makeQuest({ id: "blocked", n: 51, state: "going", behind: [999] })
  const blockedForecast = controlledForecast([blocked], { liveDurs: Float64Array.of(10, 20) })
  const blockedEta = checkPure("blocked unknown", blocked, [], { forecast: blockedForecast, live: true }, { now: T0, live: true })
  need(blockedEta && !blockedEta.known, "blocked unknown: expected unknown estimate")
  need(!has(blockedEta, "presentation"), "blocked unknown: no full presentation")
  need(!has(blockedEta, "shortPresentation"), "blocked unknown: no short presentation")

  const forecast = controlledForecast([q], { postPlanDurs: Float64Array.of(10, 20) })
  const u: Usual = { forecast, live: true }
  eq(eta(q, [], u, { now: T0, live: true, guest: true }), undefined, "guest view has no estimate")
  eq(eta(q, [], u, { now: T0, live: true, archived: true }), undefined, "archived view has no estimate")
  eq(eta({ ...q, small: true }, [], u, { now: T0, live: true }), undefined, "small quest has no estimate")
  for (const state of ["delivered", "stopped", "stuck", "paused"] as const) {
    eq(eta({ ...q, state }, [], u, { now: T0, live: true }), undefined, `${state} quest has no estimate`)
  }
}

console.log("All ETA presentation checks passed.")
