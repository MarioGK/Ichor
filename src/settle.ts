/**
 * Lets the workspace's God look at an eligible new agent question for at most two minutes
 * and answer it only when a verbatim quote (>= 12 chars, whitespace normalized) in the
 * owner's words on the quest, the God's folder instructions, or workspace memory settles it.
 */
import {
  answerQuestion,
  closeQuestions,
  ensureQuestionMessage,
  inferRiskFromText,
  isRisky,
  setMayHold,
  whoLabel,
  type KeptQuestion,
} from "./ask.ts"
import { isOwnerNote, isOwnerTurn, questionTag } from "./decide.ts"
import { homeTiming, snapshotFor, type FolderSnapshot } from "./home.ts"
import { limitHit, pick, spent } from "./models.ts"
import { tellChat } from "./quests.ts"
import { hide, looksSecret } from "./secret.ts"
import { place } from "./servers.ts"
import { all, get, save } from "./store.ts"
import * as t3 from "./t3.ts"
import type { Memory, Message, Project, Quest, Question, Run } from "./types.ts"

export type SettleSource = "quest" | "folder" | "memory"

export type SettleQuestion = KeptQuestion & {
  settleRun?: Run
}

export type SettledChoice = {
  question: string
  text: string
  from: SettleSource
  quote: string
}

export const MIN_QUOTE_CHARS = 12

/** Timings for holding a question while the God checks owner sources; replaceable in trials. */
export const settleTiming = {
  holdMs: 2 * 60_000,
  pollMs: 1_000,
}

const OWNER_MISSES = 3
const MAX_CONCURRENT_SETTLES = 2
const WORDS_BUDGET = 30_000
const FOLDER_FILE_BUDGET = 25_000
const MEMORY_BUDGET = 20_000

const lastLookAt = new Map<string, number>()

export function normSpace(text: string): string {
  return text.replace(/\s+/g, " ").trim()
}

/** True only when a quest has originating notes and every one of them is the owner's own (never a member's quest). */
export function isOwnerQuest(q: Pick<Quest, "notes" | "by">): boolean {
  if (q.by && q.by !== "owner" && get("user", q.by)?.role !== "owner") return false
  const noteIds = q.notes ?? []
  if (!noteIds.length) return false
  const notes: Message[] = []
  for (const id of noteIds) {
    const m = get("message", id)
    if (!m) return false
    notes.push(m)
  }
  return isOwnerTurn(notes)
}

/**
 * True only when the God may hold and check this question first:
 * about is "other", not secret, kind is "asked", quest is active (not paused/stopped/delivered/archived),
 * and every originating note is the owner's own.
 */
export function canSettle(
  q: Pick<Quest, "project" | "notes" | "by" | "state">,
  question: Pick<Question, "about" | "secret" | "kind" | "state"> & Partial<Pick<Question, "parts">>,
): boolean {
  if (q.state === "delivered" || q.state === "stopped" || q.state === "paused") return false
  if (get("project", q.project)?.archived) return false
  if (question.state !== "open") return false
  if (question.about !== "other") return false
  if (question.secret) return false
  if (question.kind !== "asked") return false
  if (isRisky(question)) return false
  return isOwnerQuest(q)
}

export function mayHoldQuestion(q: Quest, question: Question): number | false {
  return canSettle(q, question) ? settleTiming.holdMs : false
}

export function installSettleHold() {
  setMayHold(mayHoldQuestion)
}

installSettleHold()

/** Checks that `quote` (at least 12 chars with whitespace made equal) really stands in the named source. */
export function quoteInSource(
  from: SettleSource,
  quote: string,
  sources: {
    words?: readonly string[]
    folder?: FolderSnapshot
    memory?: readonly Pick<Memory, "text">[]
  },
): boolean {
  const qNorm = normSpace(quote)
  if (qNorm.length < MIN_QUOTE_CHARS) return false
  if (looksSecret(qNorm)) return false
  const needle = qNorm.toLowerCase()
  const has = (haystack: string | undefined) => {
    if (!haystack) return false
    return normSpace(haystack).toLowerCase().includes(needle)
  }
  if (from === "quest") {
    // Only what the owner wrote (words), never the goal, plan, or model results.
    return (sources.words ?? []).some(w => typeof w === "string" && has(w))
  }
  if (from === "folder") {
    const f = sources.folder
    if (!f || !f.on) return false
    if (has(f.general) || has(f.workspace)) return true
    return f.skills.some(s => has(`${s.name}: ${s.description}`) || has(s.description))
  }
  if (from === "memory") {
    return (sources.memory ?? []).some(m => typeof m?.text === "string" && has(m.text))
  }
  return false
}

const normTag = (raw: string) => raw.trim().replace(/^\[|\]$/g, "").trim().toLowerCase()

/**
 * Parses and verifies ONLY `raw.settled` against the target question and real owner sources.
 * Quests, steers, saves, memory, routines, tells, and all other fields are completely ignored.
 */
export function validateSettled(
  p: Pick<Project, "memory">,
  q: Pick<Quest, "n" | "words">,
  question: Pick<Question, "id" | "n"> & Partial<Pick<Question, "about" | "secret" | "kind" | "parts">>,
  raw: unknown,
  folder?: FolderSnapshot,
): SettledChoice | undefined {
  if (isRisky({
    about: question.about ?? "other",
    secret: question.secret,
    kind: question.kind ?? "asked",
    parts: question.parts,
  })) return undefined
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined
  const settled = (raw as { settled?: unknown }).settled
  if (!Array.isArray(settled) || settled.length === 0) return undefined

  const wantTag = questionTag(q, question).toLowerCase()
  const wantId = question.id.toLowerCase()

  for (const item of settled) {
    if (!item || typeof item !== "object" || Array.isArray(item)) continue
    const rec = item as Record<string, unknown>
    const rawQ = typeof rec.question === "string" ? normTag(rec.question) : ""
    if (rawQ !== wantTag && rawQ !== wantId) continue

    const rawText = typeof rec.text === "string" ? rec.text.trim().slice(0, 20_000) : ""
    if (!rawText || looksSecret(rawText) || inferRiskFromText(rawText)) return undefined

    const rawFrom = typeof rec.from === "string" ? rec.from.trim().toLowerCase() : ""
    if (rawFrom !== "quest" && rawFrom !== "folder" && rawFrom !== "memory") return undefined
    const from = rawFrom as SettleSource

    const rawQuote = typeof rec.quote === "string" ? normSpace(rec.quote) : ""
    if (inferRiskFromText(rawQuote)) return undefined
    if (!quoteInSource(from, rawQuote, { words: q.words, folder, memory: p.memory })) return undefined

    return { question: wantTag, text: rawText, from, quote: rawQuote }
  }
  return undefined
}

function rawClaimsFolder(q: Pick<Quest, "n">, question: Pick<Question, "id" | "n">, raw: unknown): boolean {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false
  const settled = (raw as { settled?: unknown }).settled
  if (!Array.isArray(settled)) return false
  const wantTag = questionTag(q, question).toLowerCase()
  const wantId = question.id.toLowerCase()
  return settled.some(item => {
    if (!item || typeof item !== "object" || Array.isArray(item)) return false
    const rec = item as Record<string, unknown>
    const rawQ = typeof rec.question === "string" ? normTag(rec.question) : ""
    const rawFrom = typeof rec.from === "string" ? rec.from.trim().toLowerCase() : ""
    return (rawQ === wantTag || rawQ === wantId) && rawFrom === "folder"
  })
}

const clipOne = (text: string, max: number): string => {
  const s = hide(text.slice(0, max * 2)).replace(/\s+/g, " ").trim()
  if (s.length <= max) return s
  return `${s.slice(0, Math.max(0, max - 1)).trimEnd()}…`
}

const sourcePhrase = (from: SettleSource): string =>
  from === "quest" ? "your words on the quest"
    : from === "folder" ? "the folder's instructions"
    : "memory"

export function settledWhy(from: SettleSource, quote: string): string {
  return `From ${sourcePhrase(from)}: "${clipOne(quote, 220)}"`
}

/** One-line report posted in the God's conversation when the God answers an agent question itself. */
export function settledLine(
  q: Pick<Quest, "n">,
  question: Pick<Question, "who" | "task">,
  answerText: string,
  from: SettleSource,
  quote: string,
): string {
  const who = whoLabel(question.who, question.task)
  const ans = clipOne(answerText, 160)
  const qt = clipOne(quote, 180)
  return `Quest ${q.n}: I answered ${who} with "${ans}" (from ${sourcePhrase(from)}: "${qt}").`
}

export function buildSettlePrompt(
  p: Pick<Project, "name" | "memory">,
  q: Pick<Quest, "n" | "title" | "words">,
  question: Pick<Question, "id" | "n" | "who" | "task" | "parts">,
  folder: FolderSnapshot,
): string {
  const qTag = questionTag(q, question)
  const who = whoLabel(question.who, question.task)
  const partsText = question.parts.map((part, i) => {
    const num = question.parts.length > 1 ? `${i + 1}. ` : ""
    const multi = part.multi && part.choices.length ? " (pick one or more)" : ""
    const lines = [`${num}${part.text}${multi}`]
    if (part.choices.length) lines.push(part.choices.map(c => `- ${c}`).join("\n"))
    return lines.join("\n")
  }).join("\n\n")

  const wordsList = (q.words ?? []).map(w => w.trim()).filter(Boolean)
  const wordsText = wordsList.length
    ? wordsList.map(w => `- ${w}`).join("\n").slice(-WORDS_BUDGET)
    : "(none)"

  const folderParts: string[] = []
  if (folder.on) {
    if (folder.general?.trim()) {
      folderParts.push(`[god/INSTRUCTIONS.md]\n${folder.general.trim().slice(0, FOLDER_FILE_BUDGET)}`)
    }
    if (folder.workspace?.trim() && folder.folder) {
      folderParts.push(`[god/${folder.folder}/INSTRUCTIONS.md]\n${folder.workspace.trim().slice(0, FOLDER_FILE_BUDGET)}`)
    }
    if (folder.skills.length) {
      const skillLines = folder.skills.map(s => `- ${s.name}: ${s.description.replace(/\s+/g, " ").trim()}`).join("\n")
      folderParts.push(`[Skills]\n${skillLines.slice(0, 10_000)}`)
    }
  }
  const folderText = folderParts.length ? folderParts.join("\n\n") : "(none)"

  const memList = (p.memory ?? []).map(m => m.text.trim()).filter(Boolean)
  const memText = memList.length
    ? memList.map(m => `- ${m}`).join("\n").slice(-MEMORY_BUDGET)
    : "(none)"

  return `You are the God of workspace "${p.name}". Never edit code, never use a question tool, and take no other action (no quests, steers, saves, memory, routines, or tells).
Check whether one of the three owner sources below already clearly settles this open question.
Only answer if you can copy an exact verbatim quote of at least ${MIN_QUOTE_CHARS} characters from the named source ("quest", "folder", or "memory") that settles it. If unsure or not clearly settled, return {"settled":[]}.

Open question [${qTag}] on Quest ${q.n} ("${q.title}") — ${who} asks:
${partsText}

Source "quest" (owner's own words on this quest):
${wordsText}

Source "folder" (instructions from the folder):
${folderText}

Source "memory":
${memText}

End with one \`\`\`json block, exact shape, nothing after:
{"settled":[{"question":"${qTag}","text":"","from":"quest|folder|memory","quote":""}]}`
}

/** True when this workspace currently has an owner note waiting or being read by the God, so owner notes always go first. */
export function hasPendingOwnerNote(p: Project): boolean {
  if (p.reading?.length) {
    for (const id of p.reading) {
      const m = get("message", id)
      if (m && isOwnerNote(m)) return true
    }
  }
  if (p.turns) {
    for (const turn of Object.values(p.turns)) {
      if ((turn.missed ?? 0) >= OWNER_MISSES) continue
      const notes = turn.notes.map(id => get("message", id)).filter((m): m is Message => !!m)
      if (notes.length && notes.some(isOwnerNote)) return true
    }
  }
  for (const m of all("message")) {
    if (m.project !== p.id || m.note !== "open") continue
    if ((m.missed ?? 0) >= OWNER_MISSES) continue
    if (isOwnerNote(m)) return true
  }
  return false
}

function patchQuestion(questId: string, questionId: string, fn: (q: SettleQuestion) => SettleQuestion): Quest | undefined {
  const cur = get("quest", questId)
  if (!cur?.questions?.length) return undefined
  let changed = false
  const next = (cur.questions as SettleQuestion[]).map(x => {
    if (x.id !== questionId) return x
    const updated = fn(x)
    if (updated !== x) changed = true
    return updated
  })
  return changed ? save("quest", { ...cur, questions: next }) : cur
}

/** Releases a held question to the owner immediately, posting its chat message and stopping any settle thread. */
export function releaseQuestion(questId: string, questionId: string, now = Date.now()) {
  const cur = get("quest", questId)
  if (!cur?.questions?.length) return
  const question = (cur.questions as SettleQuestion[]).find(x => x.id === questionId)
  if (!question) return
  const run = question.settleRun
  if (run) lastLookAt.delete(run.thread)

  if (cur.state === "delivered" || cur.state === "stopped") {
    if (run || question.hold !== undefined) {
      patchQuestion(cur.id, questionId, x => ({ ...x, hold: undefined, settleRun: undefined }))
    }
    if (question.state === "open") {
      closeQuestions(cur, cur.state === "delivered" ? "The quest is delivered." : "The quest was stopped.", x => x.id === questionId)
    }
    if (run) void t3.stop(run).catch(() => {})
    return
  }

  if (question.state !== "open") {
    if (run || question.hold !== undefined) {
      patchQuestion(cur.id, questionId, x => ({ ...x, hold: undefined, settleRun: undefined }))
    }
    if (run) void t3.stop(run).catch(() => {})
    return
  }

  const saved = patchQuestion(cur.id, questionId, x => ({ ...x, hold: undefined, settleRun: undefined })) ?? cur
  const updated = (saved.questions as SettleQuestion[] | undefined)?.find(x => x.id === questionId)
  if (updated && updated.state === "open" && saved.state !== "paused" && !get("project", saved.project)?.archived) {
    ensureQuestionMessage(saved, updated, now)
  }
  if (run) void t3.stop(run).catch(() => {})
}

/** Synchronously releases expired holds and cleans up settle runs on paused, stopped, delivered, or answered quests. */
export function expireHeldQuestions(q: Quest, now = Date.now()) {
  const qs = q.questions as SettleQuestion[] | undefined
  if (!qs?.length) return
  for (const question of qs) {
    if (question.hold === undefined && !question.settleRun) continue
    if (q.state === "delivered" || q.state === "stopped" || q.state === "paused" || question.state !== "open") {
      releaseQuestion(q.id, question.id, now)
      continue
    }
    if (question.hold !== undefined && now >= question.hold) {
      releaseQuestion(q.id, question.id, now)
      continue
    }
    if (!canSettle(q, question)) {
      releaseQuestion(q.id, question.id, now)
    }
  }
}

/** Stops any active settle threads on a quest and clears hold/settleRun without posting a new message. */
export function stopSettleRuns(q: Quest) {
  const qs = q.questions as SettleQuestion[] | undefined
  if (!qs?.length) return
  for (const question of qs) {
    if (!question.settleRun && question.hold === undefined) continue
    const run = question.settleRun
    if (run) lastLookAt.delete(run.thread)
    patchQuestion(q.id, question.id, x => ({ ...x, hold: undefined, settleRun: undefined }))
    if (run) void t3.stop(run).catch(() => {})
  }
}

function settleTitle(p: Pick<Project, "name">, q: Pick<Quest, "n">, question: Pick<Question, "n">): string {
  const name = p.name.replace(/\s+/g, " ").trim()
  return `[GOD][SETTLE] ${name} ${questionTag(q, question)}`.slice(0, 120).trim()
}

function settleBranch(q: Pick<Quest, "n">, question: Pick<Question, "id" | "n">): string {
  const tail = question.id.replace(/[^a-z0-9]/gi, "").slice(-6) || String(question.n)
  return `ichor/q${q.n}-settle-${question.n}-${tail}`
}

async function startSettle(projectId: string, questId: string, questionId: string) {
  const p = get("project", projectId)
  const q = get("quest", questId)
  const question = (q?.questions as SettleQuestion[] | undefined)?.find(x => x.id === questionId)
  const now = Date.now()
  if (!p || p.archived || !q || !question || question.state !== "open" || question.settleRun) return
  if (q.state === "paused" || q.state === "stopped" || q.state === "delivered") {
    releaseQuestion(q.id, question.id, now)
    return
  }
  if (question.hold === undefined || now >= question.hold || !canSettle(q, question)) {
    releaseQuestion(q.id, question.id, now)
    return
  }
  if (hasPendingOwnerNote(p)) return

  const chosen = pick(p, "god")
  if ("wait" in chosen) {
    releaseQuestion(q.id, question.id, Date.now())
    return
  }
  const s = place(p)
  if ("full" in s) {
    releaseQuestion(q.id, question.id, Date.now())
    return
  }

  const remaining = Math.max(0, question.hold - Date.now())
  const waitMs = Math.min(homeTiming.turnWaitMs, Math.max(150, Math.floor(remaining / 4)))
  const folder = await snapshotFor(p, waitMs).catch((): FolderSnapshot => ({ on: false, skills: [] }))

  const p2 = get("project", projectId)
  const q2 = get("quest", questId)
  const question2 = (q2?.questions as SettleQuestion[] | undefined)?.find(x => x.id === questionId)
  const now2 = Date.now()
  if (!p2 || p2.archived || !q2 || !question2 || question2.state !== "open" || question2.settleRun) return
  if (q2.state === "paused" || q2.state === "stopped" || q2.state === "delivered") {
    releaseQuestion(q2.id, question2.id, now2)
    return
  }
  if (question2.hold === undefined || now2 >= question2.hold || !canSettle(q2, question2)) {
    releaseQuestion(q2.id, question2.id, now2)
    return
  }
  if (hasPendingOwnerNote(p2)) return

  const message = buildSettlePrompt(p2, q2, question2, folder)
  let run: Run
  try {
    run = await t3.start(s, p2, {
      title: settleTitle(p2, q2, question2),
      model: chosen.model,
      base: `origin/${p2.branch}`,
      branch: settleBranch(q2, question2),
      message,
    })
  } catch (e) {
    const err = e instanceof Error ? e.message : String(e)
    if (/limit|quota/i.test(err)) spent(chosen.model, err)
    releaseQuestion(q2.id, question2.id, Date.now())
    return
  }

  const p3 = get("project", projectId)
  const q3 = get("quest", questId)
  const question3 = (q3?.questions as SettleQuestion[] | undefined)?.find(x => x.id === questionId)
  const now3 = Date.now()
  if (!p3 || p3.archived || !q3 || !question3 || question3.state !== "open" || q3.state === "paused" || q3.state === "stopped" || q3.state === "delivered") {
    if (q3 && question3) releaseQuestion(q3.id, question3.id, now3)
    void t3.stop(run).catch(() => {})
    return
  }
  if (question3.hold === undefined || now3 >= question3.hold || !canSettle(q3, question3)) {
    void t3.stop(run).catch(() => {})
    releaseQuestion(q3.id, question3.id, now3)
    return
  }
  patchQuestion(q3.id, question3.id, x => ({ ...x, settleRun: { ...run, link: "" } }))
}

async function pollSettle(projectId: string, questId: string, questionId: string, run: Run) {
  const p = get("project", projectId)
  const q = get("quest", questId)
  const question = (q?.questions as SettleQuestion[] | undefined)?.find(x => x.id === questionId)
  const now = Date.now()
  if (!p || p.archived || !q || !question || question.settleRun?.thread !== run.thread) return
  if (q.state === "paused" || q.state === "stopped" || q.state === "delivered" || question.state !== "open") {
    releaseQuestion(q.id, question.id, now)
    return
  }
  if (question.hold === undefined || now >= question.hold || !canSettle(q, question)) {
    releaseQuestion(q.id, question.id, now)
    return
  }

  const srv = get("server", run.server)
  if (!srv || !srv.on || (srv.load && !srv.load.online)) {
    releaseQuestion(q.id, question.id, now)
    return
  }

  const last = lastLookAt.get(run.thread) ?? 0
  if (now - last < settleTiming.pollMs) return
  lastLookAt.set(run.thread, now)

  let l: t3.Look
  try {
    l = await t3.look(run)
  } catch {
    releaseQuestion(q.id, question.id, Date.now())
    return
  }

  const curP = get("project", projectId)
  const curQ = get("quest", questId)
  const curQuestion = (curQ?.questions as SettleQuestion[] | undefined)?.find(x => x.id === questionId)
  const now2 = Date.now()
  if (!curP || curP.archived || !curQ || !curQuestion || curQuestion.settleRun?.thread !== run.thread) {
    lastLookAt.delete(run.thread)
    return
  }
  if (curQ.state === "paused" || curQ.state === "stopped" || curQ.state === "delivered" || curQuestion.state !== "open") {
    releaseQuestion(curQ.id, curQuestion.id, now2)
    return
  }
  if (curQuestion.hold === undefined || now2 >= curQuestion.hold || !canSettle(curQ, curQuestion)) {
    releaseQuestion(curQ.id, curQuestion.id, now2)
    return
  }

  if (l.state === "busy" || l.state === "unknown") return

  lastLookAt.delete(run.thread)
  if (limitHit(l)) {
    spent(run.model, `${l.why ?? ""} ${l.text}`)
    releaseQuestion(curQ.id, curQuestion.id, Date.now())
    return
  }
  if (l.state !== "done") {
    releaseQuestion(curQ.id, curQuestion.id, Date.now())
    return
  }

  const raw = t3.answer<unknown>(l.text)
  let folder: FolderSnapshot | undefined
  if (rawClaimsFolder(curQ, curQuestion, raw)) {
    const remaining = Math.max(0, curQuestion.hold - Date.now())
    const waitMs = Math.min(homeTiming.turnWaitMs, Math.max(150, Math.floor(remaining / 4)))
    folder = await snapshotFor(curP, waitMs).catch((): FolderSnapshot => ({ on: false, skills: [] }))
  }

  const finalP = get("project", projectId)
  const finalQ = get("quest", questId)
  const finalQuestion = (finalQ?.questions as SettleQuestion[] | undefined)?.find(x => x.id === questionId)
  const now3 = Date.now()
  if (!finalP || finalP.archived || !finalQ || !finalQuestion || finalQuestion.settleRun?.thread !== run.thread) {
    void t3.stop(run).catch(() => {})
    return
  }
  if (finalQ.state === "paused" || finalQ.state === "stopped" || finalQ.state === "delivered" || finalQuestion.state !== "open") {
    releaseQuestion(finalQ.id, finalQuestion.id, now3)
    return
  }
  if (finalQuestion.hold === undefined || now3 >= finalQuestion.hold || !canSettle(finalQ, finalQuestion)) {
    releaseQuestion(finalQ.id, finalQuestion.id, now3)
    return
  }

  const valid = validateSettled(finalP, finalQ, finalQuestion, raw, folder)
  if (!valid) {
    releaseQuestion(finalQ.id, finalQuestion.id, now3)
    return
  }

  patchQuestion(finalQ.id, finalQuestion.id, x => ({ ...x, settleRun: undefined }))
  const res = answerQuestion(finalQ.id, finalQuestion.id, valid.text, "god", settledWhy(valid.from, valid.quote))
  if (!res.ok) {
    releaseQuestion(finalQ.id, finalQuestion.id, Date.now())
    void t3.stop(run).catch(() => {})
    return
  }

  tellChat(
    `settled-${finalQuestion.id}`,
    finalQ.project,
    settledLine(finalQ, finalQuestion, valid.text, valid.from, valid.quote),
    { quest: finalQ.id },
  )
  void t3.stop(run).catch(() => {})
}

/** One engine step for held agent questions of a workspace: expires holds, polls running turns, and starts new ones when no owner note waits. */
export async function settleStep(project_: Project) {
  const p = get("project", project_.id)
  if (!p || p.archived) return
  const now = Date.now()
  const quests = all("quest").filter(q => q.project === p.id)

  for (const q of quests) expireHeldQuestions(q, now)

  const active: { questId: string; questionId: string; run: Run }[] = []
  for (const q of all("quest").filter(q => q.project === p.id)) {
    if (q.state === "delivered" || q.state === "stopped" || q.state === "paused") continue
    for (const question of (q.questions as SettleQuestion[] | undefined) ?? []) {
      if (question.state === "open" && question.settleRun) {
        active.push({ questId: q.id, questionId: question.id, run: question.settleRun })
      }
    }
  }
  for (const item of active) {
    await pollSettle(p.id, item.questId, item.questionId, item.run)
  }

  const curP = get("project", p.id)
  if (!curP || curP.archived || hasPendingOwnerNote(curP)) return

  let runningCount = 0
  const pending: { q: Quest; question: SettleQuestion }[] = []
  const now2 = Date.now()
  for (const q of all("quest").filter(q => q.project === curP.id)) {
    if (q.state === "delivered" || q.state === "stopped" || q.state === "paused") continue
    for (const question of (q.questions as SettleQuestion[] | undefined) ?? []) {
      if (question.state !== "open" || question.hold === undefined) continue
      if (now2 >= question.hold || !canSettle(q, question)) {
        releaseQuestion(q.id, question.id, now2)
        continue
      }
      if (question.settleRun) runningCount++
      else pending.push({ q, question })
    }
  }
  pending.sort((a, b) => a.question.at - b.question.at || a.question.id.localeCompare(b.question.id))
  for (const item of pending) {
    if (runningCount >= MAX_CONCURRENT_SETTLES) break
    const freshP = get("project", curP.id)
    if (!freshP || freshP.archived || hasPendingOwnerNote(freshP)) break
    await startSettle(freshP.id, item.q.id, item.question.id)
    runningCount++
  }
}
