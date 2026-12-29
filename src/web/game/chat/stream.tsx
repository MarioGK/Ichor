/**
 * Stream builder, gold-item collector, and StreamRows renderer for the God chat.
 */
import { memo, type ReactNode } from "react"
import { parseBlocks } from "../../../blocks.ts"
import { isOwner } from "../../../rights.ts"
import { whoLabel } from "../../../status.ts"
import type { Fresh, Message as MessageDoc, Project, Quest, Settings, Task, User } from "../../../types.ts"
import { counts, type ScopeCounts } from "../../counts.ts"
import { freshChat, type FreshView } from "../fresh-chat.ts"
import { deliveryLinesOf, firstSentenceOf, QUEST_ACK_RE, stateLineKind, type StateLineKind } from "./helpers.ts"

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
  /** Optional cross-surface route (e.g. a God question living in a quest's dedicated chat). */
  route?: string
  url?: string
  quest?: Quest
  message?: MessageDoc
}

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
  allMessages?: readonly MessageDoc[]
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
  const { messages, allMessages, quests, projects, tasks, users, settings, guest, meId, now, scope } = opts
  if (guest) return []
  const mine = "mine" in opts ? opts.mine : OWNER
  const ownerCall = mine !== undefined
  const memberId = !ownerCall ? meId : undefined
  const resolved = scope ?? counts({
    projects,
    quests,
    tasks: tasks ?? [],
    messages: allMessages ?? messages,
    users: fallbackCountUsers(users, ownerCall, mine, meId),
    settings,
    guest: false,
    owner: ownerCall,
    ...(memberId ? { member: memberId } : {}),
    now,
  }).all
  const msgById = new Map(messages.map(m => [m.id, m]))
  const allMsgById = allMessages ? new Map(allMessages.map(m => [m.id, m])) : msgById
  const askMsgByQuestion = new Map<string, MessageDoc>()
  for (const m of messages) if (m.question) askMsgByQuestion.set(m.question, m)
  const questById = new Map(quests.map(q => [q.id, q]))
  const asks: { at: number; item: GoldItem }[] = []
  const unreads: { at: number; item: GoldItem }[] = []
  const questItems: { at: number; item: GoldItem }[] = []

  for (const n of resolved.needs) {
    if (n.kind === "money") continue
    if (n.kind === "question" && n.message) {
      const m = msgById.get(n.message) ?? allMsgById.get(n.message)
      const qchatRoute = m?.questChat && m.project
        ? `w/${encodeURIComponent(m.project)}/quest/${encodeURIComponent(m.questChat)}/chat/${encodeURIComponent(m.id)}`
        : undefined
      asks.push({
        at: m?.at ?? n.at,
        item: {
          id: `ask-${n.message}`,
          kind: "ask",
          label: (m ? firstSentenceOf(m.text, 78) : "") || n.title || "The God asked a question",
          detail: "Waiting for your reply",
          targetId: n.message,
          targetType: "msg",
          ...(qchatRoute ? { route: qchatRoute } : {}),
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
      const question = n.question ? q?.questions?.find(x => x.id === n.question) : undefined
      const actionHint = question ? `${whoLabel(question.who, question.task)} asks you something`
        : q?.wants || n.kind === "model" ? "Choose a model"
        : q?.state === "asking" || n.kind === "plan" ? "Review plan and press Go"
        : q?.state === "push?" || n.kind === "ready" ? "Ready to ship"
        : q?.state === "stuck" || n.kind === "stuck" ? "Stuck, needs a decision"
        : n.kind === "question" ? (n.body || "Waiting for your answer")
        : n.kind === "owner" ? "Waiting on you"
        : "Stuck, needs a decision"
      const askMsg = n.question ? askMsgByQuestion.get(n.question) : undefined
      questItems.push({
        at: question?.at ?? q?.at ?? n.at,
        item: {
          id: n.question ? n.key : `q-${n.quest}`,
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
  allMessages?: readonly MessageDoc[]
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
  const gold = collectGoldItems({ messages, allMessages: opts.allMessages, quests, projects, tasks, users, settings, guest, meId, ...mineOpt, now, scope })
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
      !m.notice &&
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
            if (qForMsg.may && !projects.some(p => p.id === qForMsg.project && p.projectOwner && !p.archived)) return false
            if (qForMsg.state === "delivered" || qForMsg.state === "stopped") return false
            const qn = qForMsg.questions?.find(x => x.id === m.question)
            return !!qn && qn.state === "open"
          })()
        : unansweredAskIds.has(m.id)
      const follows =
        !needsAnswer &&
        !m.asks &&
        !m.notice &&
        !m.suggest &&
        !!prevBubble &&
        !prevBubble.asks &&
        !prevBubble.notice &&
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
