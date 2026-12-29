/**
 * Agent questions: parsing JSON asks, credential rules, open-question queries,
 * crash-safe chat messages, storing answers, and closing questions.
 */
import { appendQuestionEvent as appendEvent, buildAnsweredUpdate, classifyRepeatOwnerReply, commitSettledRepeat, ensureRepeatMessages, evaluateDraftRepeat, matchesLiveSlot, reconcileRepeatWith } from "./answer-repeat.ts"
import { acceptedAnswerActions, commitCanonicalOwnerAnswer, ownerActionFor, validOwnerAnswer, verifiedOwnerNote } from "./owner-action.ts"
import { asksForSecret, secretQuestion, settingsParts, SECRET_CHOICES, SECRET_NOTICE } from "./ask-risk.ts"
import { currentQuestion, questionCard, uniqueQuestion } from "./question-target.ts"
import { normalizeOptions } from "./question-options.ts"
import { protectedQuestionText, restrictedMetadata } from "./answer-suggestion.ts"
import { protectedRecommendation, questionPartText, writtenRecommendation } from "./question-recommendation.ts"
import { cancelQuestionRepair, escalated, prepareRepairRecord, unsentRepair } from "./engine/repair-questions.ts"
import { isApprovalRequest } from "./pending.ts"
import { hide, looksSecret } from "./secret.ts"
import { shownQuestions, waitsForOwner, whoLabel } from "./status.ts"
import { all, get, save } from "./store.ts"
import type { Happened, Message, Quest, Question, QuestionAbout, QuestionKind, QuestionPart, QuestionWho, Run, Task } from "./types.ts"

export { formatAnswerForAgent } from "./answer-text.ts"
export { ensureRepeatMessages } from "./answer-repeat.ts"
export { asksForSecret, secretQuestion, SECRET_CHOICES, SECRET_NOTICE, shownQuestions, waitsForOwner, whoLabel }

export const ABOUT_VALUES = ["delete", "money", "keys", "live", "other"] as const
export const TRY_AGAIN = "Try again"

const MAX_QUESTION_TEXT = 20_000
const MAX_CHOICE_TEXT = 2_000

/** Timings for watching open questions and retrying answer delivery; replaceable in trials. */
export const askTiming = { watchMs: 60_000, lostMs: 180_000, retryMs: 2_500 }

/** Internal fields persisted alongside Question for crash-safe delivery. */
export type KeptQuestion = Question & {
  atRunCount?: number
  atTextHash?: string
  repairEscalation?: string
}

function cleanText(x: unknown, max = 1_000): string {
  if (typeof x !== "string") return ""
  return hide(x.trim().slice(0, max * 2)).trim().slice(0, max)
}

/** Cleans secret values without ever silently clipping text; returns undefined when empty or over the safety cap. */
function fullCleanText(x: unknown, max: number): string | undefined {
  if (typeof x !== "string") return undefined
  const trimmed = x.trim()
  if (!trimmed || trimmed.length > max * 2) return undefined
  const cleaned = hide(trimmed).trim()
  if (!cleaned || cleaned.length > max) return undefined
  return cleaned
}

let onAnswerHook: ((questId: string, questionId: string) => void) | undefined
/** Registers the engine delivery callback invoked when a non-paused question is answered. */
export function setAnswerHandler(fn: ((questId: string, questionId: string) => void) | undefined) {
  onAnswerHook = fn
}

export function unreadParts(who: QuestionWho, task?: number, count?: number): QuestionPart[] {
  const what = typeof count === "number" && Number.isFinite(count) && count > 1
    ? `an answer to ${Math.floor(count)} questions`
    : "an answer"
  return [{ text: `${whoLabel(who, task)} waits for ${what} that Ichor cannot read. You can try again.`, choices: [TRY_AGAIN] }]
}

export function approvalParts(who: QuestionWho, task?: number): QuestionPart[] {
  return [{ text: `${whoLabel(who, task)} waits for a permission that Ichor cannot give. You can try again.`, choices: [TRY_AGAIN] }]
}

function choiceText(raw: unknown): string | undefined {
  if (typeof raw === "string") return fullCleanText(raw, MAX_CHOICE_TEXT)
  if (raw && typeof raw === "object" && !Array.isArray(raw)) {
    const obj = raw as { label?: unknown; text?: unknown; value?: unknown; name?: unknown }
    return fullCleanText(obj.label ?? obj.text ?? obj.value ?? obj.name, MAX_CHOICE_TEXT)
  }
  return undefined
}

type ParsedPart = QuestionPart & { candidate?: unknown; evidence?: unknown }

function parsePart(item: unknown, allowExtraTextKeys = false): ParsedPart | undefined {
  let text: string | undefined
  const choices: string[] = []
  let multi = false
  let candidate: unknown
  let evidence: unknown
  let recommended: string | undefined
  if (typeof item === "string") {
    text = fullCleanText(item, MAX_QUESTION_TEXT)
  } else if (item && typeof item === "object" && !Array.isArray(item)) {
    const obj = item as {
      question?: unknown
      text?: unknown
      prompt?: unknown
      message?: unknown
      title?: unknown
      choices?: unknown
      options?: unknown
      suggestion?: unknown
      recommended?: unknown
      multi?: unknown
      multiSelect?: unknown
      multiple?: unknown
      is_multi_select?: unknown
      isMultiSelect?: unknown
    }
    text = fullCleanText(
      allowExtraTextKeys
        ? (obj.question ?? obj.text ?? obj.prompt ?? obj.message ?? obj.title)
        : (obj.question ?? obj.text),
      MAX_QUESTION_TEXT,
    )
    multi = obj.multi === true
      || obj.multiSelect === true
      || obj.multiple === true
      || obj.is_multi_select === true
      || obj.isMultiSelect === true
    const rawChoices = obj.choices != null
      ? obj.choices
      : obj.options != null
        ? obj.options
        : undefined
    if (rawChoices !== undefined) {
      if (!Array.isArray(rawChoices)) return undefined
      const emptyTemplate = !allowExtraTextKeys
        && rawChoices.length === 1
        && typeof rawChoices[0] === "string"
        && rawChoices[0].trim() === ""
      if (!emptyTemplate) {
        const seen = new Set<string>()
        const marked = new Set<string>()
        for (const c of rawChoices) {
          const s = choiceText(c)
          if (!s) return undefined
          if (c && typeof c === "object" && (c as { recommended?: unknown }).recommended === true) marked.add(s)
          if (seen.has(s)) continue
          seen.add(s)
          choices.push(s)
        }
        if (marked.size === 1) recommended = [...marked][0]
      }
    }
    if (!choices.length) {
      // A provider may reuse the choice marker for a written response.
      // An explicit suggestion, even a malformed one, takes precedence.
      candidate = "suggestion" in obj ? obj.suggestion
        : typeof obj.recommended === "string" ? { text: obj.recommended } : obj.recommended
    } else if (obj.options != null) evidence = obj.options
    else if (Array.isArray(rawChoices) && rawChoices.some(c => typeof c === "object")) evidence = rawChoices
    const explicit = fullCleanText(obj.recommended, MAX_CHOICE_TEXT)
    if (explicit && choices.includes(explicit)) recommended = explicit
  }
  if (!text) return undefined
  return { text, choices, candidate, evidence, ...(multi && choices.length > 0 && { multi: true }), ...(recommended && { recommended }) }
}

function finalizeParsedAsk(
  parsed: ParsedPart[],
  rawAbout: unknown,
  raw: unknown,
): { parts: QuestionPart[]; about: QuestionAbout; secret?: boolean } {
  const parts: QuestionPart[] = parsed.map(({ candidate, evidence, ...part }) => part)
  const normAbout = typeof rawAbout === "string" ? rawAbout.trim().toLowerCase() : ""
  const said: QuestionAbout = (ABOUT_VALUES as readonly string[]).includes(normAbout)
    ? (normAbout as QuestionAbout)
    : "unknown"
  if (secretQuestion({ about: said, parts })) return { parts: settingsParts(parts), about: "keys", secret: true }
  // Classification covers all envelopes and siblings before adding any presentation data.
  const restricted = restrictedMetadata(raw)
  if (parts.some(part => part.recommended) && (restricted || parts.some(protectedRecommendation))) {
    for (const part of parts) delete part.recommended
  }
  if (!restricted) {
    const ordinary = said === "other" && parsed.some(p => Array.isArray(p.evidence))
      && !parts.some(p => protectedQuestionText(p.text) || p.choices.some(protectedQuestionText))
    if (ordinary) parsed.forEach(({ evidence }, i) => {
      if (!Array.isArray(evidence)) return
      const part = parts[i]!
      const options = normalizeOptions(evidence, part.choices)
      if (options.some(o => o.preview || o.sample || o.image || o.detail || o.pros || o.cons)) part.options = options
    })
    const context = { kind: "asked", about: said, parts }
    parsed.forEach(({ candidate }, i) => {
      const suggestion = writtenRecommendation(candidate, context)
      if (suggestion) parts[i]!.suggestion = suggestion
    })
  }
  return { parts, about: said }
}

// Providers may put the flag on the request, its input, a part or an option.
function markedSecret(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(markedSecret)
  if (!value || typeof value !== "object") return false
  const obj = value as Record<string, unknown>
  return obj.secret === true || (typeof obj.about === "string" && obj.about.trim().toLowerCase() === "keys")
    || ["ask", "questions", "choices", "options", "input", "args", "arguments", "payload", "params"].some(k => markedSecret(obj[k]))
}

/**
 * Parses an agent's JSON ask block. Only an array `ask` is a question (Leader plans use boolean `ask`).
 * Hides secrets in texts/choices and preserves all parts and distinct choices without silently clipping or dropping items.
 */
export function parseAsk(raw: unknown): { parts: QuestionPart[]; about: QuestionAbout; secret?: boolean } | undefined {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined
  const rec = raw as { ask?: unknown; about?: unknown }
  if (!Array.isArray(rec.ask) || rec.ask.length === 0) return undefined

  const parts: ParsedPart[] = []
  for (const item of rec.ask) {
    const part = parsePart(item)
    if (!part) return undefined
    parts.push(part)
  }

  const parsed = finalizeParsedAsk(parts, markedSecret(raw) ? "keys" : rec.about, raw)
  if (parsed.about === "other" && restrictedMetadata(raw)) parsed.about = "unknown"
  return parsed
}

function nestedQuestionsOf(rec: Record<string, unknown>): unknown[] | undefined {
  if (Array.isArray(rec.questions)) return rec.questions
  if (Array.isArray(rec.ask)) return rec.ask
  for (const key of ["input", "args", "arguments", "payload", "params"] as const) {
    const sub = rec[key]
    if (sub && typeof sub === "object" && !Array.isArray(sub)) {
      const subRec = sub as Record<string, unknown>
      if (Array.isArray(subRec.questions)) return subRec.questions
      if (Array.isArray(subRec.ask)) return subRec.ask
    }
  }
  return undefined
}

/**
 * Recovers the complete question set and choices from structured `pendingRequests` exposed by a provider.
 * Returns undefined whenever any pending request or sub-question is missing, unreadable, or an approval,
 * so the caller explicitly surfaces an unread request rather than silently showing a partial set.
 */
export function parsePendingRequests(
  raw: unknown,
  expectedMinParts = 1,
): { parts: QuestionPart[]; about: QuestionAbout; secret?: boolean } | undefined {
  if (!Array.isArray(raw) || raw.length === 0) return undefined
  const parts: ParsedPart[] = []
  let rawAbout: unknown

  for (const entry of raw) {
    if (typeof entry === "string") {
      const part = parsePart(entry, true)
      if (!part) return undefined
      parts.push(part)
      continue
    }
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) return undefined
    const rec = entry as Record<string, unknown>
    if (isApprovalRequest(rec)) return undefined
    if (rawAbout === undefined && typeof rec.about === "string") rawAbout = rec.about

    const nested = nestedQuestionsOf(rec)
    if (nested) {
      if (nested.length === 0) return undefined
      const before = parts.length
      for (const item of nested) {
        const part = parsePart(item, true)
        if (!part) return undefined
        parts.push(part)
      }
      const declared = typeof rec.questionCount === "number" ? rec.questionCount
        : typeof rec.count === "number" ? rec.count
        : 0
      if (declared > parts.length - before) return undefined
      continue
    }

    let part = parsePart(rec, true)
    if (!part) {
      for (const key of ["input", "args", "arguments", "payload", "params"] as const) {
        const sub = rec[key]
        if (sub && typeof sub === "object" && !Array.isArray(sub)) {
          part = parsePart(sub, true)
          if (part) break
        }
      }
    }
    if (!part) return undefined
    const declared = typeof rec.questionCount === "number" ? rec.questionCount
      : typeof rec.count === "number" ? rec.count
      : 0
    if (declared > 1) return undefined
    parts.push(part)
  }

  const minParts = Math.max(1, Number.isFinite(expectedMinParts) ? Math.floor(expectedMinParts) : 1)
  if (parts.length < minParts) return undefined
  return finalizeParsedAsk(parts, markedSecret(raw) ? "keys" : rawAbout, raw)
}

/** True when a parsed JSON turn holds an unread ask and not a finished role answer (a finished answer beats an ask). */
export function hasUnreadAsk(who: QuestionWho, raw: unknown): boolean {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false
  const a = raw as Record<string, unknown>
  if (who === "leader") {
    if (Array.isArray(a.tasks) && a.tasks.length > 0) return false
  } else if (who === "task") {
    if (typeof a.done === "boolean") return false
  } else {
    if (typeof a.passed === "boolean") return false
  }
  return !!parseAsk(a)
}

/** Normalizes pending question request ids for crash-safe comparison. */
export function normalizeRequestIds(ids: readonly string[] | null | undefined): string[] {
  if (!Array.isArray(ids)) return []
  return [...new Set(ids.filter((x): x is string => typeof x === "string" && x.trim().length > 0).map(x => x.trim()))].sort()
}

export function sameRequestIds(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  if (!a?.length || !b?.length || a.length !== b.length) return false
  return a.every((x, i) => x === b[i])
}

/** Total words ever added to a quest, including old ones cut off at the front of Quest.words. */
export function wordsTotal(q: Pick<Quest, "words" | "wordsCut">): number {
  return (q.wordsCut ?? 0) + (q.words?.length ?? 0)
}

/** Stored quest words added after run.heard. A run without heard (stored before this change) counts as told everything. */
export function unheard(q: Pick<Quest, "words" | "wordsCut">, run?: Pick<Run, "heard">): string[] {
  if (run?.heard === undefined) return []
  const words = q.words ?? []
  if (!words.length) return []
  const from = Math.max(0, run.heard - (q.wordsCut ?? 0))
  return words.slice(from)
}

/** Advances run.heard to n; can only make heard larger, never smaller. */
export function hear<T extends Pick<Run, "heard">>(run: T, n: number): T {
  const target = Number.isFinite(n) ? Math.max(0, Math.floor(n)) : 0
  const next = run.heard === undefined ? target : Math.max(run.heard, target)
  return run.heard === next ? run : { ...run, heard: next }
}

/** Formats the one short chat message for an open agent question (no link, no "T3 Code", no "thread"). */
export function questionMessageText(q: Quest, question: Question): string {
  const title = cleanText(q.title, 120) || "Quest"
  const head = question.kind === "asked"
    ? `Quest ${q.n}: ${title} — ${whoLabel(question.who, question.task)} asks:`
    : `Quest ${q.n}: ${title}`
  const secret = secretQuestion(question)
  const body = (secret ? settingsParts(question.parts) : question.parts).map((p, i) => {
    const prefix = question.parts.length > 1 ? `${i + 1}. ` : ""
    return prefix + questionPartText(p)
  }).join("\n\n")
  const secretLine = secret ? `\n\n${SECRET_NOTICE}` : ""
  return `${head}\n${body}${secretLine}`
}

/** Posts the chat message `ask-${question.id}` once when the question is open. */
export function ensureQuestionMessage(q: Quest, question: Question, now = Date.now()): Message | undefined {
  if (question.state !== "open" || !currentQuestion(q, question)) return undefined
  const id = `ask-${question.id}`
  const existing = get("message", id)
  if (existing) {
    if (!questionCard(existing, q, question)) return
    if ((secretQuestion(question) && !existing.text.includes(SECRET_NOTICE))
      || (question.why === escalated && existing.text !== questionMessageText(q, question))) {
      return save("message", { ...existing, text: questionMessageText(q, question) })
    }
    return existing
  }
  const lineAt = get("project", q.project)?.fresh?.at(-1)?.at ?? 0
  return save("message", {
    id,
    project: q.project,
    from: "god",
    text: questionMessageText(q, question),
    asks: true,
    quest: q.id,
    question: question.id,
    at: Math.max(now, lineAt),
  })
}

/** Revalidates an unsent repeat and immediately reopens it through the normal owner path if invalid. */
export function reconcileRepeat(questId: string, questionId: string): boolean {
  return reconcileRepeatWith(questId, questionId, validOwnerAnswer, ensureQuestionMessage)
}

/** Ensures chat messages exist for every open question and every settled repeat of a quest. */
export function ensureOpenMessages(q: Quest, now = Date.now()) {
  if (q.state === "delivered" || q.state === "stopped") return
  if (get("project", q.project)?.archived) return
  for (const question of shownQuestions(q, now)) {
    ensureQuestionMessage(q, question, now)
  }
  ensureRepeatMessages(q, now)
}

/** Lists all open questions, for one workspace or across all workspaces when `project` is omitted. */
export function openQuestions(
  project?: string,
  opts?: { now?: number },
): { quest: Quest; question: Question }[] {
  const now = opts?.now ?? Date.now()
  const out: { quest: Quest; question: Question }[] = []
  for (const q of all("quest")) {
    if (q.state === "delivered" || q.state === "stopped") continue
    if (project && q.project !== project) continue
    if (get("project", q.project)?.archived) continue
    for (const question of shownQuestions(q, now)) out.push({ quest: q, question })
  }
  out.sort((a, b) => a.question.at - b.question.at || a.question.id.localeCompare(b.question.id))
  return out
}

export function openQuestionForThread(q: Pick<Quest, "questions">, thread: string): KeptQuestion | undefined {
  return (q.questions as KeptQuestion[] | undefined)?.find(x => x.state === "open" && x.thread === thread)
}

export function unsentAnswerForThread(q: Pick<Quest, "questions">, thread: string): KeptQuestion | undefined {
  return (q.questions as KeptQuestion[] | undefined)?.find(x => x.state === "answered" && !x.sent && x.thread === thread)
}

export function unsentAnswers(q: Pick<Quest, "questions">): KeptQuestion[] {
  return ((q.questions as KeptQuestion[] | undefined) ?? []).filter(x => x.state === "answered" && !x.sent)
}

/** Records a new open question (or atomically accepts a verified bounded repeat), posts its chat message, and avoids transient owner notifications on accepted repeats. */
export function recordQuestion(
  q: Quest,
  x: {
    who: QuestionWho
    task?: number
    run: Run
    parts: QuestionPart[]
    about: QuestionAbout
    kind: QuestionKind
    secret?: boolean
    atRunCount?: number
    atTextHash?: string
    repeatEligible?: boolean
  },
): { quest: Quest; question: KeptQuestion; created: boolean } {
  const cur = get("quest", q.id)
  if (!cur || cur.project !== q.project || cur.at !== q.at || get("project", q.project)?.archived
    || cur.state === "stopped" || cur.state === "delivered") throw new Error("The quest is no longer active in this workspace.")
  const existing = openQuestionForThread(cur, x.run.thread)
  if (existing) {
    if (existing.server !== x.run.server || existing.who !== x.who || existing.task !== x.task)
      throw new Error("The question belongs to another agent.")
    const record = prepareRepairRecord(cur, existing) ?? { quest: cur, question: existing, created: false }
    ensureQuestionMessage(record.quest, record.question)
    return record
  }
  const now = Date.now()
  const n = 1 + Math.max(0, ...(cur.questions ?? []).map(item => item.n))
  const secret = secretQuestion(x)
  const parts = secret ? settingsParts(x.parts) : x.parts
  const about: QuestionAbout = secret ? "keys" : x.about
  const draft: KeptQuestion = {
    id: `${cur.id}-q${n}`, n, who: x.who, ...(x.task !== undefined && { task: x.task }),
    thread: x.run.thread, server: x.run.server, at: now, parts, about, kind: x.kind,
    ...(secret && { secret: true }), state: "open",
    ...(x.atRunCount !== undefined && { atRunCount: x.atRunCount }),
    ...(x.atTextHash && { atTextHash: x.atTextHash }),
    ...(x.repeatEligible && { repeatEligible: true }),
  }
  const evidence = evaluateDraftRepeat(cur, draft, x, matchesLiveSlot(cur, x))
  if (evidence) {
    const ev = appendEvent(cur, { what: "answered", who: x.who, ...(x.task !== undefined && { n: x.task }), why: evidence.answer }, now)
    const committed = commitSettledRepeat(cur, draft, evidence, ev, now)
    if (committed.quest.state !== "paused") onAnswerHook?.(committed.quest.id, committed.question.id)
    return { quest: committed.quest, question: committed.question, created: true }
  }
  const question: KeptQuestion = { ...draft, ...(x.repeatEligible !== undefined && { repeatEligible: false }) }
  const pending = cur.questions?.find(item => unsentRepair(item) && item.thread === draft.thread
    && item.server === draft.server && item.who === draft.who && item.task === draft.task
    && item.about === draft.about && (item as KeptQuestion).atRunCount === draft.atRunCount
    && (item as KeptQuestion).atTextHash === draft.atTextHash && JSON.stringify(item.parts) === JSON.stringify(draft.parts))
  if (pending && draft.kind === "asked") return { quest: cur, question: pending, created: false }
  const prepared = matchesLiveSlot(cur, x) && prepareRepairRecord(cur, question)
  if (prepared) {
    ensureQuestionMessage(prepared.quest, prepared.question, now)
    return prepared
  }
  const events = appendEvent(cur, { what: "asks", who: x.who, ...(x.task !== undefined && { n: x.task }), why: x.parts[0]?.text }, now)
  const saved = save("quest", { ...cur, questions: [...(cur.questions ?? []), question], events })
  ensureQuestionMessage(saved, question, now)
  return { quest: saved, question, created: true }
}

const normChoice = (s: string) => s.trim().replace(/[.!?]+$/, "").replace(/\s+/g, " ").toLowerCase()

/**
 * Validates and canonicalizes an answer at the shared boundary for restricted question kinds
 * (unread, approval, secret). Rejects empty text, secret-looking values, and disallowed choices.
 */
export function allowedAnswer(
  question: Pick<Question, "kind" | "secret" | "about"> & Partial<Pick<Question, "parts">>,
  text: string,
): { ok: true; text: string } | { ok: false; why: string } {
  const trimmed = text.trim()
  if (!trimmed) return { ok: false, why: "Write an answer first." }
  if (trimmed.length > 20_000) return { ok: false, why: "This answer is too long." }
  if (looksSecret(trimmed)) return { ok: false, why: SECRET_NOTICE }
  if (secretQuestion(question)) {
    const choice = SECRET_CHOICES.find(c => normChoice(c) === normChoice(trimmed))
    if (!choice) return { ok: false, why: `${SECRET_NOTICE} Answer "${SECRET_CHOICES.join('" or "')}".` }
    return { ok: true, text: choice }
  }
  if (question.kind === "unread" || question.kind === "approval") {
    if (normChoice(trimmed) !== normChoice(TRY_AGAIN)) {
      return {
        ok: false,
        why: question.kind === "approval"
          ? "This permission cannot be given from here; only Try again is possible."
          : "This question could not be read; only Try again is possible.",
      }
    }
    return { ok: true, text: TRY_AGAIN }
  }
  return { ok: true, text: trimmed }
}

/**
 * Stores an authenticated owner answer to an open question (or overrides/corrects an automatic repeat)
 * and triggers delivery when the quest is not paused.
 * Rejects bare owner attribution, direct God calls, late/double answers, secrets, and disallowed choices.
 */
export function answerQuestion(
  questId: string,
  questionId: string,
  text: string,
  by: "owner" | "god",
  _why?: string,
  noteId?: string,
): { ok: boolean; why?: string } {
  if (by !== "owner") return { ok: false, why: "Only the owner can answer this question." }
  const q = get("quest", questId)
  if (!q || !get("project", q.project)) return { ok: false, why: "There is no such quest." }
  if (get("project", q.project)?.archived) return { ok: false, why: "This workspace is archived. Bring it back first." }
  const list = (q.questions ?? []) as KeptQuestion[]
  const idx = list.findIndex(x => x.id === questionId)
  if (!uniqueQuestion(q, questionId)) return { ok: false, why: "There is no such question." }
  const question = list[idx]!
  const card = get("message", (question.repeat ? "settled-" : "ask-") + question.id)
  if (card && !questionCard(card, q, question, !!question.repeat))
    return { ok: false, why: "The question no longer matches this quest." }

  if (q.state === "delivered" || q.state === "stopped") {
    if (question.state === "open") {
      closeQuestions(q, q.state === "delivered" ? "The quest is delivered." : "The quest was stopped.")
    }
    return { ok: false, why: q.state === "delivered" ? "This quest is already delivered." : "This quest was stopped." }
  }
  if (question.state === "closed" && !unsentRepair(question)) {
    return { ok: false, why: question.why ? `This question is already closed (${question.why}).` : "This question is already closed." }
  }

  const allowed = allowedAnswer(question, text)
  if (!allowed.ok) return { ok: false, why: allowed.why }

  const mode = question.state === "answered"
    ? classifyRepeatOwnerReply(question, allowed.text, noteId ?? "")
    : "ordinary"
  if (mode === "duplicate" || (question.state === "answered" && mode === "ordinary")) {
    return { ok: false, why: mode === "duplicate" ? "This correction was already recorded." : "This question was already answered." }
  }

  const source = noteId ? get("message", noteId) : undefined
  if (source?.media?.length && verifiedOwnerNote(source.id, q.project)) {
    // Avoid loading the worker transport when parsing a question or accepting plain text.
    const { answerMediaProblem }: typeof import("./party-input.ts") = require("./party-input.ts")
    const problem = answerMediaProblem(q, question, source.media)
    if (problem) return { ok: false, why: problem.message }
  }
  const actionId = allowed.text !== text
    ? commitCanonicalOwnerAnswer(questId, questionId, text, allowed.text, noteId)
    : ownerActionFor(questId, questionId, allowed.text, noteId)
  if (!actionId) {
    return { ok: false, why: "Only an authenticated owner action can answer this question." }
  }

  if (!noteId && /\bdelete\b/i.test(allowed.text)) {
    // The engine installs its answer handler while loading. Defer that dependency until dispatch.
    const { deleteFromAnswer }: typeof import("./god/delete-quest.ts") = require("./god/delete-quest.ts")
    const deletion = deleteFromAnswer(q, question, allowed.text, actionId)
    if (deletion) return deletion
  }

  const now = Date.now()
  const updated = buildAnsweredUpdate(question, mode, allowed.text, actionId, noteId, now)
  updated.answerActions = acceptedAnswerActions(q, question, actionId)
  if (unsentRepair(question)) {
    cancelQuestionRepair(q, question)
    delete updated.why
  }
  const nextQuestions = list.map((x, i) => (i === idx ? updated : x))
  const events = appendEvent(q, { what: "answered", who: question.who, ...(question.task !== undefined && { n: question.task }), why: allowed.text }, now)
  save("quest", { ...q, questions: nextQuestions, events })

  if (q.state !== "paused") onAnswerHook?.(q.id, question.id)
  return { ok: true }
}

/** Closes open questions on a quest (optionally filtered) and cancels unsent answer deliveries for matching questions. */
export function closeQuestions(quest: Quest | string, why: string, filter?: (q: Question) => boolean): number {
  const id = typeof quest === "string" ? quest : quest.id
  const cur = get("quest", id)
  if (!cur?.questions?.length || (typeof quest !== "string" && cur.project !== quest.project)) return 0
  const reason = cleanText(why, 300) || "Closed"
  const now = Date.now()
  let closed = 0
  let changed = false
  const next = (cur.questions as KeptQuestion[]).map(q => {
    if (filter && !filter(q)) return q
    if (q.state === "open" || unsentRepair(q)) {
      cancelQuestionRepair(cur, q)
      closed++
      changed = true
      return { ...q, state: "closed" as const, why: reason, ended: now }
    }
    if (q.state === "answered" && !q.sent) {
      changed = true
      return { ...q, sent: true }
    }
    return q
  })
  if (changed) save("quest", { ...cur, questions: next })
  return closed
}

/** Marks an answered question as sent. */
export function markQuestionSent(questId: string, questionId: string) {
  const cur = get("quest", questId)
  if (!cur || !uniqueQuestion(cur, questionId) || get("project", cur.project)?.archived) return
  let changed = false
  const next = (cur.questions as KeptQuestion[]).map(q => {
    if (q.id !== questionId || q.sent || q.state !== "answered") return q
    if (q.by === "owner" ? !validOwnerAnswer(questId, questionId) : !q.repeat || !reconcileRepeat(questId, questionId)) return q
    changed = true
    return { ...q, sent: true }
  })
  if (changed) save("quest", { ...cur, questions: next })
  return changed
}

/** True when a quest currently has open questions and no other active or ready work left. */
export function onlyQuestions(q: Quest, tasks = all("task").filter(t => t.quest === q.id)): boolean {
  const open = (q.questions ?? []).filter(x => x.state === "open")
  if (!open.length) return false
  const openThreads = new Set(open.map(x => x.thread))
  if (q.state === "planning") return !!q.leader && !q.leader.ended && openThreads.has(q.leader.thread)
  if (q.state === "judging") return !!q.judge && !q.judge.ended && openThreads.has(q.judge.thread)
  if (q.state === "working") {
    const done = (n: number) => tasks.find(t => t.n === n)?.state === "done"
    for (const t of tasks) {
      if (t.state === "waiting" && t.after.every(done)) return false
      if (t.state === "running") {
        if (t.commit && t.checked) return false
        if (t.check && !t.check.ended) {
          if (!openThreads.has(t.check.thread)) return false
        } else if (t.run && !t.run.ended) {
          if (!openThreads.has(t.run.thread)) return false
        } else {
          // Ended builder waiting to start check or merge
          return false
        }
      }
    }
    return true
  }
  return false
}
