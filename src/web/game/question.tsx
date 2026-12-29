/**
 * Self-contained agent question component (src/web/game/question.tsx).
 * Built on kit.tsx primitives; knows nothing of where it stands so it renders identically
 * in a God's conversation, a room, a quest card, a quest page, and a future Inbox page.
 */
import { memo, useEffect, useId, useMemo, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from "react"
import { editableRecommendation, protectedRecommendation, recommendedChoice, RECOMMENDATION_SUFFIX } from "../../question-recommendation.ts"
import { secretQuestion, SECRET_CHOICES, SECRET_NOTICE } from "../../ask-risk.ts"
import { canRejectQuest } from "../../reject-quest.ts"
import { looksSecret } from "../../secret.ts"
import { whoLabel } from "../../status.ts"
import type { AnswerSuggestion, Quest, Question, QuestionPart } from "../../types.ts"
import { activeAnswer } from "../answer-session.ts"
import { liveSnapshot, useMe, useProject, type State } from "../live.ts"
import { isOwner } from "../../rights.ts"
import { forgetSubmission, picksStore } from "../god-picks.ts"
import {
  bindQuestionScope, DRAFT_PREFIX, PARTS_PREFIX, PICKS_PREFIX, questionScope, scopedLocalKey, writeSessionDraft,
} from "../question-draft-scope.ts"
import { readerKey } from "../reply-draft.ts"
import { useAnswerEditor, useAnswerState, type AnswerState } from "./answer-editor.ts"
import { AnswerSuggestionControl, useSuggestionEdits, useSuggestionKey } from "./answer-suggestion.tsx"
import { Icon } from "../icons.tsx"
import { feel } from "../effects/feel.ts"
import { normalizeOptions, type QuestionOption } from "../../question-options.ts"
import { Button, Glyph, Plate, Tag } from "./kit.tsx"
import { QuestionContent } from "./question-content.tsx"
import { useQuestionActionsMode } from "./question-actions.ts"
import { QuestionOptions } from "./question-options.tsx"
import { RejectQuest } from "./reject-quest.tsx"
import { injectStyleOnce } from "../style-once.ts"
import { clock, day } from "../ui.tsx"
import questionCss from "./question.css" with { type: "text" }

injectStyleOnce("question", questionCss)

export { SECRET_CHOICES, SECRET_NOTICE }
const WARNING = "Never type keys or passwords here. Put them in Settings."
export const TRY_AGAIN = "Try again"

type OptionModel = {
  options: QuestionOption[]
  original: (label: string) => string
  display: (choice: string) => string
}

function buildOptionModel(part: QuestionPart): OptionModel {
  const byDisplay = new Map<string, string>()
  const byOriginal = new Map<string, string>()
  const canonical = new Set(part.choices)
  const options = normalizeOptions(part.options, part.choices).map(option => {
    const choice = option.label
    const stripped = choice.replace(RECOMMENDATION_SUFFIX, "").trim()
    const displayLabel = stripped && !byDisplay.has(stripped) && !canonical.has(stripped) ? stripped : choice
    byDisplay.set(displayLabel, choice)
    byOriginal.set(choice, displayLabel)
    return { ...option, label: displayLabel }
  })
  return {
    options,
    original: label => byDisplay.get(label) ?? label,
    display: choice => byOriginal.get(choice) ?? choice,
  }
}

function ChoiceLabel({ choice, recommended }: { choice: string; recommended: boolean }) {
  const label = choice.replace(RECOMMENDATION_SUFFIX, "") || choice
  return <>
    {recommended && <span className="gask-recommended">Recommended</span>}
    {label}
  </>
}

// Drafts and multi-part selections survive re-renders, reconnects, and view switches until answered or closed.
const draftStore = new Map<string, string>()
const partDraftStore = new Map<string, Record<number, string>>()

function localKeyFor(prefix: string, questionId: string): string {
  return prefix + (scopedLocalKey.get(questionId) ?? questionId)
}

function readOne(store: Storage | undefined, key: string): string | undefined {
  try {
    if (!store) return undefined
    const v = store.getItem(key)
    return v === null ? undefined : v
  } catch {
    return undefined
  }
}

function writeOne(store: Storage | undefined, key: string, val: string | undefined) {
  try {
    if (!store) return
    if (val === undefined || val === "") store.removeItem(key)
    else store.setItem(key, val)
  } catch {}
}

function safeLocalStorage(): Storage | undefined {
  try { return typeof localStorage === "undefined" ? undefined : localStorage } catch { return undefined }
}

function safeSessionStorage(): Storage | undefined {
  try { return typeof sessionStorage === "undefined" ? undefined : sessionStorage } catch { return undefined }
}

function splitKey(key: string): { prefix: string; id: string } {
  if (key.startsWith(DRAFT_PREFIX)) return { prefix: DRAFT_PREFIX, id: key.slice(DRAFT_PREFIX.length) }
  if (key.startsWith(PARTS_PREFIX)) return { prefix: PARTS_PREFIX, id: key.slice(PARTS_PREFIX.length) }
  if (key.startsWith(PICKS_PREFIX)) return { prefix: PICKS_PREFIX, id: key.slice(PICKS_PREFIX.length) }
  return { prefix: "", id: key }
}

function readStorage(key: string): string | undefined {
  const { prefix, id } = splitKey(key)
  const local = safeLocalStorage()
  const session = safeSessionStorage()
  if (prefix) {
    const lk = localKeyFor(prefix, id)
    // Prefer scoped localStorage so drafts survive tab eviction, falling back to sessionStorage.
    if (scopedLocalKey.has(id)) {
      const scoped = readOne(local, lk)
      if (scoped !== undefined) return scoped
      return readOne(session, key)
    }
    const fromSession = readOne(session, key)
    if (fromSession !== undefined) return fromSession
    return readOne(local, lk)
  }
  return readOne(local, key) ?? readOne(session, key)
}

function writeStorage(key: string, val: string | undefined) {
  const { prefix, id } = splitKey(key)
  const local = safeLocalStorage()
  const session = safeSessionStorage()
  if (prefix) {
    const lk = localKeyFor(prefix, id)
    // Only write unscoped keys when deleting, or when the caller explicitly owns a scoped key.
    if (scopedLocalKey.has(id) || val === undefined || val === "") {
      writeOne(local, lk, val)
    }
    writeSessionDraft(prefix, id, val)
    return
  }
  writeOne(local, key, val)
  writeOne(session, key, val)
}

function clearDraftTexts(questionId: string) {
  draftStore.delete(questionId)
  partDraftStore.delete(questionId)
  writeStorage(DRAFT_PREFIX + questionId, undefined)
  writeStorage(PARTS_PREFIX + questionId, undefined)
}

export function getQuestionDraft(questionId: string): string {
  const mem = draftStore.get(questionId)
  if (mem !== undefined) {
    if (looksSecret(mem)) {
      draftStore.delete(questionId)
      writeStorage(DRAFT_PREFIX + questionId, undefined)
      return ""
    }
    return mem
  }
  const kept = readStorage(DRAFT_PREFIX + questionId) ?? ""
  if (!kept) return ""
  if (looksSecret(kept)) {
    writeStorage(DRAFT_PREFIX + questionId, undefined)
    return ""
  }
  draftStore.set(questionId, kept)
  return kept
}

export function setQuestionDraft(questionId: string, text: string) {
  if (!text || looksSecret(text)) {
    draftStore.delete(questionId)
    writeStorage(DRAFT_PREFIX + questionId, undefined)
    return
  }
  draftStore.set(questionId, text)
  writeStorage(DRAFT_PREFIX + questionId, text)
}

function cleanPartDrafts(raw: object): { clean: Record<number, string>; dirty: boolean } {
  const clean: Record<number, string> = {}
  let dirty = false
  for (const [k, v] of Object.entries(raw)) {
    const idx = /^\d+$/.test(k) ? Number(k) : -1
    if (!Number.isInteger(idx) || idx < 0 || typeof v !== "string" || !v || looksSecret(v)) {
      dirty = true
      continue
    }
    clean[idx] = v
  }
  const combined = Object.values(clean).join("\n")
  if (combined && looksSecret(combined)) return { clean: {}, dirty: true }
  return { clean, dirty }
}

export function getQuestionPartDrafts(questionId: string): Record<number, string> {
  const mem = partDraftStore.get(questionId)
  if (mem) {
    const { clean, dirty } = cleanPartDrafts(mem)
    if (dirty) setQuestionPartDrafts(questionId, clean)
    return clean
  }
  const raw = readStorage(PARTS_PREFIX + questionId)
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as unknown
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        const { clean, dirty } = cleanPartDrafts(parsed)
        if (Object.keys(clean).length > 0) {
          partDraftStore.set(questionId, clean)
          if (dirty) writeStorage(PARTS_PREFIX + questionId, JSON.stringify(clean))
          return clean
        }
      }
      writeStorage(PARTS_PREFIX + questionId, undefined)
    } catch {
      writeStorage(PARTS_PREFIX + questionId, undefined)
    }
  }
  return {}
}

export function setQuestionPartDrafts(questionId: string, next: Record<number, string>) {
  const { clean } = cleanPartDrafts(next)
  if (Object.keys(clean).length > 0) {
    partDraftStore.set(questionId, clean)
    writeStorage(PARTS_PREFIX + questionId, JSON.stringify(clean))
  } else {
    partDraftStore.delete(questionId)
    writeStorage(PARTS_PREFIX + questionId, undefined)
  }
}

// A disappearing Inbox entry or a second, read-only card is not an acknowledgement.
const recovering = new Set<string>()
export function clearQuestionDraft(questionId: string) {
  if (activeAnswer()?.key === questionId || recovering.has(questionId)) return
  discardDraft(questionId)
}

function discardDraft(questionId: string) {
  recovering.delete(questionId)
  draftStore.delete(questionId)
  forgetSubmission(questionId)
  picksStore.delete(questionId)
  partDraftStore.delete(questionId)
  writeStorage(DRAFT_PREFIX + questionId, undefined)
  writeStorage(PICKS_PREFIX + questionId, undefined)
  writeStorage(PARTS_PREFIX + questionId, undefined)
}

export function getStoredPicks(questionId: string): Record<number, string[]> {
  const mem = picksStore.get(questionId)
  if (mem) return mem
  const raw = readStorage(PICKS_PREFIX + questionId)
  if (raw) {
    try {
      const parsed = JSON.parse(raw) as Record<number, string[]>
      if (parsed && typeof parsed === "object") {
        picksStore.set(questionId, parsed)
        return parsed
      }
    } catch {}
  }
  return {}
}

export function setStoredPicks(questionId: string, next: Record<number, string[]>) {
  forgetSubmission(questionId)
  const hasAny = Object.values(next).some(arr => arr.length > 0)
  if (hasAny) {
    picksStore.set(questionId, next)
    writeStorage(PICKS_PREFIX + questionId, JSON.stringify(next))
  } else {
    picksStore.delete(questionId)
    writeStorage(PICKS_PREFIX + questionId, undefined)
  }
}

// A revision can keep the question id while replacing options or changing a multi-select to one choice.
function visiblePicks(saved: Record<number, string[]>, parts: readonly QuestionPart[]) {
  const next: Record<number, string[]> = {}
  let changed = false
  for (const [key, values] of Object.entries(saved)) {
    const index = Number(key)
    const part = parts[index]
    if (!part || String(index) !== key || !Array.isArray(values)) {
      changed = true
      continue
    }
    const valid = [...new Set(values.filter(value => typeof value === "string" && part.choices.includes(value)))]
    if (valid.length > 1 && !part.multi) valid.length = 0
    if (valid.length !== values.length) changed = true
    if (valid.length) next[index] = valid
  }
  return changed ? next : saved
}

/** Formats multi-part answers as numbered lines (`1. ...`, newline, `2. ...`) so formatAnswerForAgent pairs each part. */
export function formatMultiAnswer(
  parts: readonly Question["parts"][number][],
  picks: Readonly<Record<number, readonly string[]>>,
  partTexts: Readonly<Record<number, string>> = {},
): string {
  return parts
    .map((part, i) => {
      const value = part.choices.length > 0
        ? (picks[i] ?? []).join(", ").trim()
        : (partTexts[i] ?? "").trim()
      return `${i + 1}. ${value}`
    })
    .join("\n")
}

function safeInternalHref(href?: string): string | undefined {
  if (!href) return undefined
  return href.startsWith("#") || /^\/(?![\/\\])/.test(href) && !/[\t\r\n]/.test(href) ? href : undefined
}

function formatAttributionTime(at: number): { iso?: string; label: string } {
  const date = new Date(at)
  if (!Number.isFinite(date.getTime())) return { label: "" }
  return {
    iso: date.toISOString(),
    label: `${day(at)}, ${clock(at)}`,
  }
}

export type QuestionAnswerAttribution = {
  name: string
  role: "global" | "project"
  action: "answered" | "corrected"
  at: number
}

export type QuestionCardProps = {
  question: Pick<Question, "id" | "state" | "kind" | "parts" | "about" | "secret" |
    "answer" | "ended" | "by" | "why" | "task">
    & Partial<Pick<Question, "who" | "at" | "thread" | "server" | "n">>
    & { answerAttribution?: QuestionAnswerAttribution[] }
  asker?: string
  since?: string
  body?: ReactNode
  project?: string
  queued?: boolean
  godState?: (live: State) => AnswerState
  quest?: Pick<Quest, "id" | "n" | "title" | "project"> & Partial<Pick<Quest, "state" | "may" | "pushed">>
  /** Workspace name when shown in a room or inbox. */
  projectName?: string
  /** Internal Ichor link to the quest page (omitted for guests). */
  questHref?: string
  /** True for the owner, false for a guest (read-only). */
  owner?: boolean
  /** True when the live socket is open. Offline drafts remain editable. */
  connected?: boolean
  /** True when the workspace is archived. */
  archived?: boolean
  /** Latest error text from the server, used to unlock pending buttons on refusal. */
  error?: string
  /** Tighter spacing inside a quest card or conversation bubble. */
  compact?: boolean
  /** Sends an answer for this question. Returns true if sent, false if offline or a reason for refusal. */
  onAnswer: (questionId: string, text: string, source?: { kind: "written" } | { kind: "picks"; draft: string }) => boolean | string
  /** Optional custom handler for Try again on unread/approval prompts; defaults to onAnswer(id, "Try again"). */
  onTryAgain?: () => boolean
}

export const QuestionCard = memo(function QuestionCard(props: QuestionCardProps) {
  const me = useMe()
  const project = useProject(props.quest?.project ?? props.project)
  if (me?.role === "guest" && props.owner !== false) return null
  if (props.quest && me?.role === "member" && (!project?.projectOwner || !props.quest.may)) return null
  const draftId = scopedQuestionDraftKey(props.question.id, me?.id, props.quest?.project ?? props.project, props.quest?.id)
  return <AnswerCard key={draftId} {...props} draftId={draftId} person={me?.id} />
})

// Keep the same editor mounted when the last character of a restored draft is erased.
const scopedOwnerDrafts = new Set<string>()
export function questionDraftKey(id: string, person?: string) {
  if (person === "owner") {
    const scoped = JSON.stringify([person, id])
    if (scopedOwnerDrafts.has(scoped)) return scoped
    if ([DRAFT_PREFIX, PICKS_PREFIX, PARTS_PREFIX].some(prefix => readStorage(prefix + scoped) !== undefined)) {
      scopedOwnerDrafts.add(scoped)
      return scoped
    }
  }
  return person ? readerKey(id, person) : id
}

export function scopedQuestionDraftKey(id: string, person?: string, project?: string, quest?: string) {
  const key = questionDraftKey(id, person)
  return person && project ? bindQuestionScope(key, questionScope(person, project, quest, id)) : key
}

const AnswerCard = memo(function AnswerCard(props: QuestionCardProps & { draftId: string; person?: string }) {
  const { draftId, person } = props
  const editor = useAnswerEditor(draftId, props)
  const {
    question,
    quest,
    asker,
    since,
    body,
    project = quest?.project,
    godState,
    projectName,
    questHref,
    owner = true,
    archived = false,
    compact = false,
    onAnswer,
    onTryAgain,
  } = editor.original
  const { queued, error } = props
  const pendingTagRef = useRef<string | null>(null)
  const submitted = useRef<string | undefined>(undefined)
  const revised = useRef(false)
  function inspect(live: State): AnswerState {
    if (live.state !== "open") return "offline"
    if (godState) {
      const result = godState(live)
      return result === "sent" && revised.current ? "stale" : result
    }
    const q = live.quest.find(q => q.id === quest?.id)
    const current = q?.questions?.find(item => item.id === question.id)
    if (live.me?.id !== person || !q || q.project !== project || !current ||
      !live.project.some(p => p.id === project && !p.archived && (isOwner(live.me) || (live.me?.role === "member" && p.projectOwner))) ||
      current.at !== question.at || current.thread !== question.thread || current.n !== question.n ||
      current.server !== question.server || current.who !== question.who || current.task !== question.task ||
      current.kind !== question.kind || current.about !== question.about || current.secret !== question.secret ||
      JSON.stringify(current.parts) !== JSON.stringify(question.parts)) return "stale"
    if (current.state === "answered" && submitted.current && current.by === "owner" && current.answer === submitted.current) {
      return revised.current ? "stale" : "sent"
    }
    return current.state === "open" && q.state !== "paused" && q.state !== "delivered" && q.state !== "stopped" ? "open" : "stale"
  }
  const status = useAnswerState(editor.active, props.connected ?? true, inspect)
  const connected = status !== "offline"
  const stale = status === "stale"
  useEffect(() => {
    if (stale) recovering.add(draftId)
    if (status === "sent") {
      // A multi-select reply and a written alternative are independent drafts.
      if (godState && question.parts[0]?.multi) {
        if (pendingTagRef.current === "__free__" && getQuestionDraft(draftId).trim() === submitted.current) {
          setQuestionDraft(draftId, "")
        }
      } else discardDraft(draftId)
      editor.finish()
    }
  }, [status, draftId])
  const inputId = useId()
  const isSecret = secretQuestion(question)
  const [busyTag, setBusyTag] = useState<string | null>(null)
  const [localError, setLocalError] = useState(error ?? "")
  const [draft, setDraft] = useState(() => (!isSecret && question.state === "open" ? getQuestionDraft(draftId) : ""))
  const [savedPicks, setPicks] = useState<Record<number, string[]>>(() => (!isSecret && question.state === "open" ? getStoredPicks(draftId) : {}))
  const picks = useMemo(() => visiblePicks(savedPicks, question.parts), [savedPicks, question.parts])
  useEffect(() => {
    if (picks === savedPicks || isSecret || question.state !== "open") return
    setPicks(picks)
    setStoredPicks(draftId, picks)
  }, [picks, savedPicks, draftId, isSecret, question.state])
  const [partTexts, setPartTexts] = useState<Record<number, string>>(() => (!isSecret && question.state === "open" ? getQuestionPartDrafts(draftId) : {}))
  const draftRef = useRef(draft)
  draftRef.current = draft
  const partTextsRef = useRef(partTexts)
  partTextsRef.current = partTexts

  // Unlock buttons whenever the quest changes (state/answer/ended), connection changes, or a server error arrives.
  useEffect(() => {
    // Sending a retry clears the previous error. That is not a reply to the retry.
    if (submitted.current && (godState || editor.active) && !error && connected) return
    const pendingTag = pendingTagRef.current
    pendingTagRef.current = null
    setBusyTag(null)
    if (error) {
      submitted.current = undefined
      setLocalError(error)
      if (error.includes(SECRET_NOTICE)) {
        if (pendingTag === "__free__" || looksSecret(draftRef.current)) {
          setQuestionDraft(draftId, "")
          setDraft("")
        }
        if (pendingTag === "__picks__" || Object.values(partTextsRef.current).some(looksSecret)) {
          setQuestionPartDrafts(draftId, {})
          setPartTexts({})
        }
        if (pendingTag && pendingTag !== "__free__" && pendingTag !== "__picks__") {
          clearDraftTexts(draftId)
          setDraft("")
          setPartTexts({})
        }
      }
    }
  }, [question.id, question.state, question.answer, question.ended, connected, error, queued])

  // Clear local drafts once the question is no longer open, or sync when switching question id.
  useEffect(() => {
    if (isSecret || question.state !== "open") {
      clearQuestionDraft(draftId)
      setDraft("")
      setPicks({})
      setPartTexts({})
      setLocalError("")
    } else {
      setDraft(getQuestionDraft(draftId))
      setPicks(getStoredPicks(draftId))
      setPartTexts(getQuestionPartDrafts(draftId))
    }
  }, [question.id, question.state, isSecret])

  const isOpen = question.state === "open"
  const isAnswered = question.state === "answered"
  const isClosed = question.state === "closed"
  const attribution = question.by === "god"
    ? []
    : (question.answerAttribution ?? []).filter(entry =>
        Boolean(entry && entry.name.trim() && (entry.role === "global" || entry.role === "project") && (entry.action === "answered" || entry.action === "corrected"))
      )
  const isFallbackKind = !isSecret && (question.kind === "unread" || question.kind === "approval")
  const who = question.who ? whoLabel(question.who, question.task) : "The God"
  const parts: readonly QuestionPart[] = question.parts.length > 0
    ? question.parts
    : [{
        text: question.kind === "approval"
          ? `${who} waits for a permission that Ichor cannot give. You can try again.`
          : question.kind === "unread"
            ? `${who} waits for an answer that Ichor cannot read. You can try again.`
            : `${who} asks for your answer.`,
        choices: isFallbackKind ? [TRY_AGAIN] : [],
      }]
  const multiPart = !isFallbackKind && !isSecret && parts.length > 1
  const singlePart = parts[0]!
  const isOrdinary = question.kind === "asked" && !isSecret
    && (question.about === "other" || question.about === "unknown")
  const canRecommend = useMemo(() => isOrdinary && question.parts.some(part => part.suggestion || recommendedChoice(part))
    && !question.parts.some(protectedRecommendation), [question, isOrdinary])
  const recommended = canRecommend ? recommendedChoice(singlePart) : undefined
  const hasAnyChoices = parts.some(p => p.choices.length > 0)
  const headingWho = asker ?? (isFallbackKind
    ? who
    : isOpen
      ? `${who} asks`
      : `${who} asked`)

  const safeHref = owner ? safeInternalHref(questHref) : undefined
  const globalOwner = isOwner(useMe()) && !quest?.may
  const settingsHref = owner && globalOwner && project ? safeInternalHref(`#w/${project}/setup`) : undefined
  const busy = queued || busyTag !== null
  const locked = !owner || archived || !isOpen || (busy && !stale && connected)
  const disabled = locked || status !== "open"

  const sendReply = (text: string, tag: string) => {
    const clean = text.trim()
    if (!clean || disabled || pendingTagRef.current || inspect(liveSnapshot()) !== "open") return
    if (looksSecret(clean)) {
      if (tag === "__free__") {
        setQuestionDraft(draftId, "")
        setDraft("")
      } else if (tag === "__picks__") {
        const { clean: kept } = cleanPartDrafts(partTextsRef.current)
        if (Object.keys(kept).length > 0 && !looksSecret(formatMultiAnswer(parts, picks, kept))) {
          setQuestionPartDrafts(draftId, kept)
          setPartTexts(kept)
        } else {
          setQuestionPartDrafts(draftId, {})
          setPartTexts({})
        }
      } else {
        clearDraftTexts(draftId)
      }
      setLocalError(SECRET_NOTICE)
      return
    }
    setLocalError("")
    const ok = tag === "__again__" && onTryAgain ? onTryAgain()
      : godState && tag === "__picks__" ? onAnswer(question.id, clean, { kind: "picks", draft: draftId })
      : godState && tag === "__free__" ? onAnswer(question.id, clean, { kind: "written" })
      : onAnswer(question.id, clean)
    if (typeof ok === "string") return setLocalError(ok)
    if (ok) {
      feel("send")
      revised.current = false
      submitted.current = clean
      pendingTagRef.current = tag
      setBusyTag(tag)
    } else {
      setLocalError("Offline. Nothing was sent yet.")
    }
  }

  const sendTryAgain = () => sendReply(TRY_AGAIN, "__again__")

  const togglePick = (partIdx: number, choice: string, multi?: boolean) => {
    if (locked || stale || looksSecret(choice)) return
    revised.current = true
    feel("switch")
    setLocalError("")
    setPicks(prev => {
      const cur = prev[partIdx] ?? []
      const nextList = multi
        ? (cur.includes(choice) ? cur.filter(x => x !== choice) : [...cur, choice])
        : (cur.length === 1 && cur[0] === choice ? [] : [choice])
      const next = { ...prev, [partIdx]: nextList }
      setStoredPicks(draftId, next)
      return next
    })
  }

  const updateDraft = (val: string) => {
    revised.current = true
    setDraft(val)
    setQuestionDraft(draftId, val)
    if (localError) setLocalError("")
  }

  const updatePartText = (partIdx: number, val: string) => {
    revised.current = true
    setPartTexts(prev => {
      const next = { ...prev, [partIdx]: val }
      setQuestionPartDrafts(draftId, next)
      return next
    })
    if (localError) setLocalError("")
  }

  const composing = useRef(false)
  const suggestionEdit = useSuggestionEdits(draftId)
  const insertion = useRef<{ field: HTMLInputElement | HTMLTextAreaElement; text: string; start: number } | null>(null)
  useLayoutEffect(() => {
    const pending = insertion.current
    insertion.current = null
    if (!pending || !pending.field.isConnected || pending.field.value !== pending.text) return
    pending.field.focus()
    pending.field.setSelectionRange(pending.start, pending.text.length)
  }, [draft, partTexts])

  // Classify the held question once, not on every keystroke.
  const suggestions = useMemo(() => {
    if (!canRecommend || !owner || !globalOwner || archived || !isOpen) return []
    return question.parts.map(part => editableRecommendation(part, question))
  }, [question, canRecommend, owner, globalOwner, archived, isOpen])

  function writtenOffer(suggestion: AnswerSuggestion | undefined, index?: number) {
    if (!suggestion) return
    const id = index === undefined ? inputId : inputId + "-part-" + index
    const current = index === undefined ? draft : partTexts[index] ?? ""
    const edit = suggestionEdit(id, current, suggestion, index !== undefined)
    const { text, start, action } = edit
    const answer = index === undefined ? text : formatMultiAnswer(parts, picks, { ...partTexts, [index]: text })
    const unavailable = disabled || (action === "insert" && (text === current || answer.length > 20_000))
    function apply() {
      const field = document.getElementById(id)
      const live = liveSnapshot()
      if (unavailable || composing.current || pendingTagRef.current || insertion.current ||
        !(field instanceof HTMLInputElement || field instanceof HTMLTextAreaElement) ||
        field.readOnly || field.disabled || field.value !== current || live.me?.role !== "owner" || inspect(live) !== "open") return
      const details = field.closest<HTMLDetailsElement>("details.gask-custom")
      if (details) details.open = true
      if (!edit.apply(field)) return
      insertion.current = { field, text, start }
      if (index === undefined) updateDraft(text)
      else updatePartText(index, text)
    }
    return {
      control: <AnswerSuggestionControl suggestion={suggestion} field={id} disabled={unavailable}
        choice={index === undefined && hasAnyChoices} action={action} onUse={apply} />,
      key: (e: React.KeyboardEvent) => useSuggestionKey(e, apply, action === "clear" || unavailable || composing.current),
    }
  }

  const grouped = multiPart || (hasAnyChoices && singlePart.multi)
  const ready = parts.filter((part, i) => part.choices.length ? picks[i]?.length : partTexts[i]?.trim()).length
  const allPartsReady = ready === parts.length

  const submitPicks = () => {
    if (!allPartsReady || disabled) return
    if (multiPart) {
      sendReply(formatMultiAnswer(parts, picks, partTexts), "__picks__")
    } else {
      sendReply((picks[0] ?? []).join(", "), "__picks__")
    }
  }

  const submitFree = (e: FormEvent) => {
    e.preventDefault()
    if (!draft.trim() || disabled) return
    sendReply(draft, "__free__")
  }

  const singleOffer = multiPart ? undefined : writtenOffer(suggestions[0])
  const initiallyExpanded = useRef(Boolean(draft))
  const [customOpen, setCustomOpen] = useState(() => Boolean(draft))
  const picksKind = customOpen && draft.trim() ? "quiet" : "you"
  const actionsRef = useRef<HTMLDivElement>(null)
  const hasOrdinaryActions = isOpen && owner && isOrdinary && !isFallbackKind && !isSecret
    && (multiPart || (singlePart.choices.length > 0 && Boolean(singlePart.multi)))
  const actionsMode = useQuestionActionsMode(actionsRef, {
    eligible: hasOrdinaryActions && ready > 0,
    // The hook watches focused fields. A saved or folded draft isn't typing.
    writing: customOpen,
    cardSelector: ".gask",
    typingSelector: ".gask",
  })
  const replyForm = isOpen && owner && !isFallbackKind && !isSecret && (
    <form className="gask-form" aria-label="Answer" onSubmit={submitFree}>
      <label htmlFor={inputId} className={grouped ? "gk-sr" : "gask-field-label"}>
        {hasAnyChoices && !grouped ? "Or answer in your own words" : "Answer in your own words"}
      </label>
      <textarea
        onCompositionStart={() => { composing.current = true }}
        onCompositionEnd={() => { composing.current = false }}
        aria-describedby={inputId + "-warning"}
        id={inputId}
        className="gask-input"
        rows={1}
        maxLength={20_000}
        value={draft}
        readOnly={locked}
        placeholder="Write your answer…"
        onChange={e => updateDraft(e.target.value)}
        onKeyDown={e => {
          if (singleOffer?.key(e)) return
          if (e.key === "Enter" && !e.defaultPrevented && !e.repeat && !composing.current && !e.shiftKey &&
            !e.nativeEvent.isComposing && e.keyCode !== 229 &&
            !matchMedia("(pointer: coarse)").matches) {
            e.preventDefault()
            if (draft.trim() && !disabled) sendReply(draft, "__free__")
          }
        }}
      />
      <div className="gask-actions">
        <Button
          type="submit"
          feelKind={false}
          kind={hasAnyChoices && !draft.trim() ? "quiet" : "you"}
          disabled={disabled || !draft.trim()}
          loading={busyTag === "__free__"}
        >
          {busyTag === "__free__" ? "Sending…" : "Send answer"}
        </Button>
      </div>
      <span className="gask-field-label" id={inputId + "-warning"}>{WARNING}</span>
    </form>
  )

  const tone = isOpen && owner ? "you" : "calm"

  return (
    <Plate
      as="section"
      tone={tone}
      cut="md"
      pad={compact ? "sm" : "md"}
      className="gask"
      {...(owner && isOpen && !archived ? editor.events : {})}
      data-question={question.id}
      data-state={question.state}
      data-kind={question.kind}
      data-secret={isSecret || undefined}
      data-compact={compact || undefined}
      data-guest={!owner || undefined}
      aria-label={quest ? `${headingWho} on Quest ${quest.n}: ${quest.title}` : headingWho}
    >
      <header className="gask-head">
        <span className="gask-who" role={since ? "heading" : undefined} aria-level={since ? 2 : undefined} tabIndex={since ? -1 : undefined}>
          <Glyph name={isOpen && owner ? "you" : isAnswered ? "check" : "info"} size={14} />
          <span>{headingWho}</span>
        </span>
        {since && <span className="gask-since">{since}</span>}
        <div className="gask-head-right">
          {isAnswered && <Tag tone="calm" size="sm" shape="check">Answered</Tag>}
          {isClosed && <Tag tone="calm" size="sm" shape="none">Closed</Tag>}
          {safeHref ? (
            <a className="gask-quest" href={safeHref}>
              {quest && projectName && <span className="gask-space">{projectName}</span>}
              <span>{quest ? `Quest #${quest.n}: ${quest.title}` : "Open chat"}</span>
            </a>
          ) : quest && !compact ? (
            <span className="gask-quest-text">
              {projectName ? `${projectName} · ` : ""}{quest.title}
            </span>
          ) : null}
        </div>
      </header>

      <div className="gask-body">
        {isFallbackKind ? (
          <>
            {body ?? <p className="gask-text" role="heading" aria-level={3}>{singlePart.text}</p>}
            {isOpen && owner && (
              <div className="gask-actions">
                <Button
                  kind="you"
                  disabled={disabled}
                  loading={busyTag === "__again__"}
                  onClick={sendTryAgain}
                >
                  {busyTag === "__again__" ? "Sending…" : TRY_AGAIN}
                </Button>
              </div>
            )}
          </>
        ) : isSecret ? (
          <>
            {body ?? parts.map((part, i) => (
              <p key={i} className="gask-text" role="heading" aria-level={3}>
                {parts.length > 1 && <span className="gask-part-num">{i + 1}. </span>}
                {part.text}
              </p>
            ))}
            <p className="gask-secret-note">
              <span>{SECRET_NOTICE}</span>
              {settingsHref && (
                <>
                  {" "}
                  <a className="gask-settings-link" href={settingsHref}>Open settings</a>
                </>
              )}
            </p>
            {isOpen && owner && (
              <div className="gask-choices" role="group" aria-label="Reply choices">
                {SECRET_CHOICES.map((choice, idx) => (
                  <Button
                    key={choice}
                    kind={idx === 0 ? "you" : "quiet"}
                    className="gask-choice"
                    disabled={disabled}
                    loading={busyTag === `s:${idx}`}
                    onClick={() => sendReply(choice, `s:${idx}`)}
                  >
                    {choice}
                  </Button>
                ))}
              </div>
            )}
            {isOpen && !owner && (
              <ul className="gask-guest-choices" aria-label="Choices">
                {SECRET_CHOICES.map(choice => <li key={choice}>{choice}</li>)}
              </ul>
            )}
          </>
        ) : multiPart ? (
          <>
            <ol className="gask-parts">
              {parts.map((part, i) => {
                const offer = writtenOffer(suggestions[i], i)
                const picked = picks[i] ?? []
                const recommended = canRecommend ? recommendedChoice(part) : undefined
                return (
                  <li key={i} className="gask-part">
                    <div className="gask-text" role="heading" aria-level={3} id={inputId + "-heading-" + i}>
                      <span className="gask-part-num">{i + 1}. </span>
                      {isOrdinary ? <QuestionContent text={part.text} /> : part.text}
                    </div>
                    {offer?.control}
                    {part.choices.length > 0 ? (
                      isOpen && owner ? (
                        <>
                          <p className="gask-hint" id={inputId + "-hint-" + i}>{part.multi ? "Pick one or more" : "Pick one"}</p>
                          {isOrdinary ? (() => {
                            const model = buildOptionModel(part)
                            const selectedLabels = picked.map(model.display)
                            const recommendedLabel = recommended ? model.display(recommended) : undefined
                            return (
                              <QuestionOptions
                                options={model.options}
                                labelledBy={inputId + "-heading-" + i + " " + inputId + "-hint-" + i}
                                multi={!!part.multi}
                                selected={selectedLabels}
                                recommended={recommendedLabel}
                                disabled={locked || stale}
                                onPick={label => togglePick(i, model.original(label), part.multi)}
                              />
                            )
                          })() : (
                            <div className="gask-choices" role="group" aria-label={`Choices for part ${i + 1}`}>
                              {part.choices.map(choice => {
                                const selected = picked.includes(choice)
                                return (
                                  <Button
                                    key={choice}
                                    kind={selected ? "you" : "quiet"}
                                    className="gask-choice"
                                    aria-pressed={selected}
                                    icon={selected && <Icon name="check" size={14} />}
                                    feelKind={false}
                                    disabled={locked || stale}
                                    onClick={() => togglePick(i, choice, part.multi)}
                                  >
                                    <ChoiceLabel choice={choice} recommended={choice === recommended} />
                                  </Button>
                                )
                              })}
                            </div>
                          )}
                        </>
                      ) : isOpen ? (
                        <ul className="gask-guest-choices" aria-label={`Choices for part ${i + 1}`}>
                          {part.choices.map(choice => <li key={choice}>{choice}</li>)}
                        </ul>
                      ) : null
                    ) : isOpen && owner ? (
                      <label className="gask-field-label">
                        <input
                          id={inputId + "-part-" + i}
                          onCompositionStart={() => { composing.current = true }}
                          onCompositionEnd={() => { composing.current = false }}
                          onKeyDown={offer?.key}
                          type="text"
                          maxLength={20_000}
                          className="gask-input gask-part-input"
                          value={partTexts[i] ?? ""}
                          readOnly={locked}
                          aria-label={`Answer for part ${i + 1}`}
                          aria-describedby={inputId + "-warning-" + i}
                          placeholder="Write your answer…"
                          onChange={e => updatePartText(i, e.target.value)}
                        />
                        <span id={inputId + "-warning-" + i}>{WARNING}</span>
                      </label>
                    ) : null}
                  </li>
                )
              })}
            </ol>
            {isOpen && owner && (
              <div
                ref={actionsRef}
                className="gask-actions gask-progress"
                data-question-actions={isOrdinary ? actionsMode : undefined}
              >
                <span role="status">{ready} of {parts.length} ready</span>
                <Button
                  kind={picksKind} icon={<Icon name="send" size={15} />}
                  feelKind={false}
                  aria-label="Send all answers"
                  disabled={disabled || !allPartsReady}
                  loading={busyTag === "__picks__"}
                  onClick={submitPicks}
                >
                  {busyTag === "__picks__" ? "Sending…" : customOpen ? "Send all" : "Send"}
                </Button>
              </div>
            )}
          </>
        ) : (
          <>
            {body ?? <div className="gask-text" role="heading" aria-level={3}>
              {isOrdinary ? <QuestionContent text={singlePart.text} /> : singlePart.text}
            </div>}
            {singlePart.choices.length > 0 && isOpen && owner && (
              <>
                <p className="gask-hint" id={inputId + "-hint"}>{singlePart.multi ? "Pick one or more" : "Choose one to send now"}</p>
                {isOrdinary ? (() => {
                  const model = buildOptionModel(singlePart)
                  const selectedLabels = singlePart.multi
                    ? (picks[0] ?? []).map(model.display)
                    : busyTag?.startsWith("c:")
                      ? (() => {
                        const idx = Number(busyTag.slice(2))
                        const choice = singlePart.choices[idx]
                        return choice !== undefined ? [model.display(choice)] : []
                      })()
                      : []
                  const recommendedLabel = recommended ? model.display(recommended) : undefined
                  return (
                    <QuestionOptions
                      options={model.options}
                      labelledBy={inputId + "-hint"}
                      immediate={!singlePart.multi}
                      multi={!!singlePart.multi}
                      selected={selectedLabels}
                      recommended={recommendedLabel}
                      disabled={singlePart.multi ? (locked || stale) : disabled}
                      onPick={label => {
                        const original = model.original(label)
                        if (singlePart.multi) togglePick(0, original, true)
                        else sendReply(original, `c:${Math.max(0, singlePart.choices.indexOf(original))}`)
                      }}
                    />
                  )
                })() : (
                  <div className="gask-choices" role="group" aria-label="Answer choices">
                    {singlePart.choices.map((choice, idx) => {
                      const suggested = choice === recommended
                      if (singlePart.multi) {
                        const selected = (picks[0] ?? []).includes(choice)
                        return (
                          <Button
                            key={choice}
                            kind={selected ? "you" : "quiet"}
                            className="gask-choice"
                            aria-pressed={selected}
                            icon={selected && <Icon name="check" size={14} />}
                            feelKind={false}
                            disabled={locked || stale}
                            onClick={() => togglePick(0, choice, true)}
                          >
                            <ChoiceLabel choice={choice} recommended={suggested} />
                          </Button>
                        )
                      }
                      return (
                        <Button
                          key={choice}
                          kind={suggested || isFallbackKind && idx === 0 ? "you" : "quiet"}
                          className="gask-choice"
                          disabled={disabled}
                          loading={busyTag === `c:${idx}`}
                          onClick={() => sendReply(choice, `c:${idx}`)}
                        >
                          <ChoiceLabel choice={choice} recommended={suggested} />
                        </Button>
                      )
                    })}
                  </div>
                )}
                {singlePart.multi && (
                  <div
                    ref={actionsRef}
                    className="gask-actions gask-progress"
                    data-question-actions={isOrdinary ? actionsMode : undefined}
                  >
                    <span role="status">{picks[0]?.length ?? 0} selected</span>
                    <Button
                      kind={picksKind} icon={<Icon name="send" size={15} />}
                      feelKind={false}
                      aria-label="Send selected answers"
                      disabled={disabled || !(picks[0]?.length)}
                      loading={busyTag === "__picks__"}
                      onClick={submitPicks}
                    >
                      {busyTag === "__picks__" ? "Sending…" : customOpen ? "Send selected" : "Send"}
                    </Button>
                  </div>
                )}
              </>
            )}
            {singlePart.choices.length > 0 && isOpen && !owner && (
              <ul className="gask-guest-choices" aria-label="Choices">
                {singlePart.choices.map(choice => <li key={choice}>{choice}</li>)}
              </ul>
            )}
          </>
        )}

        {/* Free-text reply for open non-secret, non-unread, non-approval questions (owner only). */}
        {singleOffer?.control}
        {replyForm && (
          grouped ? <details
            className="gask-custom ib-context"
            key={question.id}
            open={initiallyExpanded.current || undefined}
            onToggle={e => setCustomOpen(e.currentTarget.open)}
          >
            <summary><Icon name="down" size={14} />Or answer in your own words</summary>
            {replyForm}
          </details> : replyForm
        )}

        {owner && !archived && isOpen && !isSecret && !isFallbackKind && quest && globalOwner && canRejectQuest(quest) &&
          <div className="gask-actions"><RejectQuest q={quest} question={question.id} disabled={disabled} /></div>}

        {/* Guest waiting note */}
        {isOpen && !owner && (
          <p className="gask-guest-note" role="status">
            The owner answers this question.
          </p>
        )}

        {/* Live status announcements for owner (offline, archived, sending, or refusal error) */}
        {isOpen && owner && (
          stale ? (
            <div className="gask-status" role="status">
              This question changed or closed. You can’t send this answer. Copy anything you want to keep before leaving.
              {grouped && ready > 0 && !looksSecret(formatMultiAnswer(parts, picks, partTexts)) &&
                <p className="gask-answered-text">{formatMultiAnswer(parts, picks, partTexts)}</p>}
              <Button kind="quiet" onClick={editor.finish}>Done</Button>
            </div>
          ) : !connected ? (
            <p data-answer-offline className="gask-status" role="status">
              Offline. Your draft is kept and can be sent once Ichor reconnects.
            </p>
          ) : archived ? (
            <p className="gask-status" role="status">
              This workspace is archived. Bring it back to answer.
            </p>
          ) : busy ? (
            <p className="gask-status" role="status">
              Sending your answer…
            </p>
          ) : localError ? (
            <p className="gask-status gask-status-err" role="status">
              {localError}
            </p>
          ) : null
        )}

        {/* Answered state: exact answer, verified history or neutral/God label, zero buttons */}
        {isAnswered && (
          <div className="gask-answered" role="status">
            {question.by === "god" ? (
              <p className="gask-answered-by">Answered by the God</p>
            ) : attribution.length > 0 ? (
              <ol className="gask-attribution" aria-label="Answer history">
                {attribution.map((entry, index) => {
                  const stamp = formatAttributionTime(entry.at)
                  return (
                    <li key={`${entry.at}-${entry.action}-${index}`} className="gask-attribution-item">
                      <span className="gask-attribution-action">
                        {entry.action === "corrected" ? "Corrected" : "Answered"}
                      </span>
                      {" by "}
                      <span className="gask-attribution-name">{entry.name}</span>
                      {" · "}
                      <span className="gask-attribution-role">
                        {entry.role === "global" ? "Global owner" : "Project Owner"}
                      </span>
                      {stamp.label && (
                        <>
                          {" · "}
                          <time className="gask-attribution-time" dateTime={stamp.iso}>
                            {stamp.label}
                          </time>
                        </>
                      )}
                    </li>
                  )
                })}
              </ol>
            ) : (
              <p className="gask-answered-by">{owner ? "Answered" : "Answered by the owner"}</p>
            )}
            {question.answer && <p className="gask-answered-text">{question.answer}</p>}
            {owner && question.by === "god" && question.why && (
              <p className="gask-answered-why">{question.why}</p>
            )}
          </div>
        )}

        {/* Closed state: one plain line why, zero buttons */}
        {isClosed && (
          <p className="gask-closed" role="status">
            {owner && question.why ? `Closed: ${question.why}` : "This question is closed."}
          </p>
        )}
      </div>
    </Plate>
  )
})
