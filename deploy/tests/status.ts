/**
 * Checks for src/status.ts over all of deploy/made-up.ts and every who/cause/from pair:
 * - no sentence empty, none with a forbidden Git word or "undefined", none longer than 160 chars
 * - exact sentences for main states, buttons, model choices, pauses, waits and stuck reasons
 * - guests see no reason, server, model or button (state alone)
 * - usual() silent below 5 qualifying quests and present at 5, no percentages
 * - steps() times (overlapping runs counted once, check-only time, judge+short, last pushing->delivered)
 * - taskSay() plain/result fallbacks, held waits, and plain retry reasons
 */
import { CAUSES, type Cause } from "../../src/history.ts"
import { moves } from "../../src/rights.ts"
import {
  again,
  badge,
  eventReason,
  inferStuckCause,
  line,
  needsYou,
  openWait,
  partialNote,
  say,
  spaceLine,
  eta,
  steps,
  taskSay,
  usual,
  type ActionWhat,
  type AgainWho,
  type Status,
} from "../../src/status.ts"
import type { Happened, MergeFrom, Quest, QuestState, StuckCause, Task, WaitCause } from "../../src/types.ts"
import { byKey, NOW, project, quests, tasks, titleOf } from "../made-up.ts"

function need(ok: unknown, what: string): asserts ok {
  if (!ok) throw new Error(what)
}

function eq<T>(actual: T, expected: T, what: string) {
  if (actual !== expected) throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`)
}

const FORBIDDEN = /\b(branch|branches|commit|commits|committed|merge|merges|merged|merging|push|pushes|pushed|pushing|main|origin|conflict|conflicts|worktree|worktrees|thread|threads|rebase|rebased|rebasing|undefined|nan)\b/i

function checkSentence(text: string, label: string) {
  need(typeof text === "string" && text.trim().length > 0, `${label}: sentence must not be empty`)
  need(text.length <= 160, `${label}: too long (${text.length} > 160): ${text}`)
  const bad = FORBIDDEN.exec(text)
  need(!bad, `${label}: contains forbidden word "${bad?.[0]}" in "${text}"`)
}

function checkStatus(s: Status, label: string) {
  checkSentence(s.now, `${label}.now`)
  checkSentence(s.next, `${label}.next`)
  checkSentence(s.you, `${label}.you`)
  checkSentence(line(s), `${label}.line`)
  if (s.act) {
    checkSentence(s.act.label, `${label}.act.label`)
    need(
      ["go", "push", "stop", "pause", "resume", "again", "anyway", "first", "change", "say", "model"].includes(s.act.what),
      `${label}.act.what unknown: ${s.act.what}`,
    )
  }
}

const ALL_STATES: readonly QuestState[] = [
  "posted", "planning", "asking", "working", "judging", "pushing",
  "push?", "going", "delivered", "stopped", "stuck", "paused",
]

// 1. Verify made-up.ts covers all 12 QuestStates and every quest passes all sentence checks across all option modes.
{
  const seenStates = new Set(quests.map(q => q.state))
  for (const st of ALL_STATES) need(seenStates.has(st), `deploy/made-up.ts missing QuestState: ${st}`)

  for (const q of quests) {
    const qTasks = tasks.filter(t => t.quest === q.id)
    const ownerLive = say(q, qTasks, { ask: true, live: true, title: titleOf, now: NOW })
    const ownerNoLive = say(q, qTasks, { ask: false, live: false, title: titleOf, now: NOW })
    const archived = say(q, qTasks, { archived: true, title: titleOf, now: NOW })
    const guestLive = say(q, qTasks, { guest: true, ask: true, live: true, title: titleOf, now: NOW })
    const guestNoLive = say(q, qTasks, { guest: true, ask: false, live: false, title: titleOf, now: NOW })
    const guestArchived = say(q, qTasks, { guest: true, archived: true, title: titleOf, now: NOW })

    checkStatus(ownerLive, `${q.id}[owner,live]`)
    checkStatus(ownerNoLive, `${q.id}[owner,no-live]`)
    checkStatus(archived, `${q.id}[archived]`)
    checkStatus(guestLive, `${q.id}[guest,live]`)
    checkStatus(guestNoLive, `${q.id}[guest,no-live]`)
    checkStatus(guestArchived, `${q.id}[guest,archived]`)

    // Owner non-archived needs matches needsYou(q) everywhere.
    eq(ownerLive.needs, needsYou(q), `${q.id} needs matches needsYou`)
    eq(ownerNoLive.needs, needsYou(q), `${q.id} no-live needs matches needsYou`)
    eq(archived.needs, false, `${q.id} archived never needs`)
    eq(archived.act, undefined, `${q.id} archived never has button`)
    eq(guestLive.needs, false, `${q.id} guest never needs`)
    eq(guestLive.act, undefined, `${q.id} guest never has button`)
    eq(guestNoLive.needs, false, `${q.id} guest no-live never needs`)
    eq(guestNoLive.act, undefined, `${q.id} guest no-live never has button`)

    // Never leak raw q.why into status sentences.
    if (q.why && q.why.length >= 16) {
      need(!ownerLive.now.includes(q.why), `${q.id} leaked raw q.why into now`)
      need(!guestLive.now.includes(q.why), `${q.id} leaked raw q.why into guest now`)
    }

    // Check spaceLine for each quest in owner, guest and archived modes.
    for (const [label, opts] of [
      ["spaceLine[owner,live]", { quests: [q], live: true, now: NOW }],
      ["spaceLine[owner,no-live]", { quests: [q], live: false, now: NOW }],
      ["spaceLine[guest,live]", { quests: [q], live: true, now: NOW, guest: true }],
      ["spaceLine[archived]", { quests: [q], live: true, now: NOW, archived: true }],
    ] as const) {
      const sl = spaceLine(opts)
      if (opts.archived) eq(sl, undefined, `${q.id} ${label} must be undefined`)
      if (opts.guest && sl) eq(sl.ask, false, `${q.id} ${label} must never ask`)
      if (sl) {
        checkSentence(sl.text, `${q.id}.${label}`)
        if (q.why && q.why.length >= 16) need(!sl.text.includes(q.why), `${q.id} ${label} leaked raw q.why`)
      }
    }

    // Check every taskSay for this quest.
    for (const t of qTasks) {
      const ts = taskSay(t, q, qTasks)
      checkSentence(ts.title, `${t.id}.title`)
      checkSentence(ts.who, `${t.id}.who`)
      checkSentence(ts.word, `${t.id}.word`)
      if (ts.result !== undefined) checkSentence(ts.result, `${t.id}.result`)
      if (ts.again !== undefined) checkSentence(ts.again, `${t.id}.again`)
      if (ts.waits !== undefined) checkSentence(ts.waits, `${t.id}.waits`)
    }
  }
}

// 2. Every (who, cause, from) pair for again(): non-empty, <= 160, no forbidden words, exact merge wording.
{
  const whos: readonly AgainWho[] = ["leader", "task", "check", "judge", "repair"]
  const froms: readonly (MergeFrom | undefined)[] = [undefined, "task", "quest", "other", "clean"]
  for (const who of whos) {
    for (const cause of CAUSES) {
      for (const from of froms) {
        const text = again({ who, cause, from })
        checkSentence(text, `again(${who},${cause},${from ?? "none"})`)
      }
    }
  }
  eq(
    again({ who: "task", cause: "merge", from: "quest" }),
    "Another quest changed the same file, so it is being joined again.",
    "again merge from quest exact sentence",
  )
  eq(
    again({ who: "judge", cause: "merge", from: "clean" }),
    "Other work was added meanwhile, so a short check runs.",
    "again merge from clean exact sentence",
  )
  need(again({ who: "task", cause: "merge", from: "task" }).toLowerCase().includes("another task"), "again merge from task mentions another task")
  need(again({ who: "task", cause: "merge", from: "other" }).toLowerCase().includes("project changed"), "again merge from other mentions project changed")
  const generalMerge = again({ who: "task", cause: "merge" })
  need(!generalMerge.toLowerCase().includes("another task") && !generalMerge.toLowerCase().includes("another quest"),
    `again merge without from must stay general: ${generalMerge}`)
}

// 3. Exact sentences and actions for main states and special cases.
{
  // Working: 3 of 5 tasks done, 2 being built.
  const qWork = byKey.working_tasks!
  const sWork = say(qWork, tasks, { ask: true, live: true, title: titleOf, now: NOW })
  eq(sWork.now, "3 of 5 tasks are done, 2 are being built.", "working 3 of 5 now")
  eq(sWork.next, "Then the Angel tries the whole.", "working 3 of 5 next")
  eq(sWork.you, "You have nothing to do.", "working 3 of 5 you")
  eq(sWork.needs, false, "working needs")
  eq(sWork.group, "run", "working group")
  eq(sWork.act, undefined, "working act")
  eq(line(sWork), "3 of 5 tasks are done, 2 are being built. Then the Angel tries the whole.", "working line")

  // Asking
  const sAsk = say(byKey.asking!, tasks, { ask: true, live: true, title: titleOf, now: NOW })
  eq(sAsk.you, "Read the plan and press Go.", "asking you")
  eq(sAsk.needs, true, "asking needs")
  eq(sAsk.group, "you", "asking group")
  eq(sAsk.act?.what, "go", "asking act.what")
  eq(sAsk.act?.label, "Go", "asking act.label")

  // push? with live address vs without live address
  const sPushLive = say(byKey.push_ask!, tasks, { ask: true, live: true, now: NOW })
  eq(sPushLive.needs, true, "push? live needs")
  eq(sPushLive.group, "you", "push? live group")
  eq(sPushLive.act?.what, "push", "push? live act.what")
  eq(sPushLive.act?.label, "Go live", "push? live act.label")
  eq(sPushLive.you, "Check the proof and press Go live.", "push? live you")

  const sPushNoLive = say(byKey.push_ask!, tasks, { ask: true, live: false, now: NOW })
  eq(sPushNoLive.needs, true, "push? no-live needs")
  eq(sPushNoLive.group, "you", "push? no-live group")
  eq(sPushNoLive.act?.what, "push", "push? no-live act.what")
  eq(sPushNoLive.act?.label, "Add it to the project", "push? no-live act.label")

  // q.wants picks first model without a limit
  const sWants = say(byKey.working_wants!, tasks, { now: NOW })
  eq(sWants.needs, true, "wants needs")
  eq(sWants.group, "you", "wants group")
  eq(sWants.act?.what, "model", "wants act.what")
  eq(sWants.act?.text, "foundry/anvil:high", "wants picks first model without until")

  const sWantsNone = say(byKey.working_wants_none_free!, tasks, { now: NOW })
  eq(sWantsNone.needs, false, "wants none-free waits on its own")
  eq(sWantsNone.group, "wait", "wants none-free group is wait")
  eq(sWantsNone.act, undefined, "wants none-free has no button")

  // Owner wait (openWait cause "owner" without wants) needs the owner in group "you" with a plain sentence
  const ownerWaitQ: Quest = {
    ...byKey.working_wait_room!,
    id: "q-working-owner-wait",
    why: "No model is chosen for the party. Choose one in the settings of the workspace.",
    events: [
      { at: NOW - 10 * 60_000, what: "posted" },
      { at: NOW - 5 * 60_000, what: "waits", cause: "owner", why: "No model is chosen for the party." },
    ],
  }
  const sOwnerWait = say(ownerWaitQ, tasks, { now: NOW })
  checkStatus(sOwnerWait, "working_owner_wait")
  eq(sOwnerWait.needs, true, "owner wait needs")
  eq(sOwnerWait.group, "you", "owner wait group")
  eq(needsYou(ownerWaitQ), true, "needsYou owner wait")
  need(!sOwnerWait.now.includes(ownerWaitQ.why!), "owner wait must not leak raw q.why")

  // q.behind uses one plain line without title and offers This one first
  const sBehind = say(byKey.working_behind!, tasks, { title: titleOf, now: NOW })
  eq(sBehind.group, "wait", "behind group")
  eq(sBehind.now, "Comes after quest 14.", "behind plain sentence without title")
  eq(sBehind.you, "You have nothing to do, or press This one first.", "behind you")
  eq(sBehind.act?.what, "first", "behind act.what")
  eq(sBehind.act?.label, "This one first", "behind act.label")

  const smallPlan = say({ ...byKey.working_behind!, small: true, state: "planning" }, tasks, { now: NOW })
  eq(smallPlan.act?.what, "first", "small plans also keep Start anyway inside Details")

  // q.behind with two quests
  const sBehindTwo = say({ ...byKey.working_behind!, behind: [11, 12] }, tasks, { title: titleOf, now: NOW })
  eq(sBehindTwo.now, "Comes after quests 11 and 12.", "two behind quests")
  checkStatus(sBehindTwo, "behind_two")

  // q.behind when stuck: plain stuck line, and `you` names short title without Start anyway
  const sBehindStuck = say({ ...byKey.working_behind!, behind: [14], behindStuck: [14] }, tasks, { title: titleOf, now: NOW })
  eq(sBehindStuck.group, "wait", "stuck behind group")
  eq(sBehindStuck.now, "Comes after quest 14, which is stuck.", "stuck behind now")
  need(
    sBehindStuck.you.includes("Help quest 14")
    && sBehindStuck.you.includes("Redesign the weekly reading progress view")
    && sBehindStuck.you.endsWith(" on.")
    && !sBehindStuck.you.includes("Start anyway"),
    `stuck behind you wrong: ${sBehindStuck.you}`,
  )
  eq(sBehindStuck.act?.what, "first", "stuck behind act.what")
  checkStatus(sBehindStuck, "behind_stuck")

  // q.behind with very long title stays <= 160 (both normal and stuck)
  const sBehindLong = say(byKey.working_behind_long!, tasks, { title: titleOf, now: NOW })
  eq(sBehindLong.now, "Comes after quest 22.", "behind long plain sentence")
  checkStatus(sBehindLong, "behind_long")
  const sBehindLongStuck = say({ ...byKey.working_behind_long!, behindStuck: [22] }, tasks, { title: titleOf, now: NOW })
  eq(sBehindLongStuck.now, "Comes after quest 22, which is stuck.", "behind long stuck now")
  need(sBehindLongStuck.you.includes("Help quest 22") && sBehindLongStuck.you.endsWith(" on.") && !sBehindLongStuck.you.includes("Start anyway"), `behind long stuck you: ${sBehindLongStuck.you}`)
  checkStatus(sBehindLongStuck, "behind_long_stuck")

  // planning behind (builds on an open quest): plain line, This one first, Waiting badge, hidden from guests
  const qPlanBehind: Quest = { ...byKey.planning!, leader: undefined, behind: [14] }
  const sPlanBehind = say(qPlanBehind, tasks, { title: titleOf, now: NOW })
  eq(sPlanBehind.group, "wait", "planning behind group")
  eq(sPlanBehind.now, "Comes after quest 14.", "planning behind now")
  eq(sPlanBehind.act?.what, "first", "planning behind act.what")
  eq(badge(qPlanBehind), "Waiting", "planning behind badge")
  eq(badge(qPlanBehind, { guest: true }), "Plan", "guest hides planning behind badge")
  eq(
    JSON.stringify(say(qPlanBehind, tasks, { guest: true, title: titleOf, now: NOW })),
    JSON.stringify(say(byKey.planning!, tasks, { guest: true, now: NOW })),
    "guests see no planning behind reason",
  )
  checkStatus(sPlanBehind, "planning_behind")
  const sPlanBehindStuck = say({ ...qPlanBehind, behindStuck: [14] }, tasks, { title: titleOf, now: NOW })
  eq(sPlanBehindStuck.now, "Comes after quest 14, which is stuck.", "planning behind stuck now")
  checkStatus(sPlanBehindStuck, "planning_behind_stuck")

  // behindStopped: single stopped, multiple stopped, and mixed (stopped + running, stopped + stuck, stopped + stuck + running)
  const qPlanBehindStopped: Quest = { ...byKey.planning!, leader: undefined, behind: [12], behindStopped: [12] }
  const sStopped1 = say(qPlanBehindStopped, tasks, { title: titleOf, now: NOW })
  eq(sStopped1.now, "Comes after quest 12, which was stopped.", "single stopped behind now")
  eq(sStopped1.you, "Start quest 12 again.", "single stopped behind you")
  eq(sStopped1.needs, true, "single stopped behind needs")
  eq(sStopped1.group, "you", "single stopped behind group")
  eq(sStopped1.act?.what, "first", "single stopped behind act.what")
  eq(sStopped1.act?.label, "This one first", "single stopped behind act.label")
  eq(needsYou(qPlanBehindStopped), true, "needsYou planning behindStopped")
  checkStatus(sStopped1, "planning_behind_stopped_1")
  const markedStopped = say({ ...qPlanBehindStopped, first: { at: NOW, with: [] } }, tasks, { now: NOW })
  eq(markedStopped.now, "First in line. Waits for quest 12, which was stopped.", "marked stopped dependency")
  eq(markedStopped.needs, true, "marked stopped dependency still needs the owner")
  eq(markedStopped.act, undefined, "marked quest offers no duplicate action")
  // Guest hides behindStopped completely
  const sStoppedGuest = say(qPlanBehindStopped, tasks, { guest: true, title: titleOf, now: NOW })
  eq(sStoppedGuest.needs, false, "guest behindStopped needs false")
  eq(sStoppedGuest.act, undefined, "guest behindStopped act undefined")
  eq(JSON.stringify(sStoppedGuest), JSON.stringify(say(byKey.planning!, tasks, { guest: true, now: NOW })), "guest sees no stopped behind reason")
  // Start anyway clears needs
  const qStoppedAnyway: Quest = { ...qPlanBehindStopped, anyway: true }
  eq(needsYou(qStoppedAnyway), false, "anyway clears needsYou for behindStopped")
  eq(say(qStoppedAnyway, tasks, { title: titleOf, now: NOW }).needs, false, "anyway clears say.needs for behindStopped")
  // Working state with behindStopped also needs owner
  const qWorkStopped: Quest = { ...byKey.working_behind!, behind: [12], behindStopped: [12] }
  const sWorkStopped = say(qWorkStopped, tasks, { title: titleOf, now: NOW })
  eq(sWorkStopped.now, "Comes after quest 12, which was stopped.", "working stopped behind now")
  eq(sWorkStopped.you, "Start quest 12 again.", "working stopped behind you")
  eq(sWorkStopped.needs, true, "working stopped behind needs")
  eq(sWorkStopped.group, "you", "working stopped behind group")
  eq(needsYou(qWorkStopped), true, "needsYou working behindStopped")
  checkStatus(sWorkStopped, "working_behind_stopped")
  // Paused/delivered/stopped ignore behindStopped
  for (const st of ["paused", "delivered", "stopped"] as const) {
    const qIgn: Quest = { ...qPlanBehindStopped, state: st }
    eq(needsYou(qIgn), false, `${st} ignores behindStopped in needsYou`)
    eq(say(qIgn, tasks, { title: titleOf, now: NOW }).needs, false, `${st} ignores behindStopped in say`)
  }
  // Two stopped
  const qStopped2: Quest = { ...byKey.planning!, leader: undefined, behind: [12, 15], behindStopped: [12, 15] }
  const sStopped2 = say(qStopped2, tasks, { title: titleOf, now: NOW })
  eq(sStopped2.now, "Comes after quests 12 and 15, which were stopped.", "two stopped behind now")
  eq(sStopped2.you, "Start quests 12 and 15 again.", "two stopped behind you")
  eq(sStopped2.needs, true, "two stopped needs")
  eq(sStopped2.group, "you", "two stopped group")
  eq(needsYou(qStopped2), true, "needsYou two stopped")
  checkStatus(sStopped2, "behind_stopped_2")
  // Mixed: one stopped + one running
  const qMixedStopRun: Quest = { ...byKey.planning!, leader: undefined, behind: [12, 14], behindStopped: [12] }
  const sMixedStopRun = say(qMixedStopRun, tasks, { title: titleOf, now: NOW })
  eq(sMixedStopRun.now, "Comes after quests 12 and 14 (quest 12 was stopped).", "mixed stopped+running now")
  eq(sMixedStopRun.you, "Start quest 12 again.", "mixed stopped+running you")
  eq(sMixedStopRun.needs, true, "mixed stopped+running needs")
  eq(sMixedStopRun.group, "you", "mixed stopped+running group")
  eq(sMixedStopRun.act?.what, "first", "mixed stopped+running act")
  eq(needsYou(qMixedStopRun), true, "needsYou mixed stopped+running")
  checkStatus(sMixedStopRun, "behind_mixed_stop_run")
  // Mixed: one stopped + one stuck + one running
  const qMixedAll: Quest = { ...byKey.planning!, leader: undefined, behind: [12, 13, 14], behindStopped: [12], behindStuck: [13] }
  const sMixedAll = say(qMixedAll, tasks, { title: titleOf, now: NOW })
  eq(sMixedAll.now, "Comes after quests 12, 13 and 14 (quest 12 was stopped; quest 13 is stuck).", "mixed stopped+stuck+running now")
  eq(sMixedAll.you, "Start quest 12 again, help quest 13 on.", "mixed stopped+stuck+running you")
  eq(sMixedAll.needs, true, "mixed all needs")
  eq(sMixedAll.group, "you", "mixed all group")
  eq(sMixedAll.act?.what, "first", "mixed all act")
  eq(needsYou(qMixedAll), true, "needsYou mixed all")
  checkStatus(sMixedAll, "behind_mixed_all")
  // Very many mixed behind quests stay within length limits
  const manyNums = Array.from({ length: 30 }, (_, i) => i + 1)
  const qManyMixed: Quest = { ...byKey.planning!, leader: undefined, behind: manyNums, behindStopped: manyNums.slice(0, 10), behindStuck: manyNums.slice(10, 20) }
  const sManyMixed = say(qManyMixed, tasks, { title: titleOf, now: NOW })
  eq(sManyMixed.needs, true, "many mixed needs")
  eq(sManyMixed.group, "you", "many mixed group")
  eq(sManyMixed.act?.what, "first", "many mixed act")
  checkStatus(sManyMixed, "behind_many_mixed")

  // Only checks running
  const sChecks = say(byKey.working_checks_only!, tasks, { now: NOW })
  eq(sChecks.now, "2 of 3 tasks are done, 1 is being checked.", "checks only now")
  eq(sChecks.group, "run", "checks only group")

  // Repairing after Judge vs joining with other work
  const sRepair = say(byKey.working_repair_judge!, tasks, { now: NOW })
  need(sRepair.now.toLowerCase().includes("repair") && sRepair.now.includes("Angel"), `repair after Angel now wrong: ${sRepair.now}`)
  const sJoin = say(byKey.working_joining!, tasks, { now: NOW })
  need(sJoin.now.toLowerCase().includes("join"), `joining now wrong: ${sJoin.now}`)

  // Short check after Judge (q.short)
  const sShort = say(byKey.judging_short!, tasks, { now: NOW })
  need(sShort.now.toLowerCase().includes("short check"), `short check now wrong: ${sShort.now}`)
  eq(sShort.group, "run", "short check group")

  // Waits: server, limit, git
  need(say(byKey.working_wait_room!, tasks, { now: NOW }).now.toLowerCase().includes("server"), "wait room mentions server")
  eq(say(byKey.working_wait_room!, tasks, { now: NOW }).group, "wait", "wait room group")
  need(say(byKey.working_wait_limit!, tasks, { now: NOW }).now.toLowerCase().includes("limit"), "wait limit mentions limit")
  eq(say(byKey.working_wait_limit!, tasks, { now: NOW }).group, "wait", "wait limit group")
  const sWaitGit = say(byKey.working_wait_git!, tasks, { now: NOW })
  eq(sWaitGit.group, "wait", "wait git group")
  need(!/\bgit\b/i.test(sWaitGit.now), `wait git must not use Git jargon: ${sWaitGit.now}`)

  // Paused in each q.before state has a distinct, clear sentence and Resume button
  const pauseKeys = ["paused_posted", "paused_planning", "paused_asking", "paused_working", "paused_judging", "paused_push_ask", "paused_pushing", "paused_going", "paused_bare"]
  const pauseNows = new Set<string>()
  for (const k of pauseKeys) {
    const sp = say(byKey[k]!, tasks, { now: NOW })
    eq(sp.group, "wait", `${k} group`)
    eq(sp.needs, false, `${k} needs`)
    eq(sp.act?.what, "resume", `${k} act.what`)
    pauseNows.add(sp.now)
  }
  eq(pauseNows.size, pauseKeys.length, "every paused q.before state has its own sentence")

  // Stuck for every explicit StuckCause AND every legacy fixed quests.ts sentence
  const stuckCauses: readonly StuckCause[] = ["plans", "rounds", "merge", "send", "live", "answer", "error"]
  const stuckNows = new Set<string>()
  for (const c of stuckCauses) {
    const q = byKey[`stuck_${c}`]!
    eq(inferStuckCause(q), c, `explicit stuck cause ${c}`)
    const ss = say(q, tasks, { now: NOW })
    eq(ss.needs, true, `stuck_${c} needs`)
    eq(ss.group, "you", `stuck_${c} group`)
    eq(ss.act?.what, "again", `stuck_${c} act.what`)
    stuckNows.add(ss.now)
  }
  eq(stuckNows.size, stuckCauses.length, "every stuck cause has its own distinct sentence")

  eq(inferStuckCause(byKey.stuck_legacy_plans!), "plans", "legacy plans")
  eq(inferStuckCause(byKey.stuck_legacy_rounds!), "rounds", "legacy rounds")
  eq(inferStuckCause(byKey.stuck_legacy_merge!), "merge", "legacy merge")
  eq(inferStuckCause(byKey.stuck_legacy_send!), "send", "legacy send")
  eq(inferStuckCause(byKey.stuck_legacy_live!), "live", "legacy live")
  eq(inferStuckCause(byKey.stuck_legacy_answer!), "answer", "legacy answer")
  eq(inferStuckCause(byKey.stuck_legacy_unknown!), "error", "legacy unknown falls back to error")
}

// 4. Guests see no reason, server, model or button: identical state => identical guest output.
{
  const gStuck1 = say(byKey.stuck_plans!, tasks, { guest: true, now: NOW })
  const gStuck2 = say(byKey.stuck_live!, tasks, { guest: true, now: NOW })
  const gStuck3 = say(byKey.stuck_legacy_unknown!, tasks, { guest: true, now: NOW })
  eq(JSON.stringify(gStuck1), JSON.stringify(gStuck2), "guests see same sentence for any stuck reason")
  eq(JSON.stringify(gStuck1), JSON.stringify(gStuck3), "guests see same sentence for legacy stuck")
  need(gStuck1.you.toLowerCase().includes("owner"), `guest stuck must say owner decides: ${gStuck1.you}`)

  const gWork1 = say(byKey.working_tasks!, tasks, { guest: true, now: NOW })
  const gWork2 = say(byKey.working_wants!, tasks, { guest: true, now: NOW })
  const gWork3 = say(byKey.working_behind!, tasks, { guest: true, title: titleOf, now: NOW })
  const gWork4 = say(byKey.working_wait_room!, tasks, { guest: true, now: NOW })
  eq(JSON.stringify(gWork1), JSON.stringify(gWork2), "guests see no wants/model reason")
  eq(JSON.stringify(gWork1), JSON.stringify(gWork3), "guests see no behind/quest reason")
  eq(JSON.stringify(gWork1), JSON.stringify(gWork4), "guests see no server wait reason")
  need(!gWork2.now.includes("anvil") && !gWork2.you.includes("anvil"), "guest sees no model name")
  need(!gWork4.now.includes("server"), "guest sees no server wait")

  const gJudge1 = say(byKey.judging!, tasks, { guest: true, now: NOW })
  const gJudge2 = say(byKey.judging_short!, tasks, { guest: true, now: NOW })
  eq(JSON.stringify(gJudge1), JSON.stringify(gJudge2), "guests see judging from state alone")

  const gAsk = say(byKey.asking!, tasks, { guest: true, now: NOW })
  need(gAsk.you.toLowerCase().includes("owner"), "guest asking says owner decides")
  eq(gAsk.act, undefined, "guest asking has no button")
  eq(gAsk.group, "you", "guest asking groups under Waits for the owner")
  eq(say(byKey.push_ask!, tasks, { guest: true, now: NOW }).group, "you", "guest push? groups under Waits for the owner")
  eq(gStuck1.group, "you", "guest stuck groups under Waits for the owner")

  // badge() never uses forbidden Git words, never repeats say() sentences, and leaks nothing to guests.
  for (const q of quests) {
    const ownerBadge = badge(q)
    const guestBadge = badge(q, { guest: true })
    checkSentence(ownerBadge, `${q.id}.badge`)
    checkSentence(guestBadge, `${q.id}.guestBadge`)
    const stOwner = say(q, tasks.filter(t => t.quest === q.id), { ask: true, live: true, title: titleOf, now: NOW })
    need(ownerBadge !== stOwner.now && ownerBadge !== stOwner.next && ownerBadge !== stOwner.you, `${q.id} badge must not repeat say()`)
  }
  eq(badge(byKey.working_wants!, { guest: true }), badge(byKey.working_tasks!, { guest: true }), "guest badge hides wants")
  eq(badge(byKey.working_behind!, { guest: true }), badge(byKey.working_tasks!, { guest: true }), "guest badge hides behind")
  eq(badge(byKey.judging_short!, { guest: true }), badge(byKey.judging!, { guest: true }), "guest badge hides short check")
}

// 5. needsYou() and openWait()
{
  eq(needsYou(byKey.asking!), true, "needsYou asking")
  eq(needsYou(byKey.push_ask!), true, "needsYou push?")
  eq(needsYou(byKey.stuck_error!), true, "needsYou stuck")
  eq(needsYou(byKey.working_wants!), true, "needsYou wants")
  eq(needsYou(byKey.working_wants_none_free!), false, "needsYou wants all limited")
  eq(needsYou(byKey.working_tasks!), false, "needsYou working")
  eq(needsYou(byKey.paused_working!), false, "needsYou paused")
  eq(needsYou({ state: "paused", wants: byKey.working_wants!.wants }), false, "needsYou ignores wants on paused")
  eq(needsYou({ state: "delivered", wants: byKey.working_wants!.wants }), false, "needsYou ignores wants on delivered")
  eq(needsYou({ state: "stopped", wants: byKey.working_wants!.wants }), false, "needsYou ignores wants on stopped")

  const owOpen = openWait(byKey.working_wait_room!)
  eq(owOpen.open, true, "openWait open")
  eq(owOpen.cause, "room", "openWait cause room")
  eq(openWait(byKey.working_tasks!).open, false, "openWait closed when no waits")
  eq(openWait({ events: [{ at: 1, what: "waits", cause: "git" }, { at: 2, what: "on" }] }).open, false, "openWait closed by on")
  eq(openWait({ events: [{ at: 1, what: "waits", cause: "room" }, { at: 2, what: "stuck" }] }).open, false, "openWait closed by stuck")
}

// 6. taskSay() fallbacks, held waits, and plain retry reasons.
{
  // Plain + result used directly
  const qW = byKey.working_tasks!
  const wTasks = tasks.filter(t => t.quest === qW.id)
  const ts1 = taskSay(wTasks[0]!, qW, wTasks)
  eq(ts1.title, wTasks[0]!.plain!, "taskSay uses plain")
  eq(ts1.who, "Scout", "taskSay scout role")
  eq(ts1.word, "Done", "taskSay done word")
  eq(ts1.result, wTasks[0]!.result!, "taskSay uses result")
  eq(ts1.again, undefined, "taskSay no again for single try")

  // Fallback to first sentence of summary
  const ts3 = taskSay(wTasks[2]!, qW, wTasks)
  eq(ts3.result, "Arrow keys now step through each day and announce the minutes.", "taskSay falls back to first sentence of summary")

  // Retried task with merge from quest gives exact plain reason, never raw message
  const ts4 = taskSay(wTasks[3]!, qW, wTasks)
  eq(ts4.again, "Another quest changed the same file, so it is being joined again.", "taskSay plain retry reason")
  eq(ts4.word, "At work", "taskSay running word")

  // Fallback to title when plain is omitted
  const qLeg = byKey.delivered_legacy!
  const legTask = tasks.find(t => t.quest === qLeg.id)!
  const tsLeg = taskSay(legTask, qLeg, [legTask])
  eq(tsLeg.title, legTask.title, "taskSay falls back to title")
  eq(tsLeg.result, "Added light and dark tokens for all panels.", "taskSay legacy summary first sentence")

  // Held behind another task because of same file
  const qAsk = byKey.asking!
  const askTasks = tasks.filter(t => t.quest === qAsk.id)
  const tsHeld = taskSay(askTasks[1]!, qAsk, askTasks)
  need(tsHeld.waits?.includes("task 1") && tsHeld.waits.includes("src/settings.ts"), `taskSay held wait wrong: ${tsHeld.waits}`)

  // Once task 1 is done, held wait clears to quest wait
  const askDone1 = [{ ...askTasks[0]!, state: "done" as const }, askTasks[1]!]
  const tsHeldCleared = taskSay(askTasks[1]!, qAsk, askDone1)
  need(!tsHeldCleared.waits?.includes("task 1"), `held wait must clear when task 1 is done: ${tsHeldCleared.waits}`)

  // A task with tries 2 and an `again` event must never say "is being tried again" or "is being joined again"
  // when done, when stuck, or when its quest is delivered or stopped.
  const retryCases: { label: string; cause: Cause; from?: MergeFrom; rawWhy: string; openSentence: string }[] = [
    {
      label: "fault",
      cause: "fault",
      rawWhy: "A check did not pass: unit check failed",
      openSentence: "A check found a problem, so this task is being tried again.",
    },
    {
      label: "merge-quest",
      cause: "merge",
      from: "quest",
      rawWhy: "Your branch does not merge with origin/main.",
      openSentence: "Another quest changed the same file, so it is being joined again.",
    },
  ]
  const FALSE_AGAIN = /is being tried again|is being joined again/i

  for (const rc of retryCases) {
    const baseQuest: Quest = {
      id: `q-retry-state-${rc.label}`,
      n: 200,
      project: project.id,
      title: "Check retry wording across states",
      goal: "Verify taskSay.again respects task and quest state.",
      state: "working",
      round: 1,
      at: NOW - 20 * 60_000,
      events: [
        { at: NOW - 20 * 60_000, what: "posted" },
        { at: NOW - 15 * 60_000, what: "begun", n: 1, server: "north", model: "atelier/spark:medium" },
        { at: NOW - 10 * 60_000, what: "again", n: 1, server: "north", model: "atelier/spark:medium", cause: rc.cause, ...(rc.from && { from: rc.from }), why: rc.rawWhy },
        { at: NOW - 9 * 60_000, what: "begun", n: 1, server: "north", model: "atelier/spark:medium" },
      ],
    }
    const baseTask: Task = {
      id: `t-retry-state-${rc.label}`,
      quest: baseQuest.id,
      n: 1,
      title: "Update shared header",
      plain: "Update the shared header layout.",
      brief: "Update header",
      after: [],
      state: "running",
      tries: 2,
      why: rc.rawWhy,
      tried: [rc.rawWhy],
      result: "Updated the shared header layout.",
    }

    // Open working quest + running or waiting task: keeps the live present-tense retry sentence.
    eq(taskSay(baseTask, baseQuest, [baseTask]).again, rc.openSentence, `${rc.label} running in working quest`)
    eq(taskSay({ ...baseTask, state: "waiting" }, baseQuest, [baseTask]).again, rc.openSentence, `${rc.label} waiting in working quest`)

    // Done task in open quest: must not say "is being tried again" / "is being joined again".
    const doneTask = { ...baseTask, state: "done" as const }
    const tsDone = taskSay(doneTask, baseQuest, [doneTask])
    eq(tsDone.word, "Done", `${rc.label} done word`)
    eq(tsDone.again, undefined, `${rc.label} done task must leave again out`)
    need(!FALSE_AGAIN.test(tsDone.again ?? ""), `${rc.label} done task false present tense: ${tsDone.again}`)

    // Stuck task (in both working and stuck quests): says it stopped after several tries, never present tense.
    for (const qState of ["working", "stuck"] as const) {
      const stuckQ = { ...baseQuest, state: qState }
      const stuckT = { ...baseTask, state: "stuck" as const }
      const tsStuck = taskSay(stuckT, stuckQ, [stuckT])
      eq(tsStuck.word, "Stuck", `${rc.label} stuck word (${qState})`)
      need(tsStuck.again !== undefined, `${rc.label} stuck task must explain why it stopped (${qState})`)
      checkSentence(tsStuck.again!, `${rc.label} stuck again (${qState})`)
      need(tsStuck.again!.toLowerCase().includes("stopped after several tries"), `${rc.label} stuck task must say it stopped after several tries: ${tsStuck.again}`)
      need(!FALSE_AGAIN.test(tsStuck.again!), `${rc.label} stuck task false present tense: ${tsStuck.again}`)
    }

    // Delivered quest (whether task is done or still marked running): must not say "is being tried/joined again".
    for (const tState of ["done", "running"] as const) {
      const delivQ = { ...baseQuest, state: "delivered" as const, ended: NOW }
      const delivT = { ...baseTask, state: tState }
      const tsDeliv = taskSay(delivT, delivQ, [delivT])
      eq(tsDeliv.word, "Done", `${rc.label} delivered word (${tState})`)
      eq(tsDeliv.again, undefined, `${rc.label} delivered quest must leave again out (${tState})`)
      need(!FALSE_AGAIN.test(tsDeliv.again ?? ""), `${rc.label} delivered false present tense: ${tsDeliv.again}`)
    }

    // Stopped quest (whether task is waiting, running, stuck or done): must not say "is being tried/joined again".
    for (const tState of ["waiting", "running", "stuck", "done"] as const) {
      const stopQ = { ...baseQuest, state: "stopped" as const, ended: NOW }
      const stopT = { ...baseTask, state: tState }
      const tsStop = taskSay(stopT, stopQ, [stopT])
      eq(tsStop.again, undefined, `${rc.label} stopped quest must leave again out (${tState})`)
      need(!FALSE_AGAIN.test(tsStop.again ?? ""), `${rc.label} stopped false present tense: ${tsStop.again}`)
    }
  }
}

// 7. steps() times: overlapping runs counted once, check-only time, judge+short, last pushing->delivered.
{
  const M = 60_000
  const T0 = Date.parse("2026-06-10T10:00:00Z")
  const m = (x: number) => T0 + x * M
  const events: Happened[] = [
    { at: m(0), what: "posted" },
    { at: m(0), what: "leader", server: "north", model: "atelier/quill:high" },
    { at: m(5), what: "planned" }, // Plan = 5m
    { at: m(5), what: "begun", n: 1, server: "north", model: "atelier/spark:medium" },
    { at: m(7), what: "begun", n: 2, server: "south", model: "atelier/spark:medium" },
    { at: m(11), what: "check", n: 2, server: "west", model: "atelier/reed:low" }, // T2 check overlaps T1 build 11..15
    { at: m(15), what: "done", n: 1, server: "north" }, // Build union = [5..15] = 10m!
    { at: m(18), what: "done", n: 2, server: "south" }, // Check-only = [15..18] = 3m!
    { at: m(18), what: "judge", n: 1, server: "south", model: "atelier/quill:high" },
    { at: m(23), what: "passed", n: 1, server: "south", model: "atelier/quill:high" }, // Judge #1 = 5m
    { at: m(23), what: "pushing" }, // First pushing (reverted by re-judge)
    { at: m(25), what: "again", who: "judge", cause: "merge", from: "quest" },
    { at: m(26), what: "judge", n: 1, server: "west", model: "atelier/reed:low" }, // Short check = 2m
    { at: m(28), what: "passed", n: 1, server: "west", model: "atelier/reed:low" },
    { at: m(28), what: "pushing" }, // Last pushing -> delivered = 4m
    { at: m(32), what: "delivered" },
  ]
  const q: Quest = {
    id: "q-steps-test",
    n: 99,
    project: project.id,
    title: "Step timing verification",
    goal: "Check step calculations",
    state: "delivered",
    round: 1,
    at: m(0),
    ended: m(32),
    events,
  }
  const ts: Task[] = [
    { id: "q-steps-test-1", quest: q.id, n: 1, title: "T1", brief: "b", after: [], state: "done", tries: 1 },
    { id: "q-steps-test-2", quest: q.id, n: 2, title: "T2", brief: "b", after: [], state: "done", tries: 1 },
  ]
  const st = steps(q, ts, m(32))
  eq(st.map(s => s.step).join(","), "plan,build,check,judge,live", "steps order")
  eq(st.map(s => s.label).join(","), "Plan,Build,Check,Angel,Live", "steps labels")
  eq(st.every(s => s.state === "done"), true, "delivered steps all done")
  eq(st[0]!.ms, 5 * M, "plan ms = 5m")
  eq(st[1]!.ms, 10 * M, "build union ms = 10m (overlapping runs counted once)")
  eq(st[2]!.ms, 3 * M, "check-only ms = 3m (excludes overlap with task 1)")
  eq(st[3]!.ms, 7 * M, "judge + short check ms = 7m (5m + 2m)")
  eq(st[4]!.ms, 4 * M, "live ms = 4m (from LAST pushing to delivered)")

  // Check active step states across lifecycle
  eq(steps(byKey.planning!, tasks, NOW)[0]!.state, "now", "planning step is now")
  eq(steps(byKey.working_tasks!, tasks, NOW)[1]!.state, "now", "working build step is now")
  eq(steps(byKey.working_checks_only!, tasks, NOW)[2]!.state, "now", "checks-only check step is now")
  eq(steps(byKey.judging!, tasks, NOW)[3]!.state, "now", "judging step is now")
  eq(steps(byKey.going!, tasks, NOW)[4]!.state, "now", "going live step is now")
  eq(steps(byKey.stuck_plans!, tasks, NOW)[0]!.state, "stuck", "stuck_plans step is stuck")
  eq(steps(byKey.stuck_rounds!, tasks, NOW)[3]!.state, "stuck", "stuck_rounds step is stuck")
  eq(steps(byKey.stuck_live!, tasks, NOW)[4]!.state, "stuck", "stuck_live step is stuck")
}

// 8. usual() silent with 4 qualifying quests, present with 5, middle half rounded to whole minutes, no percentages.
{
  const M = 60_000
  const T0 = Date.parse("2026-06-01T00:00:00Z")
  const mkDelivered = (
    idx: number,
    dur: { plan: number; build: number; check?: number; judge: number; live: number },
    over: Partial<Quest> = {},
  ): Quest => {
    const t0 = T0 + idx * 500 * M
    const t1 = t0 + dur.plan * M
    const t2 = t1 + dur.build * M
    const t3 = t2 + (dur.check ?? 0) * M
    const t4 = t3 + dur.judge * M
    const t5 = t4 + dur.live * M
    const events: Happened[] = [
      { at: t0, what: "posted" },
      { at: t0, what: "leader", server: "north", model: "m" },
      { at: t1, what: "planned" },
      { at: t1, what: "begun", n: 1, server: "north", model: "m" },
      ...(dur.check !== undefined ? [{ at: t2, what: "check" as const, n: 1, server: "south", model: "m" }] : []),
      { at: t3, what: "done", n: 1, server: "north" },
      { at: t3, what: "judge", n: 1, server: "south", model: "m" },
      { at: t4, what: "passed", n: 1, server: "south", model: "m" },
      { at: t4, what: "pushing" },
      { at: t5, what: "delivered" },
    ]
    return {
      id: `u-${idx}`,
      n: idx,
      project: "p-usual",
      title: `Usual ${idx}`,
      goal: "g",
      state: "delivered",
      round: 1,
      at: t0,
      ended: t5,
      events,
      ...over,
    }
  }

  const five = [
    mkDelivered(1, { plan: 5, build: 10, check: 2, judge: 4, live: 3 }),
    mkDelivered(2, { plan: 5, build: 20, check: 4, judge: 6, live: 3 }),
    mkDelivered(3, { plan: 5, build: 30, check: 6, judge: 8, live: 3 }),
    mkDelivered(4, { plan: 5, build: 40, check: 8, judge: 10, live: 3 }),
    mkDelivered(5, { plan: 5, build: 50, judge: 12, live: 3 }), // no check step -> only 4 quests have check
  ]

  // 4 qualifying quests -> silent!
  const u4 = usual(five.slice(0, 4), [], "p-usual")
  eq(Object.keys(u4).length, 0, "usual() must be silent with 4 quests")
  eq(u4.forecast, undefined, "usual() must have no forecast with 4 quests")

  // 4 qualifying + 1 without "posted" first event + 1 stopped + 1 other project -> still silent!
  const nonQualifying = [
    ...five.slice(0, 4),
    mkDelivered(6, { plan: 5, build: 30, judge: 8, live: 3 }, { events: [{ at: T0 + 3000 * M, what: "planned" }, { at: T0 + 3030 * M, what: "delivered" }] }),
    mkDelivered(7, { plan: 5, build: 30, judge: 8, live: 3 }, { state: "stopped" }),
    mkDelivered(8, { plan: 5, build: 30, judge: 8, live: 3 }, { project: "other-project" }),
  ]
  eq(Object.keys(usual(nonQualifying, [], "p-usual")).length, 0, "usual() ignores non-posted, stopped and other-project quests")

  // 5 qualifying quests -> carries forecast; optional live flag flows into eta().
  const u5 = usual(five, [], "p-usual", { live: true })
  need(u5.forecast !== undefined && u5.forecast.count === 5, "usual() carries forecast at 5 qualifying quests")
  eq(u5.live, true, "usual() carries live flag when requested")

  const openProbe: Quest = {
    id: "q-u-open",
    n: 99,
    project: "p-usual",
    title: "Open probe",
    goal: "g",
    state: "working",
    round: 1,
    at: T0 + 5000 * M,
    events: [{ at: T0 + 5000 * M, what: "posted" }, { at: T0 + 5005 * M, what: "planned" }],
  }
  const tooEarly = eta(openProbe, [], u4, { now: T0 + 5010 * M })
  need(tooEarly && !tooEarly.known && tooEarly.text === "Too early to say", "empty usualMap yields Too early to say")
  eq(eta(openProbe, [], u5, { now: T0 + 5010 * M, guest: true }), undefined, "eta() is silent for guests")
  const knownEst = eta(openProbe, [], u5, { now: T0 + 5010 * M })
  need(knownEst && knownEst.known && knownEst.text.startsWith("Live "), `eta() uses live from usualMap: ${knownEst?.text}`)
  need(!knownEst.text.includes("%") && !(knownEst.stepText ?? "").includes("%"), "eta() must never include percentages")

  // Also works directly on made-up.ts (6 qualifying delivered quests)
  const uMadeUp = usual(quests, tasks, project.id, { live: !!project.live })
  need(uMadeUp.forecast !== undefined && uMadeUp.forecast.count >= 5, "made-up.ts provides usual().forecast")
}

// 9. eventReason() for timeline events and partialNote for quests without early events.
{
  checkSentence(partialNote, "partialNote")
  const sampleEvents: Happened[] = [
    { at: NOW, what: "again", n: 1, cause: "merge", from: "quest", why: "Your branch does not merge with origin/main." },
    { at: NOW, what: "again", who: "leader", cause: "limit", why: "model limit" },
    { at: NOW, what: "again", who: "check", n: 1, cause: "server", why: "server died" },
    { at: NOW, what: "again", who: "judge", cause: "answer", why: "no verdict" },
    { at: NOW, what: "back", n: 1, cause: "fault", why: "Broken button" },
    { at: NOW, what: "lost", who: "task", n: 2, cause: "server", why: "server lost" },
    { at: NOW, what: "stuck", cause: "send", why: "git push rejected" },
    { at: NOW, what: "waits", cause: "room", why: "All servers are full" },
    { at: NOW, what: "waits", cause: "quest", why: "After quest 1" },
    { at: NOW, what: "waits", cause: "owner", why: "waiting" },
    { at: NOW, what: "waits", cause: "limit", why: "limit" },
    { at: NOW, what: "waits", cause: "git", why: "lock busy" },
    { at: NOW, what: "waits" },
  ]
  const repairTask: Task = { id: "tr", quest: "q", n: 2, title: "Fix", brief: "b", role: "repair", after: [], state: "running", tries: 2 }
  for (const e of sampleEvents) {
    const r = eventReason(e, [repairTask])
    need(r !== undefined, `eventReason missing for ${e.what}/${e.cause}`)
    checkSentence(r, `eventReason(${e.what}/${e.cause})`)
  }
  eq(eventReason(sampleEvents[0]!, [repairTask]), "Another quest changed the same file, so it is being joined again.", "eventReason merge quest")
  eq(
    eventReason({ at: NOW, what: "again", who: "judge", cause: "merge", from: "clean", why: "main moved on, so a short check runs." }),
    "Other work was added meanwhile, so a short check runs.",
    "eventReason clean main moved gets its own sentence",
  )
  eq(
    eventReason({ at: NOW, what: "again", who: "judge", cause: "merge", from: "quest", why: "main moved on, so a short check runs." }),
    "Other work was added meanwhile, so a short check runs.",
    "eventReason legacy short-check merge event does not falsely blame same file",
  )
  eq(eventReason(sampleEvents[5]!, [repairTask]), "The server stopped answering, so this repair moved to another.", "eventReason repair lost")
  eq(eventReason({ at: NOW, what: "posted" }), undefined, "eventReason returns undefined for posted")
  eq(eventReason({ at: NOW, what: "added", why: "Please add dark mode" }), undefined, "eventReason returns undefined for owner note")
}

// 10. Step "join" with n (putting in a finished part) never says join; without n does; one round has one unbroken stretch of joining.
{
  const M = 60_000
  const base = byKey.working_joining!
  const partDone: Task = {
    id: `${base.id}-p1`,
    quest: base.id,
    n: 1,
    title: "Tighten card spacing",
    brief: "Tighten spacing.",
    role: "builder",
    after: [],
    state: "done",
    tries: 1,
    result: "Card spacing is tighter.",
  }
  const partWait: Task = {
    id: `${base.id}-p2`,
    quest: base.id,
    n: 2,
    title: "Check phone widths",
    brief: "Check widths.",
    role: "builder",
    after: [1],
    state: "waiting",
    tries: 0,
  }
  const partDone2: Task = { ...partWait, state: "done", tries: 1, result: "Phone widths look right." }

  const qJoinPart: Quest = {
    ...base,
    state: "working",
    judge: undefined,
    events: [
      { at: NOW - 10 * M, what: "posted" },
      { at: NOW - 8 * M, what: "planned" },
      { at: NOW - M, what: "step", step: "join", n: 1 },
    ],
  }
  const sPart = say(qJoinPart, [partDone, partWait], { ask: true, live: true, now: NOW })
  const bPart = badge(qJoinPart)
  checkStatus(sPart, "working_step_join_n")
  checkSentence(bPart, "working_step_join_n.badge")
  eq(sPart.now, "1 of 2 tasks are done, preparing the next.", "working step join with n falls through to next task")
  need(!/\bjoin/i.test(`${sPart.now} ${sPart.next} ${sPart.you} ${line(sPart)} ${bPart}`),
    `working step join with n must not say join: ${sPart.now} / ${bPart}`)

  const sPartAllDone = say(qJoinPart, [partDone, partDone2], { ask: true, live: true, now: NOW })
  checkStatus(sPartAllDone, "working_step_join_n_all_done")
  eq(sPartAllDone.now, "All 2 tasks are done, preparing for the Angel.", "working step join with n and all done prepares for Angel")
  need(!/\bjoin/i.test(`${sPartAllDone.now} ${sPartAllDone.next} ${sPartAllDone.you}`),
    `working step join with n all done must not say join: ${sPartAllDone.now}`)

  const qJoinReal: Quest = {
    ...qJoinPart,
    events: [
      { at: NOW - 10 * M, what: "posted" },
      { at: NOW - 8 * M, what: "planned" },
      { at: NOW - M, what: "step", step: "join" },
    ],
  }
  const sReal = say(qJoinReal, [partDone, partWait], { ask: true, live: true, now: NOW })
  checkStatus(sReal, "working_step_join_real")
  eq(sReal.now, "Joining finished work with other changes.", "working step join without n says joining")

  // Judging without q.judge: step "join" with n does not say join; without n does.
  const qJudgePart: Quest = { ...qJoinPart, state: "judging", judge: undefined }
  const sJudgePart = say(qJudgePart, [partDone, partDone2], { ask: true, live: true, now: NOW })
  checkStatus(sJudgePart, "judging_step_join_n")
  eq(sJudgePart.now, "The Angel is trying the whole quest.", "judging step join with n falls through to Angel")
  need(!/\bjoin/i.test(`${sJudgePart.now} ${sJudgePart.next} ${sJudgePart.you}`),
    `judging step join with n must not say join: ${sJudgePart.now}`)
  eq(steps(qJudgePart, [partDone, partDone2], NOW)[3]!.state, "now", "judging step join with n marks Angel step as now")

  const qJudgeReal: Quest = { ...qJoinReal, state: "judging", judge: undefined }
  const sJudgeReal = say(qJudgeReal, [partDone, partDone2], { ask: true, live: true, now: NOW })
  checkStatus(sJudgeReal, "judging_step_join_real")
  eq(sJudgeReal.now, "Joining finished work with other changes before the Angel runs.", "judging step join without n says joining before Angel")
  eq(steps(qJudgeReal, [partDone, partDone2], NOW)[2]!.state, "now", "judging step join without n marks Check step as now")

  // Whole round: parts put in, one join task, a second clash right after it, then the Angel -> exactly one unbroken stretch of joining.
  const t0 = NOW - 30 * M
  const at = (min: number) => t0 + min * M
  const qid = "q-round-join-once"
  const mkT = (n: number, title: string, over: Partial<Task> = {}): Task => ({
    id: `${qid}-${n}`,
    quest: qid,
    n,
    title,
    brief: title,
    role: "builder",
    after: [],
    state: "waiting",
    tries: 1,
    ...over,
  })
  const t1Run = { server: "north", thread: "th-r-1", link: "", model: "atelier/spark:medium", started: at(2) }
  const t2Run = { server: "south", thread: "th-r-2", link: "", model: "atelier/spark:medium", started: at(7) }
  const t3Run = { server: "north", thread: "th-r-3", link: "", model: "atelier/spark:medium", started: at(13) }
  const t3Chk = { server: "west", thread: "th-r-3c", link: "", model: "atelier/reed:low", started: at(15) }
  const t4Run = { server: "south", thread: "th-r-4", link: "", model: "atelier/spark:medium", started: at(20) }

  const roundEvents: Happened[] = [
    { at: at(0), what: "posted" },
    { at: at(1), what: "planned" },
  ]
  const roundStages: {
    label: string
    add: Happened[]
    state: QuestState
    judge?: Quest["judge"]
    tasks: Task[]
    expectJoin: boolean
  }[] = [
    {
      label: "part 1 building",
      add: [{ at: at(2), what: "begun", n: 1, server: "north", model: "atelier/spark:medium" }],
      state: "working",
      tasks: [mkT(1, "Build part 1", { state: "running", run: t1Run }), mkT(2, "Build part 2")],
      expectJoin: false,
    },
    {
      label: "part 1 put in (running checked)",
      add: [{ at: at(4), what: "step", step: "join", n: 1 }],
      state: "working",
      tasks: [mkT(1, "Build part 1", { state: "running", checked: "c0ffee1", run: { ...t1Run, ended: at(4) } }), mkT(2, "Build part 2")],
      expectJoin: false,
    },
    {
      label: "part 1 put in (no running task)",
      add: [],
      state: "working",
      tasks: [mkT(1, "Build part 1", { state: "done", run: { ...t1Run, ended: at(4) } }), mkT(2, "Build part 2")],
      expectJoin: false,
    },
    {
      label: "part 1 done",
      add: [{ at: at(5), what: "done", n: 1, server: "north" }],
      state: "working",
      tasks: [mkT(1, "Build part 1", { state: "done", run: { ...t1Run, ended: at(4) } }), mkT(2, "Build part 2")],
      expectJoin: false,
    },
    {
      label: "part 2 building",
      add: [{ at: at(7), what: "begun", n: 2, server: "south", model: "atelier/spark:medium" }],
      state: "working",
      tasks: [mkT(1, "Build part 1", { state: "done", run: { ...t1Run, ended: at(4) } }), mkT(2, "Build part 2", { state: "running", run: t2Run })],
      expectJoin: false,
    },
    {
      label: "part 2 put in (no running task)",
      add: [{ at: at(9), what: "step", step: "join", n: 2 }],
      state: "working",
      tasks: [mkT(1, "Build part 1", { state: "done", run: { ...t1Run, ended: at(4) } }), mkT(2, "Build part 2", { state: "done", run: { ...t2Run, ended: at(9) } })],
      expectJoin: false,
    },
    {
      label: "part 2 done",
      add: [{ at: at(10), what: "done", n: 2, server: "south" }],
      state: "working",
      tasks: [mkT(1, "Build part 1", { state: "done", run: { ...t1Run, ended: at(4) } }), mkT(2, "Build part 2", { state: "done", run: { ...t2Run, ended: at(9) } })],
      expectJoin: false,
    },
    {
      label: "judging join with other work",
      add: [{ at: at(11), what: "step", step: "join" }],
      state: "judging",
      tasks: [mkT(1, "Build part 1", { state: "done", run: { ...t1Run, ended: at(4) } }), mkT(2, "Build part 2", { state: "done", run: { ...t2Run, ended: at(9) } })],
      expectJoin: true,
    },
    {
      label: "first clash waiting for join task",
      add: [{ at: at(12), what: "back", n: 1, cause: "merge", from: "quest", why: "The branch no longer merges with main." }],
      state: "working",
      tasks: [
        mkT(1, "Build part 1", { state: "done", run: { ...t1Run, ended: at(4) } }),
        mkT(2, "Build part 2", { state: "done", run: { ...t2Run, ended: at(9) } }),
        mkT(3, "Bring it together with what others changed", { role: "repair", state: "waiting" }),
      ],
      expectJoin: true,
    },
    {
      label: "first join task running",
      add: [{ at: at(13), what: "begun", n: 3, server: "north", model: "atelier/spark:medium" }],
      state: "working",
      tasks: [
        mkT(1, "Build part 1", { state: "done", run: { ...t1Run, ended: at(4) } }),
        mkT(2, "Build part 2", { state: "done", run: { ...t2Run, ended: at(9) } }),
        mkT(3, "Bring it together with what others changed", { role: "repair", state: "running", run: t3Run }),
      ],
      expectJoin: true,
    },
    {
      label: "first join task checked",
      add: [{ at: at(15), what: "check", n: 3, server: "west", model: "atelier/reed:low" }],
      state: "working",
      tasks: [
        mkT(1, "Build part 1", { state: "done", run: { ...t1Run, ended: at(4) } }),
        mkT(2, "Build part 2", { state: "done", run: { ...t2Run, ended: at(9) } }),
        mkT(3, "Bring it together with what others changed", { role: "repair", state: "running", run: { ...t3Run, ended: at(15) }, check: t3Chk }),
      ],
      expectJoin: true,
    },
    {
      label: "first join task put in",
      add: [{ at: at(16), what: "step", step: "join", n: 3 }],
      state: "working",
      tasks: [
        mkT(1, "Build part 1", { state: "done", run: { ...t1Run, ended: at(4) } }),
        mkT(2, "Build part 2", { state: "done", run: { ...t2Run, ended: at(9) } }),
        mkT(3, "Bring it together with what others changed", { role: "repair", state: "running", checked: "c0ffee1", run: { ...t3Run, ended: at(15) }, check: { ...t3Chk, ended: at(16) } }),
      ],
      expectJoin: true,
    },
    {
      label: "between first join task and second clash (judging step join)",
      add: [{ at: at(17), what: "done", n: 3, server: "north" }, { at: at(18), what: "step", step: "join" }],
      state: "judging",
      tasks: [
        mkT(1, "Build part 1", { state: "done", run: { ...t1Run, ended: at(4) } }),
        mkT(2, "Build part 2", { state: "done", run: { ...t2Run, ended: at(9) } }),
        mkT(3, "Bring it together with what others changed", { role: "repair", state: "done", run: { ...t3Run, ended: at(15) }, check: { ...t3Chk, ended: at(16) } }),
      ],
      expectJoin: true,
    },
    {
      label: "second clash right after first join",
      add: [{ at: at(19), what: "back", n: 1, cause: "merge", from: "quest", why: "The branch no longer merges with main." }],
      state: "working",
      tasks: [
        mkT(1, "Build part 1", { state: "done", run: { ...t1Run, ended: at(4) } }),
        mkT(2, "Build part 2", { state: "done", run: { ...t2Run, ended: at(9) } }),
        mkT(3, "Bring it together with what others changed", { role: "repair", state: "done", run: { ...t3Run, ended: at(15) }, check: { ...t3Chk, ended: at(16) } }),
        mkT(4, "Bring it together with what others changed", { role: "repair", state: "waiting" }),
      ],
      expectJoin: true,
    },
    {
      label: "second join task running",
      add: [{ at: at(20), what: "begun", n: 4, server: "south", model: "atelier/spark:medium" }],
      state: "working",
      tasks: [
        mkT(1, "Build part 1", { state: "done", run: { ...t1Run, ended: at(4) } }),
        mkT(2, "Build part 2", { state: "done", run: { ...t2Run, ended: at(9) } }),
        mkT(3, "Bring it together with what others changed", { role: "repair", state: "done", run: { ...t3Run, ended: at(15) }, check: { ...t3Chk, ended: at(16) } }),
        mkT(4, "Bring it together with what others changed", { role: "repair", state: "running", run: t4Run }),
      ],
      expectJoin: true,
    },
    {
      label: "after second join task before shared test",
      add: [{ at: at(22), what: "done", n: 4, server: "south" }, { at: at(23), what: "step", step: "join" }],
      state: "judging",
      tasks: [
        mkT(1, "Build part 1", { state: "done", run: { ...t1Run, ended: at(4) } }),
        mkT(2, "Build part 2", { state: "done", run: { ...t2Run, ended: at(9) } }),
        mkT(3, "Bring it together with what others changed", { role: "repair", state: "done", run: { ...t3Run, ended: at(15) }, check: { ...t3Chk, ended: at(16) } }),
        mkT(4, "Bring it together with what others changed", { role: "repair", state: "done", run: { ...t4Run, ended: at(22) } }),
      ],
      expectJoin: true,
    },
    {
      label: "shared test before Angel",
      add: [{ at: at(24), what: "step", step: "test" }],
      state: "judging",
      tasks: [
        mkT(1, "Build part 1", { state: "done", run: { ...t1Run, ended: at(4) } }),
        mkT(2, "Build part 2", { state: "done", run: { ...t2Run, ended: at(9) } }),
        mkT(3, "Bring it together with what others changed", { role: "repair", state: "done", run: { ...t3Run, ended: at(15) }, check: { ...t3Chk, ended: at(16) } }),
        mkT(4, "Bring it together with what others changed", { role: "repair", state: "done", run: { ...t4Run, ended: at(22) } }),
      ],
      expectJoin: false,
    },
    {
      label: "Angel runs",
      add: [{ at: at(26), what: "judge", n: 1, server: "south", model: "atelier/quill:high" }],
      state: "judging",
      judge: { server: "south", thread: "th-r-j", link: "", model: "atelier/quill:high", started: at(26) },
      tasks: [
        mkT(1, "Build part 1", { state: "done", run: { ...t1Run, ended: at(4) } }),
        mkT(2, "Build part 2", { state: "done", run: { ...t2Run, ended: at(9) } }),
        mkT(3, "Bring it together with what others changed", { role: "repair", state: "done", run: { ...t3Run, ended: at(15) }, check: { ...t3Chk, ended: at(16) } }),
        mkT(4, "Bring it together with what others changed", { role: "repair", state: "done", run: { ...t4Run, ended: at(22) } }),
      ],
      expectJoin: false,
    },
  ]

  const joinFlags: boolean[] = []
  for (const st of roundStages) {
    roundEvents.push(...st.add)
    const qRound: Quest = {
      id: qid,
      n: 210,
      project: project.id,
      title: "Tighten card spacing on narrow phones",
      goal: "Tighten card spacing.",
      state: st.state,
      round: 1,
      at: at(0),
      ...(st.judge && { judge: st.judge }),
      events: [...roundEvents],
    }
    const s = say(qRound, st.tasks, { ask: true, live: true, now: roundEvents.at(-1)!.at })
    const b = badge(qRound)
    checkStatus(s, `round[${st.label}]`)
    checkSentence(b, `round[${st.label}].badge`)
    const combined = `${s.now} ${s.next} ${s.you} ${b}`
    need(!/\bjudge\b/i.test(combined), `round[${st.label}] must say Angel, never judge: ${combined}`)
    const isJoining = /\bjoin/i.test(combined)
    eq(isJoining, st.expectJoin, `round[${st.label}] joining flag (${s.now})`)
    joinFlags.push(isJoining)
  }
  let stretches = 0
  for (let i = 0; i < joinFlags.length; i++) if (joinFlags[i] && !joinFlags[i - 1]) stretches++
  eq(stretches, 1, `whole round must have exactly 1 unbroken stretch of joining, got ${stretches}`)
}

// Taken back: it never reads "Stopped", only the owner is offered the repair, and a joined quest stays joined.
{
  const q: Quest = { id: "q-back", n: 77, project: project.id, title: "Made up", goal: "Made up.", state: "stopped", round: 1, at: NOW, undo: { state: "taken", at: NOW } }
  eq(badge(q), "Taken back", "badge of a taken back quest")
  eq(badge(q, { guest: true }), "Taken back", "badge of a taken back quest for a guest")
  eq(badge({ ...q, undo: undefined }), "Stopped", "badge of a stopped quest")
  const owner = say(q, [], { live: true, now: NOW })
  checkStatus(owner, "taken back")
  eq(owner.now, "This quest was taken back. It is not live any more.", "taken back now")
  eq(owner.next, "Nothing more runs until you have it repaired.", "taken back next")
  eq(owner.you, "Open the quest to have it repaired.", "taken back you")
  eq(owner.needs, false, "a taken back quest does not wait for the owner")
  const guest = say(q, [], { guest: true, now: NOW })
  const member = say({ ...q, may: ["say"] }, [], { now: NOW })
  const archived = say(q, [], { archived: true, now: NOW })
  for (const [who, s] of [["guest", guest], ["member", member], ["archived", archived]] as const) {
    checkStatus(s, `taken back ${who}`)
    eq(s.now, owner.now, `taken back ${who} now`)
    need(!s.you.startsWith("Open the quest"), `taken back ${who} is not sent to repair it`)
  }
  const part: Task = { id: "t-back", quest: q.id, n: 1, title: "Made up", brief: "", done_means: "", after: [], state: "done", tries: 0 } as Task
  eq(taskSay(part, q, [part]).word, "Taken back", "a part of a taken back quest")
  need(say({ ...q, undo: undefined, joined: 3 }, [], { now: NOW }).now.startsWith("Joined with quest 3"), "a joined quest stays joined")
}

// 10. Fast lane for small quests and `large` fallback:
//     - small quest never names a Leader or a plan in any state (owner, guest, archived, waits, pauses, stuck, wants, behind)
//     - exact sentences for small posted/working/judging and `large` planning (while keeping waits, repairs and joins)
//     - steps() returns exactly Build, Angel, Live for a small quest in every state (including stuck, stopped, paused)
//     - usual() ignores small quests
{
  const NO_LEADER_OR_PLAN = /\bleader\b|\bplan(?:s|ned|ning)?\b/i
  const checkNoLeaderOrPlan = (s: Status, label: string) => {
    checkStatus(s, label)
    for (const [k, v] of [["now", s.now], ["next", s.next], ["you", s.you], ["act", s.act?.label ?? ""]] as const) {
      need(!NO_LEADER_OR_PLAN.test(v), `${label}.${k} must never name a Leader or plan for a small quest: "${v}"`)
    }
  }

  const baseSmall: Quest = {
    id: "q-small-1",
    n: 50,
    project: project.id,
    title: "Fix typo in header",
    goal: "Change 'teh' to 'the' in header.",
    small: true,
    wished: NOW - 8 * 60_000,
    state: "working",
    round: 1,
    at: NOW - 7 * 60_000,
    events: [{ at: NOW - 7 * 60_000, what: "posted" }],
  }
  const smallTask: Task = {
    id: "q-small-1-1",
    quest: baseSmall.id,
    n: 1,
    title: "Fix typo in header",
    brief: "Change 'teh' to 'the'.",
    role: "builder",
    after: [],
    state: "running",
    tries: 1,
    run: { server: "north", thread: "th-s1", link: "", model: "atelier/spark:medium", started: NOW - 5 * 60_000 },
  }

  // Exact sentences for small posted, working, and judging (owner & guest).
  for (const guest of [false, true]) {
    const mode = guest ? "guest" : "owner"
    const sPosted = say({ ...baseSmall, state: "posted" }, [], { guest, live: true, now: NOW })
    eq(sPosted.now, "A builder is making this small change.", `small posted (${mode}) now`)
    eq(sPosted.next, "Then the Angel looks at it once.", `small posted (${mode}) next`)

    const sWorking = say(baseSmall, [smallTask], { guest, live: true, now: NOW })
    eq(sWorking.now, "A builder is making this small change.", `small working (${mode}) now`)
    eq(sWorking.next, "Then the Angel looks at it once.", `small working (${mode}) next`)

    const sJudging = say({ ...baseSmall, state: "judging" }, [{ ...smallTask, state: "done" }], { guest, live: true, now: NOW })
    eq(sJudging.now, "The Angel is looking at this small change.", `small judging (${mode}) now`)
  }

  // Small working keeps existing waits, repairs and joins without naming a Leader or a plan.
  {
    const sWaitRoom = say(
      { ...baseSmall, state: "working", events: [{ at: NOW - 5 * 60_000, what: "posted" }, { at: NOW - 2 * 60_000, what: "waits", cause: "room" }] },
      [{ ...smallTask, state: "waiting", run: undefined }],
      { now: NOW },
    )
    need(sWaitRoom.now.toLowerCase().includes("server"), `small wait room now: ${sWaitRoom.now}`)
    eq(sWaitRoom.next, "Then the Angel looks at it once.", "small wait room next")
    eq(sWaitRoom.group, "wait", "small wait room group")
    checkNoLeaderOrPlan(sWaitRoom, "small_wait_room")

    const sJoinStep = say(
      { ...baseSmall, state: "working", events: [{ at: NOW - 5 * 60_000, what: "posted" }, { at: NOW - 60_000, what: "step", step: "join" }] },
      [{ ...smallTask, state: "done" }],
      { now: NOW },
    )
    eq(sJoinStep.now, "Joining finished work with other changes.", "small join step keeps join sentence")
    eq(sJoinStep.next, "Then the Angel looks at it once.", "small join step next")
    checkNoLeaderOrPlan(sJoinStep, "small_join_step")

    const repairTask: Task = { ...smallTask, id: "q-small-1-2", n: 2, role: "repair", title: "Repair what the Angel found" }
    const sRepair = say(baseSmall, [{ ...smallTask, state: "done" }, repairTask], { now: NOW })
    eq(sRepair.now, "Repairing what the Angel found.", "small repair keeps repair sentence")
    eq(sRepair.next, "Then the Angel looks at it once.", "small repair next")
    checkNoLeaderOrPlan(sRepair, "small_repair")

    const joinRepair: Task = { ...repairTask, title: "Bring it together with what others changed" }
    const sJoinRepair = say(baseSmall, [{ ...smallTask, state: "done" }, joinRepair], { now: NOW })
    eq(sJoinRepair.now, "Joining this quest with other changes in the project.", "small join repair keeps join sentence")
    eq(sJoinRepair.next, "Then the Angel looks at it once.", "small join repair next")
    checkNoLeaderOrPlan(sJoinRepair, "small_join_repair")

    // Small posted with every wait cause never mentions planning or a Leader.
    const waitCauses: readonly WaitCause[] = ["room", "limit", "git", "quest", "owner"]
    for (const wc of waitCauses) {
      const qPostedWait: Quest = {
        ...baseSmall,
        state: "posted",
        ...(wc === "quest" && { behind: [14] }),
        events: [{ at: NOW - 5 * 60_000, what: "posted" }, { at: NOW - 60_000, what: "waits", cause: wc }],
      }
      const sw = say(qPostedWait, [], { title: titleOf, now: NOW })
      checkNoLeaderOrPlan(sw, `small_posted_wait_${wc}`)
      eq(sw.next, "Then the Angel looks at it once.", `small posted wait ${wc} next`)
    }
  }

  // After `large`, while planning: owner & guest get exact sentence, while waits stay as they are.
  {
    const qLargePlan: Quest = {
      ...byKey.planning!,
      id: "q-after-large",
      small: undefined,
      large: { why: "Touches authentication.", branch: "ichor/q50-1", at: NOW - 3 * 60_000 },
      events: [
        { at: NOW - 10 * 60_000, what: "posted" },
        { at: NOW - 3 * 60_000, what: "large", why: "Touches authentication." },
        { at: NOW - 2 * 60_000, what: "leader", server: "north", model: "atelier/quill:high" },
      ],
    }
    const sLargeOwner = say(qLargePlan, [], { now: NOW })
    const sLargeGuest = say(qLargePlan, [], { guest: true, now: NOW })
    eq(sLargeOwner.now, "This was not small after all, so a Leader is planning it.", "large planning owner now")
    eq(sLargeGuest.now, "This was not small after all, so a Leader is planning it.", "large planning guest now")
    eq(sLargeOwner.group, "run", "large planning owner group")
    checkStatus(sLargeOwner, "large_planning_owner")
    checkStatus(sLargeGuest, "large_planning_guest")

    // Waits while planning after `large` stay identical to normal planning waits.
    const qLargeWait: Quest = {
      ...qLargePlan,
      events: [...qLargePlan.events!, { at: NOW - 60_000, what: "waits", cause: "room" }],
    }
    const qNormalWait: Quest = { ...qLargeWait, large: undefined }
    eq(say(qLargeWait, [], { now: NOW }).now, say(qNormalWait, [], { now: NOW }).now, "large planning room wait unchanged")

    const qLargeBehind: Quest = { ...qLargePlan, behind: [14] }
    const qNormalBehind: Quest = { ...qLargeBehind, large: undefined }
    eq(say(qLargeBehind, [], { title: titleOf, now: NOW }).now, say(qNormalBehind, [], { title: titleOf, now: NOW }).now, "large planning behind wait unchanged")
  }

  // Every single QuestState for a small quest: never names a Leader or plan, and steps() is always Build, Angel, Live.
  for (const st of ALL_STATES) {
    const qSt: Quest = {
      ...baseSmall,
      state: st,
      ...(st === "paused" && { before: "posted" as QuestState }),
      ...(st === "delivered" || st === "stopped" ? { ended: NOW } : {}),
    }
    const qTs = st === "posted" || st === "planning" ? [] : [smallTask]
    for (const opts of [
      { ask: true, live: true, title: titleOf, now: NOW },
      { ask: false, live: false, title: titleOf, now: NOW },
      { archived: true, title: titleOf, now: NOW },
      { guest: true, ask: true, live: true, title: titleOf, now: NOW },
      { guest: true, archived: true, title: titleOf, now: NOW },
    ]) {
      checkNoLeaderOrPlan(say(qSt, qTs, opts), `small[${st}]`)
    }
    need(!NO_LEADER_OR_PLAN.test(badge(qSt)), `small[${st}] badge must not name Leader or plan: ${badge(qSt)}`)
    need(!NO_LEADER_OR_PLAN.test(badge(qSt, { guest: true })), `small[${st}] guest badge must not name Leader or plan`)

    const stepList = steps(qSt, qTs, NOW)
    eq(stepList.map(s => s.step).join(","), "build,judge,live", `small[${st}] steps ids`)
    eq(stepList.map(s => s.label).join(","), "Build,Angel,Live", `small[${st}] steps labels`)
  }

  // Also check every paused q.before state and every stuck cause (including "plans") on a small quest.
  for (const before of ALL_STATES) {
    const qP: Quest = { ...baseSmall, state: "paused", before }
    checkNoLeaderOrPlan(say(qP, [smallTask], { now: NOW }), `small_paused_${before}`)
    const ps = steps(qP, [smallTask], NOW)
    eq(ps.map(s => s.label).join(","), "Build,Angel,Live", `small paused(${before}) steps`)
  }
  const stuckCausesSmall: readonly StuckCause[] = ["plans", "rounds", "merge", "send", "live", "answer", "error"]
  for (const cause of stuckCausesSmall) {
    const qS: Quest = {
      ...baseSmall,
      state: "stuck",
      events: [{ at: NOW - 5 * 60_000, what: "posted" }, { at: NOW - 60_000, what: "stuck", cause }],
    }
    checkNoLeaderOrPlan(say(qS, [], { now: NOW }), `small_stuck_${cause}`)
    const ss = steps(qS, [], NOW)
    eq(ss.map(s => s.label).join(","), "Build,Angel,Live", `small stuck(${cause}) steps`)
    need(ss.some(s => s.state === "stuck"), `small stuck(${cause}) must mark a visible step as stuck`)
  }
  eq(steps({ ...baseSmall, state: "posted" }, [], NOW)[0]!.state, "now", "small posted marks Build as now")
  eq(steps({ ...baseSmall, state: "working" }, [smallTask], NOW)[0]!.state, "now", "small working marks Build as now")
  eq(steps({ ...baseSmall, state: "judging" }, [{ ...smallTask, state: "done" }], NOW)[1]!.state, "now", "small judging marks Angel as now")
  eq(steps({ ...baseSmall, state: "going" }, [{ ...smallTask, state: "done" }], NOW)[2]!.state, "now", "small going marks Live as now")
  eq(steps({ ...baseSmall, state: "delivered", ended: NOW }, [{ ...smallTask, state: "done" }], NOW).every(s => s.state === "done"), true, "small delivered marks all 3 steps done")

  // usual() ignores small quests completely.
  {
    const M = 60_000
    const T0 = Date.parse("2026-07-01T00:00:00Z")
    const mkNormal = (idx: number, buildMin: number): Quest => {
      const t0 = T0 + idx * 300 * M
      return {
        id: `un-${idx}`,
        n: idx,
        project: "p-usual-small",
        title: `Normal ${idx}`,
        goal: "g",
        state: "delivered",
        round: 1,
        at: t0,
        ended: t0 + (5 + buildMin + 6 + 3) * M,
        events: [
          { at: t0, what: "posted" },
          { at: t0, what: "leader", server: "north", model: "m" },
          { at: t0 + 5 * M, what: "planned" },
          { at: t0 + 5 * M, what: "begun", n: 1, server: "north", model: "m" },
          { at: t0 + (5 + buildMin) * M, what: "done", n: 1, server: "north" },
          { at: t0 + (5 + buildMin) * M, what: "judge", n: 1, server: "south", model: "m" },
          { at: t0 + (5 + buildMin + 6) * M, what: "passed", n: 1, server: "south", model: "m" },
          { at: t0 + (5 + buildMin + 6) * M, what: "pushing" },
          { at: t0 + (5 + buildMin + 6 + 3) * M, what: "delivered" },
        ],
      }
    }
    const mkSmallDelivered = (idx: number): Quest => {
      const t0 = T0 + (50 + idx) * 300 * M
      return {
        id: `us-${idx}`,
        n: 50 + idx,
        project: "p-usual-small",
        title: `Small ${idx}`,
        goal: "g",
        small: true,
        wished: t0 - M,
        state: "delivered",
        round: 1,
        at: t0,
        ended: t0 + 3 * M,
        events: [
          { at: t0, what: "posted" },
          { at: t0, what: "begun", n: 1, server: "north", model: "m" },
          { at: t0 + 1 * M, what: "done", n: 1, server: "north" },
          { at: t0 + 1 * M, what: "judge", n: 1, server: "south", model: "m" },
          { at: t0 + 2 * M, what: "passed", n: 1, server: "south", model: "m" },
          { at: t0 + 2 * M, what: "pushing" },
          { at: t0 + 3 * M, what: "delivered" },
        ],
      }
    }

    const normals = [10, 20, 30, 40, 50].map((b, i) => mkNormal(i + 1, b))
    const smalls = Array.from({ length: 10 }, (_, i) => mkSmallDelivered(i + 1))

    // 4 normal + 10 small -> usual() must stay silent!
    eq(Object.keys(usual([...normals.slice(0, 4), ...smalls], [], "p-usual-small")).length, 0, "usual() must stay silent with 4 normal + 10 small quests")

    // 5 normal + 10 small -> usual() reflects ONLY the 5 normal quests!
    const uMixed = usual([...normals, ...smalls], [], "p-usual-small")
    const normal = usual(normals, [], "p-usual-small")
    eq(uMixed.forecast?.count, 5, "Only normal quests count toward the forecast")
    eq(JSON.stringify(uMixed.forecast?.model), JSON.stringify(normal.forecast?.model), "Small quests leave all normal timing samples unchanged")
  }
}

// 11. Member view (q.may set) across every QuestState, both normal and small.
{
  const NO_LEADER_OR_PLAN = /\bleader\b|\bplan(?:s|ned|ning)?\b/i
  const baseNormal: Quest = {
    id: "q-member-normal",
    n: 51,
    project: project.id,
    title: "Member normal quest",
    goal: "Verify say() for a member in every state.",
    state: "working",
    round: 1,
    at: NOW - 10 * 60_000,
    events: [{ at: NOW - 10 * 60_000, what: "posted" }],
  }
  const baseSmall: Quest = {
    ...baseNormal,
    id: "q-member-small",
    n: 52,
    title: "Fix typo in button label",
    goal: "Change 'Svae' to 'Save'.",
    small: true,
    wished: NOW - 11 * 60_000,
  }
  const sampleTask = (q: Quest): Task => ({
    id: `${q.id}-1`,
    quest: q.id,
    n: 1,
    title: q.title,
    brief: q.goal,
    role: "builder",
    after: [],
    state: q.state === "working" ? "running" : "done",
    tries: 1,
  })
  const bases: readonly [string, Quest][] = [["normal", baseNormal], ["small", baseSmall]]

  for (const [kind, base] of bases) {
    for (const st of ALL_STATES) {
      const qBase: Quest = {
        ...base,
        state: st,
        ...(st === "paused" && { before: "working" as QuestState }),
        ...(st === "delivered" || st === "stopped" ? { ended: NOW } : {}),
      }
      const qTasks = st === "posted" || st === "planning" ? [] : [sampleTask(qBase)]
      const mayCases: readonly [string, ActionWhat[]][] = [
        ["other", moves({ by: "owner", state: st }, "member")],
        ["own", moves({ by: "member", state: st }, "member")],
        ["none", []],
      ]
      for (const [who, may] of mayCases) {
        const qMember: Quest = { ...qBase, by: who === "own" ? "member" : "owner", may }
        for (const opts of [
          { ask: true, live: true, title: titleOf, now: NOW },
          { ask: false, live: false, title: titleOf, now: NOW },
        ]) {
          const label = `member[${kind},${st},${who},${opts.live ? "live" : "no-live"}]`
          const s = say(qMember, qTasks, opts)
          checkStatus(s, label)
          eq(s.needs, needsYou(qMember), `${label} needs matches needsYou`)
          if (s.act) need(may.includes(s.act.what), `${label} offered disallowed act ${s.act.what}`)
          if (qMember.small) {
            for (const [k, v] of [["now", s.now], ["next", s.next], ["you", s.you], ["act", s.act?.label ?? ""]] as const) {
              need(!NO_LEADER_OR_PLAN.test(v), `${label}.${k} must never name a Leader or plan: "${v}"`)
            }
          }
        }
      }
    }
  }

  // Exact regression check: push? for a member (no "push" in q.may) passes (q, opts) to guestHandlers["push?"],
  // and asking for a small quest without "go" uses the small guest wording.
  const pushLive = say({ ...baseNormal, state: "push?", may: moves({ by: "owner", state: "push?" }, "member") }, [], { live: true, now: NOW })
  eq(pushLive.now, "The work passed the Angel and is ready.", "member push? live now")
  eq(pushLive.next, "It goes live once the owner approves.", "member push? live next")
  eq(pushLive.group, "wait", "member push? live group")
  eq(pushLive.needs, false, "member push? live needs")
  eq(pushLive.act, undefined, "member push? live act")

  const pushNoLive = say({ ...baseSmall, state: "push?", may: moves({ by: "member", state: "push?" }, "member") }, [], { live: false, now: NOW })
  eq(pushNoLive.now, "The work passed the Angel and is ready.", "member small push? no-live now")
  eq(pushNoLive.next, "It is added to the project once the owner approves.", "member small push? no-live next")
  eq(pushNoLive.group, "wait", "member small push? no-live group")
  eq(pushNoLive.needs, false, "member small push? no-live needs")
  eq(pushNoLive.act, undefined, "member small push? no-live act")

  const smallAskingOther = say({ ...baseSmall, state: "asking", may: moves({ by: "owner", state: "asking" }, "member") }, [], { live: true, now: NOW })
  eq(smallAskingOther.now, "This small change is waiting for approval.", "member small asking without go uses small guest wording")
  eq(smallAskingOther.group, "wait", "member small asking without go group")
  eq(smallAskingOther.needs, false, "member small asking without go needs")
  eq(smallAskingOther.act, undefined, "member small asking without go act")

  // Owner wait on judging/pushing for a member also calls guestHandlers[q.state](q, opts) without throwing.
  for (const st of ["judging", "pushing"] as const) {
    for (const base of [baseNormal, baseSmall]) {
      const qWait: Quest = {
        ...base,
        state: st,
        may: moves({ by: "owner", state: st }, "member"),
        events: [
          { at: NOW - 10 * 60_000, what: "posted" },
          { at: NOW - 2 * 60_000, what: "waits", cause: "owner", why: "No model is chosen." },
        ],
      }
      const s = say(qWait, [], { ask: true, live: true, now: NOW })
      checkStatus(s, `member_owner_wait_${base.small ? "small" : "normal"}_${st}`)
      eq(s.now, "It waits for the owner.", `member owner wait ${st} now`)
      eq(s.group, "wait", `member owner wait ${st} group`)
      eq(s.needs, false, `member owner wait ${st} needs`)
      eq(s.act, undefined, `member owner wait ${st} act`)
    }
  }
}

console.log("All status checks passed (made-up.ts, all 12 states, waits, pauses, stuck, guests, members, again, taskSay, steps, usual, eventReason, small/large).")
