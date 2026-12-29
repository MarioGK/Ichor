/** Who may join with main now, and who hears that main moved on. */
import { holdVoice } from "./voice-hold.ts"
import { currentReview } from "../ichor-review-proof.ts"
import { needsIchorTypecheck } from "../ichor-typecheck.ts"
import { openBlockers } from "../angel-blockers.ts"
import { isFlash } from "../model-sets.ts"
import { flashAnswered, flashRetryPrompt } from "./flash-verdict.ts"
import { liveReview, verdictOf } from "./seraphim.ts"
import { verdictNeedsCorrection, VERDICT_AGAIN } from "./seraph-plan.ts"
import * as prompts from "../prompts.ts"
import { hasUnreadAsk, hear } from "../ask.ts"
import { createAskRunner, type AttendTarget } from "../ask-run.ts"
import { hasSplit } from "../campaign.ts"
import { cleanPath, touches } from "../leaders.ts"
import { findRepo, isMultiRepo, questTouchedRepos, repoTarget } from "../repos.ts"
import { all, get, taskForQuest, remove, save } from "../store.ts"
import * as t3 from "../t3.ts"
import { joinAllWhy, pickRiders, rideWhy, type Car } from "../train.ts"
import { turns, turnWhy, type Clash } from "../turn.ts"
import type { Joined } from "../together.ts"
import type { Project, Quest } from "../types.ts"
import { isLeftover } from "../leftovers.ts"
import { QUIET_MS, looks, type Seen, patientAnswer, tellRun, settle, halt, over, serverOf, voiceTurn } from "./threads.ts"
import { type Kept, type KeptRun, type KeptTask, message, hash, clean, tasksOf, branchOf, fresh, unchanged } from "./kept.ts"
import { writeQuest, move, closeWait } from "./record.ts"
import { mainFrom, questLine, numbers } from "./say.ts"
import { taskWaits, wait } from "./waits.ts"
import { questFilesOf } from "./lane.ts"
import { testing } from "./together.ts"
import { repair } from "./repair.ts"
import { busy, wakeQuest, wakeTask } from "../quests.ts"

export function markMainMoved(p: Project, by?: Quest, label = by && questLine(by), repo?: string) {
  const at = Date.now()
  const target = repo ? findRepo(p, repo) : undefined
  const smallFiles = by?.small && by.files ? by.files.map(cleanPath).filter(Boolean) : undefined
  for (const o of all("quest") as Kept[]) {
    if (o.project !== p.id || o.id === by?.id) continue
    if (o.state === "delivered" || o.state === "stopped" || o.state === "going") continue
    if (target && isMultiRepo(p)) {
      const touched = questTouchedRepos(p, tasksOf(o), o)
      if (!touched.some(r => r.id === target.id)) continue
    }
    if (smallFiles) {
      const theirs = questFilesOf(o).map(cleanPath).filter(Boolean)
      if (!theirs.some(f => smallFiles.some(sf => touches(f, sf)))) continue
    }
    save("quest", { ...o, moved: { at, by: label ?? o.moved?.by } } as Kept)
  }
}

/** Many pushes in a row are taken in together: the first at once, the others a minute later. */
export const TOGETHER_MS = Number(process.env.ICHOR_TOGETHER_MS ?? 60_000)
export const marked = new Map<string, number>()
export const toMark = new Map<string, ReturnType<typeof setTimeout>>()
/**
 * GitHub says that the main branch of a workspace moved, so its open quests take it in now and not only when they are about to go live.
 * What Ichor pushed itself is known already. While Ichor pushes, it is not clear yet whose commit it is, so that is waited for.
 */
export function mainMoved(project: string, commit: string, subject = "", repo?: string) {
  const p = get("project", project)
  if (!p || p.archived || all("quest").some(q => q.project === project && (q.commit === commit || (repo && q.repos?.[repo]?.commit === commit)))) return
  const key = repo ? `${project}:${repo}` : project
  // Only a push of somebody else takes the place of one that waits here.
  clearTimeout(toMark.get(key))
  toMark.delete(key)
  const wait = busy.has(`land ${project}`) ? 500 : (marked.get(key) ?? 0) + TOGETHER_MS - Date.now()
  if (wait > 0) return void toMark.set(key, setTimeout(() => mainMoved(project, commit, subject, repo), wait))
  marked.set(key, Date.now())
  const words = clean(subject, 180)
  const repoLabel = repo ? `${repo}/main` : "main"
  markMainMoved(p, undefined, words ? `${repoLabel}: ${words}` : undefined, repo)
}

export function noteAhead(q: Quest, subject: string) {
  const now = fresh(q)
  if (!now || now.state === "delivered" || now.state === "stopped" || now.state === "going") return
  const subj = clean(subject, 180)
  save("quest", { ...now, moved: { at: Date.now(), by: now.moved?.by ?? (subj ? `main: ${subj}` : undefined) } } as Kept)
}

/** Looks at the agent of a step. An end without the asked answer, or a question, waits a quiet time and is asked once. */
export function attendLook(r: KeptRun, target: AttendTarget): Promise<Seen> {
  const quest = () => {
    const q = get("quest", target.questId) as Kept | undefined
    return q && !get("project", q.project)?.archived ? q : undefined
  }
  const flash = target.who === "judge" && isFlash(r.model)
  const project = target.who === "judge" ? get("project", quest()?.project ?? "") : undefined
  const correctionGuard = project ? () => {
    const q = quest()
    return !!q && q.state === "judging" && unchanged(q.judge, r) && (!needsIchorTypecheck(project) || currentReview(q, r))
  } : undefined
  const run = r
  const verdict = () => { const q = quest(), p = q && get("project", q.project); return target.who === "judge" && !!q && !!p && !!verdictOf(p, q, run) }
  const judgeOpenBlockers = () => {
    const q = quest(), p = q && get("project", q.project)
    const live = q && p ? liveReview(p, q) : undefined
    if (live && live.verdict?.thread !== run.thread) return []
    return openBlockers(q ?? {})
  }
  return patientAnswer(r, {
    source: target.who === "task" ? { ...target, kind: "reminder" } : undefined,
    flashReview: flash,
    correctionGuard,
    followUp: flash
      ? (text: string) => {
          const base = flashRetryPrompt(t3.answer<Record<string, unknown>>(text), judgeOpenBlockers(), !!quest()?.small)
          return verdict() ? `${base}\n${VERDICT_AGAIN}` : base
        }
      : verdict() ? `${prompts.askAnswer()}\n${VERDICT_AGAIN}` : undefined,
    requireFresh: target.who === "judge" || (target.who === "leader" && quest()?.absentAsked),
    answer: text => {
      const a = t3.answer<Record<string, unknown>>(text)
      if (!a) return false
      if (hasUnreadAsk(target.who, a)) return true
      if (target.who === "judge") {
        const q = quest(), p = q && get("project", q.project), r = q && p ? liveReview(p, q) : undefined
        // Its own part only. Earlier blockers and the rest belong to the verdict.
        if (r && r.verdict?.thread !== run.thread) return flash ? flashAnswered(a, false) : typeof a.passed === "boolean"
        if (q && r && verdictNeedsCorrection(a, r, prompts.wishesOf(q))) return false
      }
      if (flash) return flashAnswered(a, !!quest()?.small, openBlockers(quest() ?? {}))
      if (target.who === "leader") return "tasks" in a || "waits" in a || !!hasSplit(a)
      return typeof a[target.who === "judge" ? "passed" : "done"] === "boolean"
    },
    paused: () => {
      if (quest()?.state === "paused") return true
      if (target.who !== "task") return false
      // Do not send a missing-answer prompt while verifying a possible stop.
      const recovery = (taskForQuest(target.questId, target.taskId) as KeptTask | undefined)?.providerRecovery
      return !!recovery && (recovery.phase !== "waiting" || !!recovery.stop)
    },
    keep: next => {
      const q = quest()
      if (!q || (correctionGuard && !correctionGuard())) return false
      const at = q.state === "paused" ? q.before : q.state
      if (target.who === "leader" || target.who === "judge") {
        const cur = q[target.who]
        if (at !== (target.who === "leader" ? "planning" : "judging") || !cur || !unchanged(cur, r)) return false
        save("quest", { ...q, [target.who]: cur.heard === undefined ? next : hear(next, cur.heard) } as Kept)
        return true
      }
      const t = taskForQuest(target.questId, target.taskId) as KeptTask | undefined, key = target.who === "task" ? "run" : "check"
      const cur = t?.[key]
      if (at !== "working" || t?.state !== "running" || !cur || !unchanged(cur, r)) return false
      save("task", { ...t, [key]: cur.heard === undefined ? next : hear(next, cur.heard) } as KeptTask)
      return true
    },
  })
}

export const askRun = createAskRunner<Kept, KeptTask>({
  deliveryFailed: holdVoice,
  patient: attendLook, tellRun, voiceTurn,
  // Workers can load this module before threads.ts and kept.ts finish initializing.
  // Read their bindings when a question is handled, after the engine is ready.
  get halt() { return halt },
  get settle() { return settle },
  get over() { return over },
  get fresh() { return fresh },
  get tasksOf() { return tasksOf },
  get serverOf() { return serverOf },
  wakeQuest: id => wakeQuest(id),
  wakeTask: (questId, taskId) => wakeTask(questId, taskId),
  clearLook: thread => { looks.delete(thread) },
  clearTaskWait: id => { taskWaits.delete(id) },
  get branchOf() { return branchOf },
  get hash() { return hash },
  get message() { return message },
  get quietMs() { return QUIET_MS },
})
export const { attend, keepSlot, keepSendBack, handleToolAsk, handleSendBackAsking, handleShorterAsking, tickQuest } = askRun

export const clashWhy = (p: Project, B: string, repo?: string) => {
  const t = repoTarget(p, repo)
  return `The branch origin/${B}${t.repo.primary ? "" : ` in ${t.repo.name}`} no longer merges with origin/${t.branch}. Merge origin/${t.branch} into your branch and solve the conflicts without losing either side.`
}
export function clashed(p: Project, q: Kept, j: Joined, repo?: string) {
  const now = fresh(q)
  if (!now || now.state !== q.state) return
  askTurn(p, now, { files: j.clash.get(q.n) ?? [], other: now.moved?.by ?? (j.subject ? `main: ${clean(j.subject, 180)}` : undefined), from: mainFrom(now) }, repo)
}

/** A finished quest that clashes with main. With the turn it is joined now, else it waits for it. */
export function askTurn(p: Project, q: Kept, clash: Clash, repo?: string) {
  if (q.turn) return repair(q, [q.turn.with?.length ? joinAllWhy(p.branch, branchOf(q), riding(q).map(car)) : clashWhy(p, branchOf(q), repo)], undefined, true, { ...clash, repo })
  move(q, { state: "judging", judge: undefined, commit: undefined, provedCommit: undefined, tested: undefined, trying: undefined, clash }, { what: "step", step: "join" })
}

export const car = (q: Kept): Car => ({ n: q.n, title: q.title, wish: q.goal, built: q.built })
/** The quests that ride with this one now. */
export const riding = (q: Kept): Kept[] => {
  const with_ = (fresh(q) ?? q).turn?.with
  return with_?.length ? (all("quest") as Kept[]).filter(o => o.project === q.project && with_.includes(o.n) && o.ride === q.n && o.state === "judging" && !!o.passed) : []
}

/** Ends a train: the branch of the lead goes back to what it was, and all wait again. Those in `out` go alone from now on. */
export function leaveTrain(q: Kept, out: number[], why: string) {
  const now = fresh(q)
  if (!now?.turn?.with?.length) return
  for (const o of all("quest") as Kept[]) if (o.project === q.project && o.ride === q.n) save("quest", { ...o, ride: undefined, ...(out.includes(o.n) && { noRide: true }) } as Kept)
  for (const t of tasksOf(now) as KeptTask[]) if (t.merge && t.state !== "done") {
    if (t.run && !t.run.ended) void halt(t.run)
    taskWaits.delete(t.id)
    remove("task", t.id)
  }
  if (now.judge && !now.judge.ended) void halt(now.judge)
  const at = ["judging", "working", "pushing"].includes(now.state)
  writeQuest(now, {
    ...(at && { state: "judging" as const }), turn: undefined, clash: { files: now.turn.files }, ...(now.turn.before && { unjoin: now.turn.before }),
    judge: undefined, commit: undefined, provedCommit: undefined, tested: undefined, trying: undefined, tries: 0, why: undefined,
  }, ...closeWait(now), { what: "step", step: "join", why })
}

/** Gives the turn to those that are next, and takes it from one that has had it for too long. */
export function turnTick(p: Project) {
  const all_ = (all("quest") as Kept[]).filter(q => q.project === p.id && (q.clash || q.turn))
  if (!all_.length) return
  const at = (q: Kept) => ["judging", "working", "pushing", "push?"].includes(q.state)
  // While it has to wait it is tried on its own version. Once that has begun, it is finished first. With a free turn it is joined at once.
  const tried = (q: Kept) => !!q.judge || testing.has(q.id) || (!!q.commit && q.provedCommit === q.commit)
  for (const q of all_) if (q.turn?.with?.length) {
    const gone = q.turn.with.filter(n => !riding(q).some(o => o.n === n))
    if (!at(q)) leaveTrain(q, [], "It does not go on, so the quests that rode with it go without it.")
    else if (gone.length) leaveTrain(q, gone, `${gone.map(n => `Quest ${n}`).join(", ")} left the train.`)
  }
  for (const q of all_) if (q.ride !== undefined && !(all("quest") as Kept[]).some(o => o.project === p.id && o.n === q.ride && o.turn?.with?.includes(q.n))) save("quest", { ...fresh(q)!, ride: undefined } as Kept)
  // A train that broke up leaves again as soon as its branch is back, before anybody else gets the turn.
  if (all_.some(q => fresh(q)?.unjoin && at(fresh(q)!))) return
  const line = all_.map(q => fresh(q)!).filter(q => at(q) && q.ride === undefined)
  const { give, end } = turns(line.map(q => ({ n: q.n, at: q.at, passed: !!q.passed, low: isLeftover(q), round: q.round, clash: q.passed || !tried(q) ? q.clash : undefined, turn: q.turn, joined: q.state !== "working" && !!q.commit })), Date.now())
  for (const q of all_) { const now = fresh(q); if (now && !at(now) && (now.clash || now.turn)) save("quest", { ...now, clash: undefined, turn: undefined } as Kept) }
  const taken = new Set<number>()
  for (const q of line) {
    if (taken.has(q.n)) continue
    if (end.includes(q.n)) { if (q.turn?.with?.length) leaveTrain(q, q.turn.with, "The train took too long, so each goes alone."); else save("quest", { ...fresh(q)!, turn: undefined } as Kept) }
    // Main has moved since, so judging() joins it anew, and solves what still clashes.
    else if (give.includes(q.n)) {
      // Where the owner presses Go live for each quest, none may go live with the yes for another one.
      const cars = p.push === "alone" && q.passed && !q.noRide ? pickRiders(q.n, line.filter(o => o.clash && !o.turn && !taken.has(o.n)).map(o => ({ n: o.n, at: o.at, round: o.round, passed: !!o.passed, noRide: o.noRide }))) : []
      const with_ = cars.flatMap(n => line.find(o => o.n === n) ?? [])
      for (const o of with_) {
        taken.add(o.n)
        const now = fresh(o)
        if (now) { save("quest", { ...now, ride: q.n } as Kept); wait(fresh(o), { wait: rideWhy(q.n), cause: "quest" }) }
      }
      move(q, { turn: { at: Date.now(), files: [...new Set([q, ...with_].flatMap(o => o.clash!.files))], ...(cars.length && { with: cars }) }, clash: undefined, why: undefined }, ...closeWait(q),
        ...(cars.length ? [{ what: "step" as const, step: "join" as const, why: `Goes live together with ${numbers(cars)}.` }] : []))
    }
    else if (q.clash && q.passed && !q.turn) {
      const first = line.find(o => o.turn && !end.includes(o.n) && (o.turn.files.some(f => q.clash!.files.includes(f)) || !o.turn.files.length || !q.clash!.files.length)) ?? line.find(o => give.includes(o.n))
      if (first) wait(q, { wait: turnWhy(first.n), cause: "quest" })
    }
  }
}
