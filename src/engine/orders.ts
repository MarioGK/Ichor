/** What people and the God may do with a quest: post, add, go, push, stop, pause, resume, choose a model. */
import { checkAngelModels } from "../angel-model.ts"
import { closeQuestions, hear, unheard, wordsTotal } from "../ask.ts"
import { effectiveHeard } from "../ask-run.ts"
import { canCopyQuest, questName, safeQuestTitle } from "../member-privacy.ts"
import { sortsThroughGod } from "../additions.ts"
import { nextOrder } from "../campaign.ts"
import { nextHour } from "../clock.ts"
import { wish } from "../god.ts"
import { heroFor } from "../leaders.ts"
import { isActiveState } from "../line.ts"
import { allow, clearLimits } from "../models.ts"
import { doubleOf, SURE, touched } from "../near.ts"
import { guardAddition } from "../party-input.ts"
import type { QuestDecision } from "../quest-decision.ts"
import { newQuestId } from "../quest-id.ts"
import { nextQuestNumber } from "../quest-numbers.ts"
import { apart, joinInto } from "../same.ts"
import { hide } from "../secret.ts"
import { endReview, reviewOf } from "../seraphim.ts"
import { forgetWaiting, clearFirstClaim, takes } from "../servers.ts"
import { retireReview } from "../t3.ts"
import { usable } from "../startup-memory.ts"
import { all, createQuest, get, remove, save } from "../store.ts"
import { clearedCaseHelp, clearQuestHelp, formatOwnerAnswer, isCaseStillActive, twiceResetMark, twiceStepKey } from "../stuck.ts"
import type { Project, Quest, QuestHelp, QuestState, Run, Task, Tier } from "../types.ts"
import { addMedia } from "../quest-media.ts"
import { fitAddText } from "../cite.ts"
import { canMarkFirst, firstGroup, markFirstPlan } from "../first.ts"
import { reviewDecision, scoutsOnly } from "../review-only.ts"
import { type Kept, type KeptTask, message, clean, tasksOf, fresh, highestTask, hasBegun, hasLiveAgent } from "./kept.ts"
import { type Event, happened, writeQuest, move, alreadyTaken, closeWait } from "./record.ts"
import { oneLine, stuck } from "./say.ts"
import { halt, over, withWord } from "./threads.ts"
import { reopenReview, restoreReviewTask } from "./review-refinement.ts"
import { planWait, staging, stagingMessage } from "./plan-release.ts"
import { taskWaits } from "./waits.ts"
import { tickQuest } from "./turn.ts"
import { leftProblems, retryVoiceFirst } from "./retry-preview.ts"
import { retryVoice } from "./voice-hold.ts"
import { resetTaskForRetry, reopenQuest } from "./again.ts"
import { hasOwnerRecoveryHold, recoverHeldTasks } from "./recovery-retry.ts"
import { clearLaunchBackoff, launchBackoffState } from "./launch-backoff.ts"
import { attemptKey } from "./worker-start.ts"
import { closeRetryQuestions, resumePendingPlan } from "./retry-flight.ts"
import { restOf, makeLeft } from "./cut.ts"
import { lineSnapshot } from "./line.ts"
import { goingState } from "./live.ts"
import { takeItBack } from "./undo.ts"
import { fails, wakeQuest, wakeTask } from "../quests.ts"
import { requesterRoutes } from "./requesters.ts"
import { allOf } from "../leftovers.ts"

// --- Posting and steering ---

// Only add() can carry a direct instruction onto a newly posted follow-up.
const followUpDecision = Symbol("followUpDecision")

function decisionEvent(decision?: QuestDecision): Event[] {
  return decision ? [{ what: "decision", decision }] : []
}

export function post(p: Project, x: Pick<Quest, "priority" | "priorityReason" | "sourceItems"> & { title: string; goal: string; words?: string[]; whole?: number; media?: string[]; by?: string; hero?: string; notes?: string[]; campaign?: Quest["campaign"]; after?: number[]; part?: Quest["part"]; fault?: string; repairFor?: Quest["repairFor"]; small?: boolean; wished?: number; [followUpDecision]?: QuestDecision },
  creatorOrStage?: string | { id: string; release: string; reviewOnly?: boolean }): Quest {
  const creator = typeof creatorOrStage === "string" ? creatorOrStage : undefined
  const staged = typeof creatorOrStage === "object" ? creatorOrStage : undefined
  const decision = x[followUpDecision]
  const id = staged?.id ?? newQuestId()
  const n = nextQuestNumber(p.id, all("quest")), at = Date.now()
  const small = x.small === true && !x.hero
  const after = x.after?.length
    ? [...new Set(x.after.filter(k => Number.isInteger(k) && k > 0 && k !== n))].sort((a, b) => a - b)
    : undefined
  const whole = typeof x.whole === "number" && Number.isInteger(x.whole) && x.whole > 0
    ? Math.min(x.whole, x.words?.length ?? 0)
    : undefined
  const q = createQuest({
    id, n, project: p.id,
    ...(staged && { planHold: staged.release, reviewOnly: staged.reviewOnly || undefined }),
    ...requesterRoutes(p.id, x.notes),
    ...(x.sourceItems?.length && { sourceItems: x.sourceItems }),
    ...(!x.part && { posting: { notes: x.notes?.length ?? 0, ...(creator && get("user", creator) && { creator }) } }),
    ...(x.priority && { priority: x.priority, priorityReason: x.priorityReason }),
    ...(x.campaign && { campaign: x.campaign }),
    ...(after?.length && { after }),
    ...(whole && { whole }),
    ...(x.part && { part: x.part }),
    ...(x.fault && { fault: x.fault }),
    ...(x.repairFor && { repairFor: x.repairFor }),
    title: x.title.trim().slice(0, 120) || "Quest", goal: x.goal.trim().slice(0, 8_000),
    words: x.words, media: x.media, by: x.by, hero: x.hero, notes: x.notes,
    ...(small && { small: true }), ...(x.wished !== undefined && { wished: x.wished }),
    state: "posted", round: 1, at, clock: { from: at }, events: [{ at, what: "posted", ...(decision && { decision }) }],
  } as Kept)
  if (staged) return q
  // A Leader takes it at once (or a small quest enters the fast lane). When that fails, the engine tries again.
  try { return claim(p, q) ?? q } catch (e) { console.error("No Leader took quest", n, message(e)); return q }
}

export function claim(p: Project, q: Quest) {
  const now = (fresh(q) ?? q) as Kept
  if (now.planHold) {
    const why = planWait(now)
    if (why) {
      if (now.why !== why) move(now, { why }, { what: "waits", cause: "quest", why })
      return
    }
  }
  const tasks = tasksOf(now)
  if (now.small && !now.reviewOnly) {
    const ev: Event[] = !tasks.length ? [{ what: "step", step: "branch" }] : tasks.every(t => t.state === "done") ? [{ what: "step", step: "join" }] : []
    const moved = move(q, { state: "working", why: undefined }, ...ev)
    if (moved && !tasks.length) {
      addTask(moved, {
        title: moved.title,
        brief: moved.goal,
        role: "builder",
        done_means: "The wish is met and the checks of the repository pass.",
        files: undefined,
        after: [],
      })
    }
    return moved
  }
  const hero = heroFor(p, now)
  const ev: Event[] = alreadyTaken(now, hero.id) ? [] : [{ what: "taken", who: hero.id }]
  if (!tasks.length) ev.push({ what: "step", step: "branch" })
  else if (now.moved || tasks.every(t => t.state === "done")) ev.push({ what: "step", step: "join" })
  const nextState: QuestState = tasks.length ? "working" : "planning"
  const resuming = nextState === "working" && (now.began !== undefined || hasBegun(now, tasks)) && !hasLiveAgent({ ...now, leader: undefined, judge: undefined }, tasks)
  const released = now.planHold && { planHold: undefined, clock: { from: Date.now() } }
  return move(q, { ...released, hero: hero.id, state: nextState, resuming: resuming || undefined, why: undefined },
    ...(released ? closeWait(now) : []), ...ev)
}

export function addTask(q: Quest, x: Pick<Task, "title" | "brief" | "role" | "done_means" | "files" | "held" | "prove" | "repo"> & { after?: number[]; merge?: { other?: string }; wordsAt?: number; needsProof?: boolean; tested?: boolean }): KeptTask {
  const tasks = tasksOf(q), n = 1 + Math.max(highestTask(q, tasks), ...tasks.map(t => t.n))
  if (reviewDecision(fresh(q) ?? q, tasks) && x.role !== "scout") {
    stuck(q, scoutsOnly, "plans")
    throw new Error(scoutsOnly)
  }
  const after = x.after ?? (x.role === "repair" ? [] : tasks.map(t => t.n))
  return save("task", { id: `${q.id}-${n}`, quest: q.id, n, ...x, after, state: "waiting", tries: 0 } as KeptTask) as KeptTask
}

export function addRepairTask(q: Kept, problems: string[], x: { title?: string; files?: string[]; repo?: string; merge?: boolean; other?: string; tested?: boolean; owner?: KeptTask } = {}): KeptTask {
  const repo = x.repo ?? x.owner?.repo
  const t = addTask(q, {
    ...(repo && { repo }),
    title: x.title ?? (x.merge ? "Bring it together with what others changed" : "Repair what the Angel found"),
    brief: problems.map(p => `- ${p}`).join("\n"),
    role: "repair",
    done_means: "Each of these is fixed and the checks pass.",
    // What the shared test found is proven by the next shared test, and what the Angel found is tried by the Angel again.
    files: x.files?.length ? x.files.slice(0, 40) : undefined,
    after: [],
    ...(x.merge && { merge: { other: x.other } }),
    wordsAt: wordsTotal(q),
    ...(x.tested && { tested: true }),
  })
  const run = x.owner?.run
  if (!run?.ended || x.owner?.state !== "done" || x.owner.quest !== q.id) return t
  // This new repair has no checkout to recover. Leave it on the joined
  // quest branch if the author cannot take another turn right now.
  const p = get("project", q.project), s = get("server", run.server)
  if (!p || !s?.on || !s.load || !usable(s.load, Date.now()) || s.ill?.[p.id] || !takes(p, s) ||
      (s.rented && (s.rented.state !== "awake" || s.rented.drain || s.rented.made > run.started)) ||
      ((s.rented || s.agent?.only) && (!s.agent?.connected || s.agent.revoked))) return t
  // The one who wrote it knows it best, and goes on in the same thread.
  const effRun = effectiveHeard(x.owner, over(run))
  return save("task", { ...t, run: effRun, retryRun: true, together: true, why: problems.join("\n\n") } as KeptTask) as KeptTask
}

export { leftProblems }

/** Older saved quests lack the origin flag. Match their open finding to a failed command exactly. */
export function leftRepair(q: Kept) {
  const left = q.left
  const tested = left?.tested ?? !!left?.findings.some(n => {
    const finding = q.findings?.find(f => f.n === n && f.open)
    if (!finding) return false
    const line = finding.text.split("\n", 1)[0]
    return q.proofs?.some(p => p.state === "bad" && p.what.run && line === `$ ${hide(p.what.run).replace(/\r?\n/g, " ")}`)
  })
  return { files: left?.files, tested }
}

/** Stops everything running for an archived workspace and marks the runs ended in the documents. */
export function archiveProject(project: Project) {
  const cur = get("project", project.id)
  const p = cur ? { ...cur, ...project } : project
  const now = Date.now()
  const toStop: Run[] = []
  let god = p.god
  if (god && !god.ended) { toStop.push(god); god = over(god) }
  let memberGod = p.memberGod
  if (memberGod && !memberGod.ended) { toStop.push(memberGod); memberGod = over(memberGod) }
  save("project", { ...p, archived: p.archived ?? now, god, memberGod, reading: undefined })
  forgetWaiting(p.id)

  for (const q of all("quest") as Kept[]) {
    if (q.project !== p.id) continue
    goingState.delete(q.id)
    closeQuestions(q, "The workspace was archived.")
    clearQuestHelp(q.id)
    const curQ = fresh(q) ?? q
    let leader = curQ.leader, judge = curQ.judge
    if (leader && !leader.ended) { toStop.push(leader); leader = undefined }
    if (judge && !judge.ended) { toStop.push(judge); judge = undefined }
    const nextHelp = curQ.state !== "stuck" && curQ.help?.case ? clearedCaseHelp(curQ.help) : curQ.help
    if (leader !== curQ.leader || judge !== curQ.judge || nextHelp !== curQ.help) save("quest", { ...curQ, leader, judge, help: nextHelp } as Kept)
    for (const t of tasksOf(q) as KeptTask[]) {
      taskWaits.delete(t.id)
      if (t.state === "running") {
        if (t.commit && t.run?.ended) {
          if (t.check && !t.check.ended) {
            toStop.push(t.check)
            save("task", { ...t, check: undefined } as KeptTask)
          }
        } else {
          if (t.run && !t.run.ended) toStop.push(t.run)
          if (t.check && !t.check.ended) toStop.push(t.check)
          save("task", { ...t, state: "waiting", tries: Math.max(0, t.tries - 1), run: t.run && (t.run.ended ? t.run : over(t.run)), check: t.check && (t.check.ended ? t.check : over(t.check)) } as KeptTask)
        }
      } else if ((t.run && !t.run.ended) || (t.check && !t.check.ended)) {
        if (t.run && !t.run.ended) toStop.push(t.run)
        if (t.check && !t.check.ended) toStop.push(t.check)
        save("task", { ...t, run: t.run && (t.run.ended ? t.run : over(t.run)), check: t.check && (t.check.ended ? t.check : over(t.check)) } as KeptTask)
      }
    }
  }

  for (const r of all("routine")) {
    if (r.project !== p.id || r.state !== "running") continue
    if (r.run && !r.run.ended) toStop.push(r.run)
    save("routine", { ...r, state: "failed", ended: now, run: r.run && (r.run.ended ? r.run : over(r.run)), why: "The workspace was archived." })
  }

  for (const r of toStop) void halt(r)
}

/**
 * What a person adds to a quest. It reaches the agents at once, stays with the quest, and the judge checks it.
 * A quest that is over gets a follow-up. Gives back the quest that now holds the words.
 */
export function add(quest: Quest, text: string, media?: string[], x: { by?: string; change?: string; note?: boolean; direct?: boolean; decision?: QuestDecision; refinement?: Pick<Quest, "wish" | "better" | "goal" | "joinedFrom" | "notes"> } = {}): Quest {
  const current = fresh(quest), p = current && get("project", current.project)
  if (!current || !p || (x.decision && current !== quest)) return quest
  if (staging(current)) throw new Error(stagingMessage)
  const q = x.refinement ? { ...current, ...x.refinement } : current
  if (p.archived) throw new Error("This workspace is archived. Bring it back first.")
  text = fitAddText(hide(text).trim(), 20_000)
  const newMedia = media?.some(id => !q.media?.includes(id))
  if (!text && newMedia) text = "See the attached files."
  if (!text) return q
  const askedCase = q.state !== "stuck" && q.help?.case && q.help.state === "asked" && isCaseStillActive(q, q.help.case)
    ? q.help.case
    : undefined
  if (q.state === "delivered" || q.state === "stopped" || (q.state === "pushing" && !askedCase) || q.state === "going") {
    const campaign = q.campaign
      ? { ...q.campaign, order: nextOrder(all("quest").filter(o => o.project === p.id), q.campaign.id) }
      : undefined
    return post(p, {
      title: safeQuestTitle(q),
      goal: `A follow-up to quest ${q.n}${canCopyQuest(q) ? ` "${q.title}"` : ""}, which ${q.state === "pushing" ? "is on its way to the main branch" : q.state === "going" ? "is going live" : q.state === "stopped" && q.undo ? "was taken back" : `is ${q.state}`}: ${text}`,
      words: [text],
      media,
      by: x.by ?? q.by,
      ...(campaign && { campaign }),
      [followUpDecision]: x.decision,
    }, x.direct ? x.by : undefined)
  }
  if (newMedia && media) guardAddition(p, q, media, `${text}\n${x.change ?? ""}`)
  const askedQuestion = !!askedCase || (q.state === "stuck" && q.help?.state === "asked" && !!q.help.question)
  const reviewing = q.state === "judging" || (q.state === "paused" && q.before === "judging")
  if (q.reviewAddition) restoreReviewTask(q)
  const revising = q.reviewTask !== undefined && (q.state === "paused" ? q.before : q.state) === "working"
  if (!askedQuestion && !newMedia && !x.refinement && (reviewing || revising) && q.words?.includes(text)) return q
  const sender = x.by ? get("user", x.by) : undefined
  const isNote = !!x.note || sender?.role === "guest"
  const direct = !!x.direct && !!sender
  const additionEvents = (word: string) => {
    const last = q.events?.at(-1)
    if (!newMedia && last?.what === "added" && last.who === x.by && !!last.direct === direct
      && last.why === clean(text, 300) && q.words?.includes(word)) {
      if (!x.decision) return q.events
      if (!x.change && last.decision?.action === x.decision.action && last.decision.actor.id === x.decision.actor.id
        && (q.state !== "asking" || (askedQuestion && isNote))) return q.events
    }
    return happened(q, { what: "added", why: text, decision: x.decision, ...(x.by && { who: x.by }), ...(direct && { direct: true }) })
  }
  if (askedQuestion && isNote && !(reviewing && x.refinement)) {
    const name = oneLine(sender?.name ?? "").slice(0, 60).trim() || "a member"
    const word = !x.note && sender?.role === "guest" ? `Note from ${name}: ${text}` : text
    const attachments = addMedia(q, media)
    const events = additionEvents(word)
    const next = save("quest", { ...q, ...withWord(q, word, newMedia), ...attachments, events, passed: undefined } as Kept) as Kept
    if (next.state !== "paused") {
      if (next.leader && !next.leader.ended) wakeQuest(next.id)
      for (const t of onlyTouched(q, next, `${text}\n${x.change ?? ""}`)) wakeTask(next.id, t.id)
      if (next.judge && !next.judge.ended) wakeQuest(next.id)
    }
    return next
  }
  if (reviewing && (!askedCase || x.refinement)) {
    const events = happened(q, { what: "added", why: text, decision: x.decision, ...(x.by && { who: x.by }), ...(direct && { direct: true }) })
    return reopenReview({ ...q, reviewOnly: reviewDecision(q, tasksOf(q)), ...withWord(q, text, newMedia), ...addMedia(q, media), events }, text)
  }
  if ((q.state === "stuck" || askedCase) && q.help?.question) text = formatOwnerAnswer(q.help.question, text)
  clearQuestHelp(q.id)
  const attachments = addMedia(q, media)
  const events = additionEvents(text)
  const nextHelp: QuestHelp | undefined = askedCase
    ? askedCase.what === "twice" || askedCase.step === "prepare"
      ? clearedCaseHelp(q.help)
      : {
          ...q.help!,
          state: "looking",
          question: undefined,
          mustAsk: undefined,
          pending: { n: q.help!.n, do: "owner", text },
        }
    : undefined
  const base: Kept = { ...q, reviewOnly: reviewDecision(q, tasksOf(q)), ...withWord(q, text, newMedia), ...attachments, events, help: nextHelp, passed: undefined }
  if (askedCase?.what === "twice") {
    const step = askedCase.step as "leader" | "judge" | "task" | "check"
    const nextReset = {
      ...q.twiceReset,
      [twiceStepKey(step, askedCase.n)]: twiceResetMark(q, step, askedCase.n, askedCase.since),
    }
    if (step === "task" && askedCase.n !== undefined) {
      const t = tasksOf(q).find(x => x.n === askedCase.n) as KeptTask | undefined
      if (t && (t.state === "stuck" || t.state === "waiting")) {
        resetTaskForRetry(t, { parkWork: true, repairText: text })
      }
      return save("quest", { ...base, twiceReset: nextReset }) as Kept
    }
    if (step === "leader") {
      return save("quest", { ...base, leader: undefined, tries: 0, godNote: { step: "plan" as const, text }, twiceReset: nextReset }) as Kept
    }
    if (step === "judge") {
      const nextShort = q.short ? { ...q.short, tries: 0 } : undefined
      return save("quest", { ...base, judge: undefined, tries: 0, ...(nextShort && { short: nextShort }), godNote: { step: "judge" as const, text }, twiceReset: nextReset }) as Kept
    }
    if (step === "check" && askedCase.n !== undefined) {
      const t = tasksOf(q).find(x => x.n === askedCase.n) as KeptTask | undefined
      if (t && t.state === "running" && !t.checked && !t.check) {
        save("task", { ...t, check: undefined, checkTries: 0 } as KeptTask)
      }
      return save("quest", { ...base, godNote: { step: "check" as const, n: askedCase.n, text }, twiceReset: nextReset }) as Kept
    }
    return save("quest", { ...base, twiceReset: nextReset }) as Kept
  }
  const at = q.state === "paused" ? q.before ?? "working" : q.state
  const to = (state: QuestState) => q.state === "paused" ? { before: state } : { state }
  if (at === "planning") {
    const next = save("quest", base) as Kept
    if (next.state !== "paused" && next.leader && !next.leader.ended && (!askedCase || askedCase.thread !== next.leader.thread)) wakeQuest(next.id)
    return next
  }
  if (at === "asking") {
    const next = writeQuest(base, { ...to("planning"), leader: undefined, absentAsked: undefined, cutAsked: undefined, why: undefined })
    for (const t of tasksOf(q)) if (t.state !== "done") remove("task", t.id)
    closeQuestions(next, "The plan is being changed.")
    return fresh(next) ?? next
  }
  if (at === "stuck" && q.voiceHold) return save("quest", base)
  if (at === "stuck") {
    const pending = resumePendingPlan(base, { godNote: undefined, twiceReset: undefined })
    if (pending) return pending
    const tasks = tasksOf(q)
    for (const t of tasks) if (t.state !== "done") resetTaskForRetry(t as KeptTask)
    const leftTexts = base.reviewOnly ? [] : leftProblems(q)
    const repair = leftRepair(q)
    const guidingRepair = leftTexts.length && repair.tested
    if (leftTexts.length) addRepairTask(base, guidingRepair ? [...leftTexts, text] : leftTexts, repair)
    if (!guidingRepair && tasks.length && tasks.every(t => t.state === "done")) addTask(base, added(text, base))
    const next = writeQuest(base, { state: "posted", resuming: undefined, leader: tasks.length || leftTexts.length ? q.leader : undefined, absentAsked: undefined, cutAsked: undefined, retryShorter: undefined, judge: undefined, short: undefined, round: 1, merges: 0, found: [], left: undefined, tries: 0, replanned: undefined, lostTasks: undefined, advice: undefined, help: undefined, godNote: undefined, pushed: undefined, commit: undefined, provedCommit: undefined, stepFails: undefined, finishFails: undefined, why: undefined, clock: nextHour(q.clock) })
    closeRetryQuestions(next)
    return fresh(next) ?? next
  }
  if (at !== "posted") {
    const tasks = tasksOf(q), running = tasks.filter(t => t.state === "running" && t.run && !t.run.ended)
    // Tasks that wait get the words in their prompt. With nothing left to do, it becomes a task of its own.
    if (!running.length && !tasks.some(t => t.state === "waiting")) {
      if (askedCase && askedCase.step === "judge") return save("quest", base)
      const resuming = q.state !== "paused"
        && !isActiveState({ state: q.state, replanned: !!q.replanned })
        && (q.began !== undefined || hasBegun(q, tasks))
      addTask(q, added(text, base))
      const oldJudge = q.judge
      if (oldJudge && !oldJudge.ended) void halt(oldJudge)
      const active = reviewOf(q)
      const ended = active && !active.over ? endReview(active, "New words were added to the quest.") : undefined
      const next = writeQuest(base, { ...to("working"), ...(resuming && { resuming: true }), ...(ended && { review: ended.review }), judge: undefined, short: undefined, why: undefined })
      for (const run of ended?.busy ?? []) void retireReview(run)
      if (oldJudge) closeQuestions(next, "New words were added to the quest.", x => x.thread === oldJudge.thread)
      return fresh(next) ?? next
    }
    const next = save("quest", base) as Kept
    if (next.state !== "paused") {
      const reached = new Set(onlyTouched(q, next, `${text}\n${x.change ?? ""}`).map(t => t.id))
      for (const t of tasks as KeptTask[]) {
        if (askedCase && askedCase.thread && t.run?.thread === askedCase.thread) continue
        if (reached.has(t.id) || (t.state === "waiting" && t.retryRun)) wakeTask(next.id, t.id)
      }
    }
    return next
  }
  return save("quest", base)
}
/** The running tasks that added words are about. The others count as told, so their step does not send them. */
export function onlyTouched(before: Quest, after: Quest, about: string): KeptTask[] {
  const running = (tasksOf(after) as KeptTask[]).filter(t => t.state === "running" && t.run && !t.run.ended)
  const reached = touched(running, about)
  for (const t of running) {
    const run = effectiveHeard(t, t.run!)
    if (!reached.some(x => x.id === t.id) && !unheard(before, run).length) save("task", { ...t, run: hear(run, wordsTotal(after)) } as KeptTask)
  }
  return reached
}

export function added(text: string, { reviewOnly, small }: Quest) {
  const x = { title: "Add what was asked for", brief: `This was added to the quest after the other tasks:\n${text}` }
  return reviewOnly
    ? { ...x, role: "scout" as const, done_means: "The report also answers what was added." }
    : { ...x, role: "builder" as const, done_means: "What was added is there, and the checks of the repository pass.", ...(!small && { needsProof: true }) }
}

export function act(quest: Quest, what: "go" | "push" | "stop" | "pause" | "resume" | "anyway" | "first" | "change" | "say" | "model" | "later" | "make", text?: string, by?: string, decision?: QuestDecision): { note?: string } | void
export function act(quest: Quest, what: "again" | (string & {}), text?: string, by?: string, decision?: QuestDecision): { note?: string } | Promise<{ note?: string } | void> | void
export function act(quest: Quest, what: "go" | "push" | "stop" | "pause" | "resume" | "again" | "anyway" | "first" | "change" | "say" | "model" | "later" | "make" | (string & {}), text = "", by?: string, decision?: QuestDecision): { note?: string } | Promise<{ note?: string } | void> | void {
  const q = fresh(quest), p = q && get("project", q.project)
  if (!q || !p || (decision && q !== quest)) return
  if (p.archived) throw new Error("This workspace is archived. Bring it back first.")
  if (staging(q)) throw new Error(stagingMessage)
  text = hide(text).trim().slice(0, what === "say" ? 20_000 : 8_000)
  const set = (change: Partial<Kept>, ...events: Event[]) => writeQuest(q, change, ...events)
  const dropWaits = () => { for (const t of tasksOf(q)) taskWaits.delete(t.id) }
  if (what === "go" && q.state === "asking") {
    const goTasks = tasksOf(q)
    const resuming = (q.began !== undefined || hasBegun(q, goTasks)) && !hasLiveAgent(q, goTasks)
    set({ state: "working", ...(q.ready === undefined && { ready: Date.now() }), ...(resuming && { resuming: true }), why: undefined }, ...closeWait(q), { what: "go", decision })
  }
  else if (what === "push" && q.state === "push?") set({ state: "pushing", why: undefined }, ...closeWait(q), { what: "pushing", decision })
  else if (what === "stop" && q.state !== "delivered" && q.state !== "stopped") {
    clearQuestHelp(q.id)
    dropWaits()
    goingState.delete(q.id)
    const why = q.state === "going" ? `It is on ${p.branch}; stopped waiting for it to go live.` : undefined
    const active = reviewOf(q)
    const ended = active && !active.over ? endReview(active, "The quest was stopped.") : undefined
    const stopped = set({ state: "stopped", ...(ended && { review: ended.review }), resuming: undefined, before: undefined, behind: undefined, behindStuck: undefined, behindOwner: undefined, behindStopped: undefined, resetBranch: undefined, help: undefined, advice: undefined, godNote: undefined, twiceReset: undefined, stepFails: undefined, finishFails: undefined, ended: Date.now(), why, closed: false, cleaned: false, cleanup: undefined }, { what: "stopped", decision, ...(why && { why }) })
    for (const run of ended?.busy ?? []) void retireReview(run)
    closeQuestions(stopped, "The quest was stopped.")
  } else if (what === "pause" && ["posted", "planning", "asking", "working", "judging", "push?"].includes(q.state)) {
    if (q.help?.case) clearQuestHelp(q.id)
    set({ state: "paused", before: q.state, ...(q.help?.case && { help: clearedCaseHelp(q.help) }) }, { what: "paused", decision })
  }
  else if (what === "resume" && q.state === "paused") {
    clearLimits(); dropWaits()
    for (const t of tasksOf(q) as KeptTask[]) {
      if (t.state !== "waiting") continue
      const key = attemptKey(q, t)
      const backoff = launchBackoffState(key)
      if (backoff && !backoff.escalated) clearLaunchBackoff(key)
    }
    const target = q.before ?? "working"
    const nextStep: Event[] = target === "planning" && !q.leader ? [{ what: "step", step: "branch" }]
      : target === "judging" && !q.judge ? [{ what: "step", step: "join" }]
      : target === "pushing" ? [{ what: "step", step: "send" }]
      : []
    const tasks = tasksOf(q)
    const resuming = isActiveState({ state: target, replanned: !!q.replanned })
      && (q.began !== undefined || hasBegun(q, tasks)) && !hasLiveAgent(q, tasks)
    // A legacy quest can lack a clock. Initialize it in the resume write so
    // keepHour's first wake cannot supersede the decision during readback.
    const resumed = set({ state: target, clock: q.clock ?? { from: Date.now() },
      resuming: resuming || undefined, before: undefined, stepFails: undefined, why: undefined }, ...closeWait(q), { what: "resumed", decision }, ...nextStep)
    tickQuest(resumed)
    wakeQuest(resumed.id)
    if (resumed.state === "working") {
      for (const t of tasksOf(resumed)) if (t.state === "running") wakeTask(resumed.id, t.id)
    }
  }
  // What was taken back comes back only with words about what to repair, never the usual way.
  else if (what === "again" && q.undo) throw new Error("Say what has to be repaired.")
  else if (what === "again" && q.state === "working" && hasOwnerRecoveryHold(q, tasksOf(q) as KeptTask[])) {
    return recoverHeldTasks(p, q, { by, decision, text }).then(res => {
      if (!res.ok) throw new Error(res.why)
    })
  }
  else if (what === "again" && (q.state === "stuck" || q.state === "stopped")) {
    if (retryVoiceFirst(q)) { void retryVoice(q, decision); return }
    clearQuestHelp(q.id)
    if (q.joined !== undefined) apart(q)
    reopenQuest(p, fresh(q) as Kept, { clearHelp: true, decision })
  } else if (what === "back" && !text && q.state === "stuck" && q.broke) {
    // Everything that went live as this version goes back with it.
    for (const o of all("quest") as Kept[]) if (o.project === q.project && o.state === "stuck" && o.broke && o.commit === q.commit) writeQuest(o, { state: "going", backWanted: true, why: "It is being taken back.", ended: undefined, closed: false, cleaned: false, cleanup: undefined }, { what: "resumed", decision: o.id === q.id ? decision : undefined })
  } else if (what === "back") takeItBack(q, text, by, decision)
  else if (what === "join") {
    const into = all("quest").find(o => o.project === p.id && o.n === Number(text))
    if (into) joinInto(q, into, o => act(o, "stop"), decision)
  } else if (what === "later" && (q.state === "going" || q.state === "delivered") && q.laterQuest === undefined) {
    const left = allOf(q)
    if (left.length) makeLeft(p, left, by, decision)
  } else if (what === "make" && q.state === "delivered" && q.report) {
    const i = /^\d$/.test(text) ? Number(text) : -1
    const s = q.report.suggests[i]
    if (!s || s.quest !== undefined) return
    // What an open quest surely wants already goes into it. Nobody is asked here, so a doubt makes a quest of its own.
    const open = all("quest").filter(o => o.project === p.id && o.id !== q.id && ["posted", "planning", "asking", "working"].includes(o.state))
    const near = doubleOf(s, open, SURE)?.q
    const made = near ? add(near, `${s.title}: ${s.goal}`, undefined, { note: true }) : post(p, { title: s.title, goal: `${s.goal}\n\nSuggested by ${questName(q)}.`, words: [s.goal], by: q.by, hero: q.hero }, by)
    set({ report: { ...q.report, suggests: q.report.suggests.map((o, n) => n === i ? { ...o, quest: made.n } : o) } }, ...decisionEvent(decision))
  } else if (what === "anyway" && q.planHold) {
    return { note: planWait(q) ?? "This quest will start automatically." }
  } else if (what === "anyway" && restOf(q)) {
    return { note: `This is the rest of quest ${restOf(q)!.n} and needs its code. It begins by itself as soon as that is live.` }
  } else if (what === "anyway" && !q.anyway && q.state !== "delivered" && q.state !== "stopped") {
    set({ anyway: true }, ...closeWait(q), ...decisionEvent(decision))
  } else if (what === "first" && canMarkFirst(q)) {
    const { lineQuests, byId } = lineSnapshot()
    const prevMarked = firstGroup(lineQuests).marked?.id
    const plan = markFirstPlan(q.id, lineQuests, Date.now())
    if (plan.changed) {
      for (const u of plan.updates) {
        const cur = byId.get(u.id)
        if (!cur) continue
        const change = { first: u.first, firstFor: u.firstFor }
        if (cur.id === q.id && prevMarked !== q.id) set(change, ...decisionEvent(decision))
        else save("quest", { ...cur, ...change } as Kept)
      }
      if (prevMarked && prevMarked !== q.id) clearFirstClaim(prevMarked)
    }
  } else if (what === "model" && q.wants) {
    const chosen = allow(p, q.wants.tier, text)
    if (!chosen) return
    if (q.wants.tier === "judge") checkAngelModels([chosen])
    dropWaits()
    for (const k of [...fails.keys()]) if (k.includes(q.id)) fails.delete(k)
    for (const t of tasksOf(q)) if (t.stepFails) save("task", { ...t, stepFails: undefined })
    set({ instead: { ...q.instead, [q.wants.tier]: chosen }, stepFails: undefined, why: undefined }, ...closeWait(q), ...decisionEvent(decision))
  } else if (what === "change" && q.state === "asking" && text) add(q, text, undefined, { by, direct: true, decision })
  else if (what === "say" && text) {
    if (sortsThroughGod(q) && !q.help?.question) {
      const writer = by
        ?? all("user").find(u => u.role === "owner")?.id
        ?? (q.by && get("user", q.by)?.role !== "guest" ? q.by : undefined)
      const note = wish(p, { text, by: writer, about: q.id, inferredSender: !by })
      return { note: note.id }
    }
    add(q, text, undefined, { by, direct: true, decision })
  }
}

/** Sets or clears a quest's own model for a tier, ending a matching model-choice wait. */
export function setQuestModel(quest: Quest, tier: Exclude<Tier, "god">, chosen: string | null, decision?: QuestDecision) {
  const q = fresh(quest), p = q && get("project", q.project)
  if (!q || !p) throw new Error("There is no such quest.")
  if (p.archived) throw new Error("This workspace is archived. Bring it back first.")
  if (decision && q !== quest) throw new Error("This quest has changed. Open it again to review it.")
  if (q.state === "delivered" || q.state === "stopped") throw new Error("This quest is already finished.")
  if (staging(q)) throw new Error(stagingMessage)
  if (tier === "judge" && chosen) checkAngelModels([chosen])
  const own = { ...q.own }
  if (chosen === null) delete own[tier]
  else own[tier] = chosen
  const nextOwn = Object.keys(own).length ? own : undefined
  if (q.wants?.tier === tier) {
    for (const t of tasksOf(q)) taskWaits.delete(t.id)
    for (const k of [...fails.keys()]) if (k.includes(q.id)) fails.delete(k)
    writeQuest(q, { own: nextOwn, why: undefined }, ...closeWait(q), ...decisionEvent(decision))
  } else if (q.own?.[tier] !== own[tier]) {
    writeQuest(q, { own: nextOwn }, ...decisionEvent(decision))
  }
}
