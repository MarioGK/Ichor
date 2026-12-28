/**
 * Jump, cite-highlight, `older` history loading, and flash logic for Chat.
 * Uses React 19 `useTransition` for non-urgent quest reveals when older history arrives.
 */
import { useCallback, useEffect, useMemo, useRef, useState, useTransition, type RefObject } from "react"
import type { Message as MessageDoc, Quest, ReplyRef } from "../../../types.ts"
import { highlightPassageInElement, passageStillInText, readCiteSource, registerCiteHandler } from "../../cite.tsx"
import { onLive, onOlder, order } from "../../live.ts"
import type { JumpFeedback } from "../../reply.tsx"
import type { GoldItem } from "./stream.tsx"
import { JUMP_TIMEOUT_MS, type InFlightJump, type InFlightUnread, type JumpTarget } from "./types.ts"

export function useChatJump(opts: {
  projectId: string
  scopeKey: string
  liveState: string
  projectFirst?: boolean
  historyBefore: number
  messages: MessageDoc[]
  quests: Quest[]
  streamHasTarget: boolean
  activeJump?: JumpTarget
  setActiveJump: (next: JumpTarget | undefined | ((prev: JumpTarget | undefined) => JumpTarget | undefined)) => void
  nextJumpSeq: RefObject<number>
  activeJumpRef: RefObject<JumpTarget | undefined>
  answeredSeq: number
  setAnsweredSeq: (n: number) => void
  setRevealedQuests: (f: (prev: ReadonlySet<string>) => ReadonlySet<string>) => void
  streamInnerRef: RefObject<HTMLDivElement | null>
  itemRefs: RefObject<Map<string, HTMLDivElement>>
  setRovingKey: (k: string | undefined) => void
  clearHold: () => void
  inFlightUnread: RefObject<InFlightUnread | undefined>
  unreadOlderDoneRef: RefObject<boolean>
  setPlacingUnread: (v: boolean) => void
  setUnreadOlderTick: (f: (t: number) => number) => void
  offUnreadFlush: RefObject<(() => void) | undefined>
  cancelInFlightUnread: () => void
}) {
  const {
    projectId,
    scopeKey,
    liveState,
    projectFirst,
    historyBefore,
    messages,
    quests,
    streamHasTarget,
    activeJump,
    setActiveJump,
    nextJumpSeq,
    activeJumpRef,
    answeredSeq,
    setAnsweredSeq,
    setRevealedQuests,
    streamInnerRef,
    itemRefs,
    setRovingKey,
    clearHold,
    inFlightUnread,
    unreadOlderDoneRef,
    setPlacingUnread,
    setUnreadOlderTick,
    offUnreadFlush,
    cancelInFlightUnread,
  } = opts

  const [, startTransition] = useTransition()
  const [flashed, setFlashed] = useState<string>()
  const [jumpFeedback, setJumpFeedback] = useState<JumpFeedback>()

  const flashTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const flashRaf = useRef<number | undefined>(undefined)
  const flashRaf2 = useRef<number | undefined>(undefined)
  const flashedRef = useRef<string | undefined>(undefined)
  const jumpNoticeTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const jumpNoticeSeq = useRef(0)
  const jumpTimeout = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const fetchedSeq = useRef(0)
  const retryReply = useRef(0)
  const reachedReply = useRef(0)
  const inFlight = useRef<InFlightJump | undefined>(undefined)
  const offFlush = useRef<(() => void) | undefined>(undefined)
  const messagesRef = useRef(messages)
  const questsRef = useRef(quests)

  flashedRef.current = flashed
  messagesRef.current = messages
  questsRef.current = quests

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

  const clearJumpTimers = useCallback(() => {
    clearTimeout(jumpNoticeTimer.current)
    clearTimeout(flashTimer.current)
    if (flashRaf.current !== undefined) cancelAnimationFrame(flashRaf.current)
    if (flashRaf2.current !== undefined) cancelAnimationFrame(flashRaf2.current)
  }, [])

  useEffect(() => () => {
    clearJumpTimers()
    cancelInFlight()
  }, [clearJumpTimers, cancelInFlight])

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
  }), [projectId, cancelInFlight, clearHold, clearJumpNotice, nextJumpSeq, setActiveJump])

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
  }, [activeJump, citeVerified, messages, quests, clearJumpNotice, setActiveJump])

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
  }, [cancelInFlight, clearHold, clearJumpNotice, nextJumpSeq, setActiveJump, showJumpNotice])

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
  }, [cancelInFlight, clearHold, clearJumpNotice, nextJumpSeq, setActiveJump])

  const jumpGold = useCallback((item: GoldItem) => {
    jumpTo(item.targetId, item.targetType)
  }, [jumpTo])

  // Subscribe to `older` answers for in-flight jump requests and unread `since`.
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
    // Keep the original timeout while offline. A quick reconnect can supply
    // the quote in its snapshot or retry the interrupted request once.
    if (reply.lost && activeJumpRef.current?.source === "reply" && retryReply.current !== req.seq) {
      retryReply.current = req.seq
      fetchedSeq.current = 0
      return
    }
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
      startTransition(() => {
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
    })
    offFlush.current = off
  }), [cancelInFlight, cancelInFlightUnread, showJumpNotice, inFlightUnread, unreadOlderDoneRef, setPlacingUnread, setUnreadOlderTick, offUnreadFlush, activeJumpRef, setActiveJump, setRevealedQuests, setAnsweredSeq])

  // If the active jump target is not loaded yet, ask the server with `older` (or report gone/offline).
  useEffect(() => {
    if (!activeJump) { cancelInFlight(); return }
    if (reachedReply.current === activeJump.seq) return
    if (streamHasTarget) {
      if (inFlight.current) cancelInFlight()
      return
    }
    if (fetchedSeq.current === activeJump.seq) return
    if (retryReply.current === activeJump.seq && liveState !== "open") return
    if (activeJump.source === "url" && liveState === "opening") return

    if (activeJump.questId && !activeJump.messageId) {
      const q = quests.find(x => x.id === activeJump.questId)
      if (!q) {
        fetchedSeq.current = activeJump.seq
        setActiveJump(undefined)
        if (activeJump.citeReq) activeJump.citeReq.resolve("gone")
        else showJumpNotice("gone", "That quest is no longer here.", 4500)
        return
      }
      if (liveState !== "open") {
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
      const sent = order("older", { project: projectId, before, since: sinceArg })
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
      if (projectFirst) {
        fetchedSeq.current = activeJump.seq
        setActiveJump(undefined)
        if (activeJump.citeReq) activeJump.citeReq.resolve("gone")
        else showJumpNotice("gone", "That message is no longer here.", 4500)
        return
      }
      if (liveState !== "open") {
        fetchedSeq.current = activeJump.seq
        setActiveJump(undefined)
        activeJump.citeReq?.resolve("offline")
        showJumpNotice("offline", "No connection. Could not load the original.", 4500)
        return
      }
      const before = historyBefore
      fetchedSeq.current = activeJump.seq
      cancelInFlight()
      const sent = order("older", { project: projectId, before, to: activeJump.messageId })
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
  }, [activeJump, streamHasTarget, liveState, projectFirst, scopeKey, projectId, quests, historyBefore, cancelInFlight, showJumpNotice, setActiveJump])

  useEffect(() => {
    if (!activeJump || answeredSeq !== activeJump.seq || streamHasTarget || reachedReply.current === activeJump.seq) return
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
  }, [activeJump, answeredSeq, streamHasTarget, clearJumpNotice, showJumpNotice, setActiveJump])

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

  const onReached = useCallback((itemKey: string, canPlace: () => boolean, placed: () => void) => {
    cancelInFlight()
    setJumpFeedback(prev => (prev?.kind === "loading" ? undefined : prev))
    const jump = activeJumpRef.current
    if (jump?.source === "reply") reachedReply.current = jump.seq
    if (jump && jump.source === "cite" && jump.key === itemKey && jump.citeReq) {
      const req = jump.citeReq
      const tryHighlight = (attempt: number) => {
        if (!canPlace() || activeJumpRef.current?.seq !== jump.seq) return req.resolve("gone")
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
          placed()
          req.resolve("reached")
          if (jump.viaKeyboard) {
            setRovingKey(itemKey)
            itemRefs.current.get(itemKey)?.focus({ preventScroll: true })
          }
          return
        }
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
  }, [cancelInFlight, flash, activeJumpRef, streamInnerRef, setRovingKey, itemRefs])

  return {
    flashed,
    setFlashed,
    jumpFeedback,
    setJumpFeedback,
    citeVerified,
    cancelInFlight,
    clearJumpTimers,
    onOpenReply,
    jumpTo,
    jumpGold,
    onReached,
  }
}
