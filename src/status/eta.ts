/**
 * Honest plain-English time estimates (ETA) for open quests.
 */
import { asOf, estimateWithBehind, ETA_STEP_MS, type Forecast, type FullEstimate } from "../eta.ts"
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

function forecastClock(at: number) {
  return Math.floor(at / ETA_STEP_MS) * ETA_STEP_MS
}

export function displayedFinish(shown: EtaPresentation | undefined, at: number): number | undefined {
  if (shown?.start !== "shown") return
  const minutes = shown.middleMin ?? shown.upperMin
  if (minutes === undefined || !Number.isFinite(minutes) || !Number.isFinite(at)) return
  return forecastClock(at) + minutes * 60_000
}

function delayReason(e: Happened, firstPlan?: number): string | undefined {
  if (e.what === "back" || e.what === "again" || e.what === "lost") {
    const cause = inferCause(e)
    if (cause === "merge") return "other work had to be joined"
    if (cause === "server") return "a server stopped answering"
    if (cause === "limit") return "a model reached its limit"
    if (e.what === "back" && cause === "fault") return "the Angel found something"
    if (e.what === "again" && e.who === "leader") return "a new plan was needed"
    if (e.what === "again" && e.cause === "fault" && e.who === "check") return "a check found a problem"
  }
  if (e.what === "waits" && e.cause === "limit") return "a model reached its limit"
  if (e.what === "planned" && firstPlan !== undefined && e.at > firstPlan) return "a new plan was needed"
}

function changes(
  q: Quest, tasks: Task[], forecast: Forecast, est: FullEstimate,
  shown: EtaPresentation, issued: number, previous: EtaOpts["previous"],
): Pick<QuestEta, "revision" | "longer"> {
  const finish = displayedFinish(shown, issued)
  if (finish === undefined || q.wait?.owner) return {}
  const events = (q.events ?? []).filter(e => e.at <= issued).sort((a, b) => a.at - b.at)
  const last = events.at(-1)
  const firstPlan = events.find(e => e.what === "planned")?.at
  const waitReason = "it waits for another quest"
  let revision: QuestEta["revision"]
  let longer: string | undefined

  // Reprice both states on the same clock. Crossing a formatter tick or simply
  // spending time in a step cannot create a revision.
  function snapshot(at: number, clock: number) {
    const snap = asOf(q, tasks, at)
    if (snap.openWait.cause === "owner" || ["push?", "paused", "stuck", "stopped", "delivered"].includes(snap.quest.state)) return
    const value = estimateWithBehind(snap.quest, snap.tasks, forecast, clock)
    if (!value.blockedUnknown && Number.isFinite(value.middleMs) && value.middleMs > 0) return value
  }

  if (last && last.what !== "go" && last.what !== "answered" && last.at > q.at &&
    events[0]?.what === "posted" && events[0].at < last.at) {
    const before = snapshot(last.at - 1, last.at)
    const after = snapshot(last.at, last.at)
    if (before && after && before.atMostOnly === after.atMostOnly && after.atMostOnly === est.atMostOnly
      && after.waitsForQuestN === est.waitsForQuestN) {
      const clock = forecastClock(last.at)
      const fromAt = clock + roundEtaMinutes(before.middleMs) * 60_000
      const toAt = clock + roundEtaMinutes(after.middleMs) * 60_000
      const jump = after.middleMs - before.middleMs
      // An unrecorded change (for example a new retry timer) can supersede
      // the last event. Only explain a replay that still matches this display.
      const current = forecastClock(issued)
      if (fromAt !== toAt && Math.abs(jump) >= 60_000 &&
        (current === last.at ? after : snapshot(last.at, current))?.middleMs === est.middleMs) {
        const single = events.at(-2)?.at !== last.at
        const reason = jump > 0 && single
          ? last.what === "waits" && last.cause === "quest" && after.waitsForQuestN !== undefined
            ? waitReason : delayReason(last, firstPlan)
          : undefined
        revision = { fromAt, toAt, ...(reason && { reason }) }
        if (reason && (last.what === "back" || (jump >= TEN_MIN_MS && jump >= 0.2 * before.middleMs))) longer = "Takes longer: " + reason
      }
    }
  }

  // A supplied prior display takes precedence over reconstructed history.
  // Never carry a historical explanation onto a different pair of finishes.
  if (previous) {
    const prior = previous.estimate.presentation
    const fromAt = displayedFinish(prior, previous.at)
    if (!previous.estimate.known || !prior || fromAt === undefined || previous.at > issued || prior.quest !== shown.quest ||
      prior.target !== shown.target || prior.version !== shown.version ||
      (prior.middleMin === undefined) !== (shown.middleMin === undefined)) return {}
    const elapsed = forecastClock(issued) - forecastClock(previous.at)
    const rawDelta = elapsed + est.middleMs - previous.estimate.middle
    if (Math.abs(rawDelta) < 60_000 || finish === fromAt) return {}
    if (revision?.fromAt !== fromAt || revision.toAt !== finish) return { revision: { fromAt, toAt: finish } }
  }

  // Preserve the existing warning for an active prerequisite or second Angel
  // round only while the delay is supported by that wait or return event.
  if (!revision && est.waitsForMs && est.waitsForMs >= TEN_MIN_MS && est.waitsForMs >= 0.2 * (est.middleMs - est.waitsForMs)) {
    longer = "Takes longer: " + waitReason
  }
  if (!revision && q.round > 1 && q.state === "judging" && last?.what === "judge") {
    const back = events.findLast(e => e.what === "back" || e.what === "planned" || e.what === "again")
    if (back?.what === "back") {
      const before = snapshot(back.at - 1, back.at)
      const after = snapshot(back.at, back.at)
      const reason = delayReason(back)
      if (before && after && reason && after.middleMs > before.middleMs) longer = "Takes longer: " + reason
    }
  }
  return { ...(revision && { revision }), ...(longer && { longer }) }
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
  const now = forecastClock(issued)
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
    ...(est.waitsForQuestN !== undefined && { blockerN: est.waitsForQuestN }),
    ...changes(q, qTasks, forecast, est, presentation, issued, opts.previous),
  }
}
