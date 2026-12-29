/**
 * Item actions for Chat: reply, cite, copy, keyboard navigation, and touch hold bar.
 */
import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent, type RefObject } from "react"
import { visibleMarkdown } from "../../../cite.ts"
import { snippet as replySnippet } from "../../../reply.ts"
import { line, say } from "../../../status.ts"
import type { Media, Project, Task, Todo, User } from "../../../types.ts"
import { citeLabel } from "../../cite-label.ts"
import { activeAnswer } from "../../answer-session.ts"
import { citeAllowedInChat, citeCurrentSelection, citeWholeItem, readValidSelection, useCiteSelection } from "../../cite.tsx"
import { focusComposer as focusChatComposer, setReply } from "../../composer.tsx"
import {
  copyTextForMessage,
  copyTextForQuest,
  copyToClipboard,
  draftReplyForMessage,
  draftReplyForQuest,
  isMine,
  messageAuthor,
  useTouchHold,
  type CopyFeedback,
} from "../../reply.tsx"
import { wakeTodoTitle } from "../../todo.tsx"
import type { ActionableEntry } from "./types.ts"

export function useChatActions(opts: {
  chat: string
  chatKey: string
  archived: boolean
  guest: boolean
  scrollRef: RefObject<HTMLDivElement | null>
  streamInnerRef: RefObject<HTMLDivElement | null>
  itemRefs: RefObject<Map<string, HTMLDivElement>>
  itemEntries: ActionableEntry[]
  users: User[]
  projects: Project[]
  media: Media[]
  todos: Todo[]
  meId?: string
  projectById: Map<string, Project>
  tasksByQuest: Map<string, Task[]>
  titleOfByProject: Map<string, (n: number) => string | undefined>
}) {
  const {
    chat,
    chatKey,
    archived,
    guest,
    scrollRef,
    streamInnerRef,
    itemRefs,
    itemEntries,
    users,
    projects,
    media,
    todos,
    meId,
    projectById,
    tasksByQuest,
    titleOfByProject,
  } = opts

  const [rovingKey, setRovingKey] = useState<string>()
  const [copyFeedback, setCopyFeedback] = useState<CopyFeedback>()
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const copySeq = useRef(0)

  const { heldKey, clearHold } = useTouchHold({ streamRef: streamInnerRef, scrollRef, chatKey })

  useEffect(() => () => {
    clearTimeout(copyTimer.current)
  }, [])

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
      const who = q ? (!guest && q.n !== undefined ? `Quest ${q.n}` : "Quest") : messageAuthor(it.message, { users, projects, meId })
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
      const title = `Due: ${wakeTodoTitle(it.message, todos)}`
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
    const fromProj = m.by ? projectById.get(m.by) : undefined
    const own = !fromProj && isMine(m, meId, users)
    const who = messageAuthor(m, { users, projects, meId })
    const preview = m.text.trim()
      ? replySnippet(m.text, 80)
      : (m.media?.length
          ? (media.find(x => x.id === m.media![0])?.name || (m.media.length === 1 ? "1 attached file" : `${m.media.length} attached files`))
          : (m.cites?.length ? "Cited a passage" : ""))
    return {
      who,
      preview,
      isMine: own,
      itemLabel: preview ? `${who}: ${preview}` : who,
      replyLabel: own ? "Reply to your message" : `Reply to ${who}`,
      copyLabel: own ? "Copy your message" : `Copy message from ${who}`,
    }
  }, [guest, users, projects, media, todos, meId, projectById])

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
    if (archived || (it.kind === "quest" ? it.quest.project : it.message.project) !== chat) return
    clearHold()
    const draft = it.kind === "quest"
      ? draftReplyForQuest(it.quest, { guest })
      : draftReplyForMessage(it.message, { users, projects, media, meId })
    setReply(chat, draft)
    focusChatComposer(chat)
  }, [archived, chat, clearHold, guest, users, projects, media, meId])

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
      text = copyTextForMessage(it.message, media, fallback)
    } else {
      text = copyTextForMessage(it.message, media)
    }
    const ok = await copyToClipboard(text)
    clearTimeout(copyTimer.current)
    const seq = ++copySeq.current
    setCopyFeedback(ok ? { text: "Copied", seq } : { text: "Could not copy to the clipboard.", wrong: true, seq })
    copyTimer.current = setTimeout(() => {
      setCopyFeedback(prev => (prev?.seq === seq ? undefined : prev))
    }, ok ? 1800 : 3500)
  }, [clearHold, guest, media, projectById, tasksByQuest, titleOfByProject])

  const replyAskMessage = useCallback((m: { id: string; project: string; text: string; at: number; from: "you" | "god"; by?: string; media?: string[] }) => {
    if (archived) {
      focusChatComposer(chat)
      return
    }
    if (m.project !== chat) return
    clearHold()
    const draft = draftReplyForMessage(m as Parameters<typeof draftReplyForMessage>[0], { users, projects, media, meId })
    setReply(chat, draft)
    focusChatComposer(chat)
  }, [archived, chat, clearHold, users, projects, media, meId])

  const focusStreamItem = useCallback((key: string) => {
    setRovingKey(key)
    const el = itemRefs.current.get(key)
    el?.focus()
    el?.scrollIntoView({ block: "nearest" })
  }, [itemRefs])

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
      const session = activeAnswer()
      if (session && scroller && (scroller.contains(session.root) || session.key.startsWith(`reply:${chat}:`))) return
      const bar = scroller?.parentElement?.querySelector<HTMLElement>(".hold-bar")
      if (!scroller || !bar) return
      const barRect = bar.getBoundingClientRect()
      if (touchCiteSel.rect.bottom > barRect.top - 4) {
        scroller.scrollTop += Math.ceil(touchCiteSel.rect.bottom - barRect.top + 16)
      }
    })
    return () => cancelAnimationFrame(raf)
  }, [touchCiteSel?.sourceEl, touchCiteSel?.rect.bottom, scrollRef, chat])

  return {
    heldKey,
    clearHold,
    rovingKey,
    setRovingKey,
    copyFeedback,
    entryInfo,
    startReply,
    replyAskMessage,
    doCopy,
    onItemKeyDown,
    touchCiteSel,
    barEntry,
    heldInfo,
    touchLabel,
    showHoldBar,
  }
}
