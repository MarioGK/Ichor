/**
 * Plain-language retry, stuck, task, and timeline event reasons.
 */
import { isTechnicalHold, recoveryTaskNumber, technicalHoldLine } from "../recovery-hold.ts"
import { inferCause, type Cause } from "../history.ts"
import type { Happened, MergeFrom, Quest, Role, StuckCause, Task, WaitCause } from "../types.ts"
import {
  clip,
  firstSentence,
  inferStuckCause,
  isWaitCause,
  joinList,
  MAX_SENTENCE,
  oneLine,
  openWait,
  plainRoom,
  shownQuestions,
  type AgainInput,
  type AgainWho,
  type TaskSay,
} from "./shared.ts"

const mergeReasons: Record<MergeFrom | "any", string> = {
  task: "Another task in this quest changed the same file, so it is being joined again.",
  quest: "Another quest changed the same file, so it is being joined again.",
  other: "The project changed meanwhile, so this work is being joined again.",
  clean: "Other work was added meanwhile, so a short check runs.",
  any: "The same file changed meanwhile, so this work is being joined again.",
}

const stuckMergeReasons: Record<MergeFrom | "any", string> = {
  task: "Another task in this quest kept changing the same file, so this task stopped after several tries.",
  quest: "Another quest kept changing the same file, so this task stopped after several tries.",
  other: "The project kept changing meanwhile, so this task stopped after several tries.",
  clean: "Other work kept being added meanwhile, so this task stopped after several tries.",
  any: "The same file kept changing meanwhile, so this task stopped after several tries.",
}

const stuckTaskTable: Record<"task" | "repair" | "check", Record<Cause, string>> = {
  task: {
    fault: "A check found a problem, so this task stopped after several tries.",
    merge: stuckMergeReasons.any,
    limit: "The model reached its limit, so this task stopped after several tries.",
    server: "The server stopped answering, so this task stopped after several tries.",
    answer: "The builder gave no usable result, so this task stopped after several tries.",
  },
  repair: {
    fault: "The repair did not pass all checks and stopped after several tries.",
    merge: stuckMergeReasons.any,
    limit: "The model reached its limit, so this repair stopped after several tries.",
    server: "The server stopped answering, so this repair stopped after several tries.",
    answer: "The repair gave no usable result and stopped after several tries.",
  },
  check: {
    fault: "The check did not pass, so this task stopped after several tries.",
    merge: stuckMergeReasons.any,
    limit: "The helper's model reached its limit, so this task stopped after several tries.",
    server: "The server stopped answering, so this task stopped after several tries.",
    answer: "The helper gave no usable answer, so this task stopped after several tries.",
  },
}

const againTable: Record<AgainWho, Record<Cause, string>> = {
  leader: {
    fault: "The first plan did not work out, so the Leader is trying again.",
    merge: mergeReasons.any,
    limit: "The Leader's model reached its limit, so it is trying again.",
    server: "The server stopped answering, so planning moved to another.",
    answer: "The Leader gave no usable plan, so it is trying again.",
  },
  task: {
    fault: "A check found a problem, so this task is being tried again.",
    merge: mergeReasons.any,
    limit: "The model reached its limit, so this task is being tried again.",
    server: "The server stopped answering, so this task moved to another.",
    answer: "The builder gave no usable result, so this task is being tried again.",
  },
  repair: {
    fault: "The repair did not pass all checks, so it is being tried again.",
    merge: mergeReasons.any,
    limit: "The model reached its limit, so this repair is being tried again.",
    server: "The server stopped answering, so this repair moved to another.",
    answer: "The repair gave no usable result, so this repair is being tried again.",
  },
  check: {
    fault: "The check did not pass, so the task is being tried again.",
    merge: mergeReasons.any,
    limit: "The helper's model reached its limit, so the check is running again.",
    server: "The server stopped answering, so the check moved to another.",
    answer: "The helper gave no usable answer, so the check is running again.",
  },
  judge: {
    fault: "The Angel found a problem, so the work is being repaired.",
    merge: mergeReasons.any,
    limit: "The Angel's model reached its limit, so the check is running again.",
    server: "The server stopped answering, so the Angel moved to another.",
    answer: "The Angel gave no usable verdict, so it is running again.",
  },
}

/** Plain sentence for why an agent or task is trying again. */
export function again({ who, cause, from }: AgainInput): string {
  if (cause === "merge") return mergeReasons[from ?? "any"]
  return againTable[who][cause]
}

export const stuckNow: Record<StuckCause, string> = {
  plans: "Two plans failed, so the quest stopped and needs your help.",
  rounds: "The quest did not pass the Angel after several rounds.",
  merge: "Other work kept changing the same files before this could finish.",
  send: "Ichor could not update the repository.",
  live: "The work was added, but the live site did not update in time.",
  answer: "An agent stopped giving usable answers, so the quest halted.",
  error: "Something went wrong and the quest could not continue.",
}

const roleWords: Record<Role, string> = {
  scout: "Scout",
  builder: "Builder",
  tester: "Tester",
  repair: "Repair",
}

const taskWaitByQuestCause: Record<WaitCause, string> = {
  room: "Waits for a free server.",
  limit: "Waits for a model limit to reset.",
  git: "Waits for the project storage.",
  quest: "Waits for another quest to finish first.",
  owner: "Waits for you.",
}

function lastTaskRetry(t: Task, q: Quest): { who: "task" | "repair" | "check"; cause: Cause; from?: MergeFrom } | undefined {
  const events = q.events ?? []
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!
    if (e.n !== t.n) continue
    if (e.what === "again" || (e.what === "lost" && (e.who === "task" || e.who === "check"))) {
      const who: "task" | "repair" | "check" = t.role === "repair" ? "repair" : e.who === "check" ? "check" : "task"
      return { who, cause: inferCause(e), from: e.from }
    }
  }
  if (t.tries > 1 || t.tried?.length || (t.state === "stuck" && t.why)) {
    const rawWhy = t.tried?.at(-1) ?? t.why ?? ""
    const cause = inferCause({ at: 0, what: "again", why: rawWhy })
    const who: "task" | "repair" = t.role === "repair" ? "repair" : "task"
    return { who, cause }
  }
  return undefined
}

function taskAgainReason(t: Task, q: Quest): string | undefined {
  if (q.state === "delivered" || q.state === "stopped" || t.state === "done") return undefined
  if (t.state === "stuck") {
    const info = lastTaskRetry(t, q)
    if (!info) return t.role === "repair" ? "This repair stopped after several tries." : "This task stopped after several tries."
    if (info.cause === "merge") return stuckMergeReasons[info.from ?? "any"]
    return stuckTaskTable[info.who][info.cause]
  }
  if (q.state === "stuck") return undefined
  const info = lastTaskRetry(t, q)
  return info ? again(info) : undefined
}

function taskWaitsReason(t: Task, q: Quest, tasks: Task[]): string | undefined {
  if (t.state !== "waiting" || q.state === "delivered" || q.state === "stopped") return undefined
  const byN = new Map(tasks.filter(x => x.quest === t.quest).map(x => [x.n, x]))

  const pendingHeld = (t.held ?? []).filter(h => byN.get(h.n)?.state !== "done")
  if (pendingHeld.length === 1) {
    const h = pendingHeld[0]!
    const file = oneLine(h.file)
    return file
      ? clip(`Waits for task ${h.n} because both change ${clip(file, 60)}.`, MAX_SENTENCE)
      : `Waits for task ${h.n} because both change the same file.`
  }
  if (pendingHeld.length > 1) {
    const nums = [...new Set(pendingHeld.map(h => h.n))]
    return clip(`Waits for tasks ${joinList(nums.map(String))} because they change the same files.`, MAX_SENTENCE)
  }

  const pendingAfter = [...new Set(t.after)].filter(n => byN.get(n)?.state !== "done")
  if (pendingAfter.length === 1) return `Waits for task ${pendingAfter[0]} to finish.`
  if (pendingAfter.length > 1) return clip(`Waits for tasks ${joinList(pendingAfter.map(String))} to finish.`, MAX_SENTENCE)

  if (q.state === "asking") return q.small ? "Waits for you to approve." : "Waits for you to approve the plan."
  if (q.state === "paused") return "Paused with the quest."
  if (q.wants) return "Waits for you to choose a model."
  if (!q.anyway && q.behind?.length) return "Waits for another quest to finish first."
  const w = openWait(q)
  if (w.open && w.cause === "room" && plainRoom(q.why)) return q.why
  if (w.open && w.cause) return taskWaitByQuestCause[w.cause]
  return "Ready to start when a server is free."
}

/** Plain-language summary of one task in a quest checklist. */
export function taskSay(t: Task, q: Quest, tasks: Task[] = []): TaskSay {
  const title = clip(oneLine(t.plain ?? "") || oneLine(t.title), MAX_SENTENCE)
  const who = roleWords[t.role ?? "builder"]
  const asksOpen = q.state !== "delivered" && q.state !== "stopped"
    && shownQuestions(q).some(x => x.task === t.n && (x.who === "task" || x.who === "check"))
  const proving = t.proofs?.some(p => p.state === "runs") ?? false
  const word = q.state === "delivered"
    ? "Done"
    : q.state === "stopped"
      ? q.undo ? "Taken back" : "Stopped"
      : asksOpen
        ? "Asks you"
        : proving
          ? "Being proven"
          : t.state === "done"
            ? "Done"
            : t.check && !t.check.ended
              ? "Being checked"
              : t.state === "running"
                ? "At work"
                : t.state === "stuck"
                  ? "Stuck"
                  : "Waiting"
  const result = oneLine(t.result ?? "") ? clip(t.result!, MAX_SENTENCE) : firstSentence(t.summary, MAX_SENTENCE)
  // Nothing is being tried again and no server or storage is missing: this very repair is on hold.
  const technical = t.state === "waiting" && q.state === "working" && isTechnicalHold(q.why) && recoveryTaskNumber(q.why) === t.n
  const againText = technical ? undefined : taskAgainReason(t, q)
  const waitsText = technical ? "On hold with its saved work kept." : taskWaitsReason(t, q, tasks)

  return {
    title,
    who,
    word,
    ...(result && { result }),
    ...(againText && { again: againText }),
    ...(waitsText && { waits: waitsText }),
  }
}

const eventWaitReasons: Record<WaitCause, string> = {
  room: "Waiting for a free server.",
  quest: "Waiting for another quest to finish first.",
  owner: "Waiting for you.",
  limit: "Waiting for a model limit to reset.",
  git: "Waiting for the project storage.",
}

/** Plain-language reason for a timeline event (again, back, lost, stuck, waits). */
export function eventReason(e: Happened, tasks: Task[] = []): string | undefined {
  if (e.what === "again" || e.what === "lost") {
    const t = e.n !== undefined ? tasks.find(x => x.n === e.n) : undefined
    const who: AgainWho = e.who === "leader" || e.who === "judge" || e.who === "check"
      ? e.who
      : t?.role === "repair"
        ? "repair"
        : "task"
    const cause = inferCause(e)
    const from: MergeFrom | undefined = e.what === "again" && who === "judge" && cause === "merge"
      && (e.from === "clean" || /so a short check runs/i.test(e.why ?? ""))
      ? "clean"
      : e.from
    return again({ who, cause, from })
  }
  if (e.what === "back") {
    return again({ who: "judge", cause: inferCause(e), from: e.from })
  }
  if (e.what === "stuck") {
    return stuckNow[inferStuckCause({ events: [e], why: e.why })]
  }
  if (e.what === "waits") {
    if (e.cause === "room" && plainRoom(e.why)) return e.why
    if (e.cause === "git" && isTechnicalHold(e.why)) return technicalHoldLine(e.why)
    return isWaitCause(e.cause) ? eventWaitReasons[e.cause] : "Waiting before continuing."
  }
  return undefined
}
