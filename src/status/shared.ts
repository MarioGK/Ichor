/**
 * Shared types, constants, and small pure helpers for quest and task status.
 * Browser-safe leaf module: imports only shared words, rights, and types.
 */
import { proofWaitKey, type ProofWaitKind } from "../proof-waits.ts"
import { RIDE_WAIT } from "../train.ts"
import { TURN_WAIT } from "../turn.ts"
import { modelName, type ModelNames } from "../model-words.ts"
import { needsYou } from "../needs.ts"
import { can } from "../rights.ts"
import { isRentWait } from "../rent-words.ts"
import { caseLookingLine } from "../slow-words.ts"
import type { Cause, Who } from "../history.ts"
import type { EtaPresentation } from "./eta.ts"
import type {
  Happened,
  MergeFrom,
  Quest,
  QuestHelp,
  QuestHelpCase,
  QuestState,
  Question,
  QuestionWho,
  StuckCause,
  Task,
  WaitCause,
} from "../types.ts"

export type StatusGroup = "you" | "run" | "wait" | "done"

export type ActionWhat =
  | "go"
  | "push"
  | "stop"
  | "pause"
  | "resume"
  | "again"
  | "anyway"
  | "first"
  | "change"
  | "say"
  | "model"
  | "later"
  | "make"
  | "join"
  | "back"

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
  /** A boolean is enough for plans. Only a matching address can verify a finish. */
  live?: boolean | string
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
  forecast?: import("../eta.ts").Forecast
  live?: boolean
}

export type EtaOpts = {
  previous?: { at: number; estimate: QuestEta }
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
  blockerN?: number
  revision?: { fromAt: number; toAt: number; reason?: string }
  text: string
  stepText?: string
  short?: string
  presentation?: EtaPresentation
  shortPresentation?: EtaPresentation
  issuedAt?: number
  longer?: string
  reasonAt?: number
  reasonBound?: "middleMin" | "upperMin"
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

export type GroupWaitKind =
  | ProofWaitKind
  | "workshop:queue"
  | "workshop:release"
  | "server:down"
  | "server:full"
  | "server:fail"
  | "git"
  | "owner:no-server"
  | "owner:disk"
  | "owner:git-access"
  | "owner:rent-off"
  | "rent"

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

export const WAIT_PLACE = "Waits for free memory on the servers."
/** Exact `why` text (and shown sentence) while finished work waits until a server is free to compile and test it. */
export const WAIT_SHOP = "Waits for its turn to be compiled and tested."
export const WAIT_RELEASE_SHOP = "A release check goes live first."
export function workshopWaitKey(why?: string): "workshop:release" | "workshop:queue" | ProofWaitKind | undefined {
  if (why === WAIT_RELEASE_SHOP) return "workshop:release"
  if (why === WAIT_SHOP || why === "Waiting for a free workshop server.") return "workshop:queue"
  return proofWaitKey(why)
}
export const UNVERIFIED_SLEEP = "The original worker is asleep without a verified backup. Its disk is protected."
export const QUEUED_TURN = "The previous worker has a queued turn. Waiting for it to clear before retrying."
export const WORKER_QUEUE = "The original worker has no matching launch. Returning to the queue."
export const workerChecking = (why?: string) =>
  why === UNVERIFIED_SLEEP || why === QUEUED_TURN || /^Checking whether the agent started on (?:[\w.-]+|the original server)\. Waiting for a matching thread before continuing\.$/.test(why ?? "")

/** Our own fixed sentences about a place, which may be shown as they are. */
export const plainRoom = (why: string | undefined): why is string =>
  workerChecking(why)
  || why === WORKER_QUEUE
  || why === WAIT_PLACE
  || !!workshopWaitKey(why)
  || !!why?.startsWith(TURN_WAIT)
  || !!why?.startsWith(RIDE_WAIT)
  || isRentWait(why)

export const FIRST_PLACE = "First in line. Gets the next free place."
export const FIRST_ACT: StatusAction = { what: "first", label: "This one first" }

export const ANSWER = "The answer is here."
export const ANSWER_HINT = "Answer in God chat, in Inbox or on the quest."
export const MAX_SENTENCE = 160

export const SMALL_NOW = "A builder is making this small change."
export const SMALL_NEXT = "Then the Angel looks at it once."
export const SMALL_JUDGING = "The Angel is looking at this small change."
export const LARGE_PLANNING = "This was not small after all, so a Leader is planning it."
export const JOINING_BEFORE_ANGEL = "Joining finished work with other changes before the Angel runs."

export const CASE_STATES: ReadonlySet<QuestState> = new Set(["posted", "planning", "working", "judging", "pushing"])

/** Whether a quest can be put first right now (for pages, the God, and say().act). */
export function canBeFirst(
  q: Pick<Quest, "id" | "state" | "first" | "projectFirst" | "anyway" | "behind" | "wants" | "why" | "events" | "leader" | "may">,
  tasks: readonly Pick<Task, "quest" | "state">[] = [],
  opts: Pick<SayOpts, "guest" | "archived"> = {},
): boolean {
  if (opts.guest || opts.archived || q.first || (q.may && q.projectFirst) || q.wants || !can(q, "first")) return false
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

/** A quest that only looks: it changes nothing, so nothing is judged, pushed or put live. */
export const lookOnly = (tasks: readonly Pick<Task, "role">[]) => tasks.length > 0 && tasks.every(t => t.role === "scout")

export const oneLine = (s: string) => s.replace(/\s+/g, " ").trim()

export function clip(text: string, max: number): string {
  const s = oneLine(text)
  if (!s || s.length <= max) return s
  if (max <= 1) return max === 1 ? "…" : ""
  const head = s.slice(0, max - 1)
  if (/\s/.test(s[max - 1]!)) return `${head.trimEnd()}…`
  const sp = head.lastIndexOf(" ")
  return `${(sp > 0 ? head.slice(0, sp) : head).trimEnd()}…`
}

export function firstSentence(text?: string, max = MAX_SENTENCE): string | undefined {
  const s = oneLine(text ?? "")
  if (!s) return undefined
  const m = /^.+?[.!?](?=\s|$)|^.+?[。！？]/.exec(s)
  return clip(m ? m[0]! : s, max)
}

/** Keep the same name on the status button and the quest's model moves. */
export function modelChoiceName(raw: string, catalog?: ModelNames): string {
  return clip(modelName(raw, catalog), 40) || "another model"
}

export function joinList(items: string[]): string {
  if (items.length <= 1) return items[0] ?? ""
  if (items.length === 2) return `${items[0]} and ${items[1]}`
  return `${items.slice(0, -1).join(", ")} and ${items.at(-1)}`
}

export const isWaitCause = (x: unknown): x is WaitCause =>
  x === "room" || x === "quest" || x === "owner" || x === "limit" || x === "git"

export const isStuckCause = (x: unknown): x is StuckCause =>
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
    if (e.what === "on" || e.what === "stopped" || e.what === "delivered" || e.what === "stuck" || e.what === "large") {
      return { open: false }
    }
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

export function lastEvent(q: Quest): Happened | undefined {
  const ev = q.events
  if (!ev?.length) return undefined
  let best = ev[0]!
  for (let i = 1; i < ev.length; i++) if (ev[i]!.at >= best.at) best = ev[i]!
  return best
}

export function activeCase(q: Pick<Quest, "state" | "help">): QuestHelpCase | undefined {
  return CASE_STATES.has(q.state) && q.help?.case ? q.help.case : undefined
}

export function lookingLine(help: QuestHelp, active?: QuestHelpCase): string {
  const blocked = help.blocked
  if (help.state === "looking" && blocked?.n === help.n) {
    const retry = " The God will retry automatically."
    const why = clip(blocked.why, 90 - retry.length - 1)
    if (why) return why + (/[.!?…]$/.test(why) ? "" : ".") + retry
  }
  return active ? caseLookingLine(active) : "This got stuck and the God is looking into it."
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
