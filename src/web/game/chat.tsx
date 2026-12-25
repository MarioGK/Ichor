/**
 * Game-HUD chat components for a God or room (v2).
 * Exports composable building blocks:
 *   GodHead, NeedsBar, AwaySummary, DayMark, Message, StateLine, QuestLine, QuestLineView,
 *   Working, Attachment, StreamRows, buildChatStream, useOffscreenGold
 * plus drop-in Chat keeping Composer, Outbox, drafts, older loading and reading place intact.
 */
import {
  Fragment,
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
  type RefObject,
} from "react"
import { badge, line, say, steps, usual, type ActionWhat, type Status, type Usual } from "../../status.ts"
import { parseBlocks } from "../../blocks.ts"
import { visibleMarkdown } from "../../cite.ts"
import { provenCount, provenRows } from "../../proven.ts"
import { snippet as replySnippet } from "../../reply.ts"
import type { Fresh, Leader, Media, Message as MessageDoc, Project, Quest, ReplyRef, Room, Run, SavedFile, Task, User } from "../../types.ts"
import { FirstWishes } from "../add.tsx"
import { MessageBlocks } from "../blocks.tsx"
import {
  citeAllowedInChat,
  citeAttr,
  citeCurrentSelection,
  citeWholeItem,
  highlightPassageInElement,
  MessageCites,
  passageStillInText,
  pinCiteSelection,
  readCiteSource,
  readValidSelection,
  registerCiteHandler,
  useCiteSelection,
  useRegisterChatScope,
  type CiteOpenRequest,
} from "../cite.tsx"
import { Composer, focusComposer as focusChatComposer, Outbox, setReply } from "../composer.tsx"
import { feel } from "../effects/feel.ts"
import { FileAttachment } from "../filecard.tsx"
import { FreshHeadActions, FreshLine } from "../fresh.tsx"
import { ReportView } from "../report.tsx"
import { currentMark, onLive, onMark, onOlder, order, useAllTasks, useLeader, useLive, useProjectArchived, useRole, useTasks } from "../live.ts"
import { useWithMine } from "../mine.ts"
import type { Target } from "../outbox.ts"
import { useSaying, wasSaid } from "../saying.ts"
import { isBehind, shortModel } from "../promises.tsx"
import { CopyNotice, copyTextForMessage, copyTextForQuest, copyToClipboard, draftReplyForMessage, draftReplyForQuest, HoldBar, ItemActions, JumpNotice, messageAuthor, ReplyQuote, useTouchHold, type CopyFeedback, type JumpFeedback } from "../reply.tsx"
import {
  createLookState,
  firstNew,
  flushLook,
  hideVisit,
  isOwnMessage,
  leaveVisit,
  lookFailed,
  noteBackgroundArrival,
  noteLookKnown,
  openVisit,
  reconnectLook,
  seenInOrder,
  showVisit,
  wantLook,
  type LookAction,
  type LookState,
  type SeenEntry,
  type Visit,
} from "../seen.ts"
import { questPath } from "../ui.tsx"
import { useJumpSeq } from "./search.tsx"
import { ChatModels, LimitModels } from "../model-places.tsx"
import { SuggestionCard } from "../suggestion.tsx"
import {
  busy,
  clock,
  day,
  go,
  Icon,
  isShortCheck,
  mark,
  needs,
  over,
  parseRoute,
  size,
  span,
  StateIcon,
  useRoute,
  WorkspaceLogo,
} from "../ui.tsx"
import { etaModel, godGlance, questGlance, type EtaModel } from "./glance.ts"
import {
  Button,
  formatEtaParts,
  formatSince,
  Glyph,
  Plate,
  Sheet,
  SigilFrame,
  Stats,
  Tag,
  Tip,
  TipAnnouncer,
  useClock,
  useKeys,
  type Eta,
  type GodGlance,
  type QuestGlance,
  type Stat,
  type Tone,
} from "./kit.tsx"

export type StateLineKind = "stuck" | "wait" | "asking" | "push" | "done"

const STATE_LINE = /^(stuck|wait|asking|push|done)-/

export const stateLineKind = (m: MessageDoc): StateLineKind | undefined =>
  m.from === "god" && m.quest ? (STATE_LINE.exec(m.id)?.[1] as StateLineKind | undefined) : undefined

const stateLineToQuestState: Record<StateLineKind, Quest["state"]> = {
  stuck: "stuck",
  wait: "paused",
  asking: "asking",
  push: "push?",
  done: "delivered",
}

const QUEST_ACK_RE =
  /^(on it|got it|started|starting|quest\s+#?\d|handed|turning this into|made quest|added to quest|is delivered|is live|paused|resumed)/i

// ==========================================================================
// PURE HELPERS — Smart owner wish folding, ETA formatting, stream & gold builders
// ==========================================================================

function hashSigil(id: string): number {
  let h = 0
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) | 0
  return (Math.abs(h) % 24) + 1
}

/** Normalizes UI-generated status labels to "Angel" (never applied to stored old messages). */
function asAngel(s: string): string {
  if (!s || !/judg/i.test(s)) return s
  return s
    .replace(/\bJudging\b/g, "With the Angel")
    .replace(/\bjudging\b/g, "with the Angel")
    .replace(/\bA [Jj]udge\b/g, "An Angel")
    .replace(/\ba [Jj]udge\b/g, "an Angel")
    .replace(/\b[Jj]udge\b/g, "Angel")
}

/** Formats ETA using `mid` / `at most` from glance.ts v2 via kit's formatEtaParts. */
export function formatEtaBrief(eta: Eta): string {
  return formatEtaParts(eta).main
}

/** Isolated 1s live elapsed span so parent rows never re-render every second. */
function LiveElapsed({ since, now: overrideNow }: { since: number; now?: number }) {
  const now = useClock(overrideNow)
  return <>{formatSince(since, now)}</>
}

/** Isolated age span: static for finished quests (zero clock subscription), live 1s tick only for active quests. */
function ActiveQuestAge({ at }: { at: number }) {
  const now = useClock()
  return <span className="gchat-qrow-age">{span(Math.max(0, now - at))}</span>
}

function QuestAge({ q, now: overrideNow }: { q: Quest; now?: number }) {
  if (!q.at) return null
  if (overrideNow !== undefined || over(q)) {
    return <span className="gchat-qrow-age">{span(Math.max(0, (q.ended ?? overrideNow ?? q.at) - q.at))}</span>
  }
  return <ActiveQuestAge at={q.at} />
}

function cleanLine(s: string): string {
  return s
    .replace(/^#{1,6}\s+/, "")
    .replace(/^\s*(?:[-*•]|\d{1,3}[.)])\s+/, "")
    .replace(/^>\s+/, "")
    .replace(/\[([^\]\n]+)\]\(https?:\/\/[^\s)]+\)/g, "$1")
    .replace(/\*\*([^*\n]+)\*\*/g, "$1")
    .replace(/`([^`\n]+)`/g, "$1")
    .replace(/\s+/g, " ")
    .trim()
}

function capitalizeFirst(s: string): string {
  if (!s) return s
  const first = s[0]!
  return first >= "a" && first <= "z" ? first.toUpperCase() + s.slice(1) : s
}

const QUEST_FRAME_PREFIX =
  /^(?:one\s+(?:(?:small|urgent|quick|short|big|tiny|fast|new|follow-?up)(?:[,\s]+(?:and\s+)?)?)*quest|quest(?:\s+#?\d+)?|wish)\s*:\s*/i

const OWNER_WORDS_PREFIX = /^the\s+owner(?:'|’)s\s+(?:words|goal)\s*:\s*/i

/** Finds the end of the first real sentence without splitting on abbreviations (etc., e.g., i.e.) or decimals. */
function takeFirstSentence(text: string): string {
  const abbr = /\b(?:etc|e\.g|i\.e|vs|mr|mrs|dr|no|fig|approx)\.$/i
  let idx = 0
  while (idx < text.length) {
    const ch = text[idx]!
    if (ch === "." || ch === "!" || ch === "?" || ch === "。" || ch === "！" || ch === "？") {
      const next = text[idx + 1]
      const atBoundary = next === undefined || /\s|["”’)\]]/.test(next)
      if (atBoundary) {
        const candidate = text.slice(0, idx + 1)
        const prev = text[idx - 1]
        // Avoid breaking on numbered list markers ("1.") or common abbreviations ("etc.")
        if (!(ch === "." && ((prev && /\d/.test(prev) && idx < 4) || abbr.test(candidate)))) {
          // Include closing quote/bracket if immediately attached
          let end = idx + 1
          while (end < text.length && /["”’)\]]/.test(text[end]!)) end++
          return text.slice(0, end).trim()
        }
      }
    }
    idx++
  }
  return text.trim()
}

/**
 * Extracts a crisp, readable first sentence for folding long owner wishes (1,000–4,000 chars).
 * For "One small quest: <goal>. The owner's words: ..." returns what is wanted cleanly.
 */
export function firstSentenceOf(text: string, maxChars = 155): string {
  const lines = text.replace(/\r/g, "").split("\n").map(s => s.trim()).filter(Boolean)
  const firstRaw = lines.find(l => !l.startsWith("```")) ?? lines[0] ?? ""
  let cleaned = cleanLine(firstRaw)
  if (!cleaned) return ""

  // Strip framing boilerplate like "One small, urgent quest: ..." so the preview leads with what is wanted.
  if (QUEST_FRAME_PREFIX.test(cleaned)) {
    cleaned = cleaned.replace(QUEST_FRAME_PREFIX, "").trim()
  } else if (OWNER_WORDS_PREFIX.test(cleaned)) {
    cleaned = cleaned.replace(OWNER_WORDS_PREFIX, "").replace(/^["“]|["”]$/g, "").trim()
  }

  // If the stripped first sentence itself is just empty or meta ("The owner's words: ..."), grab the quoted wish.
  let sentence = takeFirstSentence(cleaned)
  if (OWNER_WORDS_PREFIX.test(sentence)) {
    sentence = sentence.replace(OWNER_WORDS_PREFIX, "").replace(/^["“]|["”]$/g, "").trim()
  }
  sentence = capitalizeFirst(sentence)

  if (sentence.length <= maxChars) return sentence
  const cut = sentence.slice(0, maxChars - 1)
  const sp = cut.lastIndexOf(" ")
  return `${(sp > 30 ? cut.slice(0, sp) : cut).trimEnd()}…`
}

export function foldStats(text: string): { shouldFold: boolean; preview: string; extraLines: number; extraWords: number } {
  const raw = text.replace(/\r/g, "").trim()
  const lines = raw.split("\n").filter(l => l.trim().length > 0)
  const words = raw.split(/\s+/).filter(Boolean).length
  const shouldFold = raw.length > 240 || lines.length > 4
  const preview = firstSentenceOf(raw, 155)
  const previewWords = preview.split(/\s+/).filter(Boolean).length
  return {
    shouldFold,
    preview,
    extraLines: Math.max(0, lines.length - 1),
    extraWords: Math.max(0, words - previewWords),
  }
}

function firstStoredLine(m: MessageDoc): string {
  const first = m.text.split("\n")[0]?.replace(/\s+/g, " ").trim() ?? ""
  return first.length > 160 ? `${first.slice(0, 159).trimEnd()}…` : first
}

function deliveryLinesOf(m: MessageDoc): [string, string] | undefined {
  const lines = m.text.split("\n").map(s => s.trim()).filter(Boolean)
  return lines.length === 2 ? [lines[0]!, lines[1]!] : undefined
}

export function questTone(q: Quest, owner: boolean, locked?: boolean): Tone {
  if (owner && !locked && needs(q)) return "you"
  if (q.state === "stuck") return !owner ? "bad" : q.help?.state === "looking" ? "run" : q.help?.state === "waiting" ? "wait" : "bad"
  if (q.state === "delivered") return "run"
  if (q.state === "paused" || q.state === "stopped" || isBehind(q)) return "wait"
  if (busy(q) || q.state === "posted") return "run"
  return "calm"
}

function computeQuestProgress(q: Quest, tasks: Task[], now: number): number {
  if (q.state === "delivered") return 1
  if (tasks.length > 0 && (q.state === "working" || q.state === "judging" || q.state === "push?" || q.state === "pushing" || q.state === "going" || q.state === "stuck")) {
    const done = tasks.filter(t => t.state === "done").length
    const active = tasks.filter(t => t.state === "running").length
    if (q.state === "push?" || q.state === "pushing" || q.state === "going") return 0.92
    return Math.min(0.95, Math.max(0.08, (done + active * 0.35) / tasks.length))
  }
  const st = steps(q, tasks, now)
  const done = st.filter(s => s.state === "done").length
  const active = st.filter(s => s.state === "now").length
  return Math.min(1, (done + active * 0.45) / (st.length || 5))
}


export function serverSummary(p?: Project, activeRun?: Run): { label: string; tip: string } {
  if (activeRun?.server) {
    return { label: activeRun.server, tip: `The God is currently running on server ${activeRun.server}.` }
  }
  if (!p) return { label: "Any", tip: "Work runs on whichever connected server has room." }
  if (p.rule === "only" && p.servers.length) {
    return { label: p.servers.join(", "), tip: `This workspace is pinned to: ${p.servers.join(", ")}.` }
  }
  if (p.rule === "but" && p.servers.length) {
    return { label: `Any ≠ ${p.servers[0]}`, tip: `Runs on any server except ${p.servers.join(", ")}.` }
  }
  return { label: "Any", tip: "Runs on whichever connected server has room." }
}

/** Validates an optional internal Ichor agent link (Quest 15). Never allows external T3 Code links. */
function safeInternalAgentHref(href?: string): string | undefined {
  if (!href) return undefined
  return href.startsWith("#") || href.startsWith("/") ? href : undefined
}

// ==========================================================================
// STREAM BUILDER & GOLD ITEMS
// ==========================================================================

export type AwayItem = {
  id: string
  kind: "quest" | "msg"
  label: string
  tone: Tone
}

export type AwayStats = {
  since: number
  live: number
  needs: number
  running: number
  questions: number
  headline: string
  items: AwayItem[]
}

export type ChatStreamEntry =
  | { kind: "day"; key: string; at: number; count: number }
  | { kind: "away"; key: string; at: number; stats: AwayStats }
  | { kind: "fresh"; key: string; at: number; line: Fresh }
  | { kind: "msg"; key: string; at: number; message: MessageDoc; follows: boolean; needsAnswer: boolean; compactQuests?: readonly string[] }
  | { kind: "line"; key: string; at: number; message: MessageDoc; lineKind: StateLineKind; quest?: Quest; isLatest: boolean }
  | {
      kind: "quest"
      key: string
      at: number
      quest: Quest
      attached: boolean
      hideBuilt?: boolean
      latestLine?: { message: MessageDoc; kind: StateLineKind }
      history: MessageDoc[]
    }

export type GoldItem = {
  id: string
  kind: "ask" | "suggest" | "quest"
  label: string
  detail: string
  targetId: string
  targetType: "msg" | "quest"
  quest?: Quest
  message?: MessageDoc
}

export function collectGoldItems({
  messages,
  quests,
  projects,
  guest,
  meId,
}: {
  messages: readonly MessageDoc[]
  quests: readonly Quest[]
  projects: readonly Project[]
  guest: boolean
  meId?: string
}): GoldItem[] {
  const archivedIds = new Set(projects.filter(p => p.archived).map(p => p.id))
  const out: GoldItem[] = []

  let lastMineAt = 0
  for (const m of messages) {
    const isMine = m.from !== "god" && (!m.by || m.by === meId)
    if (isMine && m.at > lastMineAt) lastMineAt = m.at
  }

  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]!
    if (m.from === "god" && m.asks && !stateLineKind(m) && m.at >= lastMineAt) {
      out.push({
        id: `ask-${m.id}`,
        kind: "ask",
        label: firstSentenceOf(m.text, 78) || "The God asked a question",
        detail: "Waiting for your reply",
        targetId: m.id,
        targetType: "msg",
        message: m,
      })
    } else if (!guest && m.suggest?.state === "open") {
      out.push({
        id: `sug-${m.id}`,
        kind: "suggest",
        label: m.suggest.kind === "wish" ? `Suggestion: ${firstSentenceOf(m.suggest.text, 64)}` : `Suggestion: ${m.suggest.kind}`,
        detail: "Approve or decline",
        targetId: m.id,
        targetType: "msg",
        message: m,
      })
    }
  }

  if (!guest) {
    const needQuests = quests
      .filter(q => needs(q) && !archivedIds.has(q.project))
      .sort((a, b) => (b.at ?? 0) - (a.at ?? 0))
    for (const q of needQuests) {
      const actionHint =
        q.wants ? "Choose a model"
        : q.state === "asking" ? "Review plan and press Go"
        : q.state === "push?" ? "Ready to ship"
        : "Stuck, needs a decision"
      out.push({
        id: `q-${q.id}`,
        kind: "quest",
        label: `#${q.n} ${q.title}`,
        detail: actionHint,
        targetId: q.id,
        targetType: "quest",
        quest: q,
      })
    }
  }

  return out
}

export function buildAwayStats({
  messages,
  quests,
  projects,
  awaySince,
  guest,
  meId,
}: {
  messages: readonly MessageDoc[]
  quests: readonly Quest[]
  projects: readonly Project[]
  awaySince?: number
  guest: boolean
  meId?: string
}): AwayStats | undefined {
  if (!awaySince || awaySince <= 0) return undefined
  const archivedIds = new Set(projects.filter(p => p.archived).map(p => p.id))
  const liveQuests = quests.filter(q => q.state === "delivered" && (q.ended ?? q.at) >= awaySince)
  const needQuests = guest
    ? []
    : quests.filter(q => needs(q) && !archivedIds.has(q.project) && (q.at >= awaySince || (q.events?.some(e => e.at >= awaySince) ?? false)))
  const runQuests = quests.filter(q => !archivedIds.has(q.project) && say(q, [], { guest }).group === "run")

  let lastMineAt = 0
  for (const m of messages) {
    if (m.from !== "god" && (!m.by || m.by === meId) && m.at > lastMineAt) lastMineAt = m.at
  }
  const questions = messages.filter(m => m.from === "god" && m.asks && !stateLineKind(m) && m.at >= awaySince && m.at >= lastMineAt)

  const totalNeeds = needQuests.length + questions.length
  if (liveQuests.length === 0 && totalNeeds === 0) return undefined

  const parts: string[] = []
  if (liveQuests.length > 0) parts.push(`${liveQuests.length} live`)
  if (totalNeeds > 0) parts.push(`${totalNeeds} ${totalNeeds === 1 ? "needs" : "need"} you`)
  if (runQuests.length > 0 && parts.length < 3) parts.push(`${runQuests.length} running`)

  const items: AwayItem[] = [
    ...questions.slice(0, 1).map(m => ({
      id: m.id,
      kind: "msg" as const,
      label: firstSentenceOf(m.text, 44) || "Question",
      tone: "you" as const,
    })),
    ...needQuests.slice(0, 1).map(q => ({
      id: q.id,
      kind: "quest" as const,
      label: guest ? q.title : `#${q.n} ${q.title}`,
      tone: "you" as const,
    })),
    ...liveQuests.slice(0, 2).map(q => ({
      id: q.id,
      kind: "quest" as const,
      label: guest ? q.title : `#${q.n} ${q.title}`,
      tone: "run" as const,
    })),
  ].slice(0, 3)

  return {
    since: awaySince,
    live: liveQuests.length,
    needs: totalNeeds,
    running: runQuests.length,
    questions: questions.length,
    headline: `While you were away: ${parts.join(", ")}`,
    items,
  }
}

export function buildChatStream({
  messages,
  quests,
  projects,
  since = 0,
  awaySince,
  guest = false,
  meId,
  focus,
  fresh = [],
  revealedQuests,
}: {
  messages: readonly MessageDoc[]
  quests: readonly Quest[]
  projects: readonly Project[]
  /** The "Fresh start" lines that show. */
  fresh?: readonly Fresh[]
  since?: number
  awaySince?: number
  guest?: boolean
  meId?: string
  focus?: string
  revealedQuests?: ReadonlySet<string>
}): { stream: ChatStreamEntry[]; away?: AwayStats; gold: GoldItem[] } {
  const questById = new Map(quests.map(q => [q.id, q]))
  const gold = collectGoldItems({ messages, quests, projects, guest, meId })
  const unansweredAskIds = new Set(gold.filter(g => g.kind === "ask").map(g => g.targetId))
  const away = buildAwayStats({ messages, quests, projects, awaySince, guest, meId })

  const foldedByQuest = new Map<string, MessageDoc[]>()
  const latestLineByQuest = new Map<string, { message: MessageDoc; kind: StateLineKind }>()
  const foldedMsgIds = new Set<string>()

  const sortedMsgs = [...messages].sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))
  for (const m of sortedMsgs) {
    if (!m.quest || !questById.has(m.quest)) continue
    const lk = stateLineKind(m)
    const isShortAck =
      !lk &&
      m.from === "god" &&
      !m.asks &&
      !m.suggest &&
      !m.media?.length &&
      m.text.length <= 220 &&
      QUEST_ACK_RE.test(m.text.trim())

    if (lk || isShortAck) {
      let arr = foldedByQuest.get(m.quest)
      if (!arr) foldedByQuest.set(m.quest, arr = [])
      arr.push(m)
      foldedMsgIds.add(m.id)
      if (lk) {
        const prev = latestLineByQuest.get(m.quest)
        if (!prev || m.at > prev.message.at || (m.at === prev.message.at && m.id.localeCompare(prev.message.id) > 0)) {
          latestLineByQuest.set(m.quest, { message: m, kind: lk })
        }
      }
    }
  }

  type Base =
    | { kind: "fresh"; at: number; id: string; line: Fresh }
    | { kind: "msg"; at: number; id: string; message: MessageDoc }
    | { kind: "orphan-line"; at: number; id: string; message: MessageDoc; lineKind: StateLineKind }
    | { kind: "quest"; at: number; id: string; quest: Quest; history: MessageDoc[]; latestLine?: { message: MessageDoc; kind: StateLineKind } }

  const base: Base[] = fresh.map(f => ({ kind: "fresh", at: f.at, id: f.id, line: f }))
  for (const m of sortedMsgs) {
    if (foldedMsgIds.has(m.id)) continue
    const lk = stateLineKind(m)
    if (lk) base.push({ kind: "orphan-line", at: m.at, id: m.id, message: m, lineKind: lk })
    else base.push({ kind: "msg", at: m.at, id: m.id, message: m })
  }

  for (const q of quests) {
    const history = foldedByQuest.get(q.id) ?? []
    const latest = latestLineByQuest.get(q.id)
    const latestAt = history.length ? history[history.length - 1]!.at : (q.at ?? Number.MAX_SAFE_INTEGER)
    if (!history.length && (q.at ?? 0) < since && !revealedQuests?.has(q.id)) continue
    base.push({ kind: "quest", at: latestAt, id: q.id, quest: q, history, latestLine: latest })
  }

  base.sort((a, b) => a.at - b.at || Number(b.kind === "fresh") - Number(a.kind === "fresh") || a.id.localeCompare(b.id))

  const dayCounts = new Map<string, number>()
  for (const b of base) {
    if (b.at === Number.MAX_SAFE_INTEGER || b.kind === "fresh") continue
    const ds = new Date(b.at).toDateString()
    dayCounts.set(ds, (dayCounts.get(ds) ?? 0) + 1)
  }

  const out: ChatStreamEntry[] = []
  let prevDay = ""
  let prevBubble: MessageDoc | undefined
  let awayInserted = false

  for (const b of base) {
    if (away && !awayInserted && b.at >= away.since) {
      out.push({ kind: "away", key: "away-summary", at: away.since, stats: away })
      awayInserted = true
      prevBubble = undefined
    }

    const dayStr = b.at !== Number.MAX_SAFE_INTEGER ? new Date(b.at).toDateString() : ""
    if (b.kind === "fresh") {
      // The line says its own time, so the first day after it needs no header.
      if (!out.length && dayStr) prevDay = dayStr
      out.push({ kind: "fresh", key: `fresh-${b.id}`, at: b.at, line: b.line })
      prevBubble = undefined
      continue
    }
    if (dayStr && dayStr !== prevDay) {
      out.push({ kind: "day", key: `day-${dayStr}`, at: b.at, count: dayCounts.get(dayStr) ?? 0 })
      prevDay = dayStr
      prevBubble = undefined
    }

    if (b.kind === "quest") {
      const twoLineDone =
        b.latestLine?.kind === "done" &&
        b.quest.state === "delivered" &&
        !!deliveryLinesOf(b.latestLine.message)
      out.push({
        kind: "quest",
        key: `quest-${b.quest.id}`,
        at: b.at,
        quest: b.quest,
        attached: !!b.latestLine,
        hideBuilt: twoLineDone,
        latestLine: b.latestLine,
        history: b.history,
      })
      prevBubble = undefined
    } else if (b.kind === "orphan-line") {
      out.push({
        kind: "line",
        key: b.message.id,
        at: b.at,
        message: b.message,
        lineKind: b.lineKind,
        isLatest: false,
      })
      prevBubble = undefined
    } else {
      const m = b.message
      const needsAnswer = unansweredAskIds.has(m.id) || (m.from === "god" && !!m.asks && focus === m.id)
      const follows =
        !needsAnswer &&
        !m.asks &&
        !m.suggest &&
        !!prevBubble &&
        !prevBubble.asks &&
        !prevBubble.suggest &&
        prevBubble.from === m.from &&
        prevBubble.by === m.by &&
        prevBubble.project === m.project &&
        m.at - prevBubble.at < 300_000
      out.push({ kind: "msg", key: m.id, at: m.at, message: m, follows, needsAnswer })
      prevBubble = m
    }
  }

  if (away && !awayInserted) {
    out.push({ kind: "away", key: "away-summary", at: away.since, stats: away })
  }

  // A quest has one full line in the chat. A message that names it again shows only a small link.
  const full = new Set(out.flatMap(e => (e.kind === "quest" ? [e.quest.id] : [])))
  const questByN = new Map(quests.map(q => [`${q.project}:${q.n}`, q]))
  for (const e of out) {
    if (e.kind !== "msg" || e.message.from !== "god" || !e.message.text.includes("[")) continue
    const compact = new Set<string>()
    for (const block of parseBlocks(e.message.text, { brackets: true })) {
      const q = block.kind === "quest" ? questByN.get(`${e.message.project}:${block.n}`) : undefined
      if (!q) continue
      if (full.has(q.id)) compact.add(q.id)
      else full.add(q.id)
    }
    if (compact.size) e.compactQuests = [...compact]
  }

  return { stream: out, away, gold }
}

/** All rows of the chat, in the normal flow of the page: nothing can overlap, and what somebody opened or wrote in a row stays. */
export const StreamRows = memo(function StreamRows({ entries, renderEntry }: {
  entries: readonly ChatStreamEntry[]
  renderEntry: (entry: ChatStreamEntry) => ReactNode
}) {
  return <>{entries.map(renderEntry)}</>
})

/**
 * Tracks which gold items are currently NOT visible on screen inside `scrollRef` using native IntersectionObserver
 * (zero forced getBoundingClientRect reflows during scroll).
 * NeedsBar receives only off-screen items so it disappears whenever the gold question/quest itself is in view.
 */
export function useOffscreenGold(
  scrollRef: RefObject<HTMLDivElement | null>,
  items: readonly GoldItem[],
): GoldItem[] {
  const [visibleIds, setVisibleIds] = useState<ReadonlySet<string>>(() => new Set())
  const itemsKey = items.map(i => i.id).join("|")

  useEffect(() => {
    const root = scrollRef.current
    if (!root || !items.length || typeof IntersectionObserver === "undefined") {
      setVisibleIds(new Set())
      return
    }

    const byEl = new Map<Element, string>()
    const visible = new Set<string>()
    let dirty = false

    const flush = () => {
      if (!dirty) return
      dirty = false
      setVisibleIds(prev => {
        if (prev.size === visible.size && [...prev].every(x => visible.has(x))) return prev
        return new Set(visible)
      })
    }

    const io = new IntersectionObserver(
      entries => {
        for (const e of entries) {
          const id = byEl.get(e.target)
          if (!id) continue
          const isIn = e.isIntersecting && e.intersectionRatio >= 0.2
          if (isIn && !visible.has(id)) {
            visible.add(id)
            dirty = true
          } else if (!isIn && visible.has(id)) {
            visible.delete(id)
            dirty = true
          }
        }
        flush()
      },
      { root, threshold: [0, 0.2, 0.5] },
    )

    const attach = () => {
      // Remove disconnected targets first so unmounted windowed items count as offscreen.
      for (const [el, id] of byEl) {
        if (!el.isConnected) {
          io.unobserve(el)
          byEl.delete(el)
          if (visible.delete(id)) dirty = true
        }
      }
      for (const it of items) {
        const sel = it.targetType === "quest"
          ? `[data-quest="${CSS.escape(it.targetId)}"]`
          : `[data-msg="${CSS.escape(it.targetId)}"]`
        const el = root.querySelector(sel)
        if (el && !byEl.has(el)) {
          byEl.set(el, it.id)
          io.observe(el)
        }
      }
      flush()
    }

    let reattachTimer: ReturnType<typeof setTimeout> | undefined
    const scheduleAttach = () => {
      if (reattachTimer !== undefined) clearTimeout(reattachTimer)
      reattachTimer = setTimeout(() => {
        reattachTimer = undefined
        attach()
      }, 120)
    }

    attach()
    root.addEventListener("scroll", scheduleAttach, { passive: true })

    return () => {
      if (reattachTimer !== undefined) clearTimeout(reattachTimer)
      root.removeEventListener("scroll", scheduleAttach)
      io.disconnect()
    }
  }, [scrollRef, itemsKey])

  return useMemo(() => items.filter(it => !visibleIds.has(it.id)), [items, visibleIds])
}

/** Self-contained viewport-aware NeedsBar: isolates IntersectionObserver state so scrolling never re-renders the chat stream. */
export const OffscreenNeedsBar = memo(function OffscreenNeedsBar({
  scrollRef,
  items,
  onJump,
  className,
}: {
  scrollRef: RefObject<HTMLDivElement | null>
  items: readonly GoldItem[]
  onJump: (item: GoldItem) => void
  className?: string
}) {
  const offscreen = useOffscreenGold(scrollRef, items)
  return <NeedsBar items={offscreen} onJump={onJump} className={className} />
})

// ==========================================================================
// 1. GOD HEAD — One compact row on phone, developer details in Sheet on tap
// ==========================================================================

export type GodHeadMember = { id: string; name: string; here?: boolean; isMe?: boolean }

export type GodHeadProps = {
  project?: Project
  room?: Room
  gods: Project[]
  members?: GodHeadMember[]
  quests: Quest[]
  tasks?: Task[]
  usualMap?: Usual
  thinking: { project: Project; run: Run }[]
  waiting: number
  guest?: boolean
  archived?: boolean
  glance?: GodGlance
  onBack: () => void
  onBoard: () => void
  /** Opens the map of the workspace. A room has none. */
  onMap?: () => void
  onSettings?: () => void
  onSelectStat?: (stat: Stat) => void
  /** Buttons at the end, instead of the settings button. */
  actions?: ReactNode
  now?: number
}

export const GodHead = memo(function GodHead({
  project,
  room,
  gods,
  members = [],
  quests,
  tasks = [],
  usualMap,
  thinking,
  waiting,
  guest = false,
  archived = false,
  glance,
  onBack,
  onBoard,
  onMap,
  onSettings,
  onSelectStat,
  actions,
  now: overrideNow,
}: GodHeadProps) {
  const [infoOpen, setInfoOpen] = useState(false)
  const title = room ? room.name : project?.name ?? "Ichor"
  const activeRun = thinking[0]?.run
  const runningQuests = useMemo(() => quests.filter(q => busy(q) && !needs(q)), [quests])
  const resolvedGlance = useMemo<GodGlance | undefined>(() => {
    if (glance) return glance
    if (!project) return undefined
    return godGlance(project, { quests, tasks, now: overrideNow, guest })
  }, [glance, project, quests, tasks, overrideNow, guest])

  const runningCount = resolvedGlance ? resolvedGlance.running.length : runningQuests.length
  const needsCount = guest || archived ? 0 : Math.max(waiting, resolvedGlance ? resolvedGlance.you.length : 0)
  const headTone: Tone = archived
    ? "wait"
    : needsCount > 0
      ? "you"
      : thinking.length > 0 || runningCount > 0
        ? "run"
        : "calm"

  // Single short human status line — never repeated by a second badge right next to it.
  const summaryLine = useMemo(() => {
    if (archived) return room ? "Archived · running quests finish" : "Archived"
    if (thinking.length > 0) {
      const p = thinking[0]!.project
      return room ? `${p.name}’s God is reading` : "Reading your note"
    }
    if (needsCount > 0 && runningCount > 0) return `${runningCount} running · ${needsCount} ${needsCount === 1 ? "needs" : "need"} you`
    if (needsCount > 0) return needsCount === 1 ? "1 needs you" : `${needsCount} need you`
    if (runningCount > 0) {
      let next: Eta | undefined
      for (const x of resolvedGlance?.running ?? []) if (x.eta && (!next || x.eta.at < next.at)) next = x.eta
      return next ? `${runningCount} running, next live in ${formatEtaBrief(next)}` : `${runningCount} running`
    }
    if (room) {
      const hereCount = members.filter(m => m.here).length
      return hereCount > 0 ? `${hereCount} here` : gods.length > 1 ? `${gods.length} Gods` : "Ready"
    }
    return "Ready"
  }, [archived, thinking, room, needsCount, runningCount, resolvedGlance, members, gods.length])

  const lineTone: Tone | undefined = thinking.length > 0
    ? "run"
    : needsCount > 0
      ? "you"
      : runningCount > 0
        ? "run"
        : undefined

  // Developer numbers (inline on desktop, in Sheet on phone tap; hidden for guests).
  const devChips = useMemo(() => {
    if (guest) return []
    const primary = project ?? gods[0]
    const srv = serverSummary(primary, activeRun)

    let eta: Eta | undefined
    if (resolvedGlance) {
      for (const rq of resolvedGlance.running) {
        if (rq.eta && (!eta || rq.eta.high < eta.high)) eta = rq.eta
      }
    }

    const modelRaw = activeRun?.model || primary?.models?.god || ""
    const modelShort = modelRaw ? shortModel(modelRaw) : "Default"
    const chips: (Stat & { mono?: boolean; action?: () => void })[] = [
      {
        key: "model",
        name: "Model",
        value: modelShort,
        tip: modelRaw ? `God model: ${modelRaw}.` : "Default workspace model.",
        tone: "calm",
        mono: true,
        action: onSettings,
      },
      {
        key: "server",
        name: "Server",
        value: srv.label,
        tip: srv.tip,
        tone: activeRun ? "run" : "calm",
        mono: true,
        action: onSettings,
      },
      {
        key: "running",
        name: "Running",
        value: String(runningCount),
        tip: `${runningCount} ${runningCount === 1 ? "quest" : "quests"} running.`,
        tone: runningCount > 0 ? "run" : "calm",
        action: onBoard,
      },
      {
        key: "needs",
        name: "Needs you",
        value: String(needsCount),
        tip: needsCount > 0 ? `${needsCount} waiting on you.` : "Nothing waits on you.",
        tone: needsCount > 0 ? "you" : "calm",
        action: onBoard,
      },
    ]
    if (eta) {
      chips.push({
        key: "eta",
        name: "ETA",
        value: formatEtaBrief(eta),
        tip: eta.why ?? "Estimated time until next running quest is live.",
        tone: "run",
        action: onBoard,
      })
    }
    return chips
  }, [guest, project, gods, activeRun, resolvedGlance, runningQuests, tasks, usualMap, overrideNow, runningCount, needsCount, onSettings, onBoard])

  const logoId = project?.logo?.show?.id
  const canOpenSheet = !guest || !!room
  const godBeingLevel = useMemo(
    () => Math.min(5, Math.max(1, Math.floor(quests.filter(q => q.state === "delivered").length / 10) + 1)),
    [quests],
  )
  const godBeingState = thinking.length > 0 || runningCount > 0 ? "working" : "resting"

  return (
    <>
      <header className="gchat-head" data-tone={headTone}>
        <button
          type="button"
          className="gchat-icon-btn gchat-back"
          aria-label={guest ? "All rooms" : "All Gods"}
          onClick={e => {
            feel("close", { el: e.currentTarget })
            onBack()
          }}
        >
          <Glyph name="back" size={16} />
        </button>

        <button
          type="button"
          className="gchat-head-id"
          disabled={!canOpenSheet}
          aria-haspopup={canOpenSheet ? "dialog" : undefined}
          aria-expanded={canOpenSheet ? infoOpen : undefined}
          aria-label={canOpenSheet ? `${title}, ${summaryLine}. Tap for details` : `${title}, ${summaryLine}`}
          onClick={e => {
            if (!canOpenSheet) return
            feel("open", { el: e.currentTarget })
            setInfoOpen(true)
          }}
        >
          <span className="gchat-head-tile">
            {project && logoId ? (
              <WorkspaceLogo projectId={project.id} logoId={logoId} size={34} surface="plate" />
            ) : (
              <SigilFrame
                kind={room ? "room" : "leader"}
                being={room ? undefined : (project?.name ?? "ichor")}
                beingState={room ? undefined : godBeingState}
                level={room ? undefined : godBeingLevel}
                sigil={room ? hashSigil(room.id) : undefined}
                tone={thinking.length > 0 ? "run" : headTone}
                size={34}
                active={thinking.length > 0 || runningCount > 0}
              />
            )}
          </span>

          <span className="gchat-head-who">
            <span className="gchat-head-title-row">
              <h1 className="gchat-head-title">{title}</h1>
              {canOpenSheet && <Glyph name="down" size={12} className="gchat-head-chev" />}
            </span>
            <span className="gchat-head-line" data-tone={lineTone}>
              {summaryLine}
            </span>
          </span>
        </button>

        {!guest && <ChatModels project={project} room={room} gods={gods} archived={archived} />}

        {!guest && devChips.length > 0 && (
          <div className="gchat-devbar" role="group" aria-label="God status numbers">
            {devChips.map(c => (
              <Tip key={c.key} text={c.tip} title={c.name} tone={c.tone}>
                <button
                  type="button"
                  className="gchat-hud-chip"
                  data-tone={c.tone}
                  data-mono={c.mono || undefined}
                  data-key={c.key}
                  onClick={e => {
                    feel("open", { el: e.currentTarget })
                    if (onSelectStat) onSelectStat(c)
                    else c.action?.()
                  }}
                >
                  <span className="gchat-hud-chip-k">{c.name}</span>
                  <span className="gchat-hud-chip-v">{c.value}</span>
                </button>
              </Tip>
            ))}
          </div>
        )}

        <div className="gchat-head-actions">
          {onMap && (
            <button
              type="button"
              className="gchat-icon-btn gchat-map"
              onClick={e => {
                feel("open", { el: e.currentTarget })
                onMap()
              }}
            >
              <Glyph name="map" size={16} />
              <span>Map</span>
            </button>
          )}
          <button
            type="button"
            className="gchat-icon-btn gchat-board"
            data-you={needsCount > 0 || undefined}
            onClick={e => {
              feel("open", { el: e.currentTarget })
              onBoard()
            }}
          >
            <Icon name="quests" size={16} />
            <span>Quests</span>
            {needsCount > 0 && <b className="count">{needsCount}</b>}
          </button>

          {actions ?? ((room || !guest) && onSettings && (
            <button
              type="button"
              className="gchat-icon-btn"
              aria-label={room ? "Settings of the room" : "Settings of the workspace"}
              title={room ? "Room" : "Workspace settings"}
              onClick={e => {
                feel("open", { el: e.currentTarget })
                onSettings()
              }}
            >
              <Icon name="tune" size={16} />
            </button>
          ))}
        </div>
      </header>

      <Sheet
        open={infoOpen}
        onClose={() => setInfoOpen(false)}
        title={title}
        subtitle={summaryLine}
        tone={headTone}
        footer={
          !guest && onSettings ? (
            <div className="gchat-qcard-actions">
              <Button kind="quiet" onClick={() => { setInfoOpen(false); onBoard() }}>Quest board</Button>
              <Button kind="quiet" onClick={() => { setInfoOpen(false); onSettings() }}>Settings</Button>
            </div>
          ) : undefined
        }
      >
        <div className="gchat-sheet-section">
          {!guest && devChips.length > 0 && (
            <Stats
              items={devChips}
              label="God status numbers"
              onSelect={s => {
                setInfoOpen(false)
                if (onSelectStat) onSelectStat(s)
                else devChips.find(c => c.key === s.key)?.action?.()
              }}
            />
          )}
          {room && (gods.length > 0 || members.length > 0) && (
            <div className="gchat-members" aria-label="In this room">
              {gods.map(p => (
                <span key={p.id} className="gchat-member" data-god="true">
                  <span className="gchat-member-dot" aria-hidden="true" />
                  <span>{p.name}’s God</span>
                </span>
              ))}
              {members.map(m => (
                <span key={m.id} className="gchat-member" data-here={m.here || undefined}>
                  <span className="gchat-member-dot" aria-hidden="true" />
                  <span>{m.isMe ? "You" : m.name}</span>
                </span>
              ))}
            </div>
          )}
          {!guest && project?.url && (
            <small>{project.url.replace(/^(https:\/\/|ssh:\/\/|git@)/, "").replace(/\.git$/, "")}</small>
          )}
        </div>
      </Sheet>
    </>
  )
})

// ==========================================================================
// 2. NEEDS BAR — Appears ONLY when gold items are off-screen
// ==========================================================================

export type NeedsBarProps = {
  items: readonly GoldItem[]
  onJump: (item: GoldItem) => void
  className?: string
}

export const NeedsBar = memo(function NeedsBar({ items, onJump, className }: NeedsBarProps) {
  const [idx, setIdx] = useState(0)
  const safeIdx = items.length ? idx % items.length : 0
  const current = items[safeIdx]

  if (!current) return null

  return (
    <div className={`gchat-needs-bar${className ? ` ${className}` : ""}`} role="region" aria-label="Waiting for you">
      <span className="gchat-needs-badge" aria-label={items.length === 1 ? "1 item needs you" : `${items.length} items need you`}>
        <Glyph name="you" size={12} />
        <span className="gchat-needs-badge-full">{items.length === 1 ? "Needs you" : `${items.length} need you`}</span>
        <span className="gchat-needs-badge-short" aria-hidden="true">{items.length}</span>
      </span>
      <div className="gchat-needs-copy">
        <span className="gchat-needs-label">{current.label}</span>
      </div>
      <div className="gchat-needs-controls">
        {items.length > 1 && (
          <button
            type="button"
            className="gchat-needs-step"
            aria-label={`Next item needing you (${safeIdx + 1} of ${items.length})`}
            onClick={e => {
              feel("switch", { el: e.currentTarget })
              const next = (safeIdx + 1) % items.length
              setIdx(next)
              onJump(items[next]!)
            }}
          >
            {safeIdx + 1}/{items.length}
          </button>
        )}
        <button
          type="button"
          className="gchat-needs-btn"
          onClick={e => {
            feel("open", { el: e.currentTarget })
            onJump(current)
          }}
        >
          <span>{current.kind === "ask" ? "Answer" : current.kind === "suggest" ? "Review" : "Jump"}</span>
          <Glyph name="next" size={13} />
        </button>
      </div>
    </div>
  )
})

// ==========================================================================
// 3. AWAY SUMMARY — "While you were away: 3 live, 1 needs you"
// ==========================================================================

export type AwaySummaryProps = {
  stats: AwayStats
  onJump?: (id: string, kind: "msg" | "quest") => void
  onDismiss?: () => void
  className?: string
}

export const AwaySummary = memo(function AwaySummary({ stats, onJump, onDismiss, className }: AwaySummaryProps) {
  const tone: Tone = stats.needs > 0 ? "you" : "run"
  return (
    <section
      className={`gchat-away${className ? ` ${className}` : ""}`}
      data-tone={tone}
      aria-label="Summary while you were away"
    >
      <div className="gchat-away-top">
        <span className="gchat-away-headline">{stats.headline}</span>
        {onDismiss && (
          <button
            type="button"
            className="gchat-away-dismiss"
            aria-label="Dismiss catch-up summary"
            onClick={e => {
              feel("close", { el: e.currentTarget })
              onDismiss()
            }}
          >
            <Glyph name="close" size={14} />
          </button>
        )}
      </div>
      {stats.items.length > 0 && (
        <div className="gchat-away-chips">
          {stats.items.map(it => (
            <button
              key={`${it.kind}-${it.id}`}
              type="button"
              className="gchat-away-chip"
              data-tone={it.tone}
              onClick={e => {
                feel("open", { el: e.currentTarget })
                onJump?.(it.id, it.kind)
              }}
            >
              <Glyph name={it.tone === "you" ? "you" : "bolt"} size={12} />
              <span>{it.label}</span>
            </button>
          ))}
        </div>
      )}
    </section>
  )
})

// ==========================================================================
// 4. DAY MARK — Engraved calendar boundary
// ==========================================================================

export type DayMarkProps = {
  at: number
  count?: number
  className?: string
}

export const DayMark = memo(function DayMark({ at, count, className }: DayMarkProps) {
  return (
    <div className={`gchat-day${className ? ` ${className}` : ""}`} role="separator" aria-label={day(at)}>
      <span className="gchat-day-pill">
        <span className="gchat-day-diamond" aria-hidden="true" />
        <span>{day(at)}</span>
        {count !== undefined && count > 0 && <span>· {count}</span>}
      </span>
    </div>
  )
})

// ==========================================================================
// 5. ATTACHMENT — Media & file display
// ==========================================================================

export function Attachment({ id, media }: { id: string; media?: Media }) {
  return <FileAttachment id={id} media={media} />
}

// ==========================================================================
// 6. MESSAGE — Smart long-wish folding, gold asks, small outcome signs
// ==========================================================================

function QuestAnchor({ q, room, guest, children, className }: { q: Quest; room?: Room; guest: boolean; children: ReactNode; className?: string }) {
  return guest ? <span className={className}>{children}</span> : <a className={className} href={`#${questPath(q, room)}`}>{children}</a>
}

function outcomeStateLabel(q: Quest, guest: boolean): { text: string; tone: Tone; live?: boolean; pulse?: boolean } {
  if (!guest && needs(q)) {
    if (q.wants) return { text: "Choose model", tone: "you" }
    if (q.state === "asking") return { text: "Needs Go", tone: "you" }
    if (q.state === "push?") return { text: "Ready to ship", tone: "you" }
    return { text: "Stuck", tone: "you" }
  }
  switch (q.state) {
    case "posted": return { text: "Posted", tone: "run", pulse: true }
    case "planning": return { text: "Planning", tone: "run", pulse: true }
    case "working": return { text: isBehind(q) ? "Queued" : "Being built", tone: isBehind(q) ? "wait" : "run", pulse: !isBehind(q) }
    case "judging": return { text: isShortCheck(q) ? "Checking" : q.round > 1 ? `Angel, round ${q.round}` : "With the Angel", tone: "run", pulse: true }
    case "pushing": return { text: "Shipping", tone: "run", pulse: true }
    case "going": return { text: "Going live", tone: "run", pulse: true }
    case "delivered": return { text: "Live", tone: "run", live: true }
    case "paused": return { text: "Paused", tone: "wait" }
    case "stopped": return { text: q.joined !== undefined ? "Joined" : "Stopped", tone: "calm" }
    case "stuck": return { text: "Stuck", tone: "bad" }
    default: return { text: badge(q, { guest }), tone: "calm" }
  }
}

export function MessageOutcome({
  m,
  projects,
  quests,
  room,
  guest,
  reading,
}: {
  m: MessageDoc
  projects: readonly Project[]
  quests: readonly Quest[]
  room?: Room
  guest: boolean
  reading?: boolean
}) {
  if (m.state === "failed") {
    return (
      <span className="gchat-signs">
        <span className="gchat-sign" data-tone="bad">
          <Glyph name="close" size={11} />
          <span>Not answered</span>
        </span>
      </span>
    )
  }

  const p = projects.find(x => x.id === m.project)
  const run = m.room ? p?.halls?.[m.room] : p?.god
  const isReading = reading || (!!run && !run.ended && (p?.reading?.includes(m.id) ?? false))

  if (m.note === "open") {
    if (run && m.missed) {
      return (
        <span className="gchat-signs">
          <span className="gchat-sign" data-tone="you">
            <span className="gchat-sign-dot" aria-hidden="true" />
            <span>Asking again</span>
          </span>
        </span>
      )
    }
    if (isReading) {
      return (
        <span className="gchat-signs">
          <span className="gchat-sign" data-tone="run">
            <span className="gchat-sign-dot gchat-sign-pulse" aria-hidden="true" />
            <span>Read</span>
          </span>
        </span>
      )
    }
    return (
      <span className="gchat-signs">
        <span className="gchat-sign" data-tone="wait">
          <span className="gchat-sign-dot" aria-hidden="true" />
          <span>Sent</span>
        </span>
      </span>
    )
  }

  const b = m.became
  if (!b) return null
  const q = b.quest ? quests.find(x => x.id === b.quest) : undefined
  if (q) {
    const st = outcomeStateLabel(q, guest)
    const numLabel = guest
      ? (b.kind === "steer" ? "Improved" : b.kind === "same" ? "Already a quest" : "Quest")
      : (b.kind === "steer" ? `Improved #${q.n}` : b.kind === "same" ? `#${q.n} has it` : `Quest ${q.n}`)
    const also = (b.also ?? []).flatMap(a => { const o = quests.find(x => x.id === a.quest); return o ? [{ o, kind: a.kind }] : [] })
    return (
      <span className="gchat-signs">
        <QuestAnchor q={q} room={room} guest={guest} className="gchat-sign">
          <span>{numLabel}</span>
        </QuestAnchor>
        <QuestAnchor q={q} room={room} guest={guest} className="gchat-sign">
          <span
            className={`gchat-sign-dot${st.pulse ? " gchat-sign-pulse" : ""}`}
            style={{ color: st.tone === "you" ? "var(--gold)" : st.tone === "run" || st.live ? "var(--blood-bright)" : "currentColor" }}
            aria-hidden="true"
          />
          <span>{st.text}</span>
        </QuestAnchor>
        {also.map(({ o, kind }) => (
          <QuestAnchor key={o.id} q={o} room={room} guest={guest} className="gchat-sign">
            <span>{kind === "steer" ? "Improved" : kind === "same" ? "Has it" : "Quest"}{guest ? "" : ` #${o.n}`}</span>
          </QuestAnchor>
        ))}
      </span>
    )
  }

  if (b.kind === "answer") {
    return (
      <span className="gchat-signs">
        <span className="gchat-sign" data-tone="calm">
          <Glyph name="check" size={11} />
          <span>Answered</span>
        </span>
      </span>
    )
  }

  if (b.kind === "dropped") {
    return (
      <span className="gchat-signs">
        <Tip text={b.why ? `Set aside: ${b.why}` : "Set aside by the God."} tone="wait">
          <span className="gchat-sign" data-tone="wait">
            <span>{b.why ? `Set aside: ${firstSentenceOf(b.why, 48)}` : "Set aside"}</span>
          </span>
        </Tip>
      </span>
    )
  }

  return (
    <span className="gchat-signs">
      <span className="gchat-sign" data-tone="calm">
        <span>On a quest</span>
      </span>
    </span>
  )
}

export function SavedLine({ saved }: { saved?: readonly SavedFile[] }) {
  if (!saved?.length) return null
  return (
    <p className="meta gchat-msg-meta saved-line">
      {saved.map((s, i) => (
        <span key={s.id || `${s.path}-${i}`} className="saved-item">
          {s.error
            ? <>Not saved ({s.path}): {s.error}</>
            : <>Saved in <a href={`#folder/${s.path.split("/").map(encodeURIComponent).join("/")}`}>{s.path}</a>{!s.pushed ? " · waits for GitHub" : null}</>}
        </span>
      ))}
    </p>
  )
}

export type MessageProps = {
  m: MessageDoc
  users: readonly User[]
  projects: readonly Project[]
  quests: readonly Quest[]
  media: readonly Media[]
  messages?: readonly MessageDoc[]
  meId?: string
  names?: string[]
  room?: Room
  follows?: boolean
  guest?: boolean
  archived?: boolean
  chat?: string
  target?: (text: string) => Target
  sentWishes?: ReadonlySet<string>
  needsAnswer?: boolean
  focused?: boolean
  reading?: boolean
  compactQuests?: readonly string[]
  defaultExpanded?: boolean
  onReplyAsk?: (m: MessageDoc) => void
  onOpenReply?: (re: ReplyRef, viaKeyboard?: boolean) => void
}

export const Message = memo(function Message({
  m,
  users,
  projects,
  quests,
  media,
  messages,
  meId,
  names = [],
  room,
  follows = false,
  guest = false,
  archived = false,
  chat,
  target,
  sentWishes,
  needsAnswer = false,
  focused = false,
  reading = false,
  compactQuests,
  defaultExpanded = false,
  onReplyAsk,
  onOpenReply,
}: MessageProps) {
  const inRoom = !!room
  const god = m.from === "god"
  const user = god ? undefined : users.find(u => u.id === m.by)
  const fromProject = projects.find(p => p.id === m.by)
  const mine = !god && !fromProject && (!m.by || m.by === meId)
  const ownProject = projects.find(p => p.id === m.project)
  const author = fromProject
    ? `The God of ${fromProject.name}`
    : god
      ? (inRoom ? `The God of ${ownProject?.name ?? "a workspace"}` : "God")
      : user?.name ?? "Somebody"
  const quest = m.quest ? quests.find(q => q.id === m.quest) : undefined
  const isAsk = god && !!m.asks

  const fold = useMemo(() => {
    if (m.suggest || !m.text) return { shouldFold: false, preview: "", extraLines: 0, extraWords: 0 }
    const f = foldStats(m.text)
    if (isAsk && m.text.length <= 420 && f.extraLines <= 6) {
      return { ...f, shouldFold: false }
    }
    return f
  }, [m.suggest, m.text, isAsk])

  const [expanded, setExpanded] = useState(defaultExpanded || focused || wasSaid(m.id))
  useEffect(() => {
    if (focused) setExpanded(true)
  }, [focused])

  const isFolded = fold.shouldFold && !expanded
  const showAuthor = !mine && (!follows || isAsk)
  const msgCite = !m.suggest && m.text
    ? citeAttr({
        message: m.id,
        project: m.project,
        ...(room ? { room: room.id } : {}),
        where: mine ? "You" : author,
        from: god ? "god" : "you",
      })
    : {}
  const showBody = isAsk || !!m.suggest || !!m.text || !!m.media?.length

  return (
    <div
      className="gchat-msg"
      data-from={mine ? "me" : god || fromProject ? "god" : "them"}
      data-follows={follows && !isAsk ? "true" : undefined}
      data-asks={isAsk ? "true" : undefined}
      data-needs-answer={needsAnswer ? "true" : undefined}
    >
      {showAuthor && (
        <p className="gchat-msg-author">
          {god || fromProject ? (
            <SigilFrame src={mark} kind="workspace" tone={isAsk ? "you" : "run"} size={22} />
          ) : (
            <SigilFrame sigil={hashSigil(user?.id ?? m.by ?? "person")} kind="person" tone="calm" size={22} />
          )}
          <b>{author}</b>
          <time className="gchat-msg-time">{clock(m.at)}</time>
        </p>
      )}

      {m.re && (
        <ReplyQuote
          re={m.re}
          users={users}
          projects={projects}
          quests={quests}
          media={media}
          messages={messages}
          meId={meId}
          room={room}
          guest={guest}
          onOpen={onOpenReply}
        />
      )}

      {!!m.cites?.length && (
        <MessageCites
          cites={m.cites}
          roomId={room?.id}
          projectId={m.project}
        />
      )}

      {showBody && (
      <div className="gchat-msg-body">
        {isAsk && (
          <div className="gchat-ask-banner">
            <span className="gchat-ask-label">
              <Glyph name="you" size={12} />
              <span>{needsAnswer ? "Asks for your answer" : "Question"}</span>
            </span>
            {needsAnswer && onReplyAsk && (
              <button
                type="button"
                className="gchat-ask-reply"
                onClick={e => {
                  feel("open", { el: e.currentTarget })
                  onReplyAsk(m)
                }}
              >
                Reply
              </button>
            )}
          </div>
        )}

        {m.suggest ? (
          <SuggestionCard m={m} />
        ) : m.text ? (
          isFolded ? (
            <>
              <div className="gchat-msg-text" {...msgCite}>
                <p className="gchat-fold-preview">{fold.preview}</p>
              </div>
              <button
                type="button"
                className="gchat-fold-btn"
                aria-expanded={false}
                onClick={e => {
                  feel("open", { el: e.currentTarget })
                  setExpanded(true)
                }}
              >
                <Glyph name="down" size={13} />
                <span>Show full message</span>
                {fold.extraWords > 0 && <span className="gchat-fold-more">+{fold.extraWords} words</span>}
              </button>
            </>
          ) : (
            <>
              <div className="gchat-msg-text" {...msgCite}>
                <MessageBlocks
                  text={m.text}
                  names={names}
                  allowBrackets={god}
                  projectId={m.project}
                  projects={projects as Project[]}
                  quests={quests as Quest[]}
                  room={room}
                  guest={guest}
                  compactQuests={compactQuests}
                />
              </div>
              {fold.shouldFold && (
                <button
                  type="button"
                  className="gchat-fold-btn"
                  aria-expanded={true}
                  onClick={e => {
                    feel("close", { el: e.currentTarget })
                    setExpanded(false)
                  }}
                >
                  <span>Fold message</span>
                </button>
              )}
            </>
          )
        ) : null}

        {m.media?.map(id => (
          <Attachment key={id} id={id} media={media.find(x => x.id === id)} />
        ))}
      </div>
      )}

      {god && !guest && !inRoom && !archived && !!m.wishes?.length && chat && target && (
        <FirstWishes wishes={m.wishes} chat={chat} target={target} person={meId} sentTexts={sentWishes} />
      )}

      {mine && (
        <p className="gchat-msg-meta">
          <time className="gchat-msg-time">{clock(m.at)}</time>
          {m.habit && <Tag tone="calm" size="sm" shape="none">Routine</Tag>}
          <MessageOutcome m={m} projects={projects} quests={quests} room={room} guest={guest} reading={reading} />
        </p>
      )}

      {!mine && !god && (m.note || m.became || m.state === "failed") && (
        <p className="gchat-msg-meta">
          {m.habit && <Tag tone="calm" size="sm" shape="none">Routine</Tag>}
          <MessageOutcome m={m} projects={projects} quests={quests} room={room} guest={guest} reading={reading} />
        </p>
      )}

      {god && quest && (
        <p className="gchat-msg-meta">
          <QuestAnchor q={quest} room={room} guest={guest} className="gchat-sign">
            <span>{guest ? quest.title : `Quest ${quest.n}: ${quest.title}`}</span>
          </QuestAnchor>
        </p>
      )}

      {god && !guest && !inRoom && <SavedLine saved={m.saved} />}
    </div>
  )
})

// ==========================================================================
// 7. STATE LINE — Forged compact status line (standalone fallback)
// ==========================================================================

export type StateLineProps = {
  m: MessageDoc
  kind: StateLineKind
  q?: Quest
  tasks?: Task[]
  project?: Project
  titleOf?: (n: number) => string | undefined
  isLatest: boolean
  guest: boolean
  room?: Room
  now?: number
}

export const StateLine = memo(function StateLine({
  m,
  kind,
  q,
  tasks = [],
  project,
  titleOf,
  isLatest,
  guest,
  room,
  now,
}: StateLineProps) {
  const lineCite = m.text
    ? citeAttr({
        message: m.id,
        project: m.project,
        ...(room ? { room: room.id } : {}),
        where: q ? (guest ? q.title : `Quest ${q.n}: ${q.title}`) : "God",
        from: "god",
      })
    : {}
  const twoLines = isLatest && kind === "done" && q?.state === "delivered" ? deliveryLinesOf(m) : undefined
  if (twoLines) {
    return (
      <div className="gchat-sline" data-kind={kind} data-two="true" data-latest="true">
        <StateIcon state={stateLineToQuestState[kind]} size={14} />
        <div className="gchat-sline-body" {...lineCite}>
          <span className="gchat-sline-text">{twoLines[0]}</span>
          <span className="gchat-sline-look">{twoLines[1]}</span>
        </div>
        <time className="gchat-sline-time">{clock(m.at)}</time>
      </div>
    )
  }
  const words = isLatest && q
    ? asAngel(line(
        say(q, tasks, {
          guest,
          ask: project ? project.push === "ask" : undefined,
          live: !!project?.live,
          archived: !!project?.archived,
          title: titleOf,
          now,
        }),
      ))
    : firstStoredLine(m) || (q ? (q.n !== undefined && !guest ? `Quest ${q.n}: ${q.title}` : q.title) : "Quest updated")
  const iconState = isLatest && q ? q.state : stateLineToQuestState[kind]
  const href = q && !guest ? `#${questPath(q, room)}` : undefined
  return (
    <div className="gchat-sline" data-kind={kind} data-latest={isLatest || undefined}>
      <StateIcon state={iconState} size={14} />
      <div className="gchat-sline-body" {...lineCite}>
        {!isLatest && href ? (
          <a className="gchat-sline-text" href={href} draggable={false}>{words}</a>
        ) : (
          <span className="gchat-sline-text">{words}</span>
        )}
      </div>
      <time className="gchat-sline-time">{clock(m.at)}</time>
    </div>
  )
})

// ==========================================================================
// 8. QUEST LINE — 3 lightweight tiers:
//    - Live: single <=56px row (picture, title <=2 lines, glowing red "Live", age, chevron)
//    - Running: compact row (picture, title, 1-line now, thin 3px bar, ETA, chevron)
//    - Needs you: gold forged card with buttons + chevron
//    Tap row opens quest; chevron unfolds details; zero T3 Code links.
// ==========================================================================

export type QuestLineProps = {
  q: Quest
  tasks: Task[]
  hero?: Leader
  project?: Project
  usualMap?: Usual
  etaModel?: EtaModel
  titleOf?: (n: number) => string | undefined
  glance?: QuestGlance
  history?: readonly MessageDoc[]
  latestLine?: { message: MessageDoc; kind: StateLineKind }
  owner: boolean
  locked?: boolean
  room?: Room
  hideBuilt?: boolean
  focusedMsgId?: string
  revealMsgId?: string
  revealQuest?: boolean
  /** Optional internal Ichor agent page resolver (Quest 15). Never links to T3 Code. */
  agentHref?: (run: Run) => string | undefined
  tell: (what: string, text?: string) => boolean
  onOpen?: (q: Quest) => void
  now?: number
  /** Where the quest with this number is shown, for the report's suggestions. */
  linkOf?: (n: number) => string | undefined
}

export const QuestLineView = memo(function QuestLineView({
  q,
  tasks,
  hero,
  project,
  usualMap,
  etaModel: etaModelProp,
  titleOf,
  glance,
  history = [],
  latestLine,
  owner,
  locked = false,
  room,
  focusedMsgId,
  revealMsgId,
  revealQuest,
  agentHref,
  tell,
  onOpen,
  now: overrideNow,
  linkOf,
}: QuestLineProps) {
  const now = overrideNow ?? (over(q) ? (q.ended ?? q.at) : Date.now())
  const foldId = useId()
  const canAct = owner && !locked

  const hasFocusedHistory =
    (!!focusedMsgId && history.some(h => h.id === focusedMsgId))
    || (!!revealMsgId && history.some(h => h.id === revealMsgId))
    || !!revealQuest
  const [unfolded, setUnfolded] = useState(hasFocusedHistory)
  const [writeMode, setWriteMode] = useState<"change" | "add">()
  const [draft, setDraft] = useState("")

  useEffect(() => {
    if (hasFocusedHistory) setUnfolded(true)
  }, [hasFocusedHistory])

  const isUnfolded = unfolded || hasFocusedHistory

  // Real-event sound/haptic cue when quest state transitions live.
  const prevStateRef = useRef<Quest["state"]>(q.state)
  useEffect(() => {
    const prev = prevStateRef.current
    prevStateRef.current = q.state
    if (prev === q.state) return
    if (q.state === "delivered") feel("send", { gesture: false })
    else if (q.state === "asking" || q.state === "push?" || q.state === "stuck") feel("arm", { gesture: false })
    else feel("tick", { gesture: false })
  }, [q.state])

  const isLiveRow = !(canAct && needs(q)) && (q.state === "delivered" || q.state === "stopped")

  // Skip say() completely on collapsed Tier-1 live/stopped rows so 60 live quests cost zero CPU during scroll.
  const status: Status | undefined = useMemo(() => {
    if (isLiveRow && !isUnfolded) return undefined
    return say(q, tasks, {
      guest: !owner,
      ask: project ? project.push === "ask" : undefined,
      live: !!project?.live,
      archived: locked,
      title: titleOf,
      now,
    })
  }, [isLiveRow, isUnfolded, q, tasks, owner, project?.push, project?.live, locked, titleOf, now])

  const isGoldCard = canAct && (!!status?.needs || needs(q))
  const isWaitRow = !isGoldCard && !isLiveRow && (q.state === "paused" || isBehind(q))

  // Compute questGlance lazily only for running/gold/unfolded quests so 60 live rows cost almost nothing.
  const resolvedGlance = useMemo<QuestGlance | undefined>(() => {
    if (glance) return glance
    if (isLiveRow && !isUnfolded) return undefined
    return questGlance(q, {
      tasks,
      project,
      leaders: hero ? [hero] : undefined,
      etaModel: etaModelProp,
      now,
      guest: !owner,
    })
  }, [glance, isLiveRow, isUnfolded, q, tasks, project, hero, etaModelProp, now, owner])

  const progress = resolvedGlance?.progress ?? computeQuestProgress(q, tasks, now)
  const eta = useMemo(
    () => (owner && !isLiveRow && !isGoldCard ? resolvedGlance?.eta : undefined),
    [owner, isLiveRow, isGoldCard, resolvedGlance?.eta],
  )

  const href = `#${questPath(q, room)}`
  const handleRowOpen = onOpen
    ? (e: React.MouseEvent<HTMLAnchorElement>) => {
        e.preventDefault()
        feel("open", { el: e.currentTarget })
        onOpen(q)
      }
    : undefined

  const twoLineDone = latestLine?.kind === "done" && q.state === "delivered" ? deliveryLinesOf(latestLine.message) : undefined

  const agentLinks = useMemo(() => {
    if (!owner || !agentHref || !isUnfolded) return []
    const out: { key: string; who: string; href: string }[] = []
    const add = (key: string, who: string, run?: Run) => {
      if (!run) return
      const url = safeInternalAgentHref(agentHref(run))
      if (url) out.push({ key, who, href: url })
    }
    add("leader", "Leader", q.leader)
    for (const t of tasks) add(`t-${t.id}`, `Task ${t.n}`, t.run)
    add("judge", isShortCheck(q) ? "Check" : "Angel", q.judge)
    return out
  }, [owner, agentHref, isUnfolded, q, tasks])

  const questLabel = owner && q.n !== undefined ? `Quest ${q.n}: ${q.title}` : q.title
  const titleCite = citeAttr({
    quest: q.id,
    project: q.project,
    ...(room ? { room: room.id } : {}),
    where: questLabel,
    from: "quest",
  })
  const planCite = citeAttr({
    quest: q.id,
    project: q.project,
    ...(room ? { room: room.id } : {}),
    part: "plan",
    where: `${questLabel}, plan`,
    from: "quest",
  })
  const builtCite = citeAttr({
    quest: q.id,
    project: q.project,
    ...(room ? { room: room.id } : {}),
    part: "built",
    where: `${questLabel}, what was built`,
    from: "quest",
  })

  const showPlanInFold = !isGoldCard && q.state === "asking" && !!q.plan?.summary
  const hasFoldContent =
    (owner && (history.length > 0 || !!q.built || !!q.look || !!q.why?.trim() || !!q.evidence?.length || (resolvedGlance?.stats.length ?? 0) > 0 || agentLinks.length > 0)) ||
    (!owner && (!!q.built || !!q.look || showPlanInFold))

  // Green is for what Ichor ran itself; the Angel's own words stay plain.
  const counted = owner && isUnfolded || q.state === "push?" ? provenCount(provenRows(q, tasks)) : undefined
  const proven = !!counted && counted.all > 0 && counted.proven === counted.all

  const foldDrawer = isUnfolded && hasFoldContent ? (
    <div id={foldId} className="gchat-qfold">
      {showPlanInFold && <p className="gchat-qfold-built" {...planCite}>{q.plan!.summary}</p>}
      {q.built && !q.report && <p className="gchat-qfold-built" {...builtCite}>{q.built}</p>}
      {!q.report && (twoLineDone?.[1] || q.look) && <p className="gchat-qfold-look">{twoLineDone?.[1] || q.look}</p>}

      {owner && !!q.evidence?.length && (
        <div className="gchat-proof-list" aria-label="What the Angel saw" data-proven={proven || undefined}>
          {q.evidence.slice(0, 4).map((ev, i) => (
            <div key={i} className="gchat-proof-item">
              <Glyph name={proven ? "check" : "next"} size={13} />
              <span>{firstSentenceOf(ev, 160)}</span>
            </div>
          ))}
        </div>
      )}

      {owner && resolvedGlance && resolvedGlance.stats.length > 0 && (
        <Stats items={resolvedGlance.stats} dense label={`Stats for quest ${q.n}`} />
      )}

      {owner && isBehind(q) && status?.act?.what !== "anyway" && (
        <div className="gchat-qcard-actions">
          <Button kind="quiet" size="sm" onClick={() => tell("anyway")}>Start anyway</Button>
        </div>
      )}

      {owner && history.length > 0 && (
        <div className="gchat-qfold-history" aria-label="Quest updates">
          {history.filter(hm => !q.report || stateLineKind(hm) !== "done").map(hm => {
            const hmCite = hm.text && (!room || hm.room === room.id)
              ? citeAttr({
                  message: hm.id,
                  project: hm.project,
                  ...(room ? { room: room.id } : {}),
                  where: questLabel,
                  from: "god",
                })
              : {}
            return (
              <div
                key={hm.id}
                className="gchat-qfold-hitem"
                data-msg={hm.id}
                data-flash={focusedMsgId === hm.id ? "true" : undefined}
              >
                <span className="gchat-qfold-htext" {...hmCite}>{firstStoredLine(hm)}</span>
                <time className="gchat-sline-time">{clock(hm.at)}</time>
              </div>
            )
          })}
        </div>
      )}

      {owner && q.why?.trim() && <p className="gchat-qfold-look">{q.why}</p>}

      {agentLinks.length > 0 && (
        <div className="gchat-qfold-links">
          {agentLinks.map(al => (
            <a key={al.key} className="gchat-agent-link" href={al.href}>{al.who}</a>
          ))}
        </div>
      )}
    </div>
  ) : null

  const chevronBtn = hasFoldContent ? (
    <button
      type="button"
      className="gchat-chev-btn"
      aria-expanded={unfolded}
      aria-controls={foldId}
      aria-label={unfolded ? `Fold details for ${q.title}` : `Unfold details for ${q.title}`}
      onClick={e => {
        e.stopPropagation()
        const next = !unfolded
        feel(next ? "open" : "close", { el: e.currentTarget })
        setUnfolded(next)
      }}
    >
      <Glyph name="down" size={14} className="gchat-chev-icon" />
    </button>
  ) : null

  // Memoize quest sigil spec so SigilFrame caches its procedural SVG data URL across renders.
  const questSigilProp = useMemo(
    () => ({
      id: q.id,
      n: q.n,
      title: q.title,
      sigil: q.plan?.sigil,
      tone: (isGoldCard ? "you" : isLiveRow ? (q.state === "stopped" ? "wait" : "done") : isWaitRow ? "wait" : "run") as Tone,
      state: isLiveRow ? (q.state === "stopped" ? (q.joined !== undefined ? "Joined" : "Stopped") : q.report ? "Answered" : "Live") : (resolvedGlance?.state ?? badge(q, { guest: !owner })),
    }),
    [q.id, q.n, q.title, q.plan?.sigil, q.state, isGoldCard, isLiveRow, isWaitRow, resolvedGlance?.state, owner],
  )

  // --- TIER 1: LIVE / STOPPED QUEST -> One compact row <= 56px, glowing arterial red ---
  if (isLiveRow) {
    const isStopped = q.state === "stopped"
    const rowContent = (
      <>
        <SigilFrame
          kind="quest"
          quest={questSigilProp}
          tone={isStopped ? "wait" : "done"}
          glow={!isStopped}
          size={30}
        />
        <span className="gchat-qrow-main">
          <span className="gchat-qrow-title">
            {owner && q.n !== undefined && <span className="gchat-qrow-num">#{q.n}</span>}
            <span className="gchat-qtitle-text" {...titleCite}>{q.title}</span>
          </span>
        </span>
        <span className="gchat-qrow-end">
          {isStopped ? (
            <span className="gchat-qrow-age">{q.joined !== undefined ? (owner ? `Joined with #${q.joined}` : "Joined") : "Stopped"}</span>
          ) : (
            <span className="gchat-live-mark">
              <span className="gchat-live-dot" aria-hidden="true" />
              <span>{q.report ? "Answered" : "Live"}</span>
            </span>
          )}
          {owner && <QuestAge q={q} now={overrideNow} />}
        </span>
      </>
    )

    return (
      <article
        className="gchat-qrow"
        data-tier={isStopped ? "wait" : "live"}
        data-quest={q.id}
        data-state={q.state}
        data-guest={!owner || undefined}
      >
        <div className="gchat-qrow-bar">
          {owner ? (
            <a className="gchat-qrow-hit" href={href} draggable={false} onClick={handleRowOpen}>
              {rowContent}
            </a>
          ) : (
            <div className="gchat-qrow-hit" data-static="true">
              {rowContent}
            </div>
          )}
          {chevronBtn}
        </div>
        {q.report && <ReportView report={q.report} canAct={canAct} tell={tell} linkOf={linkOf} />}
        {foldDrawer}
      </article>
    )
  }

  // --- TIER 2: RUNNING / WAITING QUEST -> Compact living row + 1-line status + thin 3px bar + ETA ---
  if (!isGoldCard) {
    const nowText = asAngel(status?.now || resolvedGlance?.gets || badge(q, { guest: !owner }))
    const rightLabel = eta ? formatEtaBrief(eta) : asAngel(resolvedGlance?.state || badge(q, { guest: !owner }))
    const rowContent = (
      <>
        <SigilFrame
          kind="quest"
          quest={questSigilProp}
          tone={isWaitRow ? "wait" : "run"}
          size={30}
          active={!isWaitRow}
        />
        <span className="gchat-qrow-main">
          <span className="gchat-qrow-title">
            {owner && q.n !== undefined && <span className="gchat-qrow-num">#{q.n}</span>}
            <span className="gchat-qtitle-text" {...titleCite}>{q.title}</span>
          </span>
          <span className="gchat-qrow-now">{nowText}</span>
        </span>
        <span className="gchat-qrow-end">
          <span className="gchat-qrow-eta" data-wait={(!eta && (isWaitRow || /^Wait/.test(rightLabel))) || undefined}>{rightLabel}</span>
        </span>
      </>
    )

    return (
      <article
        className="gchat-qrow"
        data-tier={isWaitRow ? "wait" : "run"}
        data-quest={q.id}
        data-state={q.state}
        data-guest={!owner || undefined}
      >
        <div className="gchat-qrow-bar">
          {owner ? (
            <a className="gchat-qrow-hit" href={href} draggable={false} onClick={handleRowOpen}>
              {rowContent}
            </a>
          ) : (
            <div className="gchat-qrow-hit" data-static="true">
              {rowContent}
            </div>
          )}
          {chevronBtn}
        </div>
        <div
          className="gchat-thin-bar"
          role="progressbar"
          aria-label={`${q.title} progress`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(progress * 100)}
        >
          <span className="gchat-thin-fill" style={{ transform: `scaleX(${Math.max(0.04, Math.min(1, progress))})` }} />
        </div>
        {foldDrawer}
      </article>
    )
  }

  // --- TIER 3: NEEDS THE OWNER -> Forged Gold Card with Buttons ---
  const showChangeBtn = q.state === "asking" || q.state === "push?" || q.state === "stuck"
  const showStartAnyway = isBehind(q) && status?.act?.what !== "anyway"
  const handleAction = (what: ActionWhat, text?: string) => tell(what, text)

  return (
    <Plate
      as="article"
      tone="you"
      cut="md"
      pad="sm"
      className="gchat-qcard"
      data-tier="you"
      data-quest={q.id}
      data-state={q.state}
      data-needs="true"
    >
      <div className="gchat-qcard-inner">
        <header className="gchat-qcard-top">
          <a className="gchat-qcard-hit" href={href} draggable={false} onClick={handleRowOpen}>
            <SigilFrame
              kind="quest"
              quest={questSigilProp}
              tone="you"
              size={34}
            />
            <span className="gchat-qrow-main">
              <span className="gchat-qcard-title">
                {q.n !== undefined && <span className="gchat-qrow-num">#{q.n}</span>}
                <span className="gchat-qtitle-text" {...titleCite}>{q.title}</span>
              </span>
              <span className="gchat-qcard-you">{asAngel(status?.you || status?.now || "")}</span>
            </span>
          </a>
          {chevronBtn}
        </header>

        {q.state === "asking" && q.plan?.summary && (
          <div className="gchat-qcard-context" {...planCite}>
            <p>{firstSentenceOf(q.plan.summary, 180)}</p>
          </div>
        )}

        {q.state === "push?" && !!q.evidence?.length && (
          <div className="gchat-proof-list" aria-label="What the Angel saw" data-proven={proven || undefined}>
            {q.evidence.slice(0, 2).map((ev, i) => (
              <div key={i} className="gchat-proof-item">
                <Glyph name={proven ? "check" : "next"} size={13} />
                <span>{firstSentenceOf(ev, 140)}</span>
              </div>
            ))}
          </div>
        )}

        <div className="gchat-qcard-actions">
          {status?.act && (
            <Button
              kind="you"
              size="md"
              data-main-button=""
              tip={status.you || status.act.label}
              onClick={() => handleAction(status.act!.what, status.act!.text)}
            >
              {status.act.label}
            </Button>
          )}

          {showStartAnyway && (
            <Button kind="quiet" size="md" onClick={() => handleAction("anyway")}>
              Start anyway
            </Button>
          )}

          {showChangeBtn && (
            <Button
              kind="quiet"
              size="md"
              aria-expanded={writeMode === "change"}
              onClick={() => setWriteMode(w => (w === "change" ? undefined : "change"))}
            >
              Change something
            </Button>
          )}

          <LimitModels q={q} hasMain={!!status?.act} />
        </div>

        {writeMode && (
          <form
            className="gchat-qcard-form"
            onSubmit={e => {
              e.preventDefault()
              const text = draft.trim()
              if (text && tell(writeMode === "change" && q.state === "asking" ? "change" : "say", text)) {
                feel("send")
                setDraft("")
                setWriteMode(undefined)
              }
            }}
          >
            <textarea
              name="text"
              rows={3}
              autoFocus
              maxLength={8000}
              value={draft}
              onChange={e => setDraft(e.target.value)}
              aria-label={writeMode === "change" ? "What to change" : "What to add"}
              placeholder={writeMode === "change" ? "What should be different?" : "What else should the Leader know or do?"}
              onKeyDown={e => {
                if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
                  e.preventDefault()
                  e.currentTarget.form!.requestSubmit()
                }
                if (e.key === "Escape") {
                  e.stopPropagation()
                  setWriteMode(undefined)
                }
              }}
            />
            <div className="gchat-qcard-actions">
              <Button type="submit" kind="main" disabled={!draft.trim()}>Send</Button>
              <Button kind="quiet" onClick={() => setWriteMode(undefined)}>Cancel</Button>
            </div>
          </form>
        )}

        {foldDrawer}
      </div>
    </Plate>
  )
})

/** Live-connected QuestLine wrapper matching old QuestCard ergonomics. */
export const QuestLine = memo(function QuestLine({
  q,
  room,
  hideBuilt,
  project: projectProp,
  usualMap: usualProp,
  etaModel: etaModelProp,
  titleOf: titleProp,
  glance,
  history,
  latestLine,
  focusedMsgId,
  revealMsgId,
  revealQuest,
  agentHref,
  onOpen,
  guest,
}: {
  guest?: boolean
  q: Quest
  room?: Room
  hideBuilt?: boolean
  project?: Project
  usualMap?: Usual
  etaModel?: EtaModel
  titleOf?: (n: number) => string | undefined
  glance?: QuestGlance
  history?: readonly MessageDoc[]
  latestLine?: { message: MessageDoc; kind: StateLineKind }
  focusedMsgId?: string
  revealMsgId?: string
  revealQuest?: boolean
  agentHref?: (run: Run) => string | undefined
  onOpen?: (q: Quest) => void
}) {
  const role = useRole()
  const owner = guest !== undefined ? !guest : role !== "guest"
  const locked = useProjectArchived(q.project)
  const tasks = useTasks(q.id)
  const hero = useLeader(q.hero)
  const live = useLive()
  const allTasks = useAllTasks()
  const project = projectProp ?? live.project.find(p => p.id === q.project)
  const usualMap = useMemo(
    () => usualProp ?? (owner ? usual(live.quest, allTasks, q.project) : undefined),
    [usualProp, owner, live.quest, allTasks, q.project],
  )
  const sharedEtaModel = useMemo(
    () => etaModelProp ?? (owner ? etaModel(live.quest.filter(x => x.project === q.project), allTasks) : undefined),
    [etaModelProp, owner, live.quest, allTasks, q.project],
  )
  const titleOf = useMemo(() => {
    if (titleProp) return titleProp
    const byN = new Map(live.quest.filter(x => x.project === q.project && x.n !== undefined).map(x => [x.n!, x.title]))
    return (n: number) => byN.get(n)
  }, [titleProp, live.quest, q.project])
  const tell = useCallback((what: string, text?: string) => order("quest", { id: q.id, what, text }), [q.id])

  return (
    <QuestLineView
      q={q}
      tasks={tasks}
      hero={hero}
      project={project}
      usualMap={usualMap}
      etaModel={sharedEtaModel}
      titleOf={titleOf}
      glance={glance}
      history={history}
      latestLine={latestLine}
      owner={owner}
      locked={locked}
      room={room}
      hideBuilt={hideBuilt}
      focusedMsgId={focusedMsgId}
      revealMsgId={revealMsgId}
      revealQuest={revealQuest}
      agentHref={agentHref}
      tell={tell}
      onOpen={onOpen}
      linkOf={n => {
        const made = live.quest.find(x => x.project === q.project && x.n === n)
        return made && `#${questPath(made, room)}`
      }}
    />
  )
})

// ==========================================================================
// 9. WORKING — Lightweight live activity line (zero T3 Code links)
// ==========================================================================

const NO_QUESTS: Quest[] = [], NO_MEDIA: Media[] = [], NO_MESSAGES: MessageDoc[] = []
/** The God's answer while it is written. It looks like the finished message, which takes its place. */
const Speaking = memo(function Speaking({ project, room, users, projects, meId }: { project?: string; room?: Room; users: User[]; projects: Project[]; meId?: string }) {
  const said = useSaying().filter(s => room ? s.room === room.id : !s.room && s.project === project)
  return said.map(s => (
    <div key={s.key} className="gchat-item gchat-item-msg gchat-speaking" aria-live="off" aria-busy="true">
      <Message m={{ id: s.key, project: s.project, room: s.room, from: "god", text: s.text, at: s.at }} users={users} projects={projects} quests={NO_QUESTS} media={NO_MEDIA} messages={NO_MESSAGES} meId={meId} room={room} guest defaultExpanded />
    </div>
  ))
})

export type WorkingProps = {
  thinking: { project: Project; run: Run }[]
  typing?: string[]
  room?: Room
  guest?: boolean
  /** Optional internal Ichor agent page resolver (Quest 15). Never links to T3 Code. */
  agentHref?: (run: Run) => string | undefined
  now?: number
}

export const Working = memo(function Working({
  thinking,
  typing = [],
  room,
  guest = false,
  agentHref,
  now: overrideNow,
}: WorkingProps) {
  const active = thinking.length > 0
  if (!active && !typing.length) return null

  return (
    <div className="gchat-working-list">
      {thinking.map(({ project: p, run }) => {
        const noteCount = p.reading?.length ?? 0
        const modelText = !guest && run.model ? shortModel(run.model) : undefined
        const internalHref = !guest && agentHref ? safeInternalAgentHref(agentHref(run)) : undefined
        const devMeta = !guest ? [run.server, modelText].filter(Boolean).join(" · ") : ""
        return (
          <div key={p.id} className="gchat-working" role="status" aria-live="polite">
            <span className="gchat-working-dots" aria-hidden="true">
              <i /><i /><i />
            </span>
            <span className="gchat-working-text">
              {room ? `${p.name}’s God` : "God"}
              {noteCount > 0 ? ` · ${noteCount} ${noteCount === 1 ? "note" : "notes"}` : " · working"}
              {devMeta && <span className="gchat-working-meta">{devMeta}</span>}
            </span>
            {internalHref && (
              <a className="gchat-agent-link" href={internalHref}>Agent</a>
            )}
            <span className="gchat-working-time">
              <LiveElapsed since={run.started} now={overrideNow} />
            </span>
          </div>
        )
      })}
      {typing.length > 0 && (
        <p className="gchat-typing" role="status">
          {typing.join(", ")} {typing.length === 1 ? "is" : "are"} typing…
        </p>
      )}
    </div>
  )
})

// ==========================================================================
// 10. DROP-IN CHAT PAGE — Windowed stream + viewport-aware NeedsBar + Scroll
// ==========================================================================

type ActionableEntry = Exclude<ChatStreamEntry, { kind: "day" } | { kind: "fresh" } | { kind: "away" }>

type JumpTarget = {
  key: string
  seq: number
  source: "url" | "reply" | "gold" | "cite"
  messageId?: string
  questId?: string
  citePart?: string
  citeReq?: CiteOpenRequest
  viaKeyboard?: boolean
}

type InFlightJump = {
  seq: number
  scopeKey: string
  to?: string
  since?: number
  questId?: string
  targetKey: string
}

type InFlightUnread = {
  scopeKey: string
  since: number
}

type ActiveVisit = {
  visit: Visit
  lineKey?: string
  decided: boolean
  reachedEnd: boolean
  seenKeys: Set<string>
  hiddenNewestAt?: number
}

const JUMP_TIMEOUT_MS = 10_000

// One active/suspended visit across mounts (survives visiting a quest page and returning within 5 min).
let activeVisit: ActiveVisit | undefined

const turnOf = (p: Project, room?: Room) => (room ? p.halls?.[room.id] : p.god)
const savedScroll = new Map<string, { top: number; stuck: boolean }>()

const relTop = (b: HTMLElement, el: HTMLElement) =>
  el.offsetParent === b ? el.offsetTop : el.getBoundingClientRect().top - b.getBoundingClientRect().top + b.scrollTop

/** Stays at the end while somebody follows it, and keeps the reading place when cards move or older messages load. */
function Scroll({
  children,
  scrollRef,
  innerRef,
  chatKey,
  count,
  first,
  last,
  older,
  focus,
  focusSeq = 0,
  onReached,
  placeUnreadSeq = 0,
  placingUnread = false,
  onPlacedUnread,
  unreadCount = 0,
  onUserScroll,
  onToEnd,
  hasItems,
  hasNewLine,
  touchCite,
  overlay,
}: {
  children: ReactNode
  scrollRef: RefObject<HTMLDivElement | null>
  innerRef?: RefObject<HTMLDivElement | null>
  chatKey: string
  count: number
  first?: string
  last?: string
  older?: () => void
  focus?: string
  focusSeq?: number
  onReached?: (id: string) => void
  placeUnreadSeq?: number
  placingUnread?: boolean
  onPlacedUnread?: (seq: number, atEnd: boolean) => void
  unreadCount?: number
  onUserScroll?: (atEnd: boolean) => void
  onToEnd?: () => void
  hasItems?: boolean
  hasNewLine?: boolean
  touchCite?: boolean
  overlay?: ReactNode
}) {
  const localInner = useRef<HTMLDivElement>(null)
  const box = scrollRef
  const inner = innerRef ?? localInner
  const restored = savedScroll.get(chatKey)
  const stuck = useRef(focus ? false : restored ? restored.stuck : true)
  const height = useRef(0)
  const seen = useRef({ first, last, count })
  const needsRestore = useRef(!focus && !!restored && !restored.stuck)
  const anchor = useRef<{ el: HTMLElement; offset: number } | null>(null)
  const pendingFocus = useRef<string | undefined>(focus)
  const focusKeyRef = useRef(focus ? `${focus}:${focusSeq}` : "")
  const cancelledPending = useRef(false)
  const handledPlaceSeq = useRef(0)
  const userScrolledSincePlace = useRef(false)
  const programmaticRef = useRef(0)
  const lastProgrammaticTop = useRef(0)
  const placingUnreadRef = useRef(placingUnread)
  placingUnreadRef.current = placingUnread
  const [fresh, setFresh] = useState(false)
  const [away, setAway] = useState(false)

  const runProgrammaticScroll = useCallback((fn: () => void) => {
    programmaticRef.current++
    const b = box.current
    fn()
    if (b) lastProgrammaticTop.current = b.scrollTop
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        programmaticRef.current = Math.max(0, programmaticRef.current - 1)
      })
    })
  }, [box])

  const nextFocusKey = focus ? `${focus}:${focusSeq}` : ""
  if (nextFocusKey !== focusKeyRef.current) {
    focusKeyRef.current = nextFocusKey
    if (focus) {
      pendingFocus.current = focus
      cancelledPending.current = false
      stuck.current = false
      needsRestore.current = false
    } else {
      if (pendingFocus.current) cancelledPending.current = true
      pendingFocus.current = undefined
    }
  }

  const recordAnchor = () => {
    const b = box.current
    const inn = inner.current
    if (!b || !inn || stuck.current) {
      anchor.current = null
      return
    }
    const items = [...inn.querySelectorAll<HTMLElement>(":scope > .gchat-item:not(.gchat-item-quest), :scope > .gchat-day, :scope > .new-line")]
    const visible = items.find(el => relTop(b, el) + el.offsetHeight > b.scrollTop + 4)
      ?? [...inn.querySelectorAll<HTMLElement>(":scope > .gchat-item")].find(el => relTop(b, el) + el.offsetHeight > b.scrollTop + 4)
    anchor.current = visible ? { el: visible, offset: relTop(b, visible) - b.scrollTop } : null
  }

  const scrollToEnd = useCallback(() => {
    pendingFocus.current = undefined
    cancelledPending.current = false
    stuck.current = true
    anchor.current = null
    setFresh(false)
    setAway(false)
    const b = box.current
    if (b) {
      runProgrammaticScroll(() => { b.scrollTop = b.scrollHeight })
      savedScroll.set(chatKey, { top: b.scrollTop, stuck: true })
    }
  }, [box, chatKey, runProgrammaticScroll])

  const down = () => {
    scrollToEnd()
    onToEnd?.()
  }

  useLayoutEffect(() => {
    const b = box.current!
    if (cancelledPending.current) {
      cancelledPending.current = false
      stuck.current = b.scrollHeight - b.scrollTop - b.clientHeight < 80
      if (stuck.current) anchor.current = null
      else recordAnchor()
      seen.current = { first, last, count }
      height.current = b.scrollHeight
      savedScroll.set(chatKey, { top: b.scrollTop, stuck: stuck.current })
      return
    }
    if (pendingFocus.current) {
      const targetId = pendingFocus.current
      const el = inner.current?.querySelector<HTMLElement>(
        `[data-item="${CSS.escape(targetId)}"], [data-msg="${CSS.escape(targetId)}"]`,
      )
      if (el) {
        pendingFocus.current = undefined
        stuck.current = false
        runProgrammaticScroll(() => { el.scrollIntoView({ block: "center" }) })
        anchor.current = { el, offset: relTop(b, el) - b.scrollTop }
        const far = b.scrollHeight - b.scrollTop - b.clientHeight >= 80
        setAway(far)
        seen.current = { first, last, count }
        height.current = b.scrollHeight
        savedScroll.set(chatKey, { top: b.scrollTop, stuck: false })
        onReached?.(targetId)
        requestAnimationFrame(() => {
          const b2 = box.current
          if (!b2 || !inner.current?.contains(el) || stuck.current) return
          runProgrammaticScroll(() => { el.scrollIntoView({ block: "center" }) })
          anchor.current = { el, offset: relTop(b2, el) - b2.scrollTop }
          const far2 = b2.scrollHeight - b2.scrollTop - b2.clientHeight >= 80
          setAway(far2)
          height.current = b2.scrollHeight
          savedScroll.set(chatKey, { top: b2.scrollTop, stuck: false })
        })
        return
      }
      stuck.current = false
      seen.current = { first, last, count }
      height.current = b.scrollHeight
      return
    }
    if (placeUnreadSeq > 0 && placeUnreadSeq !== handledPlaceSeq.current) {
      handledPlaceSeq.current = placeUnreadSeq
      userScrolledSincePlace.current = false
      const hasSaved = needsRestore.current && savedScroll.has(chatKey)
      if (!hasSaved) needsRestore.current = false
      const lineEl = inner.current?.querySelector<HTMLElement>("[data-new-line]")
      if (lineEl && !hasSaved) {
        const lineTop = relTop(b, lineEl)
        const fits = b.scrollHeight - lineTop <= b.clientHeight - 16
        if (fits) {
          stuck.current = true
          anchor.current = null
          setFresh(false)
          setAway(false)
          runProgrammaticScroll(() => { b.scrollTop = b.scrollHeight })
          seen.current = { first, last, count }
          height.current = b.scrollHeight
          savedScroll.set(chatKey, { top: b.scrollTop, stuck: true })
          onPlacedUnread?.(placeUnreadSeq, true)
        } else {
          const contextAbove = Math.min(96, Math.round(b.clientHeight * 0.14))
          stuck.current = false
          setFresh(false)
          setAway(true)
          runProgrammaticScroll(() => { b.scrollTop = Math.max(0, lineTop - contextAbove) })
          anchor.current = { el: lineEl, offset: relTop(b, lineEl) - b.scrollTop }
          seen.current = { first, last, count }
          height.current = b.scrollHeight
          savedScroll.set(chatKey, { top: b.scrollTop, stuck: false })
          onPlacedUnread?.(placeUnreadSeq, false)
          const seqNow = placeUnreadSeq
          requestAnimationFrame(() => {
            const b2 = box.current
            if (!b2 || !inner.current?.contains(lineEl) || userScrolledSincePlace.current || stuck.current || pendingFocus.current || handledPlaceSeq.current !== seqNow) return
            const lineTop2 = relTop(b2, lineEl)
            const fits2 = b2.scrollHeight - lineTop2 <= b2.clientHeight - 16
            if (fits2) {
              stuck.current = true
              anchor.current = null
              setFresh(false)
              setAway(false)
              runProgrammaticScroll(() => { b2.scrollTop = b2.scrollHeight })
              height.current = b2.scrollHeight
              savedScroll.set(chatKey, { top: b2.scrollTop, stuck: true })
              onPlacedUnread?.(seqNow, true)
            } else {
              const ctx2 = Math.min(96, Math.round(b2.clientHeight * 0.14))
              runProgrammaticScroll(() => { b2.scrollTop = Math.max(0, lineTop2 - ctx2) })
              anchor.current = { el: lineEl, offset: relTop(b2, lineEl) - b2.scrollTop }
              height.current = b2.scrollHeight
              savedScroll.set(chatKey, { top: b2.scrollTop, stuck: false })
            }
          })
        }
        return
      }
      onPlacedUnread?.(placeUnreadSeq, b.scrollHeight - b.scrollTop - b.clientHeight < 80)
    }
    if (needsRestore.current) {
      needsRestore.current = false
      const prev = savedScroll.get(chatKey)
      if (prev && !prev.stuck) {
        runProgrammaticScroll(() => { b.scrollTop = Math.min(prev.top, Math.max(0, b.scrollHeight - b.clientHeight)) })
        seen.current = { first, last, count }
        height.current = b.scrollHeight
        recordAnchor()
        return
      }
      stuck.current = true
    }
    const changedLast = last !== seen.current.last
    const grew = count > seen.current.count
    if (stuck.current && !placingUnreadRef.current) {
      runProgrammaticScroll(() => { b.scrollTop = b.scrollHeight })
    } else if (anchor.current && inner.current?.contains(anchor.current.el)) {
      const targetEl = anchor.current.el
      const targetOff = anchor.current.offset
      runProgrammaticScroll(() => { b.scrollTop = Math.max(0, relTop(b, targetEl) - targetOff) })
    } else if (seen.current.first !== first && b.scrollTop < 200) {
      const delta = b.scrollHeight - height.current
      runProgrammaticScroll(() => { b.scrollTop += delta })
    }
    if (!stuck.current && (changedLast || (grew && seen.current.first === first))) setFresh(true)
    seen.current = { first, last, count }
    height.current = b.scrollHeight
    recordAnchor()
    savedScroll.set(chatKey, { top: b.scrollTop, stuck: stuck.current })
  }, [count, first, last, chatKey, focus, focusSeq, placeUnreadSeq, hasNewLine, runProgrammaticScroll])

  // Pictures that load and cards that grow must not push the end out of sight.
  useEffect(() => {
    const watch = new ResizeObserver(() => {
      const b = box.current
      if (!b || placingUnreadRef.current) return
      if (stuck.current && !pendingFocus.current) scrollToEnd()
      else if (anchor.current && inner.current?.contains(anchor.current.el)) {
        const targetEl = anchor.current.el
        const targetOff = anchor.current.offset
        runProgrammaticScroll(() => { b.scrollTop = Math.max(0, relTop(b, targetEl) - targetOff) })
      }
      height.current = b.scrollHeight
    })
    watch.observe(inner.current!)
    watch.observe(box.current!)
    return () => watch.disconnect()
  }, [scrollToEnd, runProgrammaticScroll])

  const showEndButton = fresh || away
  const showUnreadCount = unreadCount > 0 && showEndButton

  return (
    <div className="scroller" data-touch-cite={touchCite ? "" : undefined}>
      <div
        ref={box}
        className="chat"
        role="log"
        aria-label="Messages"
        data-placing={placingUnread || undefined}
        tabIndex={hasItems ? undefined : 0}
        onWheel={e => {
          if (Math.abs(e.deltaY) > 0) {
            const b = e.currentTarget
            userScrolledSincePlace.current = true
            onUserScroll?.(b.scrollHeight - b.scrollTop - b.clientHeight < 80)
          }
        }}
        onScroll={e => {
          const b = e.currentTarget
          if (pendingFocus.current) return
          const isProgrammatic = programmaticRef.current > 0 && Math.abs(b.scrollTop - lastProgrammaticTop.current) <= 2
          const atEnd = b.scrollHeight - b.scrollTop - b.clientHeight < 80
          stuck.current = atEnd
          if (atEnd) {
            setFresh(false)
            setAway(false)
            anchor.current = null
          } else {
            recordAnchor()
          }
          savedScroll.set(chatKey, { top: b.scrollTop, stuck: stuck.current })
          if (!isProgrammatic) {
            userScrolledSincePlace.current = true
            onUserScroll?.(atEnd)
          }
        }}
      >
        <div ref={inner} className="gchat-stream">
          {older && (
            <Button kind="quiet" size="md" className="older" onClick={older}>
              Show earlier messages
            </Button>
          )}
          {children}
        </div>
      </div>
      {showEndButton && (
        <button type="button" className="fresh" data-unread={showUnreadCount || undefined} onClick={down}>
          {showUnreadCount
            ? <><span>To the end</span><span className="fresh-count">{unreadCount} new</span></>
            : fresh ? "New messages" : "To the end"}
          <Glyph name="down" size={14} />
        </button>
      )}
      {overlay}
    </div>
  )
}

export function Chat({ project, room, focus }: { project?: Project; room?: Room; focus?: string }) {
  const live = useLive()
  const route = useRoute()
  const allTasks = useAllTasks()
  const jumpSeq = useJumpSeq()
  const guest = live.me?.role === "guest"
  const [flashed, setFlashed] = useState<string>()
  const [hoveredKey, setHoveredKey] = useState<string>()
  const [focusedKey, setFocusedKey] = useState<string>()
  const [rovingKey, setRovingKey] = useState<string>()
  const [copyFeedback, setCopyFeedback] = useState<CopyFeedback>()
  const [jumpFeedback, setJumpFeedback] = useState<JumpFeedback>()
  const [awayDismissed, setAwayDismissed] = useState(false)
  const [showBefore, setShowBefore] = useState(false)
  const [revealedQuests, setRevealedQuests] = useState<ReadonlySet<string>>(() => new Set())
  const nextJumpSeq = useRef(focus ? 1 : 0)
  const [prevUrl, setPrevUrl] = useState({ focus, jumpSeq })
  const [activeJump, setActiveJump] = useState<JumpTarget | undefined>(() =>
    focus ? { key: focus, seq: 1, source: "url", messageId: focus } : undefined,
  )
  const [answeredSeq, setAnsweredSeq] = useState(0)
  const [chatVisible, setChatVisible] = useState(false)
  const [pageVisible, setPageVisible] = useState(() => (typeof document === "undefined" ? true : !document.hidden))
  const [visibilitySeq, setVisibilitySeq] = useState(0)
  const [visitLineKey, setVisitLineKey] = useState<string | undefined>()
  const [visitMark, setVisitMark] = useState<number | undefined>()
  const [reachedEndInVisit, setReachedEndInVisit] = useState(false)
  const [placingUnread, setPlacingUnread] = useState(false)
  const [placeUnreadSeq, setPlaceUnreadSeq] = useState(0)
  const [unreadOlderTick, setUnreadOlderTick] = useState(0)
  const [visitTick, setVisitTick] = useState(0)

  const scrollRef = useRef<HTMLDivElement>(null)
  const streamInnerRef = useRef<HTMLDivElement>(null)
  const itemRefs = useRef(new Map<string, HTMLDivElement>())
  const flashTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const flashRaf = useRef<number | undefined>(undefined)
  const flashRaf2 = useRef<number | undefined>(undefined)
  const flashedRef = useRef<string | undefined>(undefined)
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const copySeq = useRef(0)
  const jumpNoticeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const jumpNoticeSeq = useRef(0)
  const jumpTimeout = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const fetchedSeq = useRef(0)
  const inFlight = useRef<InFlightJump | undefined>(undefined)
  const offFlush = useRef<(() => void) | undefined>(undefined)
  const inFlightUnread = useRef<InFlightUnread | undefined>(undefined)
  const unreadTimeout = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const offUnreadFlush = useRef<(() => void) | undefined>(undefined)
  const unreadOlderDoneRef = useRef(false)
  const activeJumpRef = useRef(activeJump)
  const jumpHoldRef = useRef(Boolean(focus))
  const lastJumpSeqForHold = useRef(focus ? 1 : 0)
  const archiveHoldRef = useRef(!!(room ? room.archived : project?.archived))
  const pendingPlaceSeqRef = useRef(0)
  const placedSeqRef = useRef(0)
  const currentlyIntersectingRef = useRef(new Set<string>())
  const hiddenAtHellosRef = useRef(live.hellos)
  const disconnectedWhileHiddenRef = useRef(false)
  const prevHellosRef = useRef(live.hellos)
  const prevChatVisibleRef = useRef(false)

  // Reconcile URL focus / search jumpSeq changes so whichever jump was asked for last wins.
  if (focus !== prevUrl.focus || jumpSeq !== prevUrl.jumpSeq) {
    setPrevUrl({ focus, jumpSeq })
    if (focus) {
      const seq = ++nextJumpSeq.current
      setActiveJump({ key: focus, seq, source: "url", messageId: focus })
    } else {
      setActiveJump(prev => (prev?.source === "url" ? undefined : prev))
    }
  }
  activeJumpRef.current = activeJump
  flashedRef.current = flashed
  if (activeJump && activeJump.seq !== lastJumpSeqForHold.current) {
    lastJumpSeqForHold.current = activeJump.seq
    jumpHoldRef.current = true
  }

  const archived = !!(room ? room.archived : project?.archived)
  if (archived) archiveHoldRef.current = true
  const gods = room
    ? room.gods.map(id => live.project.find(p => p.id === id && !p.archived)).filter((p): p is Project => !!p)
    : project
      ? [project]
      : []
  const memberIds = room ? [...new Set([room.owner, ...room.members])] : []
  const roomId = room?.id
  const projectId = project?.id
  const roomGodsKey = room ? room.gods.join(",") : ""
  const awaySince = live.me?.seen
  const freshLines = useMemo(
    () => [...((room ? room.fresh : project?.fresh) ?? [])].sort((a, b) => a.at - b.at || a.id.localeCompare(b.id)),
    [room?.fresh, project?.fresh],
  )
  const latestFresh = freshLines.at(-1)
  const latestFreshId = latestFresh?.id ?? ""
  const prevFreshId = useRef(latestFreshId)
  useEffect(() => {
    if (prevFreshId.current !== latestFreshId) {
      prevFreshId.current = latestFreshId
      setShowBefore(false)
    }
  }, [latestFreshId])

  const shownMessages = useWithMine(live)
  const { messages, openNotes, quests, full, stream, gold, hiddenBefore, localBefore } = useMemo(() => {
    const msgs = shownMessages.filter(m => (roomId ? m.room === roomId : m.project === projectId && !m.room))
    const qs = live.quest.filter(q => (roomId ? q.room === roomId : q.project === projectId))
    const projects = room ? room.gods : [projectId!]
    const fullIds = guest
      ? roomId && !live.first[roomId] && live.message.filter(m => m.room === roomId).length >= 300
        ? [roomId]
        : []
      : projects.filter(id => !live.first[id] && live.message.filter(m => m.project === id).length >= 300)
    const since = fullIds.length && msgs.length ? Math.min(...msgs.map(m => m.at)) : 0

    const lastAt = new Map<string, number>()
    for (const m of msgs) if (m.quest) lastAt.set(m.quest, Math.max(lastAt.get(m.quest) ?? 0, m.at))
    const questAt = (q: Quest) => lastAt.get(q.id) ?? q.at ?? Number.MAX_SAFE_INTEGER

    // After "Start fresh" only what came later shows, until somebody asks for more or a link leads further back.
    const focusBeforeLine = (() => {
      if (!activeJump || !latestFresh) return false
      if (activeJump.messageId) {
        const m = msgs.find(x => x.id === activeJump.messageId)
        return !m || m.at < latestFresh.at
      }
      if (activeJump.questId) {
        const q = qs.find(x => x.id === activeJump.questId)
        const at = q ? questAt(q) : undefined
        return at === undefined || at < latestFresh.at
      }
      return false
    })()
    const reveal = showBefore || focusBeforeLine
    const cut = latestFresh && !reveal ? latestFresh.at : 0
    const before = !!latestFresh && (msgs.some(m => m.at < latestFresh.at) || qs.some(q => questAt(q) < latestFresh.at))
    const built = buildChatStream({
      messages: cut ? msgs.filter(m => m.at >= cut) : msgs,
      quests: cut ? qs.filter(q => questAt(q) >= cut || revealedQuests.has(q.id)) : qs,
      projects: live.project,
      fresh: !latestFresh ? [] : reveal ? freshLines.filter(f => f.at >= since || f.id === latestFresh.id) : [latestFresh],
      since,
      awaySince: awayDismissed ? undefined : awaySince,
      guest,
      meId: live.me?.id,
      focus: activeJump?.messageId,
      revealedQuests,
    })
    return {
      messages: msgs,
      openNotes: msgs.filter(m => m.note === "open" && !m.wake),
      quests: qs,
      full: fullIds,
      stream: built.stream,
      gold: built.gold,
      hiddenBefore: !!cut && (before || fullIds.length > 0),
      localBefore: before,
    }
  }, [
    shownMessages,
    live.quest,
    live.project,
    live.first,
    roomId,
    projectId,
    guest,
    roomGodsKey,
    awayDismissed,
    awaySince,
    live.me?.id,
    activeJump,
    freshLines,
    latestFresh,
    showBefore,
    revealedQuests,
  ])

  const nameOf = (id?: string) => live.user.find(u => u.id === id)?.name
  const named = useMemo(
    () => (room ? [...gods.map(p => p.name), ...memberIds.map(id => live.user.find(u => u.id === id)?.name).filter((n): n is string => !!n)] : []),
    [room, live.project, live.user],
  )
  const names = named.filter(n => n !== live.me?.name)
  const thinking = gods.flatMap(p => {
    const run = turnOf(p, room)
    return run && !run.ended ? [{ project: p, run }] : []
  })
  const here = room ? live.here[room.id] : undefined
  const typing = (here?.typing ?? []).filter(id => id !== live.me?.id).map(id => nameOf(id) ?? "Somebody")
  const waitingQuests = guest || project?.archived ? 0 : quests.filter(q => needs(q) && !live.project.find(p => p.id === q.project)?.archived).length
  const waiting = guest || archived ? 0 : Math.max(waitingQuests, gold.length)
  const target = useCallback((text: string): Target =>
    room
      ? { room: room.id, project: (gods.find(p => text.toLowerCase().includes(`@${p.name.toLowerCase()}`)) ?? gods[0])?.id ?? room.gods[0] }
      : { project: project!.id }, [room, gods, project])
  const chat = room ? `r:${room.id}` : project!.id
  const sentWishes = useMemo(() => {
    if (guest || room || archived) return undefined
    const s = new Set<string>()
    for (const m of messages) if (m.from === "you" && m.text) s.add(m.text.trim())
    return s
  }, [guest, room, archived, messages])
  const chatKey = room ? `r:${room.id}` : `w:${project!.id}`
  const scopeKey = roomId ?? projectId!
  const typed = useRef(0)
  const title = room ? room.name : project!.name

  const { heldKey, clearHold } = useTouchHold({ streamRef: streamInnerRef, scrollRef, chatKey })

  const itemEntries = useMemo(
    () => stream.filter((it): it is ActionableEntry => it.kind !== "day" && it.kind !== "fresh" && it.kind !== "away"),
    [stream],
  )
  const seenEntries = useMemo<SeenEntry[]>(() => {
    const list: SeenEntry[] = []
    for (const it of stream) {
      if (it.kind === "msg" || it.kind === "line") {
        list.push({ key: it.key, at: it.at, message: it.message })
      } else if (it.kind === "quest") {
        list.push({ key: it.key, at: it.at, quest: it.quest })
      }
    }
    return list
  }, [stream])
  const newestAt = useMemo(() => {
    let max = 0
    for (const e of seenEntries) if (Number.isFinite(e.at) && e.at > max) max = e.at
    if (max > 0) return max
    for (const m of messages) if (Number.isFinite(m.at) && m.at > max) max = m.at
    for (const q of quests) if (q.at !== undefined && Number.isFinite(q.at) && q.at > max) max = q.at
    return max
  }, [seenEntries, messages, quests])
  const newestNonOwnAt = useMemo(() => {
    let max = 0
    for (const e of seenEntries) {
      if (!Number.isFinite(e.at) || e.at <= max) continue
      if (e.message && isOwnMessage(live.me, e.message, live.user)) continue
      max = e.at
    }
    return max
  }, [seenEntries, live.me, live.user])
  const visitNew = useMemo(
    () => (visitMark !== undefined && visitLineKey ? firstNew(seenEntries, visitMark, live.me, live.user) : undefined),
    [seenEntries, visitMark, visitLineKey, live.me, live.user],
  )
  const activeRovingKey = rovingKey && itemEntries.some(it => it.key === rovingKey)
    ? rovingKey
    : itemEntries.at(-1)?.key

  const firstKey = stream[0]?.key
  const lastKey = stream.at(-1)?.key
  const streamHasTarget = !!activeJump && stream.some(it =>
    it.key === activeJump.key
    || (it.kind === "quest" && !!activeJump.messageId && it.history.some(h => h.id === activeJump.messageId)),
  )

  // Refs kept fresh for imperative observers, timers, and unmount cleanup.
  const lookStateRef = useRef<LookState>(createLookState(currentMark(chatKey)))
  const lookTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const archivedRef = useRef(archived)
  const chatVisibleRef = useRef(chatVisible)
  const pageVisibleRef = useRef(pageVisible)
  const placingUnreadRef = useRef(placingUnread)
  const liveStateRef = useRef(live.state)
  const liveHellosRef = useRef(live.hellos)
  const liveMeRef = useRef(live.me)
  const liveUsersRef = useRef(live.user)
  const seenEntriesRef = useRef(seenEntries)
  const newestAtRef = useRef(newestAt)
  const newestNonOwnAtRef = useRef(newestNonOwnAt)
  archivedRef.current = archived
  chatVisibleRef.current = chatVisible
  pageVisibleRef.current = pageVisible
  placingUnreadRef.current = placingUnread
  liveStateRef.current = live.state
  liveHellosRef.current = live.hellos
  liveMeRef.current = live.me
  liveUsersRef.current = live.user
  seenEntriesRef.current = seenEntries
  newestAtRef.current = newestAt
  newestNonOwnAtRef.current = newestNonOwnAt

  const applyLookAction = useCallback((act: LookAction) => {
    lookStateRef.current = act.state
    clearTimeout(lookTimerRef.current)
    lookTimerRef.current = undefined
    if (act.send !== undefined) {
      if (archivedRef.current) return
      const ok = order("look", roomId ? { room: roomId, at: act.send } : { project: projectId!, at: act.send })
      if (!ok) lookStateRef.current = lookFailed(lookStateRef.current)
    } else if (act.waitMs !== undefined) {
      lookTimerRef.current = setTimeout(() => {
        lookTimerRef.current = undefined
        if (archivedRef.current) return
        applyLookAction(flushLook(lookStateRef.current, Date.now(), false))
      }, Math.max(0, act.waitMs))
    }
  }, [roomId, projectId])

  const requestLook = useCallback((at: number | undefined, immediate = false) => {
    if (archivedRef.current || at === undefined) return
    applyLookAction(wantLook(lookStateRef.current, at, Date.now(), immediate))
  }, [applyLookAction])

  const flushLookNow = useCallback(() => {
    if (archivedRef.current) return
    applyLookAction(flushLook(lookStateRef.current, Date.now(), true))
  }, [applyLookAction])

  const cancelInFlightUnread = useCallback(() => {
    inFlightUnread.current = undefined
    clearTimeout(unreadTimeout.current)
    unreadTimeout.current = undefined
    offUnreadFlush.current?.()
    offUnreadFlush.current = undefined
  }, [])

  const evaluateSeen = useCallback((forceAtEnd?: boolean) => {
    const av = activeVisit
    if (!av || av.visit.chatKey !== chatKey || av.visit.state !== "open" || !av.decided) return
    if (placingUnreadRef.current || pendingPlaceSeqRef.current !== placedSeqRef.current) return
    if (!pageVisibleRef.current || !chatVisibleRef.current) return
    if (archivedRef.current || archiveHoldRef.current || jumpHoldRef.current) return
    if (liveStateRef.current !== "open") return
    const b = scrollRef.current
    if (!b || b.clientHeight <= 0 || b.clientWidth <= 0) return

    for (const k of currentlyIntersectingRef.current) av.seenKeys.add(k)
    const atEnd = forceAtEnd ?? (b.scrollHeight - b.scrollTop - b.clientHeight < 80)
    if (atEnd && !av.reachedEnd) {
      av.reachedEnd = true
      setReachedEndInVisit(true)
    }
    if (av.visit.mark === undefined) {
      if (newestAtRef.current > 0) requestLook(newestAtRef.current)
      return
    }
    const serverMark = currentMark(chatKey)
    const floor = serverMark !== undefined ? Math.max(av.visit.mark, serverMark) : av.visit.mark
    const unseen = firstNew(seenEntriesRef.current, floor, liveMeRef.current, liveUsersRef.current).entries
    const targetAt = seenInOrder(unseen, av.seenKeys, atEnd)
    if (targetAt !== undefined) requestLook(targetAt)
  }, [chatKey, requestLook])

  useEffect(() => {
    if (archived) {
      clearTimeout(lookTimerRef.current)
      lookTimerRef.current = undefined
    }
  }, [archived])

  // Keep server-known mark in sync without re-rendering Chat on `look` echoes.
  useEffect(() => {
    lookStateRef.current = noteLookKnown(lookStateRef.current, currentMark(chatKey))
    return onMark(chatKey, serverMark => {
      lookStateRef.current = noteLookKnown(lookStateRef.current, serverMark)
    })
  }, [chatKey])

  // Track real on-screen visibility of `.chat` (catches `display: none` behind mobile menu/board synchronously on route changes and via IntersectionObserver).
  useLayoutEffect(() => {
    const b = scrollRef.current
    if (!b) return
    setChatVisible(b.clientHeight > 0 && b.clientWidth > 0)
  }, [route])

  useEffect(() => {
    const b = scrollRef.current
    if (!b || typeof IntersectionObserver === "undefined") return
    const io = new IntersectionObserver(entries => {
      const last = entries.at(-1)
      const vis = !!last && last.isIntersecting && last.boundingClientRect.width > 0 && last.boundingClientRect.height > 0
      setChatVisible(vis)
    }, { threshold: 0 })
    io.observe(b)
    return () => io.disconnect()
  }, [])

  // Track page visibility (background / wake-up) and pagehide flushing.
  useEffect(() => {
    const onVisibility = () => {
      const vis = !document.hidden
      if (!vis) {
        flushLookNow()
        hiddenAtHellosRef.current = liveHellosRef.current
        disconnectedWhileHiddenRef.current = liveStateRef.current !== "open"
        if (activeVisit && activeVisit.visit.chatKey === chatKey) {
          const hidden = hideVisit(activeVisit.visit, Date.now())
          if (hidden) activeVisit = { ...activeVisit, visit: hidden, hiddenNewestAt: newestNonOwnAtRef.current }
        }
      } else {
        setVisibilitySeq(s => s + 1)
      }
      setPageVisible(vis)
    }
    const onPageHide = () => flushLookNow()
    document.addEventListener("visibilitychange", onVisibility)
    window.addEventListener("pagehide", onPageHide)
    return () => {
      document.removeEventListener("visibilitychange", onVisibility)
      window.removeEventListener("pagehide", onPageHide)
    }
  }, [chatKey, flushLookNow])

  useEffect(() => {
    if (live.state !== "open" && activeVisit?.visit.chatKey === chatKey && activeVisit.visit.state === "hidden") {
      disconnectedWhileHiddenRef.current = true
    }
  }, [live.state, chatKey])

  useEffect(() => {
    if (
      activeVisit &&
      activeVisit.visit.chatKey === chatKey &&
      activeVisit.visit.state === "hidden" &&
      newestNonOwnAt > (activeVisit.hiddenNewestAt ?? 0)
    ) {
      const noted = noteBackgroundArrival(activeVisit.visit)
      if (noted) activeVisit = { ...activeVisit, visit: noted }
    }
  }, [newestNonOwnAt, chatKey])

  // After a reconnect (`hello`), re-send any unsent/unconfirmed `look`.
  useEffect(() => {
    if (live.state === "open" && live.hellos !== prevHellosRef.current) {
      prevHellosRef.current = live.hellos
      if (!archivedRef.current) {
        applyLookAction(reconnectLook(lookStateRef.current, currentMark(chatKey), Date.now()))
      }
    }
  }, [live.state, live.hellos, chatKey, applyLookAction])

  // Leaving chat when hidden behind mobile menu/board while still mounted, and on unmount.
  useEffect(() => {
    const wasVisible = prevChatVisibleRef.current
    prevChatVisibleRef.current = chatVisible
    if (wasVisible && !chatVisible) {
      flushLookNow()
      cancelInFlightUnread()
      setPlacingUnread(false)
      setVisitLineKey(undefined)
      setVisitMark(undefined)
      setReachedEndInVisit(false)
      unreadOlderDoneRef.current = false
      if (activeVisit?.visit.chatKey === chatKey) {
        leaveVisit(activeVisit.visit, "other", Date.now())
        activeVisit = undefined
      }
      savedScroll.delete(chatKey)
    }
  }, [chatVisible, chatKey, flushLookNow, cancelInFlightUnread])

  useEffect(() => () => {
    flushLookNow()
    clearTimeout(lookTimerRef.current)
    cancelInFlightUnread()
    if (activeVisit?.visit.chatKey === chatKey) {
      const nextRoute = parseRoute(location.hash)
      const toQuest = !guest && nextRoute.view === "quest" && nextRoute.at === (roomId ? "r" : "w") && nextRoute.id === (roomId ?? projectId)
      if (toQuest) {
        const suspended = leaveVisit(activeVisit.visit, "quest", Date.now())
        activeVisit = suspended ? { ...activeVisit, visit: suspended } : undefined
      } else {
        leaveVisit(activeVisit.visit, "other", Date.now())
        activeVisit = undefined
        savedScroll.delete(chatKey)
      }
    }
  }, [chatKey, guest, roomId, projectId, flushLookNow, cancelInFlightUnread])

  // Visit start / wake-up decision: wait for live.state === "open" (and fresh hello after hidden disconnect).
  useLayoutEffect(() => {
    if (!chatVisible || !pageVisible) return
    if (live.state !== "open") return
    if (disconnectedWhileHiddenRef.current && live.hellos <= hiddenAtHellosRef.current) return
    disconnectedWhileHiddenRef.current = false

    const nowMs = Date.now()
    const serverMark = currentMark(chatKey)
    let av = activeVisit

    if (av && av.visit.chatKey === chatKey && av.visit.state === "hidden") {
      const arrived = Boolean(av.visit.cameWhileHidden) || newestNonOwnAt > (av.hiddenNewestAt ?? 0)
      const step = showVisit(av.visit, serverMark, nowMs, arrived)
      if (step.visit) {
        if (step.isNew) {
          savedScroll.delete(chatKey)
          unreadOlderDoneRef.current = false
          av = { visit: step.visit, decided: false, reachedEnd: false, seenKeys: new Set() }
        } else {
          av = { ...av, visit: step.visit }
        }
        activeVisit = av
      }
    } else if (!av || av.visit.chatKey !== chatKey || av.visit.state !== "open") {
      const step = openVisit(av?.visit, chatKey, serverMark, nowMs)
      if (step.isNew) {
        savedScroll.delete(chatKey)
        unreadOlderDoneRef.current = false
        av = { visit: step.visit, decided: false, reachedEnd: false, seenKeys: new Set() }
      } else if (av && av.visit.chatKey === chatKey) {
        av = { ...av, visit: step.visit }
      } else {
        av = { visit: step.visit, decided: false, reachedEnd: false, seenKeys: new Set() }
      }
      activeVisit = av
    }

    if (!av) return
    if (av.decided) {
      setVisitLineKey(av.lineKey)
      setVisitMark(av.visit.mark)
      setReachedEndInVisit(av.reachedEnd)
      setPlacingUnread(false)
      setVisitTick(t => t + 1)
      return
    }

    const markVal = av.visit.mark
    if (activeJump) {
      cancelInFlightUnread()
      const found = firstNew(seenEntries, markVal, live.me, live.user)
      av.lineKey = found.firstKey
      av.decided = true
      setVisitLineKey(found.firstKey)
      setVisitMark(markVal)
      setReachedEndInVisit(false)
      setPlacingUnread(false)
      setVisitTick(t => t + 1)
      return
    }

    const cutAt = latestFresh && !showBefore ? latestFresh.at : 0
    const oldestLoadedAt = messages.length ? Math.min(...messages.map(m => m.at)) : Infinity
    const needOlder = markVal !== undefined && full.length > 0 && oldestLoadedAt > Math.max(markVal, cutAt) && !unreadOlderDoneRef.current

    if (needOlder) {
      setPlacingUnread(true)
      if (!inFlightUnread.current) {
        const before = messages.length ? oldestLoadedAt : Date.now() + 1
        const sent = order("older", roomId ? { room: roomId, before, since: markVal } : { project: projectId!, before, since: markVal })
        if (!sent) {
          unreadOlderDoneRef.current = true
          setPlacingUnread(false)
          setUnreadOlderTick(t => t + 1)
          return
        }
        inFlightUnread.current = { scopeKey, since: markVal }
        unreadTimeout.current = setTimeout(() => {
          if (!inFlightUnread.current) return
          cancelInFlightUnread()
          unreadOlderDoneRef.current = true
          setPlacingUnread(false)
          setUnreadOlderTick(t => t + 1)
        }, JUMP_TIMEOUT_MS)
      }
      return
    }

    const found = firstNew(seenEntries, markVal, live.me, live.user)
    av.lineKey = found.firstKey
    av.decided = true
    setVisitLineKey(found.firstKey)
    setVisitMark(markVal)
    setReachedEndInVisit(false)
    if (found.firstKey) {
      const nextSeq = pendingPlaceSeqRef.current + 1
      pendingPlaceSeqRef.current = nextSeq
      setPlaceUnreadSeq(nextSeq)
    }
    setPlacingUnread(false)
    setVisitTick(t => t + 1)
  }, [
    chatVisible,
    pageVisible,
    visibilitySeq,
    live.state,
    live.hellos,
    live.me,
    live.user,
    chatKey,
    scopeKey,
    roomId,
    projectId,
    activeJump,
    seenEntries,
    messages,
    full,
    latestFresh,
    showBefore,
    newestNonOwnAt,
    unreadOlderTick,
    cancelInFlightUnread,
  ])

  // Observe seenEntries inside `.chat` for in-order seen tracking.
  const itemObserverRef = useRef<IntersectionObserver | undefined>(undefined)
  const observedElsRef = useRef(new Map<string, HTMLElement>())

  useEffect(() => {
    const b = scrollRef.current
    if (!b || typeof IntersectionObserver === "undefined") return
    const io = new IntersectionObserver(entries => {
      for (const e of entries) {
        const key = (e.target as HTMLElement).dataset.item
        if (!key) continue
        if (e.isIntersecting && e.intersectionRect.height > 0) currentlyIntersectingRef.current.add(key)
        else currentlyIntersectingRef.current.delete(key)
      }
      evaluateSeen()
    }, { root: b, threshold: 0 })
    itemObserverRef.current = io
    return () => {
      io.disconnect()
      itemObserverRef.current = undefined
      observedElsRef.current.clear()
      currentlyIntersectingRef.current.clear()
    }
  }, [evaluateSeen])

  useEffect(() => {
    const io = itemObserverRef.current
    if (!io) return
    const wanted = new Set<string>()
    for (const entry of seenEntries) {
      wanted.add(entry.key)
      const el = itemRefs.current.get(entry.key)
      const prev = observedElsRef.current.get(entry.key)
      if (el && prev !== el) {
        if (prev) io.unobserve(prev)
        io.observe(el)
        observedElsRef.current.set(entry.key, el)
      }
    }
    for (const [key, el] of observedElsRef.current) {
      if (!wanted.has(key)) {
        io.unobserve(el)
        observedElsRef.current.delete(key)
        currentlyIntersectingRef.current.delete(key)
      }
    }
    evaluateSeen()
  }, [seenEntries, chatVisible, pageVisible, live.state, visitLineKey, placingUnread, visitTick, evaluateSeen])

  const onPlacedUnread = useCallback((seq: number, atEnd: boolean) => {
    placedSeqRef.current = seq
    evaluateSeen(atEnd)
  }, [evaluateSeen])

  const onUserScroll = useCallback((atEnd: boolean) => {
    jumpHoldRef.current = false
    archiveHoldRef.current = false
    evaluateSeen(atEnd)
  }, [evaluateSeen])

  const onToEnd = useCallback(() => {
    jumpHoldRef.current = false
    archiveHoldRef.current = false
    evaluateSeen(true)
  }, [evaluateSeen])

  const projectById = useMemo(() => new Map(live.project.map(p => [p.id, p])), [live.project])
  const tasksByQuest = useMemo(() => {
    const m = new Map<string, Task[]>()
    for (const t of allTasks) {
      let arr = m.get(t.quest)
      if (!arr) m.set(t.quest, arr = [])
      arr.push(t)
    }
    return m
  }, [allTasks])
  const titleByProject = useMemo(() => {
    const byP = new Map<string, Map<number, string>>()
    for (const q of live.quest) {
      if (q.n === undefined) continue
      let m = byP.get(q.project)
      if (!m) byP.set(q.project, m = new Map())
      m.set(q.n, q.title)
    }
    return byP
  }, [live.quest])
  const titleOfByProject = useMemo(() => {
    const fns = new Map<string, (n: number) => string | undefined>()
    for (const [pid, m] of titleByProject) fns.set(pid, n => m.get(n))
    return fns
  }, [titleByProject])
  const usualByProject = useMemo(() => {
    if (guest) return new Map<string, Usual>()
    const pids = new Set(quests.map(q => q.project))
    const m = new Map<string, Usual>()
    for (const pid of pids) m.set(pid, usual(live.quest, allTasks, pid))
    return m
  }, [guest, quests, live.quest, allTasks])
  const etaModelByProject = useMemo(() => {
    if (guest) return new Map<string, EtaModel>()
    const pids = new Set(quests.map(q => q.project))
    const m = new Map<string, EtaModel>()
    for (const pid of pids) m.set(pid, etaModel(live.quest.filter(x => x.project === pid), allTasks))
    return m
  }, [guest, quests, live.quest, allTasks])

  const roomMembers: GodHeadMember[] = useMemo(
    () =>
      memberIds.map(id => ({
        id,
        name: nameOf(id) ?? "Somebody",
        here: here?.users.includes(id),
        isMe: id === live.me?.id,
      })),
    [memberIds, here?.users, live.me?.id, live.user],
  )

  const cancelInFlight = useCallback(() => {
    inFlight.current = undefined
    clearTimeout(jumpTimeout.current)
    jumpTimeout.current = undefined
    offFlush.current?.()
    offFlush.current = undefined
  }, [])

  const showJumpNotice = useCallback((kind: JumpFeedback["kind"], text: string, ms?: number) => {
    clearTimeout(jumpNoticeTimer.current)
    const seq = ++jumpNoticeSeq.current
    setJumpFeedback({ kind, text, seq })
    if (ms) {
      jumpNoticeTimer.current = setTimeout(() => {
        setJumpFeedback(prev => (prev?.seq === seq ? undefined : prev))
      }, ms)
    }
  }, [])

  const clearJumpNotice = useCallback(() => {
    clearTimeout(jumpNoticeTimer.current)
    setJumpFeedback(undefined)
  }, [])

  useEffect(() => () => {
    clearTimeout(flashTimer.current)
    if (flashRaf.current !== undefined) cancelAnimationFrame(flashRaf.current)
    if (flashRaf2.current !== undefined) cancelAnimationFrame(flashRaf2.current)
    clearTimeout(copyTimer.current)
    clearTimeout(jumpNoticeTimer.current)
    cancelInFlight()
  }, [cancelInFlight])

  useEffect(() => {
    if (heldKey && !itemEntries.some(it => it.key === heldKey)) clearHold()
  }, [heldKey, itemEntries, clearHold])

  const entryInfo = useCallback((it: ActionableEntry) => {
    if (it.kind === "quest") {
      const who = !guest && it.quest.n !== undefined ? `Quest ${it.quest.n}` : "Quest"
      const preview = replySnippet(it.quest.title, 80)
      return {
        who,
        preview,
        isMine: false,
        itemLabel: `${who}: ${it.quest.title}`,
        replyLabel: `Reply to ${who}: ${it.quest.title}`,
        copyLabel: `Copy ${who}: ${it.quest.title}`,
      }
    }
    if (it.kind === "line") {
      const q = it.quest
      const who = q ? (!guest && q.n !== undefined ? `Quest ${q.n}` : "Quest") : messageAuthor(it.message, { users: live.user, projects: live.project, meId: live.me?.id, room })
      const preview = replySnippet(it.message.text || q?.title || "", 80)
      const label = q ? `${who}: ${q.title}` : who
      return {
        who,
        preview,
        isMine: false,
        itemLabel: preview ? `${label} — ${preview}` : label,
        replyLabel: `Reply to ${label}`,
        copyLabel: `Copy ${label}`,
      }
    }
    const m = it.message
    const god = m.from === "god"
    const fromProj = m.by ? projectById.get(m.by) : undefined
    const isMine = !god && !fromProj && (!m.by || m.by === live.me?.id)
    const who = messageAuthor(m, { users: live.user, projects: live.project, meId: live.me?.id, room })
    const preview = m.text.trim()
      ? replySnippet(m.text, 80)
      : (m.media?.length
          ? (live.media.find(x => x.id === m.media![0])?.name || (m.media.length === 1 ? "1 attached file" : `${m.media.length} attached files`))
          : (m.cites?.length ? "Cited a passage" : ""))
    return {
      who,
      preview,
      isMine,
      itemLabel: preview ? `${who}: ${preview}` : who,
      replyLabel: isMine ? "Reply to your message" : `Reply to ${who}`,
      copyLabel: isMine ? "Copy your message" : `Copy message from ${who}`,
    }
  }, [guest, live.user, live.project, live.media, live.me?.id, projectById, room])

  useRegisterChatScope(chat, archived)
  const citeSel = useCiteSelection()
  const touchCiteSel = !archived && citeSel?.mode === "touch" && citeSel.chat === chat ? citeSel : undefined

  const citeEntry = useCallback((it: ActionableEntry) => {
    if (archived) return
    const info = entryInfo(it)
    if (it.kind === "quest") {
      citeWholeItem(chat, {
        quest: it.quest.id,
        project: it.quest.project,
        ...(room ? { room: room.id } : {}),
        where: info.itemLabel,
        from: "quest",
      }, it.quest.title, { openComment: true })
      return
    }
    const m = it.message
    if (!m.text.trim() || m.suggest) return
    const text = it.kind === "msg" ? (visibleMarkdown(m.text) || m.text) : m.text
    citeWholeItem(chat, {
      message: m.id,
      project: m.project,
      ...(room ? { room: room.id } : {}),
      where: info.who,
      from: m.from,
    }, text, { openComment: true })
  }, [archived, chat, entryInfo, room])

  const startReply = useCallback((it: ActionableEntry) => {
    if (archived) return
    clearHold()
    const draft = it.kind === "quest"
      ? draftReplyForQuest(it.quest, { guest })
      : draftReplyForMessage(it.message, { users: live.user, projects: live.project, media: live.media, meId: live.me?.id, room })
    setReply(chat, draft)
    focusChatComposer(chat)
  }, [archived, chat, clearHold, guest, live.user, live.project, live.media, live.me?.id, room])

  const doCopy = useCallback(async (it: ActionableEntry) => {
    clearHold()
    let text = ""
    if (it.kind === "quest") {
      const p = projectById.get(it.quest.project)
      text = copyTextForQuest(it.quest, {
        tasks: tasksByQuest.get(it.quest.id) ?? [],
        project: p,
        titleOf: titleOfByProject.get(it.quest.project),
        guest,
        hideBuilt: it.hideBuilt,
      })
    } else if (it.kind === "line") {
      const q = it.quest
      const p = q ? projectById.get(q.project) : undefined
      const fallback = q ? line(say(q, tasksByQuest.get(q.id) ?? [], {
        guest,
        ask: p ? p.push === "ask" : undefined,
        live: !!p?.live,
        archived: !!p?.archived,
        title: titleOfByProject.get(q.project),
      })) : ""
      text = copyTextForMessage(it.message, live.media, fallback)
    } else {
      text = copyTextForMessage(it.message, live.media)
    }
    const ok = await copyToClipboard(text)
    clearTimeout(copyTimer.current)
    const seq = ++copySeq.current
    setCopyFeedback(ok ? { text: "Copied", seq } : { text: "Could not copy to the clipboard.", wrong: true, seq })
    copyTimer.current = setTimeout(() => {
      setCopyFeedback(prev => (prev?.seq === seq ? undefined : prev))
    }, ok ? 1800 : 3500)
  }, [clearHold, guest, live.media, projectById, tasksByQuest, titleOfByProject])

  const focusStreamItem = useCallback((key: string) => {
    setRovingKey(key)
    setFocusedKey(key)
    const el = itemRefs.current.get(key)
    el?.focus()
    el?.scrollIntoView({ block: "nearest" })
  }, [])

  const onItemKeyDown = useCallback((it: ActionableEntry, e: KeyboardEvent<HTMLDivElement>) => {
    const elTarget = e.target as Element
    const inActions = !!elTarget.closest(".msg-actions")
    const inInteractive = elTarget !== e.currentTarget && !!elTarget.closest("a, button, input, textarea, select, summary, audio, video, [contenteditable]")
    if (e.key === "Escape") {
      if (inInteractive && !inActions) return
      e.preventDefault()
      e.stopPropagation()
      if (!archived) focusChatComposer(chat)
      else (document.activeElement as HTMLElement | null)?.blur?.()
      return
    }
    if (inInteractive) return
    if (e.key === "ArrowUp" || e.key === "ArrowDown" || e.key === "Home" || e.key === "End") {
      e.preventDefault()
      const idx = itemEntries.findIndex(x => x.key === it.key)
      if (idx < 0) return
      const nextIdx = e.key === "Home" ? 0
        : e.key === "End" ? itemEntries.length - 1
        : e.key === "ArrowUp" ? Math.max(0, idx - 1)
        : Math.min(itemEntries.length - 1, idx + 1)
      focusStreamItem(itemEntries[nextIdx]!.key)
      return
    }
    if (!e.ctrlKey && !e.metaKey && !e.altKey) {
      if (e.key === "Enter" || e.key === "r" || e.key === "R") {
        if (archived) return
        e.preventDefault()
        startReply(it)
        return
      }
      if (e.key === "c" || e.key === "C") {
        e.preventDefault()
        void doCopy(it)
        return
      }
      if (e.key === "q" || e.key === "Q") {
        if (archived) return
        e.preventDefault()
        const sel = readValidSelection("mouse")
        if (sel && citeAllowedInChat(chat, sel.source)) {
          citeCurrentSelection({ targetChat: chat, openComment: true, mode: "mouse" })
        } else {
          citeEntry(it)
        }
      }
    }
  }, [archived, chat, citeEntry, doCopy, focusStreamItem, itemEntries, startReply])

  const heldEntry = heldKey ? itemEntries.find(it => it.key === heldKey) : undefined
  const touchSelEntry = useMemo(() => {
    if (!touchCiteSel) return undefined
    if (touchCiteSel.source.message) {
      return itemEntries.find(it =>
        (it.kind === "msg" || it.kind === "line") && it.message.id === touchCiteSel.source.message
        || (it.kind === "quest" && it.history.some(h => h.id === touchCiteSel.source.message)),
      )
    }
    if (touchCiteSel.source.quest) {
      return itemEntries.find(it => it.kind === "quest" && it.quest.id === touchCiteSel.source.quest)
    }
    return undefined
  }, [touchCiteSel, itemEntries])
  const barEntry = heldEntry ?? touchSelEntry
  const heldInfo = heldEntry ? entryInfo(heldEntry) : (barEntry ? entryInfo(barEntry) : undefined)
  const showHoldBar = Boolean(heldEntry || touchCiteSel)

  // If a touch selection lies near the bottom where HoldBar sits, nudge the stream up so HoldBar never covers it.
  useEffect(() => {
    if (!touchCiteSel) return
    const raf = requestAnimationFrame(() => {
      const scroller = scrollRef.current
      const bar = scroller?.parentElement?.querySelector<HTMLElement>(".hold-bar")
      if (!scroller || !bar) return
      const barRect = bar.getBoundingClientRect()
      if (touchCiteSel.rect.bottom > barRect.top - 4) {
        scroller.scrollTop += Math.ceil(touchCiteSel.rect.bottom - barRect.top + 16)
      }
    })
    return () => cancelAnimationFrame(raf)
  }, [touchCiteSel?.sourceEl, touchCiteSel?.rect.bottom])

  const messagesRef = useRef(messages)
  const questsRef = useRef(quests)
  messagesRef.current = messages
  questsRef.current = quests

  // Register local `openCite` handler so tapping a cite chip jumps locally (preserving Back history).
  useEffect(() => registerCiteHandler(req => {
    const c = req.cite
    // Quest-page-only places (tasks, findings, changes, agent work) belong to QuestPage, not Chat.
    if (c.task || c.agent || c.change || (c.part && c.part !== "plan" && c.part !== "built")) return false
    if (roomId) {
      if (c.room !== roomId) return false
    } else {
      if (c.room) return false
      if (c.project && c.project !== projectId) return false
    }
    clearHold()
    cancelInFlight()
    clearJumpNotice()
    if (c.message) {
      const existing = messagesRef.current.find(x => x.id === c.message)
      if (existing && !passageStillInText(c.text, existing.text)) {
        req.resolve("gone")
        return true
      }
      const seq = ++nextJumpSeq.current
      setActiveJump({ key: c.message, seq, source: "cite", messageId: c.message, viaKeyboard: req.viaKeyboard, citeReq: req })
      return true
    }
    if (c.quest) {
      const q = questsRef.current.find(x => x.id === c.quest)
      const targetText = !q ? undefined
        : c.part === "plan" ? q.plan?.summary
        : c.part === "built" ? q.built
        : [q.title, q.plan?.summary, q.built].filter(Boolean).join("\n")
      if (q && !roomId && !passageStillInText(c.text, targetText)) {
        // Plan lists (assumed/risks/tests) and `look` live on the quest page, not the chat card.
        const questPageText = c.part === "plan"
          ? [...(q.plan?.assumed ?? []), ...(q.plan?.risks ?? []), ...(q.plan?.tests ?? [])].join("\n")
          : c.part === "built"
            ? q.look
            : undefined
        if (passageStillInText(c.text, questPageText)) return false
      }
      if (!q || !passageStillInText(c.text, targetText)) {
        req.resolve("gone")
        return true
      }
      const seq = ++nextJumpSeq.current
      setActiveJump({ key: `quest-${c.quest}`, seq, source: "cite", questId: c.quest, citePart: c.part, viaKeyboard: req.viaKeyboard, citeReq: req })
      return true
    }
    req.resolve("gone")
    return true
  }), [roomId, projectId, cancelInFlight, clearHold, clearJumpNotice])

  const citeVerified = useMemo(() => {
    if (!activeJump || activeJump.source !== "cite" || !activeJump.citeReq) return true
    const c = activeJump.citeReq.cite
    if (activeJump.messageId) {
      const m = messages.find(x => x.id === activeJump.messageId)
      return !!m && passageStillInText(c.text, m.text)
    }
    if (activeJump.questId) {
      const q = quests.find(x => x.id === activeJump.questId)
      if (!q) return false
      const targetText = activeJump.citePart === "plan" ? q.plan?.summary
        : activeJump.citePart === "built" ? q.built
        : [q.title, q.plan?.summary, q.built].filter(Boolean).join("\n")
      return passageStillInText(c.text, targetText)
    }
    return false
  }, [activeJump, messages, quests])

  // If a cite target is loaded in state but its words are gone, resolve "gone" immediately without scrolling.
  useEffect(() => {
    if (!activeJump || activeJump.source !== "cite" || !activeJump.citeReq || citeVerified) return
    const loadedDoc = activeJump.messageId
      ? messages.some(x => x.id === activeJump.messageId)
      : activeJump.questId ? quests.some(x => x.id === activeJump.questId) : true
    if (!loadedDoc) return
    const req = activeJump.citeReq
    setActiveJump(undefined)
    clearJumpNotice()
    req.resolve("gone")
  }, [activeJump, citeVerified, messages, quests, clearJumpNotice])

  const onOpenReply = useCallback((re: ReplyRef, viaKeyboard?: boolean) => {
    clearHold()
    cancelInFlight()
    clearJumpNotice()
    if (re.message) {
      const seq = ++nextJumpSeq.current
      setActiveJump({ key: re.message, seq, source: "reply", messageId: re.message, viaKeyboard })
      return
    }
    if (re.quest) {
      const seq = ++nextJumpSeq.current
      setActiveJump({ key: `quest-${re.quest}`, seq, source: "reply", questId: re.quest, viaKeyboard })
      return
    }
    showJumpNotice("gone", "That message is no longer here.", 4500)
  }, [cancelInFlight, clearHold, clearJumpNotice, showJumpNotice])

  const jumpTo = useCallback((id: string, type: "msg" | "quest") => {
    clearHold()
    cancelInFlight()
    clearJumpNotice()
    const seq = ++nextJumpSeq.current
    setActiveJump(
      type === "quest"
        ? { key: `quest-${id}`, seq, source: "gold", questId: id }
        : { key: id, seq, source: "gold", messageId: id },
    )
  }, [cancelInFlight, clearHold, clearJumpNotice])

  // Subscribe to `older` answers for in-flight jump requests (message `to` or quest `since`) and unread `since`.
  useEffect(() => onOlder(reply => {
    const unreadReq = inFlightUnread.current
    if (unreadReq && reply.key === unreadReq.scopeKey && reply.to === undefined && reply.since === unreadReq.since) {
      cancelInFlightUnread()
      if (reply.lost) {
        unreadOlderDoneRef.current = true
        setPlacingUnread(false)
        setUnreadOlderTick(t => t + 1)
        return
      }
      const off = onLive(() => {
        off()
        if (offUnreadFlush.current === off) offUnreadFlush.current = undefined
        unreadOlderDoneRef.current = true
        setUnreadOlderTick(t => t + 1)
      })
      offUnreadFlush.current = off
      return
    }
    const req = inFlight.current
    if (!req || reply.key !== req.scopeKey) return
    if (req.to !== undefined && reply.to !== req.to) return
    if (req.since !== undefined && reply.since !== req.since) return
    cancelInFlight()
    if (reply.lost) {
      const cur = activeJumpRef.current
      if (cur?.seq === req.seq && cur.citeReq) cur.citeReq.resolve("offline")
      setActiveJump(prev => (prev?.seq === req.seq ? undefined : prev))
      showJumpNotice("offline", "No connection. Could not load the original.", 4500)
      return
    }
    const off = onLive(() => {
      off()
      if (offFlush.current === off) offFlush.current = undefined
      if (req.questId) {
        setRevealedQuests(prev => {
          if (prev.has(req.questId!)) return prev
          const next = new Set(prev)
          next.add(req.questId!)
          return next
        })
      }
      setAnsweredSeq(req.seq)
    })
    offFlush.current = off
  }), [cancelInFlight, cancelInFlightUnread, showJumpNotice])

  // If the active jump target is not loaded yet, ask the server with `older` (or report gone/offline).
  useEffect(() => {
    if (!activeJump) { cancelInFlight(); return }
    if (streamHasTarget) {
      if (inFlight.current) cancelInFlight()
      return
    }
    if (fetchedSeq.current === activeJump.seq) return
    if (activeJump.source === "url" && live.state === "opening") return

    if (activeJump.questId && !activeJump.messageId) {
      const q = quests.find(x => x.id === activeJump.questId)
      if (!q) {
        fetchedSeq.current = activeJump.seq
        setActiveJump(undefined)
        if (activeJump.citeReq) activeJump.citeReq.resolve("gone")
        else showJumpNotice("gone", "That quest is no longer here.", 4500)
        return
      }
      if (live.state !== "open") {
        fetchedSeq.current = activeJump.seq
        setActiveJump(undefined)
        activeJump.citeReq?.resolve("offline")
        showJumpNotice("offline", "No connection. Could not load the original.", 4500)
        return
      }
      const sinceArg = Math.max(0, (q.at ?? 0) - 1)
      const before = messages.length ? Math.min(...messages.map(m => m.at)) : Date.now() + 1
      fetchedSeq.current = activeJump.seq
      cancelInFlight()
      const sent = order("older", roomId ? { room: roomId, before, since: sinceArg } : { project: projectId!, before, since: sinceArg })
      if (!sent) {
        setActiveJump(undefined)
        activeJump.citeReq?.resolve("offline")
        showJumpNotice("offline", "No connection. Could not load the original.", 4500)
        return
      }
      inFlight.current = { seq: activeJump.seq, scopeKey, since: sinceArg, questId: q.id, targetKey: activeJump.key }
      showJumpNotice("loading", "Loading earlier messages…")
      jumpTimeout.current = setTimeout(() => {
        if (inFlight.current?.seq !== activeJump.seq) return
        cancelInFlight()
        activeJump.citeReq?.resolve("offline")
        setActiveJump(prev => (prev?.seq === activeJump.seq ? undefined : prev))
        showJumpNotice("offline", "No connection. Could not load the original.", 4500)
      }, JUMP_TIMEOUT_MS)
      return
    }

    if (activeJump.messageId) {
      if (live.first[scopeKey]) {
        fetchedSeq.current = activeJump.seq
        setActiveJump(undefined)
        if (activeJump.citeReq) activeJump.citeReq.resolve("gone")
        else showJumpNotice("gone", "That message is no longer here.", 4500)
        return
      }
      if (live.state !== "open") {
        fetchedSeq.current = activeJump.seq
        setActiveJump(undefined)
        activeJump.citeReq?.resolve("offline")
        showJumpNotice("offline", "No connection. Could not load the original.", 4500)
        return
      }
      const before = messages.length ? Math.min(...messages.map(m => m.at)) : Date.now() + 1
      fetchedSeq.current = activeJump.seq
      cancelInFlight()
      const sent = order("older", roomId ? { room: roomId, before, to: activeJump.messageId } : { project: projectId!, before, to: activeJump.messageId })
      if (!sent) {
        setActiveJump(undefined)
        activeJump.citeReq?.resolve("offline")
        showJumpNotice("offline", "No connection. Could not load the original.", 4500)
        return
      }
      inFlight.current = { seq: activeJump.seq, scopeKey, to: activeJump.messageId, targetKey: activeJump.key }
      showJumpNotice("loading", "Loading earlier messages…")
      jumpTimeout.current = setTimeout(() => {
        if (inFlight.current?.seq !== activeJump.seq) return
        cancelInFlight()
        activeJump.citeReq?.resolve("offline")
        setActiveJump(prev => (prev?.seq === activeJump.seq ? undefined : prev))
        showJumpNotice("offline", "No connection. Could not load the original.", 4500)
      }, JUMP_TIMEOUT_MS)
    }
  }, [activeJump, streamHasTarget, live.state, live.first, scopeKey, roomId, projectId, quests, messages, cancelInFlight, showJumpNotice])

  // After `older` answered and flushed, if the target is still absent from the stream, report that it is gone.
  useEffect(() => {
    if (!activeJump || answeredSeq !== activeJump.seq || streamHasTarget) return
    const req = activeJump.citeReq
    setActiveJump(undefined)
    clearJumpNotice()
    if (req) {
      req.resolve("gone")
    } else {
      showJumpNotice(
        "gone",
        activeJump.questId && !activeJump.messageId ? "That quest is no longer here." : "That message is no longer here.",
        4500,
      )
    }
  }, [activeJump, answeredSeq, streamHasTarget, clearJumpNotice, showJumpNotice])

  const flash = useCallback((itemKey: string) => {
    clearTimeout(flashTimer.current)
    if (flashRaf.current !== undefined) cancelAnimationFrame(flashRaf.current)
    if (flashRaf2.current !== undefined) cancelAnimationFrame(flashRaf2.current)
    const alreadyLit = flashedRef.current === itemKey
    setFlashed(undefined)
    const lightUp = () => {
      flashRaf.current = undefined
      flashRaf2.current = undefined
      setFlashed(itemKey)
      flashTimer.current = setTimeout(() => setFlashed(prev => (prev === itemKey ? undefined : prev)), 2500)
    }
    if (alreadyLit) {
      flashRaf.current = requestAnimationFrame(() => {
        flashRaf2.current = requestAnimationFrame(lightUp)
      })
    } else {
      flashRaf.current = requestAnimationFrame(lightUp)
    }
  }, [])

  const onReached = useCallback((itemKey: string) => {
    cancelInFlight()
    setJumpFeedback(prev => (prev?.kind === "loading" ? undefined : prev))
    const jump = activeJumpRef.current
    if (jump && jump.source === "cite" && jump.key === itemKey && jump.citeReq) {
      const req = jump.citeReq
      const tryHighlight = (attempt: number) => {
        const root = streamInnerRef.current
        if (!root) {
          req.resolve("gone")
          return
        }
        let targetEl: HTMLElement | null = null
        if (req.cite.message) {
          const msgHost = root.querySelector<HTMLElement>(`[data-msg="${CSS.escape(req.cite.message)}"]`)
          targetEl = msgHost?.querySelector<HTMLElement>("[data-cite]") ?? msgHost
        } else if (req.cite.quest) {
          const qHost = root.querySelector<HTMLElement>(`[data-quest="${CSS.escape(req.cite.quest)}"]`)
          if (qHost) {
            const sources = [...qHost.querySelectorAll<HTMLElement>("[data-cite]")]
            if (req.cite.part) {
              targetEl = sources.find(el => readCiteSource(el)?.part === req.cite.part) ?? qHost
            } else {
              targetEl = sources.find(el => !readCiteSource(el)?.part) ?? qHost
            }
          }
        }
        if (targetEl && highlightPassageInElement(targetEl, req.cite.text, () => flash(itemKey))) {
          req.resolve("reached")
          if (jump.viaKeyboard) {
            setRovingKey(itemKey)
            itemRefs.current.get(itemKey)?.focus({ preventScroll: true })
          }
          return
        }
        // Retry once on the next frame in case a folded long message or quest fold just expanded.
        if (attempt === 0) {
          requestAnimationFrame(() => tryHighlight(1))
        } else {
          req.resolve("gone")
        }
      }
      requestAnimationFrame(() => tryHighlight(0))
      return
    }
    flash(itemKey)
    if (jump?.key === itemKey && jump.viaKeyboard) {
      setRovingKey(itemKey)
      itemRefs.current.get(itemKey)?.focus({ preventScroll: true })
    }
  }, [cancelInFlight, flash])

  useKeys(
    [
      {
        key: "g",
        label: "Jump to next item needing you",
        group: "Chat",
        run: () => {
          if (!gold.length) return false
          jumpTo(gold[0]!.targetId, gold[0]!.targetType)
        },
      },
      {
        key: "b",
        label: "Open quest board",
        group: "Chat",
        run: () => go(`${room ? "r" : "w"}/${room?.id ?? project!.id}/board`),
      },
    ],
    true,
  )

  const askOlder = () => {
    for (const id of full) {
      order("older", {
        ...(guest ? { room: id } : { project: id }),
        before: Math.min(...live.message.filter(m => (guest ? m.room : m.project) === id).map(m => m.at)),
      })
    }
  }

  const renderEntry = useCallback(
    (it: ChatStreamEntry) => {
      if (it.kind === "day") return <DayMark key={it.key} at={it.at} count={it.count} />
      if (it.kind === "fresh") {
        return (
          <FreshLine
            key={it.key}
            line={it.line}
            guest={guest}
            routine={!guest && it.line.routine ? live.routine.find(r => r.id === it.line.routine) : undefined}
          />
        )
      }
      if (it.kind === "away") {
        return <AwaySummary key={it.key} stats={it.stats} onJump={jumpTo} onDismiss={() => setAwayDismissed(true)} />
      }

      const info = entryInfo(it)
      const showTools = hoveredKey === it.key || focusedKey === it.key
      const isRoving = activeRovingKey === it.key
      const isHeld = heldKey === it.key
      const itemProps = {
        ref: (el: HTMLDivElement | null) => {
          if (el) itemRefs.current.set(it.key, el)
          else itemRefs.current.delete(it.key)
        },
        "data-item": it.key,
        "data-held": isHeld || undefined,
        tabIndex: isRoving ? 0 : -1,
        "aria-label": info.itemLabel,
        onMouseEnter: () => setHoveredKey(it.key),
        onMouseLeave: () => setHoveredKey(prev => (prev === it.key ? undefined : prev)),
        onFocus: () => { setRovingKey(it.key); setFocusedKey(it.key) },
        onBlur: (e: React.FocusEvent<HTMLDivElement>) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
            setFocusedKey(prev => (prev === it.key ? undefined : prev))
          }
        },
        onKeyDown: (e: KeyboardEvent<HTMLDivElement>) => onItemKeyDown(it, e),
      }
      const tools = showTools ? (
        <ItemActions
          canReply={!archived}
          replyLabel={info.replyLabel}
          copyLabel={info.copyLabel}
          onReply={() => startReply(it)}
          onCopy={() => void doCopy(it)}
        />
      ) : null
      const newRule = visitLineKey === it.key ? (
        <div className="new-line" data-new-line="" role="separator" aria-label="New since your last visit">
          <span>New since your last visit</span>
        </div>
      ) : null

      if (it.kind === "quest") {
        const p = projectById.get(it.quest.project)
        const tMap = titleByProject.get(it.quest.project)
        return (
          <Fragment key={it.key}>
            {newRule}
            <div
              {...itemProps}
              className="gchat-item gchat-item-quest"
              data-attached={it.attached || undefined}
              data-flash={flashed === it.key ? "true" : undefined}
            >
              {tools}
              <QuestLine
                q={it.quest}
                room={room}
                hideBuilt={it.hideBuilt}
                project={p}
                usualMap={usualByProject.get(it.quest.project)}
                etaModel={etaModelByProject.get(it.quest.project)}
                titleOf={tMap ? n => tMap.get(n) : undefined}
                history={it.history}
                latestLine={it.latestLine}
                focusedMsgId={flashed}
                revealMsgId={activeJump?.messageId}
                revealQuest={activeJump?.source === "cite" && activeJump.questId === it.quest.id && (activeJump.citePart === "built" || activeJump.citePart === "plan")}
              />
            </div>
          </Fragment>
        )
      }
      if (it.kind === "line") {
        const q = it.quest
        const p = q ? projectById.get(q.project) : undefined
        const tMap = q ? titleByProject.get(q.project) : undefined
        return (
          <Fragment key={it.key}>
            {newRule}
            <div
              {...itemProps}
              className="gchat-item gchat-item-line"
              data-msg={it.message.id}
              data-flash={flashed === it.key ? "true" : undefined}
            >
              {tools}
              <StateLine
                m={it.message}
                kind={it.lineKind}
                q={q}
                tasks={q ? tasksByQuest.get(q.id) ?? [] : []}
                project={p}
                titleOf={tMap ? n => tMap.get(n) : undefined}
                isLatest={it.isLatest}
                guest={guest}
                room={room}
              />
            </div>
          </Fragment>
        )
      }
      return (
        <Fragment key={it.key}>
          {newRule}
          <div
            {...itemProps}
            className={`gchat-item gchat-item-msg${info.isMine ? " gchat-item-me" : ""}${it.follows && !newRule ? " gchat-item-follows" : ""}`}
            data-msg={it.message.id}
            data-flash={flashed === it.key ? "true" : undefined}
          >
            {tools}
            <Message
              m={it.message}
              users={live.user}
              projects={live.project}
              quests={live.quest}
              media={live.media}
              messages={messages}
              meId={live.me?.id}
              names={named}
              room={room}
              follows={it.follows && !newRule}
              guest={guest}
              archived={archived}
              chat={chat}
              target={target}
              sentWishes={sentWishes}
              needsAnswer={it.needsAnswer}
              compactQuests={it.compactQuests}
              focused={flashed === it.message.id || (activeJump?.source === "cite" && activeJump.messageId === it.message.id)}
              onReplyAsk={() => (archived ? focusChatComposer(chat) : startReply(it))}
              onOpenReply={onOpenReply}
            />
          </div>
        </Fragment>
      )
    },
    [
      entryInfo,
      hoveredKey,
      focusedKey,
      activeRovingKey,
      heldKey,
      archived,
      visitLineKey,
      onItemKeyDown,
      startReply,
      doCopy,
      projectById,
      titleByProject,
      usualByProject,
      etaModelByProject,
      tasksByQuest,
      flashed,
      activeJump?.source,
      activeJump?.messageId,
      activeJump?.questId,
      activeJump?.citePart,
      room,
      guest,
      live.user,
      live.project,
      live.quest,
      live.media,
      live.routine,
      live.me?.id,
      messages,
      named,
      jumpTo,
      chat,
      target,
      sentWishes,
      onOpenReply,
    ],
  )

  return (
    <main className="chatpane gchat">
      <GodHead
        project={project}
        room={room}
        gods={gods}
        members={roomMembers}
        quests={quests}
        tasks={allTasks}
        usualMap={project ? usualByProject.get(project.id) : undefined}
        thinking={thinking}
        waiting={waiting}
        guest={guest}
        archived={archived}
        onBack={() => go("menu")}
        onBoard={() => go(`${room ? "r" : "w"}/${room?.id ?? project!.id}/board`)}
        onMap={project && !room && !guest ? () => go(`w/${project.id}`) : undefined}
        onSettings={room || !guest ? () => go(`${room ? "r" : "w"}/${room?.id ?? project!.id}/setup`) : undefined}
        actions={<FreshHeadActions project={project} room={room} guest={guest} archived={archived} openNotes={openNotes} />}
      />

      <OffscreenNeedsBar scrollRef={scrollRef} items={gold} onJump={item => jumpTo(item.targetId, item.targetType)} />

      <Scroll
        key={room?.id ?? project!.id}
        scrollRef={scrollRef}
        innerRef={streamInnerRef}
        chatKey={chatKey}
        count={stream.length}
        first={firstKey}
        last={lastKey}
        focus={activeJump && (activeJump.source !== "cite" || citeVerified) ? activeJump.key : undefined}
        focusSeq={activeJump?.seq ?? 0}
        onReached={onReached}
        placeUnreadSeq={placeUnreadSeq}
        placingUnread={placingUnread}
        onPlacedUnread={onPlacedUnread}
        unreadCount={reachedEndInVisit ? 0 : (visitNew?.count ?? 0)}
        onUserScroll={onUserScroll}
        onToEnd={onToEnd}
        hasItems={itemEntries.length > 0}
        hasNewLine={Boolean(visitLineKey)}
        touchCite={Boolean(touchCiteSel)}
        overlay={
          <>
            {showHoldBar && (
              <HoldBar
                who={heldInfo?.who ?? touchCiteSel?.source.where ?? "Selected passage"}
                preview={touchCiteSel ? replySnippet(touchCiteSel.text, 80) : heldInfo?.preview}
                canCite={Boolean(touchCiteSel)}
                citeLabel={touchCiteSel?.source.where ? `Cite selected passage from ${touchCiteSel.source.where}` : "Cite selected passage"}
                onCitePointerDown={() => pinCiteSelection()}
                onCite={() => {
                  citeCurrentSelection({ targetChat: chat, openComment: false, mode: "touch" })
                  clearHold()
                }}
                canReply={!archived && Boolean(barEntry)}
                canCopy={Boolean(barEntry)}
                replyLabel={heldInfo?.replyLabel ?? "Reply"}
                copyLabel={heldInfo?.copyLabel ?? "Copy"}
                onReply={() => { if (barEntry) startReply(barEntry) }}
                onCopy={() => { if (barEntry) void doCopy(barEntry) }}
              />
            )}
            <JumpNotice feedback={jumpFeedback} />
            <CopyNotice feedback={copyFeedback} />
          </>
        }
        older={
          hiddenBefore
            ? () => {
                setShowBefore(true)
                if (!localBefore) askOlder()
              }
            : full.length ? askOlder : undefined
        }
      >
        {!stream.length && (
          <div className="gchat-hello">
            <SigilFrame src={mark} kind={room ? "room" : "workspace"} tone="run" size={56} />
            <h2>{title}</h2>
            <p>
              {room
                ? gods.length > 1
                  ? "Write to the people here, or name a God with @ to ask it for something."
                  : "Write here. Everybody in the room reads it, and the God listens."
                : "I am the God of this workspace. Tell me what you need, and I make quests of it."}
            </p>
          </div>
        )}

        <StreamRows entries={stream} renderEntry={renderEntry} />

        <Speaking project={project?.id} room={room} users={live.user} projects={live.project} meId={live.me?.id} />
        <Working thinking={thinking} typing={typing} room={room} guest={guest} />
      </Scroll>

      {archived ? (
        <>
          <Outbox chat={chat} open={live.state === "open"} />
          <div className="archived-bar" role="status">
            <p>
              {room
                ? "This room is archived. Nobody can write here. Quests that were under way go on."
                : "This workspace is archived. Nothing runs."}
            </p>
            {!guest && (
              <Button
                kind="main"
                onClick={() => order(room ? "room" : "project", { id: room ? room.id : project!.id, archived: false })}
              >
                Bring it back
              </Button>
            )}
          </div>
        </>
      ) : (
        <Composer
          chat={chat}
          target={target}
          names={names}
          speech={live.speech}
          open={live.state === "open"}
          placeholder={!room ? `Write to ${title}` : gods.length > 1 ? `@${gods[0]!.name} asks its God` : "Write here"}
          onTyping={
            room
              ? () => {
                  if (Date.now() - typed.current > 2000 && live.state === "open") {
                    typed.current = Date.now()
                    order("typing", { room: room.id })
                  }
                }
              : undefined
          }
        />
      )}

      <TipAnnouncer />
    </main>
  )
}
