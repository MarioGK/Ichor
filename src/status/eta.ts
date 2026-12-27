/**
 * Honest plain-English time estimates (ETA) for open quests.
 */
import { asOf, estimateOwn, estimateWithBehind, ETA_STEP_MS, lastHappened, workingMs, type Forecast } from "../eta.ts"
import { inferCause } from "../history.ts"
import type { Happened, Quest, Task } from "../types.ts"
import { clip, MAX_SENTENCE, openWait, type EtaOpts, type QuestEta, type StepEta, type Usual } from "./shared.ts"
import { STEP_LABELS } from "./steps.ts"

const TEN_MIN_MS = 10 * 60_000
const TOO_EARLY = "Too early to say"

/** Bump when the estimator or its displayed promise changes. */
export const ETA_ESTIMATOR_VERSION = "eta-2"

export type EtaPresentation = {
  quest: string
  middleMin?: number
  upperMin?: number
  start: "shown" | "go" | "decision"
  target: "live" | "done"
  version: string
}

function roundEtaMinutes(ms: number): number {
  const raw = Math.max(1, Math.round(ms / 60_000))
  return raw >= 20 ? Math.round(raw / 5) * 5 : raw
}

function fmtEtaMinutes(mins: number): string {
  if (mins < 60) return `${mins} min`
  const h = Math.floor(mins / 60)
  const rem = mins % 60
  return rem ? `${h} h ${rem}` : `${h} h`
}

function displaysAmount(text: string, label: "about" | "at most", mins: number): boolean {
  const token = `${label} ${fmtEtaMinutes(mins)}`
  for (let at = text.indexOf(token); at >= 0; at = text.indexOf(token, at + token.length)) {
    const before = at > 0 ? text[at - 1]! : ""
    if (/[0-9]/.test(before)) continue
    if (/^\s*[0-9]/.test(text.slice(at + token.length))) continue
    return true
  }
  return false
}

function presentationFor(input: {
  quest: string
  text: string
  middleMin?: number
  upperMin?: number
  start: EtaPresentation["start"]
  target: EtaPresentation["target"]
  version: string
}): EtaPresentation {
  const middleMin = input.middleMin !== undefined && displaysAmount(input.text, "about", input.middleMin)
    ? input.middleMin
    : undefined
  const upperMin = input.upperMin !== undefined && displaysAmount(input.text, "at most", input.upperMin)
    ? input.upperMin
    : undefined
  return {
    quest: input.quest,
    ...(middleMin !== undefined && { middleMin }),
    ...(upperMin !== undefined && { upperMin }),
    start: input.start,
    target: input.target,
    version: input.version,
  }
}

function longerCauseFromEvent(e: Happened, firstPlannedAt?: number): string | undefined {
  if (e.what === "back") {
    return inferCause(e) === "merge"
      ? "Takes longer: other work had to be joined"
      : "Takes longer: the Angel found something"
  }
  if (e.what === "again") {
    const c = inferCause(e)
    if (c === "merge") return "Takes longer: other work had to be joined"
    if (c === "server") return "Takes longer: a server stopped answering"
    if (c === "limit") return "Takes longer: a model reached its limit"
    if (e.who === "leader") return "Takes longer: a new plan was needed"
    return "Takes longer: a check found a problem"
  }
  if (e.what === "lost") {
    const c = inferCause(e)
    if (c === "server") return "Takes longer: a server stopped answering"
    if (c === "limit") return "Takes longer: a model reached its limit"
    return undefined
  }
  if (e.what === "waits") {
    if (e.cause === "limit") return "Takes longer: a model reached its limit"
    if (e.cause === "quest") return "Takes longer: it waits for another quest"
    return undefined
  }
  if (e.what === "planned" && firstPlannedAt !== undefined && e.at > firstPlannedAt) {
    return "Takes longer: a new plan was needed"
  }
  return undefined
}

function detectLonger(
  q: Quest,
  qTasks: Task[],
  forecast: Forecast,
  est: ReturnType<typeof estimateWithBehind>,
  now: number,
): string | undefined {
  const evs = (q.events ?? []).filter(e => e.at <= now).sort((a, b) => a.at - b.at)
  const firstPlanned = evs.find(e => e.what === "planned")
  const firstPlannedAt = firstPlanned?.at

  // 1. Check whether any single delay event moved the middle end by at least 10 min and 20 percent.
  for (let i = evs.length - 1; i >= 0; i--) {
    const e = evs[i]!
    const label = longerCauseFromEvent(e, firstPlannedAt)
    if (!label || e.at <= q.at) continue
    const beforeSnap = asOf(q, qTasks, e.at - 1)
    const afterSnap = asOf(q, qTasks, e.at)
    const beforeEst = estimateOwn(beforeSnap.quest, beforeSnap.tasks, forecast, e.at - 1, est.way, beforeSnap.lastBackCause)
    const afterEst = e.what === "waits" && e.cause === "quest"
      ? estimateWithBehind(afterSnap.quest, afterSnap.tasks, forecast, e.at, est.way)
      : estimateOwn(afterSnap.quest, afterSnap.tasks, forecast, e.at, est.way, afterSnap.lastBackCause)
    if (beforeEst.highMs <= 0 || afterEst.highMs <= 0) continue
    const jump = afterEst.middleMs - beforeEst.middleMs
    if (jump >= TEN_MIN_MS && jump >= 0.2 * Math.max(1, beforeEst.middleMs)) {
      return label
    }
  }

  // Also check if an active behind-quest wait itself moved the middle end by >= 10 min and >= 20 percent.
  if (est.waitsForMs !== undefined && est.waitsForMs >= TEN_MIN_MS) {
    const ownMid = Math.max(1, est.middleMs - est.waitsForMs)
    if (est.waitsForMs >= 0.2 * ownMid) {
      return "Takes longer: it waits for another quest"
    }
  }

  // 2. Check whether present middle end is later than the upper end told when the plan was made.
  if (firstPlannedAt !== undefined && firstPlannedAt <= now) {
    const planSnap = asOf(q, qTasks, firstPlannedAt)
    const base = estimateOwn(planSnap.quest, planSnap.tasks, forecast, firstPlannedAt, est.way, planSnap.lastBackCause)
    const elapsedWork = workingMs(q, qTasks, firstPlannedAt, now)
    if (base.highMs > 0 && elapsedWork + est.middleMs > base.highMs) {
      for (let i = evs.length - 1; i >= 0; i--) {
        const e = evs[i]!
        if (e.at < firstPlannedAt) break
        const label = longerCauseFromEvent(e, firstPlannedAt)
        if (label) return label
      }
      if (!q.anyway && q.behind?.length && est.waitsForMs) return "Takes longer: it waits for another quest"
      if (q.wants) return "Takes longer: a model reached its limit"
      return "Takes longer: this step takes more time than usual"
    }
  }

  return undefined
}

/**
 * Honest time estimate for an open quest from workspace history, in plain English.
 * Returns undefined for guests, archived workspaces, and delivered, stopped, stuck or paused quests.
 */
export function eta(
  q: Quest,
  tasks: Task[] = [],
  usualMap?: Usual,
  opts: EtaOpts = {},
): QuestEta | undefined {
  if (q.small || opts.guest || opts.archived) return undefined
  if (q.state === "delivered" || q.state === "stopped" || q.state === "stuck" || q.state === "paused") {
    return undefined
  }

  const forecast = usualMap?.forecast
  if (!forecast) {
    return { known: false, middle: 0, low: 0, high: 0, text: TOO_EARLY }
  }

  // Cut to one clock step: the server, the God, the command line and each page then say the same.
  const issued = opts.now ?? Date.now()
  const now = Math.floor(issued / ETA_STEP_MS) * ETA_STEP_MS
  if (forecast.estimationVersion !== "baseline" && q.events?.some(e => e.at > issued)) {
    q = { ...q, events: q.events.filter(e => e.at <= issued) }
  }
  const qTasks = tasks.filter(t => t.quest === q.id)
  const est = estimateWithBehind(q, qTasks, forecast, now)

  if (
    est.blockedUnknown
    || !Number.isFinite(est.middleMs)
    || !Number.isFinite(est.lowMs)
    || !Number.isFinite(est.highMs)
    || est.middleMs <= 0
    || est.lowMs <= 0
    || est.highMs <= 0
  ) {
    return { known: false, middle: 0, low: 0, high: 0, text: TOO_EARLY }
  }

  const target: EtaPresentation["target"] = (opts.live ?? usualMap?.live) ? "live" : "done"
  const lead = target === "live" ? "Live" : "Done"
  const midMin = roundEtaMinutes(est.middleMs)
  const highMin = Math.max(midMin, roundEtaMinutes(est.highMs))
  const midStr = fmtEtaMinutes(midMin)
  const highStr = fmtEtaMinutes(highMin)

  const w = openWait(q)
  const ownerFirst = q.state === "asking"
    || q.state === "push?"
    || !!q.wants
    || (w.open && w.cause === "owner")

  const start: EtaPresentation["start"] = !ownerFirst ? "shown" : q.state === "asking" ? "go" : "decision"

  let text: string
  if (est.atMostOnly) {
    if (ownerFirst) {
      text = q.state === "asking"
        ? `${lead} in at most ${highStr} after your Go`
        : `${lead} in at most ${highStr} after you decide`
    } else if (est.waitsForMs !== undefined && est.waitsForMs > 0 && est.waitsForQuestN !== undefined) {
      const waitStr = fmtEtaMinutes(roundEtaMinutes(est.waitsForMs))
      const waitWord = est.waitsAtMostOnly ? "at most" : "about"
      text = `${lead} in at most ${highStr}, with ${waitWord} ${waitStr} of waiting for Quest ${est.waitsForQuestN}`
    } else {
      text = `${lead} in at most ${highStr}`
    }
  } else if (ownerFirst) {
    text = q.state === "asking"
      ? `${lead} about ${midStr} after your Go`
      : `${lead} about ${midStr} after you decide`
  } else if (est.waitsForMs !== undefined && est.waitsForMs > 0 && est.waitsForQuestN !== undefined) {
    const waitStr = fmtEtaMinutes(roundEtaMinutes(est.waitsForMs))
    const waitWord = est.waitsAtMostOnly ? "at most" : "about"
    text = `${lead} in about ${midStr}, at most ${highStr}, with ${waitWord} ${waitStr} of waiting for Quest ${est.waitsForQuestN}`
  } else {
    text = `${lead} in about ${midStr}, at most ${highStr}`
  }
  text = clip(text, MAX_SENTENCE)

  const stepMidMin = roundEtaMinutes(est.stepMiddleMs)
  const stepHighMin = Math.max(stepMidMin, roundEtaMinutes(est.stepHighMs))
  const step: StepEta = {
    step: est.step,
    middle: est.stepMiddleMs,
    high: est.stepHighMs,
  }
  const stepText = clip(
    est.atMostOnly
      ? `${STEP_LABELS[est.step]}: at most ${fmtEtaMinutes(stepHighMin)}`
      : `${STEP_LABELS[est.step]}: about ${fmtEtaMinutes(stepMidMin)} more, at most ${fmtEtaMinutes(stepHighMin)}`,
    MAX_SENTENCE,
  )
  const short = est.atMostOnly ? `at most ${highStr}` : `about ${midStr}`
  const version = `${forecast.estimationVersion === "baseline" ? "eta-1" : ETA_ESTIMATOR_VERSION}:${est.way}`
  const presentation = presentationFor({
    quest: q.id,
    text,
    ...(est.atMostOnly
      ? { upperMin: highMin }
      : ownerFirst ? { middleMin: midMin } : { middleMin: midMin, upperMin: highMin }),
    start,
    target,
    version,
  })
  const shortPresentation = presentationFor({
    quest: q.id,
    text: short,
    ...(est.atMostOnly ? { upperMin: highMin } : { middleMin: midMin }),
    start,
    target,
    version,
  })
  // Up to the last thing that happened, which may be a moment after the cut clock.
  const longer = detectLonger(q, qTasks, forecast, est, Math.max(now, lastHappened(q, qTasks, now)))

  return {
    known: true,
    middle: est.middleMs,
    low: est.lowMs,
    high: est.highMs,
    ...(est.atMostOnly && { atMostOnly: true }),
    step,
    ...(est.waitsForMs !== undefined && est.waitsForMs > 0 && { waitsFor: est.waitsForMs }),
    text,
    stepText,
    short,
    presentation,
    shortPresentation,
    ...(longer && { longer }),
  }
}
