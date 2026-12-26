/**
 * The way of a quest: a Leader claims it, plans, a party works, a judge tries it, and then it is on the main branch.
 * Every step is stored before the next one, so a restart goes on where it was. No code and no model runs here.
 */
import { absentPrompt, findAbsentFiles, isOpenQuest, planPaths, readWaits, splitWaitable } from "./absent.ts"
import { closeQuestions, hasUnreadAsk, hear, onlyQuestions, openQuestionForThread, unheard, unsentAnswerForThread, wordsTotal } from "./ask.ts"
import { createAskRunner, effectiveHeard, type AttendTarget, type ShorterPending, type TellOpts } from "./ask-run.ts"
import { sortsThroughGod } from "./additions.ts"
import { afterLanding, REPAIR_TITLE, repairGoal } from "./after.ts"
import { canCut, hasSplit, nextOrder, orderShifts, readSplit, splitChatMessage, tooBig, type ParsedSplit } from "./campaign.ts"
import { cleanQuest, due, sweepOld } from "./cleanup.ts"
import { asksOwner, HOUR, ownerTime, replacedWhy, spent as minutesOf, nextHour, stillWriting, writeTime } from "./clock.ts"
import { saidSoFar } from "./said-so-far.ts"
import { fixLine, readCommandFixes, withCommands, type CommandFix } from "./command-fix.ts"
import { git, type Git } from "./git.ts"
import { blames, due as illDue, mark, well } from "./ill.ts"
import { godFailed, godStep, wish } from "./god.ts"
import { probe } from "./going.ts"
import { ended, heard } from "./hear.ts"
import { scoutFiles } from "./history.ts"
import { homeTick, recordPlan } from "./home.ts"
import { alike, brief, cleanPath, delivered, heroFor, known, knows, overlap, rested, setField, speak, tavernFor, touches } from "./leaders.ts"
import { canRun, modelList } from "./catalog.ts"
import { decideLine, type LineQuest, isActiveState } from "./line.ts"
import * as liveTry from "./live-try.ts"
import { apart as partAgain, bringBack, takeBack } from "./takeback.ts"
import { trying } from "./tryout.ts"
import { bringFiles } from "./files.ts"
import { allow, clearLimits, LIMIT, limitHit, noServer, pick, spent, type Wait, allowedFor, atLimit } from "./models.ts"
import { angelRoom, pictures, taskRoom } from "./proof.ts"
import { doubleOf, SURE, touched } from "./near.ts"
import * as prompts from "./prompts.ts"
import { apart, joinInto } from "./same.ts"
import { proofLine } from "./proven.ts"
import { changesHome, checksAll, collectQuestProofs, endProof, formatProofs, hasRequiredTaskProof, mergeProve, mergeQuestProofs, OLD_MAIN, planProofProblems, proofText, prove, proveKey, readProve, startFirst, lightShop } from "./proving.ts"
import { hide } from "./secret.ts"
import { expireHeldQuestions, settleStep, stopSettleRuns } from "./settle.ts"
import { leftBehind } from "./behind.ts"
import { leaves, whyHere } from "./spread.ts"
import { rentWait } from "./rent-money.ts"
import { agentsFit, forgetWaiting, place, run, takes, type Ran, clearFirstClaim, reserve } from "./servers.ts"
import { questsWait, shopFree, shopSpare, shopWait, takeShop, began, waits as shopWaits, shopFullest } from "./shop.ts"
import { line as statusLine, inferStuckCause, lookOnly, needsYou, openWait, say, WAIT_PLACE, type SayOpts } from "./status.ts"
import { all, get, newId, remove, save } from "./store.ts"
import { clearedCaseHelp, clearQuestHelp, clockMayReplace, formatOwnerAnswer, isCaseStillActive, maybeOpenTwiceCase, onQuestStuck, OVERRIDE_LINE, recordLostTasks, slowWatchTick, stepIsHeld, stuckHelp, stuckTick, twiceResetMark, twiceStepKey } from "./stuck.ts"
import * as t3 from "./t3.ts"
import { joinAllWhy, pickRiders, rideWhy, riderFaults, type Car } from "./train.ts"
import { turns, turnWhy, type Clash, type Turn } from "./turn.ts"
import { blame, bestOwner, halves, JOIN_ALL, OWN, readJoin, type Joined, type Owner } from "./together.ts"
import { readTouched, unsureNotice } from "./touched.ts"
import { lookUndo, type UndoLater, rememberRange, type UndoRange } from "./undo.ts"
import type { FailCause, Finding, Happened, MergeFrom, Project, Proof, Prove, Quest, QuestHelp, QuestState, Run, Server, Shot, StepKind, StuckCause, Task, Tier, Undo, UndoFound } from "./types.ts"
import { classifyWait, failBackoffMs, nextQuestWait, questFailStore, taskFailStore, tellChat, tellCleanupStopped, waitsTick, waitTiming, type FailStore } from "./waits.ts"
import { validateSigilChoice } from "./web/game/sigil/catalogue.ts"
import { fitAddText } from "./cite.ts"
import { giveBack as giveTryBack } from "./tries.ts"
import { todosDue } from "./todos.ts"
import { AFTER_LIVE, collect, isLeftover, LEFT, leftGoal, leftTitle, leftWords, makesNone } from "./leftovers.ts"
import { extractBlock, forbiddenSmall, limitModelOf, normalizePath, parseNameStatusZ, withEffort } from "./small.ts"
import { splitModel } from "./model-list.ts"
import { label } from "./model-words.ts"
import { rulesOf } from "./taught.ts"
import { choose, fitModels } from "./teach.ts"
import { buildsOnNumbers, canMarkFirst, firstGroup, markFirstPlan, orderGroup, syncFirstPlan } from "./first.ts"
import { reviewDecision, reviewPlanProblem, reviewProblem, scoutsOnly } from "./review-only.ts"

export { git, type Git } from "./git.ts"
export { wish } from "./god.ts"
export { tellChat } from "./waits.ts"
export { buildsOnNumbers } from "./first.ts"

const TICK_MS = 1_500
const LOOK_MS = 2_500
/** A thread that has just been written to can look finished before it began. */
const QUIET_MS = 60_000
const LOST_MS = 180_000
const TRIES = 3
const TASK_TRIES = 2
const TASK_MERGES = 4
/** So many finished quests are compiled and tested together at most: more would make it hard to find the guilty one. */
const TOGETHER_MOST = 6
const ROUNDS = 3
/** Ichor itself goes live at most once in this time while tests run. */
export const RELEASE = { everyMs: 5 * 60_000 }
/** A Leader may wait for so many open quests that the wish did not name. */
const WAITS_MOST = 3
const ROUNDS_MOST = 6
/** A single slow test of one quest held up the workshop for all the others for minutes (25 December 2026). */
export const TEST_MOST = { seconds: 240 }
/** So often the shared test may fail before it is said that it does not get on. */
const TEST_ROUNDS = 6
export const FINDING_MAX = 50_000
export const FINDINGS_MAX = 100
export const PLAN_TOTAL_MAX = 80_000
export const PLAN_TASKS_MAX = 20
const EVENTS = 400
const MEASURING = "The servers are being measured."
const REPORT_MAX = 20_000
const REPORT_CUT = "\n\n**Cut here: the report was longer.**"
const BEFORE_MAX = 60_000

/** Timings for watching a live deployment; replaceable in trials. */
export const liveTiming = { pollMs: 10_000, waitMs: 30 * 60_000 }
/** Timings for retrying pre-"Go live" diff reading on Git failures; replaceable in tests. */
export const noticeTiming = { baseMs: 2_000, maxMs: 60_000, tries: 4 }

/** Fields that types.ts does not name. The store keeps them with the rest of the document. */
export type Kept = Quest & {
  rest?: prompts.Rest
  /** Work taken back before this quest was repaired. */
  earlier?: UndoRange[]
  /** The notes that it was made from. */
  notes?: string[]
  learned?: { memory: string[]; skills: { name: string; text: string }[] }
  helped?: string[]
  /** What the judge found, round by round. */
  found?: string[]
  /** Leaders or judges that gave nothing usable. */
  tries?: number
  /** How many Leaders and judges were started. It names their branches, so a start repeated after a crash finds the first one. */
  starts?: number
  /** The Leader has its points and is free; then the threads and branches are cleared away. */
  closed?: boolean
  cleaned?: boolean
  /** Quest numbers this quest waited behind before starting. */
  waited?: number[]
  /** Every thread ever started for this quest, so parked refs go away at the end. */
  threads?: string[]
  /** Main moved while this quest was open; merged early in working(). */
  moved?: { at: number; by?: string }
  /** Left from the time of the short helper check. A quest that still has it goes on to the test before going live. */
  short?: { judged: string; by?: Run; tries?: number; checks?: number; commit?: string; files?: { shared: string[]; quest: string[]; main: string[] } }
  /** When this quest was admitted to start working. */
  began?: number
  resuming?: boolean
  /** Untouched quest branch must be brought to newest main before the first task starts. */
  resetBranch?: boolean
  /** Joined commit for which quest.proofs already passed, avoiding repeated joins and proof runs. */
  provedCommit?: string
  /** Joined commit that already passed the fast-lane forbidden-place check. */
  smallChecked?: string
  /** The exact version that was compiled and tested, and the quests that were in it. */
  tested?: { commit: string; tree: string; ref?: string; with: number[] }
  /** What a test that runs now is made of. After a restart of Ichor the same version is tested on, and what was finished counts. */
  trying?: { join: string; commits: string; server?: string }
  /** It is finished and clashes with main. It is joined once, when it has the turn. */
  clash?: Clash
  /** It has the turn: until it is live nothing lands that would clash with it. */
  turn?: Turn
  /** It rides on the branch of this quest and goes live together with it. */
  ride?: number
  /** It left a train, or the train was too slow: now it goes alone. */
  noRide?: boolean
  /** Its branch goes back to this commit, because the quests that were joined into it left. */
  unjoin?: string
  /** Rounds in which only the shared test failed. They are no verdict of the Angel, so they do not count towards giving up. */
  testRounds?: number
  /** Tests that were wrong themselves and were put right, in the words of those who did it. The Angel looks at exactly these. */
  testsRighted?: string[]
  /** The Leader or the Angel was replaced once because it took too long. */
  slow?: { leader?: boolean; judge?: boolean; /** The Angel of a small quest was asked for its answer. */ told?: boolean; /** What the Leader that took too long had found. */ said?: string }
  /** The version that the Angel passed. When only a join with main came after it, the Angel looks at that join alone. */
  passed?: string
  /** It failed together with others, so it is tried by itself before it goes live. */
  alone?: boolean
  /** True once the current Leader was told once that files from another open quest cannot be waited for. */
  absentAsked?: boolean
  /** Pending shorter() feedback saved when a Leader tool question interrupted it. */
  retryShorter?: ShorterPending
}
/** `seen` marks the answer that was there before the thread was written to, so it is not read as the new one. */
export type KeptRun = Run & { seen?: string }
export type KeptTask = Task & {
  /** It was given to another agent once because it took too long. */
  slow?: boolean
  /** Goes on in the thread of the part that it repairs, while others repair other failures. */
  together?: boolean
  /** Extra proof entries named by the agent, proven together with `prove`. */
  agentProve?: Prove[]
  /** Commit (or quest-branch head for a branchless tester) that is ready to go on the quest's branch. */
  proved?: string
  /** Quest-branch head for proving a tester that pushed no branch. */
  proofTarget?: string
  /** A repair of what the shared test found, not of what the Angel found. */
  tested?: boolean
  /** True on Ichor-created tasks where the agent must name proof (an added wish). */
  needsProof?: boolean
  /** Pictures named by the builder, taken over before settling the thread. */
  shots?: { file: string; what: string }[]
  /** True after a task went back once for a missing picture, so next time it stays state none. */
  picAsked?: boolean
  /** Unusable helper answers for the current commit. */
  checkTries?: number
  /** How many helper checks were started for this task, to name their branches. */
  checkStarts?: number
  /** Send a failed check's or proof's reason back into the builder's own thread when working. */
  retryRun?: boolean
  /** True when the retry reason came from Ichor running the task's proof itself. */
  retryProof?: boolean
  /** Send a merge conflict, or the newer work it asked for, back into the builder's own thread without counting a failed try. */
  retryMerge?: { files: string[]; questBranch: string; need?: string }
  /** It said that it needs work from the main branch and got it. Only once for each task. */
  gotMain?: boolean
  mergeTries?: number
  /** Merge task context (one line about what the other change wanted). */
  merge?: { other?: string }
  /** Commit already verified with git merge-tree before starting a helper check. */
  mergeOk?: string
  /** Total quest words when a repair task was made, so only newer words are shown. */
  wordsAt?: number
  /** Previous run whose unfinished work may be parked, after a limit or lost server. */
  parked?: { thread: string; branch?: string; /** The server it left, why, and its last words, for the one who goes on. */ from?: string; why?: string; said?: string }
  /** How often it changed its server only to make things even. */
  moves?: number
  /** Legacy word counter read once by effectiveHeard for tasks stored before Run.heard existed. */
  wordsHad?: number
}

const message = (e: unknown) => e instanceof Error ? e.message : String(e)
const hash = (s: string) => Bun.hash(s).toString(36)

/** Text of an agent, before it is saved or shown: cut, and without keys. */
export function clean(x: unknown, max = 1_000): string {
  if (typeof x !== "string") return ""
  // Only the key goes: a builder has to be able to read what the Judge found, also when it is about keys.
  return hide(x.trim().slice(0, max * 2)).trim().slice(0, max)
}
export const list = (x: unknown, most: number): any[] => Array.isArray(x) ? x.slice(0, most) : []
const texts = (x: unknown, most: number, max: number) => list(x, most).map(v => clean(v, max)).filter(Boolean)

export const tasksOf = (q: Quest) => all("task").filter(t => t.quest === q.id).sort((a, b) => a.n - b.n)

function firstSentence(text: string): string {
  const line = clean(text, 600).split(/\r?\n/).map(s => s.trim()).find(Boolean) ?? ""
  if (!line) return ""
  const m = /^.+?(?:[.!?](?=\s|$)|[。！？])/.exec(line)
  return (m ? m[0] : line).trim()
}

/** What was built, when the judge did not say: the first sentence of each done task that changed something. */
export function builtFrom(tasks: Task[]): string | undefined {
  let out = ""
  for (const t of tasks) {
    if (t.state !== "done" || t.role === "scout" || !t.summary) continue
    let s = firstSentence(t.summary)
    if (!s) continue
    if (!/[.!?…。！？]$/.test(s)) s = s.length < 600 ? `${s}.` : `${s.slice(0, 599).trimEnd()}…`
    if (!out) { out = s.slice(0, 600); continue }
    if (out.length + 1 + s.length > 600) break
    out += ` ${s}`
  }
  return out || undefined
}
const branchOf = (q: Quest) => `ichor/q${q.n}`
const fresh = (q: Quest) => get("quest", q.id) as Kept | undefined

type Event = Omit<Happened, "at">

function happened(q: Quest | undefined, ...added: Event[]): Happened[] {
  const now = Date.now()
  const next = added.map(e => {
    const out: Happened = { at: now, what: e.what }
    if (e.n !== undefined) out.n = e.n
    if (e.who) out.who = e.who
    if (e.server) out.server = e.server
    if (e.model) out.model = e.model
    if (e.cause) out.cause = e.cause
    if (e.step) out.step = e.step
    if (e.from) out.from = e.from
    if (e.why) { const w = clean(e.why, 300); if (w) out.why = w }
    return out
  })
  return [...(q?.events ?? []), ...next].slice(-EVENTS)
}

/** Whatever clears or replaces `why` clears `wants` too, unless the new wait sets it; ending a wait clears `wait`. */
function writeQuest(now: Kept, change: Partial<Kept>, ...events: Event[]): Kept {
  let next: Partial<Kept> = "why" in change && !("wants" in change) ? { wants: undefined, ...change } : change
  const endsWait = ("why" in change && !change.why)
    || change.anyway === true
    || (change.state !== undefined && ["asking", "push?", "going", "delivered", "stopped", "stuck", "paused"].includes(change.state))
    || events.some(e =>
      e.what === "on" || e.what === "stopped" || e.what === "delivered" || e.what === "stuck"
      || e.what === "paused" || e.what === "resumed" || e.what === "go" || e.what === "pushing",
    )
  if (endsWait && !("wait" in change)) next = { wait: undefined, ...next }
  const ending = next.state === "delivered" || next.state === "stopped"
  const merged: Partial<Kept> = ending && (now.first !== undefined || now.firstFor !== undefined || next.first !== undefined || next.firstFor !== undefined)
    ? { ...next, first: undefined, firstFor: undefined }
    : next
  const saved = save("quest", { ...now, ...merged, ...(now.small && merged.resuming && { resuming: undefined }), ...(events.length && { events: happened(now, ...events) }) } as Kept) as Kept
  if (ending) {
    if (now.first !== undefined) {
      for (const o of all("quest") as Kept[]) {
        if (o.id !== now.id && o.project === now.project && o.firstFor === now.n) {
          save("quest", { ...o, firstFor: undefined } as Kept)
        }
      }
      clearFirstClaim(now.id)
    } else if (now.firstFor !== undefined) {
      for (const o of all("quest") as Kept[]) {
        if (o.id !== now.id && o.project === now.project && o.n === now.firstFor && o.first?.with.includes(now.n)) {
          save("quest", { ...o, first: { ...o.first, with: o.first.with.filter(n => n !== now.n) } } as Kept)
        }
      }
    }
  }
  return saved
}

/** A step only writes while the quest is as it found it: what a person did meanwhile stays. */
function move(from: Quest, change: Partial<Kept>, ...events: Event[]): Kept | undefined {
  const now = fresh(from)
  if (now?.state !== from.state) return
  return writeQuest(now, change, ...events)
}

function record(q: Quest, ...events: Event[]) {
  const now = fresh(q)
  if (now && events.length) save("quest", { ...now, events: happened(now, ...events) } as Kept)
}

/** Words of the owner that went to one agent only stand with the quest too. */
export function keepWords(id: string, text: string) {
  const q = get("quest", id) as Kept | undefined, last = q?.events?.at(-1), why = clean(text, 300)
  if (!q) return
  let words = q.words
  let wordsCut = q.wordsCut
  if (!q.words?.includes(text)) {
    const allWords = [...(q.words ?? []), text]
    const cut = Math.max(0, allWords.length - 30)
    words = cut > 0 ? allWords.slice(cut) : allWords
    if (cut > 0) wordsCut = (q.wordsCut ?? 0) + cut
  }
  if (words !== q.words || last?.what !== "added" || last.why !== why) writeQuest(q, { words, ...(wordsCut !== undefined && { wordsCut }) }, { what: "added", why })
}

/** Records a preparing step before git or agent startup, avoiding duplicates and leaving open waits untouched. */
function stepEvent(q: Quest | string, step: StepKind, n?: number) {
  const now = typeof q === "string" ? get("quest", q) as Kept | undefined : fresh(q)
  if (!now || openWait(now).open) return
  const last = now.events?.at(-1)
  if (last?.what === "step" && last.step === step && last.n === n) return
  save("quest", { ...now, events: happened(now, { what: "step", step, ...(n !== undefined && { n }) }) } as Kept)
}

function eventsAfterLarge(q: Pick<Quest, "events">): Happened[] {
  const ev = q.events ?? []
  for (let i = ev.length - 1; i >= 0; i--) {
    if (ev[i]!.what === "large") return ev.slice(i + 1)
  }
  return ev
}

function alreadyTaken(q: Quest, who: string) {
  for (const e of [...(q.events ?? [])].reverse()) {
    if (e.what === "stopped" || e.what === "large") return false
    if (e.what === "taken") return e.who === who
  }
  return false
}

const closeWait = (q: Quest): Event[] => openWait(q).open ? [{ what: "on" }] : []

function taskOpen(q: Quest, n: number) {
  for (const e of [...(q.events ?? [])].reverse()) {
    if (e.what === "stopped" || e.what === "resumed" || e.what === "large") return false
    if (e.n === n && (e.what === "begun" || e.what === "done" || e.what === "again" || (e.what === "lost" && e.who === "task"))) return e.what === "begun"
  }
  return false
}

function judgeOpen(q: Quest, round: number) {
  for (const e of [...(q.events ?? [])].reverse()) {
    if (e.what === "stopped" || e.what === "resumed" || e.what === "large" || e.what === "added" || e.what === "passed" || e.what === "back" || ((e.what === "lost" || e.what === "again") && e.who === "judge")) return false
    if (e.what === "judge" && e.n === round) return true
  }
  return false
}

const times = (q: Quest, what: Happened["what"]) => (q.events ?? []).filter(e => e.what === what).length

const LINE_MAX = 200
const oneLine = (text: string) => text.replace(/\s+/g, " ").trim()

function lookLink(look: string, live?: string): string {
  const s = oneLine(look)
  if (!s) return ""
  if (live && /^(?:\/(?!\/)|#)\S*$/.test(s)) {
    try {
      const u = new URL(live)
      if (u.protocol === "https:") return new URL(s, u.origin).href
    } catch {}
  }
  return s
}

function cutWord(text: string, max: number): string {
  const s = oneLine(text)
  if (!s || s.length <= max) return s
  if (max <= 1) return max === 1 ? "…" : ""
  const head = s.slice(0, max - 1)
  if (/\s/.test(s[max - 1]!)) return `${head.trimEnd()}…`
  const sp = head.lastIndexOf(" ")
  return `${(sp > 0 ? head.slice(0, sp) : head).trimEnd()}…`
}

function statusOpts(q: Quest, p = get("project", q.project)): SayOpts {
  return {
    ask: p?.push === "ask",
    live: !!p?.live,
    archived: !!p?.archived,
    title: n => all("quest").find(o => o.project === q.project && o.n === n)?.title,
  }
}

function short(q: Quest, p = get("project", q.project)) {
  const sentence = statusLine(say(q, tasksOf(q), statusOpts(q, p)))
  const head = `Quest ${q.n}: `
  const sep = " — "
  const title = oneLine(q.title)
  const titleRoom = LINE_MAX - head.length - sep.length - sentence.length
  if (title && titleRoom >= 12) return `${head}${cutWord(title, titleRoom)}${sep}${sentence}`
  const full = title ? `${head}${cutWord(title, 40)}${sep}${sentence}` : `${head}${sentence}`
  return cutWord(full, LINE_MAX)
}

function fitSentences(text: string, max: number): string {
  const s = oneLine(text)
  if (!s || s.length <= max) return s
  const parts = s.split(/(?<=[.!?])\s+|(?<=[。！？])\s*/).map(p => p.trim()).filter(Boolean)
  if (parts.length > 1) {
    let out = ""
    for (const p of parts) {
      const next = out ? `${out} ${p}` : p
      if (next.length > max) break
      out = next
    }
    if (out) return out
  }
  return cutWord(s, max)
}

const plainLine = (x: unknown) => fitSentences(clean(x), 90)

export function readSigil(x: unknown): NonNullable<NonNullable<Quest["plan"]>["sigil"]> | undefined {
  if (!x || typeof x !== "object" || Array.isArray(x)) return undefined
  const rec = x as { subject?: unknown; act?: unknown; ground?: unknown }
  const subject = clean(rec.subject, 60)
  const act = clean(rec.act, 60)
  const ground = clean(rec.ground, 60)
  if (!subject || !act || !ground) return undefined
  const v = validateSigilChoice({ subject, act, ground })
  return v.ok ? { subject: v.subject, act: v.act, ground: v.ground } : undefined
}

const cutText = (text: string, max: number) => text.length <= max ? text : `${text.slice(0, max - 1).trimEnd()}…`
const suggestions = (x: unknown) => list(x, 8).map(s => ({ title: clean(s?.title, 120), goal: clean(s?.goal, 2_000) })).filter(s => s.title && s.goal)

/** The last scout answers; what the others said stands beside it. */
function reportOf(tasks: Task[]): Quest["report"] {
  const done = tasks.filter(t => t.state === "done")
  const last = done.filter(t => !done.some(o => o.after.includes(t.n))).at(-1)
  if (!last) return
  const parts = done.filter(t => t !== last).map(t => ({ title: t.title, ...(t.run?.model && { model: t.run.model }), text: t.summary ?? "" }))
  return { short: clean(last.result, 160) || cutText(firstSentence(last.summary ?? ""), 160), text: last.summary ?? "", suggests: last.suggests ?? [], ...(parts.length && { parts }) }
}

/** Delivery message: line 1 is what is new, line 2 is proofLine(), line 3 is where to try it (omitted if none). Each <= 200 chars. */
export function deliveryMessage(
  q: Pick<Quest, "n" | "title" | "built" | "look" | "proofs" | "asked" | "report">,
  tasks: Task[] = [],
  opts?: string | { from?: string; live?: string },
): string {
  const from = typeof opts === "string" ? opts : opts?.from
  const live = typeof opts === "string" ? undefined : opts?.live
  const ws = from ? oneLine(from) : ""
  const head = `${ws ? `${ws}: ` : ""}Quest ${q.n} is delivered: `
  const built = oneLine(q.built ?? "") || oneLine(builtFrom(tasks) ?? "") || oneLine(q.title)
  const room = LINE_MAX - head.length
  const line1 = room > 1 ? `${head}${fitSentences(built, room)}` : cutWord(`${head}${built}`, LINE_MAX)
  const line2 = q.report ? "The full report is in the quest." : cutWord(proofLine(q as Quest, tasks), LINE_MAX)
  const look = lookLink(q.look ?? "", live)
  const line3 = look ? cutWord(look, LINE_MAX) : ""
  return line3 ? `${line1}\n${line2}\n${line3}` : `${line1}\n${line2}`
}

function about(q: Quest, key: string, text: string, detail = "", n = 0, media?: string[]) {
  const cur = fresh(q) ?? (q as Kept)
  const seq = Math.max(n, (cur.noticeSeq ?? 0) + 1)
  save("quest", { ...cur, noticeSeq: seq } as Kept)
  tellChat(`${key}-${cur.id}-${cur.starts ?? 0}-${seq}-${hash(detail || text)}`, cur.project, text, {
    quest: cur.id,
    ...(media?.length && { media }),
  })
}

function stuck(q: Quest, why: string, cause: StuckCause, change: Partial<Kept> = {}, ...before: Event[]) {
  if (q.state === "stuck") return
  const now = fresh(q)
  if (!now || now.state !== q.state) return
  if (now.help?.case) clearQuestHelp(now.id)
  const trimmedWhy = why.slice(0, 2_000)
  // What is live and broken is a question to the owner, and nothing for the God to repair.
  const help = stuckHelp.on && !change.broke ? onQuestStuck({ ...now, ...change, state: "stuck", why: trimmedWhy }, cause) : undefined
  const next = move(q, { ...change, ...(help && { help }), godNote: undefined, state: "stuck", why: trimmedWhy }, ...before, { what: "stuck", cause, why })
  if (next && next.help?.state !== "looking" && next.help?.state !== "waiting") {
    about(next, "stuck", short(next), why, times(next, "stuck"))
  }
}

/** Attributes a main-branch conflict to another quest when one moved main or delivered while this quest was open. */
function mainFrom(q: Kept): MergeFrom {
  if (/^Quest \d+\b/i.test(q.moved?.by ?? "")) return "quest"
  if (all("quest").some(o => o.project === q.project && o.id !== q.id && o.state === "delivered" && !o.report && (o.ended ?? o.pushed ?? o.at) >= q.at)) return "quest"
  return "other"
}

// --- Threads ---

type Pause = { at: number; runCount?: number; text: string }
type LookEntry = { at: number; look: t3.Look; started: number; lost?: number; empty?: number; pause?: Pause; refused?: number }
const sending = new Map<string, Promise<unknown>>()
const looks = new Map<string, LookEntry>()
/** A turn can end in the middle of the work, and T3 Code begins the next one by itself. Without the asked answer an end counts only after this. */
export const pauseTiming = { ms: QUIET_MS, lookMs: LOOK_MS, lostMs: LOST_MS }
export type Seen = t3.Look & { lost?: boolean }
export type WaitAnswer = {
  /** Whether `text` holds the asked answer for this role. */
  answer: (text: string) => boolean
  /** Stores an updated Run (mark before/after asking). Returns false when the run is no longer current. */
  keep: (r: KeptRun) => boolean
  /** While true, hold any new question until the quest works again. */
  paused?: () => boolean
}

/** Looks at a thread, not more often than needed. A server that does not answer for a while is no failure yet. Only the God uses this, because a person waits; the others go through `patientAnswer()`. */
export async function patient(r: KeptRun): Promise<Seen> {
  const now = Date.now(), last = looks.get(r.thread)
  const busy = (l?: t3.Look): Seen => ({ text: "", link: r.link, ...l, state: "busy" })
  if (sending.has(r.thread)) return busy()
  if (last && now - last.at < LOOK_MS && !heard(r)) return busy(last.look)
  let look: t3.Look
  try { look = await t3.look(r) } catch (e) { return { state: "failed", text: "", link: r.link, why: message(e), lost: true } }
  if (sending.has(r.thread)) return busy()
  const empty = look.state === "done" && !look.text ? last?.empty ?? now : undefined
  const lost = look.state === "unknown" ? last?.lost ?? now : undefined
  looks.set(r.thread, { at: now, look, started: r.started, lost, empty })
  if (lost) return now - lost > LOST_MS ? { ...look, state: "failed", lost: true, why: `${r.server} did not answer for three minutes.` } : busy(look)
  if (empty && now - Math.max(r.started, empty) < QUIET_MS) return busy(look)
  // The same words as before the last message: the new answer is not there yet.
  const sameTurn = r.seenCount === undefined || look.runCount === undefined || look.runCount <= r.seenCount
  if (look.state === "done" && sameTurn && r.seen && hash(look.text) === r.seen && now - r.started < QUIET_MS) return busy(look)
  if (look.state !== "busy") looks.delete(r.thread)
  return look
}

/**
 * Like `patient()`, but a turn that finishes without the asked answer waits a quiet time, asks once in the same thread,
 * and waits the quiet time again before counting the loss. One clock covers empty and in-between answers alike.
 * A question the server refuses is asked again, and after the patience of a silent server the server counts as lost.
 */
export async function patientAnswer(r: KeptRun, opts: WaitAnswer): Promise<Seen> {
  const now = Date.now()
  const rawLast = looks.get(r.thread)
  const last = rawLast?.started === r.started ? rawLast : undefined
  const busy = (l?: t3.Look): Seen => ({ text: "", link: r.link, ...l, state: "busy" })
  if (sending.has(r.thread)) return busy()
  if (last && now - last.at < pauseTiming.lookMs && !heard(r)) return busy(last.look)
  let look: t3.Look
  try { look = await t3.look(r) } catch (e) { return { state: "failed", text: "", link: r.link, why: message(e), lost: true } }
  if (sending.has(r.thread)) return busy()
  const at = Date.now()
  if (look.state === "unknown") {
    const lost = last?.lost ?? at
    looks.set(r.thread, { at, look, started: r.started, lost, pause: last?.pause, refused: last?.refused })
    return at - lost > pauseTiming.lostMs
      ? { ...look, state: "failed", lost: true, why: `${r.server} did not answer for three minutes.` }
      : busy(look)
  }
  if (look.state === "failed" || look.state === "asks" || limitHit(look)) {
    looks.delete(r.thread)
    return look
  }
  const sendingArrived = r.asked?.state === "sending"
    && r.asked.count !== undefined
    && look.runCount !== undefined
    && look.runCount > r.asked.count
  if (look.state === "busy") {
    looks.set(r.thread, { at, look, started: r.started })
    if (sendingArrived) opts.keep({ ...r, asked: { ...r.asked!, state: "sent" } })
    return look
  }
  let curRun: KeptRun = r
  if (sendingArrived) {
    const upgraded: KeptRun = { ...r, asked: { ...r.asked!, state: "sent" } }
    if (opts.keep(upgraded)) curRun = upgraded
  }
  const sameTurn = curRun.seenCount === undefined || look.runCount === undefined || look.runCount <= curRun.seenCount
  const staleSeen = sameTurn && !!curRun.seen && hash(look.text) === curRun.seen
  if (opts.answer(look.text)) {
    if (staleSeen && at - curRun.started < pauseTiming.ms) {
      looks.set(r.thread, { at, look, started: r.started })
      return busy(look)
    }
    looks.delete(r.thread)
    return look
  }
  const resumeSend = curRun.asked?.state === "sending"
  const textHash = look.text ? hash(look.text) : ""
  const progressed = !!last?.pause && (
    textHash !== last.pause.text
    || (look.runCount !== undefined && last.pause.runCount !== undefined && look.runCount > last.pause.runCount)
  )
  const pause: Pause = !last?.pause || progressed
    ? { at, runCount: look.runCount, text: textHash }
    : { at: last.pause.at, runCount: look.runCount ?? last.pause.runCount, text: textHash }
  if (!resumeSend && at - pause.at < pauseTiming.ms) {
    looks.set(r.thread, { at, look, started: r.started, pause })
    return busy(look)
  }
  if (curRun.asked?.state === "sent") {
    looks.delete(r.thread)
    return look
  }
  if (opts.paused?.()) {
    looks.set(r.thread, { at, look, started: r.started, pause })
    return busy(look)
  }
  const count = curRun.asked?.count ?? look.runCount
  const marked: KeptRun = { ...curRun, asked: { state: "sending", count, since: curRun.asked?.since ?? curRun.started } }
  if (!opts.keep(marked)) return busy(look)
  try {
    await tellRun(marked, () => prompts.askAnswer(), next => {
      const sent: KeptRun = { ...next, asked: { state: "sent", count, since: marked.asked!.since } }
      if (!opts.keep(sent)) void halt(sent)
    })
    return busy(look)
  } catch (e) {
    console.warn("Could not ask thread for answer:", message(e))
    const failed = Date.now(), refused = last?.refused ?? failed
    if (failed - refused > pauseTiming.lostMs) {
      looks.delete(r.thread)
      return { ...look, state: "failed", lost: true, why: `${r.server} did not take the question for three minutes.` }
    }
    looks.set(r.thread, { at: failed, look, started: r.started, pause, refused })
    return busy(look)
  }
}

/** When the time of a run began: to be asked for its answer gives it no new time. */
const runSince = (r: KeptRun) => r.asked?.since ?? r.started

/** Writes into a thread that runs or ran, one message after the other. `keep` stores the run before anybody looks again. */
export function tellRun(r: Run, text: () => Promise<string> | string, keep: (r: KeptRun) => void, opts?: TellOpts): Promise<boolean> {
  const next = (sending.get(r.thread) ?? Promise.resolve()).catch(() => {}).then(async () => {
    const before = await t3.look(r)
    if (opts?.guardAsk) {
      if (before.state === "asks" || before.state === "unknown" || before.state === "failed") {
        looks.delete(r.thread)
        return false
      }
      if (before.state === "done" && !limitHit(before) && hasUnreadAsk(opts.guardAsk, t3.answer(before.text))) {
        looks.delete(r.thread)
        return false
      }
    }
    const body = await text()
    if (!body) return false
    await t3.send(r, body, opts)
    looks.delete(r.thread)
    keep({
      ...r,
      asked: undefined,
      started: Date.now(),
      ended: undefined,
      seen: before.state === "asks" ? undefined : (before.text ? hash(before.text) : undefined),
      seenCount: before.runCount,
    } as KeptRun)
    return true
  })
  sending.set(r.thread, next)
  return next.finally(() => { if (sending.get(r.thread) === next) sending.delete(r.thread) })
}

// Both may throw at once, when the server is gone.
/** A thread that is done stays open in the group of its quest. All of them are settled together when the quest is over (cleanup.ts). */
const settle = async (_: Run) => {}
const halt = (r: Run) => Promise.resolve().then(() => t3.stop(r)).then(() => {}, e => console.error("A thread could not be stopped:", message(e)))
const over = (r: Run, link = r.link): Run => ({ ...r, link, ended: Date.now() })
const serverOf = (r: Run): Server | undefined => get("server", r.server)

/** Puts the files of a message on a server, and says where. Agents have no key to fetch them themselves. */
export async function bring(s: Server | undefined, ids: string[] | undefined): Promise<string> {
  return bringFiles(s, ids)
}

const pickFor = (p: Project, tier: Tier, q?: Quest, wanted?: string, instead?: Partial<Record<Tier, string>>, fit?: string[], avoid?: string[]) =>
  pick(p, tier, { wanted, own: q?.own, instead: instead ?? q?.instead, fit, avoid })

/** The models that the owner's rules give for a task, so that start, parked work and the wait shown agree. */
const fitFor = (p: Project, t: Pick<Task, "title" | "brief">) => fitModels(rulesOf(p), `${t.title} ${t.brief}`, modelList().models, allowedFor(p, "party"))

/** The models that wrote the quest, which its Angel should not be. */
const builtWith = (quest: string) => [...new Set(all("task").filter(t => t.quest === quest && t.role !== "scout" && t.run?.model).map(t => splitModel(t.run!.model).key))]

/** Puts the history of this workspace's quests on a scout's server, and says where. */
async function bringHistory(s: Server, q: Quest): Promise<string> {
  const quests = all("quest").filter(o => o.project === q.project)
  const paths: string[] = []
  for (const [name, text] of Object.entries(scoutFiles(quests, all("task")))) {
    const r = await run(s, `set -e; umask 077; d="$HOME/ichor/history/$ID"; mkdir -p "$d"; cat > "$d/.part$$"; mv "$d/.part$$" "$d/$NAME"; echo "$d/$NAME"`, { ID: q.project, NAME: name }, text, 60_000).catch((e): Ran => ({ ok: false, out: "", err: message(e) }))
    if (!r.ok) return "\nThe history of the earlier quests could not be copied to you; go on without it."
    paths.push(`- ${r.out.trim().split("\n").at(-1)}`)
  }
  return `\nThe history of this workspace's quests, to read when it helps:\n${paths.join("\n")}`
}

/** Starts an agent of a tier where there is room, or says why it waits. */
export async function agent(p: Project, tier: Tier, quest: string | undefined, x: { title: string; base: string; branch: string; media?: string[]; model?: string; effort?: string; instead?: Partial<Record<Tier, string>>; fit?: string[]; avoid?: string[]; n?: number; extra?: (s: Server) => Promise<string>; message: (files: string, extra?: string) => string }): Promise<Run | Wait> {
  if (get("project", p.id)?.archived) return { wait: "This workspace is archived." }
  const q = quest ? get("quest", quest) : undefined
  if (q?.reviewOnly && tier === "judge") {
    stuck(q, scoutsOnly, "plans")
    return { wait: scoutsOnly }
  }
  const m = pickFor(p, tier, q, x.model, x.instead, x.fit, x.avoid)
  if ("wait" in m) return m
  const pickedModel = m.model
  const runModel = x.effort ? withEffort(pickedModel, x.effort) : pickedModel
  // An Angel starts browsers and tests, so it goes to a rented machine that is awake and has cores left. All others stay at home.
  const fullest = tier === "judge" ? shopFullest(p)?.id : undefined
  // The look at a small one is short, so it stays where the repository is: a new machine needed 72 seconds to begin.
  const angel = tier === "judge" && !q?.small ? place(p, quest, m.model, sv => sv.id === fullest && canRun(sv, m.model), true) : undefined
  const s = angel && !("full" in angel) ? angel : place(p, quest, m.model, sv => canRun(sv, m.model))
  if ("full" in s) return { wait: s.none ? noServer(m.model) : s.full, ...(s.cause && { cause: s.cause }), ...(s.cause === "owner" && { owner: true }) }
  let hold: (() => void) | undefined = reserve(s.id, x.title)
  if (quest && x.n === undefined) {
    const cur = get("quest", quest) as Kept | undefined
    if (cur && (cur.wait || cur.why)) move(cur, { why: undefined }, ...closeWait(cur))
  }
  try {
    const here = whyHere(s)
    if (quest) stepEvent(quest, "start", x.n)
    const files = await bring(s, x.media)
    const extra = await x.extra?.(s)
    if (get("project", p.id)?.archived) return { wait: "This workspace is archived." }
    try {
      const starting = t3.start(s, p, { title: x.title, base: x.base, branch: x.branch, model: runModel, message: x.message(files, extra) })
      hold(); hold = undefined
      const r = await starting
      const run: Run = runModel !== pickedModel ? { ...r, picked: pickedModel, here } : { ...r, here }
      if (get("project", p.id)?.archived) {
        await halt(run)
        return { wait: "This workspace is archived." }
      }
      return run
    } catch (e) {
      if (blames(s.id, p.id, quest, message(e))) return { wait: `${s.id} could not start it. It goes to another server.`, cause: "room" }
      if (!LIMIT.test(message(e))) throw e
      spent(pickedModel, message(e))
      const next = pickFor(p, tier, quest ? get("quest", quest) : undefined, x.model, x.instead, x.fit, x.avoid)
      return "wait" in next ? next : { wait: `The model ${pickedModel} has reached its limit.`, cause: "limit" }
    }
  } finally {
    hold?.()
  }
}

const taskWaits = new Map<string, Wait>()
const sameWants = (a: Quest["wants"], b: Quest["wants"]) =>
  a === b || (!!a && !!b && a.tier === b.tier && a.model === b.model && a.models.length === b.models.length
    && a.models.every((x, i) => x.model === b.models[i]?.model && x.until === b.models[i]?.until))
const sameWait = (q: Quest, w: Wait) => q.why === w.wait && sameWants(q.wants, w.wants)

/** What a working quest still waits for across its tasks: a model choice comes before full servers or git. */
function currentWait(p: Project, q: Quest): Wait | undefined {
  if (q.state !== "working") return
  const tasks = tasksOf(q) as KeptTask[]
  const done = (n: number) => tasks.find(t => t.n === n)?.state === "done"
  let owner: Wait | undefined
  for (const t of tasks) {
    if (t.state === "waiting" && t.after.every(done)) {
      if (stepIsHeld(q, "task", t.n)) continue
      const m = pickFor(p, "party", q, t.model, undefined, (t as KeptTask).merge ? undefined : fitFor(p, t))
      if ("wait" in m) {
        if (m.wants) return m
        owner ??= m
      }
    }
  }
  if (owner) return owner
  for (const t of tasks) {
    if (t.state === "done" || t.state === "stuck") { taskWaits.delete(t.id); continue }
    const w = taskWaits.get(t.id)
    if (w) return w
  }
}

function wait(q: Quest | undefined, w: Wait | string, taskId?: string) {
  if (!q || get("project", q.project)?.archived) return
  const x: Wait = typeof w === "string" ? { wait: w, owner: false } : w
  // Right after a start nothing is known yet, which is nothing to show.
  if (x.wait.endsWith(MEASURING)) return
  if (taskId) taskWaits.set(taskId, x)
  const now = fresh(q)
  if (!now) return
  const p = get("project", now.project)
  const chosen = p && now.state === "working" ? currentWait(p, now) ?? x : x
  const info = classifyWait(now, chosen, get("settings", "main"))
  const wState = nextQuestWait(now, info)
  const cur = openWait(now)
  const ev: Event[] = !cur.open || cur.cause !== chosen.cause
    ? [{ what: "waits", ...(chosen.cause && { cause: chosen.cause }), why: chosen.wait }]
    : []
  if (sameWait(now, chosen) && !ev.length && !wState.changed && now.wait) return
  move(now, { why: chosen.wait, wants: chosen.wants, wait: wState.wait, waitSeq: wState.waitSeq }, ...ev)
}

// --- Git ---
// Git helpers live in src/git.ts and are re-exported above.

const GIT_AUTH = /permission denied|authentication failed|could not read username|repository not found/i

/** A Git wait gets cause "owner" when the error is about rights, sign-in, or no allowed server; offline own servers become "room"; other Git errors stay "git". */
export function gitWait(err: string): Wait {
  if (err === MEASURING) return { wait: MEASURING }
  if (/allows no server that is on/i.test(err)) return { wait: err, cause: "owner", owner: true }
  if (/no own server(?: that this workspace may use)? answers/i.test(err)) return { wait: "No server answers.", cause: "room" }
  const owner = GIT_AUTH.test(err)
  return { wait: `Git waits: ${err}`, cause: owner ? "owner" : "git", ...(owner && { owner: true }) }
}

// --- Posting and steering ---

export function post(p: Project, x: { title: string; goal: string; words?: string[]; whole?: number; media?: string[]; by?: string; hero?: string; notes?: string[]; campaign?: Quest["campaign"]; after?: number[]; part?: Quest["part"]; fault?: string; small?: boolean; wished?: number }): Quest {
  const n = 1 + Math.max(0, ...all("quest").map(q => q.n)), at = Date.now()
  const small = x.small === true && !x.hero
  const after = x.after?.length
    ? [...new Set(x.after.filter(k => Number.isInteger(k) && k > 0 && k !== n))].sort((a, b) => a - b)
    : undefined
  const whole = typeof x.whole === "number" && Number.isInteger(x.whole) && x.whole > 0
    ? Math.min(x.whole, x.words?.length ?? 0)
    : undefined
  const q = save("quest", {
    id: newId(), n, project: p.id,
    ...(x.campaign && { campaign: x.campaign }),
    ...(after?.length && { after }),
    ...(whole && { whole }),
    ...(x.part && { part: x.part }),
    ...(x.fault && { fault: x.fault }),
    title: x.title.trim().slice(0, 120) || "Quest", goal: x.goal.trim().slice(0, 8_000),
    words: x.words, media: x.media, by: x.by, hero: x.hero, notes: x.notes,
    ...(small && { small: true }), ...(x.wished !== undefined && { wished: x.wished }),
    state: "posted", round: 1, at, clock: { from: at }, events: [{ at, what: "posted" }],
  } as Kept)
  // A Leader takes it at once (or a small quest enters the fast lane). When that fails, the engine tries again.
  try { return claim(p, q) ?? q } catch (e) { console.error("No Leader took quest", n, message(e)); return q }
}

function claim(p: Project, q: Quest) {
  const now = (fresh(q) ?? q) as Kept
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
  return move(q, { hero: hero.id, state: nextState, resuming: resuming || undefined, why: undefined }, ...ev)
}

function lastTryBranch(q: Quest): string | undefined {
  return tasksOf(q).filter(t => t.run?.branch).at(-1)?.run?.branch
}

/** Leaves the fast lane cleanly and hands the quest to the normal planning flow. */
function leaveLane(q: Kept, why: string, branch?: string) {
  const now = fresh(q)
  if (!now || now.state === "delivered" || now.state === "stopped") return
  const tasks = tasksOf(now) as KeptTask[]
  const runs = [now.leader, now.judge, now.short?.by, ...tasks.flatMap(t => [t.run, t.check])].filter((r): r is Run => !!r)
  const threadIds = [...new Set([...(now.threads ?? []), ...runs.map(r => r.thread), ...tasks.flatMap(t => t.parked ? [t.parked.thread] : [])])]
  for (const r of runs) void (r.ended ? settle(r) : halt(r))
  const tryBranch = branch || tasks.filter(t => t.run?.branch).at(-1)?.run?.branch
  for (const t of tasks) {
    taskWaits.delete(t.id)
    remove("task", t.id)
  }
  for (const k of [...fails.keys()]) if (k.includes(now.id)) fails.delete(k)
  const reason = clean(why, 1_500) || "Left the fast lane."
  const paused = now.state === "paused"
  writeQuest(
    now,
    {
      small: undefined,
      smallChecked: undefined,
      plan: undefined,
      leader: undefined,
      judge: undefined,
      short: undefined,
      commit: undefined,
      tip: undefined,
      provedCommit: undefined,
      tested: undefined,
      trying: undefined,
      slow: undefined,
      passed: undefined,
      alone: undefined,
      rest: undefined,
      files: undefined,
      findings: undefined,
      found: undefined,
      left: undefined,
      ready: undefined,
      began: undefined,
      resetBranch: undefined,
      behind: undefined,
      behindStuck: undefined, behindStopped: undefined,
      waited: undefined,
      replanned: undefined,
      lostTasks: undefined,
      advice: undefined,
      moved: undefined,
      onto: undefined,
      proofs: undefined,
      asked: undefined,
      evidence: undefined,
      built: undefined,
      look: undefined,
      learned: undefined,
      shots: undefined,
      absentAsked: undefined,
      tries: 0,
      merges: 0,
      round: 1,
      why: undefined,
      large: { why: reason, ...(tryBranch && { branch: tryBranch }), at: Date.now() },
      ...(threadIds.length && { threads: threadIds }),
      ...(paused ? { state: "paused", before: "planning" } : { state: "planning", before: undefined }),
    },
    ...closeWait(now),
    { what: "large", why: clean(reason, 300) },
    ...(paused ? [] : [{ what: "step" as const, step: "branch" as const }]),
  )
}

function addTask(q: Quest, x: Pick<Task, "title" | "brief" | "role" | "done_means" | "files" | "held" | "prove"> & { after?: number[]; merge?: { other?: string }; wordsAt?: number; needsProof?: boolean; tested?: boolean }): KeptTask {
  const tasks = tasksOf(q), n = 1 + Math.max(highestTask(q, tasks), ...tasks.map(t => t.n))
  if (reviewDecision(fresh(q) ?? q, tasks) && x.role !== "scout") {
    stuck(q, scoutsOnly, "plans")
    throw new Error(scoutsOnly)
  }
  const after = x.after ?? (x.role === "repair" ? [] : tasks.map(t => t.n))
  return save("task", { id: `${q.id}-${n}`, quest: q.id, n, ...x, after, state: "waiting", tries: 0 } as KeptTask) as KeptTask
}

function addRepairTask(q: Kept, problems: string[], x: { title?: string; files?: string[]; merge?: boolean; other?: string; tested?: boolean; owner?: KeptTask } = {}): KeptTask {
  const t = addTask(q, {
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
  if (!run) return t
  // The one who wrote it knows it best, and goes on in the same thread.
  const effRun = effectiveHeard(x.owner, over(run))
  return save("task", { ...t, run: effRun, model: x.owner!.model, rule: x.owner!.rule, retryRun: true, together: true, why: problems.join("\n\n") } as KeptTask) as KeptTask
}

function leftProblems(q: Kept): string[] {
  if (!q.left?.findings.length) return []
  const byN = new Map((q.findings ?? []).map(f => [f.n, f.text]))
  return q.left.findings.map(n => byN.get(n)).filter((s): s is string => !!s)
}

function questLine(q: Quest): string {
  const sum = q.plan?.summary ? firstSentence(q.plan.summary) : ""
  const title = clean(q.title, 120)
  return clean(sum && sum.toLowerCase() !== title.toLowerCase() ? `Quest ${q.n}: ${title} — ${sum}` : `Quest ${q.n}: ${title}`, 220)
}

const parseFiles = (out: string, tag = "@file ") =>
  [...new Set(out.split("\n").filter(l => l.startsWith(tag)).map(l => l.slice(tag.length).trim()).filter(Boolean))].slice(0, 40)

function questFilesOf(q: Quest): string[] {
  if (q.files?.length) return q.files
  return tasksOf(q).flatMap(t => t.role === "scout" ? [] : (t.files ?? []))
}

function markMainMoved(p: Project, by?: Quest, label = by && questLine(by)) {
  const at = Date.now()
  const smallFiles = by?.small && by.files ? by.files.map(cleanPath).filter(Boolean) : undefined
  for (const o of all("quest") as Kept[]) {
    if (o.project !== p.id || o.id === by?.id) continue
    if (o.state === "delivered" || o.state === "stopped" || o.state === "going") continue
    if (smallFiles) {
      const theirs = questFilesOf(o).map(cleanPath).filter(Boolean)
      if (!theirs.some(f => smallFiles.some(sf => touches(f, sf)))) continue
    }
    save("quest", { ...o, moved: { at, by: label ?? o.moved?.by } } as Kept)
  }
}

/** Many pushes in a row are taken in together: the first at once, the others a minute later. */
const TOGETHER_MS = Number(process.env.ICHOR_TOGETHER_MS ?? 60_000)
const marked = new Map<string, number>()
const toMark = new Map<string, ReturnType<typeof setTimeout>>()
/**
 * GitHub says that the main branch of a workspace moved, so its open quests take it in now and not only when they are about to go live.
 * What Ichor pushed itself is known already. While Ichor pushes, it is not clear yet whose commit it is, so that is waited for.
 */
export function mainMoved(project: string, commit: string, subject = "") {
  const p = get("project", project)
  if (!p || p.archived || all("quest").some(q => q.project === project && q.commit === commit)) return
  // Only a push of somebody else takes the place of one that waits here.
  clearTimeout(toMark.get(project))
  toMark.delete(project)
  const wait = busy.has(`land ${project}`) ? 500 : (marked.get(project) ?? 0) + TOGETHER_MS - Date.now()
  if (wait > 0) return void toMark.set(project, setTimeout(() => mainMoved(project, commit, subject), wait))
  marked.set(project, Date.now())
  const words = clean(subject, 180)
  markMainMoved(p, undefined, words ? `main: ${words}` : undefined)
}

function noteAhead(q: Quest, subject: string) {
  const now = fresh(q)
  if (!now || now.state === "delivered" || now.state === "stopped" || now.state === "going") return
  const subj = clean(subject, 180)
  save("quest", { ...now, moved: { at: Date.now(), by: now.moved?.by ?? (subj ? `main: ${subj}` : undefined) } } as Kept)
}

/** Looks at the agent of a step. An end without the asked answer, or a question, waits a quiet time and is asked once. */
function attendLook(r: KeptRun, target: AttendTarget): Promise<Seen> {
  const quest = () => {
    const q = get("quest", target.questId) as Kept | undefined
    return q && !get("project", q.project)?.archived ? q : undefined
  }
  return patientAnswer(r, {
    answer: text => {
      const a = t3.answer<Record<string, unknown>>(text)
      if (!a) return false
      if (hasUnreadAsk(target.who, a)) return true
      if (target.who === "leader") return "tasks" in a || "waits" in a || !!hasSplit(a)
      return typeof a[target.who === "judge" ? "passed" : "done"] === "boolean"
    },
    paused: () => quest()?.state === "paused",
    keep: next => {
      const q = quest()
      if (!q) return false
      const at = q.state === "paused" ? q.before : q.state
      if (target.who === "leader" || target.who === "judge") {
        const cur = q[target.who]
        if (at !== (target.who === "leader" ? "planning" : "judging") || !cur || !unchanged(cur, r)) return false
        save("quest", { ...q, [target.who]: cur.heard === undefined ? next : hear(next, cur.heard) } as Kept)
        return true
      }
      const t = get("task", target.taskId) as KeptTask | undefined, key = target.who === "task" ? "run" : "check"
      const cur = t?.[key]
      if (at !== "working" || t?.state !== "running" || !cur || !unchanged(cur, r)) return false
      save("task", { ...t, [key]: cur.heard === undefined ? next : hear(next, cur.heard) } as KeptTask)
      return true
    },
  })
}

const askRun = createAskRunner<Kept, KeptTask>({
  patient: attendLook, tellRun, bring, halt, settle, over, fresh, tasksOf, serverOf,
  wakeQuest: id => wakeQuest(id),
  wakeTask: (questId, taskId) => wakeTask(questId, taskId),
  clearLook: thread => { looks.delete(thread) },
  clearTaskWait: id => { taskWaits.delete(id) },
  branchOf, hash, message, quietMs: QUIET_MS,
})
const { attend, keepSlot, keepSendBack, handleToolAsk, handleSendBackAsking, handleShorterAsking, tickQuest } = askRun

/** Writes added words into a thread that no step of its own feeds, which is the Angel. */
function intoThread(q: Quest, r: Run, text: string, keep: (r: Run) => void) {
  tellRun(r, async () => prompts.steer(text, await bring(serverOf(r), q.media)), keep, { guardAsk: "judge" })
    .catch(e => console.error(`Quest ${q.n}: a thread did not get the message:`, message(e)))
}
const keepJudge = (q: Quest) => (r: Run) => {
  if (get("project", q.project)?.archived) return void halt(r)
  const now = fresh(q)
  if (now?.judge?.thread === r.thread) save("quest", { ...now, judge: r })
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
    stopSettleRuns(q)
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

/** The words of a quest with one more, the newest 30. What was cut away stays counted. */
function withWord(q: Quest, text: string): Pick<Quest, "words" | "part" | "wordsCut" | "whole"> {
  const kept = { ...(q.part && { part: q.part }), ...(q.wordsCut !== undefined && { wordsCut: q.wordsCut }) }
  if (q.words?.includes(text)) return { words: q.words, ...kept }
  const all_ = [...(q.words ?? []), text], dropped = Math.max(0, all_.length - 30)
  return { words: all_.slice(dropped), ...kept, ...(q.whole && { whole: Math.max(0, q.whole - dropped) || undefined }), ...(dropped && { wordsCut: (q.wordsCut ?? 0) + dropped }), ...(q.part && { part: { ...q.part, words: Math.max(0, q.part.words - dropped) } }) }
}

/**
 * What a person adds to a quest. It reaches the agents at once, stays with the quest, and the judge checks it.
 * A quest that is over gets a follow-up. Gives back the quest that now holds the words.
 */
export function add(quest: Quest, text: string, media?: string[], x: { by?: string; change?: string; note?: boolean } = {}): Quest {
  const q = fresh(quest), p = q && get("project", q.project)
  if (!q || !p) return quest
  if (p.archived) throw new Error("This workspace is archived. Bring it back first.")
  text = fitAddText(hide(text).trim(), 20_000)
  if (!text) return q
  if (q.state === "delivered" || q.state === "stopped" || q.state === "pushing" || q.state === "going") {
    const campaign = q.campaign
      ? { ...q.campaign, order: nextOrder(all("quest").filter(o => o.project === p.id), q.campaign.id) }
      : undefined
    return post(p, {
      title: q.title,
      goal: `A follow-up to quest ${q.n} "${q.title}", which ${q.state === "pushing" ? "is on its way to the main branch" : q.state === "going" ? "is going live" : q.state === "stopped" && q.undo ? "was taken back" : `is ${q.state}`}: ${text}`,
      words: [text],
      media,
      by: x.by ?? q.by,
      ...(campaign && { campaign }),
    })
  }
  const askedCase = q.state !== "stuck" && q.help?.case && q.help.state === "asked" && isCaseStillActive(q, q.help.case)
    ? q.help.case
    : undefined
  const askedQuestion = !!askedCase || (q.state === "stuck" && q.help?.state === "asked" && !!q.help.question)
  const sender = x.by ? get("user", x.by) : undefined
  const isNote = !!x.note || sender?.role === "guest"
  if (askedQuestion && isNote) {
    const name = oneLine(sender?.name ?? "").slice(0, 60).trim() || "a member"
    const word = !x.note && sender?.role === "guest" ? `Note from ${name}: ${text}` : text
    const allMedia = media?.length ? [...new Set([...(q.media ?? []), ...media])] : q.media
    const last = q.events?.at(-1)
    const events = last?.what === "added" && last.why === clean(text, 300) && last.who === x.by
      ? q.events
      : happened(q, { what: "added", why: text, ...(x.by && { who: x.by }) })
    const next = save("quest", { ...q, ...withWord(q, word), media: allMedia, events, passed: undefined } as Kept) as Kept
    if (next.state !== "paused") {
      if (next.leader && !next.leader.ended) wakeQuest(next.id)
      for (const t of onlyTouched(q, next, `${text}\n${x.change ?? ""}`)) wakeTask(next.id, t.id)
      if (next.judge && !next.judge.ended && !openQuestionForThread(next, next.judge.thread) && !unsentAnswerForThread(next, next.judge.thread)) intoThread(next, next.judge, word, keepJudge(next))
    }
    return next
  }
  if ((q.state === "stuck" || askedCase) && q.help?.question) text = formatOwnerAnswer(q.help.question, text)
  clearQuestHelp(q.id)
  const allMedia = media?.length ? [...new Set([...(q.media ?? []), ...media])] : q.media
  const last = q.events?.at(-1)
  const events = last?.what === "added" && last.why === clean(text, 300) ? q.events : happened(q, { what: "added", why: text, ...(x.by && { who: x.by }) })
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
  const base: Kept = { ...q, reviewOnly: reviewDecision(q, tasksOf(q)), ...withWord(q, text), media: allMedia, events, help: nextHelp, passed: undefined }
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
  if (at === "stuck") {
    const tasks = tasksOf(q)
    for (const t of tasks) if (t.state !== "done") resetTaskForRetry(t as KeptTask)
    const leftTexts = base.reviewOnly ? [] : leftProblems(q)
    if (leftTexts.length) addRepairTask(base, leftTexts, { files: q.left?.files })
    if (tasks.length && tasks.every(t => t.state === "done")) addTask(base, added(text, base))
    const next = writeQuest(base, { state: "posted", resuming: undefined, leader: tasks.length || leftTexts.length ? q.leader : undefined, absentAsked: undefined, cutAsked: undefined, retryShorter: undefined, judge: undefined, short: undefined, round: 1, merges: 0, found: [], left: undefined, tries: 0, replanned: undefined, lostTasks: undefined, advice: undefined, help: undefined, godNote: undefined, pushed: undefined, commit: undefined, provedCommit: undefined, stepFails: undefined, finishFails: undefined, why: undefined, clock: nextHour(q.clock) })
    closeQuestions(next, "Trying the quest again.")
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
      const next = writeQuest(base, { ...to("working"), ...(resuming && { resuming: true }), judge: undefined, short: undefined, why: undefined })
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
function onlyTouched(before: Quest, after: Quest, about: string): KeptTask[] {
  const running = (tasksOf(after) as KeptTask[]).filter(t => t.state === "running" && t.run && !t.run.ended)
  const reached = touched(running, about)
  for (const t of running) {
    const run = effectiveHeard(t, t.run!)
    if (!reached.some(x => x.id === t.id) && !unheard(before, run).length) save("task", { ...t, run: hear(run, wordsTotal(after)) } as KeptTask)
  }
  return reached
}

function added(text: string, { reviewOnly, small }: Quest) {
  const x = { title: "Add what was asked for", brief: `This was added to the quest after the other tasks:\n${text}` }
  return reviewOnly
    ? { ...x, role: "scout" as const, done_means: "The report also answers what was added." }
    : { ...x, role: "builder" as const, done_means: "What was added is there, and the checks of the repository pass.", ...(!small && { needsProof: true }) }
}

function keptParked(t: KeptTask, parkWork = false): KeptTask["parked"] {
  if (parkWork && t.run?.branch) return { thread: t.run.thread, branch: t.run.branch }
  if (t.parked) return t.parked
  if (t.run?.branch && t.why === "It ended without a result.") {
    return { thread: t.run.thread, branch: t.run.branch }
  }
  return undefined
}

export type ResetTaskOpts = {
  /** Continue from the task's own pushed branch or parked work. */
  parkWork?: boolean
  /** Guidance appended under OVERRIDE_LINE when not already in the brief. */
  repairText?: string
  /** Optional replacement party model. */
  model?: string
}

/** Shared reset for one task: tries 0, waiting, optionally keeping its pushed/parked work, override text and model. */
export function resetTaskForRetry(task: KeptTask, opts: ResetTaskOpts = {}): KeptTask {
  const t = (get("task", task.id) as KeptTask | undefined) ?? task
  if (t.run) void (t.run.ended ? settle(t.run) : halt(t.run))
  if (t.check) void (t.check.ended ? settle(t.check) : halt(t.check))
  taskWaits.delete(t.id)
  const repairText = opts.repairText?.trim() || ""
  const nextBrief = repairText && !t.brief.includes(repairText)
    ? `${t.brief}\n\n${OVERRIDE_LINE}\n${repairText}`
    : t.brief
  const parked = keptParked(t, opts.parkWork)
  const nextModel = opts.model || t.model
  return save("task", {
    ...t,
    brief: nextBrief,
    ...(nextModel && { model: nextModel }),
    // A model that the owner chose was chosen by no rule.
    ...(nextModel !== t.model && { rule: undefined, stands: undefined }),
    state: "waiting",
    tries: 0,
    tried: undefined,
    why: undefined,
    stepFails: undefined,
    commit: undefined,
    base: undefined,
    proofTarget: undefined,
    proofs: undefined,
    proved: undefined,
    agentProve: undefined,
    picAsked: undefined,
    checked: undefined,
    notes: undefined,
    shots: undefined,
    result: undefined,
    checkTries: 0,
    checkStarts: 0,
    retryRun: undefined,
    retryProof: undefined,
    retryMerge: undefined,
    mergeTries: 0,
    parked,
    run: t.run && (t.run.ended ? t.run : over(t.run)),
    check: t.check && (t.check.ended ? t.check : over(t.check)),
  } as KeptTask) as KeptTask
}

export type ReopenOpts = {
  clearHelp?: boolean
  keepReplanned?: boolean
  parkStuck?: boolean
  repairText?: string
  cause?: StuckCause
  model?: { tier: "party" | "judge"; model: string }
  forSmaller?: string
  wholeQuest?: boolean
  help?: QuestHelp
}

/** Shared reopening logic used by both owner Try again and the God's stuck-quest repairs. */
export function reopenQuest(p: Project, quest: Kept, opts: ReopenOpts = {}) {
  const q = fresh(quest)
  if (!q) return
  clearLimits()
  for (const t of tasksOf(q)) taskWaits.delete(t.id)
  goingState.delete(q.id)
  for (const k of [...fails.keys()]) if (k.includes(q.id)) fails.delete(k)

  const helpUpdate = {
    ...(opts.clearHelp ? { help: undefined, advice: undefined, godNote: undefined, twiceReset: undefined } : opts.help ? { help: opts.help } : {}),
    stepFails: undefined,
    finishFails: undefined,
  }
  // Whoever starts it again gives it a new hour. With the old one it would end again at once.
  const set = (change: Partial<Kept>, ...events: Event[]) => writeQuest(q, { clock: nextHour(q.clock), ...change }, ...events)

  if (q.pushed && q.commit) {
    if (p.live) set({ ...helpUpdate, state: "going", pushed: Date.now(), resuming: undefined, broke: undefined, backWanted: undefined, ended: undefined, why: undefined, closed: false, cleaned: false, cleanup: undefined }, { what: "resumed" }, { what: "pushing" })
    else {
      if (opts.clearHelp || opts.help) writeQuest(q, helpUpdate)
      deliver(p, fresh(q) ?? q)
    }
    closeQuestions(q, "Trying the quest again.")
    return
  }

  if (opts.forSmaller) {
    for (const t of tasksOf(q)) if (t.state !== "done") {
      if (t.run && !t.run.ended) void halt(t.run)
      if (t.check && !t.check.ended) void halt(t.check)
    }
    const reset = set({
      ...helpUpdate,
      state: "planning",
      advice: opts.wholeQuest ? prompts.SMALLER + opts.forSmaller : opts.forSmaller,
      ...(opts.wholeQuest && {
        round: 1, testRounds: 0, merges: 0, found: [], asked: undefined, passed: undefined,
        trying: undefined, tested: undefined, clash: undefined, alone: undefined, slow: undefined,
      }),
      leader: undefined,
      absentAsked: undefined,
      retryShorter: undefined,
      cutAsked: undefined,
      judge: undefined,
      short: undefined,
      provedCommit: undefined,
      resuming: undefined,
      tries: 0,
      ended: undefined,
      why: undefined,
      closed: false,
      cleaned: false,
      cleanup: undefined,
    }, { what: "resumed" }, { what: "step", step: "branch" })
    closeQuestions(reset, "Trying the quest again.")
    return
  }

  const tasks = tasksOf(q) as KeptTask[]
  const cause = opts.cause ?? inferStuckCause(q)
  const repairText = opts.repairText?.trim() || ""
  const withOverride = (brief: string) =>
    repairText && !brief.includes(repairText) ? `${brief}\n\n${OVERRIDE_LINE}\n${repairText}` : brief

  const planUpdate = opts.model?.tier === "judge"
    ? {
        ...(q.plan ? { plan: { ...q.plan, judge: opts.model.model } } : {}),
        instead: { ...q.instead, judge: opts.model.model },
      }
    : {}

  const review = reviewDecision(q, tasks)
  const leftTexts = review ? [] : leftProblems(q)
  const openTasks = tasks.filter(t => t.state !== "done")
  const repairFiles = q.left?.files?.length ? [...new Set([...(q.files ?? []), ...q.left.files])] : undefined

  if (!review && opts.parkStuck && (cause === "rounds" || leftTexts.length > 0)) {
    const problems = leftTexts.length ? leftTexts : (repairText ? [repairText] : [])
    if (problems.length) {
      const rt = addRepairTask(q, problems, { files: q.left?.files })
      const nextBrief = leftTexts.length ? withOverride(rt.brief) : rt.brief
      const nextModel = opts.model?.tier === "party" ? opts.model.model : rt.model
      if (nextBrief !== rt.brief || nextModel !== rt.model) {
        save("task", { ...rt, brief: nextBrief, ...(nextModel && { model: nextModel }), ...(nextModel !== rt.model && { rule: undefined, stands: undefined }) } as KeptTask)
      }
    }
    const afterTasks = tasksOf(q)
    const resuming = afterTasks.length > 0 && !hasLiveAgent({ ...q, leader: undefined, judge: undefined }, afterTasks)
    const reset = set({
      ...helpUpdate,
      ...planUpdate,
      ...(repairFiles && { files: repairFiles }),
      state: "posted",
      leader: q.leader,
      retryShorter: undefined,
      judge: undefined,
      short: undefined,
      provedCommit: undefined,
      round: Math.max(q.round, ROUNDS) + 1,
      merges: 0,
      left: undefined,
      tries: 0,
      starts: (q.starts ?? 0) + 1,
      pushed: undefined,
      resuming: resuming || undefined,
      behind: undefined,
      behindStuck: undefined,
      behindStopped: undefined,
      ended: undefined,
      why: undefined,
      closed: false,
      cleaned: false,
      cleanup: undefined,
    }, { what: "resumed" })
    closeQuestions(reset, "Trying the quest again.")
    claim(p, fresh(reset) ?? reset)
    return
  }

  for (const t of openTasks) {
    const isStuck = !!opts.parkStuck && t.state === "stuck"
    resetTaskForRetry(t, {
      parkWork: isStuck,
      repairText: isStuck ? repairText : undefined,
      model: opts.model?.tier === "party" ? opts.model.model : undefined,
    })
  }

  let createdTask = false
  if (!opts.parkStuck && leftTexts.length) {
    addRepairTask(q, leftTexts, { files: q.left?.files })
    createdTask = true
  } else if (!review && opts.parkStuck && !openTasks.length && repairText) {
    const rt = addRepairTask(q, [repairText], { title: "Repair from the God" })
    if (opts.model?.tier === "party") save("task", { ...rt, model: opts.model.model, rule: undefined, stands: undefined } as KeptTask)
    createdTask = true
  }

  const afterTasks = tasksOf(q)
  const clearBegan = !opts.keepReplanned && !afterTasks.some(t => t.state === "done") && !hasBegun(q, afterTasks)
  const nextRound = opts.keepReplanned ? q.round : 1
  const nextReplanned = opts.keepReplanned ? q.replanned : undefined
  const nextBegun = (!clearBegan && q.began !== undefined) || hasBegun({ ...q, round: nextRound, replanned: nextReplanned }, afterTasks)
  const resuming = afterTasks.length > 0 && nextBegun && !hasLiveAgent({ ...q, leader: undefined, judge: undefined }, afterTasks)
  const reset = set({
    ...helpUpdate,
    ...planUpdate,
    ...(repairFiles && { files: repairFiles }),
    state: "posted",
    leader: afterTasks.length || leftTexts.length || createdTask ? q.leader : undefined,
    absentAsked: undefined,
    retryShorter: undefined,
    cutAsked: undefined,
    judge: undefined,
    short: undefined,
    provedCommit: undefined,
    round: nextRound,
    merges: 0,
    ...(opts.keepReplanned ? {} : { found: [], replanned: undefined, lostTasks: undefined }),
    left: undefined,
    tries: 0,
    starts: (q.starts ?? 0) + 1,
    pushed: undefined,
    resetBranch: undefined,
    ...(clearBegan && { began: undefined }),
    resuming: resuming || undefined,
    behind: undefined,
    behindStuck: undefined,
    behindStopped: undefined,
    ended: undefined,
    why: undefined,
    closed: false,
    cleaned: false,
    cleanup: undefined,
  }, { what: "resumed" })
  closeQuestions(reset, "Trying the quest again.")
  claim(p, fresh(reset) ?? reset)
}

export function act(quest: Quest, what: "go" | "push" | "stop" | "pause" | "resume" | "again" | "anyway" | "first" | "change" | "say" | "model" | "later" | "make" | (string & {}), text = "", by?: string): { note?: string } | void {
  const q = fresh(quest), p = q && get("project", q.project)
  if (!q || !p) return
  if (p.archived) throw new Error("This workspace is archived. Bring it back first.")
  text = hide(text).trim().slice(0, what === "say" ? 20_000 : 8_000)
  const set = (change: Partial<Kept>, ...events: Event[]) => writeQuest(q, change, ...events)
  const dropWaits = () => { for (const t of tasksOf(q)) taskWaits.delete(t.id) }
  if (what === "go" && q.state === "asking") {
    const goTasks = tasksOf(q)
    const resuming = (q.began !== undefined || hasBegun(q, goTasks)) && !hasLiveAgent(q, goTasks)
    set({ state: "working", ...(q.ready === undefined && { ready: Date.now() }), ...(resuming && { resuming: true }), why: undefined }, ...closeWait(q), { what: "go" })
  }
  else if (what === "push" && q.state === "push?") set({ state: "pushing", why: undefined }, ...closeWait(q), { what: "pushing" })
  else if (what === "stop" && q.state !== "delivered" && q.state !== "stopped") {
    clearQuestHelp(q.id)
    dropWaits()
    goingState.delete(q.id)
    const why = q.state === "going" ? `It is on ${p.branch}; stopped waiting for it to go live.` : undefined
    const stopped = set({ state: "stopped", resuming: undefined, before: undefined, behind: undefined, behindStuck: undefined, behindOwner: undefined, behindStopped: undefined, resetBranch: undefined, help: undefined, advice: undefined, godNote: undefined, twiceReset: undefined, stepFails: undefined, finishFails: undefined, ended: Date.now(), why, closed: false, cleaned: false, cleanup: undefined }, { what: "stopped", ...(why && { why }) })
    stopSettleRuns(stopped)
    closeQuestions(stopped, "The quest was stopped.")
  } else if (what === "pause" && ["posted", "planning", "asking", "working", "judging", "push?"].includes(q.state)) {
    if (q.help?.case) clearQuestHelp(q.id)
    const paused = set({ state: "paused", before: q.state, ...(q.help?.case && { help: clearedCaseHelp(q.help) }) }, { what: "paused" })
    stopSettleRuns(paused)
  }
  else if (what === "resume" && q.state === "paused") {
    clearLimits(); dropWaits()
    const target = q.before ?? "working"
    const nextStep: Event[] = target === "planning" && !q.leader ? [{ what: "step", step: "branch" }]
      : target === "judging" && !q.judge ? [{ what: "step", step: "join" }]
      : target === "pushing" ? [{ what: "step", step: "send" }]
      : []
    const tasks = tasksOf(q)
    const resuming = isActiveState({ state: target, replanned: !!q.replanned })
      && (q.began !== undefined || hasBegun(q, tasks)) && !hasLiveAgent(q, tasks)
    const resumed = set({ state: target, resuming: resuming || undefined, before: undefined, stepFails: undefined, why: undefined }, ...closeWait(q), { what: "resumed" }, ...nextStep)
    tickQuest(resumed)
    wakeQuest(resumed.id)
    if (resumed.state === "working") {
      for (const t of tasksOf(resumed)) if (t.state === "running") wakeTask(resumed.id, t.id)
    }
  }
  // What was taken back comes back only with words about what to repair, never the usual way.
  else if (what === "again" && q.undo) throw new Error("Say what has to be repaired.")
  else if (what === "again" && (q.state === "stuck" || q.state === "stopped")) {
    clearQuestHelp(q.id)
    if (q.joined !== undefined) apart(q)
    reopenQuest(p, fresh(q) as Kept, { clearHelp: true })
  } else if (what === "back" && q.state === "stuck" && q.broke) {
    // Everything that went live as this version goes back with it.
    for (const o of all("quest") as Kept[]) if (o.project === q.project && o.state === "stuck" && o.broke && o.commit === q.commit) writeQuest(o, { state: "going", backWanted: true, why: "It is being taken back.", ended: undefined, closed: false, cleaned: false, cleanup: undefined }, { what: "resumed" })
  } else if (what === "back") takeItBack(q, text)
  else if (what === "join") {
    const into = all("quest").find(o => o.project === p.id && o.n === Number(text))
    if (into) joinInto(q, into, o => act(o, "stop"))
  } else if (what === "later" && (q.state === "going" || q.state === "delivered") && q.laterQuest === undefined) {
    if (leftWords([q]).length) makeLeft(p, [q])
  } else if (what === "make" && q.state === "delivered" && q.report) {
    const i = /^\d$/.test(text) ? Number(text) : -1
    const s = q.report.suggests[i]
    if (!s || s.quest !== undefined) return
    // What an open quest surely wants already goes into it. Nobody is asked here, so a doubt makes a quest of its own.
    const open = all("quest").filter(o => o.project === p.id && o.id !== q.id && ["posted", "planning", "asking", "working"].includes(o.state))
    const near = doubleOf(s, open, SURE)?.q
    const made = near ? add(near, `${s.title}: ${s.goal}`, undefined, { note: true }) : post(p, { title: s.title, goal: `${s.goal}\n\nSuggested by quest ${q.n} ("${q.title}").`, words: [s.goal], by: q.by, hero: q.hero })
    set({ report: { ...q.report, suggests: q.report.suggests.map((o, n) => n === i ? { ...o, quest: made.n } : o) } })
  } else if (what === "anyway" && restOf(q)) {
    return { note: `This is the rest of quest ${restOf(q)!.n} and needs its code. It begins by itself as soon as that is live.` }
  } else if (what === "anyway" && !q.anyway && q.state !== "delivered" && q.state !== "stopped") {
    set({ anyway: true }, ...closeWait(q))
  } else if (what === "first" && canMarkFirst(q)) {
    const { lineQuests, byId } = lineSnapshot()
    const prevMarked = firstGroup(lineQuests).marked?.id
    const plan = markFirstPlan(q.id, lineQuests, Date.now())
    if (plan.changed) {
      for (const u of plan.updates) {
        const cur = byId.get(u.id)
        if (!cur) continue
        save("quest", { ...cur, first: u.first, firstFor: u.firstFor } as Kept)
      }
      if (prevMarked && prevMarked !== q.id) clearFirstClaim(prevMarked)
    }
  } else if (what === "model" && q.wants) {
    const chosen = allow(p, q.wants.tier, text)
    if (!chosen) return
    dropWaits()
    for (const k of [...fails.keys()]) if (k.includes(q.id)) fails.delete(k)
    for (const t of tasksOf(q)) if (t.stepFails) save("task", { ...t, stepFails: undefined })
    set({ instead: { ...q.instead, [q.wants.tier]: chosen }, stepFails: undefined, why: undefined }, ...closeWait(q))
  } else if (what === "change" && q.state === "asking" && text) add(q, text, undefined, { by })
  else if (what === "say" && text) {
    if (sortsThroughGod(q) && !q.help?.question) {
      const writer = by
        ?? all("user").find(u => u.role === "owner")?.id
        ?? (q.by && get("user", q.by)?.role !== "guest" ? q.by : undefined)
      const note = wish(p, { text, by: writer, about: q.id })
      return { note: note.id }
    }
    add(q, text, undefined, { by })
  }
}

/** Sets or clears a quest's own model for a tier, ending a matching model-choice wait. */
export function setQuestModel(quest: Quest, tier: Exclude<Tier, "god">, chosen: string | null) {
  const q = fresh(quest), p = q && get("project", q.project)
  if (!q || !p) throw new Error("There is no such quest.")
  if (p.archived) throw new Error("This workspace is archived. Bring it back first.")
  if (q.state === "delivered" || q.state === "stopped") throw new Error("This quest is already finished.")
  const own = { ...q.own }
  if (chosen === null) delete own[tier]
  else own[tier] = chosen
  const nextOwn = Object.keys(own).length ? own : undefined
  if (q.wants?.tier === tier) {
    for (const t of tasksOf(q)) taskWaits.delete(t.id)
    for (const k of [...fails.keys()]) if (k.includes(q.id)) fails.delete(k)
    writeQuest(q, { own: nextOwn, why: undefined }, ...closeWait(q))
  } else {
    writeQuest(q, { own: nextOwn })
  }
}

// --- One step of a quest ---

type Plan = { campaign?: unknown; split?: unknown; summary?: unknown; gets?: unknown; sigil?: unknown; field?: unknown; hard?: unknown; tasks?: unknown; tests?: unknown; judge?: unknown; risks?: unknown; assumed?: unknown; ask?: unknown; tavern?: unknown; helped?: unknown; waits?: unknown; rest?: unknown; movedFindings?: unknown; restWait?: unknown }

const fmtNum = (n: number) => n.toLocaleString("en-US")
const measuredLen = (x: unknown) => {
  if (typeof x !== "string") return 0
  const t = x.trim()
  return Math.max(t.length, hide(t).trim().length)
}

/** One line for each plan field, count or total over its limit. What it lets through is never cut later. */
export function planLimits(a: Plan | undefined): string[] {
  if (!a) return []
  const lines: string[] = []
  let total = 0
  const rawTasks = Array.isArray(a.tasks) ? a.tasks : []
  if (rawTasks.length > PLAN_TASKS_MAX)
    lines.push(`tasks: ${fmtNum(rawTasks.length)} tasks, at most ${fmtNum(PLAN_TASKS_MAX)}`)
  for (let i = 0; i < rawTasks.length; i++) {
    const rec = rawTasks[i] && typeof rawTasks[i] === "object"
      ? rawTasks[i] as { n?: unknown; brief?: unknown; done_means?: unknown }
      : undefined
    const rawN = Number(rec?.n)
    const num = Number.isInteger(rawN) && rawN > 0 ? rawN : i + 1
    const brief = measuredLen(rec?.brief)
    total += brief
    if (brief > FINDING_MAX)
      lines.push(`task ${num}, brief: ${fmtNum(brief)} characters, at most ${fmtNum(FINDING_MAX)}`)
    const done = measuredLen(rec?.done_means)
    total += done
    if (done > FINDING_MAX)
      lines.push(`task ${num}, done_means: ${fmtNum(done)} characters, at most ${fmtNum(FINDING_MAX)}`)
  }
  const rawTests = Array.isArray(a.tests) ? a.tests : []
  if (rawTests.length > FINDINGS_MAX)
    lines.push(`tests: ${fmtNum(rawTests.length)} entries, at most ${fmtNum(FINDINGS_MAX)}`)
  for (let i = 0; i < rawTests.length; i++) {
    const len = measuredLen(rawTests[i])
    total += len
    if (len > FINDING_MAX)
      lines.push(`test ${i + 1}: ${fmtNum(len)} characters, at most ${fmtNum(FINDING_MAX)}`)
  }
  const rawAssumed = Array.isArray(a.assumed) ? a.assumed : []
  if (rawAssumed.length > FINDINGS_MAX)
    lines.push(`assumed: ${fmtNum(rawAssumed.length)} entries, at most ${fmtNum(FINDINGS_MAX)}`)
  for (let i = 0; i < rawAssumed.length; i++) {
    const len = measuredLen(rawAssumed[i])
    total += len
    if (len > FINDING_MAX)
      lines.push(`assumed ${i + 1}: ${fmtNum(len)} characters, at most ${fmtNum(FINDING_MAX)}`)
  }
  if (total > PLAN_TOTAL_MAX)
    lines.push(`plan total: ${fmtNum(total)} characters, at most ${fmtNum(PLAN_TOTAL_MAX)}`)
  return lines
}

/** The tasks of a plan, numbered anew (after `after`, keeping `done` numbers valid in `after`), without waits that could never end, ordered when they share a file. */
export function readTasks(x: unknown, p?: Project, x2: { after?: number; done?: number[] } = {}) {
  const offset = x2.after ?? 0
  const done = new Set(x2.done ?? [])
  const raw = list(x, PLAN_TASKS_MAX).flatMap(t => { const title = clean(t?.title, 120), brief = clean(t?.brief, FINDING_MAX); return title && brief ? [{ t, title, brief }] : [] })
  const number = new Map(raw.map((x, i) => [Number(x.t.n), offset + i + 1]))
  const tasks = raw.map(({ t, title, brief }, i) => {
    const n = offset + i + 1
    const named = p ? allow(p, "party", t.model) : undefined
    const chosen = p ? choose(rulesOf(p), { model: named, rule: t.rule }, `${title} ${brief}`, modelList().models, allowedFor(p, "party")) : {}
    const { model, rule, stands } = chosen
    const plain = plainLine(t.plain)
    const prove = readProve(t.proof)
    return {
      n, title, ...(plain && { plain }), brief, role: (["scout", "builder", "tester"] as const).find(r => r === t.role) ?? "builder",
      ...(model && { model }), ...(rule && { rule }), ...(stands && { stands }),
      done_means: clean(t.done_means, FINDING_MAX) || "The brief is met and the checks of the repository pass.",
      ...(prove.length && { prove }),
      files: texts(t.files, 200, 200),
      after: [...new Set(list(t.after, 20).map(a => { const k = Number(a); return done.has(k) ? k : number.get(k) }))].filter((a): a is number => !!a && a !== n),
      held: undefined as { n: number; file: string }[] | undefined,
    }
  })
  const can = new Set<number>(done)
  for (let more = true; more;) {
    more = false
    for (const t of tasks) if (!can.has(t.n) && t.after.every(n => can.has(n))) { can.add(t.n); more = true }
  }
  for (const t of tasks) if (!can.has(t.n)) t.after = t.after.filter(n => can.has(n))

  // Order tasks by what they wait for, ties by number, so adding edges from earlier to later can never make a circle.
  const placed = new Set<number>(done)
  const ordered: typeof tasks = []
  while (ordered.length < tasks.length) {
    const next = tasks.filter(t => !placed.has(t.n) && t.after.every(a => placed.has(a))).sort((a, b) => a.n - b.n)[0]
    if (!next) break
    ordered.push(next)
    placed.add(next.n)
  }

  // Tasks without `files` are not ordered, since nobody can know which files they change; scouts change nothing and are left out.
  const pathsOf = new Map<number, string[]>()
  for (const t of ordered) {
    if (t.role === "scout" || !t.files.length) continue
    const cleaned = [...new Set(t.files.map(cleanPath).filter(f => f && f !== "."))]
    if (cleaned.length) pathsOf.set(t.n, cleaned)
  }
  const sharedPath = (a: number, b: number): string | undefined => {
    const pa = pathsOf.get(a), pb = pathsOf.get(b)
    if (!pa || !pb) return undefined
    for (const x of pa) for (const y of pb) if (touches(x, y)) return x.length >= y.length ? x : y
    return undefined
  }
  const ancestors = new Map<number, Set<number>>()
  for (let j = 0; j < ordered.length; j++) {
    const later = ordered[j]!
    const anc = new Set<number>()
    for (const a of later.after) {
      anc.add(a)
      const prev = ancestors.get(a)
      if (prev) for (const k of prev) anc.add(k)
    }
    if (pathsOf.has(later.n)) {
      const held: { n: number; file: string }[] = []
      for (let i = j - 1; i >= 0; i--) {
        const earlier = ordered[i]!
        if (anc.has(earlier.n)) continue
        const file = sharedPath(earlier.n, later.n)
        if (!file) continue
        later.after.push(earlier.n)
        held.push({ n: earlier.n, file })
        anc.add(earlier.n)
        const prev = ancestors.get(earlier.n)
        if (prev) for (const k of prev) anc.add(k)
      }
      if (held.length) {
        held.sort((a, b) => a.n - b.n)
        later.held = held
      }
    }
    ancestors.set(later.n, anc)
  }
  return tasks
}

const highestTask = (q: Quest, tasks: Task[]) =>
  Math.max(0, ...tasks.map(t => t.n), ...eventsAfterLarge(q).filter(e => e.what === "begun" || e.what === "done" || e.what === "again").map(e => e.n ?? 0))

function describeTried(tasks: KeptTask[]) {
  return tasks.filter(t => t.state === "stuck").map(t => {
    const reasons = t.tried?.length ? t.tried : t.why ? [t.why] : ["failed"]
    const refs = [
      t.run?.branch ? `branch ${t.run.branch}` : "",
      t.parked ? `parked ${t3.parkedRef(t.parked)}` : "",
    ].filter(Boolean)
    const where = refs.length ? ` (${refs.join(", ")})` : ""
    return `Task ${t.n}, ${t.title}${where}: ${reasons.map((r, i) => `try ${i + 1}: ${r}`).join("; ")}`
  }).join("\n").slice(0, 1_800)
}

/** A Leader or a judge that gave nothing to go on with. */
function unusable(q: Kept, tier: "leader" | "judge", r: Run, l: Seen, what: string) {
  void settle(r)
  const clearAsked = tier === "leader" ? { absentAsked: undefined, cutAsked: undefined, retryShorter: undefined } : {}
  if (limitHit(l)) {
    const lm = limitModelOf(r)
    spent(lm, `${l.why ?? ""} ${l.text}`)
    const why = `The model ${lm} has reached its limit.`
    return move(q, { [tier]: undefined, ...clearAsked, why }, { what: "lost", who: tier, server: r.server, model: r.model, cause: "limit", why })
  }
  if (l.lost) {
    leftBehind(r)
    const saved = move(q, { [tier]: undefined, ...clearAsked, why: l.why }, { what: "lost", who: tier, server: r.server, model: r.model, cause: "server", why: l.why })
    if (saved) maybeOpenTwiceCase(saved.id, { step: tier, run: over(r, l.link) })
    return saved
  }
  const tries = (q.tries ?? 0) + 1
  const why = `${what}: ${l.why ?? (clean(l.text, 300) || "it ended without a word")}`
  const lost: Event = { what: "lost", who: tier, server: r.server, model: r.model, cause: "answer", why }
  if (tries < TRIES) {
    const saved = move(q, { [tier]: undefined, ...clearAsked, tries, why }, lost)
    if (saved) maybeOpenTwiceCase(saved.id, { step: tier, run: over(r, l.link) })
  } else stuck(
    q,
    tier === "leader" && q.replanned ? `No new plan came (${why}). Tried before: ${q.replanned.slice(0, 900)}` : why,
    tier === "leader" && q.replanned ? "plans" : "answer",
    { [tier]: over(r, l.link), ...clearAsked, tries: 0 },
    lost,
  )
}

/** The thread is still the one that was looked at, and nobody wrote into it meanwhile. */
const unchanged = (now: Run | undefined, r: Run) => now?.thread === r.thread && now.started === r.started
const withThread = (q: Kept | undefined, thread?: string) => !thread || q?.threads?.includes(thread) ? q?.threads : [...(q?.threads ?? []), thread]
function rememberThread(questId: string, thread?: string) {
  if (!thread) return
  const now = get("quest", questId) as Kept | undefined
  if (now && !now.threads?.includes(thread)) save("quest", { ...now, threads: [...(now.threads ?? []), thread] } as Kept)
}

const sameNums = (a?: number[], b?: number[]) => (a?.length ?? 0) === (b?.length ?? 0) && (a ?? []).every((v, i) => v === b?.[i])
const hasBegun = (q: Quest, tasks = tasksOf(q)) =>
  !!q.replanned || q.round > 1
  || tasks.some(t => t.state !== "waiting" || t.tries > 0 || !!t.run)
  || eventsAfterLarge(q).some(e => e.what === "begun" || e.what === "done")
const hasLiveAgent = (q: Quest, tasks: Task[]) =>
  !!(q.leader && !q.leader.ended) || !!(q.judge && !q.judge.ended)
  || tasks.some(t => (q.state === "paused" || q.state === "stopped" || q.state === "stuck")
    ? t.state === "running" || busy.has(`task ${t.id}`)
    : t.state === "running" && ((!!t.run && !t.run.ended) || (!!t.check && !t.check.ended)))

/** The open quest that this one is the rest of. Without its code there is nothing to go on with, whatever anybody presses. */
const restOf = (q: Quest): Kept | undefined => (all("quest") as Kept[]).find(o => o.project === q.project && o.rest?.quest === q.n && isOpenQuest(o))

function buildOnBlockers(q: Quest, opts: { afterOnly?: boolean } = {}): Quest[] {
  if (q.small) return []
  const fromWords = opts.afterOnly ? [] : buildsOnNumbers(q)
  const fromAfter = (q.after ?? []).filter(n => Number.isInteger(n) && n > 0 && n !== q.n)
  const afterSet = new Set(fromAfter)
  const wordsSet = new Set(fromWords)
  if (!afterSet.size && !wordsSet.size) return []
  return all("quest")
    .filter(o => {
      if (o.project !== q.project || o.id === q.id) return false
      // A Leader cut (part) can replan around a stopped sibling. Explicit dependencies from the God wait for the owner.
      if (!q.part && afterSet.has(o.n)) {
        return o.state !== "delivered" && !((o.state === "stopped" || o.state === "stuck") && !!o.pushed)
      }
      return !o.small && (wordsSet.has(o.n) || afterSet.has(o.n)) && isOpenQuest(o)
    })
    .sort((a, b) => a.n - b.n)
}

function lineSnapshot(): { quests: Kept[]; lineQuests: LineQuest[]; byId: Map<string, Kept>; byProjectN: Map<string, Kept> } {
  const archived = new Set(all("project").filter(p => p.archived).map(p => p.id))
  const tasksByQuest = new Map<string, Task[]>()
  for (const t of all("task")) {
    const arr = tasksByQuest.get(t.quest)
    if (arr) arr.push(t)
    else tasksByQuest.set(t.quest, [t])
  }
  const quests = all("quest") as Kept[]
  const byId = new Map<string, Kept>()
  const byProjectN = new Map<string, Kept>()
  const lineQuests: LineQuest[] = []
  for (const q of quests) {
    byId.set(q.id, q)
    byProjectN.set(`${q.project}:${q.n}`, q)
    const tasks = tasksByQuest.get(q.id) ?? []
    const begun = hasBegun(q, tasks) || q.began !== undefined
    const taskFiles = tasks.flatMap(t => t.role === "scout" ? [] : t.files ?? [])
    const files = q.files?.length || taskFiles.length ? [...new Set([...(q.files ?? []), ...taskFiles])] : undefined
    lineQuests.push({
      id: q.id,
      n: q.n,
      project: q.project,
      state: q.state,
      at: q.at,
      ended: q.ended,
      ready: q.ready,
      pushed: q.pushed,
      files,
      tasks: tasks.length,
      open: tasks.filter(t => t.state !== "done").length,
      hard: q.plan?.hard,
      begun,
      liveAgent: begun && hasLiveAgent(q, tasks),
      resuming: q.resuming,
      replanned: !!q.replanned,
      anyway: q.anyway,
      low: isLeftover(q),
      behind: q.behind,
      buildsOn: q.small || reviewDecision(q, tasks) ? [] : buildsOnNumbers(q),
      after: q.after,
      first: q.first,
      firstFor: q.firstFor,
      archived: archived.has(q.project),
      onlyQuestions: onlyQuestions(q, tasks),
      small: !!q.small,
    })
  }
  return { quests, lineQuests, byId, byProjectN }
}

function holdRoom(q: Kept, now: number) {
  const curWait = openWait(q), place = rentWait(q.project) ?? WAIT_PLACE
  const waitEv: Event[] = !curWait.open || curWait.cause !== "room"
    ? [{ what: "waits", cause: "room", why: place }]
    : []
  const info = classifyWait(q, { wait: place, cause: "room" }, get("settings", "main"))
  const wState = nextQuestWait(q, info, now)
  const keepReset = !!(q.behind?.length || q.resetBranch)
  if (
    q.ready === undefined
    || !!q.behind?.length
    || !!q.behindStuck?.length
    || !!q.behindOwner?.length
    || !!q.behindStopped?.length
    || (keepReset && !q.resetBranch)
    || q.why !== place
    || q.wants
    || waitEv.length
    || wState.changed
    || !q.wait
  ) {
    move(q, {
      ...(q.ready === undefined && { ready: now }),
      ...(keepReset && { resetBranch: true }),
      behind: undefined,
      behindStuck: undefined,
      behindOwner: undefined,
      behindStopped: undefined,
      why: place,
      wait: wState.wait,
      waitSeq: wState.waitSeq,
    }, ...waitEv)
  }
}

/** Refreshes the single "This one first" mark and decides once per tick which unbegun `working` quests may begin and which wait. */
function admitLine(): { orderedGroupIds: string[]; groupIds: Set<string> } {
  const now = Date.now()
  const { lineQuests, byId, byProjectN } = lineSnapshot()
  const sync = syncFirstPlan(lineQuests)
  if (sync.updates.length) {
    const lineById = new Map(lineQuests.map(x => [x.id, x]))
    for (const u of sync.updates) {
      const cur = fresh(byId.get(u.id)!)
      if (!cur) continue
      const saved = save("quest", { ...cur, first: u.first, firstFor: u.firstFor } as Kept) as Kept
      byId.set(saved.id, saved)
      byProjectN.set(`${saved.project}:${saved.n}`, saved)
      const lq = lineById.get(u.id)
      if (lq) { lq.first = u.first; lq.firstFor = u.firstFor }
    }
  }
  if (!sync.markedId) clearFirstClaim()
  const decisions = decideLine(lineQuests, {
    now,
    agentsFit: pid => {
      const p = get("project", pid)
      return p ? agentsFit(p) : 0
    },
  })
  for (const d of decisions) {
    const q = fresh(byId.get(d.id)!)
    if (!q || (!q.resuming && (q.state !== "working" || q.began !== undefined))) continue
    if (d.action === "admit" && q.resuming) {
      move(q, { ...(q.began === undefined && { began: now }), resuming: undefined, behind: undefined, behindStuck: undefined, behindStopped: undefined, why: undefined }, ...closeWait(q))
    } else if (d.action === "admit") {
      const needsReset = !!(q.behind?.length || q.resetBranch || q.moved)
      move(q, {
        began: now,
        ...(q.ready === undefined && { ready: now }),
        ...(needsReset && { resetBranch: true }),
        ...(q.firstFor !== undefined && { firstFor: undefined }),
        behind: undefined,
        behindStuck: undefined,
        behindOwner: undefined,
        behindStopped: undefined,
        why: undefined,
      }, ...closeWait(q))
    } else if (d.action === "named") {
      const blockers = d.blockers.map(n => byProjectN.get(`${q.project}:${n}`)).filter((o): o is Kept => !!o)
      const why = buildsOnWhy(blockers)
      if (blockers.length) holdBehind(q, blockers, { why, recordWaited: true, ...(q.ready === undefined && { ready: now }) })
    } else {
      holdRoom(q, now)
    }
  }
  const orderedGroupIds = sync.groupIds.size
    ? orderGroup(
        lineQuests.filter(x => sync.groupIds.has(x.id)),
        lineQuests,
        (a, b) => a.at - b.at || a.n - b.n,
      ).map(x => x.id)
    : []
  return { orderedGroupIds, groupIds: sync.groupIds }
}

const questNumsText = (nums: number[]) =>
  nums.length === 1 ? `quest ${nums[0]}` : `quests ${nums.slice(0, -1).join(", ")} and ${nums.at(-1)}`

function buildsOnWhy(blockers: Quest[]): string {
  return `Comes after ${questNumsText(blockers.map(o => o.n))}, which it builds on.`
}

function holdBehind(
  q: Kept,
  blockers: Quest[],
  opts: { why: string; ready?: number; recordWaited?: boolean },
) {
  const behind = blockers.map(o => o.n)
  const stuckNums = blockers.filter(o => o.state === "stuck" && (!o.help || o.help.state === "asked")).map(o => o.n)
  const ownerNums = blockers.filter(o => o.state !== "stuck" && needsYou(o)).map(o => o.n)
  const behindStuck = stuckNums.length ? stuckNums : undefined
  const behindOwner = ownerNums.length ? ownerNums : undefined
  const stoppedNums = blockers.filter(o => o.state === "stopped").map(o => o.n)
  const behindStopped = stoppedNums.length ? stoppedNums : undefined
  const waited = opts.recordWaited ? [...new Set([...(q.waited ?? []), ...behind])].sort((a, b) => a - b) : q.waited
  const curWait = openWait(q)
  const waitEv: Event[] = !curWait.open || curWait.cause !== "quest"
    ? [{ what: "waits", cause: "quest", why: opts.why }]
    : []
  const info = classifyWait({ ...q, behind, behindStuck, behindOwner }, { wait: opts.why, cause: "quest" })
  const wState = nextQuestWait(q, info)
  const readyChanged = opts.ready !== undefined && q.ready !== opts.ready
  if (
    readyChanged
    || !sameNums(q.behind, behind)
    || !sameNums(q.behindStuck, behindStuck)
    || !sameNums(q.behindOwner, behindOwner)
    || !sameNums(q.behindStopped, behindStopped)
    || (opts.recordWaited && !sameNums(q.waited, waited))
    || q.why !== opts.why
    || q.wants
    || waitEv.length
    || wState.changed
    || !q.wait
  ) {
    move(q, {
      ...(opts.ready !== undefined && { ready: opts.ready }),
      behind,
      behindStuck,
      behindOwner,
      behindStopped,
      ...(opts.recordWaited && { waited }),
      why: opts.why,
      wait: wState.wait,
      waitSeq: wState.waitSeq,
    }, ...waitEv)
  }
}

const campaignSiblings = (q: Quest) =>
  q.campaign ? all("quest").filter(o => o.project === q.project && o.id !== q.id && o.campaign?.id === q.campaign!.id) : []

/** Cuts a quest into 2–5 campaign parts synchronously (crash-safe: creates other parts first, updates original last). */
function applySplit(p: Project, now: Kept, r: Run, a: Plan, split: ParsedSplit) {
  const projectQuests = all("quest").filter(o => o.project === p.id) as Kept[]
  const existingSiblings = projectQuests.filter(o => o.id !== now.id && o.part?.from === now.id)
  const existingCamp = now.campaign ?? existingSiblings.find(o => o.campaign)?.campaign
  const campId = existingCamp?.id ?? newId()
  const campName = existingCamp?.name ?? split.campaign
  const baseOrder = now.campaign?.order ?? 1

  if (now.campaign) {
    for (const s of orderShifts(projectQuests, campId, baseOrder, split.parts.length, now.id)) {
      const target = get("quest", s.id) as Kept | undefined
      if (target?.campaign) save("quest", { ...target, campaign: { ...target.campaign, order: s.order } } as Kept)
    }
  }

  const wholePart = { from: now.id, goal: now.goal, words: now.words?.length ?? 0 }
  const numByPos = new Map<number, number>([[1, now.n]])
  const createdIds = new Set<string>()
  const chatParts: { n: number; title: string; after: number[] }[] = [
    { n: now.n, title: split.parts[0]!.title, after: [] },
  ]

  for (let i = 1; i < split.parts.length; i++) {
    const entry = split.parts[i]!
    const order = baseOrder + i
    const translatedAfter = entry.after
      .map(depPos => numByPos.get(depPos))
      .filter((n): n is number => n !== undefined)
    const existingPart = all("quest").find(
      o => o.project === p.id && o.id !== now.id && o.part?.from === now.id && o.campaign?.order === order,
    )
    const made = existingPart ?? post(p, {
      title: entry.title,
      goal: entry.goal,
      words: now.words ? [...now.words] : undefined,
      media: now.media ? [...now.media] : undefined,
      by: now.by,
      notes: now.notes ? [...now.notes] : undefined,
      campaign: { id: campId, name: campName, order },
      after: translatedAfter.length ? translatedAfter : undefined,
      part: wholePart,
    })
    numByPos.set(entry.n, made.n)
    createdIds.add(made.id)
    chatParts.push({ n: made.n, title: entry.title, after: translatedAfter })
  }

  const allPartNums = [...numByPos.values()]
  for (const o of all("quest") as Kept[]) {
    if (o.project !== p.id || o.id === now.id || createdIds.has(o.id) || o.part?.from === now.id) continue
    if (!isOpenQuest(o) || !o.after?.includes(now.n)) continue
    const nextAfter = [...new Set([...o.after, ...allPartNums])].sort((a, b) => a - b)
    if (!sameNums(o.after, nextAfter)) save("quest", { ...o, after: nextAfter } as Kept)
  }

  const first = split.parts[0]!
  const next = move(now, {
    title: first.title,
    goal: first.goal,
    campaign: { id: campId, name: campName, order: baseOrder },
    part: wholePart,
    state: "planning",
    leader: undefined,
    plan: undefined,
    files: undefined,
    cutAsked: undefined,
    absentAsked: undefined,
    helped: texts(a.helped, 8, 60),
    tries: 0,
    why: undefined,
  }, ...closeWait(now), { what: "step", step: "branch" })
  if (!next) return

  if (next.hero) setField(next.hero, a.field)
  for (const m of list(a.tavern, 4)) {
    const text = clean(typeof m === "string" ? m : m?.text, 600)
    if (text && next.hero) speak(p.id, { quest: next.id, from: next.hero, kind: "leader", text })
  }
  void settle(r)
  const msg = splitChatMessage(campName, chatParts)
  about(next, "cut", msg, `${campId}:${allPartNums.join(",")}`, 0)
}

async function planning(p: Project, q: Kept) {
  if (get("project", p.id)?.archived) return
  const B = branchOf(q)
  if (!q.leader) {
    if (stepIsHeld(q, "leader")) return
    const existing = tasksOf(q)
    if (isLeftover(q) && !existing.length && questsWait() && Date.now() - q.at < 2 * LEFT.everyMs)
      return void wait(q, { wait: "Small things left over begin when no wish of a person waits for a workshop.", cause: "quest" })
    const doneTasks = existing.filter(t => t.state === "done")
    const keepBranch = !!q.replanned || !!q.advice || doneTasks.length > 0
    const fromWords = !existing.length && !q.replanned && !q.advice
    const first = restOf(q)
    if (first && q.anyway) return void holdBehind(q, [first], { why: buildsOnWhy([first]) })
    if (!q.anyway) {
      // A quest that it builds on by name only has to have a plan: then this one is planned too, and is written the minute the other is live.
      const blockers = buildOnBlockers(q, { afterOnly: !fromWords }).filter(o => (q.after ?? []).includes(o.n) || !o.plan)
      if (blockers.length) {
        holdBehind(q, blockers, { why: buildsOnWhy(blockers) })
        return
      }
    }
    const waitedBeforePlan = !!q.behind?.length
    if (waitedBeforePlan) {
      const cleared = move(q, { behind: undefined, behindStuck: undefined, behindOwner: undefined, behindStopped: undefined, why: undefined }, ...closeWait(q))
      if (!cleared) return
      q = cleared
    }
    // Before there are tasks, nothing on this branch counts. When replanning, keep the finished work on the quest branch.
    stepEvent(q, "branch")
    const mergeMain = keepBranch && (waitedBeforePlan || !!q.after?.length)
    const made = await git(p, keepBranch
      ? `if ! git rev-parse -q --verify "refs/remotes/origin/$B" >/dev/null; then
  git push -q origin "refs/remotes/origin/$MAIN:refs/heads/$B"
elif [ "\${MERGE_MAIN:-0}" = "1" ]; then
  git checkout -q -B plan "origin/$B"
  if ! git merge-base --is-ancestor "origin/$MAIN" HEAD; then
    if git merge -q --no-edit -m "Merge $MAIN into $B" "origin/$MAIN" >/dev/null 2>&1; then
      git push -q origin "HEAD:refs/heads/$B"
    else
      git merge --abort 2>/dev/null || true
    fi
  fi
fi`
      : `git push -q -f origin "refs/remotes/origin/$MAIN:refs/heads/$B"`, { B, ...(mergeMain && { MERGE_MAIN: "1" }) })
    if (get("project", p.id)?.archived) return
    if (!made.ready) return wait(q, gitWait(made.err))
    if (!made.ok) throw new Error(`The branch of the quest could not be made: ${made.err}`)
    const afterGit = fresh(q)
    if (!afterGit || afterGit.state !== "planning") return
    if (afterGit.wait || afterGit.why) {
      const cleared = move(afterGit, { why: undefined }, ...closeWait(afterGit))
      if (!cleared) return
      q = cleared
    }
    let hero = q.hero ? get("leader", q.hero) : undefined
    if (!hero) {
      hero = heroFor(p, q)
      const now = fresh(q) ?? q
      move(q, { hero: hero.id }, ...(alreadyTaken(now, hero.id) ? [] : [{ what: "taken" as const, who: hero.id }]))
    }
    const starts = ((fresh(q) ?? q).starts ?? 0) + 1
    const had = wordsTotal(q)
    const base = keepBranch ? `origin/${B}` : `origin/${p.branch}`
    const startAt = highestTask(q, existing) + 1
    const remembered = known(p, q, { leader: hero, godOnly: true })
    const siblings = campaignSiblings(q)
    const allowCut = !q.reviewOnly && !keepBranch && canCut(q, doneTasks.length)
    const godNote = q.godNote?.step === "plan" ? q.godNote.text : undefined
    const r = await agent(p, "leader", q.id, { title: t3.titles.leader(q, hero), base, branch: `${B}-plan-${starts}`, media: q.media, instead: q.instead,
      message: files => keepBranch
        ? prompts.replan(p, q, { earlier: q.slow?.said, brief: brief(hero, q), remembered, godNote, tavern: tavernFor(p, q), files, questBranch: B, done: doneTasks, failed: existing.filter(t => t.state === "stuck"), left: existing.filter(t => t.state !== "done" && t.state !== "stuck"), startAt, siblings })
        : prompts.leader(p, q, { earlier: q.slow?.said, on: buildOnBlockers(q), brief: brief(hero, q), remembered, godNote, tavern: tavernFor(p, q), files, siblings, canCut: allowCut }) })
    if ("wait" in r) return wait(q, r)
    const now = fresh(q) ?? q
    const leaderRun = hear(r, had)
    if (get("project", p.id)?.archived || !move(q, { leader: leaderRun, starts, absentAsked: undefined, cutAsked: undefined, retryShorter: undefined, threads: withThread(now, r.thread), why: undefined }, ...closeWait(now), { what: "leader", who: hero.id, server: r.server, model: r.model })) return halt(r)
    const afterStart = fresh(q)
    if (afterStart && unheard(afterStart, leaderRun).length > 0) wakeQuest(q.id)
    return
  }
  const att = await attend(p, { who: "leader", questId: q.id })
  if (att.handled) return
  const { q: now, run: r, look: l } = att
  if (l.state === "busy") {
    const cur = l.link && l.link !== r.link ? save("quest", { ...now, leader: { ...r, link: l.link } }) as Kept : now
    const overMs = Date.now() - runSince(r) - HOUR.plan
    if (!cur.slow?.leader && overMs > 0 && clockMayReplace(cur, "plan", r, overMs)) {
      const why = replacedWhy("leader"), said = await saidSoFar(r)
      if (!fresh(q)?.leader || !unchanged(fresh(q)!.leader!, r)) return
      if (move(cur, { leader: undefined, slow: { ...cur.slow, leader: true, ...(said && { said }) }, why }, { what: "lost", who: "leader", server: r.server, model: r.model, cause: "answer", why })) void halt(r)
    }
    return
  }
  const a = l.state === "done" && !limitHit(l) ? t3.answer<Plan>(l.text) : undefined
  if (!a) return unusable(now, "leader", r, l, "The Leader made no plan")
  if (now.reviewOnly) {
    const problem = reviewPlanProblem(a, hasSplit(a))
    if (problem) return unusable(now, "leader", r, { ...l, why: problem }, scoutsOnly)
  }
  const handleAbsent = async (cur: Kept, hits: { quest: number; files: string[] }[], none = false): Promise<boolean> => {
    const projectQuests = all("quest").filter(o => o.project === p.id)
    const openNow = new Set(projectQuests.filter(o => o.id !== cur.id && isOpenQuest(o)).map(o => o.n))
    const active = hits.filter(h => openNow.has(h.quest))
    if (!active.length) return false
    const { wait: waitNums, cannot } = none ? { wait: [], cannot: active } : splitWaitable(cur, active, projectQuests, buildsOnNumbers)
    if (waitNums.length) {
      const after = [...new Set([...(cur.after ?? []), ...waitNums])].sort((a, b) => a - b)
      const putAside = move(cur, { after, leader: undefined, absentAsked: undefined, cutAsked: undefined, retryShorter: undefined, tries: 0, state: "planning", why: undefined })
      if (putAside) void settle(r)
      return true
    }
    if (cannot.length && !cur.absentAsked) {
      const marked = move(cur, { absentAsked: true })
      if (!marked) return true
      try {
        await tellRun(r, () => absentPrompt(cannot), keepSlot({ who: "leader", questId: marked.id }, r.thread))
      } catch (e) {
        if (e instanceof t3.Asking) {
          looks.delete(r.thread)
          const reset = move(marked, { absentAsked: undefined })
          if (reset?.leader) await handleToolAsk(p, reset, { who: "leader", questId: reset.id }, reset.leader, { pendingRequestCount: e.pendingRequestCount, pendingQuestionRequestIds: e.pendingQuestionRequestIds, pendingRequests: e.pendingRequests, approval: e.approval })
        }
      }
      return true
    }
    return false
  }
  const named = new Set(buildsOnNumbers(now))
  if (!now.absentAsked) {
    const openSet = new Set(all("quest").filter(o => o.project === p.id && o.id !== now.id && isOpenQuest(o) && !named.has(o.n)).map(o => o.n))
    const waitNums = readWaits(a.waits, now.n, openSet)
    // Quest 60 wanted to wait for all 21 that were open. That is no need, but fear of a join, and Ichor does the joins.
    if (waitNums.length && await handleAbsent(now, waitNums.map(quest => ({ quest, files: [] })), waitNums.length > WAITS_MOST)) return
  }
  const existing = tasksOf(now)
  const doneTasks = existing.filter(t => t.state === "done")
  const keepBranch = !!now.replanned || !!now.advice || doneTasks.length > 0
  const allowCut = !now.reviewOnly && !keepBranch && canCut(now, doneTasks.length)
  if (hasSplit(a)) {
    if (!allowCut) {
      const why = now.part
        ? "This quest is already a part of a cut and cannot be cut again."
        : "This quest is already being replanned and cannot be cut."
      return unusable(now, "leader", r, { ...l, why }, "The Leader tried to cut when no cut is allowed")
    }
    const splitRes = readSplit(a, now.campaign?.name || now.title)
    if (!splitRes.ok) {
      const detail = splitRes.problems.join("; ")
      const label = "The cut needs changes"
      const nextTries = (now.tries ?? 0) + 1
      if (nextTries >= TRIES) return unusable(now, "leader", r, { ...l, why: detail }, label)
      try {
        await tellRun(r, () => prompts.badSplit(splitRes.problems), keepSlot({ who: "leader", questId: now.id }, r.thread))
      } catch {
        if (get("project", p.id)?.archived) return
        const cur = fresh(now)
        if (cur?.state === "planning" && cur.leader && unchanged(cur.leader, r))
          return unusable(cur, "leader", r, { ...l, why: detail }, label)
        return
      }
      if (get("project", p.id)?.archived) return
      const cur = fresh(now)
      if (cur?.state === "planning" && cur.leader?.thread === r.thread) {
        const why = `${label}: ${detail}`
        move(cur, { tries: nextTries, why }, { what: "lost", who: "leader", server: r.server, model: r.model, cause: "answer", why })
      }
      return
    }
    applySplit(p, now, r, a, splitRes.split)
    return
  }
  const tooLong = planLimits(a)
  const badProof = planProofProblems(a.tasks, PLAN_TASKS_MAX, a.tests)
  if (tooLong.length || badProof.length) {
    const detail = [...tooLong, ...badProof].join("; ")
    const label = tooLong.length && badProof.length ? "The plan needs changes" : tooLong.length ? "The plan was too long" : "The plan had no usable proof"
    const nextTries = (now.tries ?? 0) + 1
    if (nextTries >= TRIES) return unusable(now, "leader", r, { ...l, why: detail }, label)
    try {
      await tellRun(r, () => prompts.shorter(tooLong, badProof), keepSlot({ who: "leader", questId: now.id }, r.thread, { toolAsking: undefined }))
    } catch (e) {
      if (e instanceof t3.Asking) return handleShorterAsking(p, now, r, { tooLong, badProof }, e)
      if (get("project", p.id)?.archived) return
      const cur = fresh(now)
      if (cur?.state === "planning" && cur.leader && unchanged(cur.leader, r))
        return unusable(cur, "leader", r, { ...l, why: detail }, label)
      return
    }
    if (get("project", p.id)?.archived) return
    const cur = fresh(now)
    if (cur?.state === "planning" && cur.leader?.thread === r.thread) {
      const why = `${label}: ${detail}`
      move(cur, { tries: nextTries, why }, { what: "lost", who: "leader", server: r.server, model: r.model, cause: "answer", why })
    }
    return
  }
  const tasks = readTasks(a.tasks, p, keepBranch ? { after: highestTask(now, existing), done: doneTasks.map(t => t.n) } : {})
  const smaller = !now.reviewOnly && now.advice?.startsWith(prompts.SMALLER)
  // A retry of a failed implementation can still cover the whole wish with replacement tasks.
  const retry = smaller && now.replanned && existing.some(t => t.state === "stuck") && tasks.length &&
    !now.findings?.some(f => f.open) && a.rest === undefined && a.movedFindings === undefined && a.restWait === undefined
  const cut = smaller ? readCut(now, a) : undefined
  if (smaller && !retry && (!cut || !Array.isArray(a.tasks) || tasks.length !== a.tasks.length))
    return unusable(now, "leader", r, l, "The smaller plan needs a goal with True when done, open must numbers and a prerequisite or empty string")
  if (!tasks.length && !(cut && doneTasks.some(t => t.role === "builder" || (t.role === "repair" && !(t as KeptTask).merge))))
    return unusable(now, "leader", r, l, "The Leader made no plan")
  const big = allowCut && !now.cutAsked && !lookOnly(tasks) ? tooBig(tasks) : undefined
  if (big) {
    const marked = move(now, { cutAsked: true })
    if (!marked) return
    try {
      await tellRun(r, () => prompts.askCut(big), keepSlot({ who: "leader", questId: marked.id }, r.thread))
    } catch {}
    return
  }
  const all_ = [...(keepBranch ? doneTasks : []), ...tasks]
  const reviewOnly = reviewDecision(now, all_) ?? false
  // Several looked side by side: one more reads all of it and gives one answer.
  if (reviewOnly && all_.filter(t => !all_.some(o => o.after.includes(t.n))).length > 1)
    tasks.push({
      n: Math.max(highestTask(now, existing), ...tasks.map(t => t.n)) + 1,
      title: "Join the answers", role: "scout", after: all_.map(t => t.n), files: [], held: undefined,
      brief: "Join the reports of the earlier tasks into one short answer. Say where they disagree, and merge suggestions that are the same. Look again only where they disagree.",
      done_means: "One answer covers every report.",
    })
  let latest = now
  if (!now.absentAsked) {
    const paths = reviewOnly ? [] : planPaths(tasks)
    const openNums = all("quest").filter(o => o.project === p.id && o.id !== now.id && isOpenQuest(o) && !named.has(o.n)).map(o => o.n)
    if (paths.length && openNums.length) {
      const found = await findAbsentFiles(p, now, paths, openNums, { keepBranch })
      if (get("project", p.id)?.archived) return
      if ("wait" in found) return wait(fresh(now), gitWait(found.wait.replace(/^Git waits:\s*/, "")))
      const cur = fresh(now)
      if (cur?.state !== "planning" || !cur.leader || !unchanged(cur.leader, r)) return
      if (found.hits.length && await handleAbsent(cur, found.hits)) return
      latest = cur
    }
  }
  latest = fresh(latest) ?? latest
  if (latest.state !== "planning" || !latest.leader || !unchanged(latest.leader, r) || unheard(latest, latest.leader).length > 0) return
  if (cut && !applyCut(p, latest, cut, all_.map(t => t.title)))
    return unusable(latest, "leader", r, l, "The linked rest is no longer open")
  // A restart between individual task saves must never classify a partial mixed plan.
  if (latest.reviewOnly === undefined) latest = writeQuest(fresh(latest) ?? latest, { reviewOnly })
  const existingNow = tasksOf(latest)
  for (const t of existingNow) if (t.state !== "done") {
    if (t.run) void (t.run.ended ? settle(t.run) : halt(t.run))
    if (t.check) void (t.check.ended ? settle(t.check) : halt(t.check))
    taskWaits.delete(t.id)
    closeQuestions(latest, "The task was removed.", x => x.task === t.n)
    remove("task", t.id)
  }
  for (const t of tasks) save("task", { id: `${q.id}-${t.n}`, quest: q.id, ...t, files: t.files.length ? t.files : undefined, state: "waiting", tries: 0 })
  const judge = allow(p, "judge", a.judge)
  const gets = plainLine(a.gets)
  const sigil = readSigil(a.sigil)
  const plan: NonNullable<Quest["plan"]> = {
    summary: clean(a.summary) || q.title,
    ...(gets && { gets }),
    ...(sigil && { sigil }),
    tests: texts(a.tests, FINDINGS_MAX, FINDING_MAX),
    risks: texts(a.risks, 8, 300),
    assumed: texts(a.assumed, FINDINGS_MAX, FINDING_MAX),
    hard: Math.min(5, Math.max(1, Math.round(Number(a.hard)) || 1)),
    ...(judge && { judge }),
  }
  const ask = a.ask === true
  // Scouts change nothing, so their files hold up nobody.
  const files = reviewOnly ? [] : [...new Set([...(keepBranch ? latest.files ?? [] : []), ...tasks.flatMap(t => t.role === "scout" ? [] : t.files)])]
  const nextState: QuestState = ask ? "asking" : "working"
  const nextLeader = over(r, l.link)
  const storedTasks = tasksOf(latest)
  const resuming = nextState === "working" && (latest.began !== undefined || hasBegun(latest, storedTasks)) && !hasLiveAgent({ ...latest, leader: nextLeader }, storedTasks)
  const next = move(latest, { leader: nextLeader, absentAsked: undefined, cutAsked: undefined, plan, files, helped: texts(a.helped, 8, 60), advice: undefined, ...(latest.godNote?.step === "plan" && { godNote: undefined }), state: nextState, ...(nextState === "working" && latest.ready === undefined && { ready: Date.now() }), ...(resuming && { resuming: true }), why: undefined, tries: 0 }, ...closeWait(latest), { what: "planned" })
  if (!next) return
  if (next.hero) setField(next.hero, a.field)
  const rest = !reviewOnly && !smaller && now.clock?.again ? clean(a.rest, 8_000) : ""
  if (rest && makesNone(next)) leaveOver(next, [rest])
  else if (rest && next.rest?.quest === undefined) nextQuest(p, next, [rest], tasks.map(t => t.title))
  overlap(next)
  for (const m of list(a.tavern, 4)) {
    const text = clean(typeof m === "string" ? m : m?.text, 600)
    if (text && next.hero) speak(p.id, { quest: q.id, from: next.hero, kind: "leader", text })
  }
  void settle(r)
  if (ask) about(next, "asking", short(next), plan.summary, times(next, "planned"))
}

async function earlyMerge(p: Project, q: Kept): Promise<"done" | "stop"> {
  const movedAt = q.moved?.at
  const B = branchOf(q)
  stepEvent(q, "branch")
  const m = await git(p, `git checkout -q -B early "origin/$B"
if git merge-base --is-ancestor "origin/$MAIN" HEAD; then
  echo @clean
  exit 0
fi
if git merge -q --no-edit -m "Merge $MAIN into $B" "origin/$MAIN" >/dev/null 2>&1; then
  git push -q origin "HEAD:refs/heads/$B"
  echo @clean
else
  git merge --abort 2>/dev/null || true
  echo @conflict
fi`, { B })
  if (get("project", p.id)?.archived) return "stop"
  if (!m.ready) { wait(fresh(q), gitWait(m.err)); return "stop" }
  const now = fresh(q)
  if (!now || now.state !== "working") return "stop"
  const clearMoved = now.moved?.at === movedAt ? { moved: undefined } : {}
  if (/^@clean$/m.test(m.out)) {
    if ("moved" in clearMoved) move(now, clearMoved)
    return "done"
  }
  // A clash waits until all parts are built. Then it is solved once, just before the Angel, and not again for each quest that lands meanwhile.
  if (/^@conflict$/m.test(m.out)) {
    if ("moved" in clearMoved) move(now, clearMoved)
    return "done"
  }
  if (!m.ok) { wait(now, gitWait(m.err)); return "stop" }
  return "done"
}

/** A part that only measures or tries out what the others made. Nothing waits for it. */
const onlyTries = (t: Task, all_: Task[]) => (t.role === "tester" || (t.role !== "scout" && t.role !== "repair" && /^(?:measure|try|test|check|verify|prove|compare|benchmark)\b/i.test(t.title)))
  && !all_.some(o => o.after.includes(t.n))

async function working(p: Project, q: Kept) {
  if (get("project", p.id)?.archived || q.resuming) return
  {
    // When everything else is there, what only measures or tries out is left out: the shared test and the Angel do that.
    const all_ = tasksOf(q), left = all_.filter(t => t.state !== "done" && onlyTries(t, all_))
    if (left.length && left.length < all_.length && all_.every(t => t.state === "done" || left.includes(t))) {
      for (const t of left) {
        if (t.run && !t.run.ended) void halt(t.run)
        taskWaits.delete(t.id)
        remove("task", t.id)
      }
      closeQuestions(q, "Left out so it holds up nothing.")
      record(q, { what: "step", step: "cut", why: `Left out, so that it holds up nothing: ${left.map(t => t.title).join("; ")}` })
      const key = q.rest?.quest || q.rest?.pageOnly ? "omitted" : "what"
      move(q, { rest: { what: [], ...q.rest, [key]: [...(q.rest?.[key] ?? []), ...left.map(t => t.title)] } })
      return
    }
  }
  const tasks = tasksOf(q)
  if (!tasks.length) {
    if (q.small) {
      addTask(q, {
        title: q.title,
        brief: q.goal,
        role: "builder",
        done_means: "The wish is met and the checks of the repository pass.",
        files: undefined,
        after: [],
      })
      return
    }
    return void move(q, { state: "planning", leader: undefined })
  }
  if (q.small) {
    if (!hasBegun(q, tasks) && (q.began === undefined || q.resetBranch || q.behind?.length)) {
      stepEvent(q, "branch")
      const r = await git(p, `git push -q -f origin "refs/remotes/origin/$MAIN:refs/heads/$B"`, { B: branchOf(q) })
      if (get("project", p.id)?.archived) return
      if (!r.ready) return wait(q, gitWait(r.err))
      if (!r.ok) throw new Error(`The branch of the quest could not be made: ${r.err}`)
      const cleared = move(q, { began: Date.now(), ...(q.ready === undefined && { ready: Date.now() }), resetBranch: undefined, behind: undefined, behindStuck: undefined, behindStopped: undefined, moved: undefined, why: undefined }, ...closeWait(q))
      if (!cleared) return
      q = cleared
    }
  } else if (!hasBegun(q, tasks)) {
    if (q.began === undefined) return
    if (q.resetBranch || q.behind?.length) {
      // Nothing is on the quest branch yet: bring it to the newest main before the first task.
      stepEvent(q, "branch")
      const r = await git(p, `git push -q -f origin "refs/remotes/origin/$MAIN:refs/heads/$B"`, { B: branchOf(q) })
      if (get("project", p.id)?.archived) return
      if (!r.ready) return wait(q, gitWait(r.err))
      if (!r.ok) throw new Error(`The branch of the quest could not be updated: ${r.err}`)
      const cleared = move(q, { resetBranch: undefined, behind: undefined, behindStuck: undefined, behindOwner: undefined, behindStopped: undefined, moved: undefined, why: undefined }, ...closeWait(q))
      if (!cleared) return
      q = cleared
    }
  }
  for (const t of tasks) if (t.state === "running") startTask(q.id, t.id)
  // Main comes in early only for parts that have not begun: they start from it. Where all are being written already it would only make them
  // clash with their own quest, so it comes once, at the end.
  if (q.moved && !q.small && !q.reviewOnly && tasks.some(t => t.state === "waiting" && !t.run && t.role !== "repair")) {
    if (await earlyMerge(p, q) === "stop") return
    q = fresh(q) ?? q
    if (q.state !== "working" || q.resuming) return
  }
  const cur = tasksOf(q)
  if (hasBegun(q, cur) && q.behind?.length) {
    // Already begun: NEVER push main over its branch, only clear the wait.
    const cleared = move(q, { behind: undefined, behindStuck: undefined, behindOwner: undefined, behindStopped: undefined, why: undefined }, ...closeWait(q))
    if (!cleared) return
    q = cleared
  }
  const done = (n: number) => cur.find(t => t.n === n)?.state === "done"
  const pendingSmaller = q.help?.case?.what === "twice" && q.help.pending?.do === "smaller"
  for (const t of cur) if (t.state === "running" || (!pendingSmaller && t.state === "waiting" && t.after.every(done))) startTask(q.id, t.id)
  const now = tasksOf(q)
  if (now.every(t => t.state === "done")) {
    const curQ = fresh(q) ?? q
    if (curQ.reviewOnly) return void deliver(p, curQ)
    const last = curQ.events?.at(-1)
    const joinEv: Event[] = last?.what === "step" && last.step === "join" && last.n === undefined ? [] : [{ what: "step", step: "join" }]
    return void move(q, { state: "judging", judge: undefined, short: undefined, commit: undefined, smallChecked: undefined, provedCommit: undefined, tries: 0, why: undefined }, ...closeWait(curQ), ...joinEv)
  }
  const failed = now.filter(t => t.state === "stuck")
  const nowDone = (n: number) => now.find(t => t.n === n)?.state === "done"
  const curQ = fresh(q) ?? q
  const hasHeldTask = now.some(t => (t.state === "stuck" || t.state === "waiting") && stepIsHeld(curQ, "task", t.n))
  const active = now.some(t => t.state === "running" || busy.has(`task ${t.id}`) || (t.state === "waiting" && t.after.every(nowDone)))
  if (failed.length && !active && !hasHeldTask && !pendingSmaller) {
    const tried = describeTried(now)
    if (q.small) {
      return void leaveLane(fresh(q) ?? q, tried || "The fast-lane task could not finish.", failed.at(-1)?.run?.branch)
    }
    if (!q.replanned) {
      for (const t of now) taskWaits.delete(t.id)
      // The new plan names its own proofs. A command that failed at the shared test and could not be put right does not stay with the finished parts.
      const wrong = new Set((q.proofs ?? []).filter(pr => pr.state === "bad" && failed.some(t => (t as KeptTask).together)).map(pr => proveKey(pr.what)))
      if (wrong.size) for (const t of now) if (t.state === "done") save("task", { ...t, prove: t.prove?.filter(w => !wrong.has(proveKey(w))), proofs: t.proofs?.filter(pr => !wrong.has(proveKey(pr.what))) })
      const lostTasks = recordLostTasks(now)
      move(q, { state: "planning", leader: undefined, tries: 0, replanned: tried, ...(lostTasks.length && { lostTasks }), why: undefined }, ...closeWait(fresh(q) ?? q), { what: "step", step: "branch" })
    } else {
      stuck(q, `Both plans failed.\nFirst plan: ${q.replanned.slice(0, 900)}\nSecond plan: ${tried.slice(0, 900)}`, "plans")
    }
  }
}

/** Puts the right commands into every part that names the wrong ones, and tells the Angel. */
function rightCommands(q: Kept, fixes: CommandFix[]) {
  for (const t of tasksOf(q)) { const next = withCommands(t, fixes); if (next) save("task", next) }
  const now = fresh(q)
  if (now) save("quest", { ...now, proofs: now.proofs?.filter(pr => !fixes.some(f => f.was === pr.what.run)), testsRighted: [...(now.testsRighted ?? []), ...fixes.map(fixLine)].slice(-10) } as Kept)
}

/** Each task is stepped on its own, so that a slow start holds up nobody. */
const startTask = (quest: string, id: string) => once(`task ${id}`, () => taskStep(quest, id), (why, n) => {
  const t = get("task", id)
  if (!t || t.state === "done") return
  const curQ = get("quest", quest) as Kept | undefined
  if (n < waitTiming.stepTries) {
    wait(curQ, why, id)
    return
  }
  save("task", { ...t, state: "stuck", stepFails: undefined, why, tried: [...(t.tried ?? []), clean(why, 10_000)] })
  if (curQ && curQ.state !== "delivered" && curQ.state !== "stopped" && curQ.state !== "stuck") {
    stuck(curQ, `Task ${t.n} failed after ${n} errors: ${why}`, "error")
  }
}, taskFailStore(id))

function readPair(x: unknown): { before: string; after: string } | undefined {
  if (!x || typeof x !== "object" || Array.isArray(x)) return undefined
  const rec = x as { before?: unknown; after?: unknown }
  if (typeof rec.before !== "string" || typeof rec.after !== "string") return undefined
  const before = rec.before.trim().slice(0, 4096)
  const after = rec.after.trim().slice(0, 4096)
  return before && after ? { before, after } : undefined
}

function readShots(x: unknown): { file: string; what: string }[] | undefined {
  const out = list(x, 32).flatMap(item => {
    if (typeof item === "string") { const file = item.trim(); return file ? [{ file: file.slice(0, 4096), what: "" }] : [] }
    if (item && typeof item === "object" && typeof (item as { file?: unknown }).file === "string") {
      const file = (item as { file: string }).file.trim()
      if (file) return [{ file: file.slice(0, 4096), what: clean((item as { what?: unknown }).what, 200) }]
    }
    return []
  })
  return out.length ? out : undefined
}

/** Takes pictures named by a builder/repair/tester into q.shots, as many as taskRoom() allows. Never throws. */
async function takeShots(q: Quest, p: Project, t: KeptTask) {
  if (!t.shots?.length || !t.run) return
  const before = fresh(q)
  if (!before) return
  const existing = before.shots ?? []
  const room = taskRoom(existing, t.n)
  if (room <= 0) return
  const taken = await Promise.race([
    pictures(t.run, p.id, t.shots, room).catch(e => { console.warn("Proof skipped:", message(e)); return [] }),
    Bun.sleep(25_000).then(() => []),
  ])
  if (!taken.length) return
  const now = fresh(q)
  if (!now) return
  const cur = now.shots ?? []
  const left = taskRoom(cur, t.n)
  if (left <= 0) return
  const added = taken.slice(0, left).map(s => ({ id: s.id, what: s.what, by: "builder" as const, n: t.n }))
  save("quest", { ...now, shots: [...cur, ...added] })
}

function updateQuestWait(p: Project, q: Quest, ...events: Event[]) {
  const nq = fresh(q)
  if (!nq) return
  const still = currentWait(p, nq)
  const cur = openWait(nq)
  if (!still) {
    const close: Event[] = cur.open ? [{ what: "on" }] : []
    const allEv = [...close, ...events]
    if (nq.why || nq.wants || nq.wait || allEv.length) writeQuest(nq, { why: undefined }, ...allEv)
  } else {
    const info = classifyWait(nq, still, get("settings", "main"))
    const wState = nextQuestWait(nq, info)
    const waitEv: Event[] = !cur.open || cur.cause !== still.cause
      ? [{ what: "waits", ...(still.cause && { cause: still.cause }), why: still.wait }]
      : []
    const allEv = [...events, ...waitEv]
    if (!sameWait(nq, still) || allEv.length || wState.changed || !nq.wait) {
      writeQuest(nq, { why: still.wait, wants: still.wants, wait: wState.wait, waitSeq: wState.waitSeq }, ...allEv)
    }
  }
}

/** Sends a failed check's reason or a merge conflict back to the builder in its own thread. Returns true when sent, false when a new agent must take over. */
async function sendBack(p: Project, q: Kept, t: KeptTask, branch: string): Promise<boolean> {
  if (get("project", p.id)?.archived) return false
  const r = t.run
  const s = r && serverOf(r)
  const reach = !!s?.load?.online && (!s.rented || s.rented.state === "awake"), stays = reach && s.on && takes(p, s)
  // Between two turns nothing is lost, so this is the moment to leave a server that is short of room or far too busy.
  const away = stays ? leaves(p, t, q.id, sv => !r || canRun(sv, r.model)) : undefined
  let said: string | undefined
  if (r && reach && (!stays || away)) {
    said = (await t3.look(r).catch(() => undefined))?.text
    await Promise.race([t3.park(s, r).catch(() => {}), Bun.sleep(60_000)])
  }
  if (r && stays && !away) {
    try {
      let sent: Run | undefined
      let had = wordsTotal(q)
      const merge = t.retryMerge
      const byIchor = !!t.retryProof
      stepEvent(q, "start", t.n)
      await tellRun(r, async () => {
        const curQ = fresh(q) ?? q
        const curT = (get("task", t.id) as KeptTask | undefined) ?? t
        had = wordsTotal(curQ)
        const addedWords = unheard(curQ, effectiveHeard(curT, curT.run ?? r))
        const media = addedWords.length ? await bring(s, curQ.media) : ""
        return merge
          ? merge.need
            ? prompts.tookMain(merge.questBranch, merge.need, r.branch ?? branch, addedWords.length ? addedWords : undefined, media)
            : prompts.redoMerge(merge.questBranch, merge.files, r.branch ?? branch, addedWords.length ? addedWords : undefined, media)
          : t.together && !t.tries
            ? prompts.mend(p, q, t, { questBranch: branchOf(q), branch: r.branch ?? branch, byAngel: !t.tested, added: addedWords.length ? addedWords : undefined, files: media })
            : prompts.redo(t.why ?? "The check did not pass.", r.branch ?? branch, addedWords.length ? addedWords : undefined, media, byIchor)
      }, keepSendBack(q.id, t.id, r.thread, () => had, saved => { sent = saved }))
      if (sent && !get("project", p.id)?.archived) {
        taskWaits.delete(t.id)
        const nq = fresh(q)
        const ev: Event[] = nq && !taskOpen(nq, t.n) ? [{ what: "begun", n: t.n, server: sent.server, model: sent.model }] : []
        updateQuestWait(p, q, ...ev)
        if (nq && unheard(nq, sent).length > 0) wakeTask(q.id, t.id)
        return true
      }
      if (get("project", p.id)?.archived) return false
    } catch (e) {
      if (e instanceof t3.Asking) {
        await handleSendBackAsking(p, q, t, r, e)
        return true
      }
      console.warn(`Task ${t.n} could not return to its thread:`, message(e))
    }
  }
  if (r && !reach) leftBehind(r)
  if (r) void settle(r)
  const after = get("task", t.id) as KeptTask | undefined
  if (after && after.state === "waiting") {
    const why = away ?? (s?.on === false ? `${s.id} was switched off.` : !reach ? `${r?.server} did not answer.` : undefined)
    const parked = r && after.retryRun ? { thread: r.thread, branch: r.branch, from: r.server, why, said: said && clean(said, 1_500) } : after.parked
    save("task", { ...after, retryRun: undefined, parked, ...(away && { moves: (after.moves ?? 0) + 1 }) } as KeptTask)
  }
  return false
}

const FETCH_COMMIT = `git cat-file -e "$COMMIT^{commit}" 2>/dev/null || git fetch -q origin "$COMMIT" 2>/dev/null || true`
const TASK_CONFLICT_SH = `for f in "\${ufiles[@]}"; do printf '@file %s\\n' "$f"; done
last=""
[ \${#ufiles[@]} -eq 0 ] || last=$(git log -1 --format=%H "$COMMIT..origin/$B" -- "\${ufiles[@]}" 2>/dev/null || true)
if [ -n "$last" ] && git merge-base --is-ancestor "$last" "origin/$MAIN" 2>/dev/null; then
  echo @from_main
else
  echo @from_task
fi
git merge-base --is-ancestor "origin/$MAIN" "origin/$B" 2>/dev/null || printf '@ahead %s\\n' "$(git log -1 --format='%s' "origin/$MAIN" 2>/dev/null | head -n 1)"
echo @conflict`

/** Sends a conflicting task branch back into its builder thread without counting a merit try. */
async function taskMergeConflict(p: Project, q: Kept, now: KeptTask, B: string, out: string) {
  const files = parseFiles(out)
  const mergeTries = (now.mergeTries ?? 0) + 1
  const fileList = files.length ? files.join(", ") : "the conflicting files"
  const why = `Your branch does not merge with origin/${B} (${fileList}).`
  const from: MergeFrom = /^@from_main$/m.test(out) ? mainFrom(fresh(q) ?? q) : "task"
  record(q, { what: "again", n: now.n, server: now.run?.server, model: now.run?.model, cause: "merge", from, why })
  if (mergeTries > TASK_MERGES) {
    if (now.run) void settle(now.run)
    taskWaits.delete(now.id)
    const tried = [...(now.tried ?? []), clean(why, 10_000)]
    save("task", { ...now, state: "stuck", why: `Could not merge with origin/${B} after ${TASK_MERGES} tries (${fileList}).`, tried, mergeTries, commit: undefined, base: undefined, proofTarget: undefined, proved: undefined, agentProve: undefined, checked: undefined, notes: undefined, shots: undefined, result: undefined, checkTries: 0, retryRun: undefined, retryProof: undefined, retryMerge: undefined, parked: undefined } as KeptTask)
    return
  }
  const waiting = save("task", {
    ...now, state: "waiting", why, mergeTries,
    commit: undefined, base: undefined, proofTarget: undefined, proved: undefined, agentProve: undefined, checked: undefined, notes: undefined, shots: undefined, result: undefined, check: undefined, checkTries: 0,
    retryRun: !!now.run, retryProof: undefined, retryMerge: { files, questBranch: B }, parked: undefined,
  } as KeptTask) as KeptTask
  if (fresh(q)?.state === "working") {
    const branch = `${B}-${now.n}-${hash(`${q.starts ?? 0} ${now.run?.thread ?? ""}`).slice(0, 5)}`
    await sendBack(p, fresh(q)!, waiting, branch)
  }
}

/** A join of this quest that is not done yet, and that neither is this part nor waits for it. */
const openJoin = (q: Quest, part: Task) => (tasksOf(q) as KeptTask[]).find(t => t.merge && (t.state === "waiting" || t.state === "running") && t.id !== part.id && !t.after.includes(part.n))

/**
 * A part cannot go on without work that is on the main branch: it comes to the quest branch now, by a clean merge
 * or by one join that the part waits for. Then the part goes on in its thread, without a counted try.
 * Parts of one quest that need it at the same time wait for the same join.
 */
async function takeMain(p: Project, q: Kept, t: KeptTask, need: string) {
  const B = branchOf(q), r = t.run!
  stepEvent(q, "branch", t.n)
  const before = openJoin(q, t)
  const m = await git(p, `git checkout -q -B need "origin/$B"
git merge-base --is-ancestor "origin/$MAIN" HEAD && exit 0
if ! git merge -q --no-edit -m "Merge $MAIN into $B" "origin/$MAIN" >/dev/null 2>&1; then
  git diff --name-only --diff-filter=U | sed 's/^/@file /'
  git merge --abort 2>/dev/null || true
  printf '@subj %s\\n' "$(git log -1 --format='%s' "origin/$MAIN" 2>/dev/null | head -n 1)"
  echo @conflict
  exit 0
fi
git push -q origin "HEAD:refs/heads/$B"`, { B })
  if (get("project", p.id)?.archived) return
  if (!m.ready || !m.ok) return wait(fresh(q), gitWait(m.err), t.id)
  const now = get("task", t.id) as KeptTask | undefined, nq = fresh(q)
  if (!now || now.state !== "running" || !unchanged(now.run, r) || sending.has(r.thread) || (nq?.state !== "working" && nq?.state !== "paused")) return
  const files = parseFiles(m.out), subj = /^@subj (.*)$/m.exec(m.out)?.[1]?.trim()
  // No await from this look to the save below, so two parts cannot both find no join.
  const clash = /^@conflict$/m.test(m.out)
  const found = clash ? openJoin(nq, now) ?? (before && get("task", before.id)?.state === "done" ? before : undefined) : undefined
  const join = found ?? (clash
    ? addRepairTask(nq, [clashWhy(p, B)], { merge: true, files, other: nq.moved?.by ?? (subj ? `main: ${clean(subj, 180)}` : undefined) })
    : undefined)
  taskWaits.delete(t.id)
  save("task", {
    ...now, state: "waiting", run: r, ...(join && { after: [...new Set([...now.after, join.n])] }),
    // A join that was there before may have begun too early for this part, so then it may ask once more.
    ...(!found && { gotMain: true }),
    commit: undefined, base: undefined, proofTarget: undefined, proved: undefined, agentProve: undefined, checked: undefined, notes: undefined, shots: undefined, result: undefined, check: undefined, checkTries: 0,
    retryRun: true, retryProof: undefined, retryMerge: { files: [], questBranch: B, need }, parked: undefined,
  } as KeptTask)
  updateQuestWait(p, nq)
}

/** Merges exactly `t.commit` into `origin/B`, takes pictures before settling `t.run`, and marks the task done. */
async function mergeAndFinish(p: Project, q: Kept, t: KeptTask, B: string) {
  if (get("project", p.id)?.archived || !t.commit || t.proved !== t.commit) return
  stepEvent(q, "join", t.n)
  const m = await git(p, `${FETCH_COMMIT}
git checkout -q -B join "origin/$B"
if ! git merge -q --no-edit -m "Quest $N: $TITLE" "$COMMIT" >/dev/null 2>&1; then
  mapfile -d '' -t ufiles < <(git diff --name-only --diff-filter=U -z)
  git merge --abort 2>/dev/null || true
  ${TASK_CONFLICT_SH}
  exit 0
fi
git push -q origin "HEAD:refs/heads/$B"
git merge-base --is-ancestor "origin/$MAIN" HEAD 2>/dev/null || printf '@ahead %s\\n' "$(git log -1 --format='%s' "origin/$MAIN" 2>/dev/null | head -n 1)"`,
    { COMMIT: t.commit, B, N: `${q.n}`, TITLE: t.title })
  if (get("project", p.id)?.archived) return
  if (!m.ready) return wait(fresh(q), gitWait(m.err), t.id)
  const ahead = /^@ahead (.*)$/m.exec(m.out)
  if (ahead) noteAhead(q, ahead[1] ?? "")
  const now = get("task", t.id) as KeptTask | undefined, qs = fresh(q)?.state
  if (!now || now.state !== "running" || now.commit !== t.commit || (qs !== "working" && qs !== "paused")) return
  if (/^@conflict$/m.test(m.out)) return taskMergeConflict(p, fresh(q) ?? q, now, B, m.out)
  if (!m.ok) return wait(fresh(q), gitWait(m.err), t.id)
  await takeShots(q, p, now)
  const after = get("task", t.id) as KeptTask | undefined
  if (get("project", p.id)?.archived || !after || after.state !== "running" || after.commit !== t.commit) return
  // Its thread stays open until the quest is over: what the shared test finds in this part goes back there.
  taskWaits.delete(t.id)
  save("task", { ...after, state: "done", why: undefined, shots: undefined, agentProve: undefined, retryRun: undefined, retryProof: undefined, retryMerge: undefined, parked: undefined } as KeptTask)
  updateQuestWait(p, q, { what: "done", n: after.n, server: after.run?.server })
}

/** Sends a task back after a failed proof run (same counting, same thread via sendBack, event `again` with cause fault). */
async function failTaskProof(
  p: Project,
  q: Kept,
  now: KeptTask,
  B: string,
  why: string,
  proofs?: Proof[],
  extra: { picAsked?: boolean } = {},
) {
  const tried = [...(now.tried ?? []), clean(why, 10_000)]
  record(q, { what: "again", n: now.n, server: now.run?.server, model: now.run?.model, cause: "fault", why })
  if (now.tries >= TASK_TRIES) {
    if (now.run) void settle(now.run)
    taskWaits.delete(now.id)
    save("task", {
      ...now, state: "stuck", ...(proofs && { proofs }), proved: undefined, commit: undefined, proofTarget: undefined,
      checked: undefined, notes: undefined, shots: undefined, agentProve: undefined, result: undefined,
      checkTries: 0, retryRun: undefined, retryProof: undefined, parked: undefined,
      ...(extra.picAsked && { picAsked: true }), why, tried,
    } as KeptTask)
    return
  }
  const waiting = save("task", {
    ...now, state: "waiting", ...(proofs && { proofs }), proved: undefined, commit: undefined, proofTarget: undefined,
    checked: undefined, notes: undefined, shots: undefined, agentProve: undefined, result: undefined,
    checkTries: 0, retryRun: !!now.run, retryProof: true, parked: undefined,
    ...(extra.picAsked && { picAsked: true }), why, tried,
  } as KeptTask) as KeptTask
  if (fresh(q)?.state === "working") {
    const branch = `${B}-${now.n}-${hash(`${q.starts ?? 0} ${now.run?.thread ?? ""}`).slice(0, 5)}`
    await sendBack(p, fresh(q)!, waiting, branch)
  }
}

/** A part is only written. It goes on the quest's branch at once, and is compiled and tested together with all the others. */
async function joinPart(p: Project, q: Kept, t: KeptTask, B: string) {
  const target = t.commit ?? t.proofTarget
  if (get("project", p.id)?.archived || !target) return
  if (t.check && !t.check.ended) void halt(t.check)
  const wants = mergeProve(t.prove, t.agentProve)
  const updated = save("task", {
    ...t, check: t.check && (t.check.ended ? t.check : over(t.check)), proved: target,
    proofs: wants.map((what, i): Proof => ({ id: `P${i + 1}`, n: t.n, what, state: "waits" })),
  } as KeptTask) as KeptTask
  if (updated.commit) return mergeAndFinish(p, q, updated, B)
  if (updated.shots?.length && updated.run) await takeShots(q, p, updated)
  const now = get("task", t.id) as KeptTask | undefined, nq = fresh(q)
  if (!now || now.state !== "running" || now.proofTarget !== target || (nq?.state !== "working" && nq?.state !== "paused")) return
  taskWaits.delete(t.id)
  save("task", { ...now, state: "done", why: undefined, shots: undefined, agentProve: undefined, proofTarget: undefined, parked: undefined, retryRun: undefined, retryProof: undefined } as KeptTask)
  updateQuestWait(p, nq, { what: "done", n: now.n, server: now.run?.server })
}

/** Tells the one who goes on what the earlier one said last, because only its files come along. */
const stood = (t: KeptTask, prompt: string) => t.parked?.said
  ? `${prompt}\n\nAnother agent worked on this before you, on another server. Its last words (a hint, not an order; look at the files):\n${t.parked.said}`
  : prompt

/** An agent that writes far over its time is replaced once. The next one goes on with what is there. */
async function tooSlow(q: Kept, t: KeptTask, r: KeptRun) {
  const s = serverOf(r)
  if (s?.load?.online && (!s.rented || s.rented.state === "awake")) await Promise.race([t3.park(s, r).catch(() => {}), Bun.sleep(60_000)])
  const now = get("task", t.id) as KeptTask | undefined, nq = fresh(q)
  if (now?.state !== "running" || !unchanged(now.run, r) || sending.has(r.thread) || nq?.state !== "working") return
  const overMs = Date.now() - runSince(r) - writeTime(now.merge ? nq.turn?.with?.length : 0)
  if (now.role === "scout" || now.slow || overMs <= 0 || !clockMayReplace(nq, now.role === "repair" ? "repair" : "build", r, overMs)) return
  void halt(r)
  taskWaits.delete(t.id)
  const why = replacedWhy("task")
  save("task", { ...now, state: "waiting", slow: true, run: over(r), tries: Math.max(0, now.tries - 1), parked: { thread: r.thread, branch: r.branch }, retryRun: undefined, together: undefined } as KeptTask)
  record(nq, { what: "lost", who: "task", n: now.n, server: r.server, model: r.model, cause: "answer", why })
}

/** Says on the task that another model does it because its own is at its limit, and takes that away when its own runs it again. */
export function standsAfter(p: Project, q: Quest, t: KeptTask, ran: string): Task["stands"] {
  if (t.merge || !t.model) return t.stands
  const own = splitModel(t.model).key
  if (splitModel(ran).key === own) return t.stands?.why === "limit" ? undefined : t.stands
  // Another model that the owner chose for this quest is no stand-in.
  return !q.own?.party && atLimit(t.model) ? { for: label(t.model, modelList().models), why: "limit" } : t.stands
}

async function taskStep(questId: string, id: string) {
  const q = get("quest", questId) as Kept | undefined, t = get("task", id) as KeptTask | undefined, p = q && get("project", q.project)
  if (!q || !t || !p || p.archived) return
  if (q.reviewOnly) {
    const why = reviewProblem(q, tasksOf(q))
    if (why) return stuck(q, why, "plans")
  }
  const B = branchOf(q)
  if (t.state === "waiting") {
    if (q.state !== "working" || q.resuming) return
    if (stepIsHeld(q, "task", t.n)) return
    // A new name for each try that was stored, the same one when a crash lost the answer of a start.
    const branch = `${B}-${t.n}-${hash(`${q.starts ?? 0} ${t.run?.thread ?? ""}`).slice(0, 5)}`
    if (t.retryRun) {
      if (await sendBack(p, q, t, branch)) return
      const cur = get("task", id) as KeptTask | undefined
      if (!cur || cur.state !== "waiting" || fresh(q)?.state !== "working" || fresh(q)?.resuming) return
    }
    const cur = get("task", id) as KeptTask | undefined
    if (!cur || cur.state !== "waiting" || fresh(q)?.state !== "working" || fresh(q)?.resuming) return
    let base = `origin/${B}`, parked = false, conflict: string | undefined
    if (cur.parked) {
      const m = pickFor(p, "party", q, cur.model, undefined, cur.merge ? undefined : fitFor(p, cur))
      if ("wait" in m) return wait(fresh(q), m, id)
      if (cur.run && cur.parked.thread === cur.run.thread) {
        const s = serverOf(cur.run)
        if (s?.load?.online && (!s.rented || s.rented.state === "awake"))
          await Promise.race([t3.park(s, cur.run).catch(() => {}), Bun.sleep(60_000)])
        const afterPark = get("task", id) as KeptTask | undefined
        if (get("project", p.id)?.archived || !afterPark || afterPark.state !== "waiting" || fresh(q)?.state !== "working") return
      }
      const parkedBranch = `${branch}-parked`
      stepEvent(q, "branch", cur.n)
      const pk = await git(p, t3.PICKUP, { B, NEW: parkedBranch, PARKED: t3.parkedRef(cur.parked), OLD: cur.parked.branch ?? "" })
      if (!pk.ready) return wait(fresh(q), gitWait(pk.err), id)
      if (!pk.ok) throw new Error(`Parked work could not be picked up: ${pk.err}`)
      if (/^@from /m.test(pk.out)) {
        base = `origin/${parkedBranch}`
        parked = true
        conflict = /^@conflict (.+)$/m.exec(pk.out)?.[1]?.trim()
      }
    }
    const earlier = tasksOf(q).filter(x => cur.after.includes(x.n) && x.summary)
    const before = earlier.map(x => cutText(`${x.n}. ${x.title}: ${x.summary}`, Math.floor(BEFORE_MAX / earlier.length)))
    const afterQuests = q.replanned ? undefined : (q.waited ?? []).filter(n => {
      const o = all("quest").find(x => x.project === q.project && x.n === n)
      return o && (o.state === "delivered" || !!o.pushed)
    })
    const had = wordsTotal(q)
    const isRepair = cur.role === "repair"
    const addedWords = isRepair ? unheard(q, { heard: cur.wordsAt }) : undefined
    const r = await agent(p, cur.merge ? "judge" : "party", q.id, { title: t3.titles.party(q, cur), base, branch, media: isRepair ? (addedWords?.length ? q.media : undefined) : q.media, model: cur.model, instead: q.instead, n: cur.n, ...(!cur.merge && { fit: fitFor(p, cur) }),
      ...(cur.role === "scout" && { extra: s => bringHistory(s, q) }),
      message: (files, history) => stood(cur, isRepair
        ? prompts.repair(p, q, cur, { base, branch, questBranch: B, parked, conflict, added: addedWords?.length ? addedWords : undefined, mediaFiles: files || undefined, merge: cur.merge ? { other: cur.merge.other, ours: questLine(q) } : undefined, tasks: tasksOf(q), needsProof: cur.needsProof })
        : q.small
          ? prompts.small(p, q, cur, { base, branch, questBranch: B, parked, conflict, before, known: known(p, q), files })
          : prompts.party(p, q, cur, { base, branch, questBranch: B, parked, conflict, afterQuests: afterQuests?.length ? afterQuests : undefined, before, known: known(p, q), files, needsProof: cur.needsProof, siblings: campaignSiblings(q), history })) })
    const now = get("task", id) as KeptTask | undefined, nq = fresh(q)
    if ("wait" in r) return nq?.state === "working" ? wait(nq, r, id) : undefined
    if (get("project", p.id)?.archived || !now || nq?.resuming || now.state !== "waiting" || (nq?.state !== "working" && nq?.state !== "paused")) return halt(r)
    let taskRun = hear(r, had)
    if (cur.parked?.from && cur.parked.from !== taskRun.server) taskRun = { ...taskRun, from: cur.parked.from }
    if (taskRun.from && cur.parked?.why) taskRun = { ...taskRun, here: `${cur.parked.why} ${taskRun.here ?? ""}`.trim() }
    save("task", { ...now, stands: standsAfter(p, q, now, taskRun.model), state: "running", run: taskRun, check: undefined, checked: undefined, notes: undefined, commit: undefined, base: undefined, proofTarget: undefined, proved: undefined, agentProve: undefined, mergeOk: undefined, shots: undefined, checkTries: 0, retryRun: undefined, retryProof: undefined, retryMerge: undefined, parked: undefined, tries: now.retryMerge ? now.tries : now.tries + 1 } as KeptTask)
    rememberThread(q.id, r.thread)
    taskWaits.delete(id)
    const ev: Event[] = taskOpen(nq, now.n) ? [] : [{ what: "begun", n: now.n, server: r.server, model: r.model }]
    updateQuestWait(p, nq, ...ev)
    if (unheard(fresh(q) ?? nq, taskRun).length > 0) wakeTask(q.id, id)
    return
  }
  if (t.state !== "running") return
  // Written and pushed: it goes on the quest's branch.
  if (t.run?.ended && (t.commit || t.proofTarget)) return joinPart(p, q, t, B)
  // Phase 2: builder/party is running.
  if (!t.run || t.run.ended) return void save("task", { ...t, state: "waiting" })
  const att = await attend(p, { who: "task", questId: q.id, taskId: id })
  if (att.handled) return
  const { run: r, look: l } = att
  const current = () => {
    const now = get("task", id) as KeptTask | undefined, nq = fresh(q), s = nq?.state
    if (get("project", q.project)?.archived || !now || now.state !== "running" || !unchanged(now.run, r) || sending.has(r.thread) || (s !== "working" && s !== "paused")) return undefined
    if (nq && unheard(nq, effectiveHeard(now, now.run!)).length > 0) return undefined
    return now
  }
  const now = current()
  if (!now) return
  if (l.state === "busy") {
    const nq = fresh(q), overMs = Date.now() - runSince(r) - writeTime(now.merge ? nq?.turn?.with?.length : 0)
    if (nq?.state === "working" && now.role !== "scout" && !now.slow && overMs > 0 && clockMayReplace(nq, now.role === "repair" ? "repair" : "build", r, overMs)) await tooSlow(nq, now, r)
    return
  }
  const done = over(r, l.link)
  if (limitHit(l)) {
    const lm = limitModelOf(r)
    spent(lm, `${l.why ?? ""} ${l.text}`)
    const s = serverOf(r)
    if (s?.load?.online && (!s.rented || s.rented.state === "awake"))
      await Promise.race([t3.park(s, r).catch(() => {}), Bun.sleep(60_000)])
    const cur = current()
    if (!cur) return
    void settle(done)
    taskWaits.delete(id)
    save("task", { ...cur, state: "waiting", run: done, tries: Math.max(0, cur.tries - 1), parked: { thread: r.thread, branch: r.branch }, retryRun: undefined } as KeptTask)
    record(q, { what: "lost", who: "task", n: cur.n, server: done.server, model: done.model, cause: "limit", why: `The model ${lm} has reached its limit.` })
    return
  }
  if (l.lost) {
    void settle(done)
    leftBehind(done)
    taskWaits.delete(id)
    save("task", { ...now, state: "waiting", run: done, tries: Math.max(0, now.tries - 1), parked: { thread: r.thread, branch: r.branch, from: r.server, why: `${r.server} did not answer any more.`, said: l.text && clean(l.text, 1_500) }, retryRun: undefined } as KeptTask)
    record(q, { what: "lost", who: "task", n: now.n, server: done.server, model: done.model, cause: "server", why: l.why })
    maybeOpenTwiceCase(q.id, { step: "task", n: now.n, run: done })
    return
  }
  let saidNo = false
  /** Merit failure: counts towards TASK_TRIES. Cause "answer" parks unfinished work; "fault" starts fresh. */
  const again = async (why: string, cause: FailCause) => {
    let cur: KeptTask | undefined = now
    let parked: KeptTask["parked"]
    if (cause === "answer") {
      const s = serverOf(r)
      if (s?.load?.online && (!s.rented || s.rented.state === "awake")) {
        const res = await Promise.race([
          t3.park(s, r).catch((e): { ok: false; why: string } => ({ ok: false, why: message(e) })),
          Bun.sleep(60_000).then(() => ({ ok: false as const, why: "Parking took too long." })),
        ])
        if (!res.ok && res.why) why = `${why} (Not parked: ${res.why})`
      }
      cur = current()
      if (!cur) return
      parked = { thread: r.thread, branch: r.branch }
    }
    void settle(done)
    taskWaits.delete(id)
    const tried = [...(cur.tried ?? []), clean(why, 10_000)]
    // Whoever wrote it says that the plan's own command is wrong: only a new plan can change that, so no second try is lost.
    const state = cur.tries < TASK_TRIES && !(cur.together && cur.tested && saidNo) ? "waiting" : "stuck"
    save("task", { ...cur, run: done, why, tried, state, parked, retryRun: undefined, retryProof: undefined, commit: undefined, base: undefined, proofTarget: undefined, proved: undefined, agentProve: undefined, checked: undefined, notes: undefined, shots: undefined, result: undefined } as KeptTask)
    record(q, { what: "again", n: cur.n, server: done.server, model: done.model, cause, why })
    if (cause === "answer" || cause === "server") maybeOpenTwiceCase(q.id, { step: "task", n: cur.n, run: done })
  }
  const a = l.state === "done" ? t3.answer<{ done?: unknown; small?: unknown; result?: unknown; summary?: unknown; suggests?: unknown; proof?: unknown; shots?: unknown; test?: unknown; commands?: unknown; needs_main?: unknown }>(l.text) : undefined
  if (!a || typeof a.done !== "boolean") return await again(l.why ?? "It ended without a result.", "answer")
  const rawSummary = clean(a.summary, 2_000)
  const full = now.role === "scout" ? clean(a.summary, REPORT_MAX + 1) : ""
  const summary = now.role !== "scout" ? clean(a.summary, 300) : full.length > REPORT_MAX ? `${full.slice(0, REPORT_MAX - REPORT_CUT.length)}${REPORT_CUT}` : full
  const result = clean(a.result, 200) || undefined
  const nqSmall = fresh(q)
  if (nqSmall?.small && a.small === false) {
    void settle(done)
    return void leaveLane(nqSmall, rawSummary || "The builder found this is not a small change.", r.branch)
  }
  // A command of the plan was wrong itself, and here is the right one: no new plan for that.
  const fixes = now.tested ? readCommandFixes(a.commands, (fresh(q)?.proofs ?? []).flatMap(pr => pr.state === "bad" && pr.what.run ? [pr.what.run] : [])) : []
  if (fixes.length) { rightCommands(q, fixes); Object.assign(now, withCommands(now, fixes)) }
  saidNo = a.done !== true && !fixes.length
  // Not a failed try: it cannot go on without newer work, so it gets that and goes on.
  const need = saidNo && now.role !== "scout" && !now.gotMain ? clean(a.needs_main, 300) : ""
  if (need) return takeMain(p, q, { ...now, run: done }, need)
  if (saidNo) return await again(rawSummary || "It said that it is not done.", "fault")
  if (now.role === "scout") {
    if (!summary) return await again("The scout reported nothing.", "answer")
    void settle(done)
    taskWaits.delete(id)
    save("task", { ...now, state: "done", run: done, summary, result, suggests: suggestions(a.suggests), why: undefined, parked: undefined, retryRun: undefined, retryProof: undefined } as KeptTask)
    return updateQuestWait(p, q, { what: "done", n: now.n, server: done.server })
  }
  const righted = now.tested ? clean(a.test, 600) : ""
  if (righted) { const nq = fresh(q); if (nq) save("quest", { ...nq, testsRighted: [...(nq.testsRighted ?? []), righted].slice(-10) } as Kept) }
  const agentProve = readProve(a.proof)
  if (agentProve.some(e => !!e.run && changesHome(e.run))) {
    const nq = fresh(q)
    if (!nq) return
    return failTaskProof(
      p,
      nq,
      { ...now, run: done },
      B,
      "A proof command must not change HOME (then mise does not find bun).",
    )
  }
  if (now.needsProof && !(now.prove?.length) && !hasRequiredTaskProof(agentProve)) {
    const nq = fresh(q)
    if (!nq) return
    return failTaskProof(
      p,
      nq,
      { ...now, run: done },
      B,
      "This task needs proof: add at least one proof entry with a command and before: true (fails on the old code), or a why with a picture or page.",
    )
  }
  const res = await git(p, `if c=$(git rev-parse -q --verify "refs/remotes/origin/$T" 2>/dev/null); then
  echo "@commit $c"
  if b=$(git merge-base "$c" "origin/$B" 2>/dev/null); then
    echo "@base $b"
  fi
elif [ -n "$MUST" ]; then
  echo "The branch $T was not pushed." >&2; exit 8
else
  echo "@none"
  if h=$(git rev-parse -q --verify "refs/remotes/origin/$B" 2>/dev/null); then
    echo "@qhead $h"
  fi
fi`, { T: r.branch ?? "", B, MUST: now.role === "tester" || fixes.length ? "" : "1" })
  if (!res.ready) return wait(fresh(q), gitWait(res.err), id)
  // Written into while git resolved the branch: its next answer counts.
  if (!current()) return
  if (!res.ok) return again(res.err, "fault")
  const commit = /^@commit ([0-9a-f]{40,64})$/m.exec(res.out)?.[1]
  const base = /^@base ([0-9a-f]{40,64})$/m.exec(res.out)?.[1]
  const qhead = /^@qhead ([0-9a-f]{40,64})$/m.exec(res.out)?.[1]
  const shots = readShots(a.shots)
  const wants = mergeProve(now.prove, agentProve)
  if (!commit) {
    if (!wants.length || !qhead) {
      if (shots?.length) await takeShots(q, p, { ...now, run: done, shots })
      const after = current()
      if (!after) return
      void settle(done)
      taskWaits.delete(id)
      save("task", { ...after, state: "done", run: done, summary, result, why: undefined, parked: undefined, retryRun: undefined, retryProof: undefined } as KeptTask)
      return updateQuestWait(p, q, { what: "done", n: after.n, server: done.server })
    }
    const stored = save("task", {
      ...now, run: done, commit: undefined, base: undefined, proofTarget: qhead, summary, result,
      agentProve: agentProve.length ? agentProve : undefined, proofs: undefined, proved: undefined,
      shots, check: undefined, checked: undefined, notes: undefined, checkTries: 0, why: undefined, parked: undefined, retryRun: undefined, retryProof: undefined,
    } as KeptTask) as KeptTask
    if (fresh(q)?.state === "working") return joinPart(p, fresh(q)!, stored, B)
    return
  }
  const stored = save("task", {
    ...now, run: done, commit, base, proofTarget: undefined, summary, result,
    agentProve: agentProve.length ? agentProve : undefined, proofs: undefined, proved: undefined,
    shots, check: undefined, checked: undefined, notes: undefined, checkTries: 0, why: undefined, parked: undefined, retryRun: undefined, retryProof: undefined,
  } as KeptTask) as KeptTask
  if (fresh(q)?.state === "working") return joinPart(p, fresh(q)!, stored, B)
}

async function changedFiles(p: Project, q: Kept, B: string): Promise<string[]> {
  const g = await git(p, `git diff --name-only "origin/$MAIN...$REF" 2>/dev/null | sed 's/^/@file /' || true`, { REF: q.commit || `origin/${B}` })
  if (g.ready && g.ok) {
    const files = parseFiles(g.out)
    if (files.length) return files
  }
  return (q.files ?? []).slice(0, 40)
}

/** What was changed by each finished part, as its commit says. */
async function partFiles(p: Project, q: Kept): Promise<Map<number, string[]>> {
  const done = (tasksOf(q) as KeptTask[]).filter(t => t.state === "done" && t.role !== "scout" && t.run)
  const out = new Map(done.map(t => [t.n, (t.files ?? []).map(cleanPath).filter(f => f && f !== ".")]))
  const list = done.filter(t => t.commit && t.base).map(t => `${t.n} ${t.base} ${t.commit}`)
  if (!list.length) return out
  const g = await git(p, `while read -r n b c; do git diff --name-only "$b" "$c" 2>/dev/null | head -300 | sed "s/^/@file $n /" || true; done <<< "$LIST"`, { LIST: list.join("\n") })
  if (g.ready && g.ok) for (const t of done) {
    const files = [...g.out.matchAll(new RegExp(`^@file ${t.n} (.+)$`, "gm"))].map(m => m[1]!.trim())
    if (files.length) out.set(t.n, files)
  }
  return out
}

type Fix = { problems: string[]; files?: string[]; owner?: KeptTask }

/** Gives each failure to the one who wrote that part. They all repair at the same time. After two rounds new eyes look at it. */
function shareOut(q: Kept, items: { text: string; n?: number; output?: boolean }[], parts: Map<number, string[]>): Fix[] {
  const done = (tasksOf(q) as KeptTask[]).filter(t => t.state === "done" && t.role !== "scout" && t.run && !t.merge)
  // One thread may have written several parts: its newest one stands for all.
  const newest = new Map<string, KeptTask>(), files = new Map<string, Set<string>>()
  for (const t of done) {
    newest.set(t.run!.thread, t)
    const set = files.get(t.run!.thread) ?? new Set<string>()
    for (const f of parts.get(t.n) ?? []) set.add(f)
    files.set(t.run!.thread, set)
  }
  if (!newest.size) return []
  const owners: Owner[] = [...newest.values()].map(t => ({ n: t.n, files: [...files.get(t.run!.thread)!] }))
  const biggest = [...owners].sort((a, b) => b.files.length - a.files.length)[0]!
  const problems = new Map<number, string[]>()
  const give = (n: number, text: string) => problems.set(n, [...(problems.get(n) ?? []), text])
  for (const x of items) {
    const by = x.n === undefined ? undefined : done.find(t => t.n === x.n)
    if (by) { give(newest.get(by.run!.thread)!.n, x.text); continue }
    if (!x.output) { give((bestOwner(x.text, owners) ?? biggest).n, x.text); continue }
    const lines = blame(x.text, owners)
    const named = [...lines.keys()].filter(n => n)
    if (named.length < 2) { give(named[0] ?? biggest.n, x.text); continue }
    const head = x.text.split("\n", 1)[0]!
    const rest = lines.get(0) ?? []
    for (const n of named) give(n, [head, ...lines.get(n)!, ...(n === named[0] ? rest : [])].join("\n"))
  }
  const again = q.round < ROUNDS || (q.testRounds ?? 0) % 3 !== 2
  return [...problems].slice(0, 8).map(([n, list]) => ({
    problems: list, files: owners.find(o => o.n === n)!.files.slice(0, 40),
    ...(again && { owner: done.find(t => t.n === n) }),
  }))
}

// --- Tested once, together ---

const testing = new Set<string>()
/** A landing waits for a workshop, so no new test takes the next one. */
const landWaits = new Map<string, number>()
const numbers = (nums: number[]) => nums.length === 1 ? `quest ${nums[0]}` : `quests ${nums.slice(0, -1).join(", ")} and ${nums.at(-1)}`

async function joinAll(p: Project, group: Kept[]): Promise<Joined | Wait> {
  const g = await git(p, JOIN_ALL, { LIST: group.map(q => `${q.n} ${q.commit}`).join("\n"), LEAD: String(group[0]!.n) })
  if (!g.ready) return gitWait(g.err)
  const j = g.ok ? readJoin(g.out) : undefined
  // Kept with the quest while the test runs, so without the long lists of files.
  if (j) j.said = g.out.split("\n").filter(l => /^@(?!file )/.test(l)).join("\n")
  if (!j) throw new Error(`The finished quests could not be put together: ${g.err}`)
  return j
}

/** The quest as it is, without what others brought to main since: it is tried like this while it waits for its turn. */
async function ownVersion(p: Project, q: Kept): Promise<Joined | Wait> {
  const g = await git(p, OWN, { N: String(q.n), COMMIT: q.commit! })
  if (!g.ready) return gitWait(g.err)
  const j = g.ok ? readJoin(g.out) : undefined
  if (!j) throw new Error(`The quest's own version could not be read: ${g.err}`)
  j.said = g.out
  return j
}

/** Compiles and tests exactly this version, with the proofs of every quest in it. What two quests prove alike runs once. */
async function proveAll(p: Project, on: Server | undefined, group: Kept[], j: Joined, live: (q: Kept) => boolean, landing = false): Promise<Wait | Map<string, Proof[]>> {
  const wants: Prove[] = [], bases: (string | undefined)[] = [], first = new Set<number>(), news = new Set<number>(), at = new Map<string, number>()
  const plans = group.map(q => {
    const now = fresh(q) ?? q
    const plan = startFirst(collectQuestProofs(tasksOf(now), now.proofs), j.starts, landing, j.older)
    const failed = new Set((now.proofs ?? []).filter(pr => pr.state === "bad").map(pr => pr.id))
    const where = plan.runWants.map((full, i) => {
      // That it fails on the old code is shown once. After that only the new version counts.
      const { before: _b, files: _f, ...now_ } = full
      const shown = plan.entries[plan.runIndexes[i]!]?.before
      const w: Prove = landing || (shown && (shown.late || shown.code !== (full.exit ?? 0))) ? now_ : full
      const key = `${proveKey(w)}|${w.before ? `${plan.runBases[i]}|${w.files?.join()}` : ""}|${w.minutes ?? ""}`
      let k = at.get(key)
      if (k === undefined) { k = wants.push(w) - 1; bases.push(plan.runBases[i] === OLD_MAIN ? j.main : plan.runBases[i]); at.set(key, k) }
      if (failed.has(plan.runIds[i]!)) first.add(k)
      if (full.before) news.add(k)
      return k
    })
    return { q, plan, where }
  })
  const share = (proofs?: Proof[]) => new Map(plans.map(({ q, plan, where }) => [q.id, mergeQuestProofs(plan, proofs && where.map(k => proofs[k]!), q.proofs)]))
  const show = (proofs?: Proof[]) => {
    const all_ = share(proofs)
    for (const { q } of plans) if (live(q)) save("quest", { ...fresh(q)!, proofs: all_.get(q.id) } as Kept)
  }
  show()
  const res = await prove(p, { quest: group[0]!.id, commit: j.head, wants, bases, first: [...first], ...(on && { on }), ...((!on || group.every(q => q.small)) && { light: true }), most: TEST_MOST.seconds, ...(j.main && { main: j.main, news: [...news] }), onUpdate: show })
  return "wait" in res ? res : share(res.proofs)
}

/** The parts show what the shared test said about them. */
function tellParts(q: Kept, proofs: Proof[]) {
  for (const t of tasksOf(q)) if (t.proofs?.some(pr => pr.what.run)) {
    const next = t.proofs.map(pr => {
      const got = pr.what.run ? proofs.find(o => o.what.run && proveKey(o.what) === proveKey(pr.what)) : undefined
      return got ? { ...got, id: pr.id, n: t.n, what: pr.what } : pr
    })
    save("task", { ...t, proofs: next })
  }
}

async function testFailed(p: Project, q: Kept, proofs: Proof[], landing: boolean) {
  const bad = proofs.filter(pr => pr.state === "bad")
  const budget = Math.max(400, Math.floor(6_000 / bad.length))
  const texts_ = await Promise.all(bad.map(async pr => await proofText(pr, budget) || pr.why || "Proof failed."))
  const [parts, files] = await Promise.all([partFiles(p, q), changedFiles(p, q, branchOf(q))])
  const now = fresh(q)
  if (get("project", p.id)?.archived || now?.state !== q.state || now.commit !== q.commit) return
  tellParts(now, proofs)
  const kept = save("quest", { ...now, proofs } as Kept) as Kept
  const applied = applyFindings(kept.findings, texts_.map(text => ({ text, weight: "must" as const, was: proofWas(text, kept.findings) })), kept.round, new Set(), !landing)
  repair(kept, texts_, undefined, false, {
    files,
    roundBump: !landing,
    title: landing ? "Repair what broke together with the newest version" : "Repair failing proof",
    findings: applied.findings,
    findingNums: applied.musts.map(m => m.n),
    allNew: applied.musts.every(m => m.isNew),
    tested: true,
    fixes: shareOut(kept, bad.map((pr, i) => ({ text: texts_[i]!, output: true, ...(!checksAll(pr.what.run ?? "") && { n: pr.n }) })), parts),
  })
}

/** Those of a group that seem to have broken the shared test: by their own proofs, and by the files that the output names. */
async function suspectsOf(proofs: Map<string, Proof[]>, group: Kept[], files: Map<number, string[]>): Promise<Kept[]> {
  const guilty = new Set<number>()
  const owners = group.map(q => ({ n: q.n, files: files.get(q.n) ?? q.files ?? [] }))
  for (const q of group) for (const pr of proofs.get(q.id) ?? []) if (pr.state === "bad") {
    const alike_ = group.filter(o => proofs.get(o.id)?.some(x => proveKey(x.what) === proveKey(pr.what)))
    if (alike_.length === 1) guilty.add(q.n)
    else for (const n of blame(await proofText(pr, 6_000), owners).keys()) if (n) guilty.add(n)
  }
  return group.filter(q => guilty.has(q.n))
}

const clashWhy = (p: Project, B: string) => `The branch origin/${B} no longer merges with origin/${p.branch}. Merge origin/${p.branch} into your branch and solve the conflicts without losing either side.`
function clashed(p: Project, q: Kept, j: Joined) {
  const now = fresh(q)
  if (!now || now.state !== q.state) return
  askTurn(p, now, { files: j.clash.get(q.n) ?? [], other: now.moved?.by ?? (j.subject ? `main: ${clean(j.subject, 180)}` : undefined), from: mainFrom(now) })
}

/** A finished quest that clashes with main. With the turn it is joined now, else it waits for it. */
function askTurn(p: Project, q: Kept, clash: Clash) {
  if (q.turn) return repair(q, [q.turn.with?.length ? joinAllWhy(p.branch, branchOf(q), riding(q).map(car)) : clashWhy(p, branchOf(q))], undefined, true, clash)
  move(q, { state: "judging", judge: undefined, commit: undefined, provedCommit: undefined, tested: undefined, trying: undefined, clash }, { what: "step", step: "join" })
}

const car = (q: Kept): Car => ({ n: q.n, title: q.title, wish: q.goal, built: q.built })
/** The quests that ride with this one now. */
const riding = (q: Kept): Kept[] => {
  const with_ = (fresh(q) ?? q).turn?.with
  return with_?.length ? (all("quest") as Kept[]).filter(o => o.project === q.project && with_.includes(o.n) && o.ride === q.n && o.state === "judging" && !!o.passed) : []
}

/** Ends a train: the branch of the lead goes back to what it was, and all wait again. Those in `out` go alone from now on. */
function leaveTrain(q: Kept, out: number[], why: string) {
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
function turnTick(p: Project) {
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

/** Tests these quests together in a workshop that is held. When it fails, the guilty one is found by files or by halving, and only that one goes back. */
async function sift(p: Project, on: Server, group: Kept[]): Promise<void> {
  const same = (q: Kept) => { const now = fresh(q); return !get("project", p.id)?.archived && now?.state === "judging" && !now.judge && now.commit === q.commit }
  const ready = group.filter(same)
  if (!ready.length) return
  const commits = ready.map(q => `${q.n} ${q.commit}`).join("\n")
  // What one quest is by itself is read anew each time: it costs nothing, and what Ichor makes of it may have changed.
  const was = !(ready.length === 1 && ready[0]!.clash) && ready.every(q => q.trying?.commits === commits && q.trying.join === ready[0]!.trying?.join) ? readJoin(ready[0]!.trying!.join) : undefined
  const j = was ?? (ready.length === 1 && ready[0]!.clash ? await ownVersion(p, ready[0]!) : await joinAll(p, ready))
  if ("wait" in j) { for (const q of ready) if (same(q)) wait(q, j); return }
  if (!was && j.said) for (const q of ready) if (same(q)) save("quest", { ...fresh(q)!, trying: { join: j.said, commits, server: on.id } } as Kept)
  if (was) for (const q of ready) if (same(q) && fresh(q)!.trying && fresh(q)!.trying!.server !== on.id) save("quest", { ...fresh(q)!, trying: { ...fresh(q)!.trying!, server: on.id } } as Kept)
  // It clashes with the main branch: judging() joins it again and finds the same, so it is solved there.
  for (const q of ready) if (j.clash.has(q.n) && same(q)) clashed(p, q, j)
  const inside = ready.filter(q => (j.in.includes(q.n) || j.there.includes(q.n)) && same(q))
  if (!inside.length) return
  const nums = inside.map(q => q.n)
  for (const q of inside) {
    const now = fresh(q)!, others = nums.filter(n => n !== q.n)
    move(now, { why: undefined }, ...closeWait(now), { what: "step", step: "test", server: on.id, ...(others.length && { why: `Together with ${numbers(others)}.` }) })
  }
  // Who rides with it is tested in the same run.
  const lead = inside.length === 1 ? inside[0]! : undefined, cars = lead ? riding(lead) : []
  const there = (q: Kept) => cars.includes(q) ? riding(lead!).some(o => o.id === q.id) : same(q)
  const proofs = await proveAll(p, on, [...inside, ...cars], j, there)
  if ("wait" in proofs) { for (const q of inside) if (same(q)) wait(fresh(q), proofs); return }
  const failed = [...inside, ...cars].some(q => proofs.get(q.id)!.some(pr => pr.state === "bad"))
  if (failed && cars.length && same(lead!)) {
    const files = new Map([...j.files, ...cars.map(o => [o.n, o.files ?? []] as const)])
    const out = (await suspectsOf(proofs, [lead!, ...cars], files)).filter(o => o.id !== lead!.id).map(o => o.n)
    if (out.length) return leaveTrain(lead!, out, `The shared test failed over ${numbers(out)}, which left the train.`)
  }
  for (const o of cars) if (!failed && there(o)) save("quest", { ...fresh(o)!, proofs: proofs.get(o.id) } as Kept)
  if (!failed) {
    for (const q of inside) if (same(q)) {
      const got = proofs.get(q.id)!
      tellParts(q, got)
      move(fresh(q)!, { proofs: got, provedCommit: q.commit, trying: undefined, tested: { commit: j.head, tree: j.tree, ...(j.ref && { ref: j.ref }), with: nums }, why: undefined }, { what: "step", step: "start" })
    }
    return
  }
  if (inside.length === 1) { if (same(inside[0]!)) await testFailed(p, fresh(inside[0]!)!, proofs.get(inside[0]!.id)!, false); return }
  const [likely, others] = halves(inside, await suspectsOf(proofs, inside, j.files))
  // What they said together says nothing about each one yet.
  for (const q of inside) if (same(q)) save("quest", { ...fresh(q)!, proofs: q.proofs, trying: undefined } as Kept)
  await sift(p, on, others)
  await sift(p, on, likely)
}

/** Gives a free workshop to all quests of a workspace that are built and joined, at most TOGETHER_MOST at once. */
function testTick(p: Project) {
  const now = Date.now()
  const ready = (all("quest") as Kept[]).filter(q =>
    q.project === p.id && q.state === "judging" && !q.judge && !q.short && !!q.commit && (!q.small || q.smallChecked === q.commit) && (!q.moved || !!q.trying || !!q.clash) && !(q.clash && q.passed) && q.provedCommit !== q.commit
    && !testing.has(q.id) && (fails.get(`test ${q.id}`)?.until ?? 0) <= now && collectQuestProofs(tasksOf(q), q.proofs).runWants.length > 0)
    // Nearest to live first: what the Angel has passed (a train above all), then more rounds, then the oldest.
    .sort((a, b) => Number(!!b.small) - Number(!!a.small) || Number(isLeftover(a)) - Number(isLeftover(b)) || (b.turn?.with?.length ?? 0) - (a.turn?.with?.length ?? 0) || Number(!!b.passed) - Number(!!a.passed) || b.round - a.round || a.at - b.at)
  if (!ready.length) return
  // One line of a page has one short test. It waits for no workshop and for no other test: two small quests waited four minutes for 40 seconds
  // of work (26 December 2026).
  const small = ready.filter(q => q.small && !q.clash && !q.turn?.with?.length), quick = small.length ? lightShop(p) : undefined
  if (quick && !("wait" in quick)) {
    for (const q of small) testing.add(q.id)
    once(`test ${small[0]!.id}`, async () => { try { await sift(p, quick.server, small) } finally { for (const q of small) testing.delete(q.id) } },
      (why, n) => { if (n < 6) wait(fresh(small[0]!), why); else stuck(fresh(small[0]!) ?? small[0]!, why, "error") })
    return
  }
  // Ichor was started again in the middle of a test: the same quests go on with the same version.
  const going_ = ready.find(q => q.trying)?.trying?.commits
  const same = going_ === undefined ? [] : ready.filter(q => q.trying?.commits === going_)
  const group = same.length && same.length === going_!.split("\n").length ? same
    : ready[0]!.clash || ready[0]!.turn?.with?.length ? [ready[0]!] : ready.filter(q => !q.clash && !q.turn?.with?.length).slice(0, TOGETHER_MOST)
  const shop = landWaits.size && !shopSpare(p) ? undefined : takeShop(p, `Test of ${numbers(group.map(q => q.n))}`, undefined, group[0]!.trying?.server)
  if (!shop) { for (const q of ready) { shopWaits(p, `Test of quest ${q.n}`); wait(q, shopWait(p)) } return }
  for (const q of group) {
    testing.add(q.id)
    const cur = fresh(q)
    if (cur && (cur.wait || cur.why)) move(cur, { why: undefined }, ...closeWait(cur))
  }
  // The first of them stands for the group when something goes wrong that is nobody's fault, such as a server that is gone.
  const lead = group[0]!
  once(`test ${lead.id}`, async () => {
    try { await sift(p, shop.server, group) } finally {
      shop.leave()
      for (const q of group) testing.delete(q.id)
    }
  }, (why, n) => { if (n < 6) wait(fresh(lead), why); else stuck(fresh(lead) ?? lead, why, "error") })
}

function readAsked(raw: unknown, knownIds: Set<string>): Quest["asked"] {
  if (!Array.isArray(raw)) return undefined
  const out: NonNullable<Quest["asked"]> = []
  for (let i = 0; i < Math.min(raw.length, FINDINGS_MAX); i++) {
    const item = raw[i]
    if (!item || typeof item !== "object" || Array.isArray(item)) continue
    const rec = item as { of?: unknown; what?: unknown; there?: unknown; saw?: unknown; proof?: unknown; proofs?: unknown }
    const ofN = typeof rec.of === "number" && Number.isInteger(rec.of) && rec.of > 0 ? rec.of : i + 1
    const what = clean(rec.what, 500)
    const saw = clean(rec.saw, 1_000)
    if (!what && !saw) continue
    const rawIds = rec.proof !== undefined ? rec.proof : rec.proofs
    const ids = [...new Set(
      list(rawIds, 20)
        .filter((x): x is string => typeof x === "string")
        .map(x => x.trim())
        .filter(id => knownIds.has(id)),
    )]
    out.push({ of: ofN, what, there: rec.there === true, saw, proofs: ids })
  }
  return out.length ? out : undefined
}

async function judging(p: Project, q: Kept) {
  if (get("project", p.id)?.archived) return
  // A finished quest that clashes with main is tried on its own version while it waits. When the Angel has passed it, it waits for its turn.
  if (q.unjoin && !testing.has(q.id)) {
    const back = await git(p, `git push -q -f origin "origin/$B:refs/heads/$B-was"
git cat-file -e "$BEFORE^{commit}" 2>/dev/null || git fetch -q origin "$BEFORE"
git push -q -f origin "$BEFORE:refs/heads/$B"`, { B: branchOf(q), BEFORE: q.unjoin })
    if (!back.ready) return wait(q, gitWait(back.err))
    if (!back.ok) throw new Error(`The branch could not go back to before the join: ${back.err}`)
    return void move(q, { unjoin: undefined, commit: undefined })
  }
  const early = !!q.clash
  if (testing.has(q.id) || (early && q.passed)) return
  // The Angel had passed it before the short helper check went away. The test before going live takes its place.
  if (q.short && q.short.by && q.judge && !q.judge.ended && q.judge.thread !== q.short.by.thread) void halt(q.judge)
  if (q.short) return void move(q, { state: "pushing", judge: q.short.by ?? q.judge, short: undefined, why: undefined }, ...closeWait(q), { what: "pushing" })
  const B = branchOf(q)
  if (!q.judge) {
    if (stepIsHeld(q, "judge")) return
    let cur = q
    let smallRawDiff: string | undefined
    // What was tested goes to the Angel as it is. What reached the main branch since then is joined before going live.
    if (early && !cur.commit) {
      const own = await git(p, `echo "@head $(git rev-parse "origin/$B")"`, { B })
      if (!own.ready) return wait(cur, gitWait(own.err))
      const commit = /^@head ([0-9a-f]{40,64})$/m.exec(own.out)?.[1], latest = fresh(cur)
      if (!commit) throw new Error(`The branch of the quest is gone: ${own.err}`)
      if (!latest?.clash || latest.state !== "judging" || latest.judge) return
      const stored = move(latest, { commit })
      if (!stored) return
      cur = stored
    }
    if (!early && (!cur.commit || (cur.moved && !cur.trying && cur.provedCommit !== cur.commit))) {
      const movedAt = cur.moved?.at
      // It is judged together with what came to the main branch meanwhile.
      stepEvent(cur, "join")
      const cars = riding(cur)
      const m = await git(p, `git checkout -q -B judge "origin/$B"
onto=$(git rev-parse "origin/$MAIN")
echo "@own $(git rev-parse HEAD)"
ok=1
for r in "origin/$MAIN" $CARS; do git merge -q --no-edit "$r" >/dev/null 2>&1 || { ok=0; break; }; done
if [ "$ok" -eq 0 ]; then
  git diff --name-only --diff-filter=U | sed 's/^/@file /'
  git merge --abort 2>/dev/null || true
  printf '@subj %s\\n' "$(git log -1 --format='%s' "origin/$MAIN" 2>/dev/null | head -n 1)"
  echo @conflict
  exit 9
fi
git push -q origin "HEAD:refs/heads/$B"
printf '@onto %s\\n@head %s\\n' "$onto" "$(git rev-parse HEAD)"
if [ "\${SMALL:-0}" = "1" ]; then
  printf '@diff-start\\0'
  git diff --name-status -z --no-renames "origin/$MAIN...HEAD"
  printf '@diff-end\\n'
fi`, { B, CARS: cars.map(o => `origin/${branchOf(o)}`).join(" "), ...(cur.small && { SMALL: "1" }) })
      if (get("project", p.id)?.archived) return
      if (!m.ready) return wait(cur, gitWait(m.err))
      const own = /^@own ([0-9a-f]{40,64})$/m.exec(m.out)?.[1], turn = fresh(cur)?.turn
      if (own && turn?.with?.length && !turn.before) save("quest", { ...fresh(cur)!, turn: { ...turn, before: own } } as Kept)
      if (/^@conflict$/m.test(m.out)) {
        const latest = fresh(cur) ?? cur
        const files = parseFiles(m.out)
        const subj = /^@subj (.*)$/m.exec(m.out)?.[1]?.trim() ?? ""
        const other = latest.moved?.by ?? (subj ? `main: ${clean(subj, 180)}` : undefined)
        return askTurn(p, latest, { files, other, from: mainFrom(latest) })
      }
      const commit = /^@head ([0-9a-f]{40,64})$/m.exec(m.out)?.[1]
      const onto = /^@onto ([0-9a-f]{40,64})$/m.exec(m.out)?.[1]
      if (!m.ok || !commit) throw new Error(`The quest could not be put together with ${p.branch}: ${m.err}`)
      if (cur.small) smallRawDiff = extractBlock(m.out, "@diff-start", "@diff-end")
      const latest = fresh(cur)
      if (!latest || latest.state !== "judging" || latest.judge) return
      const clearMoved = latest.moved?.at === movedAt ? { moved: undefined } : {}
      const stored = move(latest, {
        commit,
        ...(latest.small && onto && { onto }),
        smallChecked: latest.commit === commit ? latest.smallChecked : undefined,
        provedCommit: latest.commit === commit ? latest.provedCommit : undefined,
        ...clearMoved,
      })
      if (!stored) return
      cur = stored
    }
    if (cur.small && cur.smallChecked !== cur.commit) {
      if (smallRawDiff === undefined) {
        const g = await git(p, `${FETCH_COMMIT}
git checkout -q --detach "$COMMIT"
printf '@diff-start\\0'
git diff --name-status -z --no-renames "origin/$MAIN...HEAD"
printf '@diff-end\\n'`, { COMMIT: cur.commit! })
        if (get("project", p.id)?.archived) return
        if (!g.ready) return wait(cur, gitWait(g.err))
        if (g.ok) smallRawDiff = extractBlock(g.out, "@diff-start", "@diff-end")
        if (smallRawDiff === undefined) return wait(cur, gitWait(g.err || "Could not read changed files."))
      }
      const entries = parseNameStatusZ(smallRawDiff)
      const bad = forbiddenSmall(entries)
      if (bad) return void leaveLane(cur, bad, lastTryBranch(cur))
      const checked = move(cur, { smallChecked: cur.commit, files: entries.map(e => normalizePath(e.path)) })
      if (!checked) return
      cur = checked
    }
    if (cur.provedCommit !== cur.commit) {
      const plan = collectQuestProofs(tasksOf(cur), cur.proofs)
      // The next free workshop takes it, together with other quests that are ready.
      if (plan.runWants.length) return
      const proven = move(cur, { ...(plan.entries.length && { proofs: mergeQuestProofs(plan) }), provedCommit: cur.commit, tested: undefined })
      if (!proven) return
      cur = proven
    }
    const proofsText = await formatProofs(cur.proofs, 600)
    const beforeJudge = fresh(cur)
    if (get("project", p.id)?.archived || !beforeJudge || beforeJudge.state !== "judging" || beforeJudge.judge) return
    const starts = (beforeJudge.starts ?? 0) + 1
    const godNote = beforeJudge.godNote?.step === "judge" ? beforeJudge.godNote.text : undefined
    const r = await agent(p, "judge", q.id, { title: t3.titles.judge(beforeJudge), base: `origin/${beforeJudge.tested?.commit !== beforeJudge.commit && beforeJudge.tested?.ref ? beforeJudge.tested.ref : B}`, branch: `${B}-judge-${starts}`, media: beforeJudge.media, model: beforeJudge.plan?.judge, ...(beforeJudge.small && { effort: "medium" }), instead: beforeJudge.instead, avoid: builtWith(q.id),
      message: files => beforeJudge.small
        ? prompts.look(p, beforeJudge, { files, proofs: proofsText || undefined })
        : prompts.judge(p, beforeJudge, { tasks: tasksOf(beforeJudge), known: known(p, beforeJudge, { noLeaderNotes: true }), knows: knows(beforeJudge), files, proofs: proofsText || undefined, godNote, siblings: campaignSiblings(beforeJudge), with: beforeJudge.tested?.ref ? beforeJudge.tested.with.filter(n => n !== beforeJudge.n) : undefined, passed: beforeJudge.passed, early: !!beforeJudge.clash, cars: riding(beforeJudge).map(car), righted: beforeJudge.testsRighted }) })
    if ("wait" in r) return wait(beforeJudge, r)
    // Words that were added meanwhile made a new task, so this judge is one too early.
    const now = fresh(beforeJudge)
    const ev: Event[] = now && !judgeOpen(now, now.round) ? [{ what: "judge", n: now.round, server: r.server, model: r.model }] : []
    if (get("project", p.id)?.archived || !move(beforeJudge, { judge: r, commit: beforeJudge.commit, starts, threads: withThread(now ?? beforeJudge, r.thread), why: undefined }, ...closeWait(now ?? beforeJudge), ...ev)) return halt(r)
    return
  }
  const att = await attend(p, { who: "judge", questId: q.id })
  if (att.handled) return
  const { q: now, run: r, look: l } = att
  if (l.state === "busy") {
    const cur = l.link && l.link !== r.link ? save("quest", { ...now, judge: { ...r, link: l.link } }) as Kept : now
    if (cur.small && !cur.slow?.told && Date.now() - runSince(r) > HOUR.look) {
      save("quest", { ...cur, slow: { ...cur.slow, told: true } } as Kept)
      tellRun(r, () => prompts.LOOK_NOW, keepJudge(cur)).catch(e => console.error(`Quest ${cur.n}: the Angel was not asked for its answer:`, message(e)))
      return
    }
    // Its time begins anew once the question has arrived.
    if (sending.has(r.thread)) return
    const overMs = Date.now() - runSince(r) - (cur.small ? HOUR.look : HOUR.angel)
    if (!cur.slow?.judge && overMs > 0 && clockMayReplace(cur, "judge", r, overMs)) {
      const why = replacedWhy("judge", cur.small ? 2 * HOUR.look : HOUR.angel)
      if (move(cur, { judge: undefined, slow: { ...cur.slow, judge: true, told: undefined }, why }, { what: "lost", who: "judge", server: r.server, model: r.model, cause: "answer", why })) void halt(r)
    }
    return
  }
  const a = l.state === "done" && !limitHit(l)
    ? t3.answer<{ passed?: unknown; small?: unknown; built?: unknown; customers?: unknown; look?: unknown; evidence?: unknown; asked?: unknown; findings?: unknown; problems?: unknown; gone?: unknown; shots?: unknown; pair?: unknown; learned?: { memory?: unknown; skills?: unknown } }>(l.text)
    : undefined
  if (a && now.small && a.small === false) {
    void settle(over(r, l.link))
    const reasons = [...readRawFindings(a).map(f => f.text), ...texts(a.evidence, 5, 300)].filter(Boolean)
    return void leaveLane(now, reasons.join("; ") || "The Angel found this is not a small change.", lastTryBranch(now))
  }
  const evidence = texts(a?.evidence, 20, 500)
  if (!a || typeof a.passed !== "boolean") return unusable(now, "judge", r, l, "The Angel gave no verdict with proof")
  const gone = readGone(a.gone)
  let rawFindings = [...readRawFindings(a), ...readMissingAsked(a.asked)]
  let applied = applyFindings(now.findings, rawFindings, now.round, gone, true)
  if (!applied.musts.length && !a.passed && !rawFindings.length) {
    rawFindings = [{ text: "The Angel did not say why.", weight: "must" }]
    applied = applyFindings(now.findings, rawFindings, now.round, gone, true)
  }
  const hasLater = applied.hasLaterGiven || applied.findings.some(f => f.weight === "later" && f.open)
  const asked = readAsked(a.asked, new Set((now.proofs ?? []).map(pr => pr.id)))
  if (!applied.musts.length) {
    if (!evidence.length && !asked?.some(x => x.saw)) return unusable(now, "judge", r, l, "The Angel gave no verdict with proof")
    if (hasLater && !askedUsable(a.asked, prompts.wishesOf(now))) return unusable(now, "judge", r, l, "The Angel gave no usable check of what was asked")
  }
  const judge = over(r, l.link)
  const guilty = [...riderFaults(applied.musts.map(m => m.text), now.turn?.with ?? []).keys()]
  if (guilty.length) {
    void settle(judge)
    record(now, { what: "back", n: now.round, server: judge.server, model: judge.model, cause: "merge", why: applied.musts.map(m => m.text).join(" ") })
    return leaveTrain(now, guilty, `The Angel found that ${numbers(guilty)} did not come through the join, so it left the train.`)
  }
  if (applied.musts.length) {
    void settle(judge)
    if (now.small && now.round >= 2) {
      return void leaveLane(now, `Second quick look still found problems: ${applied.musts.map(m => m.text).join("; ")}`, lastTryBranch(now))
    }
    const [files, parts] = await Promise.all([changedFiles(p, now, B), partFiles(p, now)])
    const after = fresh(now)
    if (get("project", q.project)?.archived || after?.state !== "judging" || !after.judge || !unchanged(after.judge, r)) return
    return repair(after, applied.musts.map(m => m.text), judge, false, {
      files,
      findings: applied.findings,
      findingNums: applied.musts.map(m => m.n),
      allNew: applied.musts.every(m => m.isNew),
      asked,
      fixes: shareOut(after, applied.musts.map(m => ({ text: m.text })), parts),
    })
  }
  const deadline = Date.now() + 25_000
  const fetchBounded = <T>(work: Promise<T>, fallback: T) => {
    const ms = deadline - Date.now()
    if (ms <= 0) return Promise.resolve(fallback)
    return Promise.race([
      work.catch(e => { console.warn("Proof skipped:", message(e)); return fallback }),
      Bun.sleep(ms).then(() => fallback),
    ])
  }
  const baseShots = (fresh(now)?.shots ?? []).filter(s => !s.pair)
  const room = angelRoom(baseShots)
  const judgePair = readPair(a.pair)
  let takenPair: Shot[] = []
  if (judgePair && room >= 2) {
    const [beforeRes, afterRes] = await Promise.all([
      fetchBounded(pictures(judge, p.id, [{ file: judgePair.before, what: "Before" }], 1), []),
      fetchBounded(pictures(judge, p.id, [{ file: judgePair.after, what: "After" }], 1), []),
    ])
    if (beforeRes.length === 1 && afterRes.length === 1) {
      takenPair = [
        { id: beforeRes[0]!.id, what: beforeRes[0]!.what, by: "judge", pair: "before" },
        { id: afterRes[0]!.id, what: afterRes[0]!.what, by: "judge", pair: "after" },
      ]
    }
  }
  const judgeShots = readShots(a.shots)
  let takenShots: { id: string; what: string }[] = []
  const shotsRoom = room - takenPair.length
  if (judgeShots?.length && shotsRoom > 0) {
    takenShots = await fetchBounded(pictures(judge, p.id, judgeShots, shotsRoom), [])
  }
  void settle(judge)
  const after = fresh(now)
  if (get("project", q.project)?.archived || after?.state !== "judging" || !after.judge || !unchanged(after.judge, r)) return
  const oldPair = (after.shots ?? []).filter(s => !!s.pair)
  const existingShots = (after.shots ?? []).filter(s => !s.pair)
  const left = angelRoom(existingShots)
  // Passed before and only joined since: what was seen then still holds, also when this short look says nothing new about it.
  const pair = takenPair.length === 2 ? takenPair : after.passed ? oldPair : []
  const keptPair = left >= 2 ? pair : []
  const addedShots = left - keptPair.length > 0
    ? takenShots.slice(0, left - keptPair.length).map(s => ({ id: s.id, what: s.what, by: "judge" as const }))
    : []
  const mergedShots = [...existingShots, ...addedShots, ...keptPair]
  const shotsUpdate = keptPair.length || addedShots.length || oldPair.length
    ? { shots: mergedShots.length ? mergedShots : undefined }
    : {}
  const free = [...addedShots, ...keptPair.filter(s => s.pair === "after" && !oldPair.includes(s))].map(s => s.id)
  const proofs = free.length && after.proofs?.some(pr => pr.what.picture && !pr.shot)
    ? after.proofs.map(pr => pr.what.picture && !pr.shot && free.length ? { ...pr, shot: free.shift(), why: undefined } : pr)
    : undefined
  const built = clean(a.built, 600) || builtFrom(tasksOf(after))
  const customers = fitSentences(clean(a.customers, 600), 160) || (after.passed ? after.customers : undefined)
  const look = oneLine(clean(a.look, 600)) || undefined
  const learned = { memory: texts(a.learned?.memory, 8, 300), skills: list(a.learned?.skills, 4).map(s => ({ name: clean(s?.name, 60), text: clean(s?.text, 1_500) })).filter(s => s.name && s.text) }
  const ev: Event[] = [{ what: "passed", n: after.round, server: judge.server, model: judge.model }, ...(after.clash ? [] : p.push === "alone" ? [{ what: "pushing" as const }] : [])]
  const next = move(after, { built, customers, look, evidence, ...(asked && { asked }), ...shotsUpdate, ...(proofs && { proofs }), ...(applied.findings.length && { findings: applied.findings }), left: undefined, learned, ...(after.godNote?.step === "judge" && { godNote: undefined }), passed: after.commit, tries: 0, why: undefined,
    // Passed on its own version: now it waits for its turn, is joined once, and the Angel looks only at the join.
    ...(after.clash ? { state: "judging" as const, judge: undefined, commit: undefined, provedCommit: undefined, tested: undefined, trying: undefined } : { judge, state: p.push === "alone" ? "pushing" as const : "push?" as const }) }, ...ev)
  if (next?.state === "push?") {
    const pushLine = next.built ? fitSentences(next.built, LINE_MAX) : ""
    about(next, "push", `${short(next)}${pushLine ? `\n${pushLine}` : ""}`, next.commit ?? "", times(next, "passed"))
  }
}

const normFinding = (s: string) => s.replace(/\s+/g, " ").trim().toLowerCase()

function checkProblems(a: { problems?: unknown; checks?: unknown }): string[] {
  const probs = texts(a.problems, FINDINGS_MAX, FINDING_MAX)
  const seen = new Set(probs.map(normFinding))
  const badChecks = list(a.checks, FINDINGS_MAX)
    .filter(c => c?.passed === false)
    .map(c => {
      const w = clean(c.what, FINDING_MAX), s = clean(c.saw, FINDING_MAX)
      return w && s ? `${w}: ${s}` : w || s
    })
    .filter(x => x && !seen.has(normFinding(x)))
  return [...probs, ...badChecks]
}

type RawFinding = { text: string; plain?: string; weight: "must" | "later"; was?: number; asked?: { of?: number; what: string; saw: string } }

const REPEAT_STOP = new Set(
  "a an and are as at be been being but by can could did do does for from had has have in into is it its just no not of on only or see still that the their them then there these they this those to was were what when where which while who why will with above below also".split(" "),
)
const REPEAT_GENERIC = new Set(
  "absent broken bug bugs error errors fail failed failing fails failure finding findings fix fixed issue issues missing problem problems working works wrong".split(" "),
)

function repeatTokens(s: string): string[] {
  return [...new Set(
    (s.toLowerCase().match(/[\p{L}\p{N}]+(?:[._/-][\p{L}\p{N}]+)*/gu) ?? [])
      .filter(w => !REPEAT_STOP.has(w) && (w.length >= 2 || /^\d+$/.test(w))),
  )]
}

const stemToken = (w: string) =>
  w.length > 4 && w.endsWith("ies") ? `${w.slice(0, -3)}y`
  : w.length > 4 && /(?:s|x|z|ch|sh)es$/.test(w) ? w.slice(0, -2)
  : w.length > 3 && w.endsWith("s") && !w.endsWith("ss") ? w.slice(0, -1)
  : w

function covers(short: string, long: string): boolean {
  const ns = normFinding(short), nl = normFinding(long)
  if (!ns || !nl) return false
  if (ns === nl) return true
  const st = repeatTokens(short)
  const nonGeneric = st.filter(w => !REPEAT_GENERIC.has(w))
  if (!nonGeneric.length) return false
  const lt = repeatTokens(long)
  if (!lt.length) return false
  const lSet = new Set(lt)
  const lStem = new Set(lt.map(stemToken))
  const lPref = new Set(lt.filter(w => w.length >= 6).map(w => w.slice(0, 6)))
  const has = (w: string) => lSet.has(w) || lStem.has(stemToken(w)) || (w.length >= 6 && lPref.has(w.slice(0, 6)))
  if (st.some(w => /^\d+$/.test(w) && !lSet.has(w))) return false
  if (ns.length >= 10 && nl.includes(ns)) return true
  let hit = 0, ngHit = 0
  for (const w of st) {
    if (!has(w)) continue
    hit++
    if (!REPEAT_GENERIC.has(w)) ngHit++
  }
  return (nonGeneric.length >= 2 && ngHit * 4 >= nonGeneric.length * 3)
    || (nonGeneric.length === 1 && ngHit === 1 && st.length >= 2 && hit === st.length)
}

function askedRepeatsFinding(asked: { what: string; saw: string }, text: string, findingText: string): boolean {
  if (normFinding(text) === normFinding(findingText)) return true
  if (covers(asked.saw, findingText) || covers(findingText, asked.saw)) return true
  if (covers(findingText, `${asked.what} ${asked.saw}`)) return true
  if (asked.saw.length <= 2_000 && findingText.length <= 2_000 && alike(asked.saw, findingText)) return true
  return false
}

export function readRawFindings(a: { findings?: unknown; problems?: unknown }): RawFinding[] {
  const out: RawFinding[] = []
  const seen = new Set<string>()
  for (const item of list(a.findings, FINDINGS_MAX)) {
    if (typeof item === "string") {
      const text = clean(item, FINDING_MAX)
      if (text) { out.push({ text, weight: "must" }); seen.add(normFinding(text)) }
      continue
    }
    if (!item || typeof item !== "object") continue
    const rec = item as { text?: unknown; plain?: unknown; stops?: unknown; was?: unknown }
    const said = clean(rec.text, FINDING_MAX)
    if (!said) continue
    const text = rec.stops === "live" ? clean(`${AFTER_LIVE} ${said}`, FINDING_MAX) : said
    const plain = plainLine(rec.plain) || undefined
    const weight: "must" | "later" = rec.stops === "later" || rec.stops === "live" ? "later" : "must"
    const was = typeof rec.was === "number" && Number.isInteger(rec.was) && rec.was >= 0 ? rec.was : undefined
    out.push({ text, ...(plain && { plain }), weight, was })
    seen.add(normFinding(text))
  }
  for (const item of list(a.problems, FINDINGS_MAX)) {
    const text = clean(item, FINDING_MAX)
    if (!text || seen.has(normFinding(text))) continue
    out.push({ text, weight: "must" })
    seen.add(normFinding(text))
  }
  return out
}

export function readMissingAsked(raw: unknown): RawFinding[] {
  const out: RawFinding[] = []
  for (const item of list(raw, FINDINGS_MAX)) {
    if (!item || typeof item !== "object") continue
    const rec = item as { of?: unknown; what?: unknown; there?: unknown; saw?: unknown; was?: unknown; plain?: unknown; live?: unknown }
    if (rec.there === true) continue
    // It can only be seen once people use it, so it stops nobody: quest 74 was sent back four times for chats that cannot exist before it is live.
    const live = rec.live === true
    const what = clean(rec.what, FINDING_MAX)
    const saw = clean(rec.saw, FINDING_MAX)
    const ofN = typeof rec.of === "number" && Number.isInteger(rec.of) && rec.of > 0 ? rec.of : undefined
    const was = typeof rec.was === "number" && Number.isInteger(rec.was) && rec.was >= 0 ? rec.was : undefined
    const label = what || (ofN ? `wish ${ofN}` : "something asked for")
    const text = clean(`${live ? AFTER_LIVE : "Asked for and not there:"} ${label}${saw ? ` (${saw})` : ""}`, FINDING_MAX)
    const plain = plainLine(rec.plain) || undefined
    if (text) out.push({ text, ...(plain && { plain }), weight: live ? "later" : "must", was, asked: { of: ofN, what, saw } })
  }
  return out
}

const readGone = (raw: unknown) => new Set(
  list(raw, FINDINGS_MAX).filter((n): n is number => typeof n === "number" && Number.isInteger(n) && n > 0),
)

function askedUsable(raw: unknown, wishes: { n: number; text: string }[]): boolean {
  if (!Array.isArray(raw)) return false
  const items = raw.slice(0, FINDINGS_MAX)
  if (wishes.length > 0 && !items.length) return false
  const covered = new Set<number>()
  for (const item of items) {
    if (!item || typeof item !== "object") return false
    const rec = item as { of?: unknown; there?: unknown; saw?: unknown }
    if (typeof rec.there !== "boolean") return false
    if (!clean(rec.saw, 1_000)) return false
    if (typeof rec.of === "number" && Number.isInteger(rec.of)) covered.add(rec.of)
  }
  return wishes.every(w => covered.has(w.n))
}

/** What failed in the text of a proof, without times and numbers: the parts of the check, else its lines of error, else the command. */
function failedParts(text: string): Set<string> {
  const lines = text.split("\n").map(l => l.trim())
  const same = (l: string) => l.replace(/\b[0-9a-f]{12,}\b/g, "").replace(/\d+(\.\d+)?/g, "#").replace(/\s+/g, " ").slice(0, 160).toLowerCase()
  const last = lines.findLast(l => /^Failed: \S/.test(l))
  if (last) return new Set(last.slice(8).split(/[,\s]+/).filter(Boolean))
  const parts = lines.filter(l => /^FAIL\b/.test(l)).map(l => same(l.replace(/ \(exit .*$/, "")))
  if (parts.length) return new Set(parts)
  const errors = lines.filter(l => /^(\S*error|\(fail\)|✗|×)/i.test(l) && !/^error: script /.test(l)).map(same)
  return new Set(errors.length ? errors : [same(lines[0] ?? "")])
}

/** 0 when a proof failed over something that no earlier round failed over. Without this every failed check counts as the same old fault, and a quest gives up over three different ones. */
export function proofWas(text: string, earlier: Finding[] | undefined): 0 | undefined {
  const now = failedParts(text)
  return (earlier ?? []).some(f => /^(\$ |Page: |Picture: )/.test(f.text) && [...failedParts(f.text)].some(p => now.has(p))) ? undefined : 0
}

export function applyFindings(
  earlier: Finding[] | undefined,
  incoming: RawFinding[],
  round: number,
  gone: Set<number>,
  closeUnmentionedMusts: boolean,
): { findings: Finding[]; musts: { n: number; text: string; isNew: boolean }[]; hasLaterGiven: boolean } {
  const findings: Finding[] = (earlier ?? []).map(f => ({
    ...f,
    rounds: [...f.rounds],
    ...(f.wishes?.length && { wishes: [...f.wishes] }),
  }))
  const earlierByN = new Map(findings.map(f => [f.n, f]))
  const earlierByNorm = new Map(findings.map(f => [normFinding(f.text), f]))
  const earlierByWish = new Map<number, Finding[]>()
  for (const f of findings) {
    for (const w of f.wishes ?? []) {
      const arr = earlierByWish.get(w)
      if (arr) arr.push(f)
      else earlierByWish.set(w, [f])
    }
  }
  let nextN = 1 + Math.max(0, ...findings.map(f => f.n))

  type Merged = { text: string; plain?: string; weight: "must" | "later"; prev?: Finding; isNew: boolean; fromAsked: boolean; wishes: number[] }
  const merged: Merged[] = []
  const mergedByNorm = new Map<string, Merged>()
  const pushWish = (list: number[], ofN?: number) => { if (ofN !== undefined && !list.includes(ofN)) list.push(ofN) }

  for (const item of incoming) {
    // A wish that only shows in use is a later one like any other. All else that was asked for and is missing is a must.
    if (item.asked && item.weight === "must") continue
    const norm = normFinding(item.text)
    if (!norm) continue
    const byWas = item.was !== undefined && item.was > 0 ? earlierByN.get(item.was) : undefined
    const prev = byWas ?? earlierByNorm.get(norm)
    const itemIsNew = !prev && item.was === 0
    const cur = mergedByNorm.get(norm)
    if (cur) {
      if (!cur.prev && prev) cur.prev = prev
      if (!cur.plain && item.plain) cur.plain = item.plain
      if (item.weight === "must") {
        if (cur.weight !== "must") {
          cur.text = item.text
          cur.weight = "must"
          cur.isNew = !cur.prev && item.was === 0
        } else {
          cur.isNew = cur.isNew && itemIsNew
        }
      } else if (cur.prev) {
        cur.isNew = false
      }
    } else {
      const m: Merged = { text: item.text, ...(item.plain && { plain: item.plain }), weight: item.weight, prev, isNew: itemIsNew, fromAsked: false, wishes: item.asked?.of !== undefined ? [item.asked.of] : [] }
      merged.push(m)
      mergedByNorm.set(norm, m)
    }
  }

  const usedWishPrev = new Set<number>()
  for (const item of incoming) {
    if (!item.asked || item.weight !== "must") continue
    const norm = normFinding(item.text)
    if (!norm) continue
    const byWas = item.was !== undefined && item.was > 0 ? earlierByN.get(item.was) : undefined
    const byNorm = earlierByNorm.get(norm)
    const sameRoundMust = merged.find(m => !m.fromAsked && m.weight === "must" && askedRepeatsFinding(item.asked!, item.text, m.text))
    if (sameRoundMust) {
      pushWish(sameRoundMust.wishes, item.asked.of)
      if (!sameRoundMust.plain && item.plain) sameRoundMust.plain = item.plain
      if ((item.was !== undefined && item.was > 0) || byNorm) {
        sameRoundMust.isNew = false
        if (!sameRoundMust.prev) sameRoundMust.prev = byWas ?? byNorm
      }
      continue
    }

    let prev: Finding | undefined
    let itemIsNew: boolean
    if (item.was !== undefined && item.was > 0) {
      prev = byWas ?? byNorm
      itemIsNew = false
    } else if (item.was === 0) {
      prev = byNorm
      itemIsNew = !prev
    } else {
      const byWish = item.asked.of !== undefined ? earlierByWish.get(item.asked.of) : undefined
      const picked = byWish?.find(f => f.open && !usedWishPrev.has(f.n)) ?? byWish?.find(f => !usedWishPrev.has(f.n)) ?? byWish?.[0]
      prev = byNorm ?? picked
      if (picked && prev === picked) usedWishPrev.add(picked.n)
      itemIsNew = !prev && item.asked.of !== undefined
    }

    const cur = mergedByNorm.get(norm)
    if (cur) {
      if (!cur.prev && prev) cur.prev = prev
      if (!cur.plain && item.plain) cur.plain = item.plain
      pushWish(cur.wishes, item.asked.of)
      if (cur.weight !== "must") {
        cur.text = item.text
        cur.weight = "must"
        cur.isNew = !cur.prev && itemIsNew
      } else {
        cur.isNew = cur.isNew && itemIsNew
      }
    } else {
      const wishes = item.asked.of !== undefined ? [item.asked.of] : []
      const m: Merged = { text: item.text, ...(item.plain && { plain: item.plain }), weight: "must", prev, isNew: itemIsNew, fromAsked: true, wishes }
      merged.push(m)
      mergedByNorm.set(norm, m)
    }
  }

  const mustClaims = new Set<number>()
  for (const m of merged) {
    if (m.weight === "must" && m.prev) mustClaims.add(m.prev.n)
  }

  const mentioned = new Set<number>()
  const claimedEarlier = new Set<number>()
  const musts: { n: number; text: string; isNew: boolean }[] = []
  let hasLaterGiven = false

  const addWishes = (entry: Finding, ws: number[]) => {
    if (!ws.length) return
    entry.wishes = [...new Set([...(entry.wishes ?? []), ...ws])]
  }

  for (const m of merged) {
    let entry: Finding
    if (m.prev && !claimedEarlier.has(m.prev.n) && !(m.weight === "later" && m.prev.weight === "must" && mustClaims.has(m.prev.n))) {
      entry = m.prev
      const sameText = normFinding(entry.text) === normFinding(m.text)
      entry.text = m.text
      if (m.plain) entry.plain = m.plain
      else if (!sameText) delete entry.plain
      if (!entry.rounds.includes(round)) entry.rounds.push(round)
      entry.open = true
      if (m.weight === "must") entry.weight = "must"
      else if (m.text.startsWith(AFTER_LIVE)) entry.weight = "later"
      addWishes(entry, m.wishes)
      claimedEarlier.add(m.prev.n)
    } else {
      entry = { n: nextN++, text: m.text, ...(m.plain && { plain: m.plain }), weight: m.weight, rounds: [round], open: true }
      addWishes(entry, m.wishes)
      findings.push(entry)
    }
    mentioned.add(entry.n)
    if (entry.weight === "must") {
      musts.push({ n: entry.n, text: entry.text, isNew: m.isNew })
    } else {
      hasLaterGiven = true
    }
  }

  for (const f of findings) {
    if (mentioned.has(f.n)) continue
    if (f.weight === "must") {
      if (closeUnmentionedMusts) f.open = false
    } else if (gone.has(f.n)) {
      f.open = false
    }
  }

  return { findings, musts, hasLaterGiven }
}

/** Back to the party, three rounds (up to six while every must finding is new), and then stuck with what is left. */
function repair(
  from: Kept,
  problems: string[],
  judge?: Run,
  merge = false,
  extra: { files?: string[]; other?: string; from?: MergeFrom; roundBump?: boolean; title?: string; findings?: Finding[]; findingNums?: number[]; allNew?: boolean; asked?: Quest["asked"]; fixes?: Fix[]; tested?: boolean } = {},
) {
  const now = fresh(from)
  if (now?.state !== from.state) return
  if (now.reviewOnly) return stuck(now, scoutsOnly, "plans")
  const roundBump = extra.roundBump ?? !merge
  if (now.small && roundBump && now.round >= 2) {
    return void leaveLane(now, `Second quick look still found problems: ${problems.join(" ")}`, lastTryBranch(now))
  }
  const merges = (now.merges ?? 0) + (merge ? 1 : 0)
  const found = merge ? now.found : [...(now.found ?? []), `Round ${now.round}: ${problems.join(" ")}`.slice(0, 1_500)]
  const back: Event = { what: "back", n: now.round, server: judge?.server, model: judge?.model, cause: merge ? "merge" : "fault", ...(merge && { from: extra.from ?? mainFrom(now) }), why: problems.join(" ") }
  const testRounds = (now.testRounds ?? 0) + (roundBump && extra.tested ? 1 : 0)
  const judged = now.round - testRounds + (roundBump && extra.tested ? 1 : 0)
  if (roundBump && (extra.tested ? testRounds > TEST_ROUNDS : judged >= ROUNDS_MOST || (judged >= ROUNDS && !extra.allNew))) {
    const left = extra.findingNums?.length
      ? { findings: extra.findingNums, ...(extra.files?.length ? { files: extra.files.slice(0, 40) } : {}) }
      : undefined
    return stuck(
      from,
      `It did not pass in ${now.round} rounds. Tried: ${tasksOf(now).map(t => t.summary ? `${t.title} (${t.summary.slice(0, 120)})` : t.title).join("; ").slice(0, 600)}. Still wrong: ${problems.join(" ")}`,
      "rounds",
      { found, ...(extra.findings && { findings: extra.findings }), ...(extra.asked && { asked: extra.asked }), left, judge, short: undefined },
      back,
    )
  }
  if (move(from, {
    state: "working",
    resuming: true,
    round: now.round + (roundBump ? 1 : 0),
    ...(testRounds && { testRounds }),
    merges,
    found,
    ...(extra.findings && { findings: extra.findings }),
    ...(extra.asked && { asked: extra.asked }),
    left: undefined,
    judge: undefined,
    short: undefined,
    provedCommit: undefined,
    alone: undefined,
    trying: undefined,
    clash: undefined,
    ...(!merge && { passed: undefined }),
    ...(merge && { moved: undefined }),
    ...(now.godNote?.step === "judge" && { godNote: undefined }),
    tries: 0,
    why: undefined,
  }, back)) {
    if (!merge && extra.fixes?.length) for (const f of extra.fixes) addRepairTask(now, f.problems, { title: extra.title, files: f.files ?? extra.files, tested: extra.tested, owner: f.owner })
    else addRepairTask(now, problems, { title: extra.title, files: extra.files, merge, other: extra.other, tested: extra.tested })
  }
}

const goingState = new Map<string, { at: number; seen?: string }>()
const LOOKING = "It is live. Ichor opens the page and looks whether all is well."
const hostOf = (url: string) => { try { return new URL(url).host } catch { return url } }

/** All that reached the main branch as this one version and wait until it is live. */
const mates = (p: Project, commit?: string) => (all("quest") as Kept[]).filter(q => q.project === p.id && q.state === "going" && !!commit && q.commit === commit).sort((a, b) => a.n - b.n)
const liveTries = new Map<string, Promise<void>>()

/** It is live: the page is opened once for all that went live with this version, and what is seen decides how it goes on. */
function afterLive(p: Project, q: Kept): Promise<void> {
  const commit = q.commit ?? "", key = `${p.id} ${commit}`
  let run = liveTries.get(key)
  if (!run) {
    liveTries.set(key, run = (async () => {
      for (const o of mates(p, commit)) move(o, { why: LOOKING })
      // Whatever keeps it from looking is no fault of the quest.
      const r = await liveTry.tryLive(p, p.tried).catch(e => { console.error("The live page could not be tried:", message(e)); return undefined })
      const now = get("project", p.id)
      if (!now || now.archived || !now.live) return
      const all_ = mates(now, commit)
      if (r?.hard.length) {
        if (trying.own(now)) return await giveBack(now, all_, r.hard)
        for (const o of all_) stuck(o, liveTry.askBack(r.hard), "live", { broke: { saw: r.hard, at: Date.now() } })
        return
      }
      if (r && liveTry.clear(r.tried, trying.own(now))) save("project", { ...now, tried: { ...r.tried, commit }, backs: undefined })
      for (const o of all_) await checkPagesAndDeliver(now, o)
      if (r?.soft.length && !all("quest").some(o => o.project === p.id && o.title === liveTry.REPAIR_TITLE && !["delivered", "stopped"].includes(o.state)))
        post(get("project", p.id) ?? now, { title: liveTry.REPAIR_TITLE, goal: liveTry.repairGoal(all_, r.soft) })
    })().finally(() => liveTries.delete(key)))
  }
  return run
}

/** Takes what these quests brought back from the main branch with a new commit, and opens them again. */
async function giveBack(p: Project, group: Kept[], saw: string[]): Promise<void> {
  const first = group[0]
  if (!first?.commit) return
  const broke = { saw, at: Date.now() }, one = group.length === 1
  const r = await takeBack(p, { from: group.find(q => q.base)?.base, commit: first.commit, n: first.n, title: one ? first.title : `with ${numbers(group.slice(1).map(q => q.n))}` })
  if ("why" in r) {
    if (r.why === "waits") throw new Error(r.err || "Git is not ready.")
    for (const q of group) stuck(q, `${liveTry.askBack(saw)} But that does not work by itself: ${r.why === "conflict" ? "something newer builds on it" : "what was there before is not known"}. It needs a repair on top.`, "live", { broke, backWanted: undefined })
    return
  }
  markMainMoved(p)
  for (const q of group) {
    const b = one ? await bringBack(p, { branch: branchOf(q), back: r.back, n: q.n, title: q.title }) : await partAgain(p, { branch: branchOf(q), base: q.base, tip: q.tip ?? q.commit, back: r.back, n: q.n, title: q.title })
    const now = fresh(q)
    if (now?.state !== "going") continue
    goingState.delete(q.id)
    const clean_: Partial<Kept> = { earlier: rememberRange(now), pushed: undefined, base: undefined, tip: undefined, broke: undefined, backWanted: undefined, tested: undefined, provedCommit: undefined, judge: undefined, short: undefined, moved: undefined, why: undefined }
    const ev: Event = { what: "back", n: now.round, cause: "fault", why: saw.join(" ") }
    if ("why" in b) stuck(now, `It broke the live page and is taken back: ${saw.join(" ")} Its work could not be put on its own branch again${b.err ? ` (${b.err.slice(0, 300)})` : ""}.`, "live", clean_, ev)
    // One of several: which one it was shows when each goes live alone.
    else if (!one) writeQuest(now, { ...clean_, commit: b.head, alone: true, state: get("project", p.id)?.push === "ask" ? "push?" : "pushing" }, ev)
    else { const open = writeQuest(now, { ...clean_, commit: b.head, state: "working", tries: 0 }, ev); addRepairTask(open, [liveTry.mend(saw)], { title: "Repair what broke when it was live", files: b.files }) }
  }
  const cur = get("project", p.id) ?? p, backs = [...(cur.backs ?? []), first.n], stop = backs.length >= 2 && cur.push === "alone"
  save("project", { ...cur, backs: stop ? undefined : backs, ...(stop && { push: "ask" as const }), backCheck: { commit: r.back, quests: group.map(q => q.n), saw, at: Date.now() } })
  if (stop) {
    for (const o of all("quest") as Kept[]) if (o.project === p.id && o.state === "pushing") move(o, { state: "push?", why: undefined }, ...closeWait(o))
    tellChat(`backs-ask-${p.id}-${r.back.slice(0, 12)}`, p.id, liveTry.TWO_IN_A_ROW, { asks: true })
  }
}

// --- The owner takes a live quest back ---

/** The orders about a quest that is live. Nothing is taken out without the owner's "yes" to what was found. */
function takeItBack(q: Kept, text: string) {
  const u = q.undo
  const go = (undo: Undo | undefined) => { fails.delete(`undo ${q.id}`); writeQuest(q, { undo }) }
  if (text.startsWith("repair\n")) {
    const words = text.slice(7).trim()
    if (u?.state === "taken" && q.state === "stopped" && words) go({ ...u, state: "bringing", at: Date.now(), why: undefined, words })
    return
  }
  if (q.state !== "delivered" || q.report || !q.commit) return
  if (text === "" && u?.state !== "taking") go({ state: "looking", at: Date.now() })
  else if (text === "no" && (u?.state === "looking" || u?.state === "asks")) go(undefined)
  else if (text === "yes" && u?.state === "asks" && u.found?.can === "yes") go({ ...u, state: "taking", at: Date.now(), why: undefined })
}

/** The quest as it is now, only while it is still where this step found it. Read anew after every wait. */
function undoing(q: Quest, state: Undo["state"]) {
  const now = fresh(q), p = now && get("project", now.project)
  return now?.undo?.state === state && p && !p.archived ? { q: now, p, u: now.undo } : undefined
}

/** One that rode with another has no `tip`: its own work ends where the Angel passed it. */
const undoQuest = (q: Kept) => ({ n: q.n, title: q.title, base: q.base, tip: q.tip ?? q.passed, commit: q.commit })
/** Quests of one train went live inside the last commit of the lead, so nobody knows exactly what is whose, and none is taken out alone. */
const undoTarget = (q: Kept) => all("quest").some(o => o.project === q.project && o.commit === q.commit && !o.tip) ? { ...undoQuest(q), tip: undefined } : undoQuest(q)

/** What went live at the same time or later, and what is at work and builds on it. Those taken back since then come marked, only for their commits. */
function laterThan(q: Kept): UndoLater[] {
  const since = q.pushed ?? q.ended ?? q.at, named = new RegExp(`^Builds on quest ${q.n}(?!\\d)`)
  const builds = (o: Quest) => !!o.after?.includes(q.n) || named.test(o.goal)
  return (all("quest") as Kept[])
    .filter(o => o.project === q.project && o.id !== q.id && (o.state === "delivered" || o.state === "going" || (o.state === "stopped" && !!o.undo?.back)
      ? (o.pushed ?? 0) >= since
      : o.state !== "stopped" && builds(o) && hasBegun(o)))
    .sort((a, b) => a.n - b.n)
    .map(o => ({ ...undoQuest(o), earlier: o.earlier, ...(o.state === "stopped" ? { taken: true } : builds(o) && { builds: true }) }))
}

/** Whether there is more to lose now than what the owner saw when they said yes. */
const worse = (now: UndoFound, seen: UndoFound) => now.can !== "yes" || (now.more ?? 0) > (seen.more ?? 0) || now.data !== seen.data || now.payments !== seen.payments
  || now.newer.some(a => !seen.newer.some(b => a.n === b.n && (a.n !== undefined || a.title === b.title)))

/** A yes that did not go through: the question is there again, and the God's chat hears it once. */
function notTaken(p: Project, q: Kept, found: UndoFound, why: string) {
  writeQuest(q, { undo: { state: "asks", at: Date.now(), found, why } })
  tellChat(`takeback-no-${q.id}-${q.undo!.at}`, p.id, `Quest ${q.n}: ${why}`, { quest: q.id })
}

/** It is out of the main branch. Its base, tip and commit stay, so that what it changed can still be read. */
function tookOut(p: Project, q: Kept, back: string, found = q.undo?.found) {
  markMainMoved(p)
  writeQuest(q, { state: "stopped", undo: { state: "taken", at: Date.now(), found, back }, why: undefined }, { what: "stopped", why: "Taken back." })
  const now = get("project", p.id) ?? p
  if (now.live) save("project", { ...now, backCheck: { commit: back, quests: [q.n], saw: [], at: Date.now(), asked: true } })
  else tellChat(`takeback-${p.id}-${back.slice(0, 12)}`, p.id, liveTry.takenOut(q.n))
}

async function lookAtUndo(q: Kept) {
  const was = undoing(q, "looking")
  if (!was) return
  const r = await lookUndo(was.p, undoTarget(was.q), laterThan(was.q))
  const x = undoing(q, "looking")
  if (!x) return
  if ("wait" in r) throw new Error(r.wait)
  if ("taken" in r) return tookOut(x.p, x.q, r.taken)
  writeQuest(x.q, { undo: { state: "asks", at: Date.now(), found: r.found } })
}

async function takeOut(q: Kept) {
  const was = undoing(q, "taking")
  if (!was) return
  // One version after the other: what goes live is looked at first, and so is what was taken back before.
  const busyLive = (was.p.live && was.p.backCheck) || (all("quest") as Kept[]).some(o => o.project === was.p.id && o.id !== q.id
    && ((o.state === "going" && Date.now() - (o.pushed ?? 0) < liveTry.tryTiming.checkMs)
      || (o.undo?.state === "taking" && (o.undo.at < was.u.at || (o.undo.at === was.u.at && o.n < was.q.n)))))
  if (busyLive) return
  const r = await lookUndo(was.p, undoTarget(was.q), laterThan(was.q))
  const seen = undoing(q, "taking")
  if (!seen) return
  if ("wait" in r) throw new Error(r.wait)
  // Ichor was started again right after the push.
  if ("taken" in r) return tookOut(seen.p, seen.q, r.taken)
  if (!seen.u.found || worse(r.found, seen.u.found)) return notTaken(seen.p, seen.q, r.found, "Something new came in meanwhile, so nothing was taken back.")
  const t = await takeBack(seen.p, { from: r.from, commit: r.tip ?? "", n: seen.q.n, title: seen.q.title })
  const x = undoing(q, "taking")
  if (!x) return
  if ("back" in t) return tookOut(x.p, x.q, t.back, r.found)
  if (t.why === "waits") throw new Error(t.err || "Git is not ready.")
  if (t.err) console.error(`Quest ${x.q.n} could not be taken back:`, t.err)
  notTaken(x.p, x.q, { ...r.found, can: t.why === "conflict" ? "clash" : "unknown" },
    t.why === "conflict" ? "Newer work changed the same places, so nothing was taken back."
      : t.why === "empty" ? "Nothing of this quest is left to take out, so nothing was changed."
      : t.why === "unknown" ? "Ichor does not know exactly what this quest changed, so nothing was taken back."
      : "Taking it back did not work, so nothing was changed.")
}

const NOT_BROUGHT = "Its work could not be brought back just now. Try again."

/** Its work comes back on its own branch, and it goes on with a repair, like a quest that was never live. */
async function bringIn(q: Kept) {
  const was = undoing(q, "bringing")
  if (!was) return
  const b = was.u.back ? await bringBack(was.p, { branch: branchOf(was.q), back: was.u.back, n: was.q.n, title: was.q.title }) : { why: "unknown" as const, err: undefined }
  const x = undoing(q, "bringing")
  if (!x) return
  if ("why" in b) {
    if (b.why === "waits") throw new Error(b.err || "Git is not ready.")
    if (b.err) console.error(`Quest ${x.q.n} could not be brought back:`, b.err)
    return void writeQuest(x.q, { undo: { ...x.u, state: "taken", at: Date.now(), why: NOT_BROUGHT } })
  }
  const words = x.u.words ?? ""
  clearQuestHelp(x.q.id)
  goingState.delete(x.q.id)
  const open = writeQuest(x.q, {
    earlier: rememberRange(x.q), commit: b.head, pushed: undefined, base: undefined, tip: undefined, broke: undefined, backWanted: undefined, tested: undefined, provedCommit: undefined,
    judge: undefined, short: undefined, moved: undefined, passed: undefined, ended: undefined, cleanup: undefined, closed: false, cleaned: false,
    state: "working", undo: undefined, clock: { from: Date.now() }, round: 1, tries: 0, merges: 0, found: [], why: undefined,
    words: [...(x.q.words ?? []), words].slice(-30),
  }, { what: "added", why: words })
  addRepairTask(open, [words], { title: "Repair what was taken back", files: b.files })
}

function undoTick(q: Kept) {
  const state = q.undo!.state
  once(`undo ${q.id}`, () => state === "looking" ? lookAtUndo(q) : state === "taking" ? takeOut(q) : bringIn(q), (_, n) => {
    const x = undoing(q, state)
    if (!x) return
    if (state === "looking") { if (n >= 6) writeQuest(x.q, { undo: { state: "asks", at: Date.now(), why: "Ichor could not read the changes just now." } }) }
    else if (state === "bringing") { if (n >= 6) writeQuest(x.q, { undo: { ...x.u, state: "taken", at: Date.now(), why: NOT_BROUGHT } }) }
    // It goes on trying: whether it is out already is not known.
    else if (n >= 6 && !x.u.why) writeQuest(x.q, { undo: { ...x.u, why: "Ichor could not reach the repository just now. It tries again." } })
  })
}

/** Once the version that takes something back runs, the page is looked at again, and the God says how it ended. */
async function backTick(p: Project) {
  const c = p.backCheck
  if (!c || !p.live) return
  const quests = c.quests.map(n => ({ n })), say = (well?: boolean) => {
    const now = get("project", p.id)
    if (now?.backCheck?.commit !== c.commit) return
    save("project", { ...now, backCheck: undefined })
    // The owner took it back: the quest says that the live page runs without it.
    if (c.asked && well !== undefined) for (const q of all("quest") as Kept[]) if (q.project === p.id && c.quests.includes(q.n) && q.undo?.back === c.commit) writeQuest(q, { undo: { ...q.undo, seen: true, ...(well === false && { bad: true }) } })
    tellChat(`takeback-${p.id}-${c.commit.slice(0, 12)}`, p.id, c.asked ? liveTry.takenOut(c.quests[0]!, well === undefined ? "unseen" : well ? "well" : "bad") : liveTry.takenBack(quests, c.saw, well))
  }
  const res = await probe.running(p.live), runs = "commit" in res ? res.commit.trim().toLowerCase() : ""
  if (runs.length >= 7 && c.commit.startsWith(runs)) { const r = await liveTry.tryLive(p, p.tried); return say(!r.hard.length) }
  if (Date.now() - c.at > liveTry.tryTiming.checkMs) return say()
  await Bun.sleep(liveTiming.pollMs)
}

/** How the page looks before anything new comes, so that an old fault is not blamed on the next quest. */
async function baseline(p: Project) {
  const r = await liveTry.tryLive(p)
  const now = get("project", p.id)
  if (now && !now.tried && liveTry.clear(r.tried, trying.own(now))) save("project", { ...now, tried: { ...r.tried, commit: "" } })
}

/** Opens any `page` proofs on the workspace's live host (at most 10s, never stops delivery), then delivers. */
async function checkPagesAndDeliver(p: Project, q: Quest): Promise<Kept | undefined> {
  const now = fresh(q)
  if (!now || now.state === "delivered" || now.state === "stopped") return
  const proofs = now.proofs ?? []
  const live = p.live
  if (live && proofs.some(pr => pr.what.page && pr.state !== "ok")) {
    const updated = await Promise.race([
      Promise.all(proofs.map(async (pr): Promise<Proof> => {
        if (!pr.what.page || pr.state === "ok") return pr
        const r = await probe.page(pr.what.page, live).catch(e => ({ why: message(e) }))
        if ("why" in r) return { ...pr, state: "none", ...("status" in r && r.status !== undefined ? { status: r.status } : {}), why: r.why }
        if (r.status >= 200 && r.status < 300) return { ...pr, state: "ok", status: r.status, why: undefined }
        return { ...pr, state: "none", status: r.status, why: `The page answered with HTTP ${r.status}.` }
      })),
      Bun.sleep(10_000).then(() => proofs.map(pr =>
        pr.what.page && pr.state !== "ok" ? { ...pr, state: "none" as const, why: "It took too long." } : pr,
      )),
    ])
    const after = fresh(now)
    if (!after || after.state === "delivered" || after.state === "stopped") return
    save("quest", { ...after, proofs: updated } as Kept)
  }
  return deliver(get("project", p.id) ?? p, fresh(q) ?? q)
}

/** One quest out of what these left over. */
function makeLeft(p: Project, from: Kept[]) {
  const made = post(p, { title: leftTitle(from), goal: leftGoal(from), words: leftWords(from), by: from[0]!.by, hero: from[0]!.hero })
  for (const q of from) save("quest", { ...(fresh(q) ?? q), laterQuest: made.n } as Kept)
}

/** Every few hours what the Angels left over becomes one quest. */
function leftTick(p: Project) {
  const from = collect((all("quest") as Kept[]).filter(q => q.project === p.id))
  if (from.length) makeLeft(p, from)
}

/** Marks a quest delivered, tells its chat and any God that asked for it. */
function deliver(p: Project, q: Quest): Kept | undefined {
  const now = fresh(q)
  if (!now || now.state === "delivered") return
  goingState.delete(now.id)
  const tasks = tasksOf(now)
  let report: Quest["report"]
  if (reviewDecision(now, tasks)) {
    const why = reviewProblem(now, tasks)
    if (!why && tasks.every(t => t.state === "done")) report = reportOf(tasks)
    if (!report?.text.trim()) {
      stuck(now, why ?? "A review needs a completed scout report.", "plans")
      return
    }
  }
  const built = report?.short || now.built || builtFrom(tasks)
  const proofs = !p.live && now.proofs?.some(pr => pr.what.page && pr.state === "none" && !pr.why)
    ? now.proofs.map(pr => pr.what.page && pr.state === "none" && !pr.why ? { ...pr, why: "The workspace has no live address." } : pr)
    : undefined
  const done = writeQuest(now, { built, ...(report && { report }), ...(proofs && { proofs }), state: "delivered", before: undefined, behind: undefined, behindStuck: undefined, behindOwner: undefined, behindStopped: undefined, ended: Date.now(), why: undefined, closed: false, cleaned: false }, { what: "delivered" })
  closeQuestions(done, "The quest is delivered.")
  const pic = (done.shots?.find(s => s.by === "judge" && s.pair !== "before") ?? done.shots?.find(s => s.by === "judge") ?? done.shots?.find(s => s.by === "builder"))?.id
  // What the Angel found and what stops nobody stands on its page and is collected with that of other quests, see leftTick().
  about(done, "done", deliveryMessage(done, tasks, { live: p.live }), done.commit ?? "", times(done, "delivered"), pic ? [pic] : undefined)
  // Another God asked for it: its chat hears it too, without the picture.
  const asker = done.by ? get("project", done.by) : undefined
  for (const id of done.also ?? []) {
    const other = id !== done.by && id !== done.project ? get("project", id) : undefined
    if (other) tellChat(`told-${done.id}-${id}`, other.id, deliveryMessage(done, tasks, { from: p.name, live: p.live }), { other: p.id })
  }
  if (asker) tellChat(`told-${done.id}`, asker.id, deliveryMessage(done, tasks, { from: p.name, live: p.live }), { other: p.id })
  return done
}

/** It is on the main branch, whatever was pressed meanwhile. `base`: main right before, so that what each quest changed can still be shown later. */
function landed(p: Project, group: Kept[], commit?: string, base?: string) {
  const proj = get("project", p.id) ?? p
  const on: Kept[] = []
  for (const q of group) {
    const now = fresh(q)
    if (!now || now.state === "delivered" || now.state === "going") continue
    goingState.delete(now.id)
    on.push(writeQuest(now, { state: "going", commit: commit ?? now.commit, ...(base && { base, tip: now.commit }), ...(now.small && base && { onto: base }), before: undefined, behind: undefined, behindStuck: undefined, behindOwner: undefined, behindStopped: undefined, short: undefined, moved: undefined, alone: undefined, clash: undefined, turn: undefined, ride: undefined, noRide: undefined, pushed: Date.now(), why: undefined }, ...closeWait(now)))
  }
  for (const q of on) markMainMoved(proj, q)
  const last = commit ?? on.at(-1)?.commit
  const after = last && afterLanding(proj, last, on.flatMap(q => (q.proofs ?? []).filter(pr => pr.state === "waits" && checksAll(pr.what.run ?? "")).map(pr => pr.what)))
  if (after) save("project", { ...(get("project", p.id) ?? proj), after })
  if (!proj.live) for (const q of on) deliver(proj, q)
}

/**
 * Brings every quest that the Angel passed to the main branch, several at once. Exactly the version that goes live was compiled and
 * tested before: the one the Angel saw when nothing else reached main since, else the new one that they make together with main.
 */
async function land(p: Project) {
  const ready = (all("quest") as Kept[]).filter(q => q.project === p.id && q.state === "pushing" && !q.reviewOnly && !!q.commit).sort((a, b) => a.n - b.n)
  if (!ready.length) return void landWaits.delete(p.id)
  const easy = ready.filter(q => !q.alone)
  const smallReady = easy.filter(q => q.small)
  const group = (smallReady.length ? smallReady : easy.length ? easy : ready.slice(0, 1)).slice(0, TOGETHER_MOST)
  const same = (q: Kept) => { const now = fresh(q); return !get("project", p.id)?.archived && now?.state === "pushing" && !now.reviewOnly && now.commit === q.commit }
  // What the Angel has passed and Git joins cleanly lands at once and waits for nobody, not even for one that has the turn: that one is
  // joined once more, which costs less than finished quests that stand still (25 December 2026: five of them, one for 27 minutes).
  for (const q of group) stepEvent(q, "send")
  const j = await joinAll(p, group)
  if ("wait" in j) { for (const q of group) if (same(q)) wait(fresh(q), j); return }
  // Ichor was started again right after the push.
  const there = group.filter(q => j.there.includes(q.n))
  if (there.length) landed(p, there.flatMap(q => [q, ...riding(q)]))
  for (const q of group) if (j.clash.has(q.n) && same(q)) clashed(p, q, j)
  const inside = group.filter(q => j.in.includes(q.n))
  if (!inside.length) return
  if (!inside.every(q => q.tested?.tree === j.tree) && !(await testLanding(p, inside, j, same))) return
  // Somebody stopped or paused one of them meanwhile: the others go without it, the next time.
  if (!inside.every(same)) return
  for (const q of inside) {
    const cur = fresh(q)
    if (cur && (cur.wait || cur.why)) move(cur, { why: undefined }, ...closeWait(cur))
  }
  const cars = inside.flatMap(riding)
  // One that rode with them was stopped or got new words: turnTick() takes it out first.
  if (cars.length !== inside.reduce((n, q) => n + ((fresh(q) ?? q).turn?.with?.length ?? 0), 0)) return
  const r = await git(p, `git merge-base --is-ancestor "\${COMMIT:?}" "origin/$MAIN" && exit 0
git cat-file -e "$COMMIT^{commit}" 2>/dev/null || git fetch -q origin "$COMMIT"
base=$(git rev-parse "origin/$MAIN"); git push -q origin "$COMMIT:refs/heads/$MAIN" && { echo "@base $base"; exit 0; }
git fetch -q origin; git merge-base --is-ancestor "origin/$MAIN" "$COMMIT" || { echo @moved; exit 0; }
exit 9`, { COMMIT: j.head })
  if (!r.ready) { for (const q of inside) if (same(q)) wait(fresh(q), gitWait(r.err)); return }
  // Somebody else was faster. Git refused, and the next look joins and tests it with what is new.
  if (/^@moved$/m.test(r.out)) return
  if (!r.ok) { for (const q of inside) if (same(q)) stuck(fresh(q)!, `It could not be pushed: ${r.err}`, "send"); return }
  landed(p, [...inside, ...cars], j.head, /^@base ([0-9a-f]{40,64})$/m.exec(r.out)?.[1])
}

/** The last test, on exactly the version that goes live. True when it passed. */
async function testLanding(p: Project, group: Kept[], j: Joined, same: (q: Kept) => boolean): Promise<boolean> {
  const nums = group.map(q => q.n)
  if (j.starts || group.some(q => collectQuestProofs(tasksOf(q), q.proofs).runWants.length)) {
    // That it starts takes seconds, so it waits for no workshop.
    const shop = j.starts ? { server: undefined, leave: () => {} } : takeShop(p, `Going live: ${numbers(nums)}`)
    if (!shop) {
      landWaits.set(p.id, Date.now())
      for (const q of group) if (same(q)) wait(fresh(q), shopWait(p))
      return false
    }
    landWaits.delete(p.id)
    try {
      for (const q of group) if (same(q)) {
        const now = fresh(q)!, others = nums.filter(n => n !== q.n)
        move(now, { why: undefined }, ...closeWait(now), { what: "step", step: "test", ...(shop.server && { server: shop.server.id }), ...(others.length && { why: `Together with ${numbers(others)}.` }) })
      }
      const proofs = await proveAll(p, shop.server, group, j, same, true)
      if ("wait" in proofs) { for (const q of group) if (same(q)) wait(fresh(q), proofs); return false }
      if (group.some(q => proofs.get(q.id)!.some(pr => pr.state === "bad"))) {
        if (group.length === 1) { if (same(group[0]!)) await testFailed(p, fresh(group[0]!)!, proofs.get(group[0]!.id)!, true); return false }
        // The others go live first. Each of these is tried by itself after that.
        const [likely] = halves(group, await suspectsOf(proofs, group, j.files))
        for (const q of group) if (same(q)) save("quest", { ...fresh(q)!, proofs: q.proofs, ...(likely.includes(q) && { alone: true }) } as Kept)
        return false
      }
      for (const q of group) if (same(q)) save("quest", { ...fresh(q)!, proofs: proofs.get(q.id) } as Kept)
    } finally { shop.leave() }
  }
  for (const q of group) if (same(q)) save("quest", { ...fresh(q)!, tested: { commit: j.head, tree: j.tree, ...(j.ref && { ref: j.ref }), with: nums } } as Kept)
  return true
}

const WHOLE = "The whole check of what is live"
/** So long it waits for a rented machine, which is woken for it. */
export const afterTiming = { waitMs: 10 * 60_000 }
/** The whole check of what is live. What it finds is repaired by one quest of its own. */
function afterTick(p: Project) {
  const a = p.after
  if (a?.state !== "waits" || busy.has(`after ${p.id}`)) return
  if ((fails.get(`after ${p.id}`)?.until ?? 0) > Date.now()) return
  // On a rented machine it is through in a minute and disturbs nobody. When none comes, an own server does it once no quest needs it.
  const quiet = !landWaits.size && !testing.size && !(all("quest") as Kept[]).some(q => q.state === "pushing" || (q.state === "judging" && !q.judge && !(q.clash && q.passed)))
  // Told to the page. After a restart of Ichor nothing runs there any more.
  const tell = (on?: { server: string; since: number }) => { const now = get("project", p.id); if (now?.after && (on || now.after.on)) save("project", { ...now, after: { ...now.after, on } }) }
  // A quest that waits goes first, on a rented machine too: on 25 December this check held one of two while 13 quests waited.
  // A rented machine that is awake with cores left is paid anyway, so there it takes nothing from anybody.
  if (questsWait() || (!shopSpare(p) && (landWaits.size || (all("quest") as Kept[]).some(q => q.state === "pushing")))) return tell()
  let gone = false, over_ = false
  // It may be about to start its next command, so it is ended until it is really over.
  const end = () => { gone = true; if (!over_ && shop) void endProof(shop.server, p, a.commit).then(() => setTimeout(end, 2_000)) }
  const shop = takeShop(p, WHOLE, "rented", undefined, end) ?? (Date.now() - a.at > afterTiming.waitMs && quiet ? takeShop(p, WHOLE, "own", undefined, end) : undefined)
  if (!shop) return tell()
  tell({ server: shop.server.id, since: Date.now() })
  const same = () => { const now = get("project", p.id); return now && !now.archived && now.after?.commit === a.commit ? now : undefined }
  once(`after ${p.id}`, async () => {
    try {
      const res = await prove(p, { commit: a.commit, wants: [a.run], on: shop.server, stay: true })
      const now = same()
      // It made room for a quest, and begins again when none waits.
      if (!now || gone) return
      if ("wait" in res) throw new Error(res.wait)
      const pr = res.proofs[0]!
      if (pr.state === "ok") return void save("project", { ...now, after: { ...now.after!, state: "ok", quest: undefined } })
      const text = await proofText(pr, 6_000)
      const cur = same()
      if (!cur) return
      const open = all("quest").find(q => q.project === p.id && q.n === cur.after!.quest && !["delivered", "stopped"].includes(q.state))
      const made = open ?? post(cur, { title: REPAIR_TITLE, goal: repairGoal(text, a.commit) })
      save("project", { ...(get("project", p.id) ?? cur), after: { ...cur.after!, state: "bad", quest: made.n } })
    } finally { over_ = true; shop.leave(); tell() }
  }, (why, n) => { const now = same(); if (now && n >= 6) save("project", { ...now, after: { ...now.after!, state: "ok" } }); console.error("The whole check after going live:", why) })
}

function landTick(p: Project) {
  const some = (all("quest") as Kept[]).filter(q => q.project === p.id && q.state === "pushing")
  if (!some.length) return void landWaits.delete(p.id)
  // One version after the other: each is looked at before the next one comes. What is ready meanwhile goes together after it.
  // Each release starts Ichor again, and that costs every test that runs: 13 releases in 40 minutes kept some of them from ever ending. So while
  // tests run, what is ready goes together. What is urgent or small does not wait.
  const next = began.from + RELEASE.everyMs
  if (testing.size && Date.now() < next && trying.own(p) && !some.some(q => q.small || /^urgent\b/i.test(q.title))) {
    const at = new Date(next).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" })
    for (const q of some) wait(q, { wait: `Finished. It goes live at ${at}, together with what else is ready then.`, cause: "quest" })
    return
  }
  const ahead = p.live ? (all("quest") as Kept[]).find(q => q.project === p.id && q.state === "going" && Date.now() - (q.pushed ?? 0) < liveTry.tryTiming.checkMs) : undefined
  if (ahead) { for (const q of some) wait(q, { wait: `Quest ${ahead.n} goes live first. Then it is this one's turn.`, cause: "quest" }); return }
  for (const q of some) if (!q.commit) move(q, { state: "judging", judge: undefined })
  if (landWaits.has(p.id) && !shopFree(p)) return
  once(`land ${p.id}`, () => land(p), (why, n) => {
    landWaits.delete(p.id)
    for (const q of some) if (fresh(q)?.state === "pushing") { if (n < 6) wait(fresh(q), why); else stuck(fresh(q)!, why, "error") }
  })
}

/**
 * The work of a quest is on the main branch already, put there by hand and not by its agents: they stop, and the quest goes on
 * from there as if Ichor had pushed it. So nothing is built twice, and what waited for it starts.
 */
export async function byHand(quest: Quest, commit: string, gets = ""): Promise<void> {
  const open = () => { const q = fresh(quest); return q && !["delivered", "stopped", "going", "pushing"].includes(q.state) ? q : undefined }
  const p = get("project", quest.project)
  if (!p || p.archived || !open()) throw new Error("This quest is over or goes live already.")
  if (!/^[0-9a-f]{7,64}$/.test(commit)) throw new Error("That is no commit.")
  const g = await git(p, `git fetch -q origin; c=$(git rev-parse -q --verify "$COMMIT^{commit}") && git merge-base --is-ancestor "$c" "origin/$MAIN" && echo "@on $c"`, { COMMIT: commit })
  const full = /^@on ([0-9a-f]{40,64})$/m.exec(g.out)?.[1], q = open()
  if (!g.ready) throw new Error(gitWait(g.err).wait)
  if (!full) throw new Error(`This commit is not on ${p.branch}.`)
  if (!q) throw new Error("This quest is over or goes live already.")
  if (reviewDecision(q, tasksOf(q))) throw new Error(scoutsOnly)
  clearQuestHelp(q.id)
  stopSettleRuns(q)
  closeQuestions(q, "Finished by hand.")
  goingState.delete(q.id)
  const qNow = fresh(q) ?? q
  const done = (r: Run | undefined) => { if (r && !r.ended) void halt(r); return r && (r.ended ? r : over(r)) }
  for (const t of tasksOf(qNow)) if (t.state !== "done") {
    taskWaits.delete(t.id)
    save("task", { ...t, state: "done", why: undefined, commit: full, summary: "Finished by hand, together with the rest.", run: done(t.run), check: done(t.check) })
  }
  // What was still being tried is tried no more. It is not said to run for ever.
  const quiet = (list: Proof[] | undefined) => list?.map(pr => pr.state === "runs" || pr.state === "waits" ? { ...pr, state: "none" as const, why: "Not tried by Ichor: it was put live by hand." } : pr)
  for (const t of tasksOf(q)) if (t.proofs?.some(pr => pr.state === "runs" || pr.state === "waits")) save("task", { ...t, proofs: quiet(t.proofs) })
  writeQuest(qNow, {
    ...(qNow.proofs && { proofs: quiet(qNow.proofs) }),
    state: "going", commit: full, pushed: Date.now(), leader: done(qNow.leader), judge: done(qNow.judge), short: undefined, moved: undefined, left: undefined,
    before: undefined, behind: undefined, behindStuck: undefined, behindOwner: undefined, behindStopped: undefined, help: undefined, advice: undefined, ended: undefined, why: undefined, closed: false, cleaned: false, cleanup: undefined,
    ...(clean(gets, 600) && { built: clean(gets, 600) }),
  }, ...closeWait(qNow), { what: "pushing" })
}

async function going(p: Project, q: Kept) {
  const proj = get("project", p.id) ?? p
  if (proj.archived) return
  if (!proj.live) return void deliver(proj, q)
  const commit = q.commit
  if (q.backWanted) return void await giveBack(proj, mates(proj, commit), q.broke?.saw ?? [])
  if (!commit) { goingState.delete(q.id); return void move(q, { state: "judging", judge: undefined, pushed: undefined }) }
  const pushed = q.pushed ?? Date.now()
  if (q.pushed === undefined) {
    const saved = move(q, { pushed })
    if (!saved) return
    q = saved
  }
  const prev = goingState.get(q.id)
  const started = Date.now()
  if (prev && started - prev.at < liveTiming.pollMs) return
  goingState.set(q.id, { at: started, seen: prev?.seen })

  const res = await probe.running(proj.live)
  let now = fresh(q), curProj = get("project", p.id) ?? proj
  if (curProj.archived || !now || now.state !== "going") { goingState.delete(q.id); return }
  if (!curProj.live) return void deliver(curProj, now)

  let seen = prev?.seen
  if ("commit" in res) {
    const running = res.commit.trim().toLowerCase()
    const want = (now.commit ?? commit).toLowerCase()
    if (/^[0-9a-f]{7,64}$/.test(running) && want.startsWith(running)) return void await afterLive(curProj, now)
    if (/^[0-9a-f]{7,64}$/.test(running) && seen !== running) {
      const g = await git(curProj, `c=$(git rev-parse -q --verify "$RUN^{commit}" 2>/dev/null) || { echo @unknown; exit 0; }
git merge-base --is-ancestor "$COMMIT" "$c" && git merge-base --is-ancestor "$c" "origin/$MAIN" && echo @live || echo @not`,
        { RUN: running, COMMIT: want })
      now = fresh(now)
      curProj = get("project", p.id) ?? curProj
      if (curProj.archived || !now || now.state !== "going") { goingState.delete(q.id); return }
      if (!curProj.live) return void deliver(curProj, now)
      if (g.ready && g.ok) {
        if (/^@live$/m.test(g.out)) return void await afterLive(curProj, now)
        seen = running
      }
    }
  }

  // Ichor itself could not even start with it, twice, so the version before runs on.
  const never = trying.failed(curProj, now.commit ?? commit)
  if (never) return void await giveBack(curProj, mates(curProj, now.commit), [never])

  goingState.set(q.id, { at: Date.now(), seen })
  const host = hostOf(curProj.live)
  const overTime = Date.now() - (now.pushed ?? pushed) >= liveTiming.waitMs
  if ("commit" in res) {
    const running = res.commit.trim().toLowerCase().slice(0, 9)
    if (overTime) {
      goingState.delete(q.id)
      return stuck(now, `It is on ${curProj.branch}, but ${host} still runs ${running} after 30 minutes.`, "live")
    }
    const why = `On ${curProj.branch}; ${host} still runs ${running}.`
    if (now.why !== why) move(now, { why })
  } else {
    if (overTime) {
      goingState.delete(q.id)
      return stuck(now, `It is on ${curProj.branch}, but ${host} does not answer after 30 minutes: ${res.why}`, "live")
    }
    const why = `On ${curProj.branch}; ${host} does not answer (${res.why}).`
    if (now.why !== why) move(now, { why })
  }
}

/** After a quest ended: the Leader is free, threads and safe worktrees are cleared away, and then the branches are handled. */
async function finish(q: Kept) {
  const p = get("project", q.project)
  if (p?.archived) return
  let cur = fresh(q)
  if (!cur || (cur.state !== "delivered" && cur.state !== "stopped") || !due(cur)) return
  const state = cur.state, ended = cur.ended
  if (!cur.closed) {
    if (cur.state === "delivered") delivered(cur, { ...cur.learned, helped: cur.helped })
    rested(cur)
    cur = fresh(cur)
    if (!cur || cur.state !== state || cur.ended !== ended) return
    let planFile = cur.planFile
    if (cur.state === "delivered" && p && !planFile) {
      try { planFile = recordPlan(p, cur, tasksOf(cur)) } catch (e) { console.error("Could not queue quest plan:", message(e)) }
    }
    cur = save("quest", { ...cur, closed: true, cleanup: undefined, ...(planFile && { planFile }) } as Kept) as Kept
  }
  const tasks = tasksOf(cur) as KeptTask[]
  const runs = [cur.leader, cur.judge, ...tasks.flatMap(t => [t.run, t.check])].filter((r): r is Run => !!r)
  if (cur.state === "stopped" && !cur.cleanup) {
    await Promise.all(runs.filter(r => !r.ended).map(halt))
    cur = fresh(cur)
    if (!cur || cur.state !== "stopped" || cur.ended !== ended) return
    for (const t of tasksOf(cur)) if (t.state === "running") save("task", { ...t, state: "waiting", run: t.run && over(t.run), check: t.check && over(t.check) })
    cur = save("quest", { ...cur, leader: cur.leader && over(cur.leader), judge: cur.judge && over(cur.judge) } as Kept) as Kept
  }
  cur = fresh(cur)
  if (!cur || cur.state !== state || cur.ended !== ended) return
  const dropBranches = p ? async () => {
    const now = fresh(cur)
    const proj = get("project", cur.project)
    if (!now || !proj || proj.archived || now.state !== state || now.ended !== ended) return
    const curTasks = tasksOf(now) as KeptTask[]
    const curRuns = [now.leader, now.judge, ...curTasks.flatMap(t => [t.run, t.check])].filter((r): r is Run => !!r)
    const threadIds = [...new Set([
      ...curRuns.map(r => r.thread),
      ...curTasks.flatMap(t => t.parked ? [t.parked.thread] : []),
      ...(now.threads ?? []),
    ])]
    const parked = threadIds.map(thread => t3.parkedRef({ thread })).join(" ")
    if (now.state === "delivered") {
      const r = await git(proj, `refs=$(git for-each-ref --format='%(refname:lstrip=3)' "refs/remotes/origin/$B" "refs/remotes/origin/$B-*"); [ -z "$refs" ] || git push -q origin --delete $refs\n${t3.DROP_PARKED}`, { B: branchOf(now), PARKED: parked })
      if (!r.ok) throw new Error(`The branches of quest ${now.n} are still there: ${r.err}`)
    } else if (now.state === "stopped") {
      const r = await git(proj, `refs=$(git for-each-ref --format='%(refname:lstrip=3)' "refs/remotes/origin/$B-*-parked"); [ -z "$refs" ] || git push -q origin --delete $refs\n${t3.DROP_PARKED}`, { B: branchOf(now), PARKED: parked })
      if (!r.ok) throw new Error(`Parked refs of quest ${now.n} are still there: ${r.err}`)
    }
  } : undefined
  await cleanQuest(cur, { after: dropBranches })
}

/** Reads the real changes once for a quest waiting in `push?`. Never moves state, sends live, writes `why`, or marks stuck. */
async function readQuestNotice(p: Project, q: Kept) {
  if (get("project", p.id)?.archived) return
  const commit = q.commit
  if (!commit || q.notice?.commit === commit) return
  const res = await readTouched(p, commit)
  if (!res.ok) throw new Error(res.err)
  const now = fresh(q)
  if (get("project", p.id)?.archived) return
  if (!now || now.state !== "push?" || now.commit !== commit) return
  save("quest", { ...now, notice: res.notice } as Kept)
}

type Cut = { rest: string; moved: number[]; wait: string }

function readCut(q: Kept, a: Plan): Cut | undefined {
  const rest = clean(a.rest, 8_001), wait = clean(a.restWait, 1_001)
  if (rest.length > 8_000 || !/^\S[\s\S]*True when done:\s*\S/i.test(rest) ||
      typeof a.restWait !== "string" || wait.length > 1_000 || !Array.isArray(a.movedFindings)) return
  const open = new Set(q.findings?.filter(f => f.open && f.weight === "must").map(f => f.n))
  const moved: number[] = []
  for (const n of a.movedFindings) {
    if (!open.delete(n)) return
    moved.push(n)
  }
  return { rest, moved, wait }
}

function applyCut(p: Project, q: Kept, cut: Cut, done: string[]) {
  const pageOnly = makesNone(q)
  const previous = q.rest
  const what = previous?.quest || previous?.pageOnly ? previous.what : []
  const added = !what.some(w => oneLine(w) === oneLine(cut.rest))
  const rest: prompts.Rest = {
    what: added ? [...what, cut.rest] : what,
    omitted: previous?.quest || previous?.pageOnly ? previous.omitted : previous?.what,
    movedFindings: [...new Set([...(previous?.movedFindings ?? []), ...cut.moved])],
  }
  if (pageOnly) {
    rest.pageOnly = true
    if (added) leaveOver(q, [cut.rest + (cut.wait ? `\nResume when: ${cut.wait}` : "")])
  } else {
    const child = previous?.quest === undefined
      ? nextQuest(p, q, [cut.rest], done)
      : all("quest").find(o => o.project === p.id && o.n === previous.quest && isOpenQuest(o))
    if (!child) return false
    rest.quest = child.n
    const goal = previous?.quest && added ? `Additional work:\n${cut.rest}\n\n${child.goal}` : child.goal
    const reason = `Resume when: ${cut.wait}`
    const prior = child.state === "paused" ? child.why : undefined
    const why = !prior ? reason : prior.includes(reason) ? prior : `${prior}\n${reason}`
    save("quest", { ...child, goal, after: [...new Set([...(child.after ?? []), q.n])],
      ...(cut.wait && { state: "paused" as const, before: "posted" as const, why }) })
  }
  const now = fresh(q) ?? q
  const remaining = now.left?.findings.filter(n => !cut.moved.includes(n))
  writeQuest(now, {
    rest,
    findings: now.findings?.map(f => cut.moved.includes(f.n) ? { ...f, open: false } : f),
    left: remaining?.length ? { ...now.left, findings: remaining } : undefined,
  })
  return true
}

// --- The hour ---

/** What a quest made of leftovers leaves over itself stands on its page, and becomes a quest only when the owner wants it. */
function leaveOver(q: Kept, left: string[]) {
  const now = fresh(q) ?? q, n = Math.max(0, ...(now.findings ?? []).map(f => f.n))
  save("quest", { ...now, findings: [...(now.findings ?? []), ...left.map((text, i) => ({ n: n + 1 + i, text: clean(text, 10_000), weight: "later" as const, rounds: [now.round], open: true }))] } as Kept)
}

/** What does not fit into the hour becomes the next quest, so that nothing of the wish is lost. */
function nextQuest(p: Project, q: Kept, left: string[], done: string[]): Quest {
  // The newest state, so that the words and the count of the words before the cut belong together.
  const from = fresh(q) ?? q
  // The rest of a part stays in its campaign: it must not be cut a second time, and the words of the whole wish stay marked as such.
  const campaign = from.campaign
    ? { ...from.campaign, order: nextOrder(all("quest").filter(o => o.project === p.id), from.campaign.id) }
    : undefined
  const goal = `The rest of quest ${q.n}, which goes live first with: ${done.join("; ")}.\n\nLeft of the wish:\n${left.map(l => `- ${l}`).join("\n")}\n\nThe whole wish, to understand it (what quest ${q.n} did is no part of this one):\n${q.goal}`
  const made = post(p, {
    title: `Rest of quest ${q.n}: ${q.title}`, hero: q.hero, words: from.words, media: from.media, by: q.by,
    ...(campaign && { campaign }),
    ...(from.part && { part: from.part }),
    goal, after: [q.n],
  })
  // post caps ordinary goals. Keep the full deferred work and original context together.
  const smaller = from.advice?.startsWith(prompts.SMALLER)
  const child = smaller && made.goal !== goal ? save("quest", { ...made, goal }) : made
  const previous = (fresh(q) ?? q).rest
  const what = smaller ? left : left.map(l => oneLine(l).slice(0, 200))
  move(q, { rest: { quest: made.n, what, omitted: previous?.what } })
  return child
}

/** Keeps the hour: replaces nothing, but decides in time what goes live and what comes next. True when it changed the quest. */
export function keepHour(p: Project, q: Kept): boolean {
  if (q.state === "planning" && !q.advice?.startsWith(prompts.SMALLER) && q.clock?.again && !q.clock.last && q.replanned?.startsWith("Not done in time")) {
    const all_ = tasksOf(q) as KeptTask[], parts = all_.filter(x => x.role !== "repair")
    // It was sent back although every part was written. It goes on where it was.
    if (parts.length && parts.every(x => x.state === "done") && parts.some(x => x.role !== "scout")) {
      if (q.leader && !q.leader.ended) void halt(q.leader)
      for (const x of all_) if (x.state !== "done") {
        if (x.run && !x.run.ended) void halt(x.run)
        // The join is made anew with what main is now. A repair begins again with what it had.
        if (x.merge) remove("task", x.id)
        else save("task", { ...x, state: "waiting", tries: 0, tried: undefined, why: x.brief, run: x.run && over(x.run), parked: x.run ? { thread: x.run.thread, branch: x.run.branch } : undefined, retryRun: undefined, commit: undefined, proved: undefined } as KeptTask)
      }
      move(q, { state: "working", leader: undefined, replanned: undefined, why: undefined, clock: { from: q.clock.from, again: 1, ...(q.clock.owner && { owner: q.clock.owner }) } }, ...closeWait(q), { what: "resumed" })
      return true
    }
  }
  if (!q.clock) { move(q, { clock: { from: Date.now() } }); return true }
  const c = ownerTime(q.clock, asksOwner(q))
  if (c) { move(q, { clock: c }); return true }
  if (asksOwner(q)) return false
  const tasks = tasksOf(q) as KeptTask[]
  if (!["planning", "working", "judging"].includes(q.state) || reviewDecision(q, tasks)) return false
  // It has not begun because it waits for the quest that it builds on. There is nothing to cut yet.
  if (q.behind?.length && !hasBegun(q, tasks)) {
    if (!q.clock.held) move(q, { clock: { ...q.clock, held: true } })
    return !q.clock.held
  }
  // Now it can begin, and what Ichor decides by the hour counts from here.
  if (q.clock.held) { move(q, { clock: { from: Date.now(), ...(q.clock.again && { again: q.clock.again }), ...(q.clock.last && { last: true }) } }); return true }
  const t = minutesOf(q)
  if (t < HOUR.cut) return false
  const done = tasks.filter(x => x.state === "done" && x.role !== "scout"), open = tasks.filter(x => x.state !== "done" && x.role !== "repair")
  // Everything is written, and it only waits for its turn, is being joined or repaired. To begin again now would only make it later:
  // on 25 December 2026 that sent ten nearly finished quests back to their plan. So it goes on until it is live, however long it waited: the
  // end after a second hour stopped one six seconds into its last repair, and each new start of another one after a single second.
  if (q.clash || q.turn) return false
  if (done.length && !open.length) return false
  if (stillWriting(q, tasks)) return false
  if (q.state === "working" && t < HOUR.all && done.length && open.length && q.rest?.quest === undefined) {
    for (const x of open) {
      if (x.run && !x.run.ended) void halt(x.run)
      taskWaits.delete(x.id)
      remove("task", x.id)
    }
    if (makesNone(q)) {
      leaveOver(q, open.map(x => `${x.title}: ${x.brief}`))
      record(fresh(q) ?? q, { what: "step", step: "cut", why: `It goes live with what is finished. Left over: ${open.map(x => x.title).join("; ")}` })
      return true
    }
    closeQuestions(q, "Moved to the next quest.")
    const made = nextQuest(p, q, open.map(x => `${x.title}: ${x.brief}`), done.map(x => x.title))
    const now = fresh(q) ?? q
    about(now, "cut", `Quest ${q.n} goes live with what is finished. The rest comes right after as quest ${made.n}.`, String(made.n))
    record(now, { what: "step", step: "cut", why: `The rest becomes quest ${made.n}: ${open.map(x => x.title).join("; ")}` })
    return true
  }
  // A plan that has just come gets the time to be written: on 25 December 2026 one was ended two seconds after it was there.
  const planned = q.events?.findLast(e => e.what === "planned")
  if (q.state === "working" && planned && Date.now() - planned.at < Math.min(HOUR.write, HOUR.all)) return false
  // All parts are together and tested, or being tested: the Angel still gets its minutes. Everything else ends here.
  const last = q.state === "judging" && (q.provedCommit === q.commit || testing.has(q.id)) ? HOUR.all + HOUR.angel / 2 : HOUR.all
  if (t < last) return false
  const held = q.why ?? (q.state === "judging" ? "The Angel or the test was not through." : open.length ? `Not finished: ${open.map(x => x.title).join("; ")}.` : "It was still being repaired.")
  const why = `Not done in time: ${Math.round(t / 60_000)} minutes. ${held}`.slice(0, 1_500)
  if (q.leader && !q.leader.ended) void halt(q.leader)
  if (q.judge && !q.judge.ended) void halt(q.judge)
  for (const x of tasks) if (x.state !== "done") {
    if (x.run && !x.run.ended) void halt(x.run)
    taskWaits.delete(x.id)
    save("task", { ...x, state: "stuck", why: "Not done in time.", tried: [...(x.tried ?? []), "Not done in time."], run: x.run && over(x.run) } as KeptTask)
  }
  if (q.clock.again || q.clock.last) {
    const said = q.clock.again ? "Not done in time for the second time." : "Not done in time after it was started again."
    stuck(q, `${said} ${why}`, "plans", { judge: undefined, leader: undefined, help: giveTryBack(q, tasks) })
    return true
  }
  if (q.small) { leaveLane(q, why, lastTryBranch(q)); return true }
  const next = move(q, {
    state: "planning", leader: undefined, judge: undefined, commit: undefined, provedCommit: undefined, tested: undefined, trying: undefined, tries: 0, round: 1, slow: undefined, why: undefined,
    replanned: `${why} Now plan the smallest part that is useful by itself and can be written in 15 minutes.`, clock: { from: Date.now(), again: 1 },
  }, ...closeWait(q), { what: "step", step: "cut", why })
  if (next) {
    closeQuestions(next, "Not done in time.")
    about(next, "late", `Quest ${q.n} was not done in an hour, so it starts again smaller. What is finished stays.`, String(next.clock?.from))
  }
  return true
}

async function step(q: Kept) {
  const p = get("project", q.project)
  if (q.state === "push?") return p && !p.archived ? readQuestNotice(p, q) : undefined
  if (!p) return stuck(q, "The workspace is gone.", "error")
  if (p.archived || q.resuming) return
  if (keepHour(p, q)) return
  if (q.state === "posted") return void claim(p, q)
  if (q.state === "planning") return planning(p, q)
  if (q.state === "working") return working(p, q)
  if (q.state === "judging") return judging(p, q)
  if (q.state === "going") return going(p, q)
  // A paused quest starts nothing, but what runs may still finish.
  if (q.state === "paused") for (const t of tasksOf(q)) if (t.state === "running") startTask(q.id, t.id)
}

// --- The engine ---

const busy = new Set<string>()
const rerun = new Map<string, () => void>()
const fails = new Map<string, { n: number; until: number }>()
/** One step at a time for each thing, and longer pauses after each error. Persists counts when `x` is a store; `x` may also set the pauses. */
function once(key: string, f: () => unknown, failed: (why: string, n: number) => void, x?: FailStore | ((n: number) => number)) {
  const failStore = typeof x === "function" ? undefined : x, delay = typeof x === "function" ? x : failBackoffMs
  const prev = failStore ? failStore.read() : fails.get(key)
  if (busy.has(key) || (prev?.until ?? 0) > Date.now()) return
  busy.add(key)
  Promise.resolve().then(f).then(() => {
    if (failStore) failStore.write(undefined)
    else fails.delete(key)
  }, e => {
    const cur = failStore ? failStore.read() : fails.get(key)
    const n = (cur?.n ?? 0) + 1
    const next = { n, until: Date.now() + delay(n) }
    if (failStore) failStore.write(next)
    else fails.set(key, next)
    console.error(key, message(e))
    failed(message(e), n)
  }).catch(e => console.error(key, e)).finally(() => {
    busy.delete(key)
    const next = rerun.get(key)
    if (next) {
      rerun.delete(key)
      next()
    }
  })
}

const runQuest = (id: string) => once(`quest ${id}`, () => {
  const cur = get("quest", id) as Kept | undefined
  return cur ? step(cur) : undefined
}, (why, n) => {
  const cur = get("quest", id) as Kept | undefined
  if (n < waitTiming.stepTries) wait(cur, why)
  else if (cur) stuck(cur, why, "error", { stepFails: undefined })
}, questFailStore(id, "stepFails"))

function wakeQuest(id: string) {
  const key = `quest ${id}`
  if (busy.has(key)) rerun.set(key, () => runQuest(id))
  else runQuest(id)
}

function wakeTask(questId: string, taskId: string) {
  const key = `task ${taskId}`
  if (busy.has(key)) rerun.set(key, () => startTask(questId, taskId))
  else startTask(questId, taskId)
}

/** A server that could not start work gets a small check from time to time, and new work as soon as that passes. */
function illTick() {
  for (const { server, project } of illDue()) {
    const p = get("project", project)
    if (!p || p.archived) { well(server.id, project); continue }
    once(`ill ${server.id} ${project}`, async () => { try { await t3.ready(server, p); well(server.id, project) } catch (e) { mark(server.id, project, message(e)) } }, () => {})
  }
}

export function tick() {
  illTick()
  homeTick()
  const { orderedGroupIds, groupIds } = admitLine()
  todosDue()
  waitsTick()
  for (const p of all("project")) if (!p.archived) {
    once(`god ${p.id}`, () => godStep(p), why => godFailed(p, why))
    once(`settle ${p.id}`, () => settleStep(p), () => {})
  }
  const allQuests = (all("quest") as Kept[]).sort((a, b) => (a.small ? 0 : 1) - (b.small ? 0 : 1))
  const ordered = groupIds.size
    ? (() => {
        const byId = new Map(allQuests.map(q => [q.id, q]))
        const out: Kept[] = []
        for (const id of orderedGroupIds) {
          const q = byId.get(id)
          if (q) out.push(q)
        }
        for (const q of allQuests) if (!groupIds.has(q.id)) out.push(q)
        return out
      })()
    : allQuests
  for (let q of ordered) {
    if (get("project", q.project)?.archived) continue
    // Do this synchronously, before the independent landing and shared test queues run.
    if (q.reviewOnly !== false && !["delivered", "stopped", "stuck"].includes(q.state)) {
      const tasks = tasksOf(q)
      const reviewOnly = reviewDecision(q, tasks)
      if (q.reviewOnly === undefined && reviewOnly !== undefined) q = writeQuest(q, { reviewOnly })
      const why = reviewOnly && reviewProblem(q, tasks)
      if (why) { stuck(q, why, "plans"); continue }
    }
    expireHeldQuestions(q)
    const undo = q.undo?.state
    if (undo === "looking" || undo === "taking" || undo === "bringing") {
      undoTick(q)
      // While Git takes it out or brings it back, its branches and folders are not cleared away.
      if (undo !== "looking") continue
    }
    if (q.state === "delivered" || q.state === "stopped") {
      if ((q.questions ?? []).some(x => x.state === "open")) {
        closeQuestions(q, q.state === "delivered" ? "The quest is delivered." : "The quest was stopped.")
      }
      // After many tries it is left as it is, and the conversation is told once.
      if (!q.cleaned) {
        if (due(q)) {
          once(`end ${q.id}`, () => finish(q), (_, n) => {
            if (n >= waitTiming.finishTries) {
              const stopped = move(q, { cleaned: true, finishFails: undefined })
              if (stopped) tellCleanupStopped(stopped, n)
            }
          }, questFailStore(q.id, "finishFails"))
        }
      }
      else if (!q.cleanup) once("end-old", () => sweepOld(q), () => {})
    } else {
      tickQuest(q)
      if (q.state === "stuck") {
        if (stuckHelp.on) stuckTick(q)
      } else if (q.state === "push?") {
      if (get("project", q.project) && q.commit && q.notice?.commit !== q.commit) {
        const commit = q.commit
        once(
          `notice ${q.id} ${commit}`,
          () => step(q),
          (_why, n) => {
            if (n < noticeTiming.tries) return
            const cur = fresh(q)
            if (!cur || cur.state !== "push?" || cur.commit !== commit) return
            save("quest", { ...cur, notice: unsureNotice(commit, "Could not read the changes from Git.") } as Kept)
          },
          n => Math.min(noticeTiming.maxMs, noticeTiming.baseMs * 2 ** n),
        )
      }
      } else if (["posted", "planning", "working", "judging", "pushing", "going", "paused"].includes(q.state)) {
        runQuest(q.id)
      }
    }
  }
  for (const id of landWaits.keys()) if (get("project", id)?.archived) landWaits.delete(id)
  // What is nearest to going live comes first in the workshop.
  const open = all("project").filter(p => !p.archived)
  for (const p of open) turnTick(p)
  for (const p of open) landTick(p)
  for (const p of open) testTick(p)
  for (const p of open) {
    leftTick(p)
    afterTick(p)
    if (p.backCheck) once(`back ${p.id}`, () => backTick(p), () => {})
    else if (p.live && !p.tried && !liveTries.size && (all("quest") as Kept[]).some(q => q.project === p.id && (q.state === "working" || q.state === "judging"))) once(`look ${p.id}`, () => baseline(p), () => {})
  }
  slowWatchTick(
    (key, fn) => once(key, fn, () => {}),
    (cur, hCase) => {
      if (hCase.step === "plan" && cur.state === "planning" && cur.leader && !cur.leader.ended && (!hCase.thread || cur.leader.thread === hCase.thread)) {
        wakeQuest(cur.id)
      } else if ((hCase.step === "build" || hCase.step === "repair") && cur.state === "working" && hCase.n !== undefined) {
        const t = tasksOf(cur).find(x => x.n === hCase.n) as KeptTask | undefined
        if (t && t.state === "running" && t.run && !t.run.ended && (!hCase.thread || t.run.thread === hCase.thread)) {
          wakeTask(cur.id, t.id)
        }
      }
    },
  )
}

export async function engine(): Promise<never> {
  for (;;) {
    tick()
    await ended(TICK_MS)
  }
}
