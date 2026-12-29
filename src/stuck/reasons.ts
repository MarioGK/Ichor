/**
 * Reason-key classification, retry limits, lost-task capture, and case/stuck state transitions.
 */
import { inferCause } from "../history.ts"
import { alike } from "../leaders.ts"
import { tasksOf, type Kept } from "../quests.ts"
import { repairExhausted } from "../repair-ledger.ts"
import { endedStepKey, heldStep, slowTiming, type EndedStep } from "../slow.ts"
import { openWait } from "../status.ts"
import { all, get } from "../store.ts"
import type { LostTask, Quest, QuestHelp, QuestHelpCase, Run, StuckCause, Task } from "../types.ts"
import {
  EXCLUDED_PREPARE_WAITS,
  hasTwiceStepMovedOn,
  investigatedRepair,
  LOST_TASKS_MAX,
  nextWakeN,
  oneLine,
  OPEN_CASE_STATES,
  REASON_MAX_TRIES,
  runForCase,
  slowHelp,
  TOTAL_MAX_TRIES,
} from "./shared.ts"

/** Captures the failed tasks of the first plan before a replan removes them, capped at 80,000 chars total. */
export function recordLostTasks(tasks: Task[]): LostTask[] {
  const failed = tasks.filter(t => t.state === "stuck")
  if (!failed.length) return []
  const items: LostTask[] = failed.map(t => {
    const reasons = [...(t.tried ?? [])]
    if (t.why && !reasons.includes(t.why)) reasons.push(t.why)
    if (!reasons.length) reasons.push("failed")
    const model = t.run?.model ?? t.model
    return {
      n: t.n,
      title: t.title,
      brief: t.brief,
      ...(t.done_means && { done_means: t.done_means }),
      ...(t.files?.length && { files: [...t.files] }),
      ...(model && { model }),
      reasons,
      ...(t.run && { run: t.run }),
      ...(t.check && { check: t.check }),
    }
  })

  const measure = (x: LostTask) =>
    x.title.length
    + x.brief.length
    + (x.done_means?.length ?? 0)
    + (x.files?.reduce((a, f) => a + f.length, 0) ?? 0)
    + (x.model?.length ?? 0)
    + x.reasons.reduce((a, r) => a + r.length, 0)

  let total = items.reduce((a, x) => a + measure(x), 0)
  if (total <= LOST_TASKS_MAX) return items

  // Trim longest briefs and reasons proportionally until total fits within LOST_TASKS_MAX.
  const share = Math.max(500, Math.floor(LOST_TASKS_MAX / items.length))
  for (const x of items) {
    const overhead = x.title.length + (x.files?.reduce((a, f) => a + f.length, 0) ?? 0) + (x.model?.length ?? 0)
    const budget = Math.max(200, share - overhead)
    const briefMax = Math.floor(budget * 0.4)
    const doneMax = Math.floor(budget * 0.15)
    const reasonBudget = Math.max(100, budget - briefMax - doneMax)
    if (x.brief.length > briefMax) x.brief = `${x.brief.slice(0, Math.max(0, briefMax - 12))}…(cut)`
    if (x.done_means && x.done_means.length > doneMax) x.done_means = `${x.done_means.slice(0, Math.max(0, doneMax - 12))}…(cut)`
    const perReason = Math.max(80, Math.floor(reasonBudget / Math.max(1, x.reasons.length)))
    x.reasons = x.reasons.map(r => r.length > perReason ? `${r.slice(0, Math.max(0, perReason - 12))}…(cut)` : r)
  }

  // Final hard trim if still slightly over.
  total = items.reduce((a, x) => a + measure(x), 0)
  for (let i = items.length - 1; i >= 0 && total > LOST_TASKS_MAX; i--) {
    const x = items[i]!
    const cut = total - LOST_TASKS_MAX
    if (x.brief.length > 40) {
      const take = Math.min(x.brief.length - 20, cut)
      x.brief = `${x.brief.slice(0, x.brief.length - take)}…`
      total -= take
    }
  }
  return items
}

// --- Same-reason classification ---

/** Computes a reason key for a stuck quest. */
export function reasonKey(q: Pick<Quest, "id" | "left" | "lostTasks">, cause: StuckCause, tasks?: Task[]): string {
  if (cause === "rounds") {
    const nums = [...new Set((q.left?.findings ?? []).filter(n => Number.isInteger(n) && n > 0))].sort((a, b) => a - b)
    return nums.length ? `rounds:${nums.join(",")}` : "rounds"
  }
  if (cause === "plans") {
    const curTasks = tasks ?? all("task").filter(t => t.quest === q.id)
    const stuckTasks = curTasks.filter(t => t.state === "stuck")
    if (!stuckTasks.length) return "plans:leader"
    const kinds = [...new Set(stuckTasks.map(t => {
      const raw = t.tried?.at(-1) ?? t.why ?? ""
      return inferCause({ at: 0, what: "again", why: raw })
    }))].sort()
    const files = [...new Set(stuckTasks.flatMap(t => t.files ?? []).map(f => f.trim().toLowerCase()).filter(Boolean))].sort()
    const work = files.length
      ? files.slice(0, 12).join(",")
      : [...new Set(stuckTasks.map(t => oneLine(t.title).toLowerCase()).filter(Boolean))].sort().slice(0, 6).join(",")
    return `plans:${kinds.join("+")}|${work}`
  }
  return cause
}

/** True when two reason keys represent the same stuck reason; when in doubt, counts as the same. */
export function sameReason(oldKey: string, newKey: string, cause: StuckCause): boolean {
  if (oldKey === newKey) return true
  if (cause === "rounds") {
    if (!oldKey.startsWith("rounds") || !newKey.startsWith("rounds")) return false
    const parse = (k: string) => k.startsWith("rounds:") ? k.slice(7).split(",").map(Number).filter(n => Number.isInteger(n) && n > 0) : []
    const a = parse(oldKey), b = parse(newKey)
    if (!a.length || !b.length) return true
    return b.some(n => a.includes(n))
  }
  if (cause === "plans") {
    if (!oldKey.startsWith("plans:") || !newKey.startsWith("plans:")) return false
    if (oldKey === "plans:leader" || newKey === "plans:leader") return oldKey === newKey
    const [oldKind = "", oldWork = ""] = oldKey.slice(6).split("|")
    const [newKind = "", newWork = ""] = newKey.slice(6).split("|")
    if (!oldWork || !newWork) return true
    if (oldKind !== newKind) return false
    const a = oldWork.split(",").filter(Boolean)
    const b = newWork.split(",").filter(Boolean)
    if (!a.length || !b.length) return true
    return b.some(x => a.some(y => x === y || alike(x, y)))
  }
  return oldKey === newKey
}

function mergeRoundKeys(a: string, b: string): string {
  const parse = (k: string) => k.startsWith("rounds:") ? k.slice(7).split(",").map(Number).filter(n => Number.isInteger(n) && n > 0) : []
  const merged = [...new Set([...parse(a), ...parse(b)])].sort((x, y) => x - y)
  return merged.length ? `rounds:${merged.join(",")}` : "rounds"
}

export function bumpReasons(reasons: QuestHelp["reasons"], key: string, cause: StuckCause): QuestHelp["reasons"] {
  const next = reasons.map(r => ({ ...r }))
  const hit = next.find(r => sameReason(r.key, key, cause))
  if (hit) {
    hit.tries += 1
    if (cause === "rounds") hit.key = mergeRoundKeys(hit.key, key)
  } else {
    next.push({ key, tries: 1 })
  }
  return next
}

export function bumpExactReason(reasons: QuestHelp["reasons"], key: string): QuestHelp["reasons"] {
  const next = reasons.map(r => ({ ...r }))
  const hit = next.find(r => r.key === key)
  if (hit) hit.tries += 1
  else next.push({ key, tries: 1 })
  return next
}

/** Reason key for a non-stuck case so quest 51's per-reason limit (2 restarts) applies per step. */
export function caseReasonKey(c: Pick<QuestHelpCase, "what" | "step" | "n">): string {
  return c.n !== undefined ? `${c.what}:${c.step}:${c.n}` : `${c.what}:${c.step}`
}


/** Whether the hour clock may replace a running agent whose step time exceeded its HOUR limit. */
export function clockMayReplace(
  q: Quest,
  kind: "plan" | "build" | "repair" | "judge",
  r: Run,
  overMs: number,
): boolean {
  if (!slowHelp.on) return true
  const key = `${kind}:${r.thread}`
  if (q.goOn?.includes(key)) return false
  if (q.help?.case?.what === "slow" && q.help.case.key === key) {
    // A God that finds no room must not keep a hung agent from its clock.
    const { blocked, n, state, pending } = q.help
    return state === "looking" && !pending && blocked?.n === n
      && Date.now() - blocked.since >= slowTiming.holdMs && overMs >= slowTiming.holdMs
  }
  if (q.looked?.includes(key)) return true
  return overMs >= slowTiming.holdMs
}

/** True when `(step, n)` on `q` is held for an ended-twice case (always false when `slowHelp.on` is off). */
export function stepIsHeld(q: Quest, step: EndedStep, n?: number, now = Date.now()): boolean {
  if (!slowHelp.on) return false
  return !!heldStep(q, step, n, now)
}

export const twiceStepKey = endedStepKey

/** Timestamp to store in `quest.twiceReset[stepKey]` so all ends up to this restart are cleared without `resumed`. */
export function twiceResetMark(q: Quest, step: EndedStep, n: number | undefined, fallbackAt: number): number {
  let best = fallbackAt
  for (const e of q.events ?? []) {
    if (e.what !== "lost" && e.what !== "again") continue
    const matches =
      step === "leader" ? e.who === "leader"
      : step === "judge" ? e.who === "judge"
      : step === "check" ? e.who === "check" && e.n === n
      : (e.what === "lost" ? e.who === "task" && e.n === n : !e.who && e.n === n)
    if (matches && e.at > best) best = e.at
  }
  return best
}

/** True iff a non-stuck case's step is still running/open unchanged on this quest. */
export function isCaseStillActive(q: Quest, c: QuestHelpCase): boolean {
  if (!OPEN_CASE_STATES.has(q.state)) return false
  if (get("project", q.project)?.archived) return false
  // An agent that waits for its own answer is neither slow nor gone.
  if (c.thread && q.questions?.some(x => x.thread === c.thread && x.state === "open")) return false
  if (c.what === "twice") {
    if (!hasTwiceStepMovedOn(q, c)) return true
    // Non-held cases (lost server or helper check) still wake the God once even if the engine moved on;
    // applyWakeAnswer closes the note and does nothing when the step has already moved on.
    const isHeldKind = c.causes?.[1] === "answer" && c.step !== "check"
    return !isHeldKind && q.help?.state === "looking" && !q.help.pending
  }
  if (c.step === "plan") return q.state === "planning" && !!runForCase(q, c)
  if (c.step === "judge") return q.state === "judging" && !!runForCase(q, c)
  if (c.step === "build" || c.step === "repair" || c.step === "check") return q.state === "working" && !!runForCase(q, c)
  if (c.step === "prepare") {
    const qTasks = tasksOf(q)
    const hasAgent = (q.leader && q.leader.ended === undefined)
      || (q.judge && q.judge.ended === undefined)
      || (q.short?.by && q.short.by.ended === undefined)
      || qTasks.some(t => t.state === "running" && ((t.run && t.run.ended === undefined) || (t.check && t.check.ended === undefined)))
    if (hasAgent) return false
    const w = openWait(q)
    if (w.open && w.cause && EXCLUDED_PREPARE_WAITS.has(w.cause)) return false
    if (q.wants) return false
    const proofActive = (list?: Quest["proofs"]) => list?.some(pr => pr.state === "waits" || pr.state === "runs") ?? false
    if (proofActive(q.proofs) || qTasks.some(t => proofActive(t.proofs))) return false
    return !(q.events ?? []).some(e => e.what !== "added" && e.at > c.since)
  }
  return false
}

/** Computes the QuestHelp to save in the same write when a non-stuck case starts. */
export function onQuestCase(q: Quest, hCase: QuestHelpCase): QuestHelp {
  const prev = q.help
  const n = nextWakeN(q)
  const reasons = (prev?.reasons ?? []).map(r => ({ ...r }))
  const total = prev?.total ?? 0
  const key = caseReasonKey(hCase)
  const matchingTries = reasons
    .filter(r => r.key === key)
    .reduce((max, r) => Math.max(max, r.tries), 0)
  const mustAsk = matchingTries >= REASON_MAX_TRIES || total >= TOTAL_MAX_TRIES
  return {
    state: "looking",
    n,
    reasons,
    total,
    ...(mustAsk && { mustAsk: true }),
    ...(prev?.tried?.length && { tried: prev.tried }),
    case: hCase,
  }
}


/** Computes the QuestHelp to save in the same write when a quest enters state "stuck". */
export function onQuestStuck(q: Quest, cause: StuckCause): QuestHelp {
  const prev = q.help
  const n = nextWakeN(q)
  const reasons = (prev?.reasons ?? []).map(r => ({ ...r }))
  const total = prev?.total ?? 0
  const diagnosis = investigatedRepair(q)
  const key = reasonKey(q, cause)
  const flash = (q as Kept).flashFailures
  const mustAsk = (flash?.commit === q.commit && !!flash?.stop) || total >= TOTAL_MAX_TRIES || (diagnosis
    ? repairExhausted(q, diagnosis)
    : reasons.some(r => sameReason(r.key, key, cause) && r.tries >= REASON_MAX_TRIES))
  return {
    state: "looking",
    n,
    reasons,
    total,
    ...(mustAsk && { mustAsk: true }),
    ...(prev?.tried?.length && { tried: prev.tried }),
  }
}
