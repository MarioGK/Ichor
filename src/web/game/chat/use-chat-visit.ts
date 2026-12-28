/**
 * Visit lifecycle, in-order seen tracking, `look` flushing, and unread divider placement for Chat.
 */
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react"
import type { Fresh, Message as MessageDoc, User } from "../../../types.ts"
import { currentMark, onMark, order } from "../../live.ts"
import {
  createLookState,
  firstNew,
  flushLook,
  hideVisit,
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
} from "../../seen.ts"
import { parseRoute, type Route } from "../../ui.tsx"
import { where } from "../../where.ts"
import { JUMP_TIMEOUT_MS, type ActiveVisit, type InFlightUnread, type JumpTarget } from "./types.ts"

// One active/suspended visit across mounts (survives visiting a quest page and returning within 5 min).
let activeVisit: ActiveVisit | undefined

export function useChatVisit(opts: {
  scrollRef: RefObject<HTMLDivElement | null>
  itemRefs: RefObject<Map<string, HTMLDivElement>>
  chatKey: string
  scopeKey: string
  projectId: string
  guest: boolean
  archived: boolean
  route: Route
  liveState: string
  liveHellos: number
  me?: User
  users: User[]
  activeJump?: JumpTarget
  renderedCount: number
  seenEntries: SeenEntry[]
  messages: MessageDoc[]
  full: string[]
  historyBefore: number
  latestFresh?: Fresh
  showBefore: boolean
  newestAt: number
  newestNonOwnAt: number
  jumpHoldRef: RefObject<boolean>
  inFlightUnread: RefObject<InFlightUnread | undefined>
  unreadTimeout: RefObject<ReturnType<typeof setTimeout> | undefined>
  offUnreadFlush: RefObject<(() => void) | undefined>
  unreadOlderDoneRef: RefObject<boolean>
  unreadOlderTick: number
  setUnreadOlderTick: (f: (t: number) => number) => void
  placingUnread: boolean
  setPlacingUnread: (v: boolean) => void
  cancelInFlightUnread: () => void
}) {
  const {
    scrollRef,
    itemRefs,
    chatKey,
    scopeKey,
    projectId,
    guest,
    archived,
    route,
    liveState,
    liveHellos,
    me,
    users,
    activeJump,
    seenEntries,
    messages,
    full,
    historyBefore,
    latestFresh,
    showBefore,
    newestAt,
    newestNonOwnAt,
    jumpHoldRef,
    inFlightUnread,
    unreadTimeout,
    unreadOlderDoneRef,
    unreadOlderTick,
    setUnreadOlderTick,
    placingUnread,
    setPlacingUnread,
    cancelInFlightUnread,
  } = opts

  const [chatVisible, setChatVisible] = useState(false)
  const [pageVisible, setPageVisible] = useState(() => (typeof document === "undefined" ? true : !document.hidden))
  const [visibilitySeq, setVisibilitySeq] = useState(0)
  const [visitLineKey, setVisitLineKey] = useState<string | undefined>()
  const [visitMark, setVisitMark] = useState<number | undefined>()
  const [reachedEndInVisit, setReachedEndInVisit] = useState(false)
  const [readThrough, setReadThrough] = useState<number>()
  const [visitTick, setVisitTick] = useState(0)

  const lookStateRef = useRef<LookState>(createLookState(currentMark(chatKey)))
  const lookTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const archiveHoldRef = useRef(archived)
  const currentlyIntersectingRef = useRef(new Set<string>())
  const hiddenAtHellosRef = useRef(liveHellos)
  const disconnectedWhileHiddenRef = useRef(false)
  const prevHellosRef = useRef(liveHellos)
  const prevChatVisibleRef = useRef(false)

  const archivedRef = useRef(archived)
  const chatVisibleRef = useRef(chatVisible)
  const pageVisibleRef = useRef(pageVisible)
  const placingUnreadRef = useRef(placingUnread)
  const liveStateRef = useRef(liveState)
  const liveHellosRef = useRef(liveHellos)
  const liveMeRef = useRef(me)
  const liveUsersRef = useRef(users)
  const seenEntriesRef = useRef(seenEntries)
  const newestAtRef = useRef(newestAt)
  const newestNonOwnAtRef = useRef(newestNonOwnAt)

  if (archived) archiveHoldRef.current = true
  archivedRef.current = archived
  chatVisibleRef.current = chatVisible
  pageVisibleRef.current = pageVisible
  placingUnreadRef.current = placingUnread
  liveStateRef.current = liveState
  liveHellosRef.current = liveHellos
  liveMeRef.current = me
  liveUsersRef.current = users
  seenEntriesRef.current = seenEntries
  newestAtRef.current = newestAt
  newestNonOwnAtRef.current = newestNonOwnAt

  const applyLookAction = useCallback((act: LookAction) => {
    lookStateRef.current = act.state
    clearTimeout(lookTimerRef.current)
    lookTimerRef.current = undefined
    if (act.send !== undefined) {
      if (archivedRef.current) return
      const ok = order("look", { project: projectId, at: act.send })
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
    setReadThrough(lookStateRef.current.wanted)
  }, [applyLookAction])

  const flushLookNow = useCallback(() => {
    if (archivedRef.current) return
    applyLookAction(flushLook(lookStateRef.current, Date.now(), true))
  }, [applyLookAction])

  const evaluateSeen = useCallback((intentionalEnd = false) => {
    const av = activeVisit
    if (!av || av.visit.chatKey !== chatKey || av.visit.state !== "open" || !av.decided) return
    if (placingUnreadRef.current) return
    if (document.hidden || !pageVisibleRef.current || !chatVisibleRef.current) return
    if (archivedRef.current || archiveHoldRef.current || jumpHoldRef.current) return
    if (liveStateRef.current !== "open") return
    const b = scrollRef.current
    if (!b || b.clientHeight <= 0 || b.clientWidth <= 0) return

    // An observer batch may still describe the position before a jump or wake.
    const viewport = b.getBoundingClientRect()
    for (const k of currentlyIntersectingRef.current) {
      const rect = itemRefs.current.get(k)?.getBoundingClientRect()
      if (rect && rect.height > 0 && rect.bottom > viewport.top && rect.top < viewport.bottom) av.seenKeys.add(k)
    }
    // Automatic placement can skip a whole page. Only an intentional return
    // to the end permits seenInOrder to cross an unseen gap.
    if (intentionalEnd && !av.reachedEnd) {
      av.reachedEnd = true
      setReachedEndInVisit(true)
    }
    const serverMark = currentMark(chatKey)
    // Only the initial snapshot of a first-ever visit has no backlog.
    const baseline = av.visit.mark ?? serverMark ?? lookStateRef.current.wanted
    if (baseline === undefined) {
      if (newestAtRef.current > 0) requestLook(newestAtRef.current)
      return
    }
    const floor = Math.max(baseline, serverMark ?? baseline, lookStateRef.current.wanted ?? baseline)
    const unseen = firstNew(seenEntriesRef.current, floor, liveMeRef.current, liveUsersRef.current).entries
    const targetAt = seenInOrder(unseen, av.seenKeys, intentionalEnd)
    if (targetAt !== undefined) requestLook(targetAt)
  }, [chatKey, requestLook, scrollRef, itemRefs, jumpHoldRef])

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

  // Track real on-screen visibility of `.chat`.
  useLayoutEffect(() => {
    const b = scrollRef.current
    if (!b) return
    setChatVisible(b.clientHeight > 0 && b.clientWidth > 0)
  }, [route, scrollRef])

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
  }, [scrollRef])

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
    if (liveState !== "open" && activeVisit?.visit.chatKey === chatKey && activeVisit.visit.state === "hidden") {
      disconnectedWhileHiddenRef.current = true
    }
  }, [liveState, chatKey])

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
    if (liveState === "open" && liveHellos !== prevHellosRef.current) {
      prevHellosRef.current = liveHellos
      if (!archivedRef.current) {
        applyLookAction(reconnectLook(lookStateRef.current, currentMark(chatKey), Date.now()))
      }
    }
  }, [liveState, liveHellos, chatKey, applyLookAction])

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
    }
  }, [chatVisible, chatKey, flushLookNow, cancelInFlightUnread, setPlacingUnread, unreadOlderDoneRef])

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
      }
    }
  }, [chatKey, guest, projectId, flushLookNow, cancelInFlightUnread])

  // Visit start / wake-up decision.
  useLayoutEffect(() => {
    if (!chatVisible || !pageVisible) return
    if (liveState !== "open") return
    if (disconnectedWhileHiddenRef.current && liveHellos <= hiddenAtHellosRef.current) return
    disconnectedWhileHiddenRef.current = false

    const nowMs = Date.now()
    const serverMark = currentMark(chatKey)
    let av = activeVisit

    if (av && av.visit.chatKey === chatKey && av.visit.state === "hidden") {
      const arrived = Boolean(av.visit.cameWhileHidden) || newestNonOwnAt > (av.hiddenNewestAt ?? 0)
      const step = showVisit(av.visit, serverMark, nowMs, arrived)
      if (step.visit) {
        if (step.isNew) {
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
      const found = firstNew(seenEntries, markVal, me, users)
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
        const sent = order("older", { project: projectId, before, since: markVal })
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

    const found = firstNew(seenEntries, markVal, me, users)
    av.lineKey = found.firstKey
    av.decided = true
    setVisitLineKey(found.firstKey)
    setVisitMark(markVal)
    setReachedEndInVisit(false)
    setPlacingUnread(false)
    setVisitTick(t => t + 1)
  }, [
    chatVisible,
    pageVisible,
    visibilitySeq,
    liveState,
    liveHellos,
    me,
    users,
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
    inFlightUnread,
    unreadTimeout,
    unreadOlderDoneRef,
    setPlacingUnread,
    setUnreadOlderTick,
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
  }, [evaluateSeen, scrollRef])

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
  }, [opts.renderedCount, seenEntries, chatVisible, pageVisible, liveState, visitLineKey, placingUnread, visitTick, evaluateSeen, itemRefs])

  const onUserScroll = useCallback((atEnd: boolean) => {
    jumpHoldRef.current = false
    archiveHoldRef.current = false
    evaluateSeen(atEnd)
  }, [evaluateSeen, jumpHoldRef])

  const onToEnd = useCallback(() => {
    jumpHoldRef.current = false
    archiveHoldRef.current = false
    evaluateSeen(true)
  }, [evaluateSeen, jumpHoldRef])

  return {
    visitLineKey,
    visitMark,
    // Keep the visit divider fixed. After acknowledgement (or a clean open),
    // later arrivals can still accumulate while the reader browses again.
    countAfter: visitLineKey && !reachedEndInVisit ? visitMark
      : readThrough === undefined ? visitMark : Math.max(visitMark ?? 0, readThrough),
    reachedEndInVisit,
    visible: chatVisible && pageVisible,
    visibilitySeq,
    onUserScroll,
    onToEnd,
  }
}
