/**
 * Owner-facing quest status handlers per quest state.
 */
import { isTechnicalHold, REPAIR_READ, REPAIR_RETIREMENT, technicalHoldLine } from "../recovery-hold.ts"
import { confirmedDelivery } from "../live-proof.ts"
import { releaseMove } from "../notice.ts"
import { inferCause } from "../history.ts"
import type { Quest, QuestState, Task } from "../types.ts"
import { stuckNow } from "./reasons.ts"
import {
  ANSWER_HINT,
  clip,
  FIRST_ACT,
  FIRST_PLACE,
  inferStuckCause,
  JOINING_BEFORE_ANGEL,
  LARGE_PLANNING,
  lastEvent,
  lookingLine,
  MAX_SENTENCE,
  openWait,
  plainRoom,
  SMALL_JUDGING,
  SMALL_NEXT,
  SMALL_NOW,
  type SayOpts,
  type Status,
} from "./shared.ts"
import {
  behindSentence,
  behindYou,
  genericWait,
  movedUpPlaceSentence,
  nextAfterJudge,
  pausedBeforeNow,
  pausedBeforeSmall,
  roomWaitNow,
  smallPostedWait,
  waitByCause,
  waitingFor,
} from "./waits.ts"

function isJoinRepair(q: Quest, repairs: Task[]): boolean {
  if (repairs.some(t => /bring it together|what others changed|join/i.test(t.title))) return true
  const events = q.events ?? []
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!
    if (e.what === "back") return inferCause(e) === "merge"
    if (e.what === "planned" || e.what === "posted" || e.what === "large") break
  }
  return false
}

type OwnerFn = (q: Quest, qTasks: Task[], opts: SayOpts) => Status

export const ownerHandlers: Record<QuestState, OwnerFn> = {
  posted: (q, _qTasks, _opts) => {
    const w = openWait(q)
    if (q.small) {
      if (w.open) {
        const now = (w.cause === "quest" ? behindSentence(q.behind, q.behindStuck) : undefined)
          ?? (w.cause ? smallPostedWait[w.cause] : "Waiting before building can begin.")
        return {
          now,
          next: SMALL_NEXT,
          you: "You have nothing to do.",
          needs: false,
          group: "wait",
        }
      }
      return {
        now: SMALL_NOW,
        next: SMALL_NEXT,
        you: "You have nothing to do.",
        needs: false,
        group: "run",
      }
    }
    const now = w.open
      ? (w.cause === "quest"
          ? waitingFor(q)
          : w.cause === "room"
            ? (q.first ? FIRST_PLACE : q.firstFor !== undefined ? movedUpPlaceSentence(q.firstFor) : roomWaitNow(q, "posted"))
            : undefined)
        ?? (w.cause ? waitByCause[w.cause].posted : genericWait.posted)
      : (q.first ? FIRST_PLACE : q.firstFor !== undefined ? movedUpPlaceSentence(q.firstFor) : "Waiting for a Leader to pick up this quest.")
    return {
      now,
      next: "Next, a Leader will plan the work.",
      you: "You have nothing to do.",
      needs: false,
      group: "wait",
    }
  },

  planning: (q, _qTasks, opts) => {
    if (q.small && (q.anyway || !q.behind?.length)) {
      const w = openWait(q)
      if (w.open) {
        const now = (w.cause === "quest" ? behindSentence(q.behind, q.behindStuck) : undefined)
          ?? (w.cause ? smallPostedWait[w.cause] : "Waiting before building can begin.")
        return {
          now,
          next: SMALL_NEXT,
          you: "You have nothing to do.",
          needs: false,
          group: "wait",
        }
      }
      return {
        now: SMALL_NOW,
        next: SMALL_NEXT,
        you: "You have nothing to do.",
        needs: false,
        group: "run",
      }
    }
    if (!q.anyway && q.behind?.length) {
      const hasStopped = (q.behindStopped ?? []).some(n => q.behind!.includes(n))
      const now = waitingFor(q) ?? "Waiting for another quest before planning."
      return {
        now,
        next: q.small ? SMALL_NEXT : "Then a Leader will plan the work.",
        you: behindYou(q, opts),
        needs: hasStopped,
        group: hasStopped ? "you" : "wait",
        ...(!q.first && { act: FIRST_ACT }),
      }
    }
    const w = openWait(q)
    if (w.open) {
      const waitingRoom = w.cause === "room" && !(q.leader && !q.leader.ended)
      const now = (w.cause === "quest"
          ? waitingFor(q)
          : waitingRoom
            ? (q.first ? FIRST_PLACE : q.firstFor !== undefined ? movedUpPlaceSentence(q.firstFor) : roomWaitNow(q, "planning"))
            : undefined)
        ?? (w.cause ? waitByCause[w.cause].planning : genericWait.planning)
      return {
        now,
        next: "Then the plan is reviewed or building begins.",
        you: "You have nothing to do.",
        needs: false,
        group: "wait",
        ...(waitingRoom && !q.first && { act: FIRST_ACT }),
      }
    }
    return {
      now: q.large ? LARGE_PLANNING : "A Leader is writing the plan.",
      next: "Then the plan is reviewed or building begins.",
      you: "You have nothing to do.",
      needs: false,
      group: "run",
    }
  },

  asking: q => q.small
    ? {
        now: "This small change is ready for your approval.",
        next: "Once you press Go, the builder starts.",
        you: "Press Go to start.",
        needs: true,
        group: "you",
        act: { what: "go", label: "Go" },
      }
    : {
        now: "The plan is ready for your review.",
        next: "Once you press Go, the team starts building.",
        you: "Read the plan and press Go.",
        needs: true,
        group: "you",
        act: { what: "go", label: "Go" },
      },

  working: (q, qTasks, opts) => {
    const next = q.small ? SMALL_NEXT : "Then the Angel tries the whole."
    if (q.behind?.length) {
      const hasStopped = (q.behindStopped ?? []).some(n => q.behind!.includes(n))
      const now = waitingFor(q) ?? "Waiting for another quest to finish first."
      return {
        now,
        next: q.small ? SMALL_NEXT : "Then the team starts building.",
        you: behindYou(q, opts),
        needs: hasStopped,
        group: hasStopped ? "you" : "wait",
        ...(!q.first && { act: FIRST_ACT }),
      }
    }

    const total = qTasks.length
    const done = qTasks.filter(t => t.state === "done").length
    const running = qTasks.filter(t => t.state === "running")
    const checking = running.filter(t => t.check && !t.check.ended)
    const building = running.filter(t => !(t.check && !t.check.ended))
    const activeRepairs = running.filter(t => t.role === "repair")
    const pendingRepairs = qTasks.filter(t => t.role === "repair" && t.state !== "done")

    if (q.wait?.key.startsWith("rent:")) {
      return { now: roomWaitNow(q, "working"), next, you: "You have nothing to do.", needs: false, group: "wait" }
    }

    if (!running.length) {
      const w = openWait(q)
      if (w.open) {
        const unbegun = done === 0 && !qTasks.some(t => t.tries > 0 || !!t.run)
        const now = (w.cause === "git" && isTechnicalHold(q.why) ? technicalHoldLine(q.why) : undefined)
          ?? (w.cause === "git" && (q.why === REPAIR_READ || q.why === REPAIR_RETIREMENT) ? q.why : undefined)
          ?? (w.cause === "quest"
            ? waitingFor(q)
            : w.cause === "room" && unbegun
              ? (q.first ? FIRST_PLACE : q.firstFor !== undefined ? movedUpPlaceSentence(q.firstFor) : roomWaitNow(q, "working"))
              : undefined)
          ?? (w.cause === "room" && plainRoom(q.why) ? q.why : undefined)
          ?? (w.cause ? waitByCause[w.cause].working : genericWait.working)
        return {
          now,
          next,
          you: "You have nothing to do.",
          needs: false,
          group: "wait",
          ...(w.cause === "room" && !q.first && { act: FIRST_ACT }),
        }
      }
      const last = lastEvent(q)
      if (last?.what === "step" && last.step === "join" && last.n === undefined) {
        return { now: "Joining finished work with other changes.", next, you: "You have nothing to do.", needs: false, group: "run" }
      }
      if (pendingRepairs.length) {
        const now = isJoinRepair(q, pendingRepairs)
          ? "Preparing to join this quest with other changes."
          : "Preparing repairs for what the Angel found."
        return { now, next, you: "You have nothing to do.", needs: false, group: "run" }
      }
      if (q.small) {
        return { now: SMALL_NOW, next, you: "You have nothing to do.", needs: false, group: "run" }
      }
      if (!total) {
        return { now: "Preparing the tasks for this quest.", next, you: "You have nothing to do.", needs: false, group: "run" }
      }
      const now = done === total
        ? (isJoinRepair(q, [])
            ? JOINING_BEFORE_ANGEL
            : `All ${total} ${total === 1 ? "task is" : "tasks are"} done, preparing for the Angel.`)
        : `${done} of ${total} tasks are done, preparing the next.`
      return { now, next, you: "You have nothing to do.", needs: false, group: "run" }
    }

    // Active repair or join tasks (when all currently running tasks are repair tasks).
    if (activeRepairs.length === running.length) {
      const joining = isJoinRepair(q, activeRepairs)
      const onlyChecks = checking.length === running.length
      const now = joining
        ? (onlyChecks ? "Checking the joined changes." : "Joining this quest with other changes in the project.")
        : (onlyChecks
            ? "Checking the repairs made after the Angel."
            : activeRepairs.length === 1
              ? "Repairing what the Angel found."
              : `Repairing what the Angel found (${activeRepairs.length} tasks at work).`)
      return { now, next, you: "You have nothing to do.", needs: false, group: "run" }
    }

    if (q.small) {
      return { now: SMALL_NOW, next, you: "You have nothing to do.", needs: false, group: "run" }
    }

    // Only helper checks running.
    if (checking.length === running.length) {
      const now = total === 1 && done === 0
        ? "1 task is being checked."
        : total > 0
          ? `${done} of ${total} tasks are done, ${checking.length === 1 ? "1 is" : `${checking.length} are`} being checked.`
          : "Checking the finished task work."
      return { now, next, you: "You have nothing to do.", needs: false, group: "run" }
    }

    // Normal building (possibly alongside checks).
    const now = total === 1 && done === 0 && checking.length === 0
      ? "1 task is being built."
      : checking.length > 0
        ? `${done} of ${total} tasks are done, ${building.length} being built, ${checking.length} checked.`
        : `${done} of ${total} tasks are done, ${building.length === 1 ? "1 is" : `${building.length} are`} being built.`
    return { now, next, you: "You have nothing to do.", needs: false, group: "run" }
  },

  judging: (q, _qTasks, opts) => {
    const next = nextAfterJudge(opts, false)
    const w = openWait(q)
    const short = !!q.short
    if (w.open) {
      const kind = short ? "short" : "judging"
      const now = w.cause === "room" ? roomWaitNow(q, kind) : plainRoom(q.why) ? q.why : w.cause ? waitByCause[w.cause][kind] : genericWait[kind]
      return { now, next, you: "You have nothing to do.", needs: false, group: "wait" }
    }
    if (!q.judge && lastEvent(q)?.what === "step" && lastEvent(q)?.step === "test") {
      return {
        now: "All parts are together and are being compiled and tested once.",
        next: "Then the Angel tries the whole.",
        you: "You have nothing to do.",
        needs: false,
        group: "run",
      }
    }
    if (short) {
      return {
        now: "Other work landed meanwhile, so a short check is running.",
        next,
        you: "You have nothing to do.",
        needs: false,
        group: "run",
      }
    }
    const last = lastEvent(q)
    if (!q.judge && last?.what === "step" && last.step === "join" && last.n === undefined) {
      return {
        now: JOINING_BEFORE_ANGEL,
        next,
        you: "You have nothing to do.",
        needs: false,
        group: "run",
      }
    }
    const now = q.small
      ? SMALL_JUDGING
      : q.round > 1
        ? `The Angel is trying the whole quest (round ${q.round}).`
        : "The Angel is trying the whole quest."
    return { now, next, you: "You have nothing to do.", needs: false, group: "run" }
  },

  "push?": (_q, _qTasks, opts) => {
    const label = releaseMove(!!opts.live).say
    return {
      now: "The Angel passed this quest and it is ready.",
      next: opts.live ? "Once you approve, it will be added and go live." : "Ichor will save the reviewed changes to the repository.",
      you: `Check the proof and press ${label}.`,
      needs: true,
      group: "you",
      act: { what: "push", label },
    }
  },

  pushing: (q, _qTasks, opts) => {
    const next = opts.live ? "Then it waits for the live site to update." : "It will be marked delivered once added."
    const w = openWait(q)
    if (w.open) {
      const now = w.cause === "room" ? roomWaitNow(q, "pushing") : plainRoom(q.why) ? q.why : w.cause ? waitByCause[w.cause].pushing : genericWait.pushing
      return { now, next, you: "You have nothing to do.", needs: false, group: "wait" }
    }
    const last = lastEvent(q)
    if (last?.what === "step" && last.step === "test") {
      return { now: "Tested one last time, exactly as it goes live.", next, you: "You have nothing to do.", needs: false, group: "run" }
    }
    return {
      now: "Updating the repository.",
      next,
      you: "You have nothing to do.",
      needs: false,
      group: "run",
    }
  },

  going: () => ({
    now: "The work is added and the live site is updating.",
    next: "It will be marked delivered once the update is live.",
    you: "You have nothing to do.",
    needs: false,
    group: "run",
  }),

  delivered: (q, _qTasks, opts) => ({
    now: confirmedDelivery(q, opts.live) ? "This quest is live." : "The changes are in the repository.",
    next: "Nothing more to do.",
    you: "You have nothing to do.",
    needs: false,
    group: "done",
  }),

  stopped: () => ({
    now: "This quest was stopped.",
    next: "Nothing more will run unless you start it again.",
    you: "You have nothing to do.",
    needs: false,
    group: "done",
  }),

  stuck: (q, _qTasks, opts) => {
    if (q.help?.state === "looking") {
      return {
        now: lookingLine(q.help),
        next: "The God will repair it or ask you.",
        you: "You have nothing to do.",
        needs: false,
        group: "run",
      }
    }
    if (q.help?.state === "waiting") {
      const nowText = q.help.after !== undefined
        ? `Waits for quest ${q.help.after}, then goes on by itself.`
        : q.help.until !== undefined
          ? (() => {
              const mins = Math.max(1, Math.ceil((q.help.until - (opts.now ?? Date.now())) / 60_000))
              return `Waits ${mins} ${mins === 1 ? "minute" : "minutes"}, then goes on by itself.`
            })()
          : "Waits a moment, then goes on by itself."
      return {
        now: clip(nowText, MAX_SENTENCE),
        next: "Then it goes on by itself.",
        you: "You have nothing to do.",
        needs: false,
        group: "wait",
      }
    }
    const stuckCause = inferStuckCause(q)
    const stuckText = q.small && stuckCause === "plans" ? stuckNow.error : stuckNow[stuckCause]
    if (!q.may && q.help?.state === "asked") {
      return {
        now: clip(q.help.question || stuckText, MAX_SENTENCE),
        next: "It waits for your answer before going on.",
        you: ANSWER_HINT,
        needs: true,
        group: "you",
      }
    }
    if (q.broke) {
      return {
        now: clip(`It is live, but the page is broken since: ${q.broke.saw[0] ?? ""}`, MAX_SENTENCE),
        next: "Taken back, the version before runs again and this quest repairs it.",
        you: "Press Take it back, or Try again to look at the page once more.",
        needs: true,
        group: "you",
        act: { what: "back", label: "Take it back" },
      }
    }
    return {
      now: stuckText,
      next: "It stays halted until you try again or stop it.",
      you: "Open the quest to see what failed, then press Try again.",
      needs: true,
      group: "you",
      act: { what: "again", label: "Try again" },
    }
  },

  paused: q => ({
    now: q.before
      ? (q.small ? (pausedBeforeSmall[q.before] ?? pausedBeforeNow[q.before]) : pausedBeforeNow[q.before])
      : "This quest is paused.",
    next: "When you resume, it continues from where it paused.",
    you: "Press Resume when you want it to continue.",
    needs: false,
    group: "wait",
    act: { what: "resume", label: "Resume" },
  }),
}
