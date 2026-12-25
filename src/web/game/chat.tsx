/**
 * Game-HUD chat components for a God or room.
 * Exports composable building blocks (GodHead, NeedsBar, AwaySummary, DayMark, Message, StateLine, QuestLine, Working, Attachment, buildChatStream)
 * plus a drop-in Chat component that keeps existing Composer, Outbox, Scroll, drafts, older loading and reading place intact.
 */
import {
  memo,
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react"
import { badge, line, say, steps, usual, type ActionWhat, type Status, type Usual } from "../../status.ts"
import type { Leader, Media, Message as MessageDoc, Project, Quest, Room, Run, Task, User } from "../../types.ts"
import { Composer, Outbox } from "../composer.tsx"
import { feel } from "../effects/feel.ts"
import { order, useAllTasks, useLeader, useLive, useProjectArchived, useRole, useTasks } from "../live.ts"
import { Markdown } from "../markdown.tsx"
import { canOrderSmall, isBehind, shortModel } from "../promises.tsx"
import { questPath } from "../quest.tsx"
import { useJumpSeq } from "../search.tsx"
import { SuggestionCard } from "../suggestion.tsx"
import {
  busy,
  clock,
  day,
  go,
  Icon,
  isShortCheck,
  logoUrl,
  mark,
  needs,
  over,
  safeLink,
  size,
  span,
  StateIcon,
  WorkspaceLogo,
} from "../ui.tsx"
import {
  Button,
  formatEta,
  formatSince,
  Glyph,
  Meter,
  Plate,
  SigilFrame,
  Stats,
  Tag,
  Tip,
  TipAnnouncer,
  useClock,
  useKeys,
  type Eta,
  type GodGlance,
  type ProgressParts,
  type QuestGlance,
  type Stat,
  type Tone,
} from "./kit.tsx"
import { etaModel, godGlance, questGlance, type EtaModel } from "./glance.ts"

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
// PURE HELPERS — Sentence folding, quest tone/progress, stream folding, gold items
// ==========================================================================

function hashSigil(id: string): number {
  let h = 0
  for (let i = 0; i < id.length; i++) h = (h * 31 + id.charCodeAt(i)) | 0
  return (Math.abs(h) % 24) + 1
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

/** Isolated 1s live elapsed span so parent rows never re-render every second. */
function LiveElapsed({ since, now: overrideNow }: { since: number; now?: number }) {
  const now = useClock(overrideNow)
  return <>{formatSince(since, now)}</>
}

/** Isolated age span for active quests so QuestLineView never re-renders on clock ticks. */
function QuestAge({ q, now: overrideNow }: { q: Quest; now?: number }) {
  const active = overrideNow === undefined && !over(q)
  const liveNow = useClock(active ? undefined : (overrideNow ?? q.ended ?? q.at))
  if (!q.at) return null
  return <span className="gchat-qline-age">{span(Math.max(0, (q.ended ?? overrideNow ?? liveNow) - q.at))}</span>
}

/** Extracts a crisp, readable first sentence for folding long messages. */
export function firstSentenceOf(text: string, maxChars = 155): string {
  const lines = text.replace(/\r/g, "").split("\n").map(s => s.trim()).filter(Boolean)
  const firstRaw = lines.find(l => !l.startsWith("```")) ?? lines[0] ?? ""
  const first = cleanLine(firstRaw)
  if (!first) return ""
  const m = /^.+?[.!?](?=\s|$)|^.+?[。！？]/.exec(first)
  const pick = m ? m[0]! : first
  if (pick.length <= maxChars) return pick
  const cut = pick.slice(0, maxChars - 1)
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
  if (q.state === "stuck") return "bad"
  if (q.state === "delivered") return "done"
  if (q.state === "paused" || q.state === "stopped" || isBehind(q)) return "wait"
  if (busy(q) || q.state === "posted") return "run"
  return "calm"
}

function computeQuestProgress(q: Quest, tasks: Task[], now: number): { value: number; parts?: ProgressParts } {
  if (q.state === "delivered") return { value: 1, parts: tasks.length ? { done: tasks.length, total: tasks.length } : { done: 5, total: 5 } }
  if (tasks.length > 0 && (q.state === "working" || q.state === "judging" || q.state === "push?" || q.state === "pushing" || q.state === "going" || q.state === "stuck")) {
    const done = tasks.filter(t => t.state === "done").length
    const active = tasks.filter(t => t.state === "running").length
    const repair = tasks.filter(t => t.state === "stuck" || (t.role === "repair" && t.state !== "done")).length
    const total = tasks.length
    const frac = Math.min(0.95, Math.max(0.08, (done + active * 0.35) / total))
    return { value: q.state === "push?" || q.state === "pushing" || q.state === "going" ? 0.92 : frac, parts: { done, active, repair, total } }
  }
  const st = steps(q, tasks, now)
  const done = st.filter(s => s.state === "done").length
  const active = st.filter(s => s.state === "now").length
  const repair = st.filter(s => s.state === "stuck").length
  const total = st.length || 5
  return {
    value: Math.min(1, (done + active * 0.45) / total),
    parts: { done, active, repair, total },
  }
}

function estimateQuestEta(q: Quest, tasks: Task[], usualMap: Usual | undefined, now: number): Eta | undefined {
  if (!usualMap || over(q) || q.state === "paused" || q.state === "stuck" || q.state === "asking" || q.state === "push?") return undefined
  const st = steps(q, tasks, now)
  let lowMs = 0
  let highMs = 0
  let counted = 0
  for (const s of st) {
    if (s.state === "done") continue
    const u = usualMap[s.step]
    if (!u) continue
    const spent = s.state === "now" ? (s.ms ?? 0) : 0
    lowMs += Math.max(0, u.low - spent)
    highMs += Math.max(0, u.high - spent)
    counted++
  }
  if (!counted || highMs <= 0) return undefined
  return {
    low: Math.max(1, Math.round(lowMs / 60_000)),
    high: Math.max(1, Math.round(highMs / 60_000)),
    at: now + highMs,
    why: "Estimated from recent delivered quests in this workspace.",
  }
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
  | { kind: "msg"; key: string; at: number; message: MessageDoc; follows: boolean; needsAnswer: boolean }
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

  // Find latest message by me so already-answered God questions don't nag forever.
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
  const needQuests = guest ? [] : quests.filter(q => needs(q) && !archivedIds.has(q.project) && (q.at >= awaySince || (q.events?.some(e => e.at >= awaySince) ?? false)))
  const runQuests = quests.filter(q => busy(q) && !archivedIds.has(q.project) && !needs(q))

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
      tone: "done" as const,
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

/**
 * Pure stream builder: folds multiple state lines & quest-ack lines for one quest into ONE living QuestLine,
 * inserts DayMarks with update counts, marks unanswered God questions in gold, and places the AwaySummary on top of what is new.
 */
export function buildChatStream({
  messages,
  quests,
  projects,
  since = 0,
  awaySince,
  guest = false,
  meId,
  focus,
}: {
  messages: readonly MessageDoc[]
  quests: readonly Quest[]
  projects: readonly Project[]
  since?: number
  awaySince?: number
  guest?: boolean
  meId?: string
  focus?: string
}): { stream: ChatStreamEntry[]; away?: AwayStats; gold: GoldItem[] } {
  const questById = new Map(quests.map(q => [q.id, q]))
  const gold = collectGoldItems({ messages, quests, projects, guest, meId })
  const unansweredAskIds = new Set(gold.filter(g => g.kind === "ask").map(g => g.targetId))
  const away = buildAwayStats({ messages, quests, projects, awaySince, guest, meId })

  // Group all state lines & short quest-ack chatter by quest so each quest renders as ONE living line.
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
    | { kind: "msg"; at: number; id: string; message: MessageDoc }
    | { kind: "orphan-line"; at: number; id: string; message: MessageDoc; lineKind: StateLineKind }
    | { kind: "quest"; at: number; id: string; quest: Quest; history: MessageDoc[]; latestLine?: { message: MessageDoc; kind: StateLineKind } }

  const base: Base[] = []
  for (const m of sortedMsgs) {
    if (foldedMsgIds.has(m.id)) continue
    const lk = stateLineKind(m)
    if (lk) {
      base.push({ kind: "orphan-line", at: m.at, id: m.id, message: m, lineKind: lk })
    } else {
      base.push({ kind: "msg", at: m.at, id: m.id, message: m })
    }
  }

  for (const q of quests) {
    const history = foldedByQuest.get(q.id) ?? []
    const latest = latestLineByQuest.get(q.id)
    const latestAt = history.length ? history[history.length - 1]!.at : (q.at ?? Number.MAX_SAFE_INTEGER)
    if (!history.length && (q.at ?? 0) < since) continue
    base.push({ kind: "quest", at: latestAt, id: q.id, quest: q, history, latestLine: latest })
  }

  base.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id))

  // Count items per calendar day for crisp day dividers.
  const dayCounts = new Map<string, number>()
  for (const b of base) {
    if (b.at === Number.MAX_SAFE_INTEGER) continue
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

  return { stream: out, away, gold }
}

// ==========================================================================
// 1. GOD HEAD — Live HUD header with status, model, server, running & needs counts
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
  onSettings?: () => void
  onSelectStat?: (stat: Stat) => void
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
  onSettings,
  onSelectStat,
  now: overrideNow,
}: GodHeadProps) {
  const title = room ? room.name : project?.name ?? "Ichor"
  const activeRun = thinking[0]?.run
  const runningQuests = useMemo(
    () => quests.filter(q => busy(q) && !needs(q)),
    [quests],
  )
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

  // Color law: gold is reserved strictly for "you". "Reading" and "running" are always arterial red ("run").
  const statusTag: { text: string; tone: Tone; pulse: boolean; shape: "dot" | "bolt" } = archived
    ? { text: "Archived", tone: "wait", pulse: false, shape: "dot" }
    : thinking.length > 0
      ? { text: "Reading", tone: "run", pulse: true, shape: "dot" }
      : needsCount > 0
        ? { text: `${needsCount} needs you`, tone: "you", pulse: false, shape: "bolt" }
        : runningCount > 0
          ? { text: `${runningCount} running`, tone: "run", pulse: true, shape: "dot" }
          : { text: "Ready", tone: "calm", pulse: false, shape: "dot" }

  const summaryLine = useMemo(() => {
    if (archived) return room ? "Room archived. Running quests finish on their own." : "Workspace archived. Nothing runs."
    if (thinking.length > 0) {
      const p = thinking[0]!.project
      const notes = p.reading?.length ?? 0
      const srv = !guest && activeRun?.server ? ` on ${activeRun.server}` : ""
      if (notes > 0) return room ? `${p.name}’s God reads ${notes} ${notes === 1 ? "note" : "notes"}${srv}` : `Reading ${notes} ${notes === 1 ? "note" : "notes"}${srv}`
      return room ? `${p.name}’s God is reading${srv}` : `Reading your message${srv}`
    }
    if (resolvedGlance?.line && !room) return resolvedGlance.line
    if (needsCount > 0 && runningCount > 0) {
      return `${needsCount} waiting on you, ${runningCount} in progress`
    }
    if (needsCount > 0) {
      return needsCount === 1 ? "1 item waits for your decision" : `${needsCount} items wait for your decision`
    }
    if (runningCount > 0) {
      return `${runningCount} ${runningCount === 1 ? "quest" : "quests"} in progress`
    }
    if (room) return gods.length > 1 ? `${gods.length} Gods listening — use @ to pick` : "Write here and the God listens."
    return "Quiet · ready for a wish"
  }, [archived, resolvedGlance?.line, thinking, guest, activeRun?.server, needsCount, runningCount, room, gods.length])

  // Developer HUD stats: model, server, running, needs you, ETA (hidden for guests).
  const devChips = useMemo(() => {
    if (guest) return []
    const primary = project ?? gods[0]
    const modelRaw = activeRun?.model || primary?.models?.god || ""
    const modelShort = modelRaw ? shortModel(modelRaw) : "Default"
    const srv = serverSummary(primary, activeRun)

    // Estimate next ETA across running quests (preferring glance.ts calibrated ETA model)
    const etaNow = overrideNow ?? Date.now()
    let eta: Eta | undefined
    if (resolvedGlance) {
      for (const rq of resolvedGlance.running) {
        if (rq.eta && (!eta || rq.eta.high < eta.high)) eta = rq.eta
      }
    }
    if (!eta) {
      for (const q of runningQuests) {
        const e = estimateQuestEta(q, tasks.filter(t => t.quest === q.id), usualMap, etaNow)
        if (e && (!eta || e.high < eta.high)) eta = e
      }
    }

    const chips: (Stat & { mono?: boolean; action?: () => void })[] = [
      {
        key: "model",
        name: "Model",
        value: modelShort,
        tip: modelRaw ? `God model: ${modelRaw}. Tap to open settings.` : "Default workspace model.",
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
        tip: `${runningCount} ${runningCount === 1 ? "quest" : "quests"} actively running. Tap to open the board.`,
        tone: runningCount > 0 ? "run" : "calm",
        action: onBoard,
      },
      {
        key: "needs",
        name: "Needs you",
        value: String(needsCount),
        tip: needsCount > 0 ? `${needsCount} ${needsCount === 1 ? "item waits" : "items wait"} for your decision. Tap to open.` : "Nothing waits on you right now.",
        tone: needsCount > 0 ? "you" : "calm",
        action: onBoard,
      },
    ]
    if (eta) {
      chips.push({
        key: "eta",
        name: "ETA",
        value: formatEta(eta),
        tip: eta.why ?? "Estimated time until next running quest is live.",
        tone: "run",
        action: onBoard,
      })
    }
    return chips
  }, [guest, project, gods, activeRun, resolvedGlance, runningQuests, tasks, usualMap, overrideNow, runningCount, needsCount, onSettings, onBoard])

  const logoId = project?.logo?.show?.id

  return (
    <header className="gchat-head" data-tone={headTone}>
      <div className="gchat-head-top">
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

        <div className="gchat-head-tile">
          {project && logoId ? (
            <WorkspaceLogo projectId={project.id} logoId={logoId} size={38} surface="plate" />
          ) : (
            <SigilFrame
              sigil={hashSigil(room?.id ?? project?.id ?? "ichor")}
              kind={room ? "room" : "workspace"}
              tone={headTone}
              size={38}
              active={thinking.length > 0 || runningCount > 0}
            />
          )}
        </div>

        <div className="gchat-head-who">
          <div className="gchat-head-title-row">
            <h1 className="gchat-head-title">{title}</h1>
            <Tag
              tone={statusTag.tone}
              size="sm"
              pulse={statusTag.pulse}
              shape={statusTag.shape}
            >
              {statusTag.text}
            </Tag>
          </div>
          <div className="gchat-head-line" data-tone={thinking.length > 0 ? "run" : needsCount > 0 ? "you" : undefined}>
            {summaryLine}
          </div>
        </div>

        <div className="gchat-head-actions">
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

          {(room || !guest) && onSettings && (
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
          )}
        </div>
      </div>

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

      {!guest && devChips.length > 0 && (
        <div className="gchat-devbar" role="group" aria-label="God status numbers">
          {devChips.map(c => (
            <Tip key={c.key} text={c.tip} title={c.name} tone={c.tone}>
              <button
                type="button"
                className="gchat-hud-chip"
                data-tone={c.tone}
                data-mono={c.mono || undefined}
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
    </header>
  )
})

// ==========================================================================
// 2. NEEDS BAR — Sticky gold bar keeping questions & gold quests reachable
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
        <span className="gchat-needs-detail">{current.detail}</span>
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
  const tone: Tone = stats.needs > 0 ? "you" : stats.live > 0 ? "done" : "run"
  return (
    <Plate
      as="section"
      tone={tone}
      cut="sm"
      pad="sm"
      aria-label="Summary while you were away"
      className={`gchat-away${className ? ` ${className}` : ""}`}
    >
      <div className="gchat-away-inner">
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
                <Glyph name={it.tone === "you" ? "you" : it.tone === "done" ? "check" : "bolt"} size={12} />
                <span>{it.label}</span>
              </button>
            ))}
          </div>
        )}
      </div>
    </Plate>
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
        {count !== undefined && count > 0 && <span className="gchat-day-count">· {count}</span>}
      </span>
    </div>
  )
})

// ==========================================================================
// 5. ATTACHMENT — Media & file display (compatible with old Attachment)
// ==========================================================================

export function Attachment({ id, media }: { id: string; media?: Media }) {
  const url = `/media/${encodeURIComponent(id)}`
  const type = media?.type ?? ""
  if (/^image\/(?!svg)/.test(type)) {
    return (
      <a className="shot" href={url} target="_blank" rel="noreferrer">
        <img src={url} alt={media!.name} loading="lazy" />
      </a>
    )
  }
  if (type.startsWith("audio/")) return <audio src={url} controls preload="metadata" aria-label={media!.name} />
  if (type.startsWith("video/")) return <video src={url} controls preload="metadata" playsInline aria-label={media!.name} />
  return (
    <a className="attached" href={url} target="_blank" rel="noreferrer">
      <Icon name="file" />
      <span>
        <b>{media?.name ?? "Attached file"}</b>
        {media && <small>{size(media.size)}</small>}
      </span>
    </a>
  )
}

// ==========================================================================
// 6. MESSAGE — Folding long text, gold questions, small outcome signs
// ==========================================================================

function QuestAnchor({ q, room, guest, children, className }: { q: Quest; room?: Room; guest: boolean; children: ReactNode; className?: string }) {
  return guest ? <span className={className}>{children}</span> : <a className={className} href={`#${questPath(q, room)}`}>{children}</a>
}

function outcomeStateLabel(q: Quest, guest: boolean): { text: string; tone: Tone; pulse?: boolean } {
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
    case "judging": return { text: isShortCheck(q) ? "Checking" : `Judge r${q.round}`, tone: "run", pulse: true }
    case "pushing": return { text: "Shipping", tone: "run", pulse: true }
    case "going": return { text: "Going live", tone: "run", pulse: true }
    case "delivered": return { text: "Live", tone: "done" }
    case "paused": return { text: "Paused", tone: "wait" }
    case "stopped": return { text: "Stopped", tone: "calm" }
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
            <span>Asking God again</span>
          </span>
        </span>
      )
    }
    if (isReading) {
      return (
        <span className="gchat-signs">
          <span className="gchat-sign" data-tone="run">
            <span className="gchat-sign-dot gchat-sign-pulse" aria-hidden="true" />
            <span>Read · thinking</span>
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
      ? (b.kind === "steer" ? "Added to quest" : "Quest")
      : (b.kind === "steer" ? `Added to #${q.n}` : `Quest ${q.n}`)
    return (
      <span className="gchat-signs">
        <QuestAnchor q={q} room={room} guest={guest} className="gchat-sign">
          <span>{numLabel}</span>
        </QuestAnchor>
        <QuestAnchor q={q} room={room} guest={guest} className="gchat-sign" >
          <span
            className={`gchat-sign-dot${st.pulse ? " gchat-sign-pulse" : ""}`}
            style={{ color: st.tone === "done" ? "var(--done)" : st.tone === "you" ? "var(--gold)" : st.tone === "run" ? "var(--blood-bright)" : "currentColor" }}
            aria-hidden="true"
          />
          <span>{st.text}</span>
        </QuestAnchor>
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

export type MessageProps = {
  m: MessageDoc
  users: readonly User[]
  projects: readonly Project[]
  quests: readonly Quest[]
  media: readonly Media[]
  meId?: string
  names?: string[]
  room?: Room
  follows?: boolean
  guest?: boolean
  needsAnswer?: boolean
  focused?: boolean
  reading?: boolean
  defaultExpanded?: boolean
  onReplyAsk?: (m: MessageDoc) => void
}

export const Message = memo(function Message({
  m,
  users,
  projects,
  quests,
  media,
  meId,
  names = [],
  room,
  follows = false,
  guest = false,
  needsAnswer = false,
  focused = false,
  reading = false,
  defaultExpanded = false,
  onReplyAsk,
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
    // Keep questions readable unless extraordinarily long.
    if (isAsk && m.text.length <= 420 && f.extraLines <= 6) {
      return { ...f, shouldFold: false }
    }
    return f
  }, [m.suggest, m.text, isAsk])

  const [expanded, setExpanded] = useState(defaultExpanded || focused)
  useEffect(() => {
    if (focused) setExpanded(true)
  }, [focused])

  const isFolded = fold.shouldFold && !expanded
  const showAuthor = !mine && (!follows || isAsk)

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
            <SigilFrame
              src={mark}
              kind="workspace"
              tone={isAsk ? "you" : "run"}
              size={24}
            />
          ) : (
            <SigilFrame
              sigil={hashSigil(user?.id ?? m.by ?? "person")}
              kind="person"
              tone="calm"
              size={24}
            />
          )}
          <b>{author}</b>
          <time className="gchat-msg-time">{clock(m.at)}</time>
        </p>
      )}

      <div className="gchat-msg-body">
        {isAsk && (
          <div className="gchat-ask-banner">
            <span className="gchat-ask-label">
              <Glyph name="you" size={13} />
              <span>{needsAnswer ? "Asks for your answer" : "Question from God"}</span>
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
              <p className="gchat-fold-preview">{fold.preview}</p>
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
              <Markdown text={m.text} names={names} />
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
    </div>
  )
})

// ==========================================================================
// 7. STATE LINE — Forged compact status line (standalone or fallback)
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
  const twoLines = isLatest && kind === "done" && q?.state === "delivered" ? deliveryLinesOf(m) : undefined
  if (twoLines) {
    return (
      <div className="gchat-sline" data-kind={kind} data-two="true" data-latest="true">
        <StateIcon state={stateLineToQuestState[kind]} size={14} />
        <div className="gchat-sline-body">
          <span className="gchat-sline-text">{twoLines[0]}</span>
          <span className="gchat-sline-look">{twoLines[1]}</span>
        </div>
        <time className="gchat-sline-time">{clock(m.at)}</time>
      </div>
    )
  }
  const words = isLatest && q
    ? line(
        say(q, tasks, {
          guest,
          ask: project ? project.push === "ask" : undefined,
          live: !!project?.live,
          archived: !!project?.archived,
          title: titleOf,
          now,
        }),
      )
    : firstStoredLine(m) || (q ? (q.n !== undefined && !guest ? `Quest ${q.n}: ${q.title}` : q.title) : "Quest updated")
  const iconState = isLatest && q ? q.state : stateLineToQuestState[kind]
  const href = q && !guest ? `#${questPath(q, room)}` : undefined
  return (
    <div className="gchat-sline" data-kind={kind} data-latest={isLatest || undefined}>
      <StateIcon state={iconState} size={14} />
      <div className="gchat-sline-body">
        {!isLatest && href ? (
          <a className="gchat-sline-text" href={href}>{words}</a>
        ) : (
          <span className="gchat-sline-text">{words}</span>
        )}
      </div>
      <time className="gchat-sline-time">{clock(m.at)}</time>
    </div>
  )
})

// ==========================================================================
// 8. QUEST LINE — One living line per quest that updates its state in place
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
  tell: (what: string, text?: string) => boolean
  onOpen?: (q: Quest) => void
  now?: number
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
  hideBuilt = false,
  focusedMsgId,
  tell,
  onOpen,
  now: overrideNow,
}: QuestLineProps) {
  const now = overrideNow ?? (over(q) ? (q.ended ?? q.at) : Date.now())
  const detailsId = useId()
  const canAct = owner && !locked

  const hasFocusedHistory = !!focusedMsgId && history.some(h => h.id === focusedMsgId)
  const [detailsOpen, setDetailsOpen] = useState(hasFocusedHistory)
  const [writeMode, setWriteMode] = useState<"change" | "add">()
  const [draft, setDraft] = useState("")
  const [modelsOpen, setModelsOpen] = useState(false)

  useEffect(() => {
    if (hasFocusedHistory) setDetailsOpen(true)
  }, [hasFocusedHistory])

  // Real-event sound/haptic feedback when this living quest line transitions state.
  const prevStateRef = useRef<Quest["state"]>(q.state)
  useEffect(() => {
    const prev = prevStateRef.current
    prevStateRef.current = q.state
    if (prev === q.state) return
    if (q.state === "delivered") feel("send", { gesture: false })
    else if (q.state === "asking" || q.state === "push?" || q.state === "stuck") feel("arm", { gesture: false })
    else feel("tick", { gesture: false })
  }, [q.state])

  const status: Status = useMemo(
    () =>
      say(q, tasks, {
        guest: !owner,
        ask: project ? project.push === "ask" : undefined,
        live: !!project?.live,
        archived: locked,
        title: titleOf,
        now,
      }),
    [q, tasks, owner, project?.push, project?.live, locked, titleOf, now],
  )

  const resolvedGlance = useMemo<QuestGlance>(
    () =>
      glance ??
      questGlance(q, {
        tasks,
        project,
        leaders: hero ? [hero] : undefined,
        etaModel: etaModelProp,
        now,
        guest: !owner,
      }),
    [glance, q, tasks, project, hero, etaModelProp, now, owner],
  )

  const tone: Tone = canAct && (resolvedGlance.you || status.needs) ? "you" : questTone(q, owner, locked)
  const prog = useMemo(() => computeQuestProgress(q, tasks, now), [q, tasks, now])
  const eta = useMemo(
    () => (owner ? (resolvedGlance.eta ?? estimateQuestEta(q, tasks, usualMap, now)) : undefined),
    [owner, resolvedGlance.eta, q, tasks, usualMap, now],
  )

  const href = `#${questPath(q, room)}`
  const badgeWord = resolvedGlance.state || badge(q, { guest: !owner })
  const twoLineDone = latestLine?.kind === "done" && q.state === "delivered" ? deliveryLinesOf(latestLine.message) : undefined

  const titleLower = q.title.trim().toLowerCase()
  const rawDoneMain = twoLineDone?.[0] ?? ""
  const doneMainRepeatsTitle = rawDoneMain.toLowerCase().includes(titleLower)
  const primaryNow = twoLineDone
    ? (doneMainRepeatsTitle ? (q.built ? firstSentenceOf(q.built, 160) : twoLineDone[1]) : rawDoneMain)
    : q.state === "delivered" && !hideBuilt && q.built
      ? firstSentenceOf(q.built, 160)
      : status.now || resolvedGlance.gets
  const secondaryLook = twoLineDone
    ? (doneMainRepeatsTitle ? (q.built ? twoLineDone[1] : undefined) : twoLineDone[1])
    : q.state === "delivered" && q.look
      ? q.look
      : status.next || resolvedGlance.why

  const showMeter = q.state !== "delivered" && q.state !== "stopped"
  const meterStageLabel =
    q.state === "planning" || q.state === "asking" ? "Plan"
    : q.state === "working" ? "Build"
    : q.state === "judging" ? (isShortCheck(q) ? "Check" : `Judge r${q.round}`)
    : q.state === "push?" || q.state === "pushing" || q.state === "going" ? "Ship"
    : q.state === "stuck" ? "Halted"
    : q.state === "paused" ? "Paused"
    : "Progress"

  const showMainAction = canAct && (!!status.act || (!!q.wants && !over(q)))
  const showChangeBtn = canAct && (q.state === "asking" || q.state === "push?" || q.state === "stuck")
  const showStartAnyway = canAct && isBehind(q) && status.act?.what !== "anyway"
  const otherModels = canAct && q.wants && !over(q)
    ? q.wants.models.filter(m => !status.act || m.model !== status.act.text)
    : []

  const devStats = useMemo<Stat[]>(() => {
    if (!owner) return []
    if (resolvedGlance.stats.length) return resolvedGlance.stats
    const list: Stat[] = []
    if (q.round > 1 || q.state === "judging") {
      list.push({ key: "round", name: "Round", value: String(q.round), tip: `Judge round ${q.round}.`, tone: q.round > 1 ? "run" : "calm" })
    }
    if (tasks.length > 0) {
      const done = tasks.filter(t => t.state === "done").length
      list.push({ key: "parts", name: "Parts", value: `${done}/${tasks.length}`, tip: `${done} of ${tasks.length} tasks finished.`, tone: done === tasks.length ? "done" : "run" })
    }
    const activeRun = q.judge && !q.judge.ended ? q.judge : q.leader && !q.leader.ended ? q.leader : tasks.find(t => t.state === "running")?.run
    if (activeRun?.server) {
      list.push({ key: "server", name: "Server", value: activeRun.server, tip: `Currently running on ${activeRun.server}.`, tone: "calm" })
    }
    if (activeRun?.model) {
      list.push({ key: "model", name: "Model", value: shortModel(activeRun.model), tip: `Active model: ${activeRun.model}`, tone: "calm" })
    }
    if (q.commit) {
      list.push({ key: "commit", name: "Commit", value: q.commit.slice(0, 7), tip: `Delivered commit ${q.commit}`, tone: "done" })
    }
    return list
  }, [owner, resolvedGlance.stats, q, tasks])

  const threads = useMemo(() => {
    if (!owner) return []
    const out: { key: string; who: string; url: string }[] = []
    const add = (key: string, who: string, run?: Run) => {
      const url = safeLink(run?.link)
      if (url) out.push({ key, who, url })
    }
    add("leader", "Leader", q.leader)
    for (const t of tasks) {
      add(`t-${t.id}`, `Task ${t.n}`, t.run)
      add(`c-${t.id}`, `Check ${t.n}`, t.check)
    }
    add("judge", isShortCheck(q) ? "Short check" : "Judge", q.judge)
    return out
  }, [owner, q, tasks])

  const hasDetails = owner && (history.length > 0 || devStats.length > 0 || threads.length > 0 || !!q.why?.trim() || !!q.plan?.summary)

  const handleAction = (what: ActionWhat, text?: string) => {
    tell(what, text)
  }

  return (
    <Plate
      as="article"
      tone={tone}
      cut="md"
      pad="sm"
      className="gchat-qline"
      data-quest={q.id}
      data-state={q.state}
      data-needs={(canAct && status.needs) || undefined}
      data-guest={!owner || undefined}
    >
      <div className="gchat-qline-inner">
        <header className="gchat-qline-top">
          {owner && (
            <SigilFrame
              sigil={hero?.avatar}
              vacant={!hero}
              kind="leader"
              tone={tone}
              size={34}
              level={hero?.level}
              active={busy(q)}
            />
          )}
          <div className="gchat-qline-id">
            <div className="gchat-qline-meta">
              {room && project && (
                <span className="gchat-qline-space">
                  <WorkspaceLogo projectId={project.id} logoId={project.logo?.show?.id} size={15} surface="plate" />
                  <span>{project.name}</span>
                </span>
              )}
              {owner && q.n !== undefined && <span className="gchat-qline-num">#{q.n}</span>}
              <Tag
                tone={tone}
                size="sm"
                pulse={tone === "run"}
                shape={tone === "done" ? "check" : tone === "you" ? "bolt" : tone === "bad" ? "repair" : "dot"}
              >
                {badgeWord}
              </Tag>
              {eta && (
                <Tip text={eta.why ?? `Estimated ${formatEta(eta)} until live.`}>
                  <span className="gk-eta">
                    <Glyph name="clock" size={12} />
                    <span>{formatEta(eta)}</span>
                  </span>
                </Tip>
              )}
            </div>
            <h3 className="gchat-qline-title">
              {owner ? (
                <a
                  href={href}
                  onClick={onOpen ? e => { e.preventDefault(); feel("open", { el: e.currentTarget }); onOpen(q) } : undefined}
                >
                  {q.title}
                </a>
              ) : (
                q.title
              )}
            </h3>
          </div>
          {owner && q.at && (
            <div className="gchat-qline-right">
              <QuestAge q={q} now={overrideNow} />
            </div>
          )}
        </header>

        <div className={showMeter ? "gchat-qline-main-grid" : "gchat-qline-say-only"}>
          <div className="gchat-qline-say" aria-live="polite">
            <p className="gchat-qline-now">{primaryNow}</p>
            {canAct && status.needs && status.you && (
              <p className="gchat-qline-you-text">{status.you}</p>
            )}
            {secondaryLook && (!canAct || !status.needs) && secondaryLook !== primaryNow && (
              <p className="gchat-qline-look">{secondaryLook}</p>
            )}
          </div>

          {showMeter && (
            <Meter
              value={resolvedGlance.progress ?? prog.value}
              parts={prog.parts}
              tone={tone}
              size="sm"
              showPercent
              label={meterStageLabel}
            />
          )}
        </div>

        {/* Concise decision context when the quest awaits the owner */}
        {owner && q.state === "asking" && q.plan?.summary && (
          <div className="gchat-qline-decide">
            <p>{firstSentenceOf(q.plan.summary, 200)}</p>
            {q.plan.risks.length > 0 && (
              <div>
                <h4>Watch out for</h4>
                <ul>
                  {q.plan.risks.slice(0, 2).map((r, i) => <li key={i}>{firstSentenceOf(r, 120)}</li>)}
                </ul>
              </div>
            )}
          </div>
        )}

        {owner && q.state === "push?" && !!q.evidence?.length && (
          <div className="gchat-qline-decide">
            <h4>What the Judge verified</h4>
            <ul>
              {q.evidence.slice(0, 2).map((ev, i) => <li key={i}>{firstSentenceOf(ev, 140)}</li>)}
            </ul>
          </div>
        )}

        {/* Primary & secondary owner actions */}
        {(showMainAction || showChangeBtn || showStartAnyway) && (
          <div className="gchat-qline-actions">
            {status.act && (
              <Button
                kind={status.needs ? "you" : "main"}
                size="md"
                data-main-button=""
                tip={status.you || status.act.label}
                onClick={() => handleAction(status.act!.what, status.act!.text)}
              >
                {status.act.label}
              </Button>
            )}

            {showStartAnyway && (
              <Button
                kind="quiet"
                size="md"
                tip="Run this quest in parallel without waiting for overlapping quests."
                onClick={() => handleAction("anyway")}
              >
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

            {otherModels.length > 0 && (
              <Button
                kind="quiet"
                size="md"
                aria-expanded={modelsOpen}
                onClick={() => setModelsOpen(v => !v)}
              >
                Other models ({otherModels.length})
              </Button>
            )}

            {modelsOpen && otherModels.length > 0 && (
              <div className="gchat-other-models">
                {otherModels.map(m => {
                  const limited = m.until !== undefined
                  const until = limited ? clock(m.until!) : undefined
                  return (
                    <Button
                      key={m.model}
                      kind="quiet"
                      size="sm"
                      disabled={limited}
                      tip={limited ? `${m.model} — at its limit until ${until}` : `Switch this quest to ${m.model}`}
                      onClick={() => handleAction("model", m.model)}
                    >
                      {shortModel(m.model)}{limited ? ` (until ${until})` : ""}
                    </Button>
                  )
                })}
              </div>
            )}
          </div>
        )}

        {writeMode && (
          <form
            className="gchat-qline-form"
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
            <div className="gchat-qline-actions">
              <Button type="submit" kind="main" disabled={!draft.trim()}>Send</Button>
              <Button kind="quiet" onClick={() => setWriteMode(undefined)}>Cancel</Button>
            </div>
          </form>
        )}

        {owner && (
          <footer className="gchat-qline-foot">
            {hasDetails ? (
              <button
                type="button"
                className="gchat-qline-toggle"
                aria-expanded={detailsOpen}
                aria-controls={detailsId}
                onClick={e => {
                  const next = !detailsOpen
                  feel(next ? "open" : "close", { el: e.currentTarget })
                  setDetailsOpen(next)
                }}
              >
                <Glyph name="down" size={13} className="gchat-qline-toggle-chev" />
                <span>
                  Details{history.length > 0 ? ` · ${history.length} ${history.length === 1 ? "update" : "updates"}` : ""}
                </span>
              </button>
            ) : <span />}

            <a
              className="gchat-qline-open"
              href={href}
              onClick={onOpen ? e => { e.preventDefault(); feel("open", { el: e.currentTarget }); onOpen(q) } : undefined}
            >
              <span>Open quest</span>
              <Glyph name="next" size={13} />
            </a>
          </footer>
        )}

        {owner && detailsOpen && (
          <div id={detailsId} className="gchat-qline-details">
            {devStats.length > 0 && <Stats items={devStats} dense label={`Stats for quest ${q.n}`} />}

            {history.length > 0 && (
              <div className="gchat-qline-history" aria-label="Quest updates">
                {history.map(hm => (
                  <div
                    key={hm.id}
                    className="gchat-qline-history-item"
                    data-msg={hm.id}
                    data-flash={focusedMsgId === hm.id || undefined}
                  >
                    <span className="gchat-qline-history-text">{firstStoredLine(hm)}</span>
                    <time className="gchat-sline-time">{clock(hm.at)}</time>
                  </div>
                ))}
              </div>
            )}

            {q.why?.trim() && <p className="gchat-qline-look">{q.why}</p>}

            {threads.length > 0 && (
              <div className="gchat-qline-threads">
                {threads.map(th => (
                  <a key={th.key} className="thread" href={th.url} target="_blank" rel="noreferrer">
                    {th.who}
                    <Icon name="out" size={12} />
                  </a>
                ))}
              </div>
            )}
          </div>
        )}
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
  onOpen,
}: {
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
  onOpen?: (q: Quest) => void
}) {
  const role = useRole()
  const owner = role !== "guest"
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
      tell={tell}
      onOpen={onOpen}
    />
  )
})

// ==========================================================================
// 9. WORKING — Live God activity & room typing indicator
// ==========================================================================

export type WorkingProps = {
  thinking: { project: Project; run: Run }[]
  typing?: string[]
  room?: Room
  guest?: boolean
  now?: number
}

export const Working = memo(function Working({ thinking, typing = [], room, guest = false, now: overrideNow }: WorkingProps) {
  const active = thinking.length > 0
  if (!active && !typing.length) return null

  return (
    <div className="gchat-working-list">
      {thinking.map(({ project: p, run }) => {
        const noteCount = p.reading?.length ?? 0
        const threadUrl = !guest ? safeLink(run.link) : undefined
        const modelText = !guest && run.model ? shortModel(run.model) : undefined
        return (
          <div key={p.id} className="gchat-working" role="status" aria-live="polite">
            <SigilFrame
              src={p.logo?.show?.id ? logoUrl(p.id, p.logo.show.id) : mark}
              kind="workspace"
              tone="run"
              size={30}
              active
            />
            <div className="gchat-working-body">
              <div className="gchat-working-top">
                <span className="gchat-working-dots" aria-hidden="true">
                  <i /><i /><i />
                </span>
                <span>
                  {room ? `The God of ${p.name}` : "The God"} is reading
                  {noteCount > 0 ? ` ${noteCount} ${noteCount === 1 ? "note" : "notes"}` : ""}
                </span>
              </div>
              {!guest && (run.server || modelText || threadUrl) && (
                <div className="gchat-working-meta">
                  {run.server && <span>on {run.server}</span>}
                  {modelText && <span className="gchat-working-model">{modelText}</span>}
                  {threadUrl && (
                    <a className="thread" href={threadUrl} target="_blank" rel="noreferrer">
                      Thread
                      <Icon name="out" size={12} />
                    </a>
                  )}
                </div>
              )}
            </div>
            <span className="gchat-working-time"><LiveElapsed since={run.started} now={overrideNow} /></span>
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
// 10. DROP-IN CHAT PAGE — Keeps Scroll, Composer, Outbox, older & reading place
// ==========================================================================

const turnOf = (p: Project, room?: Room) => (room ? p.halls?.[room.id] : p.god)
const savedScroll = new Map<string, { top: number; stuck: boolean }>()

function Scroll({
  children,
  chatKey,
  count,
  first,
  last,
  older,
  focus,
  focusType = "msg",
  focusSeq = 0,
  onReached,
}: {
  children: ReactNode
  chatKey: string
  count: number
  first?: string
  last?: string
  older?: () => void
  focus?: string
  focusType?: "msg" | "quest"
  focusSeq?: number
  onReached?: (id: string) => void
}) {
  const box = useRef<HTMLDivElement>(null)
  const inner = useRef<HTMLDivElement>(null)
  const restored = savedScroll.get(chatKey)
  const stuck = useRef(focus ? false : restored ? restored.stuck : true)
  const height = useRef(0)
  const seen = useRef({ first, last, count })
  const needsRestore = useRef(!focus && !!restored && !restored.stuck)
  const anchor = useRef<{ el: HTMLElement; offset: number } | null>(null)
  const pendingFocus = useRef<{ id: string; type: "msg" | "quest" } | undefined>(focus ? { id: focus, type: focusType } : undefined)
  const focusKeyRef = useRef(focus ? `${focusType}:${focus}:${focusSeq}` : "")
  const [fresh, setFresh] = useState(false)

  const nextFocusKey = focus ? `${focusType}:${focus}:${focusSeq}` : ""
  if (nextFocusKey !== focusKeyRef.current) {
    focusKeyRef.current = nextFocusKey
    if (focus) {
      pendingFocus.current = { id: focus, type: focusType }
      stuck.current = false
      needsRestore.current = false
    } else {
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
    const items = [...inn.querySelectorAll<HTMLElement>(":scope > .gchat-item:not(.gchat-item-quest), :scope > .gchat-day")]
    const visible =
      items.find(el => el.offsetTop + el.offsetHeight > b.scrollTop + 4) ??
      [...inn.querySelectorAll<HTMLElement>(":scope > .gchat-item")].find(el => el.offsetTop + el.offsetHeight > b.scrollTop + 4)
    anchor.current = visible ? { el: visible, offset: visible.offsetTop - b.scrollTop } : null
  }

  const down = () => {
    pendingFocus.current = undefined
    stuck.current = true
    anchor.current = null
    setFresh(false)
    if (box.current) box.current.scrollTop = box.current.scrollHeight
    savedScroll.set(chatKey, { top: box.current?.scrollTop ?? 0, stuck: true })
  }

  useLayoutEffect(() => {
    const b = box.current!
    if (pendingFocus.current) {
      const target = pendingFocus.current
      const selector = target.type === "quest"
        ? `[data-quest="${CSS.escape(target.id)}"]`
        : `[data-msg="${CSS.escape(target.id)}"]`
      const el = inner.current?.querySelector<HTMLElement>(selector)
      if (el) {
        pendingFocus.current = undefined
        stuck.current = false
        el.scrollIntoView({ block: "center" })
        anchor.current = { el, offset: el.offsetTop - b.scrollTop }
        seen.current = { first, last, count }
        height.current = b.scrollHeight
        savedScroll.set(chatKey, { top: b.scrollTop, stuck: false })
        onReached?.(target.id)
        requestAnimationFrame(() => {
          const b2 = box.current
          if (!b2 || !inner.current?.contains(el) || stuck.current) return
          el.scrollIntoView({ block: "center" })
          anchor.current = { el, offset: el.offsetTop - b2.scrollTop }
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
    if (needsRestore.current) {
      needsRestore.current = false
      const prev = savedScroll.get(chatKey)
      if (prev && !prev.stuck) {
        b.scrollTop = Math.min(prev.top, Math.max(0, b.scrollHeight - b.clientHeight))
        seen.current = { first, last, count }
        height.current = b.scrollHeight
        recordAnchor()
        return
      }
    }
    const changedLast = last !== seen.current.last
    const grew = count > seen.current.count
    if (stuck.current) {
      b.scrollTop = b.scrollHeight
    } else if (anchor.current && inner.current?.contains(anchor.current.el)) {
      b.scrollTop = Math.max(0, anchor.current.el.offsetTop - anchor.current.offset)
    } else if (seen.current.first !== first && b.scrollTop < 200) {
      b.scrollTop += b.scrollHeight - height.current
    }
    if (!stuck.current && (changedLast || (grew && seen.current.first === first))) setFresh(true)
    seen.current = { first, last, count }
    height.current = b.scrollHeight
    recordAnchor()
    savedScroll.set(chatKey, { top: b.scrollTop, stuck: stuck.current })
  }, [count, first, last, chatKey, focus, focusType, focusSeq])

  useEffect(() => {
    const watch = new ResizeObserver(() => {
      const b = box.current
      if (!b) return
      if (stuck.current && !pendingFocus.current) down()
      else if (anchor.current && inner.current?.contains(anchor.current.el)) {
        b.scrollTop = Math.max(0, anchor.current.el.offsetTop - anchor.current.offset)
      }
      height.current = b.scrollHeight
    })
    watch.observe(inner.current!)
    watch.observe(box.current!)
    return () => watch.disconnect()
  }, [])

  return (
    <div className="scroller">
      <div
        ref={box}
        className="chat"
        role="log"
        aria-label="Messages"
        tabIndex={0}
        onScroll={e => {
          const b = e.currentTarget
          if (pendingFocus.current) return
          stuck.current = b.scrollHeight - b.scrollTop - b.clientHeight < 80
          if (stuck.current) {
            setFresh(false)
            anchor.current = null
          } else {
            recordAnchor()
          }
          savedScroll.set(chatKey, { top: b.scrollTop, stuck: stuck.current })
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
      {fresh && (
        <Button kind="quiet" size="sm" className="fresh" icon={<Glyph name="down" size={14} />} onClick={down}>
          New messages
        </Button>
      )}
    </div>
  )
}

export function Chat({ project, room, focus }: { project?: Project; room?: Room; focus?: string }) {
  const live = useLive()
  const allTasks = useAllTasks()
  const jumpSeq = useJumpSeq()
  const guest = live.me?.role === "guest"
  const [flashed, setFlashed] = useState<string>()
  const [awayDismissed, setAwayDismissed] = useState(false)
  const [localJump, setLocalJump] = useState<{ id: string; type: "msg" | "quest"; seq: number }>()
  const flashTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const fetchedFocus = useRef<string | undefined>(undefined)
  const archived = !!(room ? room.archived : project?.archived)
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

  const { messages, quests, full, stream, gold } = useMemo(() => {
    const msgs = live.message.filter(m => (roomId ? m.room === roomId : m.project === projectId && !m.room))
    const qs = live.quest.filter(q => (roomId ? q.room === roomId : q.project === projectId))
    const projects = room ? room.gods : [projectId!]
    const fullIds = guest
      ? roomId && !live.first[roomId] && live.message.filter(m => m.room === roomId).length >= 300
        ? [roomId]
        : []
      : projects.filter(id => !live.first[id] && live.message.filter(m => m.project === id).length >= 300)
    const since = fullIds.length ? Math.min(...msgs.map(m => m.at)) : 0
    const built = buildChatStream({
      messages: msgs,
      quests: qs,
      projects: live.project,
      since,
      awaySince: awayDismissed ? undefined : awaySince,
      guest,
      meId: live.me?.id,
      focus: localJump?.type === "msg" ? localJump.id : focus,
    })
    return { messages: msgs, quests: qs, full: fullIds, stream: built.stream, gold: built.gold }
  }, [live.message, live.quest, live.project, live.first, roomId, projectId, guest, roomGodsKey, awayDismissed, awaySince, live.me?.id, focus, localJump])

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
  const target = (text: string) =>
    room
      ? { room: room.id, project: (gods.find(p => text.toLowerCase().includes(`@${p.name.toLowerCase()}`)) ?? gods[0])?.id ?? room.gods[0] }
      : { project: project!.id }
  const chat = room ? `r:${room.id}` : project!.id
  const typed = useRef(0)
  const title = room ? room.name : project!.name
  const firstKey = stream[0]?.key
  const lastKey = stream.at(-1)?.key
  const hasFocus = !!focus && messages.some(m => m.id === focus)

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

  useEffect(() => () => clearTimeout(flashTimer.current), [])

  useEffect(() => {
    if (!focus) {
      fetchedFocus.current = undefined
      return
    }
    if (hasFocus || live.state !== "open") return
    const key = `${roomId ?? projectId}:${focus}`
    if (fetchedFocus.current === key) return
    fetchedFocus.current = key
    const scoped = roomId ? live.message.filter(m => m.room === roomId) : live.message.filter(m => m.project === projectId)
    const before = scoped.length ? Math.min(...scoped.map(m => m.at)) : Date.now() + 1
    order("older", roomId ? { room: roomId, before, to: focus } : { project: projectId!, before, to: focus })
  }, [focus, hasFocus, live.state, roomId, projectId, live.message])

  const flash = useCallback((id: string) => {
    clearTimeout(flashTimer.current)
    setFlashed(undefined)
    requestAnimationFrame(() => {
      setFlashed(id)
      flashTimer.current = setTimeout(() => setFlashed(prev => (prev === id ? undefined : prev)), 2500)
    })
  }, [])

  const jumpTo = useCallback((id: string, type: "msg" | "quest") => {
    setLocalJump(prev => ({ id, type, seq: (prev?.seq ?? 0) + 1 }))
  }, [])

  const focusComposer = useCallback(() => {
    const el = document.querySelector<HTMLTextAreaElement>(".say textarea")
    el?.focus()
  }, [])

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

  const activeFocus = localJump ? localJump.id : focus
  const activeFocusType = localJump ? localJump.type : "msg"
  const activeFocusSeq = localJump ? localJump.seq + 10_000 : jumpSeq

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
        onSettings={room || !guest ? () => go(`${room ? "r" : "w"}/${room?.id ?? project!.id}/setup`) : undefined}
      />

      <NeedsBar items={gold} onJump={item => jumpTo(item.targetId, item.targetType)} />

      <Scroll
        key={room?.id ?? project!.id}
        chatKey={room ? `r:${room.id}` : `w:${project!.id}`}
        count={stream.length}
        first={firstKey}
        last={lastKey}
        focus={activeFocus}
        focusType={activeFocusType}
        focusSeq={activeFocusSeq}
        onReached={flash}
        older={
          full.length
            ? () => {
                for (const id of full) {
                  order("older", {
                    ...(guest ? { room: id } : { project: id }),
                    before: Math.min(...live.message.filter(m => (guest ? m.room : m.project) === id).map(m => m.at)),
                  })
                }
              }
            : undefined
        }
      >
        {!stream.length && (
          <div className="gchat-hello">
            <SigilFrame src={mark} kind={room ? "room" : "workspace"} tone="run" size={64} />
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

        {stream.map(it => {
          if (it.kind === "day") return <DayMark key={it.key} at={it.at} count={it.count} />
          if (it.kind === "away") {
            return (
              <AwaySummary
                key={it.key}
                stats={it.stats}
                onJump={jumpTo}
                onDismiss={() => setAwayDismissed(true)}
              />
            )
          }
          if (it.kind === "quest") {
            const p = projectById.get(it.quest.project)
            const tMap = titleByProject.get(it.quest.project)
            return (
              <div
                key={it.key}
                className="gchat-item gchat-item-quest"
                data-attached={it.attached || undefined}
                data-flash={flashed === it.quest.id || undefined}
              >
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
                />
              </div>
            )
          }
          if (it.kind === "line") {
            const q = it.quest
            const p = q ? projectById.get(q.project) : undefined
            const tMap = q ? titleByProject.get(q.project) : undefined
            return (
              <div
                key={it.key}
                className="gchat-item"
                data-msg={it.message.id}
                data-flash={flashed === it.message.id || undefined}
              >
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
            )
          }
          return (
            <div
              key={it.key}
              className={`gchat-item${it.follows ? " gchat-item-follows" : ""}`}
              data-msg={it.message.id}
              data-flash={flashed === it.message.id || undefined}
            >
              <Message
                m={it.message}
                users={live.user}
                projects={live.project}
                quests={live.quest}
                media={live.media}
                meId={live.me?.id}
                names={named}
                room={room}
                follows={it.follows}
                guest={guest}
                needsAnswer={it.needsAnswer}
                focused={flashed === it.message.id}
                onReplyAsk={focusComposer}
              />
            </div>
          )
        })}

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
