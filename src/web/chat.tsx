/** The one endless chat with a God, or a room with several people and Gods. */
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react"
import { parseBlocks } from "../blocks.ts"
import { snippet as replySnippet } from "../reply.ts"
import { line, say, usual, type Usual } from "../status.ts"
import type { Fresh, Media, Message, Project, Quest, ReplyRef, Room, SavedFile, Task, User } from "../types.ts"
import { MessageBlocks } from "./blocks.tsx"
import { Composer, focusComposer, Outbox, setReply } from "./composer.tsx"
import { FreshHeadActions, FreshLine } from "./fresh.tsx"
import { onLive, onOlder, order, useAllTasks, useLive, useRole } from "./live.ts"
import { QuestCard, questPath } from "./quest.tsx"
import { CopyNotice, copyTextForMessage, copyTextForQuest, copyToClipboard, draftReplyForMessage, draftReplyForQuest, HoldBar, ItemActions, JumpNotice, messageAuthor, ReplyQuote, useTouchHold, type CopyFeedback, type JumpFeedback } from "./reply.tsx"
import { useJumpSeq } from "./search.tsx"
import { SuggestionCard } from "./suggestion.tsx"
import { clock, day, go, Icon, mark, needs, Person, safeLink, size, StateIcon, Tile } from "./ui.tsx"

export type StateLineKind = "stuck" | "wait" | "asking" | "push" | "done"
const STATE_LINE = /^(stuck|wait|asking|push|done)-/
const stateLineKind = (m: Message): StateLineKind | undefined =>
  m.from === "god" && m.quest ? (STATE_LINE.exec(m.id)?.[1] as StateLineKind | undefined) : undefined

const stateLineToQuestState: Record<StateLineKind, Quest["state"]> = {
  stuck: "stuck",
  wait: "paused",
  asking: "asking",
  push: "push?",
  done: "delivered",
}

function firstStoredLine(m: Message): string {
  const first = m.text.split("\n")[0]?.replace(/\s+/g, " ").trim() ?? ""
  return first.length > 160 ? `${first.slice(0, 159).trimEnd()}…` : first
}

function deliveryLinesOf(m: Message): [string, string] | undefined {
  const lines = m.text.split("\n").map(s => s.trim()).filter(Boolean)
  return lines.length === 2 ? [lines[0]!, lines[1]!] : undefined
}

type StreamEntry =
  | { kind: "day"; key: string; at: number }
  | { kind: "fresh"; key: string; at: number; line: Fresh }
  | { kind: "msg"; key: string; at: number; message: Message; follows: boolean; compactQuests?: readonly string[] }
  | { kind: "line"; key: string; at: number; message: Message; lineKind: StateLineKind; quest?: Quest; isLatest: boolean }
  | { kind: "quest"; key: string; at: number; quest: Quest; attached: boolean; hideBuilt?: boolean }

type ActionableEntry = Exclude<StreamEntry, { kind: "day" } | { kind: "fresh" }>

type JumpTarget = {
  key: string
  seq: number
  source: "url" | "reply"
  messageId?: string
  questId?: string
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

const JUMP_TIMEOUT_MS = 10_000

const turnOf = (p: Project, room?: Room) => room ? p.halls?.[room.id] : p.god

export function Chat({ project, room, focus }: { project?: Project; room?: Room; focus?: string }) {
  const live = useLive()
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
  const activeJumpRef = useRef(activeJump)
  const scrollBoxRef = useRef<HTMLDivElement>(null)
  const streamInnerRef = useRef<HTMLDivElement>(null)
  const itemRefs = useRef(new Map<string, HTMLDivElement>())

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
  const archived = !!(room ? room.archived : project?.archived)
  const gods = room ? room.gods.map(id => live.project.find(p => p.id === id && !p.archived)).filter((p): p is Project => !!p) : project ? [project] : []
  const members = room ? [...new Set([room.owner, ...room.members])] : []
  const roomId = room?.id
  const projectId = project?.id
  const roomGodsKey = room ? room.gods.join(",") : ""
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

  const { messages, openNotes, quests, full, hasHiddenBefore, hasLocalBefore, stream } = useMemo(() => {
    const msgs = live.message.filter(m => roomId ? m.room === roomId : m.project === projectId && !m.room)
    const open = msgs.filter(m => m.note === "open")
    const qs = live.quest.filter(q => roomId ? q.room === roomId : q.project === projectId)
    const questById = new Map(qs.map(q => [q.id, q]))
    const projects = room ? room.gods : [projectId!]
    // Older messages exist when the newest 300 are full.
    // Only the owner can ask for them.
    const fullIds = guest
      ? (roomId && !live.first[roomId] && live.message.filter(m => m.room === roomId).length >= 300 ? [roomId] : [])
      : projects.filter(id => !live.first[id] && live.message.filter(m => m.project === id).length >= 300)
    const since = fullIds.length && msgs.length ? Math.min(...msgs.map(m => m.at)) : 0

    // Each quest appears once: attached to its newest state line, or where it was posted when there is none.
    const latestLine = new Map<string, Message>()
    for (const m of msgs) {
      if (!stateLineKind(m) || !m.quest || !questById.has(m.quest)) continue
      const prev = latestLine.get(m.quest)
      if (!prev || m.at > prev.at || (m.at === prev.at && m.id.localeCompare(prev.id) > 0)) latestLine.set(m.quest, m)
    }

    const focusBeforeLine = (() => {
      if (!activeJump || !latestFresh) return false
      if (activeJump.messageId) {
        const m = msgs.find(x => x.id === activeJump.messageId)
        return !m || m.at < latestFresh.at
      }
      if (activeJump.questId) {
        const lineMsg = latestLine.get(activeJump.questId)
        const q = questById.get(activeJump.questId)
        const at = lineMsg ? lineMsg.at : q?.at
        return at === undefined || at < latestFresh.at
      }
      return false
    })()
    const revealing = showBefore || focusBeforeLine
    const cutAt = latestFresh && !revealing ? latestFresh.at : 0
    const localBefore = !!latestFresh && (msgs.some(m => m.at < latestFresh.at) || qs.some(q => !latestLine.has(q.id) && (q.at ?? 0) < latestFresh.at))
    const hiddenBefore = !!latestFresh && !revealing && (localBefore || fullIds.length > 0)

    const shownMsgs = cutAt ? msgs.filter(m => m.at >= cutAt) : msgs
    const shownQuests = qs.filter(q =>
      !latestLine.has(q.id) && (
        (q.at ?? 0) >= Math.max(since, cutAt)
        || (revealedQuests.has(q.id) && (q.at ?? 0) >= cutAt)
      ),
    )
    const shownFresh = latestFresh
      ? (revealing ? freshLines.filter(f => f.at >= since || f.id === latestFresh.id) : [latestFresh])
      : []

    type Base = { at: number; rank: number; id: string; message?: Message; quest?: Quest; fresh?: Fresh }
    const base: Base[] = [
      ...shownFresh.map(f => ({ at: f.at, rank: 0, id: f.id, fresh: f })),
      ...shownMsgs.map(m => ({ at: m.at, rank: 1, id: m.id, message: m })),
      ...shownQuests.map(q => ({ at: q.at ?? Number.MAX_SAFE_INTEGER, rank: 1, id: q.id, quest: q })),
    ].sort((a, b) => a.at - b.at || a.rank - b.rank || a.id.localeCompare(b.id))

    // Flatten day headers, fresh lines, messages, state lines, and quest cards under one parent so moving a card never remounts it.
    const out: StreamEntry[] = []
    let prevDay = ""
    let prevBubble: Message | undefined
    for (const b of base) {
      const dayStr = b.at !== Number.MAX_SAFE_INTEGER ? new Date(b.at).toDateString() : ""
      if (b.fresh) {
        if (!revealing && dayStr) prevDay = dayStr
        out.push({ kind: "fresh", key: `fresh-${b.fresh.id}`, at: b.at, line: b.fresh })
        prevBubble = undefined
        continue
      }
      const newDay = !!dayStr && dayStr !== prevDay
      if (newDay) {
        out.push({ kind: "day", key: `day-${dayStr}`, at: b.at })
        prevDay = dayStr
        prevBubble = undefined
      }
      if (b.quest) {
        out.push({ kind: "quest", key: `quest-${b.quest.id}`, at: b.at, quest: b.quest, attached: false })
        prevBubble = undefined
        continue
      }
      const m = b.message!
      const lk = stateLineKind(m)
      if (lk) {
        const q = m.quest ? questById.get(m.quest) ?? live.quest.find(x => x.id === m.quest) : undefined
        const isLatest = !!q && latestLine.get(q.id)?.id === m.id
        const twoLineDone = isLatest && lk === "done" && q?.state === "delivered" && !!deliveryLinesOf(m)
        out.push({ kind: "line", key: m.id, at: m.at, message: m, lineKind: lk, quest: q, isLatest })
        if (isLatest && q) {
          out.push({ kind: "quest", key: `quest-${q.id}`, at: m.at, quest: q, attached: true, hideBuilt: twoLineDone })
        }
        prevBubble = undefined
      } else {
        const follows = !!prevBubble && prevBubble.from === m.from && prevBubble.by === m.by && prevBubble.project === m.project && m.at - prevBubble.at < 300_000
        out.push({ kind: "msg", key: m.id, at: m.at, message: m, follows })
        prevBubble = m
      }
    }
    // Ensure a quest never appears as two full QuestCards in the same stream.
    const shownQuestsSet = new Set<string>()
    for (const entry of out) if (entry.kind === "quest") shownQuestsSet.add(entry.quest.id)
    const questByProjN = new Map<string, Quest>()
    for (const q of live.quest) questByProjN.set(`${q.project}:${q.n}`, q)
    for (const entry of out) {
      if (entry.kind !== "msg" || entry.message.from !== "god" || !entry.message.text) continue
      const compact: string[] = []
      for (const b of parseBlocks(entry.message.text, { brackets: true })) {
        if (b.kind !== "quest") continue
        const q = questByProjN.get(`${entry.message.project}:${b.n}`)
        if (!q) continue
        if (shownQuestsSet.has(q.id)) {
          if (!compact.includes(q.id)) compact.push(q.id)
        } else {
          shownQuestsSet.add(q.id)
        }
      }
      if (compact.length) entry.compactQuests = compact
    }
    return { messages: msgs, openNotes: open, quests: qs, full: fullIds, hasHiddenBefore: hiddenBefore, hasLocalBefore: localBefore, stream: out }
  }, [live.message, live.quest, live.first, roomId, projectId, guest, roomGodsKey, freshLines, latestFresh, showBefore, activeJump, revealedQuests])

  const nameOf = (id?: string) => live.user.find(u => u.id === id)?.name
  const named = useMemo(
    () => room ? [...gods.map(p => p.name), ...members.map(id => live.user.find(u => u.id === id)?.name).filter((n): n is string => !!n)] : [],
    [room, live.project, live.user],
  )
  // Nobody calls themself.
  const names = named.filter(n => n !== live.me?.name)
  const thinking = gods.flatMap(p => { const run = turnOf(p, room); return run && !run.ended ? [{ p, run }] : [] })
  const here = room ? live.here[room.id] : undefined
  const typing = (here?.typing ?? []).filter(id => id !== live.me?.id).map(id => nameOf(id) ?? "Somebody")
  const waiting = guest || project?.archived ? 0 : quests.filter(q => needs(q) && !live.project.find(p => p.id === q.project)?.archived).length
  // In a room a message is for the God that is named, else for the first one.
  const target = (text: string) => room
    ? { room: room.id, project: (gods.find(p => text.toLowerCase().includes(`@${p.name.toLowerCase()}`)) ?? gods[0])?.id ?? room.gods[0] }
    : { project: project!.id }
  const chat = room ? `r:${room.id}` : project!.id
  const chatKey = room ? `r:${room.id}` : `w:${project!.id}`
  const typed = useRef(0)
  const title = room ? room.name : project!.name

  const { heldKey, clearHold } = useTouchHold({ streamRef: streamInnerRef, scrollRef: scrollBoxRef, chatKey })

  const itemEntries = useMemo(
    () => stream.filter((it): it is ActionableEntry => it.kind !== "day" && it.kind !== "fresh"),
    [stream],
  )
  const activeRovingKey = rovingKey && itemEntries.some(it => it.key === rovingKey)
    ? rovingKey
    : itemEntries.at(-1)?.key

  const firstKey = stream[0]?.key
  const lastKey = stream.at(-1)?.key
  const scopeKey = roomId ?? projectId!
  const streamHasTarget = !!activeJump && stream.some(it => it.key === activeJump.key)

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
  const titleOfByProject = useMemo(() => {
    const byP = new Map<string, Map<number, string>>()
    for (const q of live.quest) {
      if (q.n === undefined) continue
      let m = byP.get(q.project)
      if (!m) byP.set(q.project, m = new Map())
      m.set(q.n, q.title)
    }
    const fns = new Map<string, (n: number) => string | undefined>()
    for (const [pid, m] of byP) fns.set(pid, n => m.get(n))
    return fns
  }, [live.quest])
  const usualByProject = useMemo(() => {
    if (guest) return new Map<string, Usual>()
    const pids = new Set(quests.map(q => q.project))
    const m = new Map<string, Usual>()
    for (const pid of pids) m.set(pid, usual(live.quest, allTasks, pid))
    return m
  }, [guest, quests, live.quest, allTasks])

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
        setJumpFeedback(prev => prev?.seq === seq ? undefined : prev)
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

  // Clear hold if the held item left the stream.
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
      : (m.media?.length ? (live.media.find(x => x.id === m.media![0])?.name || (m.media.length === 1 ? "1 attached file" : `${m.media.length} attached files`)) : "")
    return {
      who,
      preview,
      isMine,
      itemLabel: preview ? `${who}: ${preview}` : who,
      replyLabel: isMine ? "Reply to your message" : `Reply to ${who}`,
      copyLabel: isMine ? "Copy your message" : `Copy message from ${who}`,
    }
  }, [guest, live.user, live.project, live.media, live.me?.id, projectById, room])

  const startReply = useCallback((it: ActionableEntry) => {
    if (archived) return
    clearHold()
    const draft = it.kind === "quest"
      ? draftReplyForQuest(it.quest, { guest })
      : draftReplyForMessage(it.message, { users: live.user, projects: live.project, media: live.media, meId: live.me?.id, room })
    setReply(chat, draft)
    focusComposer(chat)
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
      setCopyFeedback(prev => prev?.seq === seq ? undefined : prev)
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
    const target = e.target as Element
    const inActions = !!target.closest(".msg-actions")
    const inInteractive = target !== e.currentTarget && !!target.closest("a, button, input, textarea, select, summary, audio, video, [contenteditable]")
    if (e.key === "Escape") {
      if (inInteractive && !inActions) return
      e.preventDefault()
      e.stopPropagation()
      if (!archived) focusComposer(chat)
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
      }
    }
  }, [archived, chat, doCopy, focusStreamItem, itemEntries, startReply])

  const heldEntry = heldKey ? itemEntries.find(it => it.key === heldKey) : undefined
  const heldInfo = heldEntry ? entryInfo(heldEntry) : undefined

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

  // Subscribe to `older` answers for in-flight jump requests (message `to` or quest `since`).
  useEffect(() => onOlder(reply => {
    const req = inFlight.current
    if (!req || reply.key !== req.scopeKey) return
    if (req.to !== undefined && reply.to !== req.to) return
    if (req.since !== undefined && reply.since !== req.since) return
    cancelInFlight()
    if (reply.lost) {
      setActiveJump(prev => prev?.seq === req.seq ? undefined : prev)
      showJumpNotice("offline", "No connection. Could not load the original.", 4500)
      return
    }
    // Wait for live.ts's 4ms flush so `live.message` contains the delivered messages before checking.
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
  }), [cancelInFlight, showJumpNotice])

  // If the active jump target is not loaded yet, ask the server with `older` (or report gone/offline).
  useEffect(() => {
    if (!activeJump) { cancelInFlight(); return }
    if (streamHasTarget) {
      if (inFlight.current) cancelInFlight()
      return
    }
    if (fetchedSeq.current === activeJump.seq) return
    if (activeJump.source === "url" && live.state === "opening") return

    // Quests are all sent on hello; a missing quest id is already known to be gone.
    if (activeJump.questId && !activeJump.messageId) {
      const q = quests.find(x => x.id === activeJump.questId)
      if (!q) {
        fetchedSeq.current = activeJump.seq
        setActiveJump(undefined)
        showJumpNotice("gone", "That quest is no longer here.", 4500)
        return
      }
      if (live.state !== "open") {
        fetchedSeq.current = activeJump.seq
        setActiveJump(undefined)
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
        showJumpNotice("offline", "No connection. Could not load the original.", 4500)
        return
      }
      inFlight.current = { seq: activeJump.seq, scopeKey, since: sinceArg, questId: q.id, targetKey: activeJump.key }
      showJumpNotice("loading", "Loading earlier messages…")
      jumpTimeout.current = setTimeout(() => {
        if (inFlight.current?.seq !== activeJump.seq) return
        cancelInFlight()
        setActiveJump(prev => prev?.seq === activeJump.seq ? undefined : prev)
        showJumpNotice("offline", "No connection. Could not load the original.", 4500)
      }, JUMP_TIMEOUT_MS)
      return
    }

    if (activeJump.messageId) {
      if (live.first[scopeKey]) {
        fetchedSeq.current = activeJump.seq
        setActiveJump(undefined)
        showJumpNotice("gone", "That message is no longer here.", 4500)
        return
      }
      if (live.state !== "open") {
        fetchedSeq.current = activeJump.seq
        setActiveJump(undefined)
        showJumpNotice("offline", "No connection. Could not load the original.", 4500)
        return
      }
      const before = messages.length ? Math.min(...messages.map(m => m.at)) : Date.now() + 1
      fetchedSeq.current = activeJump.seq
      cancelInFlight()
      const sent = order("older", roomId ? { room: roomId, before, to: activeJump.messageId } : { project: projectId!, before, to: activeJump.messageId })
      if (!sent) {
        setActiveJump(undefined)
        showJumpNotice("offline", "No connection. Could not load the original.", 4500)
        return
      }
      inFlight.current = { seq: activeJump.seq, scopeKey, to: activeJump.messageId, targetKey: activeJump.key }
      showJumpNotice("loading", "Loading earlier messages…")
      jumpTimeout.current = setTimeout(() => {
        if (inFlight.current?.seq !== activeJump.seq) return
        cancelInFlight()
        setActiveJump(prev => prev?.seq === activeJump.seq ? undefined : prev)
        showJumpNotice("offline", "No connection. Could not load the original.", 4500)
      }, JUMP_TIMEOUT_MS)
    }
  }, [activeJump, streamHasTarget, live.state, live.first, scopeKey, roomId, projectId, quests, messages, cancelInFlight, showJumpNotice])

  // After `older` answered and flushed, if the target is still absent from the stream, report that it is gone.
  useEffect(() => {
    if (!activeJump || answeredSeq !== activeJump.seq || streamHasTarget) return
    setActiveJump(undefined)
    showJumpNotice(
      "gone",
      activeJump.questId && !activeJump.messageId ? "That quest is no longer here." : "That message is no longer here.",
      4500,
    )
  }, [activeJump, answeredSeq, streamHasTarget, showJumpNotice])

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
      flashTimer.current = setTimeout(() => setFlashed(prev => prev === itemKey ? undefined : prev), 2500)
    }
    if (alreadyLit) {
      // Wait one painted frame without data-flash so tapping the same line twice restarts the flash cleanly.
      flashRaf.current = requestAnimationFrame(() => {
        flashRaf2.current = requestAnimationFrame(lightUp)
      })
    } else {
      flashRaf.current = requestAnimationFrame(lightUp)
    }
  }, [])

  const onReached = useCallback((itemKey: string) => {
    cancelInFlight()
    setJumpFeedback(prev => prev?.kind === "loading" ? undefined : prev)
    flash(itemKey)
    if (activeJumpRef.current?.key === itemKey && activeJumpRef.current.viaKeyboard) {
      setRovingKey(itemKey)
      itemRefs.current.get(itemKey)?.focus({ preventScroll: true })
    }
  }, [cancelInFlight, flash])

  return <main className="chatpane">
    <header className="bar-top">
      <button className="icon-button back" aria-label={guest ? "All rooms" : "All Gods"} onClick={() => go("menu")}><Icon name="back" /></button>
      <Tile kind={room ? "room" : "workspace"} id={room?.id ?? project!.id} />
      <div className="who">
        <h1>{title}</h1>
        {room
          ? <small className="members">{gods.map(p => <span key={p.id} className="god">{p.name}’s God</span>)}{members.map(id => <span key={id} data-here={here?.users.includes(id) || undefined}>{id === live.me?.id ? "You" : nameOf(id) ?? "Somebody"}</span>)}</small>
          : <small>{project!.url?.replace(/^(https:\/\/|ssh:\/\/|git@)/, "").replace(/\.git$/, "")}</small>}
      </div>
      <button className="to-board" onClick={() => go(`${room ? "r" : "w"}/${room?.id ?? project!.id}/board`)}><Icon name="quests" />Quests{waiting > 0 && <b className="count">{waiting}</b>}</button>
      <FreshHeadActions project={project} room={room} guest={guest} archived={archived} openNotes={openNotes} />
    </header>

    <Scroll key={room?.id ?? project!.id} chatKey={chatKey} count={stream.length} first={firstKey} last={lastKey}
      focus={activeJump?.key} focusSeq={activeJump?.seq ?? 0} onReached={onReached}
      hasItems={itemEntries.length > 0} boxRef={scrollBoxRef} innerRef={streamInnerRef}
      overlay={<>
        {heldEntry && heldInfo && (
          <HoldBar
            who={heldInfo.who}
            preview={heldInfo.preview}
            canReply={!archived}
            replyLabel={heldInfo.replyLabel}
            copyLabel={heldInfo.copyLabel}
            onReply={() => startReply(heldEntry)}
            onCopy={() => void doCopy(heldEntry)}
          />
        )}
        <JumpNotice feedback={jumpFeedback} />
        <CopyNotice feedback={copyFeedback} />
      </>}
      older={hasHiddenBefore
        ? () => {
            setShowBefore(true)
            if (!hasLocalBefore && full.length) {
              for (const id of full) order("older", { ...(guest ? { room: id } : { project: id }), before: Math.min(...live.message.filter(m => (guest ? m.room : m.project) === id).map(m => m.at)) })
            }
          }
        : full.length
          ? () => { for (const id of full) order("older", { ...(guest ? { room: id } : { project: id }), before: Math.min(...live.message.filter(m => (guest ? m.room : m.project) === id).map(m => m.at)) }) }
          : undefined}>
      {!stream.length && <div className="hello">
        <img src={mark} alt="" width={88} height={88} />
        <h2>{title}</h2>
        <p>{room ? gods.length > 1 ? "Write to the people here, or name a God with @ to ask it for something." : "Write here. Everybody in the room reads it, and the God listens." : "I am the God of this workspace. Tell me what you need, and I make quests of it."}</p>
      </div>}
      {stream.map(it => {
        if (it.kind === "day") return <p key={it.key} className="day"><span>{day(it.at)}</span></p>
        if (it.kind === "fresh") return <FreshLine key={it.key} line={it.line} guest={guest} routine={!guest && it.line.routine ? live.routine.find(r => r.id === it.line.routine) : undefined} />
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
          onMouseLeave: () => setHoveredKey(prev => prev === it.key ? undefined : prev),
          onFocus: () => { setRovingKey(it.key); setFocusedKey(it.key) },
          onBlur: (e: React.FocusEvent<HTMLDivElement>) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
              setFocusedKey(prev => prev === it.key ? undefined : prev)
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
        if (it.kind === "quest") {
          const p = projectById.get(it.quest.project)
          return <div key={it.key} {...itemProps} className="item item-quest" data-attached={it.attached || undefined} data-flash={flashed === it.key || undefined}>
            {tools}
            <QuestCard q={it.quest} room={room} hideBuilt={it.hideBuilt} project={p} usualMap={usualByProject.get(it.quest.project)} titleOf={titleOfByProject.get(it.quest.project)} />
          </div>
        }
        if (it.kind === "line") {
          const q = it.quest
          const p = q ? projectById.get(q.project) : undefined
          return <div key={it.key} {...itemProps} className="item item-line" data-msg={it.message.id} data-flash={flashed === it.key || undefined}>
            {tools}
            <StateLine m={it.message} kind={it.lineKind} q={q} tasks={q ? tasksByQuest.get(q.id) ?? [] : []} project={p} titleOf={q ? titleOfByProject.get(q.project) : undefined} isLatest={it.isLatest} guest={guest} room={room} />
          </div>
        }
        return <div key={it.key} {...itemProps} className={info.isMine ? "item item-me" : "item"} data-msg={it.message.id} data-flash={flashed === it.key || undefined}>
          {tools}
          <Bubble m={it.message} users={live.user} projects={live.project} quests={live.quest} media={live.media} messages={messages} meId={live.me?.id} names={named} room={room} guest={guest} follows={it.follows} compactQuests={it.compactQuests} onOpenReply={onOpenReply} />
        </div>
      })}
      {thinking.map(({ p, run }) => <p key={p.id} className="thinking" role="status"><i /><i /><i />
        <span>{room ? `The God of ${p.name}` : "The God"} is reading{run.server ? `, on ${run.server}` : ""}</span>
        {safeLink(run.link) && <a className="thread" href={safeLink(run.link)} target="_blank" rel="noreferrer">Thread<Icon name="out" size={12} /></a>}
      </p>)}
      {typing.length > 0 && <p className="typing" role="status">{typing.join(", ")} {typing.length === 1 ? "is" : "are"} typing</p>}
    </Scroll>

    {archived ? <>
      <Outbox chat={chat} open={live.state === "open"} />
      <div className="archived-bar" role="status">
        <p>{room ? "This room is archived. Nobody can write here. Quests that were under way go on." : "This workspace is archived. Nothing runs."}</p>
        {!guest && <button className="go" onClick={() => order(room ? "room" : "project", { id: room ? room.id : project!.id, archived: false })}>Bring it back</button>}
      </div>
    </> : <Composer chat={chat} target={target} names={names} speech={live.speech} open={live.state === "open"}
      placeholder={!room ? `Write to ${title}` : gods.length > 1 ? `@${gods[0]!.name} asks its God` : "Write here"}
      onTyping={room ? () => { if (Date.now() - typed.current > 2000 && live.state === "open") { typed.current = Date.now(); order("typing", { room: room.id }) } } : undefined} />}
  </main>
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
}: {
  m: Message
  kind: StateLineKind
  q?: Quest
  tasks?: Task[]
  project?: Project
  titleOf?: (n: number) => string | undefined
  isLatest: boolean
  guest: boolean
  room?: Room
  now?: number
}) {
  const twoLines = isLatest && kind === "done" && q?.state === "delivered" ? deliveryLinesOf(m) : undefined
  if (twoLines) {
    return <div className="state-line state-line-two" data-kind={kind} data-latest="">
      <StateIcon state={stateLineToQuestState[kind]} size={14} />
      <div className="state-line-body">
        <span className="state-line-main">{twoLines[0]}</span>
        <span className="state-line-look">{twoLines[1]}</span>
      </div>
      <time>{clock(m.at)}</time>
    </div>
  }
  const words = isLatest && q
    ? line(say(q, tasks, {
        guest,
        ask: project ? project.push === "ask" : undefined,
        live: !!project?.live,
        archived: !!project?.archived,
        title: titleOf,
        now,
      }))
    : firstStoredLine(m) || (q ? (q.n !== undefined ? `Quest ${q.n}: ${q.title}` : q.title) : "Quest updated")
  const iconState = isLatest && q ? q.state : stateLineToQuestState[kind]
  const href = q && !guest ? `#${questPath(q, room)}` : undefined
  return <div className="state-line" data-kind={kind} data-latest={isLatest || undefined}>
    <StateIcon state={iconState} size={14} />
    {!isLatest && href
      ? <a className="state-line-text" href={href}>{words}</a>
      : <span className="state-line-text">{words}</span>}
    <time>{clock(m.at)}</time>
  </div>
})

// Keep each chat's reading place while somebody visits a quest page and comes back.
const savedScroll = new Map<string, { top: number; stuck: boolean }>()

/** Stays at the end while somebody follows it, and keeps the reading place when cards move or older messages load. */
function Scroll({ children, chatKey, count, first, last, older, focus, focusSeq = 0, onReached, hasItems, boxRef, innerRef, overlay }: { children: ReactNode; chatKey: string; count: number; first?: string; last?: string; older?: () => void; focus?: string; focusSeq?: number; onReached?: (id: string) => void; hasItems?: boolean; boxRef?: RefObject<HTMLDivElement | null>; innerRef?: RefObject<HTMLDivElement | null>; overlay?: ReactNode }) {
  const localBox = useRef<HTMLDivElement>(null), localInner = useRef<HTMLDivElement>(null)
  const box = boxRef ?? localBox, inner = innerRef ?? localInner
  const restored = savedScroll.get(chatKey)
  const stuck = useRef(focus ? false : restored ? restored.stuck : true), height = useRef(0), seen = useRef({ first, last, count })
  const needsRestore = useRef(!focus && !!restored && !restored.stuck)
  const anchor = useRef<{ el: HTMLElement; offset: number } | null>(null)
  const pendingFocus = useRef<string | undefined>(focus)
  const focusKeyRef = useRef(focus ? `${focus}:${focusSeq}` : "")
  const cancelledPending = useRef(false)
  const [fresh, setFresh] = useState(false)
  const [away, setAway] = useState(false)

  // Whenever a new target item is requested, detach from the bottom and wait for it.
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
    const b = box.current, inn = inner.current
    if (!b || !inn || stuck.current) { anchor.current = null; return }
    const items = [...inn.querySelectorAll<HTMLElement>(":scope > .item:not(.item-quest), :scope > .day")]
    const visible = items.find(el => el.offsetTop + el.offsetHeight > b.scrollTop + 4)
      ?? [...inn.querySelectorAll<HTMLElement>(":scope > .item")].find(el => el.offsetTop + el.offsetHeight > b.scrollTop + 4)
    anchor.current = visible ? { el: visible, offset: visible.offsetTop - b.scrollTop } : null
  }

  const down = () => {
    pendingFocus.current = undefined
    cancelledPending.current = false
    stuck.current = true
    anchor.current = null
    setFresh(false)
    setAway(false)
    if (box.current) box.current.scrollTop = box.current.scrollHeight
    savedScroll.set(chatKey, { top: box.current?.scrollTop ?? 0, stuck: true })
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
      const el = inner.current?.querySelector<HTMLElement>(`[data-item="${CSS.escape(targetId)}"]`)
      if (el) {
        pendingFocus.current = undefined
        stuck.current = false
        el.scrollIntoView({ block: "center" })
        anchor.current = { el, offset: el.offsetTop - b.scrollTop }
        const far = b.scrollHeight - b.scrollTop - b.clientHeight >= 80
        setAway(far)
        seen.current = { first, last, count }
        height.current = b.scrollHeight
        savedScroll.set(chatKey, { top: b.scrollTop, stuck: false })
        onReached?.(targetId)
        // Re-center once after content-visibility layout settles around the target item.
        requestAnimationFrame(() => {
          const b2 = box.current
          if (!b2 || !inner.current?.contains(el) || stuck.current) return
          el.scrollIntoView({ block: "center" })
          anchor.current = { el, offset: el.offsetTop - b2.scrollTop }
          const far2 = b2.scrollHeight - b2.scrollTop - b2.clientHeight >= 80
          setAway(far2)
          height.current = b2.scrollHeight
          savedScroll.set(chatKey, { top: b2.scrollTop, stuck: false })
        })
        return
      }
      // Still waiting for `older` to deliver the target item; keep the reading place steady.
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
  }, [count, first, last, chatKey, focus, focusSeq])

  // Pictures that load and cards that grow must not push the end out of sight.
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
    watch.observe(inner.current!); watch.observe(box.current!)
    return () => watch.disconnect()
  }, [])

  return <div className="scroller">
    <div ref={box} className="chat" role="log" aria-label="Messages" tabIndex={hasItems ? undefined : 0} onScroll={e => {
      const b = e.currentTarget
      if (pendingFocus.current) return
      stuck.current = b.scrollHeight - b.scrollTop - b.clientHeight < 80
      if (stuck.current) { setFresh(false); setAway(false); anchor.current = null }
      else recordAnchor()
      savedScroll.set(chatKey, { top: b.scrollTop, stuck: stuck.current })
    }}>
      <div ref={inner} className="stream">
        {older && <button className="quiet older" onClick={older}>Show earlier messages</button>}
        {children}
      </div>
    </div>
    {(fresh || away) && <button type="button" className="fresh" onClick={down}>{fresh ? "New messages" : "To the end"}<Icon name="down" size={14} /></button>}
    {overlay}
  </div>
}

const Bubble = memo(function Bubble({ m, users, projects, quests, media, messages, meId, names, room, guest, follows, compactQuests, onOpenReply }: { m: Message; users: User[]; projects: Project[]; quests: Quest[]; media: Media[]; messages: Message[]; meId?: string; names: string[]; room?: Room; guest: boolean; follows: boolean; compactQuests?: readonly string[]; onOpenReply?: (re: ReplyRef, viaKeyboard?: boolean) => void }) {
  const inRoom = !!room
  const god = m.from === "god"
  const user = god ? undefined : users.find(u => u.id === m.by)
  const from = projects.find(p => p.id === m.by)
  const mine = !god && !from && (!m.by || m.by === meId)
  const own = projects.find(p => p.id === m.project)
  const author = from ? `The God of ${from.name}` : god ? (inRoom ? `The God of ${own?.name ?? "a workspace"}` : "God") : user?.name ?? "Somebody"
  const quest = m.quest ? quests.find(q => q.id === m.quest) : undefined
  return <div className="msg" data-from={mine ? "me" : god || from ? "god" : "them"} data-follows={follows || undefined}>
    {!mine && !follows && <p className="author">{god || from ? <img className="sigil" src={mark} alt="" width={24} height={24} /> : <Person id={user?.id ?? m.by} size={24} />}<b>{author}</b><time>{clock(m.at)}</time></p>}
    {m.re && <ReplyQuote re={m.re} users={users} projects={projects} quests={quests} media={media} messages={messages} meId={meId} room={room} guest={guest} onOpen={onOpenReply} />}
    <div className="body">
      {m.suggest ? <SuggestionCard m={m} /> : m.text && <MessageBlocks text={m.text} names={names} allowBrackets={god} projectId={m.project} projects={projects} quests={quests} room={room} guest={guest} compactQuests={compactQuests} />}
      {m.media?.map(id => <Attachment key={id} id={id} media={media.find(x => x.id === id)} />)}
    </div>
    {mine && <p className="meta"><time>{clock(m.at)}</time>{m.habit && <span className="habit-tag">Routine</span>}<Note m={m} projects={projects} quests={quests} room={room} /></p>}
    {!mine && !god && m.note && <p className="meta">{m.habit && <span className="habit-tag">Routine</span>}<Note m={m} projects={projects} quests={quests} room={room} /></p>}
    {god && quest && <p className="meta"><QuestLink q={quest} room={room}>{`Quest ${quest.n}: ${quest.title}`}</QuestLink></p>}
    {god && !guest && !inRoom && !!m.saved?.length && <SavedLine saved={m.saved} />}
  </div>
})

export function SavedLine({ saved }: { saved?: SavedFile[] }) {
  if (!saved?.length) return null
  return <p className="meta saved-line">{saved.map((s, i) => <span key={s.id || `${s.path}-${i}`} className="saved-item">{s.error ? <>Not saved ({s.path}): {s.error}</> : <>Saved in <a href={`#folder/${s.path.split("/").map(encodeURIComponent).join("/")}`}>{s.path}</a>{!s.pushed ? " · waits for GitHub" : null}</>}</span>)}</p>
}

function QuestLink({ q, room, children }: { q: Quest; room?: Room; children: string }) {
  const role = useRole()
  return role === "guest" ? <span>{children}</span> : <a href={`#${questPath(q, room)}`}>{children}</a>
}

/** What became of a message: still open on the God's board, or a quest, an answer or a reason why not. */
function Note({ m, projects, quests, room }: { m: Message; projects: Project[]; quests: Quest[]; room?: Room }) {
  if (m.state === "failed") return <span className="note-failed">Not answered</span>
  const p = projects.find(p => p.id === m.project)
  const run = m.room ? p?.halls?.[m.room] : p?.god
  if (m.note === "open") return <span className="note-open">{run && m.missed ? "Open, the God is asked again" : "Open"}</span>
  const b = m.became
  if (!b) return null
  const q = b.quest ? quests.find(q => q.id === b.quest) : undefined
  // A guest hears of a quest without its number.
  if (q) return <span><QuestLink q={q} room={room}>{b.kind === "steer" ? `Added to quest ${q.n ?? "on the board"}` : q.n !== undefined ? `Became quest ${q.n}` : "Became a quest"}</QuestLink></span>
  return <span>{b.kind === "answer" ? "Answered" : b.kind === "dropped" ? `Set aside${b.why ? `: ${b.why}` : ""}` : "On a quest"}</span>
}

export function Attachment({ id, media }: { id: string; media?: Media }) {
  const url = `/media/${encodeURIComponent(id)}`, type = media?.type ?? ""
  if (/^image\/(?!svg)/.test(type)) return <a className="shot" href={url} target="_blank" rel="noreferrer"><img src={url} alt={media!.name} loading="lazy" /></a>
  if (type.startsWith("audio/")) return <audio src={url} controls preload="metadata" aria-label={media!.name} />
  if (type.startsWith("video/")) return <video src={url} controls preload="metadata" playsInline aria-label={media!.name} />
  return <a className="attached" href={url} target="_blank" rel="noreferrer"><Icon name="file" /><span><b>{media?.name ?? "Attached file"}</b>{media && <small>{size(media.size)}</small>}</span></a>
}
