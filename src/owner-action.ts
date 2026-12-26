/**
 * Server-issued authenticated owner action receipts stored in a private SQLite DB (0600).
 * Authority is established only at authenticated owner socket dispatch and bearer API
 * boundaries in src/main.ts (verified against auth.ts live sessions or bearer key).
 * Never trusts caller-supplied "owner" strings, Me-like objects, message.from, or copied IDs.
 */
import { AsyncLocalStorage } from "node:async_hooks"
import { createHash } from "node:crypto"
import { chmodSync } from "node:fs"
import { Database } from "bun:sqlite"
import { bearer, live, type Me } from "./auth.ts"
import { hide } from "./secret.ts"
import { get, home as ichorHome, newId } from "./store.ts"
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

const dbPath = `${ichorHome}/owner-actions.db`
const db = new Database(dbPath, { create: true })
chmodSync(dbPath, 0o600)
db.run("PRAGMA journal_mode = WAL")
if (process.env.ICHOR_TEST) db.run("PRAGMA synchronous = OFF")
db.run(`CREATE TABLE IF NOT EXISTS receipts (
  id TEXT PRIMARY KEY,
  action TEXT NOT NULL,
  actor TEXT NOT NULL,
  project TEXT NOT NULL DEFAULT '',
  quest TEXT NOT NULL DEFAULT '',
  question TEXT NOT NULL DEFAULT '',
  target_id TEXT NOT NULL DEFAULT '',
  path TEXT NOT NULL DEFAULT '',
  revision TEXT NOT NULL DEFAULT '',
  value_hash TEXT NOT NULL,
  meta TEXT NOT NULL DEFAULT '',
  revoked INTEGER NOT NULL DEFAULT 0,
  at INTEGER NOT NULL
)`)
db.run(`CREATE INDEX IF NOT EXISTS idx_receipts_target ON receipts (action, target_id, project)`)
db.run(`CREATE INDEX IF NOT EXISTS idx_receipts_question ON receipts (action, quest, question)`)
db.run(`CREATE TABLE IF NOT EXISTS source_bindings (
  source TEXT NOT NULL,
  source_id TEXT NOT NULL,
  project TEXT NOT NULL DEFAULT '',
  revision TEXT NOT NULL,
  content_hash TEXT NOT NULL,
  action_id TEXT NOT NULL,
  active INTEGER NOT NULL DEFAULT 1,
  at INTEGER NOT NULL,
  PRIMARY KEY (source, source_id, project, revision)
)`)
db.run(`CREATE INDEX IF NOT EXISTS idx_bindings_lookup ON source_bindings (source, source_id, project, active)`)

const qInsertReceipt = db.query(
  `INSERT INTO receipts (id, action, actor, project, quest, question, target_id, path, revision, value_hash, meta, revoked, at)
   VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)`,
)
const qReceiptById = db.query<ReceiptRow, [string]>(`SELECT * FROM receipts WHERE id = ?`)
const qNoteReceipt = db.query<ReceiptRow, [string, string]>(
  `SELECT * FROM receipts WHERE action = 'say' AND target_id = ? AND project = ? AND revoked = 0 ORDER BY at DESC LIMIT 1`,
)
const qAnswerByNote = db.query<ReceiptRow, [string]>(
  `SELECT * FROM receipts WHERE action = 'answer' AND target_id = ? AND revoked = 0 ORDER BY at DESC LIMIT 1`,
)
const qRevokeReceipt = db.query(`UPDATE receipts SET revoked = 1 WHERE id = ?`)
const qInsertBinding = db.query(
  `INSERT INTO source_bindings (source, source_id, project, revision, content_hash, action_id, active, at)
   VALUES (?, ?, ?, ?, ?, ?, 1, ?)
   ON CONFLICT(source, source_id, project, revision) DO UPDATE SET
     content_hash = excluded.content_hash,
     action_id = excluded.action_id,
     active = 1,
     at = excluded.at`,
)
const qDeactivateSource = db.query(
  `UPDATE source_bindings SET active = 0 WHERE source = ? AND source_id = ? AND project = ?`,
)
const qDeactivateByPath = db.query(
  `UPDATE source_bindings SET active = 0 WHERE source = 'folder' AND source_id = ?`,
)
const qDeactivateByRevision = db.query(
  `UPDATE source_bindings SET active = 0 WHERE source = 'folder' AND revision = ?`,
)
const qBindingLookup = db.query<BindingRow, [string, string, string, string]>(
  `SELECT * FROM source_bindings WHERE source = ? AND source_id = ? AND project = ? AND revision = ? AND active = 1 LIMIT 1`,
)
const qAnyFolderBinding = db.query<{ n: number }, [string]>(
  `SELECT COUNT(*) AS n FROM source_bindings WHERE source = 'folder' AND source_id = ?`,
)
const qRevokeReceiptsForSource = db.query(
  `UPDATE receipts SET revoked = 1 WHERE id IN (
     SELECT action_id FROM source_bindings WHERE source = ? AND source_id = ? AND project = ?
   )`,
)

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
 * Rejects forged Me-like objects, expired sessions, guests, and read-only try sessions.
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
  if (!real || !real.owner || real.trying || real.id !== me.id) {
    throw new Error("Only an authenticated owner session can do this.")
  }
  return als.run(makeAction("socket", real.id, action, target), fn)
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
export function bindOwnerNote(noteId: string, projectId: string, text: string, replyTo?: string): string | undefined {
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
  const meta = JSON.stringify({ via: ctx.via, ...(noteReply && { replyTo: noteReply }) })
  qInsertReceipt.run(ctx.id, "say", ctx.actor, projectId, "", "", noteId, "", contentHash(text), contentHash(text), meta, Date.now())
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
  const r = qNoteReceipt.get(noteId, projectId)
  if (!r || r.revoked) return false
  if (r.value_hash !== contentHash(m.text)) return false
  const linked = (m as Message & { ownerAction?: string }).ownerAction
  if (linked !== undefined && linked !== r.id) return false
  return true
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
    const used = qAnswerByNote.get(noteId)
    if (used) {
      if (used.quest === questId && used.question === questionId && used.value_hash === valHash) {
        return used.id
      }
      return undefined
    }
    const id = `oa-${newId()}`
    const noteReceipt = qNoteReceipt.get(noteId, q.project)!
    const meta = JSON.stringify({ via: "note", noteId, noteReceipt: noteReceipt.id })
    qInsertReceipt.run(id, "answer", noteReceipt.actor, q.project, questId, questionId, noteId, "", valHash, valHash, meta, Date.now())
    return id
  }

  // Path 2: active authenticated owner socket/API `answer` action bound to exact quest, question, and value.
  const ctx = als.getStore()
  if (!ctx || ctx.action !== "answer") return undefined
  if (ctx.project && ctx.project !== q.project) return undefined
  if (ctx.quest !== questId || ctx.question !== questionId) return undefined
  if (ctx.textHash === undefined) return undefined
  const rawMatch = ctx.textHash === valHash || ctx.textHash === contentHash(text)
  if (!rawMatch) return undefined

  if (ctx.issuedId) {
    const existing = qReceiptById.get(ctx.issuedId)
    if (existing && !existing.revoked && existing.quest === questId && existing.question === questionId && existing.value_hash === valHash) {
      return existing.id
    }
    return undefined
  }
  if (ctx.consumed) return undefined
  ctx.consumed = true
  ctx.issuedId = ctx.id
  const meta = JSON.stringify({ via: ctx.via })
  qInsertReceipt.run(ctx.id, "answer", ctx.actor, q.project, questId, questionId, "", "", valHash, valHash, meta, Date.now())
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
    const used = qAnswerByNote.get(noteId)
    if (used) {
      if (used.quest === questId && used.question === questionId && used.value_hash === effHash) return used.id
      return undefined
    }
    const id = `oa-${newId()}`
    const noteReceipt = qNoteReceipt.get(noteId, q.project)!
    const meta = JSON.stringify({ via: "note", noteId, noteReceipt: noteReceipt.id })
    qInsertReceipt.run(id, "answer", noteReceipt.actor, q.project, questId, questionId, noteId, "", effHash, effHash, meta, Date.now())
    return id
  }
  const ctx = als.getStore()
  if (!ctx || ctx.action !== "answer") return undefined
  if (ctx.project && ctx.project !== q.project) return undefined
  if (ctx.quest !== questId || ctx.question !== questionId) return undefined
  if (ctx.textHash !== contentHash(rawText) && ctx.textHash !== contentHash(rawText.trim())) return undefined
  if (ctx.consumed && ctx.issuedId) {
    const existing = qReceiptById.get(ctx.issuedId)
    if (existing && !existing.revoked && existing.quest === questId && existing.question === questionId && existing.value_hash === effHash) {
      return existing.id
    }
    return undefined
  }
  if (ctx.consumed) return undefined
  ctx.consumed = true
  ctx.issuedId = ctx.id
  const meta = JSON.stringify({ via: ctx.via })
  qInsertReceipt.run(ctx.id, "answer", ctx.actor, q.project, questId, questionId, "", "", effHash, effHash, meta, Date.now())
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
  const r = qReceiptById.get(question.ownerAction)
  if (!r || r.revoked) return false
  if (r.action !== "answer" || r.project !== q.project || r.quest !== questId || r.question !== questionId) return false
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
  qInsertReceipt.run(ctx.id, "memory.add", ctx.actor, projectId, "", "", memoryId, "", h, h, meta, Date.now())
  qDeactivateSource.run("memory", memoryId, projectId)
  qInsertBinding.run("memory", memoryId, projectId, h, h, ctx.id, Date.now())
  return ctx.id
}

/** Revokes any owner receipt bindings when an owner removes a memory entry via `memory.forget`. */
export function revokeOwnerMemory(projectId: string, memoryId: string): boolean {
  const ctx = als.getStore()
  if (!ctx || ctx.action !== "memory.forget") return false
  if (ctx.project && ctx.project !== projectId) return false
  if (ctx.memoryId && ctx.memoryId !== memoryId) return false
  qRevokeReceiptsForSource.run("memory", memoryId, projectId)
  qDeactivateSource.run("memory", memoryId, projectId)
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
    qDeactivateByPath.run(path)
    return undefined
  }
  const id = `oa-${newId()}`
  const h = contentHash(content)
  const meta = JSON.stringify({ via: ctx.via, commit, path })
  qInsertReceipt.run(id, "home.save", ctx.actor, projectId, "", "", path, path, commit, h, meta, Date.now())
  qDeactivateByPath.run(path)
  qInsertBinding.run("folder", path, projectId, commit, h, id, Date.now())
  return id
}

/** Revokes bindings tied to a commit or file removed/reverted by `home.takeBack`. */
export function revokeOwnerFolderTakeBack(version: string, affectedPaths: readonly string[]): boolean {
  const ctx = als.getStore()
  if (!ctx || ctx.action !== "home.takeBack") return false
  if (ctx.version && ctx.version !== version) return false
  qDeactivateByRevision.run(version)
  for (const path of affectedPaths) qDeactivateByPath.run(path)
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
  const r = qReceiptById.get(question.ownerAction)
  if (!r || r.revoked) return undefined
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
  const b = qBindingLookup.get("memory", memoryId, projectId, h)
  if (!b || !b.active || b.content_hash !== h) return undefined
  const r = qReceiptById.get(b.action_id)
  if (!r || r.revoked || r.action !== "memory.add" || r.project !== projectId || r.target_id !== memoryId || r.value_hash !== h) {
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
  const b = qBindingLookup.get("folder", path, projectId, commit)
  if (!b || !b.active || b.content_hash !== h) return undefined
  const r = qReceiptById.get(b.action_id)
  if (!r || r.revoked || r.action !== "home.save" || r.path !== path || r.revision !== commit || r.value_hash !== h) {
    return undefined
  }
  return { actionId: r.id, revision: b.revision, at: r.at }
}

/** True if any binding (active or inactive) was ever recorded for this folder path. */
export function hasAnyFolderBinding(path: string): boolean {
  return (qAnyFolderBinding.get(path)?.n ?? 0) > 0
}

/** Revokes a receipt by ID (used when an owner action is explicitly withdrawn). */
export function revokeReceipt(id: string): void {
  qRevokeReceipt.run(id)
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
  const r = qReceiptById.get(question.ownerAction)
  return r && !r.revoked ? r.target_id : undefined
}
