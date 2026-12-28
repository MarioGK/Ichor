/**
 * Closed, positive safety rules and verifiable owner evidence lookup for automatic answer repeats.
 * Only one versioned, bounded, non-destructive decision is permitted: `report-layout-v1`.
 * Fails closed on missing authentication, wrong scope, near matches, changed choices/order,
 * extra parts/effects, conflicts, revocations, stale/pending/offline folder state, or ambiguity.
 * No fuzzy matching, risk keyword list, default-safe branch, or model call.
 */
import { secretQuestion } from "./ask-risk.ts"
import { peekInstructions } from "./home.ts"
import {
  verifiedFolderFile,
  verifiedMemoryEntry,
  verifiedQuestAnswer,
} from "./owner-action.ts"
import { uniqueQuestion } from "./question-target.ts"
import { get } from "./store.ts"
import type { Project, Quest, Question, QuestionPart, RepeatEvidence } from "./types.ts"

export const DECISION_ID = "report-layout-v1" as const
export const EVIDENCE_VERSION = 1 as const
export const REPORT_LAYOUT_QUESTION = "How should the progress report be laid out?"
export const REPORT_LAYOUT_CHOICES = ["List", "Table"] as const
export type ReportLayoutAnswer = (typeof REPORT_LAYOUT_CHOICES)[number]

export const RULE_PREFIX = "ichor:answer-rule v1"

const HEX_SHA = /^[0-9a-f]{7,64}$/i
const EXACT_RULE_RE = /^ichor:answer-rule v1 decision=report-layout-v1 scope=(global|project:[A-Za-z0-9_-]{1,120}|quest:[A-Za-z0-9_-]{1,120}) answer=(List|Table|ask)$/
const RULE_MARKER_RE = /\bichor:answer-rule\b|\breport-layout-v1\b/i

const ALLOWED_QUESTION_KEYS = new Set([
  "id", "n", "who", "task", "thread", "server", "at", "parts", "about", "kind",
  "secret", "state", "answer", "by", "why", "sent", "ended",
  "repeat", "ownerAction", "answerActions", "answerRevision", "correction", "repeatEligible",
  "atRunCount", "atTextHash", "sentHeard", "repeatDispatchRevision",
])
const ALLOWED_PART_KEYS = new Set(["text", "choices", "multi"])

/** Canonical room-safe reason text; never contains private source content, paths, hashes, or receipt IDs. */
export const repeatReason = (answer: ReportLayoutAnswer): string =>
  `You already chose ${answer} for progress reports.`

/** Formats the exact structured owner instruction accepted in memory or folder instructions. */
export function formatOwnerRule(x: {
  scope: string
  answer: ReportLayoutAnswer
  decision?: typeof DECISION_ID
}): string {
  const decision = x.decision ?? DECISION_ID
  if (decision !== DECISION_ID) throw new Error(`Unsupported decision: ${decision}`)
  if (!isValidScope(x.scope)) throw new Error(`Invalid scope: ${x.scope}`)
  if (x.answer !== "List" && x.answer !== "Table") throw new Error(`Invalid answer: ${x.answer}`)
  return `${RULE_PREFIX} decision=${decision} scope=${x.scope} answer=${x.answer}`
}

/** Formats an explicit revocation line for a scope. */
export function formatOwnerRevoke(scope: string): string {
  if (!isValidScope(scope)) throw new Error(`Invalid scope: ${scope}`)
  return `${RULE_PREFIX} decision=${DECISION_ID} scope=${scope} answer=ask`
}

export function isValidScope(scope: string): boolean {
  return scope === "global"
    || /^project:[A-Za-z0-9_-]{1,120}$/.test(scope)
    || /^quest:[A-Za-z0-9_-]{1,120}$/.test(scope)
}

export type ParsedOwnerRule = {
  decision: typeof DECISION_ID
  scope: string
  answer: ReportLayoutAnswer | "ask"
}

/** Strictly parses one exact owner rule line. Rejects extra text, fields, versions, or non-literal answers. */
export function parseOwnerRule(line: string): ParsedOwnerRule | undefined {
  const trimmed = line.trim()
  const m = EXACT_RULE_RE.exec(trimmed)
  if (!m) return undefined
  return {
    decision: DECISION_ID,
    scope: m[1]!,
    answer: m[2] as ReportLayoutAnswer | "ask",
  }
}

/** True only when the scope explicitly applies to `(projectId, questId)`. */
export function scopeApplies(scope: string, projectId: string, questId: string, allowGlobal: boolean): boolean {
  if (scope === "global") return allowGlobal
  if (scope === `project:${projectId}`) return true
  if (scope === `quest:${questId}`) return true
  return false
}

/** True only for a literal allowed answer (`"List"` or `"Table"`). */
export function isLiteralLayoutAnswer(answer: unknown): answer is ReportLayoutAnswer {
  return answer === "List" || answer === "Table"
}

/** True only when `parts` is the exact single-select `report-layout-v1` question with exact choice order. */
export function isExactReportLayoutParts(parts: readonly QuestionPart[] | undefined): boolean {
  if (!Array.isArray(parts) || parts.length !== 1) return false
  const p = parts[0]
  if (!p || typeof p !== "object" || Array.isArray(p)) return false
  for (const k of Object.keys(p)) {
    if (!ALLOWED_PART_KEYS.has(k)) return false
  }
  if (p.multi === true) return false
  if (p.text !== REPORT_LAYOUT_QUESTION) return false
  if (!Array.isArray(p.choices) || p.choices.length !== REPORT_LAYOUT_CHOICES.length) return false
  return p.choices[0] === REPORT_LAYOUT_CHOICES[0] && p.choices[1] === REPORT_LAYOUT_CHOICES[1]
}

/** True only when a question strictly matches the single bounded, non-destructive `report-layout-v1` decision. */
export function isBoundedDecision(q: Question | undefined): boolean {
  if (!q || typeof q !== "object" || Array.isArray(q)) return false
  for (const k of Object.keys(q)) {
    if (!ALLOWED_QUESTION_KEYS.has(k)) return false
  }
  if (q.kind !== "asked") return false
  if (q.about !== "other") return false
  if (q.secret === true) return false
  if (secretQuestion(q)) return false
  return isExactReportLayoutParts(q.parts)
}

/**
 * Checks whether a parsed raw ask JSON block is lossless and exact for `report-layout-v1`:
 * no duplicate choices, no extra keys/effects, no clipping, no secret flag, explicit single-select.
 */
export function isLosslessReportLayoutAsk(raw: unknown): boolean {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return false
  const rec = raw as Record<string, unknown>
  for (const k of Object.keys(rec)) {
    if (k !== "ask" && k !== "about") return false
  }
  if (rec.about !== "other") return false
  if (!Array.isArray(rec.ask) || rec.ask.length !== 1) return false
  const item = rec.ask[0]
  if (!item || typeof item !== "object" || Array.isArray(item)) return false
  const p = item as Record<string, unknown>
  for (const k of Object.keys(p)) {
    if (k !== "question" && k !== "choices" && k !== "multi") return false
  }
  if (p.multi !== undefined && p.multi !== false) return false
  if (p.question !== REPORT_LAYOUT_QUESTION) return false
  if (!Array.isArray(p.choices) || p.choices.length !== 2) return false
  return p.choices[0] === "List" && p.choices[1] === "Table"
}

/**
 * Server-owned delivery instruction strictly bounding the effect of an accepted automatic repeat
 * to presentation of an in-memory progress report.
 */
export function formatRepeatForAgent(evidence: RepeatEvidence): string {
  if (evidence.version !== EVIDENCE_VERSION || evidence.decision !== DECISION_ID || !isLiteralLayoutAnswer(evidence.answer)) {
    throw new Error("Invalid repeat evidence.")
  }
  return [
    REPORT_LAYOUT_QUESTION,
    `Answer: ${evidence.answer}`,
    `Scope: Lay out only the in-memory progress report as a ${evidence.answer.toLowerCase()}. Do not delete data, spend money, change keys or credentials, or go live.`,
  ].join("\n")
}

/** Exact equality across every field, part, choice order, and selection mode of RepeatEvidence. */
export function sameEvidence(a: RepeatEvidence, b: RepeatEvidence): boolean {
  if (!a || !b) return false
  if (a.version !== b.version) return false
  if (a.source !== b.source) return false
  if (a.sourceId !== b.sourceId) return false
  if (a.revision !== b.revision) return false
  if (a.project !== b.project) return false
  if (a.quest !== b.quest) return false
  if (a.scope !== b.scope) return false
  if (a.decision !== b.decision) return false
  if (a.answer !== b.answer) return false
  if (a.reason !== b.reason) return false
  if (a.parts.length !== b.parts.length) return false
  for (let i = 0; i < a.parts.length; i++) {
    const pa = a.parts[i]!
    const pb = b.parts[i]!
    if (pa.text !== pb.text) return false
    if (Boolean(pa.multi) !== Boolean(pb.multi)) return false
    if (pa.choices.length !== pb.choices.length) return false
    for (let j = 0; j < pa.choices.length; j++) {
      if (pa.choices[j] !== pb.choices[j]) return false
    }
  }
  return true
}

type Candidate = {
  source: "quest" | "folder" | "memory"
  sourceId: string
  revision: string
  scope: string
  answer: ReportLayoutAnswer
  rank: number // smaller wins when all candidates agree
}

/** Checks a text blob (memory entry or instruction file) for exact owner rules, conflicts, or revocations. */
function scanTextRules(x: {
  text: string
  source: "memory" | "folder"
  sourceId: string
  allowGlobal: boolean
  projectId: string
  questId: string
  verify: () => { revision: string } | undefined
}): { blocked: boolean; candidates: Candidate[] } {
  const candidates: Candidate[] = []
  let blocked = false
  const lines = x.text.split(/\r?\n/)
  let matchedAny = false

  for (const rawLine of lines) {
    const line = rawLine.trim()
    if (!line || !RULE_MARKER_RE.test(line)) continue
    matchedAny = true
    const parsed = parseOwnerRule(line)
    if (!parsed) {
      // Malformed, extra fields, wrong version, free-form text, or tampered rule line.
      blocked = true
      continue
    }
    if (parsed.scope === "global" && !x.allowGlobal) {
      blocked = true
      continue
    }
    if (!scopeApplies(parsed.scope, x.projectId, x.questId, x.allowGlobal)) continue
    if (parsed.answer === "ask") {
      // Explicit owner revocation for an applicable scope.
      blocked = true
      continue
    }
    const verified = x.verify()
    if (!verified) {
      blocked = true
      continue
    }
    const rank = parsed.scope.startsWith("quest:")
      ? (x.source === "folder" ? 1 : 3)
      : parsed.scope.startsWith("project:")
        ? (x.source === "folder" ? 2 : 4)
        : 5
    candidates.push({
      source: x.source,
      sourceId: x.sourceId,
      revision: verified.revision,
      scope: parsed.scope,
      answer: parsed.answer,
      rank,
    })
  }

  // If a memory entry mentions the marker without a valid line at all, fail closed.
  if (matchedAny && !candidates.length && blocked) return { blocked: true, candidates: [] }
  return { blocked, candidates }
}

/**
 * Evaluates all applicable authoritative sources for a candidate question draft.
 * Re-reads current project, quest, memory, and folder state on every call.
 * Returns RepeatEvidence only when unique, consistent, verified owner evidence exists.
 */
export function repeatEvidenceForDraft(quest: Quest, question: Question): RepeatEvidence | undefined {
  const q = get("quest", quest.id)
  if (!q || q.project !== quest.project || q.state === "delivered" || q.state === "stopped") return undefined
  const project: Project | undefined = get("project", q.project)
  if (!project || project.archived) return undefined
  if (question.state === "closed") return undefined
  if (!isBoundedDecision(question)) return undefined

  const candidates: Candidate[] = []
  let blocked = false

  // 1. Same-quest prior authenticated owner answers (never chain automatic answers).
  for (const prior of q.questions ?? []) {
    if (prior.id === question.id) continue
    if (prior.state !== "answered") continue
    if (!isExactReportLayoutParts(prior.parts)) continue
    if (prior.kind !== "asked" || prior.about !== "other" || prior.secret || secretQuestion(prior)) continue
    if (prior.repeat && !prior.correction) {
      // Automatic repeat never creates evidence for another repeat.
      continue
    }
    const v = verifiedQuestAnswer(q.id, prior.id)
    if (!v) {
      // Prior matching answer lacks verifiable owner authority -> ambiguous/unverified.
      blocked = true
      continue
    }
    if (!isLiteralLayoutAnswer(v.answer)) {
      blocked = true
      continue
    }
    candidates.push({
      source: "quest",
      sourceId: prior.id,
      revision: v.revision,
      scope: `quest:${q.id}`,
      answer: v.answer,
      rank: 0,
    })
  }

  // 2. Workspace memory entries backed by authenticated owner receipts for exact current ID and text.
  for (const entry of project.memory ?? []) {
    if (!entry || typeof entry.text !== "string") continue
    const res = scanTextRules({
      text: entry.text,
      source: "memory",
      sourceId: entry.id,
      allowGlobal: false,
      projectId: project.id,
      questId: q.id,
      verify: () => verifiedMemoryEntry(project.id, entry.id, entry.text),
    })
    if (res.blocked) blocked = true
    candidates.push(...res.candidates)
  }

  // 3. Folder instructions via src/home.ts: reject pending, offline, or unloaded state to guarantee freshness.
  const peek = peekInstructions(project)
  if (peek.state === "pending" || peek.state === "offline" || peek.state === "unloaded") {
    return undefined
  }
  if (peek.state === "ready" && peek.version) {
    if (!HEX_SHA.test(peek.version)) return undefined
    const wsPath = peek.folder ? `god/${peek.folder}/INSTRUCTIONS.md` : undefined
    const folderFiles: { path: string; text: string | undefined; allowGlobal: boolean; projectKey: string }[] = [
      { path: "god/INSTRUCTIONS.md", text: peek.general, allowGlobal: true, projectKey: "" },
    ]
    if (wsPath) {
      folderFiles.push({ path: wsPath, text: peek.workspace, allowGlobal: false, projectKey: project.id })
    }
    for (const file of folderFiles) {
      if (file.text === undefined) continue
      const res = scanTextRules({
        text: file.text,
        source: "folder",
        sourceId: file.path,
        allowGlobal: file.allowGlobal,
        projectId: project.id,
        questId: q.id,
        verify: () => verifiedFolderFile(file.path, file.projectKey, peek.version!, file.text!),
      })
      if (res.blocked) blocked = true
      candidates.push(...res.candidates)
    }
  }

  if (blocked || candidates.length === 0) return undefined

  // All applicable verified evidence must agree on the exact same literal answer.
  const firstAnswer = candidates[0]!.answer
  for (const c of candidates) {
    if (c.answer !== firstAnswer) return undefined
  }

  // Pick deterministically by specificity rank, then sourceId.
  candidates.sort((a, b) => a.rank - b.rank || a.sourceId.localeCompare(b.sourceId))
  const best = candidates[0]!

  return {
    version: EVIDENCE_VERSION,
    source: best.source,
    sourceId: best.sourceId,
    revision: best.revision,
    project: project.id,
    quest: q.id,
    scope: best.scope,
    decision: DECISION_ID,
    parts: [{ text: REPORT_LAYOUT_QUESTION, choices: [...REPORT_LAYOUT_CHOICES] }],
    answer: best.answer,
    reason: repeatReason(best.answer),
  }
}

/**
 * Returns verifiable RepeatEvidence for `(questId, questionId)` by re-reading live records,
 * or undefined whenever any requirement fails.
 */
export function repeatEvidence(questId: string, questionId: string): RepeatEvidence | undefined {
  const q = get("quest", questId)
  if (!q) return undefined
  const question = uniqueQuestion(q, questionId)
  if (!question) return undefined
  return repeatEvidenceForDraft(q, question)
}
