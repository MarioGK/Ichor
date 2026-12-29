/**
 * Slow-step and silent-end watching, plus asynchronous execution of pending slow-case decisions.
 */
import { preparationWait } from "./preparation.ts"
import { technicalRecovery } from "./technical.ts"
import { recoverProvider } from "../engine/provider-recovery.ts"
import { reopenQuest, tasksOf, type Kept, type KeptTask } from "../quests.ts"
import { endedTwice, limitWords, quietFor, readLife, slowSteps, slowTiming, usualOf, type EndedStep, type SlowKind, type UsualSample } from "../slow.ts"
import { all, confirmWrite, get, save } from "../store.ts"
import * as t3 from "../t3.ts"
import type { Quest, QuestHelp, QuestHelpCase, Run, Task } from "../types.ts"
import { bumpExactReason, caseReasonKey, isCaseStillActive, onQuestCase } from "./reasons.ts"
import {
  activeCaseOf,
  clearedCaseHelp,
  cutWord,
  endedRunForStep,
  FIX_LINE_MAX,
  formatTwoLines,
  hasTwiceStepMovedOn,
  lookAgain,
  lookDue,
  OPEN_CASE_STATES,
  OVERRIDE_LINE,
  runForCase,
  saveFixChat,
  slowHelp,
  stepSubject,
  wakeNoteId,
  withGoOn,
  type LiveForward,
} from "./shared.ts"
import { dropQuestCase, ensureCaseWakeNote, fallbackAsk } from "./tick.ts"

// --- Slow-step watching & async execution ---

let lastSlowLookAt = 0
const usualCache = new Map<string, { at: number; map: Partial<Record<SlowKind, UsualSample | undefined>> }>()

/** Resets the slow-watch throttle and usual-time cache (for trials/tests). */
export function resetSlowWatch() {
  lastSlowLookAt = 0
  usualCache.clear()
  stopRetry.clear()
}

const stopBusy = new Set<string>()
const stopRetry = new Map<string, number>()
const sameRun = (a: Run | undefined, b: Run) => !!a && a.server === b.server && a.thread === b.thread
const withStopping = (q: Quest, r: Run): Run[] => [...(q.stopping ?? []).filter(x => !sameRun(x, r)), r]

/** Stops replaced agents until their server confirms it, also after a restart. */
function drainStopping(questId: string) {
  for (const r of get("quest", questId)?.stopping ?? []) {
    const key = `${r.server}\0${r.thread}`
    if (stopBusy.has(key) || (stopRetry.get(key) ?? 0) > Date.now()) continue
    const forget = () => {
      stopRetry.delete(key)
      const cur = get("quest", questId)
      const left = cur?.stopping?.filter(x => !sameRun(x, r))
      if (cur?.stopping && left?.length !== cur.stopping.length) save("quest", { ...cur, stopping: left?.length ? left : undefined })
    }
    const inUse = () => {
      const q = get("quest", questId)
      return !!q && [q.leader, q.judge, q.short?.by, ...tasksOf(q).flatMap(t => [t.run, t.check])].some(x => sameRun(x, r) && x!.ended === undefined)
    }
    // A step can take the same thread up again. Then it is not stopped.
    if (inUse() || !get("server", r.server)) { forget(); continue }
    stopBusy.add(key)
    const settled = (res: { ok: boolean }) => {
      if (!stopBusy.delete(key)) return
      if (res.ok) forget()
      else stopRetry.set(key, Date.now() + slowTiming.stopRetryMs)
    }
    // Written down first: a crash must not leave an agent that nobody stops.
    void confirmWrite("quest", questId).then(() => {
      if (inUse()) { stopBusy.delete(key); return }
      return t3.stop(r, settled)
    }).catch(() => settled({ ok: false }))
  }
}

function cachedUsual(
  projectId: string,
  kind: SlowKind,
  quests: readonly Quest[],
  tasks: readonly Task[],
  now: number,
): UsualSample | undefined {
  let entry = usualCache.get(projectId)
  if (!entry || now - entry.at >= slowTiming.cacheMs) {
    entry = { at: now, map: {} }
    usualCache.set(projectId, entry)
  }
  if (!(kind in entry.map)) {
    entry.map[kind] = usualOf(kind, projectId, quests, tasks)
  }
  return entry.map[kind]
}

const withGoOnOf = (q: Quest, c: QuestHelpCase) => {
  const goOn = withGoOn(q, c)
  return goOn && { goOn }
}

/** Has its own id, so that the outcome can still be told under the id of the wake. */
function saveUnread(q: Quest, n: number, text: string) {
  const id = `unread-${q.id}-${n}`
  if (!get("message", id)) save("message", { id, project: q.project, from: "god", quest: q.id, asks: false, text: cutWord(text, FIX_LINE_MAX), at: Date.now() })
}

/**
 * Carries out a stored slow-case decision asynchronously:
 * re-reads signs of life right now, never stops a step that still shows life or is unknown,
 * parks and restarts quiet tasks (or restarts quiet Leader/Angel/check), and writes chat after acting.
 */
export async function executeSlowPending(questId: string, forwardLive?: LiveForward) {
  const q0 = get("quest", questId) as Kept | undefined
  const p0 = q0 && get("project", q0.project)
  if (!q0 || !p0 || p0.archived || q0.state === "stuck") return
  const hCase = activeCaseOf(q0)
  const pending = q0.help?.pending
  if (!hCase || !pending) return

  const stepRun = runForCase(q0, hCase)
  if (!isCaseStillActive(q0, hCase) || !stepRun) {
    dropQuestCase(q0, "The step moved on")
    return
  }

  const life = await readLife(stepRun, p0)
  const quiet = quietFor(life)

  const cur = get("quest", questId) as Kept | undefined
  const p = cur && get("project", cur.project)
  if (!cur || !p || p.archived || cur.state === "stuck") return
  if (cur.help?.pending?.n !== pending.n || cur.help.case?.key !== hCase.key) return
  if (!isCaseStillActive(cur, hCase)) {
    dropQuestCase(cur, "The step moved on")
    return
  }

  // Not reading the worker proves nothing. The decision stays and is tried again, except that
  // the owner's words can already go to an agent that answers.
  if (quiet === "unknown" && !(pending.do === "owner" && life.threadAt !== undefined)) {
    const unread = (cur.help.pending.unread ?? 0) + 1
    if (unread === 3) saveUnread(cur, pending.n, `Quest ${cur.n}: Ichor cannot check ${stepSubject(cur, hCase)} yet. The decision is kept and tried again.`)
    const latest = get("quest", questId) as Kept
    if (latest.help?.pending?.n !== pending.n) return
    const nextAt = Date.now() + Math.min(slowTiming.unreadMaxMs, slowTiming.unreadMs * 2 ** Math.min(unread - 1, 10))
    save("quest", { ...latest, help: { ...latest.help, pending: { ...latest.help.pending, unread, nextAt } } })
    return
  }

  if (quiet !== "quiet") {
    const goOn = { ...withGoOnOf(cur, hCase), ...lookAgain(cur, hCase, slowTiming.relookMs) }
    if (pending.do === "owner") {
      const next = save("quest", { ...cur, ...goOn, help: clearedCaseHelp(cur.help) }) as Kept
      forwardLive?.(next, hCase, pending.text)
      return
    }
    const line = cutWord(
      `Quest ${cur.n}: ${stepSubject(cur, hCase)} takes long but still works, so it goes on.`,
      FIX_LINE_MAX,
    )
    saveFixChat(p, cur, pending.n, line, false)
    save("quest", { ...cur, ...goOn, help: clearedCaseHelp(cur.help) })
    return
  }

  const finishHelp = (baseHelp: QuestHelp, kind: string, logText?: string): QuestHelp => {
    const base = clearedCaseHelp(baseHelp)!
    if (pending.do === "owner") return base
    const rKey = caseReasonKey(hCase)
    return {
      ...base,
      reasons: bumpExactReason(base.reasons, rKey),
      total: base.total + 1,
      tried: [...(base.tried ?? []), { n: pending.n, do: kind, ...(logText && { text: cutWord(logText, 200) }), at: Date.now() }].slice(-12),
    }
  }

  // 1. Quiet builders share the same preservation claim as provider recovery.
  if (hCase.step === "build" || hCase.step === "repair") {
    const t = tasksOf(cur).find(x => x.n === hCase.n) as KeptTask | undefined
    if (!t || t.state !== "running" || !t.run || t.run.ended !== undefined || t.run.thread !== hCase.thread) {
      dropQuestCase(cur, "The step moved on")
      return
    }
    await recoverProvider(p, cur, t, "Checking the quiet worker before restarting.")
    const cur2 = get("quest", questId) as Kept | undefined
    const p2 = cur2 && get("project", cur2.project)
    const t2 = get("task", t.id) as KeptTask | undefined
    if (!cur2 || !p2 || p2.archived || cur2.state !== "working") return
    if (cur2.help?.pending?.n !== pending.n || cur2.help.case?.key !== hCase.key) return
    if (t2?.state === "running" && t2.run?.thread === hCase.thread) return
    if (!t2 || t2.state !== "waiting" || !t2.run?.ended || t2.run.thread !== hCase.thread || !t2.providerRecovery || t2.workerStart) {
      dropQuestCase(cur2, "The step moved on")
      return
    }
    const addText = pending.text.trim()
    const nextBrief = addText && !t2.brief.includes(addText)
      ? `${t2.brief}\n\n${OVERRIDE_LINE}\n${addText}`
      : t2.brief
    const alternative = pending.tier === "party" && pending.model
    save("task", {
      ...t2,
      brief: nextBrief,
      ...(alternative && { limitAlternative: alternative }),
      retryProof: undefined,
      retryMerge: undefined,
    } as KeptTask)
    const logText = pending.model ? `${pending.tier}=${pending.model}${addText ? `: ${addText}` : ""}` : addText
    save("quest", { ...cur2, help: finishHelp(cur2.help!, pending.do, logText) })
    if (pending.do !== "owner") {
      const chat = formatTwoLines(
        pending.reply,
        `Quest ${cur2.n}: ${cutWord(t2.title, 80)} showed no signs of life.`,
        "Restarting from its saved work.",
      )
      saveFixChat(p2, cur2, pending.n, chat, false)
    }
    return
  }

  // 2. Plan (Leader)
  if (hCase.step === "plan") {
    if (cur.state !== "planning" || !cur.leader || cur.leader.ended !== undefined || cur.leader.thread !== hCase.thread) {
      dropQuestCase(cur, "The step moved on")
      return
    }
    const oldRun = cur.leader
    const addText = pending.text.trim()
    const nextInstead = pending.tier === "leader" && pending.model
      ? { ...cur.instead, leader: pending.model }
      : cur.instead
    const logText = pending.model ? `leader=${pending.model}${addText ? `: ${addText}` : ""}` : addText
    save("quest", {
      ...cur,
      leader: undefined,
      stopping: withStopping(cur, oldRun),
      ...(nextInstead && { instead: nextInstead }),
      ...(addText && { godNote: { step: "plan" as const, text: addText } }),
      help: finishHelp(cur.help!, pending.do, logText),
    })
    if (pending.do !== "owner") {
      const chat = formatTwoLines(
        pending.reply,
        `Quest ${cur.n}: planning showed no signs of life.`,
        "Restarting planning now.",
      )
      saveFixChat(p, cur, pending.n, chat, false)
    }
    drainStopping(cur.id)
    return
  }

  // 3. Judge (Angel or short check)
  if (hCase.step === "judge") {
    if (cur.state !== "judging" || !cur.judge || cur.judge.ended !== undefined || cur.judge.thread !== hCase.thread) {
      dropQuestCase(cur, "The step moved on")
      return
    }
    const oldRun = cur.judge
    const addText = pending.text.trim()
    const nextPlan = pending.tier === "judge" && pending.model && cur.plan
      ? { ...cur.plan, judge: pending.model }
      : cur.plan
    const nextInstead = pending.model && (pending.tier === "judge" || pending.tier === "helper")
      ? { ...cur.instead, [pending.tier]: pending.model }
      : cur.instead
    const logText = pending.model ? `${pending.tier}=${pending.model}${addText ? `: ${addText}` : ""}` : addText
    save("quest", {
      ...cur,
      judge: undefined,
      stopping: withStopping(cur, oldRun),
      ...(nextPlan && { plan: nextPlan }),
      ...(nextInstead && { instead: nextInstead }),
      ...(addText && { godNote: { step: "judge" as const, text: addText } }),
      help: finishHelp(cur.help!, pending.do, logText),
    })
    if (pending.do !== "owner") {
      const who = cur.short ? "the short check" : "the Angel"
      const chat = formatTwoLines(
        pending.reply,
        `Quest ${cur.n}: ${who} showed no signs of life.`,
        `Restarting ${who} now.`,
      )
      saveFixChat(p, cur, pending.n, chat, false)
    }
    drainStopping(cur.id)
    return
  }

  // 4. Task helper check
  if (hCase.step === "check") {
    const t = tasksOf(cur).find(x => x.n === hCase.n) as KeptTask | undefined
    if (cur.state !== "working" || !t || t.state !== "running" || !t.check || t.check.ended !== undefined || t.check.thread !== hCase.thread) {
      dropQuestCase(cur, "The step moved on")
      return
    }
    const oldRun = t.check
    // Written first. If Ichor ends here, the check still counts as in use and is not stopped.
    save("quest", { ...cur, stopping: withStopping(cur, oldRun) })
    save("task", { ...t, check: undefined } as KeptTask)
    const addText = pending.text.trim()
    const nextInstead = pending.tier === "helper" && pending.model
      ? { ...cur.instead, helper: pending.model }
      : cur.instead
    const logText = pending.model ? `helper=${pending.model}${addText ? `: ${addText}` : ""}` : addText
    save("quest", {
      ...(get("quest", cur.id) as Kept),
      ...(nextInstead && { instead: nextInstead }),
      ...(addText && { godNote: { step: "check" as const, n: t.n, text: addText } }),
      help: finishHelp(cur.help!, pending.do, logText),
    })
    if (pending.do !== "owner") {
      const chat = formatTwoLines(
        pending.reply,
        `Quest ${cur.n}: checking ${cutWord(t.title, 70)} showed no signs of life.`,
        "Restarting the check now.",
      )
      saveFixChat(p, cur, pending.n, chat, false)
    }
    drainStopping(cur.id)
    return
  }
}

/**
 * Immediately opens a `what: "twice"` case in one write with `quest.looked` when `endedTwice()` finds
 * an unseen key on an open quest that has no active case yet.
 */
export function maybeOpenTwiceCase(
  questId: string,
  hint?: { step: EndedStep; n?: number; run?: Run },
): boolean {
  if (!slowHelp.on) return false
  const cur = get("quest", questId) as Kept | undefined
  if (!cur || !OPEN_CASE_STATES.has(cur.state) || cur.help?.case) return false
  const p = get("project", cur.project)
  if (!p || p.archived) return false
  const cases = endedTwice(cur)
  if (!cases.length) return false
  const lookedSet = new Set(cur.looked ?? [])
  const picked = cases.find(c => !lookedSet.has(c.key))
  if (!picked) return false

  const runRef = (hint && hint.step === picked.step && hint.n === picked.n ? hint.run : undefined)
    ?? endedRunForStep(cur, tasksOf(cur), picked.step, picked.n)
  const hCase: QuestHelpCase = {
    what: "twice",
    key: picked.key,
    step: picked.step,
    ...(picked.n !== undefined && { n: picked.n }),
    ...(runRef?.thread && { thread: runRef.thread }),
    ...(runRef?.server && { server: runRef.server }),
    since: picked.at,
    line: `stopped twice without a result (${picked.causes[0]}, ${picked.causes[1]})`,
    reasons: picked.reasons,
    causes: picked.causes,
    ...(runRef && { run: runRef }),
  }
  const nextHelp = onQuestCase(cur, hCase)
  const nextLooked = [...(cur.looked ?? []), picked.key].slice(-50)
  // Save help.case and looked in the SAME write so a restart never wakes twice for this case.
  const saved = save("quest", { ...cur, help: nextHelp, looked: nextLooked }) as Kept
  if (!technicalRecovery(saved)) ensureCaseWakeNote(p, saved, nextHelp, hCase)
  return true
}

export function executeTwiceSmaller(questId: string) {
  const cur = get("quest", questId) as Kept | undefined
  const p = cur && get("project", cur.project)
  if (!cur || !p || p.archived || cur.state === "stuck") return
  const hCase = activeCaseOf(cur)
  const pending = cur.help?.pending
  if (!hCase || hCase.what !== "twice" || hCase.step !== "task" || !pending || pending.do !== "smaller") return
  if (hasTwiceStepMovedOn(cur, hCase)) {
    dropQuestCase(cur, "The step moved on")
    return
  }
  // Wait until no other task of the quest is running.
  if (tasksOf(cur).some(t => t.state === "running")) return
  const rKey = caseReasonKey(hCase)
  const base = clearedCaseHelp(cur.help)!
  const nextHelp: QuestHelp = {
    ...base,
    reasons: bumpExactReason(base.reasons, rKey),
    total: base.total + 1,
    tried: [...(base.tried ?? []), { n: pending.n, do: "smaller", text: cutWord(pending.text, 200), at: Date.now(), key: rKey }].slice(-12),
  }
  const chat = formatTwoLines(
    pending.reply,
    `Quest ${cur.n}: ${stepSubject(cur, hCase)} stopped twice without a result.`,
    "Replanning the remaining work in a smaller cut.",
  )
  saveFixChat(p, cur, pending.n, chat, false)
  reopenQuest(p, cur, {
    keepReplanned: true,
    forSmaller: pending.text,
    help: nextHelp,
  })
}

/**
 * Lightweight tick hook for slow-step and silent-end watching:
 * - Always advances existing active cases (drop moved-on, run stored pending decisions, ensure wake note).
 * - Immediately opens unseen ended-twice cases without waiting for the 60s slow-watch interval.
 * - Scans open quests for new slow steps at most once every `slowTiming.lookMs` (60s), caching usual times for `slowTiming.cacheMs` (10m).
 */
export function slowWatchTick(
  runAsync: (key: string, fn: () => Promise<void>) => void,
  forwardLive?: LiveForward,
) {
  const allQuests = all("quest") as Kept[]

  for (const q of allQuests) if (q.stopping?.length) drainStopping(q.id)

  // 1. Handle quests that already have an active case (cheap in-memory checks).
  for (const q of allQuests) {
    if (q.state === "stuck" || !q.help?.case) continue
    const p = get("project", q.project)
    if (!p || p.archived) {
      dropQuestCase(q, "Workspace archived")
      continue
    }
    const hCase = q.help.case
    if (!isCaseStillActive(q, hCase)) {
      dropQuestCase(q, "The step moved on")
      continue
    }
    if (q.help.pending) {
      if (hCase.what === "twice" && q.help.pending.do === "smaller") {
        executeTwiceSmaller(q.id)
      } else if ((q.help.pending.nextAt ?? 0) <= Date.now()) {
        runAsync(`slow-act ${q.id}`, () => executeSlowPending(q.id, forwardLive))
      }
      continue
    }
    if (q.help.state === "asked" && q.help.question && technicalRecovery(q, q.help.question)) continue
    if (q.help.state === "looking") {
      if (preparationWait(q, hCase)) continue
      const id = wakeNoteId(q.id, q.help.n)
      const note = get("message", id)
      if (!note) {
        if (!technicalRecovery(q)) ensureCaseWakeNote(p, q, q.help, hCase)
      } else if (note.note === "done" || (note.missed ?? 0) >= 3) {
        fallbackAsk(q.id, q.help.n)
      }
    }
  }

  if (!slowHelp.on) return

  // 2. Check open quests for unseen ended-twice cases immediately (no 60s wait).
  for (const q of allQuests) {
    if (!OPEN_CASE_STATES.has(q.state)) continue
    maybeOpenTwiceCase(q.id)
  }

  // 3. Scan open quests for new slow steps at most once every slowTiming.lookMs.
  const now = Date.now()
  if (now - lastSlowLookAt < slowTiming.lookMs) return
  lastSlowLookAt = now

  const allTasks = all("task")
  for (const q of allQuests) {
    if (!OPEN_CASE_STATES.has(q.state)) continue
    const p = get("project", q.project)
    if (!p || p.archived) continue
    const cur = get("quest", q.id) as Kept | undefined
    if (!cur || !OPEN_CASE_STATES.has(cur.state) || cur.help?.case) continue

    const slow = slowSteps(
      cur,
      allTasks,
      kind => cachedUsual(cur.project, kind, allQuests, allTasks, now),
      now,
      p,
    )
    if (!slow.length) continue
    const picked = slow.find(s => lookDue(cur, s.key, now))
    if (!picked) continue

    const hCase: QuestHelpCase = {
      what: "slow",
      key: picked.key,
      step: picked.kind,
      ...(picked.n !== undefined && { n: picked.n }),
      ...(picked.thread && { thread: picked.thread }),
      ...(picked.server && { server: picked.server }),
      since: picked.since,
      line: limitWords(picked),
      fromHistory: picked.fromHistory,
    }
    if (preparationWait(cur, hCase)) continue
    const nextHelp = onQuestCase(cur, hCase)
    const nextLooked = [...(cur.looked ?? []).filter(k => k !== picked.key), picked.key].slice(-50)
    // Save help.case and looked in the SAME write so a restart never wakes twice for this case.
    const saved = save("quest", { ...cur, help: nextHelp, looked: nextLooked }) as Kept
    ensureCaseWakeNote(p, saved, nextHelp, hCase)
  }
}
