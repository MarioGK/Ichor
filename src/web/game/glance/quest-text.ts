// --- Quest text builders (plain human words, <= 90 chars per line) ---
import { estimateEta, type EtaModel } from "../../../eta.ts"
import { inferCause } from "../../../history.ts"
import { isRecoveryReviewWait, isTechnicalHold, recoveryTaskNumber, technicalHoldLine } from "../../../recovery-hold.ts"
import { recoveryWaitLine } from "../../../status/waits.ts"
import { inferStuckCause, lookingLine, needsYou, shownQuestions } from "../../../status.ts"
import type { Quest, QuestState, StuckCause, Task } from "../../../types.ts"
import type { Tone } from "../types.ts"
import { deliveryLabel } from "../delivery.ts"
import type { QuestAnalysis } from "./analyze-runs.ts"
import { MAX_LINE, type PlanWithGets, type QuestWithCampaign } from "./shared.ts"
import {
  cleanGoalText,
  fitCompleteSentence,
  fitLabel,
  fmtWaitAge,
  hasCodeWords,
  hasMultipleClauses,
  joinWords,
  oneLine,
  questionLine,
  timesWord,
} from "./text.ts"

export function lastBackIsMerge(q: Quest): boolean {
  const evs = q.events ?? []
  for (let i = evs.length - 1; i >= 0; i--) {
    const e = evs[i]!
    if (e.what === "back") return inferCause(e) === "merge"
    if (e.what === "planned" || e.what === "posted") break
  }
  return false
}

export const isJoinTask = (t: Task, q: Quest): boolean => {
  if (/bring it together|what others changed|\bjoin\b/i.test(t.title)) return true
  if (t.role !== "repair" || /repair what the (?:judge|angel|short check) found/i.test(t.title)) return false
  if (t.state === "done") return false
  return lastBackIsMerge(q)
}

/**
 * Picks `gets` (<= 90 chars, never cut mid-sentence):
 * 1. `plan.gets` when present (future Ichor field).
 * 2. `quest.built` or `plan.summary` ONLY when single-clause, free of programmer words, and <= 90 chars.
 * 3. Otherwise prefers the quest's own title, cleaned of Git/file jargon.
 */
export function pickGets(q: Quest): string {
  const planGets = (q.plan as PlanWithGets | undefined)?.gets
  if (planGets?.trim()) {
    const fit = fitCompleteSentence(planGets, MAX_LINE, true)
    if (fit) return fit
  }

  const proseCandidates = [q.built, q.plan?.summary]
  for (let i = 0; i < proseCandidates.length; i++) {
    const raw = proseCandidates[i]
    if (!raw?.trim()) continue
    const trimmed = oneLine(raw)
    if (hasCodeWords(trimmed)) continue
    const firstMatch = /^.+?(?:[.!?](?=\s|$)|[。！？])/.exec(trimmed)
    const first = firstMatch ? firstMatch[0]!.trim() : trimmed
    if (hasMultipleClauses(first)) continue
    const fit = fitCompleteSentence(first, MAX_LINE, true)
    if (fit) return fit
  }

  const title = oneLine(q.title)
  if (title) {
    const fit = fitCompleteSentence(title, MAX_LINE, true)
    if (fit) return fit
  }

  const goal = cleanGoalText(q.goal)
  if (goal) {
    const fit = fitCompleteSentence(goal, MAX_LINE, true)
    if (fit) return fit
  }

  return fitCompleteSentence(title || goal, MAX_LINE, false) || `Quest ${q.n}.`
}

function behindWhySentence(
  nums: readonly number[] | undefined,
  waitSince: number | undefined,
  now: number,
  questByN?: Map<number, Quest>,
  tasksByQuest?: Map<string, Task[]>,
  model?: EtaModel,
  slots = 2,
): string {
  const unique = [...new Set(nums ?? [])].filter(n => Number.isFinite(n))
  const age = fmtWaitAge(waitSince, now)
  const lead = age ? `Waits ${age} for` : "Waits for"
  if (!unique.length) return `${lead} another quest to finish first.`

  if (unique.length === 1) {
    const n = unique[0]!
    const blocker = questByN?.get(n)
    if (blocker) {
      if (blocker.state === "stuck") return `${lead} quest ${n}, which is stuck.`
      if (needsYou(blocker)) return `${lead} quest ${n}, which needs you.`
      if (blocker.may && (blocker.state === "asking" || blocker.state === "push?")) return `${lead} quest ${n}, which waits for the owner.`
      if (blocker.state === "paused") return `${lead} quest ${n}, which is paused.`
      if (model) {
        const bTasks = tasksByQuest?.get(blocker.id) ?? []
        const bEta = estimateEta(blocker, bTasks, model, now, slots)
        if (bEta) {
          if (bEta.mid !== undefined) {
            const full = `${lead} quest ${n}, which is live in about ${bEta.mid} min.`
            return full.length <= MAX_LINE ? full : `${lead} quest ${n}, live in about ${bEta.mid} min.`
          }
          const full = `${lead} quest ${n}, live in at most ${bEta.high} min.`
          return full.length <= MAX_LINE ? full : `Waits for quest ${n}, live in at most ${bEta.high} min.`
        }
      }
    }
    return `${lead} quest ${n} to finish first.`
  }

  const list = joinWords(unique.slice(0, 3).map(n => `quest ${n}`))
  const more = unique.length > 3 ? ` and ${unique.length - 3} more` : ""
  return `${lead} ${list}${more} to finish first.`
}

export const STUCK_WHY: Record<StuckCause, string> = {
  plans: "Two plans failed, so the quest stopped.",
  rounds: "The Angel found problems in every round.",
  merge: "Other work kept changing the same places.",
  send: "The finished work could not go live.",
  live: "The live site did not update within 30 minutes.",
  answer: "An agent stopped giving usable answers.",
  error: "Something went wrong and the quest halted.",
}

function campaignNameOf(q: Quest): string | undefined {
  const raw = (q as QuestWithCampaign).campaign?.name
  if (!raw?.trim()) return undefined
  return fitLabel(raw, 56) || undefined
}

function campaignWaitingWhy(
  name: string,
  behind: readonly number[] | undefined,
  now: number,
  opts: { questByN?: Map<number, Quest>; tasksByQuest?: Map<string, Task[]>; model?: EtaModel; slots?: number },
): string {
  const unique = [...new Set(behind ?? [])].filter(n => Number.isFinite(n))
  if (unique.length === 1 && opts.questByN && opts.model) {
    const n = unique[0]!
    const blocker = opts.questByN.get(n)
    if (blocker && blocker.state !== "stuck" && blocker.state !== "paused" && !needsYou(blocker)) {
      const bEta = estimateEta(blocker, opts.tasksByQuest?.get(blocker.id) ?? [], opts.model, now, opts.slots ?? 2)
      if (bEta) {
        const tail = bEta.mid !== undefined
          ? `quest ${n} is live in about ${bEta.mid} min.`
          : `quest ${n} is live in at most ${bEta.high} min.`
        const combined = `Next in ${name}; ${tail}`
        if (combined.length <= MAX_LINE) return combined
      }
    }
  }
  return `Next in ${name}.`
}

export const CASE_STATES: ReadonlySet<QuestState> = new Set(["posted", "planning", "working", "judging", "pushing"])

export function buildWhy(
  q: Quest,
  an: QuestAnalysis,
  now: number,
  opts: {
    guest?: boolean
    archived?: boolean
    questByN?: Map<number, Quest>
    tasksByQuest?: Map<string, Task[]>
    model?: EtaModel
    slots?: number
  },
): string | undefined {
  if (opts.guest || opts.archived) return undefined
  if (q.state === "paused") {
    const reason = q.why?.trim()
    if (reason) return reason
    const age = fmtWaitAge(an.stateSince, now)
    return age ? `Paused ${age} ago; resumes when you press Resume.` : "Paused until you press Resume."
  }

  // What a member may not do waits for the owner.
  if (q.may && !needsYou(q)) {
    if (q.state === "asking") return "The plan waits for the owner."
    if (q.state === "push?") return "It passed. The owner puts it live."
    if (q.wants?.models.some(m => m.until === undefined)) return "The owner picks another model."
    if (an.openWait.open && an.openWait.cause === "owner") return "It waits for the owner."
    if (CASE_STATES.has(q.state) && q.help?.case && q.help.state === "asked") return "It waits for the owner."
  }

  if (q.wants && q.state !== "delivered" && q.state !== "stopped") {
    const age = fmtWaitAge(an.openWait.at, now)
    const free = q.wants.models.some(m => m.until === undefined)
    if (free) return age ? `Waits ${age} for you to pick another model.` : "Waits for you to pick another model."
    const soonest = q.wants.models
      .map(m => m.until)
      .filter((u): u is number => typeof u === "number" && u > now)
      .sort((a, b) => a - b)[0]
    if (soonest !== undefined) {
      const rem = Math.max(1, Math.round((soonest - now) / 60_000))
      return age ? `Waits ${age} for model limit; resets in ${rem} min.` : `Waits for model limit; resets in ${rem} min.`
    }
    return age ? `Waits ${age} for a model limit to reset.` : "Waits for a model limit to reset."
  }

  if (q.state === "stuck") {
    if (q.help?.state === "looking") return lookingLine(q.help)
    if (q.help?.state === "waiting") {
      const waiting = recoveryWaitLine(q)
      if (waiting) return waiting
      if (q.help.until !== undefined) {
        const mins = Math.max(1, Math.round((q.help.until - now) / 60_000))
        return `Waits ${mins} ${mins === 1 ? "minute" : "minutes"}, then goes on by itself.`
      }
      return "Waits a moment, then goes on by itself."
    }
    const stuckCause = inferStuckCause(q)
    const fallbackStuck = q.small && stuckCause === "plans" ? STUCK_WHY.error : STUCK_WHY[stuckCause]
    if (!q.may && q.help?.state === "asked" && q.help.question) {
      return questionLine(q.help.question) || fallbackStuck
    }
    return fallbackStuck
  }

  if (CASE_STATES.has(q.state) && q.help?.case) {
    if (q.help.state === "looking") return lookingLine(q.help, q.help.case)
    if (q.help.state === "asked" && q.help.question) return questionLine(q.help.question)
  }

  const campName = campaignNameOf(q)

  if ((q.state === "planning" || q.state === "working") && !q.anyway && q.behind?.length) {
    if (campName) return campaignWaitingWhy(campName, q.behind, now, opts)
    return behindWhySentence(q.behind, an.openWait.at ?? q.ready, now, opts.questByN, opts.tasksByQuest, opts.model, opts.slots)
  }

  if (an.openWait.open && q.state !== "delivered" && q.state !== "stopped") {
    if (campName) return campaignWaitingWhy(campName, q.behind, now, opts)
    const age = fmtWaitAge(an.openWait.at, now)
    const lead = age ? `Waits ${age} for` : "Waits for"
    switch (an.openWait.cause) {
      case "quest":
        return behindWhySentence(q.behind, an.openWait.at, now, opts.questByN, opts.tasksByQuest, opts.model, opts.slots)
      case "room":
        return `${lead} a free server; starts when one frees up.`
      case "limit":
        return `${lead} a model limit to reset.`
      case "git":
        if (isTechnicalHold(q.why)) return technicalHoldLine(q.why)
        return `${lead} project storage; starts once it is free.`
      case "owner":
        if (isRecoveryReviewWait(q.why)) {
          const clean = oneLine(q.why!)
          if (clean.length <= MAX_LINE && !hasCodeWords(clean) && !/\b(?:conflict|judg(?:e|ing|ed)|main|nan|undefined)\b/i.test(clean)) {
            return clean
          }
          const taskN = recoveryTaskNumber(q.why)
          const msg = age
            ? (taskN
              ? `Waits ${age}: task ${taskN} needs recovery review before retry.`
              : `Waits ${age}: recovery stopped; review records before retry.`)
            : (taskN
              ? `Task ${taskN} needs recovery review before retry.`
              : "Recovery stopped; review records before retry.")
          return fitCompleteSentence(msg, MAX_LINE, false) || (taskN
            ? `Task ${taskN} needs recovery review before retry.`
            : "Recovery stopped; review records before retry.")
        }
        return `${lead} your decision.`
      default:
        return age ? `Waits ${age} before the next step starts.` : "Waits before the next step starts."
    }
  }

  if (q.state === "posted" && campName) {
    return campaignWaitingWhy(campName, q.behind, now, opts)
  }

  if (q.state === "asking") {
    const age = fmtWaitAge(an.stateSince, now)
    return age ? `Plan ready for ${age}; starts when you press Start.` : undefined
  }
  if (q.state === "push?") {
    const age = fmtWaitAge(an.stateSince, now)
    return age ? `Passed ${age} ago; goes live when you approve.` : undefined
  }

  if (!q.small && q.large && q.state === "planning") {
    return "This was not small after all, so a Leader is planning it."
  }

  // Explain long times from real rounds, joins, replans, retries, or lost runs.
  const clauses: string[] = []
  if (an.judgeBacks > 0) clauses.push(`The Angel found something ${timesWord(an.judgeBacks)}`)
  if (an.mergeBacks > 0) {
    clauses.push(clauses.length ? `other work went live first ${timesWord(an.mergeBacks)}` : `Other work went live first ${timesWord(an.mergeBacks)}`)
  }
  if (q.replanned && clauses.length < 2) {
    clauses.push(clauses.length ? "a second plan took over" : "The first plan failed, so a second plan took over")
  }
  if (clauses.length) {
    const joined = clauses.length === 2 ? `${clauses[0]}, and ${clauses[1]}.` : `${clauses[0]}.`
    if (joined.length <= MAX_LINE) return joined
    return `${clauses[0]}.`
  }
  if (an.lostRuns >= 2) return `A server or model limit interrupted work ${timesWord(an.lostRuns)}.`
  if (an.taskFaults >= 2) return `Checks sent a part back ${timesWord(an.taskFaults)}.`
  if (q.state === "going") {
    const age = fmtWaitAge(q.pushed, now)
    return age ? `Sent ${age} ago; waiting for the live site to update.` : "Waiting for the live site to update."
  }
  return undefined
}

export function buildStateLabel(
  q: Quest,
  qTasks: readonly Task[],
  an: QuestAnalysis,
  opts: { live?: string; archived?: boolean; guest?: boolean },
): { state: string; tone: Tone } {
  if (opts.archived) {
    if (q.state === "delivered") return { state: deliveryLabel(q, opts.live), tone: "done" }
    if (q.state === "stopped") return { state: q.joined !== undefined ? "Joined" : q.undo ? "Taken back" : "Stopped", tone: "calm" }
    return { state: "Archived", tone: "calm" }
  }
  if (!opts.guest && q.wants && q.state !== "delivered" && q.state !== "stopped" && q.state !== "paused") {
    // With every model at its limit there is nothing to choose: it goes on by itself.
    return needsYou(q) ? { state: "Choose model", tone: "you" } : { state: "Waiting", tone: "wait" }
  }
  if (!opts.guest && CASE_STATES.has(q.state) && q.help?.case) {
    if (q.help.state === "looking") return { state: "Looking", tone: "run" }
    if (q.help.state === "asked") return needsYou(q) ? { state: "Needs you", tone: "you" } : { state: "Waiting", tone: "wait" }
  }
  if (
    q.state !== "delivered"
    && q.state !== "stopped"
    && q.state !== "paused"
    && q.state !== "asking"
    && q.state !== "push?"
    && q.state !== "stuck"
    && shownQuestions(q).length > 0
  ) {
    return { state: "Question", tone: "you" }
  }
  switch (q.state) {
    case "posted":
      return { state: !opts.guest && an.openWait.open ? "Waiting" : "Queued", tone: "wait" }
    case "planning":
      return !opts.guest && an.openWait.open
        ? { state: "Waiting", tone: "wait" }
        : { state: "Planning", tone: "run" }
    case "asking":
      return { state: "Plan ready", tone: needsYou(q) ? "you" : "wait" }
    case "working": {
      if (!opts.guest && !q.anyway && q.behind?.length) return { state: "Waiting", tone: "wait" }
      if (!opts.guest && an.openWait.open && an.openWait.cause === "owner") {
        const hasRecoveryHold = qTasks.length > 0 ? qTasks.some(t => !!t.recoveryHold) : isRecoveryReviewWait(q.why)
        if (hasRecoveryHold) return !q.may ? { state: "Needs you", tone: "you" } : { state: "Waiting", tone: "wait" }
      }
      const running: Task[] = []
      for (let i = 0; i < qTasks.length; i++) if (qTasks[i]!.state === "running") running.push(qTasks[i]!)
      if (!running.length && !opts.guest && an.openWait.open) return { state: "Waiting", tone: "wait" }
      if (!opts.guest && running.length > 0) {
        const allCheck = running.every(t => t.check && !t.check.ended)
        const allRepair = running.every(t => t.role === "repair")
        if (allRepair) {
          const joining = running.some(t => isJoinTask(t, q))
          return { state: joining ? "Joining" : "Repairing", tone: "run" }
        }
        if (allCheck) return { state: "Checking", tone: "run" }
      }
      return { state: "Being built", tone: "run" }
    }
    case "judging":
      if (!opts.guest && an.openWait.open) return { state: "Waiting", tone: "wait" }
      if (!opts.guest && q.short) return { state: "Quick check", tone: "run" }
      if (!opts.guest && !(q.judge && q.judge.ended === undefined) && an.lastEvent?.what === "step" && an.lastEvent.step === "test") {
        return { state: q.round > 1 ? `Checking, round ${q.round}` : "Checking", tone: "run" }
      }
      return { state: q.round > 1 ? `Angel, round ${q.round}` : "Angel", tone: "run" }
    case "push?":
      return { state: "Ready for live", tone: needsYou(q) ? "you" : "wait" }
    case "pushing":
      if (!opts.guest && an.openWait.open) return { state: "Waiting", tone: "wait" }
      return { state: "Going live", tone: "run" }
    case "going":
      return { state: "Going live", tone: "run" }
    case "delivered":
      return { state: deliveryLabel(q, opts.live), tone: "done" }
    case "stopped":
      return { state: q.joined !== undefined ? "Joined" : q.undo ? "Taken back" : "Stopped", tone: "calm" }
    case "stuck":
      if (!opts.guest && q.help?.state === "looking") return { state: "Looking", tone: "run" }
      if (!opts.guest && q.help?.state === "waiting") return { state: "Waiting", tone: "wait" }
      return { state: "Stuck", tone: "bad" }
    case "paused":
      return { state: "Paused", tone: "wait" }
  }
}
