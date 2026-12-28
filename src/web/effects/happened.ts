/**
 * Which moments a change starts. One place for all pages, so that a moment plays once,
 * wherever its quest is seen in chat, on the board or on the quest page.
 */
import { needsYou } from "../../status.ts"
import type { Finding, Leader, Quest, Task } from "../../types.ts"
import { buildProgress } from "../game/glance/quest-you.ts"
import { passedFirstTry } from "../game/glance.ts"
import { questTransition, taskTransition, transitionLabel } from "./transition-label.ts"
import type { MomentDetail } from "./types.ts"

const open = (list: Finding[] | undefined) => new Set((list ?? []).filter(f => f.open && f.weight === "must").map(f => f.n))

/** How many quests of one God in a row passed at once, up to this one. */
export function streakOf(q: Quest, quests: Iterable<Quest>): number {
  const live = [...quests].filter(x => x.project === q.project && x.state === "delivered" && !x.report && x.id !== q.id && (x.ended ?? x.at) <= (q.ended ?? q.at))
    .sort((a, b) => (b.ended ?? b.at) - (a.ended ?? a.at))
  if (!passedFirstTry(q)) return 0
  let n = 1
  for (const x of live) { if (!passedFirstTry(x)) break; n++ }
  return n
}

/** Told at 3, and then at every fifth, so that it stays something special. */
export const tellsStreak = (n: number) => n === 3 || (n > 3 && n % 5 === 0)

function progress(q: Quest, parts: readonly Task[]) {
  return Math.round(buildProgress(q, parts) * 100)
}

function tally(parts: readonly Task[]) {
  return parts.length ? { total: parts.length, done: parts.filter(t => t.state === "done").length } : {}
}

export function confirmedDelivery(q: Quest, live?: string) {
  return q.state === "delivered" && Number.isFinite(q.ended) && !!live && !q.report && !q.broke && !q.undo
}

export function questMoments(old: Quest | undefined, q: Quest, quests: Iterable<Quest>, leaderName?: string, parts?: readonly Task[], live?: string): MomentDetail[] {
  const at = {
    questId: q.id,
    project: q.project,
    questN: q.n,
    questTitle: q.title,
    ...(q.hero ? { leaderId: q.hero } : {}),
    ...(leaderName ? { leaderName } : {}),
  }, list: MomentDetail[] = []
  const taken = () => list.push({ ...at, name: "taken" })
  if (!old) {
    // Already-running and completed quests can arrive in a backfill.
    if (q.state === "posted") list.push({ ...at, name: "posted" })
    if (q.state === "planning") taken()
  } else {
    if (old.state === "posted" && q.state === "planning") taken()
    if (old.state !== "judging" && q.state === "judging") list.push({ ...at, name: "judge" })
    if (old.state === "judging" && q.state === "working") list.push({ ...at, name: "back" })
    if (old.state === "judging" && (q.state === "push?" || q.state === "pushing")) list.push({ ...at, name: "passed" })
    if ((old.state !== "asking" && q.state === "asking") || (old.state !== "push?" && q.state === "push?")) {
      list.push({ ...at, name: "asks", decision: q.state === "push?" ? "release" : "plan" })
    }
    if (old.state !== "stuck" && q.state === "stuck") list.push({ ...at, name: "stuck", why: q.why })
    // What was open and is not any more is healed; what is open now and was not is a new wound.
    const before = open(old.findings), after = open(q.findings)
    const found = [...after].filter(n => !before.has(n)).length, healed = [...before].filter(n => !after.has(n)).length
    if (healed) list.push({ ...at, name: "healed", count: healed })
    if (found) {
      const back = list.find(m => m.name === "back")
      if (back) back.repairCount = found
      list.push({ ...at, name: "wound", count: found, ...(back && { repairCount: found }) })
    }
  }
  if (q.state === "delivered" && old?.state !== "delivered") {
    list.push({ ...at, name: "delivered", ended: q.ended, delivery: true, ...(q.report ? { report: true } : {}) })
    const n = q.report ? 0 : streakOf(q, quests)
    if (tellsStreak(n)) list.push({ ...at, name: "streak", count: n })
  }
  for (const event of list) {
    if (event.name === "judge" || event.name === "back" || event.decision === "release" || event.name === "delivered") {
      event.impact = {
        ...(parts && tally(parts)),
        ...(parts && old && { fromPct: progress(old, parts) }),
        ...(parts && { toPct: progress(q, parts) }),
        // Same public distinction as the victory page. A push alone is not live.
        ...(event.name === "delivered" && { confirmedLive: confirmedDelivery(q, live) }),
      }
    }
  }
  const change = old && questTransition(old, q)
  // In "passed, asks" only the decision carries the destination. Findings and
  // rewards beside a transition keep their own captions.
  const scene = list.find(d => d.name === "asks") ?? list.find(d =>
    d.name === "passed" || transitionLabel(d) !== undefined)
  if (scene) {
    scene.stateLabel = change?.stateLabel ?? transitionLabel(scene)
    if (change && scene.name === "stuck" && change.stateLabel !== "Stuck") {
      scene.stateExplanation = change.stateExplanation
      delete scene.why
    }
  } else if (change) {
    list.unshift({ ...at, ...change, captionOnly: true })
  }
  return list
}

/** A part that is done fills its vein. The last one says that all of it is built. */
export function taskMoments(old: Task | undefined, t: Task, q: Quest | undefined, parts: readonly Task[]): MomentDetail[] {
  const at = {
    questId: t.quest,
    project: q?.project,
    questN: q?.n,
    ...(q?.title ? { questTitle: q.title } : {}),
    taskN: t.n,
    taskTitle: t.title,
  }
  if (t.state === "done" && old?.state !== "done") {
    const last = parts.length > 1 && parts.every(p => p.id === t.id || p.state === "done")
    // live.ts has already replaced this task in the map. Reconstruct only
    // the known prior row, never assume an unseen task started at zero.
    const current = parts.some(p => p.id === t.id) ? parts.map(p => p.id === t.id ? t : p) : []
    const impact = {
      ...tally(current),
      ...(q && current.length && { toPct: progress(q, current) }),
      ...(q && current.length && old && old.quest === t.quest && {
        fromPct: progress(q, current.map(p => p.id === t.id ? old : p)),
      }),
    }
    return [{ ...at, name: last ? "task" : "vein", stateLabel: "Done", impact }]
  }
  const change = old && taskTransition(old, t)
  return change ? [{ ...at, ...change, captionOnly: true }] : []
}

export function leaderMoments(old: Leader | undefined, l: Leader): MomentDetail[] {
  if (!old || l.level <= old.level) return []
  return [{ name: "level", leaderId: l.id, leaderName: l.name, level: l.level, questId: l.quest ?? old.quest ?? l.done?.at(-1), project: l.project }]
}

export type News = { quest: string; project: string; kind: "live" | "you" | "part"; at: number }

/**
 * What happened while one was away. `feast` is up to where this person has seen quests go live, on any device;
 * `since` is when Ichor was last in front on this one.
 */
export function newsSince(quests: Iterable<Quest>, feast: number | undefined, since: number | undefined): News[] {
  const list: News[] = []
  for (const q of quests) {
    if (q.state === "delivered") {
      if (feast !== undefined && !q.report && typeof q.ended === "number" && q.ended > feast) list.push({ quest: q.id, project: q.project, kind: "live", at: q.ended })
      continue
    }
    if (since === undefined || q.state === "stopped") continue
    const events = (q.events ?? []).filter(e => e.at > since && e.what !== "step")
    const last = events.at(-1)
    if (!last) continue
    if (needsYou(q)) list.push({ quest: q.id, project: q.project, kind: "you", at: last.at })
    else if (events.some(e => e.what === "done" || e.what === "passed" || e.what === "back" || e.what === "taken")) list.push({ quest: q.id, project: q.project, kind: "part", at: last.at })
  }
  return list.sort((a, b) => b.at - a.at)
}
