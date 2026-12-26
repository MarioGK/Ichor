/**
 * Pure quest and task status and time estimates in plain words, for somebody who knows no Git.
 * Runs on the server, in the browser and in deploy/ichor.ts; uses only shared words, calculations and types.
 */
import { RIDE_WAIT } from "./train.ts"
import { asOf, buildForecast, estimateOwn, estimateWithBehind, ETA_STEP_MS, lastHappened, workingMs, type Forecast } from "./eta.ts"
import { TURN_WAIT } from "./turn.ts"
import { inferCause, partialNote, past, stateWord, type Cause, type Who } from "./history.ts"
import { modelName, type ModelNames } from "./model-words.ts"
import { needsYou } from "./needs.ts"
import { can } from "./rights.ts"
import { isRentWait } from "./rent-words.ts"
import { caseLookingLine } from "./slow-words.ts"
export { needsYou, partialNote, stateWord, type Forecast }
import type { Happened, MergeFrom, Message, Quest, QuestHelp, QuestHelpCase, QuestState, Question, QuestionWho, Role, StuckCause, Task, WaitCause } from "./types.ts"

export type StatusGroup = "you" | "run" | "wait" | "done"

export type ActionWhat = "go" | "push" | "stop" | "pause" | "resume" | "again" | "anyway" | "first" | "change" | "say" | "model" | "later" | "make" | "join" | "back"

export type StatusAction = {
  what: ActionWhat
  text?: string
  label: string
}

export type Status = {
  now: string
  next: string
  you: string
  needs: boolean
  group: StatusGroup
  act?: StatusAction
}

export type SayOpts = {
  modelNames?: ModelNames
  guest?: boolean
  ask?: boolean
  live?: boolean
  archived?: boolean
  title?: (n: number) => string | undefined
  now?: number
}

export type StepId = "plan" | "build" | "check" | "judge" | "live"
export type StepState = "done" | "now" | "later" | "stuck"

export type QuestStep = {
  step: StepId
  label: string
  state: StepState
  ms?: number
}

export type Usual = {
  forecast?: Forecast
  live?: boolean
}

export type EtaOpts = {
  now?: number
  live?: boolean
  guest?: boolean
  archived?: boolean
}

export type StepEta = {
  step: StepId
  middle: number
  high: number
}

export type QuestEta = {
  known: boolean
  middle: number
  low: number
  high: number
  atMostOnly?: boolean
  step?: StepEta
  waitsFor?: number
  text: string
  stepText?: string
  short?: string
  longer?: string
}

export type AgainWho = Who | "repair"

export type AgainInput = {
  who: AgainWho
  cause: Cause
  from?: MergeFrom
}

export type TaskSay = {
  title: string
  who: string
  word: string
  result?: string
  again?: string
  waits?: string
}

export const WAIT_PLACE = "Waits for free memory on the servers."
/** Exact `why` text (and shown sentence) while finished work waits until a server is free to compile and test it. */
export const WAIT_SHOP = "Waits for its turn to be compiled and tested."
/** Our own fixed sentences about a place, which may be shown as they are. */
const plainRoom = (why: string | undefined): why is string => why === WAIT_PLACE || why === WAIT_SHOP || !!why?.startsWith(TURN_WAIT) || !!why?.startsWith(RIDE_WAIT) || isRentWait(why)
const FIRST_PLACE = "First in line. Gets the next free place."
const FIRST_ACT: StatusAction = { what: "first", label: "This one first" }

/** Whether a quest can be put first right now (for pages, the God, and say().act). */
export function canBeFirst(
  q: Pick<Quest, "id" | "state" | "first" | "anyway" | "behind" | "wants" | "why" | "events" | "leader" | "may">,
  tasks: readonly Pick<Task, "quest" | "state">[] = [],
  opts: Pick<SayOpts, "guest" | "archived"> = {},
): boolean {
  if (opts.guest || opts.archived || q.first || q.wants || !can(q, "first")) return false
  if (q.state === "planning") {
    if (!q.anyway && q.behind?.length) return true
    if (q.leader && !q.leader.ended) return false
    const w = openWait(q)
    return w.open && w.cause === "room"
  }
  if (q.state === "working") {
    if (!q.anyway && q.behind?.length) return true
    const qTasks = tasks.filter(t => t.quest === q.id)
    if (qTasks.some(t => t.state === "running")) return false
    const w = openWait(q)
    return w.open && w.cause === "room"
  }
  return false
}

export type GroupWaitKind =
  | "server:down"
  | "server:full"
  | "server:fail"
  | "git"
  | "owner:no-server"
  | "owner:disk"
  | "owner:git-access"
  | "owner:rent-off"
  | "rent"

/** A quest that only looks: it changes nothing, so nothing is judged, pushed or put live. */
export const lookOnly = (tasks: readonly Pick<Task, "role">[]) => tasks.length > 0 && tasks.every(t => t.role === "scout")

const ANSWER = "The answer is here."

const MAX_SENTENCE = 160

const oneLine = (s: string) => s.replace(/\s+/g, " ").trim()

function clip(text: string, max: number): string {
  const s = oneLine(text)
  if (!s || s.length <= max) return s
  if (max <= 1) return max === 1 ? "…" : ""
  const head = s.slice(0, max - 1)
  if (/\s/.test(s[max - 1]!)) return `${head.trimEnd()}…`
  const sp = head.lastIndexOf(" ")
  return `${(sp > 0 ? head.slice(0, sp) : head).trimEnd()}…`
}

function firstSentence(text?: string, max = MAX_SENTENCE): string | undefined {
  const s = oneLine(text ?? "")
  if (!s) return undefined
  const m = /^.+?[.!?](?=\s|$)|^.+?[。！？]/.exec(s)
  return clip(m ? m[0]! : s, max)
}

/** Keep the same name on the status button and the quest's model moves. */
export function modelChoiceName(raw: string, catalog?: ModelNames): string {
  return clip(modelName(raw, catalog), 40) || "another model"
}

function joinList(items: string[]): string {
  if (items.length <= 1) return items[0] ?? ""
  if (items.length === 2) return `${items[0]} and ${items[1]}`
  return `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`
}

const isWaitCause = (x: unknown): x is WaitCause =>
  x === "room" || x === "quest" || x === "owner" || x === "limit" || x === "git"

const isStuckCause = (x: unknown): x is StuckCause =>
  x === "plans" || x === "rounds" || x === "merge" || x === "send" || x === "live" || x === "answer" || x === "error"

/** Open questions on a quest visible to the owner. */
export function shownQuestions(q: Pick<Quest, "questions">, now = Date.now()): Question[] {
  return (q.questions ?? []).filter(x => x.state === "open")
}

/** One function deciding whether a quest currently waits for the owner. */
export function waitsForOwner(
  q: Pick<Quest, "state" | "wants"> & Partial<Pick<Quest, "events" | "questions" | "help">>,
  now = Date.now(),
): boolean {
  return needsYou(q, now)
}

/** Plain label for who is asking, shared by messages, cards, and quest pages. */
export function whoLabel(who: QuestionWho, task?: number): string {
  if (who === "leader") return "The Leader"
  if (who === "judge") return "The Angel"
  if (who === "check") return task !== undefined ? `The helper that checks task ${task}` : "The helper"
  return task !== undefined ? `The builder of task ${task}` : "The builder"
}
/** The open wait from a quest's events, matching src/quests.ts. */
export function openWait(q: Pick<Quest, "events">): { open: boolean; cause?: WaitCause } {
  const events = q.events ?? []
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!
    if (e.what === "waits") return { open: true, ...(isWaitCause(e.cause) && { cause: e.cause }) }
    if (e.what === "on" || e.what === "stopped" || e.what === "delivered" || e.what === "stuck" || e.what === "large") return { open: false }
  }
  return { open: false }
}

/** Infers why a quest got stuck from its latest stuck event or fixed quests.ts wording. */
export function inferStuckCause(q: Pick<Quest, "events" | "why">): StuckCause {
  const events = q.events ?? []
  let stuckEv: Happened | undefined
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i]!.what === "stuck") {
      stuckEv = events[i]!
      break
    }
  }
  if (stuckEv && isStuckCause(stuckEv.cause)) return stuckEv.cause
  const w = oneLine(stuckEv?.why ?? q.why ?? "").toLowerCase()
  if (!w) return "error"
  if (w.includes("both plans failed") || w.includes("no new plan came")) return "plans"
  if (/did not pass in \d+ rounds/.test(w)) return "rounds"
  if (w.includes("changed the same places") || w.includes("no longer merges") || w.includes("does not merge")) return "merge"
  if (w.includes("could not be pushed")) return "send"
  if ((w.includes("still runs") || w.includes("does not answer")) && w.includes("after 30 minutes")) return "live"
  if (
    w.includes("gave no verdict")
    || w.includes("without a result")
    || w.includes("without a word")
    || w.includes("no usable answer")
    || w.includes("reported nothing")
  ) return "answer"
  return "error"
}

// --- Plain reasons for a new try ---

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

// --- Quest status sentences ---

const stuckNow: Record<StuckCause, string> = {
  plans: "Two plans failed, so the quest stopped and needs your help.",
  rounds: "The quest did not pass the Angel after several rounds.",
  merge: "Other work kept changing the same files before this could finish.",
  send: "The finished work could not be added to the project.",
  live: "The work was added, but the live site did not update in time.",
  answer: "An agent stopped giving usable answers, so the quest halted.",
  error: "Something went wrong and the quest could not continue.",
}

const pausedBeforeNow: Record<QuestState, string> = {
  posted: "Paused before a Leader picked it up.",
  planning: "Paused while a Leader was planning.",
  asking: "Paused while waiting for you to review the plan.",
  working: "Paused while the team was building.",
  judging: "Paused while the Angel was checking the work.",
  "push?": "Paused while ready to be added to the project.",
  pushing: "Paused while adding the work to the project.",
  going: "Paused while waiting for the live site.",
  delivered: "Paused after delivery.",
  stopped: "Paused after being stopped.",
  stuck: "Paused while stuck.",
  paused: "This quest is paused.",
}

const pausedBeforeSmall: Partial<Record<QuestState, string>> = {
  posted: "Paused before building began.",
  planning: "Paused before building began.",
  asking: "Paused before building began.",
  working: "Paused while building.",
}

const smallPostedWait: Record<WaitCause, string> = {
  room: "Waiting for a free server before building begins.",
  limit: "Waiting for a model limit to reset before building.",
  git: "Waiting for the project storage before building.",
  quest: "Waiting for another quest to finish first.",
  owner: "Waiting for you before building can begin.",
}

const SMALL_NOW = "A builder is making this small change."
const SMALL_NEXT = "Then the Angel looks at it once."
const SMALL_JUDGING = "The Angel is looking at this small change."
const LARGE_PLANNING = "This was not small after all, so a Leader is planning it."

const waitByCause: Record<WaitCause, Record<"posted" | "planning" | "working" | "judging" | "short" | "pushing", string>> = {
  room: {
    posted: "Waiting for a free server before planning begins.",
    planning: "Waiting for a free server so the Leader can plan.",
    working: "Waiting for a free server to run the next task.",
    judging: "Waiting for a free server so the Angel can run.",
    short: "Waiting for a free server to run the short check.",
    pushing: "Waiting for a free server to finish adding the work.",
  },
  limit: {
    posted: "Waiting for a model limit to reset before planning.",
    planning: "Waiting for a model limit to reset so the Leader can plan.",
    working: "Waiting for a model limit to reset before the next task.",
    judging: "Waiting for a model limit to reset so the Angel can run.",
    short: "Waiting for a model limit to reset before the short check.",
    pushing: "Waiting for a model limit to reset before finishing.",
  },
  git: {
    posted: "Waiting for the project storage before planning.",
    planning: "Waiting for the project storage before planning.",
    working: "Waiting for the project storage before the next task.",
    judging: "Waiting for the project storage before the Angel runs.",
    short: "Waiting for the project storage before the short check.",
    pushing: "Waiting for the project storage to add the finished work.",
  },
  quest: {
    posted: "Waiting for another quest to finish first.",
    planning: "Waiting for another quest before planning.",
    working: "Waiting for another quest to finish first.",
    judging: "Waiting for another quest before the Angel runs.",
    short: "Waiting for another quest before the short check.",
    pushing: "Waiting for another quest before adding the work.",
  },
  owner: {
    posted: "Waiting for you before planning can begin.",
    planning: "Waiting for you before planning continues.",
    working: "Waiting for you before the next task starts.",
    judging: "Waiting for you before the Angel runs.",
    short: "Waiting for you before the short check.",
    pushing: "Waiting for you before adding the work.",
  },
}

const genericWait: Record<"posted" | "planning" | "working" | "judging" | "short" | "pushing", string> = {
  posted: "Waiting before planning can begin.",
  planning: "Waiting before the Leader can plan.",
  working: "Waiting before the next task can start.",
  judging: "Waiting before the Angel can start.",
  short: "Waiting before the short check can start.",
  pushing: "Waiting to add the finished work to the project.",
}

function behindSentence(nums: number[] | undefined, stuckNums?: number[], stoppedNums?: number[], ownerNums?: number[]): string | undefined {
  const unique = [...new Set(nums ?? [])].filter(n => Number.isFinite(n))
  if (!unique.length) return undefined
  const stoppedSet = new Set((stoppedNums ?? []).filter(n => unique.includes(n)))
  const stuckSet = new Set((stuckNums ?? []).filter(n => unique.includes(n) && !stoppedSet.has(n)))
  const stopped = unique.filter(n => stoppedSet.has(n))
  const ownerSet = new Set((ownerNums ?? []).filter(n => unique.includes(n) && !stuckSet.has(n)))
  const stuck = unique.filter(n => stuckSet.has(n))
  const owner = unique.filter(n => ownerSet.has(n))
  // Keep under 115 chars so line(say) stays under 160 chars together with `next`.
  const budget = 115
  let text: string
  if (unique.length === 1) {
    const n = unique[0]!
    if (owner.length && !stopped.length) return `Comes after quest ${n}, which waits for you.`
    text = stopped.length
      ? `Comes after quest ${n}, which was stopped.`
      : stuck.length
        ? `Comes after quest ${n}, which is stuck.`
        : `Comes after quest ${n}.`
  } else {
    const base = `Comes after quests ${joinList(unique.map(String))}`
    if (!stopped.length && !stuck.length) {
      text = `${base}.`
    } else if (!stopped.length) {
      if (stuck.length === unique.length) text = `${base}, which are stuck.`
      else if (stuck.length === 1) text = `${base} (quest ${stuck[0]} is stuck).`
      else text = `${base} (quests ${joinList(stuck.map(String))} are stuck).`
    } else if (!stuck.length) {
      if (stopped.length === unique.length) text = `${base}, which were stopped.`
      else if (stopped.length === 1) text = `${base} (quest ${stopped[0]} was stopped).`
      else text = `${base} (quests ${joinList(stopped.map(String))} were stopped).`
    } else {
      const stoppedPart = stopped.length === 1
        ? `quest ${stopped[0]} was stopped`
        : `quests ${joinList(stopped.map(String))} were stopped`
      const stuckPart = stuck.length === 1
        ? `quest ${stuck[0]} is stuck`
        : `quests ${joinList(stuck.map(String))} are stuck`
      text = `${base} (${stoppedPart}; ${stuckPart}).`
    }
  }
  if (text.length <= budget) return text
  if (stopped.length && stuck.length) {
    return clip(`Comes after ${unique.length} earlier quests (${stopped.length} stopped, ${stuck.length} stuck).`, budget)
  }
  if (stopped.length) {
    return clip(`Comes after ${unique.length} earlier quests (${stopped.length} stopped).`, budget)
  }
  return stuck.length
    ? clip(`Comes after ${unique.length} earlier quests (${stuck.length} stuck).`, budget)
    : owner.length
      ? clip(`Comes after ${unique.length} earlier quests (${owner.length} waiting for you).`, budget)
      : clip(`Comes after ${unique.length} earlier quests.`, budget)
}

function firstBehindSentence(nums: number[] | undefined, stuckNums?: number[], movedUp?: number[]): string | undefined {
  const unique = [...new Set(nums ?? [])].filter(n => Number.isFinite(n))
  if (!unique.length) return undefined
  const stuckSet = new Set((stuckNums ?? []).filter(n => unique.includes(n)))
  const stuck = unique.filter(n => stuckSet.has(n))
  const moved = [...new Set(movedUp ?? [])].filter(n => Number.isFinite(n))
  const budget = 115
  const sameSet = moved.length > 0 && moved.length === unique.length && moved.every(n => unique.includes(n))
  const waitBase = unique.length === 1 ? `Waits for quest ${unique[0]}` : `Waits for quests ${joinList(unique.map(String))}`

  let text: string
  if (!moved.length) {
    if (!stuck.length) text = `First in line. ${waitBase}.`
    else if (stuck.length === unique.length) text = `First in line. ${waitBase}, which ${unique.length === 1 ? "is" : "are"} stuck.`
    else if (stuck.length === 1) text = `First in line. ${waitBase} (quest ${stuck[0]} is stuck).`
    else text = `First in line. ${waitBase} (quests ${joinList(stuck.map(String))} are stuck).`
  } else if (sameSet && !stuck.length) {
    text = `First in line. ${waitBase}, which moved up with it.`
  } else {
    let waitPart = waitBase
    if (stuck.length === unique.length) waitPart = `${waitBase} (stuck)`
    else if (stuck.length === 1) waitPart = `${waitBase} (quest ${stuck[0]} is stuck)`
    else if (stuck.length > 1) waitPart = `${waitBase} (quests ${joinList(stuck.map(String))} are stuck)`
    text = `First in line. ${waitPart}; ${joinList(moved.map(String))} moved up with it.`
  }
  if (text.length <= budget) return text

  const qCount = `${unique.length} ${unique.length === 1 ? "quest" : "quests"}`
  if (moved.length && stuck.length) {
    return clip(`First in line. Waits for ${qCount} (${stuck.length} stuck); ${moved.length} moved up with it.`, budget)
  }
  if (moved.length) {
    return sameSet
      ? clip(`First in line. Waits for ${qCount}, which moved up with it.`, budget)
      : clip(`First in line. Waits for ${qCount}; ${moved.length} moved up with it.`, budget)
  }
  return stuck.length
    ? clip(`First in line. Waits for ${qCount} (${stuck.length} stuck).`, budget)
    : clip(`First in line. Waits for ${qCount}.`, budget)
}

function movedUpBehindSentence(nums: number[] | undefined, stuckNums: number[] | undefined, forN: number, stoppedNums?: number[]): string | undefined {
  const unique = [...new Set(nums ?? [])].filter(n => Number.isFinite(n))
  if (!unique.length) return undefined
  const budget = 115
  const suffix = `; moved up for quest ${forN}.`
  const base = behindSentence(unique, stuckNums, stoppedNums)
  if (base) {
    const full = `${base.replace(/\.$/, "")}${suffix}`
    if (full.length <= budget) return full
  }
  const stuck = unique.filter(n => (stuckNums ?? []).includes(n))
  return stuck.length
    ? clip(`Comes after ${unique.length} quests (${stuck.length} stuck)${suffix}`, budget)
    : clip(`Comes after ${unique.length} quests${suffix}`, budget)
}

function movedUpPlaceSentence(forN: number): string {
  return clip(`Moved up for quest ${forN}. Gets the next free place.`, 115)
}

function waitingFor(q: Quest): string | undefined {
  if (q.first) {
    if (q.behindStopped?.some(n => q.behind?.includes(n))) {
      const wait = behindSentence(q.behind, q.behindStuck, q.behindStopped, q.behindOwner)!.replace(/^Comes after/, "Waits for")
      const moved = q.first.with.length ? ` ${joinList(q.first.with.map(String))} moved up with it.` : ""
      const text = `First in line. ${wait}${moved}`
      if (text.length <= 115) return text
    }
    return firstBehindSentence(q.behind, q.behindStuck, q.first.with)
  }
  return q.firstFor !== undefined
    ? movedUpBehindSentence(q.behind, q.behindStuck, q.firstFor, q.behindStopped)
    : behindSentence(q.behind, q.behindStuck, q.behindStopped, q.behindOwner)
}

function behindYou(q: Pick<Quest, "behind" | "behindStuck" | "first" | "may" | "behindStopped">, opts: SayOpts): string {
  const unique = [...new Set(q.behind ?? [])].filter(n => Number.isFinite(n))
  const stopped = [...new Set(q.behindStopped ?? [])].filter(n => unique.includes(n))
  const stuck = [...new Set(q.behindStuck ?? [])].filter(n => unique.includes(n) && !stopped.includes(n))
  if (!stopped.length && !stuck.length) return q.first || !can(q, "first") ? "You have nothing to do." : "You have nothing to do, or press This one first."
  if (stopped.length && !stuck.length) {
    if (stopped.length === 1) return `Start quest ${stopped[0]} again.`
    const plain = `Start quests ${joinList(stopped.map(String))} again.`
    if (plain.length <= MAX_SENTENCE) return plain
    return clip("Start the stopped quests again.", MAX_SENTENCE)
  }
  if (stopped.length && stuck.length) {
    const stoppedPart = stopped.length === 1
      ? `Start quest ${stopped[0]} again`
      : `Start quests ${joinList(stopped.map(String))} again`
    const stuckPart = stuck.length === 1
      ? `help quest ${stuck[0]} on`
      : `help quests ${joinList(stuck.map(String))} on`
    const full = `${stoppedPart}, ${stuckPart}.`
    if (full.length <= MAX_SENTENCE) return full
    return clip("Start the stopped quests again, help the stuck ones on.", MAX_SENTENCE)
  }
  const suffix = " on."
  if (stuck.length === 1) {
    const n = stuck[0]!
    const prefix = `Help quest ${n}`
    const rawTitle = oneLine(opts.title?.(n) ?? "")
    const room = Math.min(50, MAX_SENTENCE - prefix.length - suffix.length - 3)
    if (rawTitle && room >= 12) return `${prefix} (${clip(rawTitle, room)})${suffix}`
    return `${prefix}${suffix}`
  }
  const withTitles = stuck.map(n => {
    const raw = oneLine(opts.title?.(n) ?? "")
    return raw ? `quest ${n} (${clip(raw, 28)})` : `quest ${n}`
  })
  const full = `Help ${joinList(withTitles)}${suffix}`
  if (full.length <= MAX_SENTENCE) return full
  const plain = `Help quests ${joinList(stuck.map(String))}${suffix}`
  if (plain.length <= MAX_SENTENCE) return plain
  return clip(`Help the stuck quests${suffix}`, MAX_SENTENCE)
}

/** Plain sentence for a rented-server wait, shared by conversation, card and notification. */
export function rentWaitSentence(
  why?: string,
  opts?: { owner?: boolean; halted?: boolean; rentOn?: boolean },
): string {
  if (opts?.rentOn === false) return "Renting is off, so the rented server cannot wake."
  if (opts?.halted) return "Rented servers are stopped until you press Go in server settings."
  const w = oneLine(why ?? "").toLowerCase()
  if (w.includes("missing") || w.includes("still needs")) {
    return "Rented servers cannot start because a required key is missing. Check server settings."
  }
  if (w.includes("past due")) {
    return "Rented servers cannot start because the account is past due. Check server settings."
  }
  if (w.includes("balance")) {
    return "Rented servers cannot start because the balance is too low. Check server settings."
  }
  if (w.includes("month")) {
    return "Rented servers cannot start because the monthly limit is used up. Check server settings."
  }
  if (w.includes("day")) {
    return "Rented servers reached the daily limit and will resume tomorrow."
  }
  return opts?.owner
    ? "Rented servers need your attention in server settings."
    : "Rented servers cannot start right now."
}

function roomWaitNow(q: Quest, stage: "posted" | "planning" | "working" | "judging" | "short" | "pushing"): string {
  if (q.wait?.key.startsWith("rent:")) {
    return rentWaitSentence(q.wait.rentWhy, {
      owner: q.wait.owner,
      halted: q.wait.key === "rent:halted",
      rentOn: true,
    })
  }
  if (plainRoom(q.why)) return q.why
  if (/no server answers/i.test(q.why ?? "")) return "No server answers right now."
  return waitByCause.room[stage]
}

function nextAfterJudge(opts: SayOpts, guest?: boolean): string {
  if (guest) {
    if (opts.ask) return "Then the owner decides when to finish it."
    return opts.live ? "Then it goes live." : "Then it is added to the project."
  }
  if (opts.ask) return "If it passes, you decide when to finish it."
  return opts.live ? "If it passes, it goes live." : "If it passes, it is added to the project."
}

type GuestFn = (q: Quest, opts: SayOpts) => Status

const guestHandlers: Record<QuestState, GuestFn> = {
  posted: q => q.small
    ? {
        now: SMALL_NOW,
        next: SMALL_NEXT,
        you: "You have nothing to do.",
        needs: false,
        group: "run",
      }
    : {
        now: "This quest is waiting to start.",
        next: "Next, a Leader will plan the work.",
        you: "You have nothing to do.",
        needs: false,
        group: "wait",
      },
  planning: q => q.small
    ? {
        now: SMALL_NOW,
        next: SMALL_NEXT,
        you: "You have nothing to do.",
        needs: false,
        group: "run",
      }
    : {
        now: q.large ? LARGE_PLANNING : "A Leader is planning this quest.",
        next: "Then the plan is reviewed or building begins.",
        you: "You have nothing to do.",
        needs: false,
        group: "run",
      },
  asking: q => q.small
    ? {
        now: "This small change is waiting for approval.",
        next: "Work starts once the owner approves.",
        you: "The owner decides whether to start.",
        needs: false,
        group: "you",
      }
    : {
        now: "The plan is ready for review.",
        next: "Work starts once the owner approves.",
        you: "The owner decides whether to start.",
        needs: false,
        group: "you",
      },
  working: q => q.small
    ? {
        now: SMALL_NOW,
        next: SMALL_NEXT,
        you: "You have nothing to do.",
        needs: false,
        group: "run",
      }
    : {
        now: "The team is working on this quest.",
        next: "Then the Angel tries the whole.",
        you: "You have nothing to do.",
        needs: false,
        group: "run",
      },
  judging: (q, opts) => ({
    now: q.small ? SMALL_JUDGING : "The Angel is checking the finished work.",
    next: nextAfterJudge(opts, true),
    you: "You have nothing to do.",
    needs: false,
    group: "run",
  }),
  "push?": (_q, opts) => ({
    now: "The work passed the Angel and is ready.",
    next: opts.live ? "It goes live once the owner approves." : "It is added to the project once the owner approves.",
    you: "The owner decides when to finish it.",
    needs: false,
    group: "you",
  }),
  pushing: (_q, opts) => ({
    now: "The finished work is being added to the project.",
    next: opts.live ? "Then it goes live." : "It will be finished shortly.",
    you: "You have nothing to do.",
    needs: false,
    group: "run",
  }),
  going: () => ({
    now: "The finished work is going live.",
    next: "It will be finished once the update is live.",
    you: "You have nothing to do.",
    needs: false,
    group: "run",
  }),
  delivered: (_q, opts) => ({
    now: opts.live ? "This quest is live." : "This quest was added to the project.",
    next: "Nothing more to do.",
    you: "You have nothing to do.",
    needs: false,
    group: "done",
  }),
  stopped: () => ({
    now: "This quest was stopped.",
    next: "Nothing more will run.",
    you: "The owner decides whether to start it again.",
    needs: false,
    group: "done",
  }),
  stuck: () => ({
    now: "This quest is stuck.",
    next: "It waits until the owner steps in.",
    you: "The owner decides what to do next.",
    needs: false,
    group: "you",
  }),
  paused: () => ({
    now: "This quest is paused.",
    next: "It waits until the owner resumes it.",
    you: "The owner decides when to resume it.",
    needs: false,
    group: "wait",
  }),
}

function lastEvent(q: Quest): Happened | undefined {
  const ev = q.events
  if (!ev?.length) return undefined
  let best = ev[0]!
  for (let i = 1; i < ev.length; i++) if (ev[i]!.at >= best.at) best = ev[i]!
  return best
}

const JOINING_BEFORE_ANGEL = "Joining finished work with other changes before the Angel runs."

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

const ownerHandlers: Record<QuestState, OwnerFn> = {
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
        const now = (w.cause === "quest"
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
    const label = opts.live ? "Go live" : "Add it to the project"
    return {
      now: "The Angel passed this quest and it is ready.",
      next: opts.live ? "Once you approve, it will be added and go live." : "Once you approve, it will be added to the project.",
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
      now: "Adding the finished work to the project.",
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

  delivered: (_q, _qTasks, opts) => ({
    now: opts.live ? "This quest is live." : "This quest was added to the project.",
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
        you: "Answer in chat or open the quest to try again.",
        needs: true,
        group: "you",
        act: { what: "again", label: "Try again" },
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

function ownerWaitYou(q: Quest): string {
  const w = oneLine(q.why ?? "").toLowerCase()
  if (w.includes("no model is chosen")) return "Choose a model in workspace settings so work can continue."
  if (w.includes("allows no server")) return "Allow an active server in workspace settings so work can continue."
  if (w.includes("disk is full")) return "Free some disk space on a server so work can continue."
  if (w.includes("renting is off") || w.includes("rented server cannot wake")) return "Turn renting back on in server settings so work can continue."
  if (/permission denied|authentication failed|could not read username|repository not found/.test(w)) {
    return "Check project access or sign-in so work can continue."
  }
  return "Open workspace settings to fix what holds this quest up."
}

function ownerWaitNext(q: Quest, opts: SayOpts): string {
  if (q.small && (q.state === "posted" || q.state === "planning" || q.state === "working")) return SMALL_NEXT
  if (q.state === "posted") return "Next, a Leader will plan the work."
  if (q.state === "planning") return "Then the plan is reviewed or building begins."
  if (q.state === "working") return "Then the Angel tries the whole."
  if (q.state === "judging") return nextAfterJudge(opts, false)
  if (q.state === "pushing") return opts.live ? "Then it waits for the live site to update." : "It will be marked delivered once added."
  return "It will be marked delivered once the update is live."
}

function ownerWaitNow(q: Quest): string {
  if (q.small && (q.state === "posted" || q.state === "planning")) return smallPostedWait.owner
  if (q.state === "posted") return waitByCause.owner.posted
  if (q.state === "planning") return waitByCause.owner.planning
  if (q.state === "working") return waitByCause.owner.working
  if (q.state === "judging") return q.short ? waitByCause.owner.short : waitByCause.owner.judging
  if (q.state === "pushing") return waitByCause.owner.pushing
  return "Waiting for you before going live."
}

const CASE_STATES: ReadonlySet<QuestState> = new Set(["posted", "planning", "working", "judging", "pushing"])

export function lookingLine(help: QuestHelp, active?: QuestHelpCase): string {
  const blocked = help.blocked
  if (help.state === "looking" && blocked?.n === help.n) {
    const retry = " The God will retry automatically."
    const why = clip(blocked.why, 90 - retry.length - 1)
    if (why) return why + (/[.!?…]$/.test(why) ? "" : ".") + retry
  }
  return active ? caseLookingLine(active) : "This got stuck and the God is looking into it."
}

function activeCase(q: Pick<Quest, "state" | "help">): QuestHelpCase | undefined {
  return CASE_STATES.has(q.state) && q.help?.case ? q.help.case : undefined
}

/** One place that turns stored quest state into what happens now, what comes next, and what you have to do. */
export function say(q: Quest, tasks: Task[] = [], opts: SayOpts = {}): Status {
  if (opts.guest || opts.archived || !q.may) return sayAll(q, tasks, opts)
  // A member reads the same as the owner, but what only others may do waits for the owner.
  const s = sayAll(q, tasks, opts)
  if (s.group === "you" && !needsYou(q, opts.now)) {
    const g = guestHandlers[q.state](q, opts)
    if (q.state === "asking" || q.state === "push?" || q.state === "stuck") return { ...g, group: "wait" }
    if (shownQuestions(q, opts.now).length > 0) {
      return { now: "An agent asks a question.", next: "Work continues once the owner answers.", you: "The owner answers this question.", needs: false, group: "wait" }
    }
    return { now: "It waits for the owner.", next: s.next, you: "The owner decides how it goes on.", needs: false, group: "wait" }
  }
  if (!s.act || can(q, s.act.what)) return q.state === "judging" ? { ...s, next: nextAfterJudge(opts, true) } : s
  const { act: _, ...rest } = s
  return rest
}
/** A quest that was taken back is over until the owner has it repaired. Only the owner may ask for that. */
function takenBackSay(q: Quest, opts: SayOpts): Status {
  const now = "This quest was taken back. It is not live any more."
  if (opts.guest || !can(q, "back")) {
    return { now, next: "Nothing more will run.", you: "The owner decides whether to have it repaired.", needs: false, group: "done" }
  }
  if (opts.archived) {
    return { now, next: "Nothing runs while the workspace is archived.", you: "Restore the workspace to have it repaired.", needs: false, group: "done" }
  }
  if (q.undo?.state === "bringing") {
    return { now, next: "Its work is brought back for the repair.", you: "You have nothing to do.", needs: false, group: "done" }
  }
  return { now, next: "Nothing more runs until you have it repaired.", you: "Open the quest to have it repaired.", needs: false, group: "done" }
}
function sayAll(q: Quest, tasks: Task[], opts: SayOpts): Status {
  if (q.joined !== undefined && q.state === "stopped") return { now: `Joined with quest ${q.joined}, which does it now.`, next: "Nothing more will run here.", you: "You have nothing to do.", needs: false, group: "done" }
  if (q.state === "stopped" && q.undo) return takenBackSay(q, opts)
  if (opts.archived) {
    const done = q.state === "delivered" || q.state === "stopped"
    const now = q.state === "delivered"
      ? "This workspace is archived. This quest was delivered."
      : q.state === "stopped"
        ? "This workspace is archived. This quest was stopped."
        : "This workspace is archived, so this quest is on hold."
    return {
      now,
      next: "Nothing runs while the workspace is archived.",
      you: opts.guest
        ? "The owner decides whether to restore it."
        : done
          ? "Restore the workspace if you want to work here again."
          : "Restore the workspace to continue this quest.",
      needs: false,
      group: done ? "done" : "wait",
    }
  }

  const at = opts.now ?? Date.now()
  const openQs = q.state !== "delivered" && q.state !== "stopped" ? shownQuestions(q, at) : []

  if (opts.guest) {
    if (openQs.length > 0 && q.state !== "asking" && q.state !== "push?" && q.state !== "stuck") {
      return {
        now: "An agent asks a question.",
        next: "Work continues once the owner answers.",
        you: "The owner answers this question.",
        needs: false,
        group: "you",
      }
    }
    return q.state === "delivered" && q.report ? { ...guestHandlers.delivered(q, opts), now: ANSWER } : guestHandlers[q.state](q, opts)
  }

  const active = q.state !== "delivered" && q.state !== "stopped" && q.state !== "paused"
  const stateNeeds = q.state === "asking" || q.state === "push?" || q.state === "stuck"

  if (active && !stateNeeds && q.wants) {
    const pick = q.wants.models.find(m => m.until === undefined)
    if (pick) {
      const label = `Use ${modelChoiceName(pick.model, opts.modelNames)}`
      return {
        now: "The current model reached its limit, so a choice is needed.",
        next: "Once you choose a model, work continues.",
        you: clip(`Choose a model to continue, or press ${label}.`, MAX_SENTENCE),
        needs: true,
        group: "you",
        act: { what: "model", text: pick.model, label },
      }
    }
    return {
      now: "All allowed models reached their limit.",
      next: "Work continues on its own once a limit resets.",
      you: "You have nothing to do, or allow another model in settings.",
      needs: false,
      group: "wait",
    }
  }

  if (active && !stateNeeds) {
    const w = openWait(q)
    if (w.open && w.cause === "owner") {
      return {
        now: ownerWaitNow(q),
        next: ownerWaitNext(q, opts),
        you: ownerWaitYou(q),
        needs: true,
        group: "you",
      }
    }
  }

  if (active && !stateNeeds && openQs.length > 0) {
    const q0 = openQs[0]!
    const nowText = openQs.length > 1
      ? `${openQs.length} agents ask you something.`
      : q0.kind === "approval"
        ? `${whoLabel(q0.who, q0.task)} waits for a permission.`
        : `${whoLabel(q0.who, q0.task)} asks you something.`
    const youText = openQs.length === 1 && (q0.kind === "unread" || q0.kind === "approval")
      ? "Answer in the God's conversation or press Try again."
      : "Answer in the God's conversation or open the quest."
    return {
      now: nowText,
      next: "Work continues once you answer.",
      you: youText,
      needs: true,
      group: "you",
    }
  }

  const hCase = activeCase(q)
  if (hCase && q.help!.state === "asked") {
    return {
      now: clip(q.help!.question || caseLookingLine(hCase), MAX_SENTENCE),
      next: hCase.what === "twice"
        ? (q.may ? "It waits for the owner's answer before going on." : "It waits for your answer before going on.")
        : (q.may ? "Work goes on while it waits for the owner's answer." : "Work goes on while it waits for your answer."),
      you: "Answer in chat.",
      needs: true,
      group: "you",
    }
  }

  const qTasks = tasks.length && tasks.every(t => t.quest === q.id) ? tasks : tasks.filter(t => t.quest === q.id)
  let out: Status
  if (q.report || (lookOnly(qTasks) && !(!q.anyway && q.behind?.length))) {
    if (q.state === "delivered") out = { ...ownerHandlers.delivered(q, qTasks, opts), now: ANSWER }
    else if (q.state === "working") out = { ...ownerHandlers.working(q, qTasks, opts), now: "Looking for the answer.", next: "Then the answer comes here." }
    else out = ownerHandlers[q.state](q, qTasks, opts)
  } else {
    out = ownerHandlers[q.state](q, qTasks, opts)
  }
  if (hCase && q.help!.state === "looking") {
    return {
      ...out,
      now: lookingLine(q.help!, hCase),
      you: "You have nothing to do.",
      needs: false,
      group: "run",
      act: undefined,
    }
  }
  return out
}

/** One short line for the command line, chat and notifications. */
export function line(s: Status): string {
  if (s.needs) return clip(`${s.now} ${s.you}`, MAX_SENTENCE)
  if (s.group === "done") return clip(s.now, MAX_SENTENCE)
  return clip(`${s.now} ${s.next}`, MAX_SENTENCE)
}

/** One plain wait sentence for a single quest, shared by conversation, card and notification. */
export function waitLine(q: Quest, tasks: Task[] = [], opts: SayOpts = {}): string {
  const s = say(q, tasks, opts)
  if (!opts.guest && !q.anyway && q.behind?.length) return clip(`${s.now} ${s.you}`, MAX_SENTENCE)
  if (!opts.guest && q.wait?.key.startsWith("rent:")) {
    return clip(
      rentWaitSentence(q.wait.rentWhy, {
        owner: q.wait.owner,
        halted: q.wait.key === "rent:halted",
        rentOn: true,
      }),
      MAX_SENTENCE,
    )
  }
  return line(s)
}

const groupWaitSentences: Record<Exclude<GroupWaitKind, "rent">, string> = {
  "server:down": "No server answers right now. Work continues once a server is back.",
  "server:full": "All servers are full right now. Work continues as soon as one has room.",
  "server:fail": "A server stopped answering right now. Work continues once a server is back.",
  git: "Waiting for the project storage right now. Work continues once it answers.",
  "owner:no-server": "No active server is allowed for this workspace. Allow an active server in workspace settings so work can continue.",
  "owner:disk": "The disk is full on every server. Free some disk space on a server so work can continue.",
  "owner:git-access": "Project storage refused access. Check project access or sign-in so work can continue.",
  "owner:rent-off": "Renting is off, so the rented server cannot wake. Turn renting back on in server settings so work can continue.",
}

const MAX_GROUP_LINE = 200

/** One plain message naming several quests of one workspace that share a server, storage, or rent wait. */
export function groupWaitLine(
  quests: readonly Pick<Quest, "n" | "title">[],
  kind: GroupWaitKind,
  opts?: { rentWhy?: string; rentOwner?: boolean; rentHalted?: boolean; rentOn?: boolean },
): string {
  const sentence = kind === "rent"
    ? rentWaitSentence(opts?.rentWhy, { owner: opts?.rentOwner, halted: opts?.rentHalted, rentOn: opts?.rentOn })
    : groupWaitSentences[kind]
  const sorted = [...quests].sort((a, b) => a.n - b.n)
  if (!sorted.length) return clip(sentence, MAX_GROUP_LINE)
  if (sorted.length === 1) {
    const q = sorted[0]!
    const head = `Quest ${q.n}: `
    const sep = " — "
    const title = oneLine(q.title)
    const room = MAX_GROUP_LINE - head.length - sep.length - sentence.length
    if (title && room >= 12) return `${head}${clip(title, room)}${sep}${sentence}`
    return clip(title ? `${head}${clip(title, 40)}${sep}${sentence}` : `${head}${sentence}`, MAX_GROUP_LINE)
  }
  const nums = sorted.map(q => String(q.n))
  const fullHead = `Quests ${joinList(nums)} — `
  if (fullHead.length + sentence.length <= MAX_GROUP_LINE) return `${fullHead}${sentence}`
  const shown = nums.slice(0, 3)
  const rest = nums.length - shown.length
  const compactHead = rest > 0
    ? `${nums.length} quests (${shown.join(", ")} and ${rest} more) — `
    : `Quests ${joinList(shown)} — `
  return clip(`${compactHead}${sentence}`, MAX_GROUP_LINE)
}

/** Plain message when post-delivery or post-stop cleanup stops retrying after repeated errors. */
export function cleanupGiveUpLine(q: Pick<Quest, "n" | "title">): string {
  const sentence = "Cleanup could not finish after several tries, so Ichor stopped trying."
  const head = `Quest ${q.n}: `
  const sep = " — "
  const title = oneLine(q.title)
  const room = MAX_SENTENCE - head.length - sep.length - sentence.length
  if (title && room >= 12) return `${head}${clip(title, room)}${sep}${sentence}`
  return clip(`${head}${sentence}`, MAX_SENTENCE)
}

export type SpaceLine = {
  text: string
  ask: boolean
  /** True when the line shows a relative delivery time ("Delivered ... ago") that updates as time passes. */
  fresh?: boolean
}

export type SpaceLineInput = {
  quests: readonly Quest[]
  /** Tasks for the quests, used when ready counts are not passed. */
  tasks?: readonly Task[]
  /** Ready counts (e.g. from src/web/counts.ts) so callers do not recount. */
  counts?: { needsYou?: number; running?: number; waiting?: number }
  /** Whether the workspace of a quest has a live address. */
  live?: boolean | ((projectId: string) => boolean)
  /** True when a God is currently reading in this workspace. */
  reading?: boolean
  /** Timestamp of the newest non-state-line message written in this chat. */
  lastWroteAt?: number
  /** Current time in ms; defaults to Date.now(). */
  now?: number
  /** True for guests: never mentions anything waiting for the owner. */
  guest?: boolean
  /** True when the workspace is archived. */
  archived?: boolean
  /** Archived workspace ids whose quests must not count. */
  archivedProjects?: ReadonlySet<string>
}

const STATE_LINE_ID = /^(stuck|wait|asking|push|done)-/
const MAX_SPACE_LINE = 96
const DAY_MS = 86_400_000

/** True when a chat message is an automatic quest state line rather than somebody writing. */
export function isStateLine(m: Pick<Message, "id" | "from" | "quest">): boolean {
  return m.from === "god" && !!m.quest && STATE_LINE_ID.test(m.id)
}

function waitingSince(q: Quest): number {
  const events = q.events ?? []
  const lastOf = (what: Happened["what"]) => {
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i]!.what === what) return events[i]!.at
    }
    return undefined
  }
  if (q.wants && q.state !== "delivered" && q.state !== "stopped") {
    for (let i = events.length - 1; i >= 0; i--) {
      const e = events[i]!
      if (e.what === "waits" && (e.cause === "owner" || e.cause === "limit")) return e.at
    }
    return lastOf("waits") ?? q.at
  }
  if (q.state === "asking") return lastOf("planned") ?? q.at
  if (q.state === "push?") return lastOf("passed") ?? q.at
  if (q.state === "stuck") return lastOf("stuck") ?? q.at
  if (activeCase(q) && q.help!.state === "asked") return q.help!.case!.since
  return q.at
}

function spaceTitle(q: Quest, max: number): string {
  const raw = oneLine(q.title)
  return raw ? clip(raw, max) : (Number.isFinite(q.n) ? `Quest ${q.n}` : "")
}

function withSpaceTitle(prefix: string, q: Quest, suffix = ""): string {
  const budget = Math.max(24, MAX_SPACE_LINE - prefix.length - suffix.length)
  const title = spaceTitle(q, budget)
  if (!title) return clip(`${prefix.replace(/:\s*$/, "")}${suffix}`, MAX_SENTENCE)
  const clean = suffix ? title.replace(/[,.;:]+$/, "") : title
  return clip(`${prefix}${clean}${suffix}`, MAX_SENTENCE)
}

function deliveredAgo(ended: number, now: number): string {
  const age = Math.max(0, now - ended)
  if (age < 60_000) return "just now"
  if (age < 3_600_000) return `${Math.floor(age / 60_000)} min ago`
  return `${Math.floor(age / 3_600_000)} h ago`
}

/** One plain line for the row of a God in the menu: urgent first, then running work, then waiting, then recent delivery. */
export function spaceLine(input: SpaceLineInput): SpaceLine | undefined {
  if (input.archived) return undefined
  const active = input.quests.filter(q =>
    !(q as { archived?: number }).archived
    && !input.archivedProjects?.has(q.project),
  )
  const hasLive = (projectId: string) =>
    typeof input.live === "function" ? input.live(projectId) : !!input.live

  const tasksByQuest = new Map<string, Task[]>()
  if (input.tasks?.length) {
    for (const t of input.tasks) {
      const list = tasksByQuest.get(t.quest)
      if (list) list.push(t)
      else tasksByQuest.set(t.quest, [t])
    }
  }

  const groupOf = (q: Quest): StatusGroup =>
    say(q, tasksByQuest.get(q.id) ?? [], {
      guest: input.guest,
      live: hasLive(q.project),
      now: input.now,
    }).group

  // 1. Needs the owner (never shown to guests).
  if (!input.guest) {
    const asks = active.filter(q => needsYou(q))
    const totalNeeds = Math.max(asks.length, input.counts?.needsYou ?? 0)
    if (asks.length) {
      asks.sort((a, b) =>
        waitingSince(a) - waitingSince(b)
        || a.at - b.at
        || a.n - b.n
        || a.id.localeCompare(b.id),
      )
      const first = asks[0]!
      const more = totalNeeds - 1
      const suffix = more > 0 ? `, and ${more} more` : ""
      const prefix = first.wants && first.state !== "delivered" && first.state !== "stopped" && first.wants.models.some(m => m.until === undefined)
        ? "Waits for your choice of a model: "
        : first.state === "asking"
          ? "Waits for your Go: "
          : first.state === "push?"
            ? (hasLive(first.project) ? "Waits for your OK to put it live: " : "Waits for your OK to add it to the project: ")
            : first.state === "stuck"
              ? "Stuck, needs you: "
              : activeCase(first) && first.help!.state === "asked"
                ? "Needs your answer: "
                : "Waits for you: "
      return { text: withSpaceTitle(prefix, first, suffix), ask: true }
    }
    if (totalNeeds > 0) {
      return { text: totalNeeds === 1 ? "1 needs you" : `${totalNeeds} need you`, ask: true }
    }
  }

  // 2. Running quests, God reading, or waiting quests.
  let runningCount = input.counts?.running
  let waitingCount = input.counts?.waiting
  let singleRunning: Quest | undefined

  if (runningCount === undefined || waitingCount === undefined) {
    let r = 0
    let w = 0
    for (const q of active) {
      const g = groupOf(q)
      if (g === "run") {
        r++
        if (r === 1) singleRunning = q
        else singleRunning = undefined
      } else if (g === "wait") {
        w++
      }
    }
    if (runningCount === undefined) runningCount = r
    if (waitingCount === undefined) waitingCount = w
  } else if (runningCount === 1) {
    singleRunning = active.find(q => groupOf(q) === "run")
  }

  if (runningCount === 1) {
    return { text: singleRunning ? withSpaceTitle("1 running: ", singleRunning) : "1 running", ask: false }
  }
  if (runningCount > 1) {
    return { text: `${runningCount} running`, ask: false }
  }
  if (input.reading) {
    return { text: "The God is reading", ask: false }
  }
  if (waitingCount > 0) {
    return { text: `${waitingCount} waiting`, ask: false }
  }

  // 3. Delivered within the last 24 hours, when nobody wrote since (state lines do not count as writing).
  const now = input.now ?? Date.now()
  let latestDone: Quest | undefined
  for (const q of active) {
    if (q.state !== "delivered" || typeof q.ended !== "number" || !Number.isFinite(q.ended)) continue
    if (now - q.ended >= DAY_MS) continue
    if (
      !latestDone
      || q.ended > latestDone.ended!
      || (q.ended === latestDone.ended! && (q.at > latestDone.at || (q.at === latestDone.at && q.n > latestDone.n)))
    ) {
      latestDone = q
    }
  }
  if (latestDone && (input.lastWroteAt === undefined || input.lastWroteAt <= latestDone.ended!)) {
    const prefix = `Delivered ${deliveredAgo(latestDone.ended!, now)}: `
    return { text: withSpaceTitle(prefix, latestDone), ask: false, fresh: true }
  }

  return undefined
}

const stateBadges: Record<QuestState, string> = {
  posted: "New",
  planning: "Plan",
  asking: "Plan ready",
  working: "Building",
  judging: "With the Angel",
  "push?": "Ready",
  pushing: "Finishing",
  going: "Going live",
  delivered: "Delivered",
  stopped: "Stopped",
  stuck: "Stuck",
  paused: "Paused",
}

/** Short 1-2 word state sign paired with shape and colour; never repeats say() sentences. */
export function badge(
  q: Pick<Quest, "state" | "wants" | "short" | "behind" | "anyway" | "questions" | "help" | "may" | "undo" | "small">,
  opts?: { guest?: boolean; now?: number },
): string {
  if (!opts?.guest && q.wants && q.state !== "delivered" && q.state !== "stopped" && q.state !== "paused") {
    return q.wants.models.some(m => m.until === undefined) ? "Model choice" : "Waiting"
  }
  if (!opts?.guest && q.state !== "delivered" && q.state !== "stopped" && q.state !== "paused" && q.state !== "asking" && q.state !== "push?" && q.state !== "stuck" && shownQuestions(q, opts?.now).length > 0) return "Question"
  if (!opts?.guest && (q.state === "planning" || q.state === "working") && !q.anyway && q.behind?.length) return "Waiting"
  if (!opts?.guest && q.state === "judging" && q.short) return "Short check"
  if (!opts?.guest && q.state === "stuck" && q.help?.state === "looking") return "Looking"
  if (!opts?.guest && q.state === "stuck" && q.help?.state === "waiting") return "Waiting"
  if (!opts?.guest && activeCase(q)) {
    if (q.help!.state === "looking") return "Looking"
    if (q.help!.state === "asked") return q.may && !needsYou(q) ? "Waiting" : "Needs you"
  }
  if (q.state === "stopped" && q.undo) return "Taken back"
  if (q.small && q.state === "planning") return "Building"
  if (q.small && q.state === "asking") return "Ready"
  return stateBadges[q.state]
}

// --- Steps and usual times ---

const STEP_IDS: readonly StepId[] = ["plan", "build", "check", "judge", "live"]
const STEP_LABELS: Record<StepId, string> = {
  plan: "Plan",
  build: "Build",
  check: "Check",
  judge: "Angel",
  live: "Live",
}

type Interval = [number, number]

function mergeIntervals(raw: Interval[]): Interval[] {
  const valid = raw.filter(([a, b]) => b > a).sort((x, y) => x[0] - y[0] || x[1] - y[1])
  if (!valid.length) return []
  const out: Interval[] = [[valid[0]![0], valid[0]![1]]]
  for (let i = 1; i < valid.length; i++) {
    const [a, b] = valid[i]!
    const last = out[out.length - 1]!
    if (a <= last[1]) last[1] = Math.max(last[1], b)
    else out.push([a, b])
  }
  return out
}

function unionMs(intervals: Interval[]): number {
  let sum = 0
  for (const [a, b] of mergeIntervals(intervals)) sum += b - a
  return sum
}

/** Returns sub-intervals of `a` not covered by `b` (both assumed merged and sorted). */
function subtractIntervals(a: Interval[], b: Interval[]): Interval[] {
  if (!a.length || !b.length) return a
  const out: Interval[] = []
  let j = 0
  for (const [start, end] of a) {
    let cur = start
    while (j < b.length && b[j]![1] <= cur) j++
    let k = j
    while (k < b.length && b[k]![0] < end) {
      const [bs, be] = b[k]!
      if (bs > cur) out.push([cur, bs])
      cur = Math.max(cur, be)
      if (cur >= end) break
      k++
    }
    if (cur < end) out.push([cur, end])
  }
  return out
}

function stepStatesFor(q: Quest, qTasks: Task[]): Record<StepId, StepState> {
  const eff: QuestState = q.state === "paused" ? (q.before ?? "working") : q.state
  const make = (current: number, kind: "now" | "stuck"): Record<StepId, StepState> => ({
    plan: 0 < current ? "done" : 0 === current ? kind : "later",
    build: 1 < current ? "done" : 1 === current ? kind : "later",
    check: 2 < current ? "done" : 2 === current ? kind : "later",
    judge: 3 < current ? "done" : 3 === current ? kind : "later",
    live: 4 < current ? "done" : 4 === current ? kind : "later",
  })

  switch (eff) {
    case "posted":
    case "planning":
    case "asking":
      return make(q.small ? 1 : 0, "now")
    case "working": {
      if (q.small) return make(1, "now")
      const running = qTasks.filter(t => t.state === "running")
      const onlyChecks = running.length > 0 && running.every(t => t.check && !t.check.ended)
      return make(onlyChecks ? 2 : 1, "now")
    }
    case "judging": {
      const last = q.events?.at(-1)
      return make(!q.judge && last?.what === "step" && (last.step === "test" || (last.step === "join" && last.n === undefined)) ? 2 : 3, "now")
    }
    case "push?":
    case "pushing":
    case "going":
      return make(4, "now")
    case "delivered":
      return { plan: "done", build: "done", check: "done", judge: "done", live: "done" }
    case "stuck": {
      const cause = inferStuckCause(q)
      const events = q.events ?? []
      if (cause === "live" || cause === "send" || q.pushed !== undefined) return make(4, "stuck")
      const hasJudgeLater = (() => {
        for (let i = events.length - 1; i >= 0; i--) {
          const w = events[i]!.what
          if (w === "judge" || w === "back" || w === "passed") return true
          if (w === "begun" || w === "check" || w === "large") return false
        }
        return false
      })()
      if (cause === "rounds" || hasJudgeLater || q.judge || q.evidence?.length || q.found?.length) return make(3, "stuck")
      if (q.small) return make(1, "stuck")
      if (cause === "plans" || (!qTasks.length && !q.plan)) return make(0, "stuck")
      const stuckInCheck = qTasks.some(t => t.check && !t.check.ended)
      if (stuckInCheck) return make(2, "stuck")
      return make(1, "stuck")
    }
    case "stopped": {
      const events = q.events ?? []
      if (q.pushed !== undefined || events.some(e => e.what === "pushing" || e.what === "passed") || q.evidence?.length) {
        return { plan: "done", build: "done", check: "done", judge: "done", live: "later" }
      }
      if (q.judge || events.some(e => e.what === "judge")) {
        return { plan: "done", build: "done", check: "done", judge: "later", live: "later" }
      }
      if (qTasks.length && qTasks.every(t => t.state === "done")) {
        return { plan: "done", build: "done", check: "later", judge: "later", live: "later" }
      }
      if (q.plan || events.some(e => e.what === "planned") || qTasks.length > 0) {
        return { plan: "done", build: "later", check: "later", judge: "later", live: "later" }
      }
      return { plan: "later", build: "later", check: "later", judge: "later", live: "later" }
    }
    case "paused":
      return make(1, "now")
  }
}

function liveStepMs(q: Quest, end: number): number | undefined {
  const events = [...(q.events ?? [])].sort((a, b) => a.at - b.at)
  let lastPushIdx = -1
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i]!.what === "pushing") {
      lastPushIdx = i
      break
    }
  }
  if (lastPushIdx >= 0) {
    const pushAt = events[lastPushIdx]!.at
    const after = events.slice(lastPushIdx + 1)
    const reverted = after.some(e =>
      e.what === "judge" || e.what === "back" || e.what === "begun" || e.what === "leader"
      || (e.what === "again" && e.who === "judge"),
    )
    if (!reverted) {
      if (q.state === "delivered") {
        const deliv = after.find(e => e.what === "delivered")
        const to = deliv ? deliv.at : (q.ended ?? end)
        return Math.max(0, to - pushAt)
      }
      if (q.state === "pushing" || q.state === "going") {
        return Math.max(0, end - pushAt)
      }
      if (q.state === "stuck") {
        const st = after.find(e => e.what === "stuck")
        return Math.max(0, (st ? st.at : end) - pushAt)
      }
    }
  }
  if (q.pushed !== undefined) {
    if (q.state === "delivered") return Math.max(0, (q.ended ?? end) - q.pushed)
    if (q.state === "going") return Math.max(0, end - q.pushed)
  }
  return undefined
}

/** The 5 steps of a quest (Plan, Build, Check, Judge, Live), with real measured time per step. */
export function steps(q: Quest, tasks: Task[] = [], now = Date.now()): QuestStep[] {
  const qTasks = tasks.length && tasks.every(t => t.quest === q.id) ? tasks : tasks.filter(t => t.quest === q.id)
  const p = past(q, qTasks, now)
  const end = Math.max(q.at, q.ended ?? now)
  const states = stepStatesFor(q, qTasks)

  const leaderRuns: Interval[] = []
  const taskRuns: Interval[] = []
  const checkRuns: Interval[] = []
  const judgeRuns: Interval[] = []

  for (const r of p.runs) {
    const iv: Interval = [r.started, Math.max(r.started, r.ended ?? end)]
    if (r.who === "leader") leaderRuns.push(iv)
    else if (r.who === "task") taskRuns.push(iv)
    else if (r.who === "check") checkRuns.push(iv)
    else if (r.who === "judge") judgeRuns.push(iv)
  }

  const mergedTasks = mergeIntervals(taskRuns)
  const mergedChecks = mergeIntervals(checkRuns)
  const soloChecks = subtractIntervals(mergedChecks, mergedTasks)

  const msByStep: Record<StepId, number | undefined> = {
    plan: leaderRuns.length ? unionMs(leaderRuns) : undefined,
    build: taskRuns.length ? unionMs(mergedTasks) : undefined,
    check: soloChecks.length ? unionMs(soloChecks) : (checkRuns.length && states.check === "now" ? 0 : undefined),
    judge: judgeRuns.length ? unionMs(judgeRuns) : undefined,
    live: liveStepMs(q, end),
  }

  const looks = lookOnly(qTasks)
  const ids: readonly StepId[] = q.small
    ? ["build", "judge", "live"]
    : STEP_IDS.filter(step => !looks || step === "plan" || step === "build")
  return ids.map(step => {
    const state = step === "build" && !q.small && looks && q.state === "delivered" ? "done" : states[step]
    const ms = state === "later" ? undefined : msByStep[step]
    return {
      step,
      label: !q.small && looks && step === "build" ? "Look" : STEP_LABELS[step],
      state,
      ...(ms !== undefined && { ms }),
    }
  })
}

/** Builds the workspace history forecast used by eta(), from at least 5 delivered quests starting with "posted". */
export function usual(quests: Quest[], tasks: Task[] = [], project?: string, opts?: { live?: boolean }): Usual {
  const forecast = buildForecast(quests, tasks, project)
  const out: Usual = {}
  if (forecast) out.forecast = forecast
  if (opts?.live !== undefined) out.live = opts.live
  return out
}

// --- Honest time estimates (ETA) ---

const TEN_MIN_MS = 10 * 60_000
const TOO_EARLY = "Too early to say"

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

function longerCauseFromEvent(e: Happened, firstPlannedAt?: number): string | undefined {
  if (e.what === "back") {
    return inferCause(e) === "merge"
      ? "Takes longer: other work had to be joined"
      : "Takes longer: the Angel found something"
  }
  if (e.what === "again") {
    const c = inferCause(e)
    if (c === "merge") return "Takes longer: other work had to be joined"
    if (c === "server") return "Takes longer: a server stopped answering"
    if (c === "limit") return "Takes longer: a model reached its limit"
    if (e.who === "leader") return "Takes longer: a new plan was needed"
    return "Takes longer: a check found a problem"
  }
  if (e.what === "lost") {
    const c = inferCause(e)
    if (c === "server") return "Takes longer: a server stopped answering"
    if (c === "limit") return "Takes longer: a model reached its limit"
    return undefined
  }
  if (e.what === "waits") {
    if (e.cause === "limit") return "Takes longer: a model reached its limit"
    if (e.cause === "quest") return "Takes longer: it waits for another quest"
    return undefined
  }
  if (e.what === "planned" && firstPlannedAt !== undefined && e.at > firstPlannedAt) {
    return "Takes longer: a new plan was needed"
  }
  return undefined
}

function detectLonger(
  q: Quest,
  qTasks: Task[],
  forecast: Forecast,
  est: ReturnType<typeof estimateWithBehind>,
  now: number,
): string | undefined {
  const evs = (q.events ?? []).filter(e => e.at <= now).sort((a, b) => a.at - b.at)
  const firstPlanned = evs.find(e => e.what === "planned")
  const firstPlannedAt = firstPlanned?.at

  // 1. Check whether any single delay event moved the middle end by at least 10 min and 20 percent.
  for (let i = evs.length - 1; i >= 0; i--) {
    const e = evs[i]!
    const label = longerCauseFromEvent(e, firstPlannedAt)
    if (!label || e.at <= q.at) continue
    const beforeSnap = asOf(q, qTasks, e.at - 1)
    const afterSnap = asOf(q, qTasks, e.at)
    const beforeEst = estimateOwn(beforeSnap.quest, beforeSnap.tasks, forecast, e.at - 1, est.way, beforeSnap.lastBackCause)
    const afterEst = e.what === "waits" && e.cause === "quest"
      ? estimateWithBehind(afterSnap.quest, afterSnap.tasks, forecast, e.at, est.way)
      : estimateOwn(afterSnap.quest, afterSnap.tasks, forecast, e.at, est.way, afterSnap.lastBackCause)
    if (beforeEst.highMs <= 0 || afterEst.highMs <= 0) continue
    const jump = afterEst.middleMs - beforeEst.middleMs
    if (jump >= TEN_MIN_MS && jump >= 0.2 * Math.max(1, beforeEst.middleMs)) {
      return label
    }
  }

  // Also check if an active behind-quest wait itself moved the middle end by >= 10 min and >= 20 percent.
  if (est.waitsForMs !== undefined && est.waitsForMs >= TEN_MIN_MS) {
    const ownMid = Math.max(1, est.middleMs - est.waitsForMs)
    if (est.waitsForMs >= 0.2 * ownMid) {
      return "Takes longer: it waits for another quest"
    }
  }

  // 2. Check whether present middle end is later than the upper end told when the plan was made.
  if (firstPlannedAt !== undefined && firstPlannedAt <= now) {
    const planSnap = asOf(q, qTasks, firstPlannedAt)
    const base = estimateOwn(planSnap.quest, planSnap.tasks, forecast, firstPlannedAt, est.way, planSnap.lastBackCause)
    const elapsedWork = workingMs(q, qTasks, firstPlannedAt, now)
    if (base.highMs > 0 && elapsedWork + est.middleMs > base.highMs) {
      for (let i = evs.length - 1; i >= 0; i--) {
        const e = evs[i]!
        if (e.at < firstPlannedAt) break
        const label = longerCauseFromEvent(e, firstPlannedAt)
        if (label) return label
      }
      if (!q.anyway && q.behind?.length && est.waitsForMs) return "Takes longer: it waits for another quest"
      if (q.wants) return "Takes longer: a model reached its limit"
      return "Takes longer: this step takes more time than usual"
    }
  }

  return undefined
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
  const now = Math.floor((opts.now ?? Date.now()) / ETA_STEP_MS) * ETA_STEP_MS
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

  const lead = (opts.live ?? usualMap?.live) ? "Live" : "Done"
  const midMin = roundEtaMinutes(est.middleMs)
  const highMin = Math.max(midMin, roundEtaMinutes(est.highMs))
  const midStr = fmtEtaMinutes(midMin)
  const highStr = fmtEtaMinutes(highMin)

  const w = openWait(q)
  const ownerFirst = q.state === "asking"
    || q.state === "push?"
    || !!q.wants
    || (w.open && w.cause === "owner")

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
  // Up to the last thing that happened, which may be a moment after the cut clock.
  const longer = detectLonger(q, qTasks, forecast, est, Math.max(now, lastHappened(q, qTasks, now)))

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
    ...(longer && { longer }),
  }
}

// --- Plain task descriptions ---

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
  const againText = taskAgainReason(t, q)
  const waitsText = taskWaitsReason(t, q, tasks)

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
    return isWaitCause(e.cause) ? eventWaitReasons[e.cause] : "Waiting before continuing."
  }
  return undefined
}
