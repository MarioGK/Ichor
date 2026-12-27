/**
 * Server-issued authenticated owner action receipts stored in server-only private-store tables
 * (`owner_receipts`, `owner_source_bindings` inside `private_kv`, never in `store.ts` docs).
 * Authority is established only at authenticated owner socket dispatch and bearer API
 * boundaries in src/main.ts (verified against auth.ts live sessions or bearer key).
 * Never trusts caller-supplied "owner" strings, Me-like objects, message.from, or copied IDs.
 */
import { AsyncLocalStorage } from "node:async_hooks"
import { createHash } from "node:crypto"
import { projectRole } from "./access.ts"
import { bearer, live, type Me } from "./auth.ts"
import { privateTable } from "./private-store.ts"
import { hide } from "./secret.ts"
import { get, newId } from "./store.ts"
import type { Message, Question } from "./types.ts"

export type OwnerActionKind = "answer" | "say" | "memory.add" | "memory.forget" | "home.save" | "home.takeBack"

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
  issuedId?: string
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

const answerByNote = (noteId: string) =>
  latestReceipt(r => r.action === "answer" && r.target_id === noteId)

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
  return {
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
  if (action === "answer") {
    ctx.session = me.session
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

/**
 * Records a receipt for an owner chat note ONLY when executing inside an authenticated `say` action
 * whose workspace, submitted text hash, and reply target match.
 */
export function bindOwnerNote(noteId: string, projectId: string, text: string, replyTo?: string, replyQuest?: string, about?: string): string | undefined {
  const ctx = als.getStore()
  if (!ctx || ctx.action !== "say" || ctx.consumed) return undefined
  if (ctx.project && ctx.project !== projectId) return undefined
  if (ctx.textHash === undefined || ctx.textHash !== contentHash(text)) return undefined
  const ctxReply = normalizeReplyMessage(ctx.replyTo)
  const noteReply = normalizeReplyMessage(replyTo)
  if (ctxReply && noteReply && ctxReply !== noteReply) return undefined
  if (ctxReply && !noteReply) return undefined
  ctx.consumed = true
  ctx.issuedId = ctx.id
  const meta = JSON.stringify({ via: ctx.via, ...(noteReply && { replyTo: noteReply }), ...(replyQuest && { replyQuest }), ...(about && { about }) })
  const h = contentHash(text)
  insertReceipt({ id: ctx.id, action: "say", actor: ctx.actor, project: projectId, quest: "", question: "", target_id: noteId, path: "", revision: h, value_hash: h, meta, at: Date.now() })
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

/** A destructive reply must still point to the original server-resolved target. */
export function deletionAuthor(m: Message): string | undefined {
  if (!verifiedOwnerNote(m.id, m.project) || answerByNote(m.id) || m.other) return
  const r = noteReceipt(m.id, m.project)
  if (!r || r.actor !== m.by || r.id !== m.ownerAction) return
  const meta = JSON.parse(r.meta)
  if (meta.replyTo !== m.re?.message || meta.replyQuest !== m.re?.quest || meta.about !== m.about) return
  return r.actor
}

/** Only global direct answers may also issue a quest deletion command. */
export function directAnswerActor(actionId: string) {
  const r = receiptById(actionId)
  return r?.action === "answer" && !r.target_id ? r.actor : undefined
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
  const q = get("quest", questId)
  if (!q) return undefined
  const question = q.questions?.find(x => x.id === questionId)
  const trimmed = text.trim()
  if (!trimmed) return undefined
  const valHash = contentHash(trimmed)

  // Path 1: verified owner note (chat answer or settled-* correction).
  if (noteId !== undefined) {
    if (!verifiedOwnerNote(noteId, q.project)) return undefined
    const m = get("message", noteId)
    if (!m || !noteMatchesAnswer(m, trimmed, question)) return undefined
    const used = answerByNote(noteId)
    if (used) {
      if (used.quest === questId && used.question === questionId && used.value_hash === valHash) {
        return used.id
      }
      return undefined
    }
    const id = `oa-${newId()}`
    const nr = noteReceipt(noteId, q.project)
    if (!nr) return undefined
    const meta = JSON.stringify({ via: "note", noteId, noteReceipt: nr.id })
    insertReceipt({ id, action: "answer", actor: nr.actor, project: q.project, quest: questId, question: questionId, target_id: noteId, path: "", revision: valHash, value_hash: valHash, meta, at: Date.now() })
    return id
  }

  // Path 2: active authenticated owner socket/API `answer` action bound to exact quest, question, and value.
  const ctx = als.getStore()
  if (!ctx || ctx.action !== "answer" || !currentAnswerActor(ctx)) return undefined
  if (ctx.project && ctx.project !== q.project) return undefined
  if (ctx.quest !== questId || ctx.question !== questionId) return undefined
  if (ctx.textHash === undefined) return undefined
  const rawMatch = ctx.textHash === valHash || ctx.textHash === contentHash(text)
  if (!rawMatch) return undefined

  if (ctx.issuedId) {
    const existing = receiptById(ctx.issuedId)
    if (existing && existing.revoked === 0 && existing.quest === questId && existing.question === questionId && existing.value_hash === valHash) {
      return existing.id
    }
    return undefined
  }
  if (ctx.consumed) return undefined
  ctx.consumed = true
  ctx.issuedId = ctx.id
  const meta = JSON.stringify({ via: ctx.via })
  insertReceipt({ id: ctx.id, action: ctx.scoped ? "project.answer" : "answer", actor: ctx.actor, project: q.project, quest: questId, question: questionId, target_id: "", path: "", revision: valHash, value_hash: valHash, meta, at: Date.now() })
  return ctx.id
}

/**
 * Checks whether the active `answer` context matches the submitted raw text for `(questId, questionId)`
 * and commits a receipt bound to the canonicalized `effectiveText` (used for secret/unread fixed choices).
 */
export function commitCanonicalOwnerAnswer(
  questId: string,
  questionId: string,
  rawText: string,
  effectiveText: string,
  noteId?: string,
): string | undefined {
  const q = get("quest", questId)
  if (!q) return undefined
  const question = q.questions?.find(x => x.id === questionId)
  const effHash = contentHash(effectiveText)
  if (noteId !== undefined) {
    if (!verifiedOwnerNote(noteId, q.project)) return undefined
    const m = get("message", noteId)
    if (!m || !noteMatchesAnswer(m, effectiveText, question)) return undefined
    const used = answerByNote(noteId)
    if (used) {
      if (used.quest === questId && used.question === questionId && used.value_hash === effHash) return used.id
      return undefined
    }
    const id = `oa-${newId()}`
    const nr = noteReceipt(noteId, q.project)
    if (!nr) return undefined
    const meta = JSON.stringify({ via: "note", noteId, noteReceipt: nr.id })
    insertReceipt({ id, action: "answer", actor: nr.actor, project: q.project, quest: questId, question: questionId, target_id: noteId, path: "", revision: effHash, value_hash: effHash, meta, at: Date.now() })
    return id
  }
  const ctx = als.getStore()
  if (!ctx || ctx.action !== "answer" || !currentAnswerActor(ctx)) return undefined
  if (ctx.project && ctx.project !== q.project) return undefined
  if (ctx.quest !== questId || ctx.question !== questionId) return undefined
  if (ctx.textHash !== contentHash(rawText) && ctx.textHash !== contentHash(rawText.trim())) return undefined
  if (ctx.consumed && ctx.issuedId) {
    const existing = receiptById(ctx.issuedId)
    if (existing && existing.revoked === 0 && existing.quest === questId && existing.question === questionId && existing.value_hash === effHash) {
      return existing.id
    }
    return undefined
  }
  if (ctx.consumed) return undefined
  ctx.consumed = true
  ctx.issuedId = ctx.id
  const meta = JSON.stringify({ via: ctx.via })
  insertReceipt({ id: ctx.id, action: ctx.scoped ? "project.answer" : "answer", actor: ctx.actor, project: q.project, quest: questId, question: questionId, target_id: "", path: "", revision: effHash, value_hash: effHash, meta, at: Date.now() })
  return ctx.id
}

/**
 * Re-reads quest, question, receipt, and (when note-backed) source note to confirm
 * that the stored owner answer is genuinely authenticated, unrevoked, and untampered.
 */
export function validOwnerAnswer(questId: string, questionId: string): boolean {
  const q = get("quest", questId)
  if (!q) return false
  const question = q.questions?.find(x => x.id === questionId) as Question | undefined
  if (!question || question.state !== "answered" || question.by !== "owner") return false
  if (!question.ownerAction || typeof question.answer !== "string") return false
  const r = receiptById(question.ownerAction)
  if (!r || r.revoked !== 0) return false
  if (r.action === "project.answer") {
    if (r.target_id || question.correction || question.repeat) return false
  } else if (r.action !== "answer") return false
  if (r.project !== q.project || r.quest !== questId || r.question !== questionId) return false
  const effective = question.correction ? question.correction.text : question.answer
  if (effective !== question.answer) return false
  if (r.value_hash !== contentHash(effective)) return false
  if (r.target_id && !verifiedOwnerNote(r.target_id, q.project)) return false
  if (question.correction && r.target_id && question.correction.note !== r.target_id) return false
  return true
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
  ctx.issuedId = ctx.id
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
