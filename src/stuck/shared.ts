/**
 * Shared constants, state flags, case/step helpers, and chat/note formatters for stuck-quest recovery.
 */
import { tasksOf, type Kept } from "../quests.ts"
import { diagnoseRepair } from "../repair-policy.ts"
import { hide } from "../secret.ts"
import { slowTiming, type EndedStep } from "../slow.ts"
import { all, get, manualOnly, save } from "../store.ts"
import { ichorWorkspace } from "../suggest.ts"
import type { Message, Project, Quest, QuestHelp, QuestHelpCase, QuestState, Run, StuckCause, Task, Tier } from "../types.ts"
import type { WaitLookup } from "../wait-chain.ts"

/**
 * Controls whether stuck quests automatically wake the workspace's God.
 * On by default in production; `deploy/trial.ts` turns it off in `scenario()` for older
 * scenarios that have no God handler for stuck quests, and new scenarios turn it on.
 */
export const stuckHelp = { on: !manualOnly }

/**
 * Controls whether slow steps automatically wake the workspace's God.
 * On by default in production; `deploy/trial.ts` turns it off in `scenario()` for older
 * scenarios that have no God handler for slow-step wakes, and new scenarios turn it on.
 */
export const slowHelp = { on: !manualOnly }

export const WAKE_DIFF_MAX = 400 * 1024
export const LOST_TASKS_MAX = 80_000
export const OVERRIDE_LINE = "God's repair (this counts above what the brief says otherwise):"

export const REASON_MAX_TRIES = 2
export const TOTAL_MAX_TRIES = 6
export const SAID_TIMEOUT_MS = 10_000
export const FIX_LINE_MAX = 200
export const QUESTION_MAX = 160
export const RETRY_CHOICE = "Try once more? Yes or no."
export const WAIT_MIN_MINUTES = 1
export const WAIT_MAX_MINUTES = 720

export const storeWaitLookup: WaitLookup<Quest> = {
  byId: id => get("quest", id),
  all: () => all("quest"),
}

export const oneLine = (s: string) => s.replace(/\s+/g, " ").trim()

export function cutWord(text: string, max: number): string {
  const s = oneLine(text)
  if (!s || s.length <= max) return s
  if (max <= 1) return max === 1 ? "…" : ""
  const head = s.slice(0, max - 1)
  if (/\s/.test(s[max - 1]!)) return `${head.trimEnd()}…`
  const sp = head.lastIndexOf(" ")
  return `${(sp > 0 ? head.slice(0, sp) : head).trimEnd()}…`
}

export const freshAt = (p: Project | undefined) => p?.fresh?.at(-1)?.at ?? 0

export const wakeNoteId = (questId: string, n: number) => `wake-${questId}-${n}`

export function matchesWake(m: Message, q: Quest, n: number) {
  return m.project === q.project && m.id === wakeNoteId(q.id, n)
    && (m.quest === undefined || m.quest === q.id)
    && m.wake?.quest === q.id && m.wake.n === n && m.from === "you" && !m.by
}

/** Check the stored note too, since a God turn can outlive its wake. */
export function ownsWake(project: string, m: Message, q: Quest) {
  const p = get("project", project)
  const saved = get("message", m.id)
  return !!p && !p.archived && q.project === project && !!m.wake && m.note === "open"
    && matchesWake(m, q, m.wake.n) && saved?.note === "open" && matchesWake(saved, q, m.wake.n)
}

export const fixChatId = (questId: string, n: number) => `fix-${questId}-${n}`

/** Monotonic wake counter for a quest, never reused even after `help` is cleared by a person. */
export function nextWakeN(q: Pick<Quest, "id" | "help">): number {
  let max = q.help?.n ?? 0
  const prefix = `wake-${q.id}-`
  for (const m of all("message")) {
    if (m.wake?.quest === q.id && m.wake.n > max) max = m.wake.n
    else if (m.id.startsWith(prefix)) {
      const parsed = Number(m.id.slice(prefix.length))
      if (Number.isInteger(parsed) && parsed > max) max = parsed
    }
  }
  return max + 1
}

export const OPEN_CASE_STATES: ReadonlySet<QuestState> = new Set(["posted", "planning", "working", "judging", "pushing"])
export const EXCLUDED_PREPARE_WAITS = new Set(["room", "quest", "owner", "limit"])

export function activeCaseOf(q: Quest | undefined): QuestHelpCase | undefined {
  return q && q.state !== "stuck" ? q.help?.case : undefined
}

export function withGoOn(q: Pick<Quest, "goOn">, hCase: QuestHelpCase): string[] | undefined {
  if (hCase.what !== "slow" || !hCase.thread) return q.goOn
  const prev = q.goOn ?? []
  return [...prev.filter(k => k !== hCase.key), hCase.key].slice(-50)
}

/** Going on is never for good. The same step is looked at again later, less often each time. */
export function lookAgain(q: Pick<Quest, "relook">, c: QuestHelpCase, firstMs: number, now = Date.now()): Pick<Quest, "relook"> {
  if (c.what !== "slow") return {}
  const n = q.relook?.[c.key]?.n ?? 0
  const others = Object.entries(q.relook ?? {}).filter(([key]) => key !== c.key).slice(-49)
  const at = now + Math.min(slowTiming.relookMaxMs, firstMs * 2 ** Math.min(n, 10))
  return { relook: Object.fromEntries([...others, [c.key, { at, n: n + 1 }]]) }
}

/** Old records of a step that goes on have no time and are due at once. */
export function lookDue(q: Pick<Quest, "looked" | "goOn" | "relook">, key: string, now = Date.now()): boolean {
  if (!q.looked?.includes(key)) return true
  const next = q.relook?.[key]
  return next ? next.at <= now : !!q.goOn?.includes(key)
}

export function stepLabel(q: Pick<Quest, "short">, c: Pick<QuestHelpCase, "step" | "n">): string {
  if (c.step === "plan" || c.step === "leader") return "plan"
  if (c.step === "build") return c.n !== undefined ? `task ${c.n} (build)` : "build"
  if (c.step === "repair") return c.n !== undefined ? `task ${c.n} (repair)` : "repair"
  if (c.step === "task") return c.n !== undefined ? `task ${c.n}` : "task"
  if (c.step === "check") return c.n !== undefined ? `task ${c.n} check` : "check"
  if (c.step === "judge") return q.short ? "short check" : "Angel"
  return "prepare"
}

export function stepSubject(q: Quest, c: Pick<QuestHelpCase, "step" | "n">): string {
  if ((c.step === "build" || c.step === "repair" || c.step === "task") && c.n !== undefined) {
    const t = tasksOf(q).find(x => x.n === c.n)
    if (t?.title) return cutWord(t.title, 80)
  }
  if (c.step === "check" && c.n !== undefined) {
    const t = tasksOf(q).find(x => x.n === c.n)
    if (t?.title) return `checking ${cutWord(t.title, 70)}`
  }
  if (c.step === "plan" || c.step === "leader") return "planning"
  if (c.step === "judge") return q.short ? "the short check" : "the Angel"
  return "preparing"
}

export function stepTier(q: Pick<Quest, "short">, c: Pick<QuestHelpCase, "step">): Tier | undefined {
  if (c.step === "plan" || c.step === "leader") return "leader"
  if (c.step === "build" || c.step === "repair" || c.step === "task") return "party"
  if (c.step === "check") return "helper"
  if (c.step === "judge") return q.short ? "helper" : "judge"
  return undefined
}

export function runForCase(q: Quest, c: QuestHelpCase): Run | undefined {
  if (c.step === "plan" || c.step === "leader") {
    return q.leader && q.leader.ended === undefined && (!c.thread || q.leader.thread === c.thread) ? q.leader : undefined
  }
  if (c.step === "judge") {
    if (q.judge && q.judge.ended === undefined && (!c.thread || q.judge.thread === c.thread)) return q.judge
    if (q.short?.by && q.short.by.ended === undefined && (!c.thread || q.short.by.thread === c.thread)) return q.short.by
    return undefined
  }
  if (c.step === "build" || c.step === "repair" || c.step === "task") {
    if (c.n === undefined) return undefined
    const t = tasksOf(q).find(x => x.n === c.n)
    if (!t || t.state !== "running" || !t.run || t.run.ended !== undefined) return undefined
    if (c.thread && t.run.thread !== c.thread) return undefined
    if (c.step === "repair" && t.role !== "repair") return undefined
    if (c.step === "build" && t.role === "repair") return undefined
    return t.run
  }
  if (c.step === "check") {
    if (c.n === undefined) return undefined
    const t = tasksOf(q).find(x => x.n === c.n)
    if (!t || t.state !== "running" || !t.check || t.check.ended !== undefined) return undefined
    if (c.thread && t.check.thread !== c.thread) return undefined
    return t.check
  }
  return undefined
}


export function endedRunForStep(q: Quest, tasks: readonly Task[], step: EndedStep, n?: number): Run | undefined {
  if (step === "task" && n !== undefined) return tasks.find(t => t.n === n)?.run
  if (step === "check" && n !== undefined) return tasks.find(t => t.n === n)?.check
  if (step === "leader") return q.leader
  if (step === "judge") return q.judge ?? q.short?.by
  return undefined
}

export function endedRunForCase(q: Quest, tasks: readonly Task[], c: QuestHelpCase): Run | undefined {
  if (c.run) return c.run
  if (c.step === "leader" || c.step === "judge" || c.step === "task" || c.step === "check") {
    return endedRunForStep(q, tasks, c.step, c.n)
  }
  return undefined
}

export function hasTwiceStepMovedOn(q: Quest, c: QuestHelpCase): boolean {
  if (!OPEN_CASE_STATES.has(q.state)) return true
  if (get("project", q.project)?.archived) return true
  if (c.step === "leader") return q.state !== "planning" || !!q.leader
  if (c.step === "judge") return q.state !== "judging" || !!q.judge
  if (c.step === "task") {
    if (q.state !== "working" || c.n === undefined) return true
    const t = tasksOf(q).find(x => x.n === c.n)
    return !t || (t.state !== "stuck" && t.state !== "waiting")
  }
  if (c.step === "check") {
    if (q.state !== "working" || c.n === undefined) return true
    const t = tasksOf(q).find(x => x.n === c.n)
    if (!t || t.state !== "running" || !t.commit || !!t.checked) return true
    return !!(t.check && !t.check.ended)
  }
  return true
}


/** Strips active case/pending/question fields while keeping earlier reasons, total, tried and n. */
export function clearedCaseHelp(help: QuestHelp | undefined): QuestHelp | undefined {
  if (!help) return undefined
  return {
    ...help,
    state: "looking",
    case: undefined,
    pending: undefined,
    blocked: undefined,
    question: undefined,
    mustAsk: undefined,
    after: undefined,
    afterId: undefined,
    forIchor: undefined,
    until: undefined,
    then: undefined,
  }
}


export const plainCause: Record<StuckCause, string> = {
  plans: "two plans failed",
  rounds: "it did not pass the Angel",
  merge: "merge conflicts kept happening",
  send: "it could not be pushed",
  live: "the live site did not update in time",
  answer: "an agent gave no usable answer",
  error: "something went wrong",
}

/** Only a complete policy diagnosis can replace the ordinary two-try rule. */
export function investigatedRepair(q: Quest) {
  const d = diagnoseRepair(q)
  if (d?.key.trim() && d.cause.trim() && d.evidence.trim() && d.action.trim()) return d
}

// Keep the investigation and the resumed task within the same scope as an agent repair.
export const repairScope = "Use prior replies only for the step they concern. Stop on conflicts or missing approvals. Keep dependencies, model rules, original proof requirements and independent review. A retry does not prove recovery."

export function wakeSummaryText(q: Quest, cause: StuckCause, mustAsk: boolean, folderPath: string): string {
  const title = cutWord(q.title, 100)
  const line1 = `Quest ${q.n} "${title}" is stuck (${cause}).`
  const line2 = `Files: ${folderPath} — read 00-start.md first.${mustAsk ? ' Only "ask" is allowed.' : ""}`
  const d = !mustAsk && investigatedRepair(q)
  const instruction = d
    ? ` ${repairScope} If the files confirm the failure, include ${JSON.stringify(hide(d.evidence))} in reply and use "repair" with exact fix.text ${JSON.stringify(hide(d.action))}. Otherwise ask.`
    : ""
  return `${line1}\n${line2}${instruction}`
}

export function slowWakeSummaryText(q: Pick<Quest, "n" | "title" | "short">, c: QuestHelpCase, mustAsk: boolean, folderPath: string): string {
  const title = cutWord(q.title, 90)
  const step = stepLabel(q, c)
  const line1 = c.what === "twice"
    ? `Quest ${q.n} "${title}" (${step}) stopped twice without a result.`
    : `Quest ${q.n} "${title}" (${step}) takes long.`
  const decisions = mustAsk
    ? 'Only "ask" is allowed.'
    : c.what === "twice"
      ? (c.step === "task"
          ? 'Possible: wait, repair, smaller, model, ask ("wait" lets it go on as usual and says why in one line).'
          : 'Possible: wait, repair, model, ask ("wait" lets it go on as usual and says why in one line).')
      : c.step === "prepare"
        ? 'Possible: wait, ask ("wait" means let it go on and say why in one line).'
        : 'Possible: wait, repair, model, ask ("wait" means let it go on and say why in one line).'
  const line2 = `Files: ${folderPath} — read 00-start.md first. ${decisions}`
  return `${line1}\n${line2}`
}


export function closeWakeNote(noteId: string, questId: string, kind: "answer" | "dropped", why?: string) {
  const m = get("message", noteId)
  const q = get("quest", questId)
  if (!q || !m?.wake || !matchesWake(m, q, m.wake.n) || m.note === "done") return
  save("message", { ...m, note: "done", state: undefined, became: { kind, quest: questId, ...(why && { why }) }, quest: questId })
}

export function saveFixChat(p: Project, q: Quest, n: number, text: string, asks: boolean) {
  const id = fixChatId(q.id, n)
  if (get("message", id)) return
  // Without `to` it is a question for the owner; members see that it waits.
  save("message", {
    id,
    project: p.id,
    from: "god",
    quest: q.id,
    asks,
    text,
    at: Math.max(Date.now(), freshAt(p)),
  })
}

export function formatTwoLines(raw: string | undefined, fallback1: string, fallback2: string, opts?: { questN?: number; ensureQuest?: boolean }): string {
  const cleanRaw = hide((raw ?? "").trim())
  let lines = cleanRaw
    .split(/\r?\n/)
    .map(l => oneLine(l))
    .filter(Boolean)
    .slice(0, 2)
  if (!lines.length) {
    lines = [fallback1, fallback2].map(oneLine).filter(Boolean)
  }
  if (opts?.ensureQuest && opts.questN !== undefined) {
    const tagRe = new RegExp(`\\bquest\\s+${opts.questN}\\b`, "i")
    if (!lines.some(l => tagRe.test(l))) {
      lines[0] = `Quest ${opts.questN}: ${lines[0]}`
    }
  }
  return lines.slice(0, 2).map(l => cutWord(l, FIX_LINE_MAX)).join("\n")
}

export type LiveForward = (q: Kept, c: QuestHelpCase, text: string) => void

export type RawFix = {
  do?: unknown
  text?: unknown
  tier?: unknown
  model?: unknown
  after?: unknown
  minutes?: unknown
}

/** Turns a suspected Ichor fault into an owner-visible question without posting quests or retrying. */
export function askIchorFault(
  p: Project,
  q: Kept,
  wakeN: number,
  noteId: string,
  fixText: string,
  hCase?: QuestHelpCase,
): { ok: true } {
  const target = ichorWorkspace()
  const existing = target
    ? all("quest").find(o =>
        o.project === target.id
        && o.state !== "delivered"
        && o.state !== "stopped"
        && o.fault === q.id,
      )
    : undefined
  const label = hCase ? `Quest ${q.n} (${stepLabel(q, hCase)})` : `Quest ${q.n}`
  const head = q.fault
    ? `${label} is already an Ichor fault quest`
    : existing
      ? `${label} may hit an Ichor fault (open quest ${existing.n})`
      : target
        ? `${label} may hit an Ichor fault (${cutWord(target.name, 30)}; no quest opened)`
        : `${label} may hit an Ichor fault (no Ichor workspace; no quest opened)`
  const diag = cutWord(hide(fixText ? `${head}: ${fixText}` : `${head}; no new quest was opened.`), FIX_LINE_MAX)

  let rawQuestion: string
  if (hCase?.what === "twice") {
    rawQuestion = `${label} may hit an Ichor fault; no quest was opened. Try this step again? Yes or no.`
  } else if (hCase) {
    rawQuestion = `${label} may hit an Ichor fault; no quest was opened. Let it go on? Yes or no.`
  } else if (q.fault) {
    rawQuestion = `Quest ${q.n} is already an Ichor fault quest and got stuck. Try it again? Yes or no.`
  } else if (!target) {
    rawQuestion = `Quest ${q.n} may hit an Ichor fault, but no Ichor workspace exists. Try quest ${q.n} again? Yes or no.`
  } else if (existing) {
    rawQuestion = `Quest ${q.n} may hit an Ichor fault (open quest ${existing.n}). Try quest ${q.n} again? Yes or no.`
  } else {
    rawQuestion = `Quest ${q.n} may hit an Ichor fault; no quest was opened. Ask in chat to fix ${cutWord(target.name, 30)}, or try quest ${q.n} again? Yes or no.`
  }
  const question = cutWord(hide(rawQuestion), QUESTION_MAX)
  const chat = `${diag}\n${question}`
  // Save the chat message first so push.ts emits exactly one notification.
  saveFixChat(p, q, wakeN, chat, true)
  const nextHelp: QuestHelp = {
    ...q.help!,
    state: "asked",
    question,
    ...(hCase && { case: hCase }),
    pending: undefined,
    blocked: undefined,
    after: undefined,
    afterId: undefined,
    forIchor: undefined,
    until: undefined,
    then: undefined,
  }
  save("quest", { ...q, help: nextHelp })
  closeWakeNote(noteId, q.id, "answer")
  return { ok: true }
}
