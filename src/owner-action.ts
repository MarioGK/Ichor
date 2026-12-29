/**
 * Server-issued authenticated owner action receipts stored in server-only private-store tables
 * (`owner_receipts`, `owner_source_bindings` inside `private_kv`, never in `store.ts` docs).
 * Authority is established only at authenticated owner socket dispatch and bearer API
 * boundaries in src/main.ts (verified against auth.ts live sessions or bearer key).
 * Never trusts caller-supplied "owner" strings, Me-like objects, message.from, or copied IDs.
 */
import { AsyncLocalStorage } from "node:async_hooks"
import { createHash } from "node:crypto"
import { decisionTarget } from "./decision-target.ts"
import { unsentRepair } from "./engine/repair-questions.ts"
import { projectRole } from "./access.ts"
import { acceptanceHash, displayName, type AnswerSnapshot } from "./answer-attribution.ts"
import { bearer, isOwnerEmail, live, sessionAccount, type Me } from "./auth.ts"
import { currentQuestion, noteTarget, replyMatches, requestKey, uniqueQuestion } from "./question-target.ts"
import { privateTable } from "./private-store.ts"
import { hide } from "./secret.ts"
import { get, newId } from "./store.ts"
import type { AnswerAttribution, Message, Quest, Question } from "./types.ts"

export type OwnerActionKind = "project" | "answer" | "say" | "memory.add" | "memory.forget" | "home.save" | "home.takeBack"

export type OwnerTarget = {
  project?: string
  quest?: string
  question?: string
  text?: string
  replyTo?: string
  memoryId?: string
  paths?: string[]
  version?: string
}

type ActiveOwnerAction = {
  id: string
  via: "socket" | "api"
  actor: string
  action: OwnerActionKind
  project?: string
  quest?: string
  question?: string
  textHash?: string
  replyTo?: string
  memoryId?: string
  paths?: string[]
  version?: string
  /** Never persisted. Recheck the socket actor at receipt issuance. */
  session?: string
  scoped?: boolean
  consumed: boolean
  request?: string
}

type ReceiptRow = {
  id: string
  action: string
  actor: string
  project: string
  quest: string
  question: string
  target_id: string
  path: string
  revision: string
  value_hash: string
  meta: string
  revoked: number
  at: number
}

type BindingRow = {
  source: string
  source_id: string
  project: string
  revision: string
  content_hash: string
  action_id: string
  active: number
  at: number
}

const receipts = privateTable<ReceiptRow>("owner_receipts")
const sourceBindings = privateTable<BindingRow>("owner_source_bindings")

const bindingKey = (source: string, sourceId: string, project: string, revision: string): string =>
  JSON.stringify([source, sourceId, project, revision])

const isStr = (v: unknown): v is string => typeof v === "string"
const isFiniteNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v)

function isValidReceipt(r: ReceiptRow | undefined): r is ReceiptRow {
  return !!r && r.revoked === 0 && isFiniteNum(r.at)
    && isStr(r.id) && isStr(r.action) && isStr(r.actor) && isStr(r.project)
    && isStr(r.quest) && isStr(r.question) && isStr(r.target_id)
    && isStr(r.path) && isStr(r.revision) && isStr(r.value_hash) && isStr(r.meta)
}

function isValidBinding(b: BindingRow | undefined): b is BindingRow {
  return !!b && b.active === 1 && isFiniteNum(b.at)
    && isStr(b.source) && isStr(b.source_id) && isStr(b.project)
    && isStr(b.revision) && isStr(b.content_hash) && isStr(b.action_id)
}

function insertReceipt(row: Omit<ReceiptRow, "revoked">): void {
  if (receipts.has(row.id)) throw new Error(`Owner action receipt already exists: ${row.id}`)
  receipts.set(row.id, { ...row, revoked: 0 })
}

function receiptById(id: string): ReceiptRow | undefined {
  const r = receipts.get(id)
  return isValidReceipt(r) && r.id === id ? r : undefined
}

function latestReceipt(pred: (r: ReceiptRow) => boolean): ReceiptRow | undefined {
  let best: ReceiptRow | undefined
  for (const [k, r] of receipts.entries()) {
    if (isValidReceipt(r) && r.id === k && pred(r) && (!best || r.at > best.at)) best = r
  }
  return best
}

const noteReceipt = (noteId: string, projectId: string) =>
  latestReceipt(r => r.action === "say" && r.target_id === noteId && r.project === projectId)

// Revocation invalidates the answer without making its source note reusable.
const answerByNote = (noteId: string) =>
  receipts.all().find(r => r.action === "answer" && r.target_id === noteId)

function markReceiptRevoked(id: string): void {
  const r = receipts.get(id)
  if (!r || r.revoked === 1) return
  receipts.set(id, { ...r, revoked: 1 })
}

function upsertBinding(row: Omit<BindingRow, "active">): void {
  sourceBindings.set(bindingKey(row.source, row.source_id, row.project, row.revision), { ...row, active: 1 })
}

function deactivateBindings(pred: (b: BindingRow) => boolean): void {
  for (const [k, b] of sourceBindings.entries()) {
    if (b.active !== 0 && pred(b)) sourceBindings.set(k, { ...b, active: 0 })
  }
}

const deactivateSource = (source: string, sourceId: string, project: string) =>
  deactivateBindings(b => b.source === source && b.source_id === sourceId && b.project === project)

const deactivateByPath = (path: string) =>
  deactivateBindings(b => b.source === "folder" && b.source_id === path)

const deactivateByRevision = (revision: string) =>
  deactivateBindings(b => b.source === "folder" && b.revision === revision)

function lookupBinding(source: string, sourceId: string, project: string, revision: string): BindingRow | undefined {
  const b = sourceBindings.get(bindingKey(source, sourceId, project, revision))
  if (!isValidBinding(b)) return undefined
  if (b.source !== source || b.source_id !== sourceId || b.project !== project || b.revision !== revision) return undefined
  return b
}

function revokeReceiptsForSource(source: string, sourceId: string, project: string): void {
  for (const b of sourceBindings.all()) {
    if (b.source === source && b.source_id === sourceId && b.project === project) {
      markReceiptRevoked(b.action_id)
    }
  }
}

const als = new AsyncLocalStorage<ActiveOwnerAction>()

export const contentHash = (text: string): string =>
  createHash("sha256").update(text, "utf8").digest("hex")

const HEX_SHA = /^[0-9a-f]{7,64}$/i
const normChoice = (s: string) => s.trim().replace(/[.!?]+$/, "").replace(/\s+/g, " ").toLowerCase()

function normalizeReplyMessage(replyTo: string | undefined): string | undefined {
  return typeof replyTo === "string" && replyTo.trim() ? replyTo.trim() : undefined
}

export const normalizeSayText = (text: string): string =>
  hide(text).trim().slice(0, 20_000)

export const normalizeMemoryText = (text: string): string =>
  hide(text).replace(/[\x00-\x1f\x7f]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 300).trim()

function normalizeActionText(action: OwnerActionKind, text: string): string {
  if (action === "say") return normalizeSayText(text)
  if (action === "memory.add") return normalizeMemoryText(text)
  return text
}

/** Runs `fn` outside any active owner action receipt context. */
export function withoutOwnerAction<T>(fn: () => T): T {
  return als.exit(fn)
}

function makeAction(via: "socket" | "api", actor: string, action: OwnerActionKind, target: OwnerTarget): ActiveOwnerAction {
  const q = action === "answer" && target.quest ? get("quest", target.quest) : undefined
  const question = q && target.question ? uniqueQuestion(q, target.question) : undefined
  return {
    ...(q && question && { request: answerKey(q, question) }),
    id: `oa-${newId()}`,
    via,
    actor,
    action,
    ...(target.project && { project: target.project }),
    ...(target.quest && { quest: target.quest }),
    ...(target.question && { question: target.question }),
    ...(target.text !== undefined && { textHash: contentHash(normalizeActionText(action, target.text)) }),
    ...(target.replyTo && { replyTo: target.replyTo }),
    ...(target.memoryId && { memoryId: target.memoryId }),
    ...(target.paths && { paths: [...target.paths] }),
    ...(target.version && { version: target.version }),
    consumed: false,
  }
}

/**
 * Establishes owner authority for an authenticated WebSocket order after re-checking `auth.live(me.session)`.
 * A project Owner may only answer an open question in its stored project.
 */
export function runWithOwnerSocket<T>(
  me: Me | undefined,
  action: OwnerActionKind,
  target: OwnerTarget,
  fn: () => T,
): T {
  if (!me || typeof me.session !== "string" || !me.session) {
    throw new Error("Only an authenticated owner session can do this.")
  }
  const real = live(me.session)
  if (!real || real.owner !== me.owner || real.trying || me.trying || real.id !== me.id) {
    throw new Error("Only an authenticated owner session can do this.")
  }
  const ctx = makeAction("socket", real.id, action, target)
  if (action === "answer" || action === "say") ctx.session = me.session
  if (action === "answer") {
    ctx.scoped = !real.owner
    if (ctx.scoped && !currentAnswerActor(ctx)) throw new Error("This question is unavailable.")
  } else if (!real.owner) {
    throw new Error("Only an authenticated owner session can do this.")
  }
  return als.run(ctx, fn)
}

function currentAnswerActor(ctx: ActiveOwnerAction): boolean {
  if (ctx.via === "api") return true
  const actor = ctx.session && live(ctx.session)
  if (!actor || actor.trying || actor.id !== ctx.actor) return false
  if (!ctx.scoped) return actor.owner
  const q = ctx.quest && get("quest", ctx.quest)
  return !!q && !actor.owner && q.project === ctx.project && projectRole(actor, q.project) === "owner"
    && q.questions?.find(item => item.id === ctx.question)?.state === "open"
}

/**
 * Establishes owner authority for an authenticated bearer API request after verifying `auth.bearer(req)`.
 */
export function runWithOwnerApi<T>(
  req: Request,
  action: OwnerActionKind,
  target: OwnerTarget,
  fn: () => T,
): T {
  if (!req || !bearer(req)) {
    throw new Error("Only an authenticated owner API request can do this.")
  }
  return als.run(makeAction("api", "owner", action, target), fn)
}

/** True only when the message record itself belongs to an owner and carries no non-owner/system flags. */
function isRawOwnerNoteRecord(m: Message): boolean {
  if (m.from !== "you") return false
  if (m.wake || m.todo || m.habit || m.back) return false
  if (m.hops !== undefined && m.hops > 0) return false
  if (!m.by) return false
  if (get("project", m.by)) return false
  const u = get("user", m.by)
  if (u) return u.role === "owner"
  return m.by === "owner"
}

/** A member's own say order can attest text, never authorize an owner action. */
export function withMemberNote<T>(me: Me, project: string, text: string, replyTo: string | undefined, send: () => T): T {
  const actor = live(me.session)
  if (!actor || actor.trying || actor.owner || actor.id !== me.id || !projectRole(actor, project)) return withoutOwnerAction(send)
  const ctx = makeAction("socket", actor.id, "say", { project, text, replyTo })
  return als.run({ ...ctx, scoped: true, session: me.session }, send)
}

/**
 * Records a receipt for an owner chat note ONLY when executing inside an authenticated `say` action
 * whose workspace, submitted text hash, and reply target match.
 */
export function bindOwnerNote(noteId: string, projectId: string, text: string, replyTo?: string, replyQuest?: string, about?: string, chat?: string): string | undefined {
  const ctx = als.getStore()
  if (!ctx || ctx.action !== "say" || ctx.consumed) return undefined
  if (ctx.project !== projectId) return undefined
  if (ctx.textHash === undefined || ctx.textHash !== contentHash(text)) return undefined
  const ctxReply = normalizeReplyMessage(ctx.replyTo)
  const noteReply = normalizeReplyMessage(replyTo)
  if (ctxReply !== noteReply) return undefined
  ctx.consumed = true
  if (ctx.scoped) {
    const actor = ctx.session && live(ctx.session)
    if (!actor || actor.trying || actor.owner || actor.id !== ctx.actor || !projectRole(actor, projectId)) return
  }
  const target = contentHash(noteTarget(projectId, text, noteReply, replyQuest, about))
  const stage = decisionTarget(projectId, text, noteReply, replyQuest, about, chat)
  if (ctx.scoped && !stage) return
  const account = ctx.session && sessionAccount(ctx.session, ctx.actor)?.id
  const meta = JSON.stringify({ via: ctx.via, ...(stage && { stage: contentHash(stage) }), account, target, ...(noteReply && { replyTo: noteReply }), ...(replyQuest && { replyQuest }), ...(about && { about }) })
  const h = contentHash(text)
  insertReceipt({ id: ctx.id, action: ctx.scoped ? "member.say" : "say", actor: ctx.actor, project: projectId, quest: "", question: "", target_id: noteId, path: "", revision: h, value_hash: h, meta, at: Date.now() })
  return ctx.id
}

/**
 * True only when `noteId` exists in store, belongs to `projectId`, passes owner-note shape checks,
 * and has an unrevoked authenticated `say` receipt matching its exact current text.
 */
export function verifiedOwnerNote(noteId: string, projectId: string): boolean {
  if (!noteId || !projectId) return false
  const m = get("message", noteId)
  if (!m || m.project !== projectId || !isRawOwnerNoteRecord(m)) return false
  const r = noteReceipt(noteId, projectId)
  if (!r || r.revoked !== 0) return false
  if (r.value_hash !== contentHash(m.text)) return false
  const linked = (m as Message & { ownerAction?: string }).ownerAction
  if (linked !== undefined && linked !== r.id) return false
  return true
}

/** A historical global answer needs the authenticated author and original reply target. */
export function conversationOwner(m: Message): boolean {
  const r = m.ownerAction && receiptById(m.ownerAction)
  if (!r || r.action !== "say" || r.actor !== m.by || r.target_id !== m.id ||
      r.project !== m.project || r.value_hash !== contentHash(m.text)) return false
  try { return originalTarget(r, m) } catch { return false }
}

/** A destructive reply must still point to the original server-resolved target. */
export function deletionAuthor(m: Message): string | undefined {
  if (!verifiedOwnerNote(m.id, m.project) || answerByNote(m.id) || m.other) return
  const r = noteReceipt(m.id, m.project)
  if (!r || r.actor !== m.by || r.id !== m.ownerAction) return
  if (!originalTarget(r, m)) return
  return r.actor
}

/** The original author, text, resolved reply and pending quest must all still agree. */
export function decisionAuthor(m: Message) {
  const r = m.ownerAction && receiptById(m.ownerAction)
  if (!r || r.actor !== m.by || r.project !== m.project || r.target_id !== m.id || r.at > m.at
    || m.from !== "you" || m.wake || m.todo || m.habit || m.other || m.back || m.hops || get("project", r.actor)
    || r.value_hash !== contentHash(m.text) || !originalTarget(r, m) || answerByNote(m.id)) return
  const role = get("user", r.actor)?.role
  if (r.action === "member.say" ? role !== "guest" : r.action !== "say" || role !== "owner") return
  const stage = decisionTarget(m.project, m.text, m.re?.message, m.re?.quest, m.about, m.questChat)
  if (stage && JSON.parse(r.meta).stage === contentHash(stage)) return r.actor
}

/** Only global direct answers may also issue a quest deletion command. */
export function directAnswerActor(actionId: string, q: Quest, x: Question, text: string) {
  const r = receiptById(actionId)
  const ctx = als.getStore()
  return ctx?.id === actionId && ctx.consumed && r?.action === "answer" && !r.target_id
    && r.project === q.project && r.quest === q.id && r.question === x.id
    && r.revision === answerKey(q, x) && r.value_hash === contentHash(text) ? r.actor : undefined
}

/** Checks whether the note's exact stored text matches `answerText` (or retry-only canonical choice on unread/approval questions). */
function noteMatchesAnswer(m: Message, answerText: string, question?: Question): boolean {
  const trimmed = m.text.trim()
  if (!trimmed) return false
  if (trimmed === answerText) return true
  if (normChoice(trimmed) === normChoice(answerText)) {
    return answerText === "Try again"
      || answerText === "It is in the settings now"
      || answerText === "Go on without it"
  }
  if (answerText === "Try again" && question && (question.kind === "unread" || question.kind === "approval")) {
    return true
  }
  return false
}

/**
 * Returns the authenticated owner action receipt ID authorizing `(questId, questionId, text, noteId?)`,
 * or undefined when unauthorized, mismatched, revoked, or replayed for another target.
 */
export function ownerActionFor(
  questId: string,
  questionId: string,
  text: string,
  noteId?: string,
): string | undefined {
  return commitCanonicalOwnerAnswer(questId, questionId, text, text.trim(), noteId)
}

function originalTarget(r: ReceiptRow, m: Message, previousRevision?: number) {
  const meta = JSON.parse(r.meta)
  return meta.replyTo === m.re?.message && meta.replyQuest === m.re?.quest && meta.about === m.about
    && meta.target === contentHash(noteTarget(m.project, m.text, m.re?.message, m.re?.quest, m.about, previousRevision))
}

function answerKey(q: Quest, x: Question, revision = (x.answerRevision ?? 0) + 1) {
  return contentHash(JSON.stringify([requestKey(q, x), revision]))
}

/** Commit the canonical value once, for exactly the request seen at authentication. */
export function commitCanonicalOwnerAnswer(
  questId: string,
  questionId: string,
  rawText: string,
  effectiveText: string,
  noteId?: string,
): string | undefined {
  const q = get("quest", questId)
  const question = q && uniqueQuestion(q, questionId)
  if (!q || !question || !effectiveText || q.state === "stopped"
    || q.state === "delivered" || get("project", q.project)?.archived) return
  // A pending system repair hides the card before dispatch. An authenticated
  // owner may still finish answering that exact request until the worker moves on.
  if (question.state === "closed" && (!unsentRepair(question) || question.ended !== undefined ||
      question.kind !== "asked" || question.about !== "other" || question.secret ||
      question.ownerAction || question.answer !== undefined || question.by || question.repeat || question.correction)) return
  const revision = answerKey(q, question)
  const value_hash = contentHash(effectiveText)
  const target = { action: "answer", project: q.project, quest: questId, question: questionId, path: "", revision, value_hash }
  if (noteId !== undefined) {
    const m = get("message", noteId)
    const nr = noteReceipt(noteId, q.project)
    if (!m || !nr || m.at < (get("project", q.project)?.fresh?.at(-1)?.at ?? 0) || !verifiedOwnerNote(noteId, q.project) || m.ownerAction !== nr.id
      || (m.note && m.note !== "open") || m.at < question.at || !originalTarget(nr, m)
      || !replyMatches(m, q, question) || !noteMatchesAnswer(m, effectiveText, question)) return
    const used = answerByNote(noteId)
    if (used) {
      return isValidReceipt(used) && used.project === q.project && used.quest === questId && used.question === questionId
        && used.revision === revision && used.value_hash === value_hash ? used.id : undefined
    }
    const id = `oa-${newId()}`
    const meta = JSON.stringify({ via: "note", noteId, noteReceipt: nr.id })
    insertReceipt({ ...target, id, actor: nr.actor, target_id: noteId, meta, at: Date.now() })
    return id
  }
  const ctx = als.getStore()
  if (!ctx || ctx.action !== "answer" || !currentAnswerActor(ctx) || ctx.consumed || ctx.request !== revision) return
  if (ctx.project !== q.project || ctx.quest !== questId || ctx.question !== questionId) return
  if (ctx.textHash !== contentHash(rawText) && ctx.textHash !== contentHash(rawText.trim())) return
  ctx.consumed = true
  const meta = JSON.stringify({ via: ctx.via })
  insertReceipt({ ...target, action: ctx.scoped ? "project.answer" : "answer", id: ctx.id, actor: ctx.actor, target_id: "", meta, at: Date.now() })
  return ctx.id
}

/**
 * Re-reads quest, question, receipt, and (when note-backed) source note to confirm
 * that the stored owner answer is genuinely authenticated, unrevoked, and untampered.
 */
export function validOwnerAnswer(questId: string, questionId: string): boolean {
  const q = get("quest", questId)
  if (!q) return false
  const question = uniqueQuestion(q, questionId)
  if (!question || question.state !== "answered" || question.by !== "owner") return false
  if (!question.ownerAction || typeof question.answer !== "string") return false
  const r = receiptById(question.ownerAction)
  if (!r || r.revoked !== 0) return false
  if (r.action === "project.answer") {
    if (r.target_id || question.correction || question.repeat) return false
  } else if (r.action !== "answer" || (r.actor !== "owner" && get("user", r.actor)?.role !== "owner")) return false
  if (r.project !== q.project || r.quest !== questId || r.question !== questionId) return false
  const effective = question.correction ? question.correction.text : question.answer
  if (effective !== question.answer) return false
  if (r.value_hash !== contentHash(effective)) return false
  // Existing receipts used the value hash as revision. Keep those saved answers readable.
  if (r.revision !== r.value_hash && r.revision !== answerKey(q, question, question.answerRevision ?? 0)) return false
  if (r.target_id) {
    const m = get("message", r.target_id)
    const source = noteReceipt(r.target_id, q.project)
    if (!m || !source || !verifiedOwnerNote(m.id, q.project) || source.id !== JSON.parse(r.meta).noteReceipt
      || source.actor !== r.actor || !replyMatches(m, q, question)) return false
    if (r.revision !== r.value_hash && !originalTarget(source, m, (question.answerRevision ?? 0) - 1)) return false
  }
  if (question.correction && (question.correction.note !== (r.target_id || r.id)
    || question.correction.revision !== question.answerRevision)) return false
  return true
}

function answerMetadata(row: ReceiptRow) {
  try {
    const meta = JSON.parse(row.meta)
    if (meta && typeof meta === "object" && !Array.isArray(meta)) return meta
  } catch {
    return undefined
  }
}

/** Called only after the deletion path has declined the command, just before saving the question. */
export function acceptedAnswerActions(q: Quest, x: Question, id: string): string[] {
  const previous = Array.isArray(x.answerActions) ? [...x.answerActions] : []
  if (!previous.length && x.ownerAction) {
    // A pre-history receipt may verify the answer without proving a display name.
    // Keep its link, but never manufacture the missing snapshot.
    try {
      if (verifiedAnswerAttribution(q, x).length || validOwnerAnswer(q.id, x.id)) previous.push(x.ownerAction)
    } catch {
      // A malformed predecessor must not block a new correction.
    }
  }
  const r = receiptById(id)
  if (!r || previous.includes(id)) return previous
  const links = [...previous, id]
  const meta = answerMetadata(r)
  if (!meta) return links
  const ctx = als.getStore()
  let user
  if (meta.via === "socket" && ctx?.id === id && ctx.session) {
    user = sessionAccount(ctx.session, r.actor)
  } else if (meta.via === "note") {
    const source = receiptById(meta.noteReceipt)
    const note = get("message", r.target_id)
    const author = get("user", r.actor)
    const submitted = source && answerMetadata(source)
    if (submitted?.via === "socket" && submitted.account === r.actor && note?.by === r.actor
      && author?.role === "owner" && isOwnerEmail(author.email)) user = author
  }
  if (user && displayName(user.name)) {
    const snapshot: AnswerSnapshot = {
      account: user.id, name: user.name, role: r.action === "project.answer" ? "project" : "global",
      action: x.state === "answered" ? "corrected" : "answered", revision: (x.answerRevision ?? 0) + 1,
    }
    const accepted = acceptanceHash(r, snapshot, meta.noteReceipt ?? meta.via, previous.at(-1))
    receipts.set(id, { ...r, meta: JSON.stringify({ ...meta, ...snapshot, accepted }) })
  }
  return links
}

// Historical notes must still match their original authenticated source and target.
// Membership, profile names and session expiry today say nothing about that submission.
function historicalNote(r: ReceiptRow, sourceId: string, q: Quest, x: Question, revision: number) {
  const m = get("message", r.target_id)
  const source = receiptById(sourceId)
  if (!m || !source || m.id !== r.target_id || m.ownerAction !== source.id || m.by !== r.actor
    || m.from !== "you" || m.wake || m.todo || m.habit || m.back || m.hops || m.at < x.at
    || source.actor !== r.actor || source.action !== "say" || source.project !== q.project
    || source.target_id !== m.id || source.value_hash !== contentHash(m.text) || source.revision !== source.value_hash
    || !replyMatches(m, q, x) || !originalTarget(source, m, revision - 1)) return false
  const submitted = JSON.parse(source.meta)
  return submitted.via === "socket" && submitted.account === r.actor
    && (revision !== x.answerRevision || noteMatchesAnswer(m, x.answer!, x))
}

/** Read only accepted links. A receipt issued for a failed command is never a history entry. */
export function verifiedAnswerAttribution(q: Quest, x: Question, acceptedIndices?: number[]): AnswerAttribution[] {
  if (x.state !== "answered" || x.by !== "owner" || !x.ownerAction || !isStr(x.answer) || !x.answer
    || !Number.isSafeInteger(x.answerRevision) || !uniqueQuestion(q, x.id) || !currentQuestion(q, x)) return []
  const liveQuest = get("quest", q.id)
  const stored = liveQuest && uniqueQuestion(liveQuest, x.id)
  if (!stored || JSON.stringify(stored.answerActions) !== JSON.stringify(x.answerActions) || stored.by !== x.by
    || stored.correction?.note !== x.correction?.note) return []
  const ids = x.answerActions === undefined ? [x.ownerAction] : x.answerActions
  if (!Array.isArray(ids) || ids.some(id => !isStr(id) || !id) || ids.at(-1) !== x.ownerAction || new Set(ids).size !== ids.length) return []
  const result: AnswerAttribution[] = []
  let last = 0
  for (const [index, id] of ids.entries()) {
    const r = receiptById(id)
    if (!r || !r.actor || r.actor === "owner" || r.actor === "ichor-try" || r.path
      || r.project !== q.project || r.quest !== q.id || r.question !== x.id
      || !Number.isSafeInteger(r.at) || r.at <= 0 || !/^[a-f0-9]{64}$/.test(r.value_hash)) continue
    try {
      const meta = JSON.parse(r.meta)
      const { account, name, role, action, revision } = meta
      if (account !== r.actor || !displayName(name) || !Number.isSafeInteger(revision)
        || revision <= last || revision > x.answerRevision! || r.revision !== answerKey(q, x, revision)
        || (id === x.ownerAction) !== (revision === x.answerRevision)
        || (r.action !== "answer" && r.action !== "project.answer")
        || role !== (r.action === "project.answer" ? "project" : "global")
        || action !== (x.repeat ? "corrected" : "answered") || (x.repeat && role !== "global")
        || meta.accepted !== acceptanceHash(r, meta, meta.noteReceipt ?? meta.via, ids[index - 1])) continue
      if (r.target_id) {
        if (meta.via !== "note" || meta.noteId !== r.target_id || !isStr(meta.noteReceipt)
          || !historicalNote(r, meta.noteReceipt, q, x, revision)) continue
      } else if (meta.via !== "socket" || meta.noteReceipt !== undefined || meta.noteId !== undefined) continue
      if (id === x.ownerAction && (r.value_hash !== contentHash(x.answer)
        || (x.correction && (!x.repeat || x.correction.revision !== revision || x.correction.text !== x.answer
          || x.correction.note !== (r.target_id || id))))) continue
      last = revision
      acceptedIndices?.push(index)
      result.push({ name, role, action, at: r.at })
    } catch {
      // A damaged private row cannot identify a person.
    }
  }
  return result
}

/** Binds a newly added owner memory entry to its authenticated `memory.add` action receipt. */
export function bindOwnerMemory(projectId: string, memoryId: string, text: string): string | undefined {
  const ctx = als.getStore()
  if (!ctx || ctx.action !== "memory.add" || ctx.consumed) return undefined
  if (ctx.project && ctx.project !== projectId) return undefined
  if (ctx.textHash === undefined) return undefined
  const h = contentHash(text)
  if (ctx.textHash !== h) return undefined
  ctx.consumed = true
  const meta = JSON.stringify({ via: ctx.via })
  const now = Date.now()
  insertReceipt({ id: ctx.id, action: "memory.add", actor: ctx.actor, project: projectId, quest: "", question: "", target_id: memoryId, path: "", revision: h, value_hash: h, meta, at: now })
  deactivateSource("memory", memoryId, projectId)
  upsertBinding({ source: "memory", source_id: memoryId, project: projectId, revision: h, content_hash: h, action_id: ctx.id, at: now })
  return ctx.id
}

/** Revokes any owner receipt bindings when an owner removes a memory entry via `memory.forget`. */
export function revokeOwnerMemory(projectId: string, memoryId: string): boolean {
  const ctx = als.getStore()
  if (!ctx || ctx.action !== "memory.forget") return false
  if (ctx.project && ctx.project !== projectId) return false
  if (ctx.memoryId && ctx.memoryId !== memoryId) return false
  revokeReceiptsForSource("memory", memoryId, projectId)
  deactivateSource("memory", memoryId, projectId)
  return true
}

/**
 * Binds an authenticated owner `home.save` push to the confirmed file path, commit SHA, and resulting content hash.
 * When `removed` is true, revokes prior bindings for that path.
 */
export function bindOwnerFolderWrite(
  path: string,
  projectId: string,
  commit: string,
  content: string | undefined,
  removed: boolean,
): string | undefined {
  const ctx = als.getStore()
  if (!ctx || ctx.action !== "home.save") return undefined
  if (!commit || !HEX_SHA.test(commit)) return undefined
  if (ctx.paths && !ctx.paths.includes(path)) return undefined
  if (removed || content === undefined) {
    deactivateByPath(path)
    return undefined
  }
  const id = `oa-${newId()}`
  const h = contentHash(content)
  const meta = JSON.stringify({ via: ctx.via, commit, path })
  const now = Date.now()
  insertReceipt({ id, action: "home.save", actor: ctx.actor, project: projectId, quest: "", question: "", target_id: path, path, revision: commit, value_hash: h, meta, at: now })
  deactivateByPath(path)
  upsertBinding({ source: "folder", source_id: path, project: projectId, revision: commit, content_hash: h, action_id: id, at: now })
  return id
}

/** Revokes bindings tied to a commit or file removed/reverted by `home.takeBack`. */
export function revokeOwnerFolderTakeBack(version: string, affectedPaths: readonly string[]): boolean {
  const ctx = als.getStore()
  if (!ctx || ctx.action !== "home.takeBack") return false
  if (ctx.version && ctx.version !== version) return false
  deactivateByRevision(version)
  for (const path of affectedPaths) deactivateByPath(path)
  return true
}

/** Verified quest answer lookup for src/answer-evidence.ts using the same receipt store. */
export function verifiedQuestAnswer(
  questId: string,
  questionId: string,
): { actionId: string; answer: string; revision: string; at: number } | undefined {
  if (!validOwnerAnswer(questId, questionId)) return undefined
  const q = get("quest", questId)
  const question = q?.questions?.find(x => x.id === questionId)
  if (!q || !question || !question.ownerAction || typeof question.answer !== "string") return undefined
  const r = receiptById(question.ownerAction)
  // A scoped answer is deliverable once, never evidence for a future automatic answer.
  if (!r || r.revoked !== 0 || r.action !== "answer") return undefined
  return {
    actionId: r.id,
    answer: question.answer,
    revision: String(question.answerRevision ?? r.id),
    at: r.at,
  }
}

/** Verified memory entry lookup for src/answer-evidence.ts using the same receipt store. */
export function verifiedMemoryEntry(
  projectId: string,
  memoryId: string,
  text: string,
): { actionId: string; revision: string; at: number } | undefined {
  const p = get("project", projectId)
  const entry = p?.memory?.find(m => m.id === memoryId)
  if (!entry || entry.text !== text) return undefined
  const h = contentHash(text)
  const b = lookupBinding("memory", memoryId, projectId, h)
  if (!b || b.active !== 1 || b.content_hash !== h) return undefined
  const r = receiptById(b.action_id)
  if (!r || r.revoked !== 0 || r.action !== "memory.add" || r.project !== projectId || r.target_id !== memoryId || r.value_hash !== h) {
    return undefined
  }
  return { actionId: r.id, revision: b.revision, at: r.at }
}

/** Verified folder instruction lookup for src/answer-evidence.ts using the same receipt store. */
export function verifiedFolderFile(
  path: string,
  projectId: string,
  commit: string,
  text: string,
): { actionId: string; revision: string; at: number } | undefined {
  if (!path || !commit || !HEX_SHA.test(commit)) return undefined
  const h = contentHash(text)
  const b = lookupBinding("folder", path, projectId, commit)
  if (!b || b.active !== 1 || b.content_hash !== h) return undefined
  const r = receiptById(b.action_id)
  if (!r || r.revoked !== 0 || r.action !== "home.save" || r.path !== path || r.revision !== commit || r.value_hash !== h) {
    return undefined
  }
  return { actionId: r.id, revision: b.revision, at: r.at }
}

/** True if any binding (active or inactive) was ever recorded for this folder path. */
export function hasAnyFolderBinding(path: string): boolean {
  for (const b of sourceBindings.all()) {
    if (b.source === "folder" && b.source_id === path) return true
  }
  return false
}

/** Revokes a receipt by ID (used when an owner action is explicitly withdrawn). */
export function revokeReceipt(id: string): void {
  markReceiptRevoked(id)
}

/**
 * Returns the verified receipt source ID (`target_id`: `m.id` for chat notes, `""` for direct
 * socket/API answers) when `(questId, questionId)` holds a valid authenticated owner answer.
 */
export function ownerAnswerSourceId(questId: string, questionId: string): string | undefined {
  if (!validOwnerAnswer(questId, questionId)) return undefined
  const q = get("quest", questId)
  const question = q?.questions?.find(x => x.id === questionId) as Question | undefined
  if (!question?.ownerAction) return undefined
  const r = receiptById(question.ownerAction)
  return r && r.revoked === 0 ? r.target_id : undefined
}
