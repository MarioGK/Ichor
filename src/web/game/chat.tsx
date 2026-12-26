/**
 * Game-HUD chat components for a God (v2).
 * Exports composable building blocks:
 *   GodHead, NeedsBar, DayMark, Message, StateLine, QuestLine, QuestLineView,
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
import { sends } from "../device.ts"
import { badge, eta, line, say, shownQuestions, steps, usual, whoLabel, type ActionWhat, type QuestEta, type Status, type Usual, canBeFirst } from "../../status.ts"
import { parseBlocks } from "../../blocks.ts"
import { visibleMarkdown } from "../../cite.ts"
import { provenCount, provenRows } from "../../proven.ts"
import { snippet as replySnippet } from "../../reply.ts"
import { RetryNote } from "./note-retry.tsx"
import { isOwner } from "../../rights.ts"
import type { Fresh, Leader, Media, Message as MessageDoc, Project, Quest, ReplyRef, Routine, Run, SavedFile, Settings, Task, Todo, User } from "../../types.ts"
import { counts, formatCountLine, liveCounts, needsLabel, type ScopeCounts } from "../counts.ts"
import { FirstWishes } from "../add.tsx"
import { MessageBlocks } from "../blocks.tsx"
import { freshNote } from "../../fresh-notes.ts"
import { freshChat, type FreshView } from "./fresh-chat.ts"
import {
  clearActiveHighlight,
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
import { citeLabel } from "../cite-label.ts"
import { attachMarked, Composer, focusComposer as focusChatComposer, Outbox, setReply } from "../composer.tsx"
import { Dictation, notifySent, useQuestVoice } from "../dictation.tsx"
import { useKeptText } from "../kept-text.ts"
import { feel } from "../effects/feel.ts"
import { FileAttachment } from "../filecard.tsx"
import { WentLine, type QuestRunEntry } from "../voice-message.tsx"
import { FreshHeadActions, FreshLine } from "../fresh.tsx"
import { ReportView } from "../report.tsx"
import { currentMark, onLive, onMark, onOlder, order, useAllTasks, useLeader, useLive, useProjectArchived, useRole, useTasks } from "../live.ts"
import { useWithMine } from "../mine.ts"
import type { Target } from "../outbox.ts"
import { useSaying, wasSaid } from "../saying.ts"
import { agentHref as internalAgentHref, godTurnHref } from "../places.ts"
import { isBehind, shortModel } from "../promises.tsx"
import { CopyNotice, copyTextForMessage, copyTextForQuest, copyToClipboard, draftReplyForMessage, draftReplyForQuest, HoldBar, isMine, ItemActions, JumpNotice, messageAuthor, ReplyQuote, useTouchHold, type CopyFeedback, type JumpFeedback } from "../reply.tsx"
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
import { where } from "../where.ts"
import { summarizeTodoLines, todoLineLabel, wakeTodoTitle } from "../todo.tsx"
import { useJumpSeq } from "./search.tsx"
import { ChatModels, LimitModels, useLimitNames } from "../model-places.tsx"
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
import { questGlance, type EtaModel } from "./glance.ts"
import { QuestionCard } from "./question.tsx"
import { GoLiveCard } from "./golive.tsx"
import {
  Button,
  FirstMark,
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
  useSlowClock,
  type Eta,
  type GodGlance,
  type Move,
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

/** Validates an optional internal Ichor agent link. Never allows external links. */
function safeInternalAgentHref(href?: string): string | undefined {
  if (!href) return undefined
  return href.startsWith("#") || href.startsWith("/") ? href : undefined
}

// ==========================================================================
// STREAM BUILDER & GOLD ITEMS
// ==========================================================================

export type ChatStreamEntry =
  | { kind: "day"; key: string; at: number; count: number }
  | { kind: "fresh"; key: string; at: number; line: Fresh }
  | { kind: "todo-line"; key: string; at: number; message: MessageDoc }
  | { kind: "todo-wake"; key: string; at: number; message: MessageDoc }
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
  kind: "ask" | "unread" | "quest"
  label: string
  detail: string
  targetId: string
  targetType: "msg" | "quest"
  url?: string
  quest?: Quest
  message?: MessageDoc
}

/** Whether the God asks the one who looks. `mine` are the ids of the owner, when that is who looks: what the God asks nobody by name is for the owner. */
const asksMe = (m: MessageDoc, meId: string | undefined, mine?: ReadonlySet<string>) =>
  m.from === "god" && !!m.asks && !stateLineKind(m) && (m.to ? m.to === meId || !!mine?.has(m.to) : !!mine)
/** The ids of the owner, when it is the owner who looks. */
export const ownerIds = (me: Pick<User, "role"> | undefined, users: readonly User[]): ReadonlySet<string> | undefined =>
  isOwner(me) ? new Set(users.filter(u => u.role === "owner").map(u => u.id)) : undefined
const OWNER: ReadonlySet<string> = new Set(["owner"])

function fallbackCountUsers(
  users: readonly User[] | undefined,
  ownerCall: boolean,
  mine: ReadonlySet<string> | undefined,
  meId: string | undefined,
): readonly User[] | undefined {
  if (users) return users
  if (ownerCall) {
    const ids = [...new Set([...(mine ?? []), ...(meId ? [meId] : [])])]
    return ids.map(id => ({ id, name: "", email: "", role: "owner" as const, at: 0 }))
  }
  return meId ? [{ id: meId, name: "", email: "", role: "guest" as const, at: 0 }] : undefined
}

export function collectGoldItems(opts: {
  messages: readonly MessageDoc[]
  quests: readonly Quest[]
  projects: readonly Project[]
  tasks?: readonly Task[]
  users?: readonly User[]
  settings?: Settings
  guest: boolean
  meId?: string
  mine?: ReadonlySet<string>
  now?: number
  scope?: ScopeCounts
}): GoldItem[] {
  const { messages, quests, projects, tasks, users, settings, guest, meId, now, scope } = opts
  if (guest) return []
  const mine = "mine" in opts ? opts.mine : OWNER
  const ownerCall = mine !== undefined
  const memberId = !ownerCall ? meId : undefined
  const resolved = scope ?? counts({
    projects,
    quests,
    tasks: tasks ?? [],
    messages,
    users: fallbackCountUsers(users, ownerCall, mine, meId),
    settings,
    guest: false,
    owner: ownerCall,
    ...(memberId ? { member: memberId } : {}),
    now,
  }).all
  const msgById = new Map(messages.map(m => [m.id, m]))
  const askMsgByQuestion = new Map<string, MessageDoc>()
  for (const m of messages) if (m.question) askMsgByQuestion.set(m.question, m)
  const questById = new Map(quests.map(q => [q.id, q]))
  const asks: { at: number; item: GoldItem }[] = []
  const unreads: { at: number; item: GoldItem }[] = []
  const questItems: { at: number; item: GoldItem }[] = []

  for (const n of resolved.needs) {
    if (n.kind === "money") continue
    if (n.kind === "question" && n.message) {
      const m = msgById.get(n.message)
      asks.push({
        at: m?.at ?? n.at,
        item: {
          id: `ask-${n.message}`,
          kind: "ask",
          label: (m ? firstSentenceOf(m.text, 78) : "") || n.title || "The God asked a question",
          detail: "Waiting for your reply",
          targetId: n.message,
          targetType: "msg",
          url: n.url,
          ...(m && { message: m }),
        },
      })
    } else if (n.kind === "unread" && n.message) {
      const m = msgById.get(n.message)
      unreads.push({
        at: m?.at ?? n.at,
        item: {
          id: `unread-${n.message}`,
          kind: "unread",
          label: (m ? firstSentenceOf(m.text, 78) : "") || n.title || "Could not read your message",
          detail: "Could not read your message",
          targetId: n.message,
          targetType: "msg",
          url: n.url,
          ...(m && { message: m }),
        },
      })
    } else if (n.quest) {
      const q = questById.get(n.quest)
      const openQs = q ? shownQuestions(q, now) : []
      const isQuestionOnly = !!q && !q.wants && q.state !== "asking" && q.state !== "push?" && q.state !== "stuck" && openQs.length > 0
      const actionHint =
        q?.wants || n.kind === "model" ? "Choose a model"
        : q?.state === "asking" || n.kind === "plan" ? "Review plan and press Go"
        : q?.state === "push?" || n.kind === "ready" ? "Ready to ship"
        : q?.state === "stuck" || n.kind === "stuck" ? "Stuck, needs a decision"
        : openQs.length > 0
          ? (openQs.length > 1
            ? `${openQs.length} questions waiting for your answer`
            : `${whoLabel(openQs[0]!.who, openQs[0]!.task)} asks you something`)
        : n.kind === "question" ? (n.body || "Waiting for your answer")
        : n.kind === "owner" ? "Waiting on you"
        : "Stuck, needs a decision"
      const askMsg = isQuestionOnly ? askMsgByQuestion.get(openQs[0]!.id) : undefined
      questItems.push({
        at: q?.at ?? n.at,
        item: {
          id: `q-${n.quest}`,
          kind: "quest",
          label: q ? `#${q.n} ${q.title}` : n.title,
          detail: actionHint,
          targetId: askMsg ? askMsg.id : n.quest,
          targetType: askMsg ? "msg" : "quest",
          url: n.url,
          ...(q && { quest: q }),
          ...(askMsg && { message: askMsg }),
        },
      })
    }
  }

  asks.sort((a, b) => b.at - a.at)
  unreads.sort((a, b) => b.at - a.at)
  questItems.sort((a, b) => b.at - a.at)
  return [...asks, ...unreads, ...questItems].map(x => x.item)
}

export function buildChatStream(opts: {
  messages: readonly MessageDoc[]
  quests: readonly Quest[]
  projects: readonly Project[]
  tasks?: readonly Task[]
  users?: readonly User[]
  settings?: Settings
  /** The "Fresh start" lines that show. */
  fresh?: readonly Fresh[]
  since?: number
  freshView?: FreshView
  guest?: boolean
  meId?: string
  mine?: ReadonlySet<string>
  focus?: string
  revealedQuests?: ReadonlySet<string>
  now?: number
  scope?: ScopeCounts
}): { stream: ChatStreamEntry[]; gold: GoldItem[]; cut: number; localBefore: boolean; decisionJump: boolean } {
  const {
    projects,
    tasks,
    users,
    settings,
    since = 0,
    guest = false,
    meId,
    focus,
    revealedQuests,
    now,
    scope,
  } = opts
  const mineOpt = !guest && "mine" in opts ? { mine: opts.mine } : {}
  const mine = guest ? undefined : "mine" in opts ? opts.mine : OWNER
  const view = opts.freshView && freshChat(opts.messages, opts.quests, opts.fresh ?? [], since, !guest, !!mine, opts.freshView)
  const { messages, quests, fresh = [] } = view ?? opts
  const cut = view?.cut ?? 0
  const questById = new Map(quests.map(q => [q.id, q]))
  const gold = collectGoldItems({ messages, quests, projects, tasks, users, settings, guest, meId, ...mineOpt, now, scope })
  const unansweredAskIds = new Set(gold.filter(g => g.kind === "ask").map(g => g.targetId))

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
    | { kind: "todo-line"; at: number; id: string; message: MessageDoc }
    | { kind: "todo-wake"; at: number; id: string; message: MessageDoc }
    | { kind: "msg"; at: number; id: string; message: MessageDoc }
    | { kind: "orphan-line"; at: number; id: string; message: MessageDoc; lineKind: StateLineKind }
    | { kind: "quest"; at: number; id: string; quest: Quest; history: MessageDoc[]; latestLine?: { message: MessageDoc; kind: StateLineKind } }

  const base: Base[] = fresh.map(f => ({ kind: "fresh", at: f.at, id: f.id, line: f }))
  for (const m of sortedMsgs) {
    if (foldedMsgIds.has(m.id)) continue
    if (m.todos?.length) {
      if (!guest && mine !== undefined) base.push({ kind: "todo-line", at: m.at, id: m.id, message: m })
      continue
    }
    if (m.todo) {
      if (!guest && mine !== undefined) base.push({ kind: "todo-wake", at: m.at, id: m.id, message: m })
      continue
    }
    const lk = stateLineKind(m)
    if (lk) base.push({ kind: "orphan-line", at: m.at, id: m.id, message: m, lineKind: lk })
    else base.push({ kind: "msg", at: m.at, id: m.id, message: m })
  }

  for (const q of quests) {
    const history = foldedByQuest.get(q.id) ?? []
    const latest = latestLineByQuest.get(q.id)
    const latestAt = history.length ? history[history.length - 1]!.at : (q.at ?? Number.MAX_SAFE_INTEGER)
    if (!history.length && !view?.pending.has(q.id)) {
      if (latestAt < cut || (latestAt < since && !revealedQuests?.has(q.id))) continue
    }
    base.push({ kind: "quest", at: latestAt, id: q.id, quest: q, history, latestLine: latest })
  }

  // Carried decisions follow the divider. Only grouping and ordering use its
  // date, so read marks and the cards themselves keep their original times.
  const placedAt = (b: Base) => Math.max(cut, b.at)
  base.sort((a, b) => placedAt(a) - placedAt(b) || Number(b.kind === "fresh") - Number(a.kind === "fresh")
    || a.at - b.at || a.id.localeCompare(b.id))

  const dayCounts = new Map<string, number>()
  for (const b of base) {
    if (b.at === Number.MAX_SAFE_INTEGER || b.kind === "fresh" || b.kind === "todo-line") continue
    const ds = new Date(placedAt(b)).toDateString()
    dayCounts.set(ds, (dayCounts.get(ds) ?? 0) + 1)
  }

  const out: ChatStreamEntry[] = []
  let prevDay = ""
  let prevBubble: MessageDoc | undefined

  for (const b of base) {
    const dayStr = b.at !== Number.MAX_SAFE_INTEGER ? new Date(placedAt(b)).toDateString() : ""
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

    if (b.kind === "todo-line") {
      // A to-do change line must not break bubble grouping.
      out.push({ kind: "todo-line", key: b.message.id, at: b.at, message: b.message })
    } else if (b.kind === "todo-wake") {
      out.push({ kind: "todo-wake", key: b.message.id, at: b.at, message: b.message })
      prevBubble = undefined
    } else if (b.kind === "quest") {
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
      const qForMsg = m.question && m.quest ? questById.get(m.quest) : undefined
      const needsAnswer = qForMsg
        ? !guest && (() => {
            if (qForMsg.state === "delivered" || qForMsg.state === "stopped") return false
            const qn = qForMsg.questions?.find(x => x.id === m.question)
            return !!qn && qn.state === "open"
          })()
        : unansweredAskIds.has(m.id) || (focus === m.id && asksMe(m, meId, mine))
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

  return { stream: out, gold, cut, localBefore: !!view?.localBefore, decisionJump: !!view?.decisionJump }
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
  total,
  onJump,
  className,
}: {
  scrollRef: RefObject<HTMLDivElement | null>
  items: readonly GoldItem[]
  /** Total needs-you count for this chat from src/web/counts.ts (scope.needsYou). */
  total?: number
  onJump: (item: GoldItem) => void
  className?: string
}) {
  const offscreen = useOffscreenGold(scrollRef, items)
  return <NeedsBar items={offscreen} total={total ?? items.length} onJump={onJump} className={className} />
})

// ==========================================================================
// 1. GOD HEAD — One compact row on phone, developer details in Sheet on tap
// ==========================================================================

export type GodHeadMember = { id: string; name: string; here?: boolean; isMe?: boolean }

export type GodHeadProps = {
  project?: Project
  gods: Project[]
  projects?: Project[]
  members?: GodHeadMember[]
  quests: Quest[]
  tasks?: Task[]
  messages?: MessageDoc[]
  users?: User[]
  leaders?: Leader[]
  routines?: Routine[]
  settings?: Settings
  countsScope?: ScopeCounts
  usualMap?: Usual
  thinking: { project: Project; run: Run }[]
  /** Deprecated: counts come from src/web/counts.ts. Kept optional only for caller compatibility. */
  waiting?: number
  guest?: boolean
  archived?: boolean
  glance?: GodGlance
  onBack: () => void
  onBoard: () => void
  /** Opens the map of the workspace. */
  onMap?: () => void
  onSettings?: () => void
  onSelectStat?: (stat: Stat) => void
  /** Buttons at the end, instead of the settings button. */
  actions?: ReactNode
  now?: number
}

export const GodHead = memo(function GodHead({
  project,
  gods,
  projects: allProjectsProp,
  members = [],
  quests,
  tasks = [],
  messages,
  users,
  leaders,
  routines,
  settings,
  countsScope,
  usualMap,
  thinking,
  guest = false,
  archived = false,
  onBack,
  onBoard,
  onMap,
  onSettings,
  onSelectStat,
  actions,
  now: overrideNow,
}: GodHeadProps) {
  const [infoOpen, setInfoOpen] = useState(false)
  const etaNow = useSlowClock(overrideNow)
  const title = project?.name ?? "Ichor"
  const activeRun = thinking[0]?.run
  const shared = members.length > 1

  const scope = useMemo<ScopeCounts>(() => {
    if (countsScope) return countsScope
    const projects = allProjectsProp ?? (gods.length ? gods : (project ? [project] : []))
    const c = counts({
      projects,
      quests,
      tasks,
      messages,
      users,
      leaders,
      routines,
      settings,
      guest,
      now: overrideNow,
    })
    return project ? c.forProject(project.id) : c.all
  }, [countsScope, allProjectsProp, gods, project, quests, tasks, messages, users, leaders, routines, settings, guest, overrideNow])

  const resolvedUsual = useMemo<Usual | undefined>(() => {
    if (usualMap) return usualMap
    if (guest || archived || !project) return undefined
    return usual(quests, tasks, project.id, { live: !!project.live })
  }, [usualMap, guest, archived, project, quests, tasks])

  const nextEta = useMemo<QuestEta | undefined>(() => {
    if (guest || archived || !scope.runningQuests.length) return undefined
    let best: QuestEta | undefined
    const byProj = new Map<string, Usual>()
    for (const q of scope.runningQuests) {
      const p = q.project === project?.id ? project : gods.find(g => g.id === q.project)
      let u = q.project === project?.id ? resolvedUsual : byProj.get(q.project)
      if (!u) {
        u = usual(quests, tasks, q.project, { live: !!p?.live })
        byProj.set(q.project, u)
      }
      const est = eta(q, tasks, u, { now: etaNow, live: !!p?.live, guest, archived })
      if (est?.known && est.short && (!best || est.middle < best.middle)) best = est
    }
    return best
  }, [guest, archived, scope.runningQuests, project, gods, resolvedUsual, quests, tasks, etaNow])

  const runningCount = scope.running
  const waitingCount = scope.waiting
  const needsCount = guest || archived ? 0 : scope.needsYou
  const headTone: Tone = archived
    ? "wait"
    : needsCount > 0
      ? "you"
      : thinking.length > 0 || runningCount > 0
        ? "run"
        : "calm"

  // Who else has this chat open. It stands beside the name, since the line below speaks of the work as soon as there is some.
  const others = members.filter(m => m.here && !m.isMe)
  const hereText = others.length ? `${others.map(m => m.name).join(", ")} ${others.length === 1 ? "is" : "are"} here too` : ""

  const reading = !archived && thinking.length ? (shared ? "The God is reading" : "Reading your note") : ""
  const separator = " · "
  const countLine = archived ? "" : formatCountLine({ ...scope, needsYou: needsCount }, { sep: separator })
  const tones: Tone[] = []
  if (needsCount) tones.push("you")
  if (runningCount) tones.push("run")
  if (waitingCount) tones.push("wait")
  const nextLive = tones.length === 1 && runningCount > 0 ? nextEta?.short : undefined
  const summaryLine = archived ? "Archived"
    : nextLive ? `${countLine}, next live in ${nextLive}`
    : countLine || reading || (others.length === 1 ? `${others[0]!.name} is here too`
      : others.length ? `${others.length} others are here` : "Ready")
  const mixed = !archived && tones.length > 1
  const wideLine = mixed || !!nextLive
  const lineTone = archived || mixed ? undefined : tones[0] ?? (reading ? "run" : undefined)

  // Developer numbers (inline on desktop, in Sheet on phone tap; hidden for guests).
  const devChips = useMemo(() => {
    if (guest) return []
    const primary = project ?? gods[0]
    const srv = serverSummary(primary, activeRun)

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
        tip: runningCount > 0 ? `${runningCount} ${runningCount === 1 ? "quest" : "quests"} running.` : "No quests running.",
        tone: runningCount > 0 ? "run" : "calm",
        action: onBoard,
      },
      {
        key: "waiting",
        name: "Waiting",
        value: String(waitingCount),
        tip: waitingCount > 0 ? `${waitingCount} ${waitingCount === 1 ? "quest" : "quests"} waiting.` : "No quests waiting.",
        tone: waitingCount > 0 ? "wait" : "calm",
        action: onBoard,
      },
      {
        key: "needs",
        name: "Needs you",
        value: String(needsCount),
        tip: needsCount > 0 ? `${needsLabel(needsCount)}.` : "Nothing needs you.",
        tone: needsCount > 0 ? "you" : "calm",
        action: onBoard,
      },
    ]
    if (nextEta?.short) {
      chips.push({
        key: "eta",
        name: "ETA",
        value: nextEta.short,
        tip: nextEta.text,
        tone: "run",
        action: onBoard,
      })
    }
    return chips
  }, [guest, project, gods, activeRun, nextEta, runningCount, waitingCount, needsCount, onSettings, onBoard])

  const logoId = project?.logo?.show?.id
  const canOpenSheet = !guest
  const godBeingLevel = useMemo(
    () => Math.min(5, Math.max(1, Math.floor(quests.filter(q => q.state === "delivered").length / 10) + 1)),
    [quests],
  )
  const godBeingState = thinking.length > 0 || runningCount > 0 ? "working" : "resting"

  return (
    <>
      <header className="gchat-head" data-tone={headTone} data-wide={wideLine || undefined}>
        <button
          type="button"
          className="gchat-icon-btn gchat-back"
          aria-label="All Gods"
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
          aria-label={`${title}, ${summaryLine}${reading && countLine ? `, ${reading}` : ""}${hereText && !summaryLine.includes(" here") ? `, ${hereText}` : ""}${canOpenSheet ? ". Tap for details" : ""}`}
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
                kind="leader"
                being={project?.name ?? "ichor"}
                beingState={godBeingState}
                level={godBeingLevel}
                tone={godBeingState === "working" ? "run" : "calm"}
                size={34}
                active={thinking.length > 0 || runningCount > 0}
              />
            )}
          </span>

          <span className="gchat-head-who">
            <span className="gchat-head-title-row">
              <h1 className="gchat-head-title">{title}</h1>
              {canOpenSheet && <Glyph name="down" size={12} className="gchat-head-chev" />}
              {hereText && <span className="gchat-here" title={hereText}>
                {others.slice(0, 2).map(m => <span key={m.id} className="gchat-here-one"><b aria-hidden="true">{[...m.name][0]?.toUpperCase()}</b><span>{m.name.split(/\s+/)[0]}</span></span>)}
                {others.length > 2 && <span className="gchat-here-more">+{others.length - 2}</span>}
              </span>}
            </span>
            <span className="gchat-head-line" data-tone={lineTone}>
              {mixed ? countLine.split(separator).map((label, i) => (
                <Fragment key={tones[i]}>{i > 0 && separator}<span data-tone={tones[i]}>{label}</span></Fragment>
              )) : summaryLine}
            </span>
          </span>
        </button>

        {!guest && <ChatModels project={project} gods={gods} archived={archived} />}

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

          {actions ?? (!guest && onSettings && (
            <button
              type="button"
              className="gchat-icon-btn"
              aria-label="Settings of the workspace"
              title="Workspace settings"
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
          {shared && (
            <div className="gchat-members" aria-label="People">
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
  /** Shared total from src/web/counts.ts (scope.needsYou) so the gold badge always matches every other page even when some items are on screen. */
  total?: number
  onJump: (item: GoldItem) => void
  className?: string
}

export const NeedsBar = memo(function NeedsBar({ items, total, onJump, className }: NeedsBarProps) {
  const [idx, setIdx] = useState(0)
  const safeIdx = items.length ? idx % items.length : 0
  const current = items[safeIdx]

  if (!current || (total !== undefined && total <= 0)) return null

  const badgeFull = total !== undefined ? needsLabel(total) : "Needs you"
  const position = `${safeIdx + 1} of ${items.length} off screen`
  const action = current.kind === "ask" ? "Answer" : current.kind === "unread" ? "Open" : "Jump"

  return (
    <div className={`gchat-needs-bar${className ? ` ${className}` : ""}`} role="region" aria-label="Waiting for you">
      <span className="gchat-needs-badge" aria-label={badgeFull}>
        <Glyph name="you" size={12} />
        <span className="gchat-needs-badge-full">{badgeFull}</span>
        {total !== undefined && (
          <span className="gchat-needs-badge-short" aria-hidden="true">{total}</span>
        )}
      </span>
      <div className="gchat-needs-copy">
        <span className="gchat-needs-label">{current.label}</span>
      </div>
      <div className="gchat-needs-controls">
        {items.length > 1 && (
          <button
            type="button"
            className="gchat-needs-step"
            aria-label={`Next item (currently ${position})`}
            onClick={e => {
              feel("switch", { el: e.currentTarget })
              const next = (safeIdx + 1) % items.length
              setIdx(next)
              onJump(items[next]!)
            }}
          >
            <Glyph name="down" size={16} />
          </button>
        )}
        <button
          type="button"
          className="gchat-needs-btn"
          aria-label={`${action}: ${current.label} (${position})`}
          onClick={e => {
            feel("open", { el: e.currentTarget })
            onJump(current)
          }}
        >
          <span>{action}</span>
          <Glyph name="next" size={13} />
        </button>
      </div>
    </div>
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

export function Attachment({
  id,
  media,
  messageText,
  wentLine,
  onMark,
  questRuns,
}: {
  id: string
  media?: Media
  messageText?: string
  wentLine?: string
  onMark?: (file: File) => true | string | Promise<true | string>
  questRuns?: readonly QuestRunEntry[]
}) {
  return <FileAttachment id={id} media={media} messageText={messageText} wentLine={wentLine} questRuns={questRuns} onMark={onMark} />
}

// ==========================================================================
// 6. MESSAGE — Smart long-wish folding, gold asks, small outcome signs
// ==========================================================================

function QuestAnchor({ q, guest, children, className }: { q: Quest; guest: boolean; children: ReactNode; className?: string }) {
  return guest ? <span className={className}>{children}</span> : <a className={className} href={`#${questPath(q)}`}>{children}</a>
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
    case "stopped": return { text: q.joined !== undefined ? "Joined" : q.undo ? "Taken back" : "Stopped", tone: "calm" }
    case "stuck": return { text: "Stuck", tone: "bad" }
    default: return { text: badge(q, { guest }), tone: "calm" }
  }
}

export function MessageOutcome({
  m,
  ownerNote = false,
  projects,
  quests,
  guest,
  reading,
}: {
  m: MessageDoc
  ownerNote?: boolean
  projects: readonly Project[]
  quests: readonly Quest[]
  guest: boolean
  reading?: boolean
}) {
  const p = projects.find(x => x.id === m.project)
  if (m.state === "failed") {
    if (ownerNote && !guest && p && !p.archived && !reading && !p.reading?.includes(m.id)
      && m.note === "open" && !m.habit && !m.todo && !m.wake && !m.back && !m.hops && !m.other) {
      return <RetryNote key={m.id + ":" + (m.retrySeq ?? 0)} note={m} />
    }
    return (
      <span className="gchat-signs">
        <span className="gchat-sign" data-tone="bad">
          <Glyph name="close" size={11} />
          <span>Not answered</span>
        </span>
      </span>
    )
  }

  const run = [p?.god, p?.memberGod].find(r => r && !r.ended) ?? p?.god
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
        <QuestAnchor q={q} guest={guest} className="gchat-sign">
          <span>{numLabel}</span>
        </QuestAnchor>
        <QuestAnchor q={q} guest={guest} className="gchat-sign">
          <span
            className={`gchat-sign-dot${st.pulse ? " gchat-sign-pulse" : ""}`}
            style={{ color: st.tone === "you" ? "var(--gold)" : st.tone === "run" || st.live ? "var(--blood-bright)" : "currentColor" }}
            aria-hidden="true"
          />
          <span>{st.text}</span>
        </QuestAnchor>
        {also.map(({ o, kind }) => (
          <QuestAnchor key={o.id} q={o} guest={guest} className="gchat-sign">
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

/** What agents say is for the owner alone, so a member gets no link to it. Without anybody it is a page that is shown for a check. */
const useInside = () => { const role = useRole(); return !role || role === "owner" }

export type MessageProps = {
  m: MessageDoc
  users: readonly User[]
  projects: readonly Project[]
  quests: readonly Quest[]
  media: readonly Media[]
  messages?: readonly MessageDoc[]
  meId?: string
  names?: string[]
  follows?: boolean
  guest?: boolean
  archived?: boolean
  chat?: string
  target?: (text: string) => Target
  sentWishes?: ReadonlySet<string>
  needsAnswer?: boolean
  focused?: boolean
  reading?: boolean
  connected?: boolean
  wrong?: string
  compactQuests?: readonly string[]
  defaultExpanded?: boolean
  onAnswerQuestion?: (questId: string, questionId: string, text: string) => boolean
  onReplyAsk?: (m: MessageDoc) => void
  /** Puts a marked picture on the message being written. */
  onMark?: (file: File) => true | string | Promise<true | string>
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
  follows = false,
  guest = false,
  archived = false,
  chat,
  target,
  sentWishes,
  needsAnswer = false,
  focused = false,
  reading = false,
  connected = true,
  wrong,
  compactQuests,
  defaultExpanded = false,
  onAnswerQuestion,
  onReplyAsk,
  onMark,
  onOpenReply,
}: MessageProps) {
  const inside = useInside()
  const god = m.from === "god"
  const user = god ? undefined : users.find(u => u.id === m.by)
  const fromProject = projects.find(p => p.id === m.by)
  const mine = !fromProject && isMine(m, meId, users)
  const author = fromProject
    ? `The God of ${fromProject.name}`
    : god
      ? "God"
      : user?.name ?? "Somebody"
  const quest = m.quest ? quests.find(q => q.id === m.quest) : undefined
  const agentQuestion = m.question && quest ? quest.questions?.find(x => x.id === m.question) : undefined
  const isAsk = god && !!m.asks && (!agentQuestion || agentQuestion.state === "open")
  const waitsForOwner = isAsk && !agentQuestion && !m.to && !needsAnswer && users.find(u => u.id === meId)?.role === "guest"
    && !messages?.some(o => o.at > m.at && o.from === "you" && users.find(u => u.id === o.by)?.role === "owner")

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
        sourceAt: m.at,
        project: m.project,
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
            <SigilFrame src={mark} kind="workspace" tone={needsAnswer ? "you" : "run"} size={22} />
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
         
          guest={guest}
          onOpen={onOpenReply}
        />
      )}

      {!!m.cites?.length && (
        <MessageCites
          cites={m.cites}
          messages={messages}
          projectId={m.project}
        />
      )}

      {showBody && (
      <div className="gchat-msg-body">
        {isAsk && !agentQuestion && (
          <div className="gchat-ask-banner">
            <span className="gchat-ask-label">
              <Glyph name="you" size={12} />
              <span>{needsAnswer ? "Asks for your answer" : waitsForOwner ? "Waits for the owner" : "Question"}</span>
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

        {agentQuestion && quest ? (
          <QuestionCard
            question={agentQuestion}
            quest={quest}
            questHref={!guest ? `#${questPath(quest)}` : undefined}
            owner={!guest}
            connected={connected}
            archived={archived}
            error={wrong}
            compact
            onAnswer={(questionId, text) =>
              onAnswerQuestion
                ? onAnswerQuestion(quest.id, questionId, text)
                : order("answer", { quest: quest.id, question: questionId, text })
            }
          />
        ) : m.suggest ? (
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
                  canMark={!!onMark}
                  projectId={m.project}
                  projects={projects as Project[]}
                  quests={quests as Quest[]}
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
          <Attachment key={id} id={id} media={media.find(x => x.id === id)} messageText={m.text} onMark={onMark} />
        ))}
      </div>
      )}

      {!!m.went?.length && <WentLine went={m.went} />}

      {god && !guest && !archived && !!m.wishes?.length && chat && target && (
        <FirstWishes wishes={m.wishes} chat={chat} target={target} person={meId} sentTexts={sentWishes} />
      )}

      {mine && (
        <p className="gchat-msg-meta">
          <time className="gchat-msg-time">{clock(m.at)}</time>
          {m.habit && <Tag tone="calm" size="sm" shape="none">Routine</Tag>}
          <MessageOutcome m={m} projects={projects} quests={quests} guest={guest} reading={reading} ownerNote={inside && !archived && isOwner(user)} />
        </p>
      )}

      {!mine && !god && (m.note || m.became || m.state === "failed") && (
        <p className="gchat-msg-meta">
          {m.habit && <Tag tone="calm" size="sm" shape="none">Routine</Tag>}
          <MessageOutcome m={m} projects={projects} quests={quests} guest={guest} reading={reading} />
        </p>
      )}

      {god && ((!agentQuestion && quest) || (!guest && m.turn && m.project)) && (
        <p className="gchat-msg-meta">
          {!agentQuestion && quest && (
            <QuestAnchor q={quest} guest={guest} className="gchat-sign">
              <span>{guest ? quest.title : `Quest ${quest.n}: ${quest.title}`}</span>
            </QuestAnchor>
          )}
          {!guest && inside && m.turn && m.project && (
            <a className="agent-open quiet-open gchat-agent-link" href={godTurnHref(m.project, m.turn)}>Open</a>
          )}
        </p>
      )}

      {god && !guest && <SavedLine saved={m.saved} />}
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
  now,
}: StateLineProps) {
  const lineCite = m.text
    ? citeAttr({
        message: m.id,
        sourceAt: m.at,
        project: m.project,
        where: q ? (guest ? q.title : `Quest ${q.n}: ${q.title}`) : "God",
        from: "god",
      })
    : {}
  const modelNames = useLimitNames(q, isLatest && !guest && !project?.archived)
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
          modelNames,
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
  const href = q && !guest ? `#${questPath(q)}` : undefined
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

/** Compact collapsible line in chat for to-do list changes (not a bubble, never shown to guests or in rooms). */
export const TodoChangeLine = memo(function TodoChangeLine({
  m,
  projectId,
  defaultOpen = false,
}: {
  m: MessageDoc
  projectId: string
  defaultOpen?: boolean
}) {
  const [open, setOpen] = useState(defaultOpen)
  const items = m.todos ?? []
  if (!items.length) return null
  const summary = summarizeTodoLines(items) || m.text || "To-do updated"
  return (
    <div className="gchat-todo-line" data-todo-line="" data-msg={m.id}>
      <button
        type="button"
        className="gchat-todo-toggle"
        aria-expanded={open}
        onClick={() => setOpen(v => !v)}
      >
        <span className="gchat-todo-toggle-text">{summary}</span>
        <time className="gchat-sline-time">{clock(m.at)}</time>
        <span className="gchat-todo-chev" data-open={open || undefined} aria-hidden="true"><Icon name="down" size={14} /></span>
      </button>
      {open && (
        <div className="gchat-todo-details">
          <ul className="gchat-todo-items">
            {items.map((it, i) => (
              <li key={`${it.what}-${i}`} className="gchat-todo-item">
                <span className="gchat-todo-what">{todoLineLabel(it.what)}:</span>
                <span>{it.text}</span>
              </li>
            ))}
          </ul>
          <a className="gchat-todo-open-link" href={`#w/${projectId}/todo`}>
            Open To-do
          </a>
        </div>
      )}
    </div>
  )
})

/** Compact line in chat for a to-do wake note from Ichor (not an owner bubble, keeps its note state). */
export const TodoWakeLine = memo(function TodoWakeLine({
  m,
  todos,
  projects,
  quests,
  guest,
}: {
  m: MessageDoc
  todos?: readonly Todo[]
  projects: readonly Project[]
  quests: readonly Quest[]
  guest: boolean
}) {
  if (guest) return null
  const title = wakeTodoTitle(m, todos)
  return (
    <div className="gchat-sline gchat-todo-wake" data-todo-wake="" data-msg={m.id}>
      <div className="gchat-sline-body">
        <span className="gchat-sline-text">Due: {title}</span>
        {(m.note || m.became || m.state === "failed") && (
          <div className="gchat-todo-wake-meta">
            <MessageOutcome m={m} projects={projects} quests={quests} guest={guest} />
          </div>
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
//    Tap row opens quest; chevron unfolds details; in-Ichor links only.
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
  hideBuilt?: boolean
  focusedMsgId?: string
  revealMsgId?: string
  revealQuest?: boolean
  /** Optional internal Ichor agent page resolver. */
  agentHref?: (run: Run) => string | undefined
  tell: (what: string, text?: string) => boolean
  onOpen?: (q: Quest) => void
  now?: number
  /** Where the quest with this number is shown, for the report's suggestions. */
  linkOf?: (n: number) => string | undefined
}

// Links can receive a click even after selecting words. Cancel only the click
// belonging to this drag, before both React and the window router see it.
function selectLinkedTitle(e: React.PointerEvent<HTMLAnchorElement>) {
  if (e.pointerType !== "mouse" || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
  const title = (e.target as Element).closest(".gchat-qtitle-text")
  if (!title) return
  const link: HTMLAnchorElement = e.currentTarget
  const start = document.caretRangeFromPoint?.(e.clientX, e.clientY)
  const gesture = new AbortController()
  const options = { capture: true, signal: gesture.signal }
  const clear = () => gesture.abort()
  window.addEventListener("pointerdown", clear, options)
  window.addEventListener("pointercancel", clear, options)
  window.addEventListener("blur", clear, { signal: gesture.signal })
  link.addEventListener("dragstart", event => event.preventDefault(), options)
  window.addEventListener("pointerup", up => {
    if (up.pointerId !== e.pointerId) return
    const selection = window.getSelection()
    const distance = Math.hypot(up.clientX - e.clientX, up.clientY - e.clientY)
    if (!selection || !link.isConnected || distance < 3) return clear()
    // Some engines reserve drags inside links even with draggable=false.
    if (selection.isCollapsed && start && title.contains(start.startContainer)) {
      const end = document.caretRangeFromPoint(up.clientX, up.clientY)
      if (end && title.contains(end.startContainer)) {
        selection.setBaseAndExtent(start.startContainer, start.startOffset, end.startContainer, end.startOffset)
      }
    }
    if (selection.isCollapsed || !title.contains(selection.anchorNode)) return clear()
    link.addEventListener("click", click => {
      if (click.detail) click.preventDefault()
      clear()
    }, options)
    setTimeout(clear, 0)
  }, options)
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
  focusedMsgId,
  revealMsgId,
  revealQuest,
  agentHref,
  tell,
  onOpen,
  now: overrideNow,
  linkOf,
}: QuestLineProps) {
  const now = useSlowClock(overrideNow ?? (over(q) ? (q.ended ?? q.at) : undefined))
  const foldId = useId()
  const canAct = owner && !locked

  const hasFocusedHistory =
    (!!focusedMsgId && history.some(h => h.id === focusedMsgId))
    || (!!revealMsgId && history.some(h => h.id === revealMsgId))
    || !!revealQuest
    || (!!q.report && focusedMsgId === `quest-${q.id}`)
  const [unfolded, setUnfolded] = useState(hasFocusedHistory)
  const [writeMode, setWriteMode] = useState<"change" | "add">()
  const [draft, setDraft] = useKeptText(`quest ${q.id}`)
  const draftRef = useRef(draft)
  draftRef.current = draft
  const areaRef = useRef<HTMLTextAreaElement>(null)
  const typeDraft = (t: string) => { draftRef.current = t; setDraft(t) }

  useEffect(() => {
    if (hasFocusedHistory) setUnfolded(true)
  }, [hasFocusedHistory])

  const isUnfolded = unfolded || hasFocusedHistory

  const isLiveRow = !(canAct && needs(q)) && (q.state === "delivered" || q.state === "stopped")

  const modelNames = useLimitNames(q, canAct)
  // Skip say() completely on collapsed Tier-1 live/stopped rows so 60 live quests cost zero CPU during scroll.
  const status: Status | undefined = useMemo(() => {
    if (isLiveRow && !isUnfolded) return undefined
    return say(q, tasks, {
      modelNames,
      guest: !owner,
      ask: project ? project.push === "ask" : undefined,
      live: !!project?.live,
      archived: locked,
      title: titleOf,
      now,
    })
  }, [isLiveRow, isUnfolded, q, tasks, modelNames, owner, project?.push, project?.live, locked, titleOf, now])

  const isGoldCard = canAct && (!!status?.needs || needs(q))
  const isWaitRow = !isGoldCard && !isLiveRow && (q.state === "paused" || isBehind(q) || status?.group !== "run")
  const canFirst = canAct && canBeFirst(q, tasks, { guest: !owner, archived: locked })
  const isFirst = canAct && !!q.first && !over(q)
  const isMovedUp = canAct && q.firstFor !== undefined && !q.first && !over(q)
  const canChange = q.state === "asking" || q.state === "push?" || q.state === "stuck"
  const voice = useQuestVoice(q, writeMode, setWriteMode, isGoldCard && canChange, false)
  const sendDraft = () => {
    const text = draftRef.current.trim()
    if (!writeMode || !text || !tell(writeMode === "change" && q.state === "asking" ? "change" : "say", text)) return
    notifySent(voice.field, text)
    feel("send")
    typeDraft("")
    setWriteMode(undefined)
  }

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
  const questEta = useMemo<QuestEta | undefined>(() => {
    if (!owner || locked || isLiveRow || isGoldCard || !usualMap) return undefined
    return eta(q, tasks, usualMap, { now, live: !!project?.live, guest: !owner, archived: locked })
  }, [owner, locked, isLiveRow, isGoldCard, usualMap, q, tasks, now, project?.live])
  const fallbackGlanceEta = useMemo(
    () => (owner && !locked && !isLiveRow && !isGoldCard && !usualMap ? resolvedGlance?.eta : undefined),
    [owner, locked, isLiveRow, isGoldCard, usualMap, resolvedGlance?.eta],
  )

  const href = `#${questPath(q)}`
  const handleRowOpen = onOpen
    ? (e: React.MouseEvent<HTMLAnchorElement>) => {
        if (e.defaultPrevented || e.button || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return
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
    where: questLabel,
    from: "quest",
  })
  const planCite = citeAttr({
    quest: q.id,
    project: q.project,
    part: "plan",
    where: `${questLabel}, plan`,
    from: "quest",
  })
  const builtCite = citeAttr({
    quest: q.id,
    project: q.project,
    part: "built",
    where: `${questLabel}, what was built`,
    from: "quest",
  })

  const showPlanInFold = !isGoldCard && q.state === "asking" && !!q.plan?.summary
  const hasFoldContent = !isGoldCard || history.length > 0 || !!q.built || !!q.look ||
    !!q.why?.trim() || !!q.evidence?.length || !!resolvedGlance?.stats.length || agentLinks.length > 0

  // Green is for what Ichor ran itself; the Angel's own words stay plain.
  const counted = owner && isUnfolded || q.state === "push?" ? provenCount(provenRows(q, tasks)) : undefined
  const proven = !!counted && counted.all > 0 && counted.proven === counted.all

  const foldDrawer = isUnfolded && hasFoldContent ? (
    <div id={foldId} className="gchat-qfold">
      {!isGoldCard && status && <p className="gchat-qrow-now">{asAngel(status.now || resolvedGlance?.gets || badge(q, { guest: !owner }))}</p>}
      {showPlanInFold && <p className="gchat-qfold-built" {...planCite}>{q.plan!.summary}</p>}
      {q.built && !q.report && <p className="gchat-qfold-built" {...builtCite}>{q.built}</p>}
      {!q.report && (twoLineDone?.[1] || q.look) && <p className="gchat-qfold-look">{twoLineDone?.[1] || q.look}</p>}

      {owner && q.state !== "push?" && !!q.evidence?.length && (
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

      {owner && history.length > 0 && (
        <div className="gchat-qfold-history" aria-label="Quest updates">
          {history.filter(hm => !q.report || stateLineKind(hm) !== "done").map(hm => {
            const hmCite = hm.text
              ? citeAttr({
                  message: hm.id,
                  sourceAt: hm.at,
                  project: hm.project,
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
                {!q.may && hm.from === "god" && hm.turn && hm.project ? <a className="agent-open quiet-open gchat-agent-link" href={godTurnHref(hm.project, hm.turn)}>Open</a> : null}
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
      aria-expanded={isUnfolded}
      aria-controls={isUnfolded ? foldId : undefined}
      aria-label={isUnfolded ? `Fold details for ${q.title}` : `Unfold details for ${q.title}`}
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
      state: isLiveRow ? (q.state === "stopped" ? (q.joined !== undefined ? "Joined" : q.undo ? "Taken back" : "Stopped") : q.report ? "Answered" : "Live") : (resolvedGlance?.state ?? badge(q, { guest: !owner })),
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
            <span className="gchat-qrow-age">{q.joined !== undefined ? (owner ? `Joined with #${q.joined}` : "Joined") : q.undo ? "Taken back" : "Stopped"}</span>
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
        data-expanded={isUnfolded}
        data-tier={isStopped ? "wait" : "live"}
        data-quest={q.id}
        data-state={q.state}
        data-guest={!owner || undefined}
      >
        <div className="gchat-qrow-bar">
          {owner ? (
            <a className="gchat-qrow-hit" href={href} draggable={false} onPointerDown={selectLinkedTitle} onClick={handleRowOpen}>
              {rowContent}
            </a>
          ) : (
            <div className="gchat-qrow-hit" data-static="true">
              {rowContent}
            </div>
          )}
          {chevronBtn}
        </div>
        {q.report && <ReportView
          quest={q.id}
          report={q.report}
          cite={locked ? undefined : citeAttr({ quest: q.id, project: q.project, part: "report", where: `${questLabel}, report`, from: "quest" })}
          canAct={canAct}
          tell={tell}
          linkOf={linkOf}
        />}
        {voice.offers}
        {foldDrawer}
      </article>
    )
  }

  // Running and waiting share a row. Only running work has a progress bar.
  if (!isGoldCard) {
    const etaShort = questEta?.known && questEta.short
      ? questEta.short
      : (fallbackGlanceEta ? formatEtaBrief(fallbackGlanceEta) : undefined)
    const rightLabel = asAngel(resolvedGlance?.state || badge(q, { guest: !owner }))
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
            {isFirst && <FirstMark className="gchat-first-mark" />}
            <span className="gchat-qtitle-text" {...titleCite}>{q.title}</span>
          </span>
          {etaShort && <span className="gchat-qrow-eta" data-wait={isWaitRow || undefined}>{etaShort}</span>}
        </span>
        <span className="gchat-qrow-end">
          <span className="gchat-qrow-eta" data-wait={(isWaitRow || /^Wait/.test(rightLabel)) || undefined}>{rightLabel}</span>
        </span>
      </>
    )

    return (
      <article
        className="gchat-qrow"
        data-expanded={isUnfolded}
        data-tier={isWaitRow ? "wait" : "run"}
        data-quest={q.id}
        data-state={q.state}
        data-first={isFirst || undefined}
        data-moved-up={isMovedUp || undefined}
        aria-description={isFirst || isMovedUp ? status?.now : undefined}
        data-guest={!owner || undefined}
      >
        <div className="gchat-qrow-bar">
          {owner ? (
            <a className="gchat-qrow-hit" href={href} draggable={false} onPointerDown={selectLinkedTitle} onClick={handleRowOpen}>
              {rowContent}
            </a>
          ) : (
            <div className="gchat-qrow-hit" data-static="true">
              {rowContent}
            </div>
          )}
          {chevronBtn}
        </div>
        {canFirst && (
          <div className="gchat-qrow-acts">
            <Button
              kind="quiet"
              size="sm"
              data-main-button=""
              tip={status?.next || "Move this quest and what it waits for to the front of the line."}
              onClick={() => tell("first")}
            >
              This one first
            </Button>
          </div>
        )}
        {!isWaitRow && <div
          className="gchat-thin-bar"
          data-way=""
          role="progressbar"
          aria-label={`${q.title} progress`}
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(progress * 100)}
        >
          <span className="gchat-thin-fill" style={{ transform: `scaleX(${Math.max(0.04, Math.min(1, progress))})` }} />
        </div>}
        {voice.offers}
        {foldDrawer}
      </article>
    )
  }

  // --- TIER 3: NEEDS THE OWNER -> Forged Gold Card with Buttons ---
  const showChangeBtn = canChange
  const showFirstBtn = canFirst && status?.act?.what !== "first"
  const handleAction = (what: ActionWhat, text?: string) => tell(what, text)

  if (q.state === "push?" && !q.wants) {
    const mainSay = project?.live ? "Go live" : (status?.act?.label ?? "Add it to the project")
    const mainTip = project?.live ? "Put the finished work live." : "Add the finished work to the project."
    const goLiveMoves: Move[] = [
      { id: "push", say: mainSay, tip: mainTip, main: true },
      { id: "change", say: "Change something", tip: "Tell the Leader what to adjust." },
      { id: "stop", say: "Stop", tip: "Stop without putting the finished work live.", asksFirst: true },
    ]
    return (
      <GoLiveCard
        as="article"
        className="gchat-qcard"
        data-tier="you"
        data-quest={q.id}
        data-state={q.state}
        data-needs="true"
        quest={q}
        moves={goLiveMoves}
        expandedMoveId={writeMode === "change" ? "change" : undefined}
        onMove={m => {
          if (m.id === "change") {
            setWriteMode(w => (w === "change" ? undefined : "change"))
            return
          }
          if (m.id === "push") handleAction("push")
          else if (m.id === "stop") handleAction("stop")
        }}
        header={(
          <header className="gchat-qcard-top">
            <a className="gchat-qcard-hit" href={href} draggable={false} onPointerDown={selectLinkedTitle} onClick={handleRowOpen}>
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
              </span>
            </a>
            {chevronBtn}
          </header>
        )}
        composer={writeMode ? (
          <form
            className="gchat-qcard-form"
            onSubmit={e => {
              e.preventDefault()
              const text = draft.trim()
              if (text && tell("say", text)) {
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
              aria-label="What to change"
              placeholder="What should be different?"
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
        ) : undefined}
        footer={foldDrawer}
      />
    )
  }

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
      data-first={isFirst || undefined}
      data-moved-up={isMovedUp || undefined}
      data-needs="true"
    >
      <div className="gchat-qcard-inner">
        <header className="gchat-qcard-top">
          <a className="gchat-qcard-hit" href={href} draggable={false} onPointerDown={selectLinkedTitle} onClick={handleRowOpen}>
            <SigilFrame
              kind="quest"
              quest={questSigilProp}
              tone="you"
              size={34}
            />
            <span className="gchat-qrow-main">
              <span className="gchat-qcard-title">
                {q.n !== undefined && <span className="gchat-qrow-num">#{q.n}</span>}
                {isFirst && <FirstMark className="gchat-first-mark" />}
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

          {showFirstBtn && (
            <Button kind="quiet" size="md" onClick={() => handleAction("first")}>
              This one first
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
          <form className="gchat-qcard-form" onSubmit={e => { e.preventDefault(); sendDraft() }}>
            <textarea
              ref={areaRef}
              name="text"
              rows={3}
              autoFocus
              maxLength={8000}
              value={draft}
              onChange={e => typeDraft(e.target.value)}
              aria-label={writeMode === "change" ? "What to change" : "What to add"}
              placeholder={writeMode === "change" ? "What should be different?" : "What else should the Leader know or do?"}
              onKeyDown={e => {
                if (sends(e)) {
                  e.preventDefault()
                  e.currentTarget.form!.requestSubmit()
                }
                if (e.key === "Escape") {
                  e.stopPropagation()
                  setWriteMode(undefined)
                }
              }}
            />
            <Dictation field={voice.field} target={voice.target} value={draft} onChange={typeDraft} textarea={areaRef} hideOffer />
            <div className="gchat-qcard-actions">
              <Button type="submit" kind="main" disabled={!draft.trim()}>Send</Button>
              <Button kind="quiet" onClick={() => setWriteMode(undefined)}>Cancel</Button>
            </div>
          </form>
        )}
        {voice.offers}

        {foldDrawer}
      </div>
    </Plate>
  )
})

/** Live-connected QuestLine wrapper matching old QuestCard ergonomics. */
export const QuestLine = memo(function QuestLine({
  q,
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
    () => usualProp ?? (owner ? usual(live.quest, allTasks, q.project, { live: !!project?.live }) : undefined),
    [usualProp, owner, live.quest, allTasks, q.project, project?.live],
  )
  const sharedEtaModel = etaModelProp ?? usualMap?.forecast?.model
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
     
      hideBuilt={hideBuilt}
      focusedMsgId={focusedMsgId}
      revealMsgId={revealMsgId}
      revealQuest={revealQuest}
      agentHref={agentHref}
      tell={tell}
      onOpen={onOpen}
      linkOf={n => {
        const made = live.quest.find(x => x.project === q.project && x.n === n)
        return made && `#${questPath(made)}`
      }}
    />
  )
})

// ==========================================================================
// 9. WORKING — Lightweight live activity line (in-Ichor agent links only)
// ==========================================================================

const NO_QUESTS: Quest[] = [], NO_MEDIA: Media[] = [], NO_MESSAGES: MessageDoc[] = []
/** The God's answer while it is written. It looks like the finished message, which takes its place. */
const Speaking = memo(function Speaking({ project, users, projects, meId }: { project?: string; users: User[]; projects: Project[]; meId?: string }) {
  const said = useSaying().filter(s => s.project === project)
  return said.map(s => (
    <div key={s.key} className="gchat-item gchat-item-msg gchat-speaking" aria-live="off" aria-busy="true">
      <Message m={{ id: s.key, project: s.project, from: "god", text: s.text, at: s.at }} users={users} projects={projects} quests={NO_QUESTS} media={NO_MEDIA} messages={NO_MESSAGES} meId={meId} guest defaultExpanded />
    </div>
  ))
})

export type WorkingProps = {
  thinking: { project: Project; run: Run }[]
  typing?: string[]
  guest?: boolean
  /** Optional internal Ichor agent page resolver. */
  agentHref?: (run: Run) => string | undefined
  now?: number
}

export const Working = memo(function Working({
  thinking,
  typing = [],
  guest = false,
  agentHref,
  now: overrideNow,
}: WorkingProps) {
  const inside = useInside()
  const active = thinking.length > 0
  if (!active && !typing.length) return null

  return (
    <div className="gchat-working-list">
      {thinking.map(({ project: p, run }) => {
        const noteCount = p.reading?.length ?? 0
        const modelText = !guest && run.model ? shortModel(run.model) : undefined
        const internalHref = !guest && inside
          ? safeInternalAgentHref(agentHref ? agentHref(run) : (run.started ? godTurnHref(p.id, run.started) : undefined))
          : undefined
        const devMeta = !guest ? [run.server, modelText].filter(Boolean).join(" · ") : ""
        return (
          <div key={p.id} className="gchat-working" role="status" aria-live="polite">
            <span className="gchat-working-dots" aria-hidden="true">
              <i /><i /><i />
            </span>
            <span className="gchat-working-text">
              God
              {noteCount > 0 ? ` · ${noteCount} ${noteCount === 1 ? "note" : "notes"}` : " · working"}
              {devMeta && <span className="gchat-working-meta">{devMeta}</span>}
            </span>
            {internalHref && (
              <a className="agent-open gchat-agent-link" href={internalHref}>Open</a>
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

type ActionableEntry = Exclude<ChatStreamEntry, { kind: "day" } | { kind: "fresh" } | { kind: "todo-line" }>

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

/** The turn of the God that is under way: with the owner, or with members. */
const turnOf = (p: Project) => [p.god, p.memberGod].find(r => r && !r.ended)
const savedScroll = new Map<string, { top: number; stuck: boolean }>()

const relTop = (b: HTMLElement, el: HTMLElement) =>
  el.offsetParent === b ? el.offsetTop : el.getBoundingClientRect().top - b.getBoundingClientRect().top + b.scrollTop

/** Stays at the end while somebody follows it, and keeps the reading place when cards move or older messages load. */
function Scroll({
  children,
  scrollRef,
  innerRef,
  chatKey,
  divider,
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
  divider: string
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
  const previousDivider = useRef(divider)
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
    if (previousDivider.current !== divider) {
      previousDivider.current = divider
      needsRestore.current = false
      handledPlaceSeq.current = placeUnreadSeq
      scrollToEnd()
      seen.current = { first, last, count }
      height.current = b.scrollHeight
      return
    }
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
          if (!b2 || previousDivider.current !== divider || !inner.current?.contains(el) || stuck.current) return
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
  }, [count, first, last, chatKey, divider, scrollToEnd, focus, focusSeq, placeUnreadSeq, hasNewLine, runProgrammaticScroll])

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

export function Chat({ project, focus }: { project?: Project; focus?: string }) {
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
  const archiveHoldRef = useRef(!!project?.archived)
  const pendingPlaceSeqRef = useRef(0)
  const placedSeqRef = useRef(0)
  const currentlyIntersectingRef = useRef(new Set<string>())
  const hiddenAtHellosRef = useRef(live.hellos)
  const disconnectedWhileHiddenRef = useRef(false)
  const prevHellosRef = useRef(live.hellos)
  const prevChatVisibleRef = useRef(false)

  const archived = !!project?.archived
  if (archived) archiveHoldRef.current = true
  const gods = project ? [project] : []
  const owners = ownerIds(live.me, live.user)
  // Who shares this chat: the owner once, and the members.
  const memberIds = project?.members?.length ? [[...live.user].find(u => u.role === "owner" && (u.id === live.me?.id || live.here[project.id]?.users.includes(u.id)))?.id ?? "owner", ...project.members] : []
  const projectId = project?.id
  const freshLines = useMemo(
    () => [...(project?.fresh ?? [])].sort((a, b) => a.at - b.at || a.id.localeCompare(b.id)),
    [project?.fresh],
  )
  const latestFresh = freshLines.at(-1)
  const latestFreshId = latestFresh?.id ?? ""
  // Consume the URL that was present at reset. A new search sequence can
  // intentionally revisit even that same URL without remounting Chat.
  const [divider, setDivider] = useState(latestFreshId)
  const previousJump = useRef<JumpTarget | undefined>(undefined)
  if (divider !== latestFreshId) {
    setDivider(latestFreshId)
    setPrevUrl({ focus, jumpSeq })
    setShowBefore(false)
    setActiveJump(undefined)
    setRevealedQuests(new Set())
    setFlashed(undefined)
    setFocusedKey(undefined)
    setHoveredKey(undefined)
    setRovingKey(undefined)
    setJumpFeedback(undefined)
    setAnsweredSeq(0)
    jumpHoldRef.current = false
  } else if (focus !== prevUrl.focus || jumpSeq !== prevUrl.jumpSeq) {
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

  const shownMessages = useWithMine(live)
  const { messages, openNotes, quests, full, historyBefore, stream, gold, chatScope, hiddenBefore, localBefore, decisionJump } = useMemo(() => {
    const msgs = shownMessages.filter(m => m.project === projectId)
    const qs = live.quest.filter(q => q.project === projectId)
    const boundary = live.historyStart?.[projectId!]
    const fullIds = !live.first[projectId!] && msgs.length >= 300 ? [projectId!] : []
    const historyBefore = boundary ?? (msgs.length ? Math.min(...msgs.map(m => m.at)) : Date.now() + 1)
    const since = fullIds.length ? historyBefore : 0
    const allCounts = liveCounts(live, allTasks)
    const chatScope = allCounts.forProject(project!.id)
    const built = buildChatStream({
      messages: msgs,
      quests: qs,
      fresh: freshLines,
      freshView: { archived, showBefore, jump: activeJump, fetched: activeJump?.seq === answeredSeq },
      projects: live.project,
      tasks: allTasks,
      users: live.user,
      settings: live.settings[0],
      since,
      guest,
      meId: live.me?.id,
      mine: owners,
      focus: activeJump?.messageId,
      revealedQuests,
      scope: chatScope,
    })
    return {
      messages: msgs,
      openNotes: msgs.filter(freshNote),
      quests: qs,
      full: fullIds,
      stream: built.stream,
      gold: built.gold,
      chatScope,
      historyBefore,
      hiddenBefore: !!built.cut && (built.localBefore || fullIds.length > 0),
      localBefore: built.localBefore,
      decisionJump: built.decisionJump,
    }
  }, [
    shownMessages,
    live,
    allTasks,
    project,
    projectId,
    guest,
    owners?.size,
    live.me?.id,
    activeJump,
    answeredSeq,
    freshLines,
    latestFresh,
    showBefore,
    revealedQuests,
  ])

  // Resolving a decision that was jumped to must not convert that jump
  // into a request to reveal the original discussion.
  const [decisionSeq, setDecisionSeq] = useState<number>()
  if (decisionJump && activeJump && decisionSeq !== activeJump.seq) setDecisionSeq(activeJump.seq)
  if (!decisionJump && !showBefore && activeJump && activeJump.seq === decisionSeq) setActiveJump(undefined)

  const nameOf = (id?: string) => live.user.find(u => u.id === id)?.name
  const named = useMemo(
    () => memberIds.flatMap(id => live.user.find(u => u.id === id)?.name ?? []),
    [project?.members, live.user, live.here],
  )
  const names = named.filter(n => n !== live.me?.name)
  const thinking = gods.flatMap(p => {
    const run = turnOf(p)
    return run ? [{ project: p, run }] : []
  })
  const here = project ? live.here[project.id] : undefined
  const typing = (here?.typing ?? []).filter(id => id !== live.me?.id).map(id => nameOf(id) ?? "Somebody")
  const target = useCallback((): Target => ({ project: project!.id }), [project?.id])
  const chat = project!.id
  const markOnDraft = useCallback(
    (file: File) => attachMarked(chat, { project: project!.id }, file),
    [chat, project?.id],
  )
  const sentWishes = useMemo(() => {
    if (guest || archived) return undefined
    const s = new Set<string>()
    for (const m of messages) if (m.from === "you" && !m.todo && !m.todos?.length && m.text) s.add(m.text.trim())
    return s
  }, [guest, archived, messages])
  const chatKey = `w:${project!.id}`
  const scopeKey = projectId!
  const typed = useRef(0)
  const title = project!.name

  const { heldKey, clearHold } = useTouchHold({ streamRef: streamInnerRef, scrollRef, chatKey })

  const itemEntries = useMemo(
    () => stream.filter((it): it is ActionableEntry => it.kind !== "day" && it.kind !== "fresh" && it.kind !== "todo-line"),
    [stream],
  )
  const seenEntries = useMemo<SeenEntry[]>(() => {
    const list: SeenEntry[] = []
    for (const it of stream) {
      if (it.kind === "msg" || it.kind === "line") {
        if (it.message.todos?.length) continue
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
    for (const m of messages) if (!m.todos?.length && Number.isFinite(m.at) && m.at > max) max = m.at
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
      const ok = order("look", { project: projectId!, at: act.send })
      if (!ok) lookStateRef.current = lookFailed(lookStateRef.current)
    } else if (act.waitMs !== undefined) {
      lookTimerRef.current = setTimeout(() => {
        lookTimerRef.current = undefined
        if (archivedRef.current) return
        applyLookAction(flushLook(lookStateRef.current, Date.now(), false))
      }, Math.max(0, act.waitMs))
    }
  }, [projectId])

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
      const nextRoute = parseRoute(where())
      const toQuest = !guest && nextRoute.view === "quest" && nextRoute.at === "w" && nextRoute.id === projectId
      if (toQuest) {
        const suspended = leaveVisit(activeVisit.visit, "quest", Date.now())
        activeVisit = suspended ? { ...activeVisit, visit: suspended } : undefined
      } else {
        leaveVisit(activeVisit.visit, "other", Date.now())
        activeVisit = undefined
        savedScroll.delete(chatKey)
      }
    }
  }, [chatKey, guest, projectId, flushLookNow, cancelInFlightUnread])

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
    const needOlder = markVal !== undefined && full.length > 0 && historyBefore > Math.max(markVal, cutAt) && !unreadOlderDoneRef.current

    if (needOlder) {
      setPlacingUnread(true)
      if (!inFlightUnread.current) {
        const before = historyBefore
        const sent = order("older", { project: projectId!, before, since: markVal })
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
    projectId,
    activeJump,
    seenEntries,
    messages,
    full,
    historyBefore,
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
    for (const pid of pids) m.set(pid, usual(live.quest, allTasks, pid, { live: !!projectById.get(pid)?.live }))
    return m
  }, [guest, quests, live.quest, allTasks, projectById])

  const people: GodHeadMember[] = useMemo(
    () =>
      memberIds.map(id => ({
        id,
        name: nameOf(id) ?? "Somebody",
        here: here?.users.includes(id),
        isMe: id === live.me?.id || !!owners?.has(id),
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

  const committedDivider = useRef(latestFreshId)
  useLayoutEffect(() => {
    if (committedDivider.current !== latestFreshId) {
      committedDivider.current = latestFreshId
      previousJump.current?.citeReq?.resolve("gone")
      cancelInFlight()
      cancelInFlightUnread()
      placedSeqRef.current = pendingPlaceSeqRef.current
      clearHold()
      clearActiveHighlight()
      clearTimeout(jumpNoticeTimer.current)
      clearTimeout(flashTimer.current)
      if (flashRaf.current !== undefined) cancelAnimationFrame(flashRaf.current)
      if (flashRaf2.current !== undefined) cancelAnimationFrame(flashRaf2.current)
    }
    previousJump.current = activeJump
  }, [latestFreshId, activeJump, cancelInFlight, cancelInFlightUnread, clearHold])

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
      const who = q ? (!guest && q.n !== undefined ? `Quest ${q.n}` : "Quest") : messageAuthor(it.message, { users: live.user, projects: live.project, meId: live.me?.id })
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
    if (it.kind === "todo-wake") {
      const title = `Due: ${wakeTodoTitle(it.message, live.todo)}`
      return {
        who: "Ichor",
        preview: replySnippet(title, 80),
        isMine: false,
        itemLabel: `Ichor: ${title}`,
        replyLabel: `Reply to ${title}`,
        copyLabel: `Copy ${title}`,
      }
    }
    const m = it.message
    const god = m.from === "god"
    const fromProj = m.by ? projectById.get(m.by) : undefined
    const own = !fromProj && isMine(m, live.me?.id, live.user)
    const who = messageAuthor(m, { users: live.user, projects: live.project, meId: live.me?.id })
    const preview = m.text.trim()
      ? replySnippet(m.text, 80)
      : (m.media?.length
          ? (live.media.find(x => x.id === m.media![0])?.name || (m.media.length === 1 ? "1 attached file" : `${m.media.length} attached files`))
          : (m.cites?.length ? "Cited a passage" : ""))
    return {
      who,
      preview,
      isMine: own,
      itemLabel: preview ? `${who}: ${preview}` : who,
      replyLabel: own ? "Reply to your message" : `Reply to ${who}`,
      copyLabel: own ? "Copy your message" : `Copy message from ${who}`,
    }
  }, [guest, live.user, live.project, live.media, live.todo, live.me?.id, projectById])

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
      sourceAt: m.at,
      project: m.project,
      where: info.who,
      from: m.from,
    }, text, { openComment: true })
  }, [archived, chat, entryInfo])

  const startReply = useCallback((it: ActionableEntry) => {
    if (archived) return
    clearHold()
    const draft = it.kind === "quest"
      ? draftReplyForQuest(it.quest, { guest })
      : draftReplyForMessage(it.message, { users: live.user, projects: live.project, media: live.media, meId: live.me?.id })
    setReply(chat, draft)
    focusChatComposer(chat)
  }, [archived, chat, clearHold, guest, live.user, live.project, live.media, live.me?.id])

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
  const touchLabel = touchCiteSel ? citeLabel(touchCiteSel.source) : undefined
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
    // Quest-page-only places (tasks, findings, changes, agent work) belong to QuestPage, a turn of the God to its own page, not Chat.
    if (c.turn !== undefined || c.task || c.agent || c.change || (c.part && c.part !== "plan" && c.part !== "built")) return false
    if (c.project && c.project !== projectId) return false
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
      if (q && !passageStillInText(c.text, targetText)) {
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
  }), [projectId, cancelInFlight, clearHold, clearJumpNotice])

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

  const jumpGold = useCallback((item: GoldItem) => {
    jumpTo(item.targetId, item.targetType)
  }, [jumpTo])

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
      if (activeJumpRef.current?.seq !== req.seq) return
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
      const before = historyBefore
      fetchedSeq.current = activeJump.seq
      cancelInFlight()
      const sent = order("older", { project: projectId!, before, since: sinceArg })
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
      const before = historyBefore
      fetchedSeq.current = activeJump.seq
      cancelInFlight()
      const sent = order("older", { project: projectId!, before, to: activeJump.messageId })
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
  }, [activeJump, streamHasTarget, live.state, live.first, scopeKey, projectId, quests, historyBefore, cancelInFlight, showJumpNotice])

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
        if (activeJumpRef.current?.seq !== jump.seq) return req.resolve("gone")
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
          jumpGold(gold[0]!)
        },
      },
      {
        key: "b",
        label: "Open quest board",
        group: "Chat",
        run: () => go(`w/${project!.id}/board`),
      },
    ],
    true,
  )

  const askOlder = () => {
    for (const id of full) {
      order("older", {
        project: id,
        before: historyBefore,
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
      if (it.kind === "todo-line") {
        if (!owners) return null
        return <TodoChangeLine key={it.key} m={it.message} projectId={it.message.project} />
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
        const qScope = { at: "w" as const, id: it.quest.project }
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
               
                hideBuilt={it.hideBuilt}
                project={p}
                usualMap={usualByProject.get(it.quest.project)}
                etaModel={usualByProject.get(it.quest.project)?.forecast?.model}
                titleOf={tMap ? n => tMap.get(n) : undefined}
                history={it.history}
                latestLine={it.latestLine}
                focusedMsgId={flashed}
                revealMsgId={activeJump?.messageId}
                revealQuest={activeJump?.source === "cite" && activeJump.questId === it.quest.id && (activeJump.citePart === "built" || activeJump.citePart === "plan")}
                agentHref={!guest && !it.quest.may ? r => (r.thread ? internalAgentHref(qScope, it.quest.id, r.thread) : undefined) : undefined}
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
               
              />
            </div>
          </Fragment>
        )
      }
      if (it.kind === "todo-wake") {
        if (!owners) return null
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
              <TodoWakeLine
                m={it.message}
                todos={live.todo}
                projects={live.project}
                quests={live.quest}
                guest={guest}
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
             
              follows={it.follows && !newRule}
              guest={guest}
              archived={archived}
              chat={chat}
              target={target}
              sentWishes={sentWishes}
              needsAnswer={it.needsAnswer}
              connected={live.state === "open"}
              wrong={live.wrong}
              compactQuests={it.compactQuests}
              focused={flashed === it.message.id || (activeJump?.source === "cite" && activeJump.messageId === it.message.id)}
              onReplyAsk={() => (archived ? focusChatComposer(chat) : startReply(it))}
              onOpenReply={onOpenReply}
              onMark={archived ? undefined : markOnDraft}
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
      tasksByQuest,
      flashed,
      activeJump?.source,
      activeJump?.messageId,
      activeJump?.questId,
      activeJump?.citePart,
      guest,
      owners,
      live.user,
      live.project,
      live.quest,
      live.media,
      live.todo,
      live.routine,
      live.me?.id,
      live.state,
      live.wrong,
      messages,
      named,
      jumpTo,
      chat,
      target,
      sentWishes,
      onOpenReply,
      markOnDraft,
    ],
  )

  return (
    <main className="chatpane gchat">
      <GodHead
        project={project}
       
        gods={gods}
        members={people}
        quests={quests}
        tasks={allTasks}
        countsScope={chatScope}
        usualMap={project ? usualByProject.get(project.id) : undefined}
        thinking={thinking}
        guest={guest}
        archived={archived}
        onBack={() => go("menu")}
        onBoard={() => go(`w/${project!.id}/board`)}
        onMap={project && !guest ? () => go(`w/${project.id}`) : undefined}
        onSettings={!guest ? () => go(`w/${project!.id}/setup`) : undefined}
        actions={<FreshHeadActions project={project} guest={guest} archived={archived} openNotes={openNotes} />}
      />

      <OffscreenNeedsBar
        scrollRef={scrollRef}
        items={gold}
        total={guest || archived ? 0 : chatScope.needsYou}
        onJump={jumpGold}
      />

      <Scroll
        key={project!.id}
        scrollRef={scrollRef}
        innerRef={streamInnerRef}
        chatKey={chatKey}
        divider={latestFreshId}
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
                who={(touchCiteSel?.source.message ? touchLabel : heldInfo?.who) ?? touchLabel ?? "Selected passage"}
                preview={touchCiteSel ? replySnippet(touchCiteSel.text, 80) : heldInfo?.preview}
                canCite={Boolean(touchCiteSel)}
                citeLabel={touchLabel ? `Cite selected passage from ${touchLabel}` : "Cite selected passage"}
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
            <SigilFrame src={mark} kind="workspace" tone="run" size={56} />
            <h2>{title}</h2>
            <p>
              {memberIds.length ? "Everybody who shares this God writes here. Say what you need, and I make quests of it." : "I am the God of this workspace. Tell me what you need, and I make quests of it."}
            </p>
          </div>
        )}

        <StreamRows entries={stream} renderEntry={renderEntry} />

        <Speaking project={project?.id} users={live.user} projects={live.project} meId={live.me?.id} />
        <Working thinking={thinking} typing={typing} guest={guest} />
      </Scroll>

      {archived ? (
        <>
          <Outbox chat={chat} open={live.state === "open"} />
          <div className="archived-bar" role="status">
            <p>
              This workspace is archived. Nothing runs.
            </p>
            {owners && (
              <Button
                kind="main"
                onClick={() => order("project", { id: project!.id, archived: false })}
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
          placeholder={`Write to ${title}`}
          onTyping={
            memberIds.length
              ? () => {
                  if (Date.now() - typed.current > 2000 && live.state === "open") {
                    typed.current = Date.now()
                    order("typing", { project: project!.id })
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
