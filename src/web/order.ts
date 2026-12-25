/** Pure ordering for Gods and Rooms in the menu, plus steady-order holding and Alt+1..9 lookup. */
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type FocusEventHandler, type MouseEventHandler, type PointerEventHandler, type TouchEventHandler, type UIEventHandler } from "react"
import { isStateLine } from "../status.ts"
import type { Message, Project, Quest, Room } from "../types.ts"
import { counts } from "./counts.ts"
import type { State } from "./live.ts"
import type { Route } from "./ui.tsx"

const useIsoLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect

export type OrderState = Pick<State, "project" | "room" | "quest" | "message" | "me">

export type SpaceSummary = {
  ask: number
  work: number
  reading: boolean
  quests: Quest[]
  lastMessage?: Message
  lastAt: number
  lastWroteAt?: number
}

const PHONE_QUERY = "(max-width: 759px)"

const isArchivedQuest = (q: Quest) => !!(q as { archived?: number }).archived

function latestMessages(messages: readonly Message[], match: (m: Message) => boolean): { lastMessage?: Message; lastWroteAt?: number } {
  let lastMessage: Message | undefined
  let lastWroteAt: number | undefined
  for (const m of messages) {
    if (!match(m)) continue
    if (!lastMessage || m.at > lastMessage.at) lastMessage = m
    if (!isStateLine(m) && (lastWroteAt === undefined || m.at > lastWroteAt)) lastWroteAt = m.at
  }
  return { lastMessage, lastWroteAt }
}

/** Summarises urgent quests, running work, and latest messages for one workspace. */
export function projectSummary(p: Project, state: OrderState, archivedRooms?: ReadonlySet<string>): SpaceSummary {
  const archivedR = archivedRooms ?? new Set(state.room.filter(r => r.archived).map(r => r.id))
  const quests = p.archived ? [] : state.quest.filter(q => q.project === p.id && !isArchivedQuest(q))
  const readingCount = p.archived
    ? 0
    : (p.god && !p.god.ended ? 1 : 0) + Object.entries(p.halls ?? {}).filter(([rid, run]) => !run.ended && !archivedR.has(rid)).length
  const pc = counts({
    projects: state.project,
    rooms: state.room,
    quests: state.quest,
    tasks: [],
    messages: state.message,
    guest: state.me?.role === "guest",
  }).forProject(p.id)
  const ask = pc.needsYou
  const work = pc.running + readingCount
  const { lastMessage, lastWroteAt } = latestMessages(state.message, m => m.project === p.id && !m.room)
  return { ask, work, reading: readingCount > 0, quests, lastMessage, lastAt: lastMessage?.at ?? 0, lastWroteAt }
}

/** Summarises urgent quests, running work, and latest messages for one room. */
export function roomSummary(
  r: Room,
  state: OrderState,
  archivedProjects?: ReadonlySet<string>,
  projectById?: ReadonlyMap<string, Project>,
): SpaceSummary {
  const guest = state.me?.role === "guest"
  const archivedP = archivedProjects ?? new Set(state.project.filter(p => p.archived).map(p => p.id))
  const projects = projectById ?? new Map(state.project.map(p => [p.id, p]))
  const quests = r.archived ? [] : state.quest.filter(q => q.room === r.id && !archivedP.has(q.project) && !isArchivedQuest(q))
  const readingCount = r.archived
    ? 0
    : r.gods.filter(id => {
        const p = projects.get(id)
        const run = p && !p.archived ? p.halls?.[r.id] : undefined
        return !!run && !run.ended
      }).length
  const rc = counts({
    projects: state.project,
    rooms: state.room,
    quests: state.quest,
    tasks: [],
    messages: state.message,
    guest,
  }).forRoom(r.id)
  const ask = guest ? 0 : rc.needsYou
  const work = rc.running + readingCount
  const { lastMessage, lastWroteAt } = latestMessages(state.message, m => m.room === r.id)
  return { ask, work, reading: readingCount > 0, quests, lastMessage, lastAt: lastMessage?.at ?? 0, lastWroteAt }
}

const rankOf = (ask: number, work: number) => (ask > 0 ? 0 : work > 0 ? 1 : 2)

function compareEntries(
  a: { rank: number; lastAt: number; name: string; id: string },
  b: { rank: number; lastAt: number; name: string; id: string },
): number {
  return a.rank - b.rank
    || b.lastAt - a.lastAt
    || a.name.localeCompare(b.name)
    || a.id.localeCompare(b.id)
}

/**
 * Pure ordering for Gods: needs the owner first, then work running (busy quests or God reading),
 * then the rest; within each group newest message first, ties by name, then id.
 * Guests see no Gods. Archived workspaces are excluded.
 */
export function orderProjects(state: OrderState): Project[] {
  if (state.me?.role === "guest") return []
  const archivedRooms = new Set(state.room.filter(r => r.archived).map(r => r.id))
  const rows = state.project
    .filter(p => !p.archived)
    .map(p => {
      const s = projectSummary(p, state, archivedRooms)
      return { item: p, rank: rankOf(s.ask, s.work), lastAt: s.lastAt, name: p.name, id: p.id }
    })
  rows.sort(compareEntries)
  return rows.map(x => x.item)
}

/**
 * Pure ordering for Rooms: needs the owner first (owner only), then work running,
 * then the rest; within each group newest message first, ties by name, then id.
 * Guests see only work running, then recent (nothing reveals what waits for the owner).
 */
export function orderRooms(state: OrderState): Room[] {
  const archivedProjects = new Set(state.project.filter(p => p.archived).map(p => p.id))
  const projectById = new Map(state.project.map(p => [p.id, p]))
  const rows = state.room
    .filter(r => !r.archived)
    .map(r => {
      const s = roomSummary(r, state, archivedProjects, projectById)
      return { item: r, rank: rankOf(s.ask, s.work), lastAt: s.lastAt, name: r.name, id: r.id }
    })
  rows.sort(compareEntries)
  return rows.map(x => x.item)
}

/**
 * Keeps existing ids in their held order while removing gone ones and appending new ones at the end,
 * so rows never shift under a finger or pointer while the order is held.
 */
export function reconcileOrder(heldIds: readonly string[], freshIds: readonly string[]): string[] {
  if (!heldIds.length) return [...freshIds]
  const freshSet = new Set(freshIds)
  const kept: string[] = []
  const keptSet = new Set<string>()
  for (const id of heldIds) {
    if (freshSet.has(id) && !keptSet.has(id)) {
      kept.push(id)
      keptSet.add(id)
    }
  }
  for (const id of freshIds) {
    if (!keptSet.has(id)) {
      kept.push(id)
      keptSet.add(id)
    }
  }
  return kept
}

// --- Shared on-screen order for Rail and App (Alt+1..9) ---

let shownProjectIds: readonly string[] | undefined

export function setShownProjects(ids: readonly string[] | undefined): void {
  shownProjectIds = ids ? [...ids] : undefined
}

/** Returns the God currently shown at 0-based index in the rail (used by Alt+1..9). */
export function shownProject(index: number, state: OrderState): Project | undefined {
  if (state.me?.role === "guest" || index < 0) return undefined
  const active = new Map(state.project.filter(p => !p.archived).map(p => [p.id, p]))
  if (shownProjectIds) {
    const ids = shownProjectIds.filter(id => active.has(id))
    const id = ids[index]
    return id ? active.get(id) : undefined
  }
  return orderProjects(state)[index]
}

// --- Steady rail hook ---

function matchesFocusVisible(target: EventTarget | null): boolean {
  if (!(target instanceof Element)) return false
  try { return target.matches(":focus-visible") } catch { return true }
}

function queryPhone(): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function"
    ? window.matchMedia(PHONE_QUERY).matches
    : false
}

export type RailListProps = {
  ref: (el: HTMLDivElement | null) => void
  onPointerEnter: PointerEventHandler<HTMLDivElement>
  onPointerMove: PointerEventHandler<HTMLDivElement>
  onPointerLeave: PointerEventHandler<HTMLDivElement>
  onPointerDown: PointerEventHandler<HTMLDivElement>
  onMouseEnter: MouseEventHandler<HTMLDivElement>
  onMouseLeave: MouseEventHandler<HTMLDivElement>
  onMouseDown: MouseEventHandler<HTMLDivElement>
  onTouchStart: TouchEventHandler<HTMLDivElement>
  onScroll: UIEventHandler<HTMLDivElement>
  onFocus: FocusEventHandler<HTMLDivElement>
  onBlur: FocusEventHandler<HTMLDivElement>
}

/**
 * Keeps the shown order of Gods and Rooms steady while interacted with on desktop
 * (mouse over, pointer/finger down, scrolling, keyboard focus, Alt held),
 * and freezes the phone menu while it stays open (refreshing on open and foreground return).
 */
export function useRailOrder(live: State, route: Route): {
  projects: Project[]
  rooms: Room[]
  listProps: RailListProps
} {
  const [isPhone, setIsPhone] = useState(queryPhone)
  const [, setTick] = useState(0)
  const listElRef = useRef<HTMLDivElement | null>(null)

  const flags = useRef({ hover: false, down: false, scrolling: false, focus: false, alt: false })
  const lastTouchAt = useRef(0)
  const downTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const scrollTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const wasDesktopHeld = useRef(false)
  const wasPhoneMenu = useRef(false)
  const foregroundRefresh = useRef(false)
  const phoneMenuOpenRef = useRef(false)
  const heldProjectIds = useRef<string[]>([])
  const heldRoomIds = useRef<string[]>([])

  const phoneMenuOpen = isPhone && route.at === "menu"
  phoneMenuOpenRef.current = phoneMenuOpen

  const isDesktopHeld = () => {
    const f = flags.current
    return f.hover || f.down || f.scrolling || f.focus || f.alt
  }

  const syncDesktopHold = () => {
    const nowHeld = isDesktopHeld()
    const prev = wasDesktopHeld.current
    wasDesktopHeld.current = nowHeld
    if (prev && !nowHeld) setTick(n => n + 1)
  }

  useEffect(() => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return
    const mq = window.matchMedia(PHONE_QUERY)
    const onChange = () => setIsPhone(mq.matches)
    setIsPhone(mq.matches)
    mq.addEventListener("change", onChange)
    return () => mq.removeEventListener("change", onChange)
  }, [])

  useEffect(() => {
    if (typeof window === "undefined") return
    const releaseDown = () => {
      if (!flags.current.down) return
      clearTimeout(downTimer.current)
      // Keep the row in place briefly so a click right after touchend/pointerup lands on the same row.
      downTimer.current = setTimeout(() => {
        flags.current.down = false
        syncDesktopHold()
      }, 80)
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Alt" || e.altKey) {
        flags.current.alt = true
        syncDesktopHold()
      }
    }
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === "Alt" || !e.altKey) {
        flags.current.alt = false
        syncDesktopHold()
      }
    }
    const onBlur = () => {
      clearTimeout(downTimer.current)
      flags.current.down = false
      flags.current.alt = false
      flags.current.hover = false
      syncDesktopHold()
    }
    const onVisible = () => {
      if (!document.hidden && phoneMenuOpenRef.current) {
        foregroundRefresh.current = true
        setTick(n => n + 1)
      }
    }
    window.addEventListener("pointerup", releaseDown, { passive: true })
    window.addEventListener("pointercancel", releaseDown, { passive: true })
    window.addEventListener("touchend", releaseDown, { passive: true })
    window.addEventListener("touchcancel", releaseDown, { passive: true })
    window.addEventListener("mouseup", releaseDown, { passive: true })
    window.addEventListener("keydown", onKeyDown, true)
    window.addEventListener("keyup", onKeyUp, true)
    window.addEventListener("blur", onBlur)
    document.addEventListener("visibilitychange", onVisible)
    window.addEventListener("pageshow", onVisible)
    return () => {
      clearTimeout(downTimer.current)
      clearTimeout(scrollTimer.current)
      window.removeEventListener("pointerup", releaseDown)
      window.removeEventListener("pointercancel", releaseDown)
      window.removeEventListener("touchend", releaseDown)
      window.removeEventListener("touchcancel", releaseDown)
      window.removeEventListener("mouseup", releaseDown)
      window.removeEventListener("keydown", onKeyDown, true)
      window.removeEventListener("keyup", onKeyUp, true)
      window.removeEventListener("blur", onBlur)
      document.removeEventListener("visibilitychange", onVisible)
      window.removeEventListener("pageshow", onVisible)
    }
  }, [])

  const freshProjects = useMemo(() => orderProjects(live), [live.project, live.room, live.quest, live.message, live.me])
  const freshRooms = useMemo(() => orderRooms(live), [live.project, live.room, live.quest, live.message, live.me])

  const freshProjectIds = freshProjects.map(p => p.id)
  const freshRoomIds = freshRooms.map(r => r.id)

  if (phoneMenuOpen) {
    if (!wasPhoneMenu.current || foregroundRefresh.current) {
      heldProjectIds.current = freshProjectIds
      heldRoomIds.current = freshRoomIds
      wasPhoneMenu.current = true
      foregroundRefresh.current = false
    } else {
      heldProjectIds.current = reconcileOrder(heldProjectIds.current, freshProjectIds)
      heldRoomIds.current = reconcileOrder(heldRoomIds.current, freshRoomIds)
    }
  } else {
    wasPhoneMenu.current = false
    foregroundRefresh.current = false
    const held = !isPhone && isDesktopHeld()
    wasDesktopHeld.current = held
    if (held) {
      heldProjectIds.current = reconcileOrder(heldProjectIds.current, freshProjectIds)
      heldRoomIds.current = reconcileOrder(heldRoomIds.current, freshRoomIds)
    } else {
      heldProjectIds.current = freshProjectIds
      heldRoomIds.current = freshRoomIds
    }
  }

  const projectById = new Map(freshProjects.map(p => [p.id, p]))
  const roomById = new Map(freshRooms.map(r => [r.id, r]))
  const projects = heldProjectIds.current.map(id => projectById.get(id)).filter((p): p is Project => !!p)
  const rooms = heldRoomIds.current.map(id => roomById.get(id)).filter((r): r is Room => !!r)

  const shownKey = projects.map(p => p.id).join("\0")
  useIsoLayoutEffect(() => {
    setShownProjects(shownKey ? shownKey.split("\0") : [])
  }, [shownKey])
  useEffect(() => () => setShownProjects(undefined), [])

  const listProps: RailListProps = {
    ref: el => { listElRef.current = el },
    onPointerEnter: e => {
      if (e.pointerType === "mouse") {
        flags.current.hover = true
        syncDesktopHold()
      }
    },
    onPointerMove: e => {
      if (e.pointerType === "mouse" && !flags.current.hover) {
        flags.current.hover = true
        syncDesktopHold()
      }
    },
    onPointerLeave: e => {
      if (e.pointerType === "mouse") {
        flags.current.hover = false
        syncDesktopHold()
      }
    },
    onPointerDown: e => {
      if (e.pointerType === "touch") lastTouchAt.current = Date.now()
      clearTimeout(downTimer.current)
      flags.current.down = true
      syncDesktopHold()
    },
    onMouseEnter: () => {
      if (Date.now() - lastTouchAt.current > 500) {
        flags.current.hover = true
        syncDesktopHold()
      }
    },
    onMouseLeave: () => {
      flags.current.hover = false
      syncDesktopHold()
    },
    onMouseDown: () => {
      clearTimeout(downTimer.current)
      flags.current.down = true
      syncDesktopHold()
    },
    onTouchStart: () => {
      lastTouchAt.current = Date.now()
      clearTimeout(downTimer.current)
      flags.current.down = true
      syncDesktopHold()
    },
    onScroll: () => {
      flags.current.scrolling = true
      syncDesktopHold()
      clearTimeout(scrollTimer.current)
      scrollTimer.current = setTimeout(() => {
        flags.current.scrolling = false
        syncDesktopHold()
      }, 250)
    },
    onFocus: e => {
      if (matchesFocusVisible(e.target)) {
        flags.current.focus = true
        syncDesktopHold()
      }
    },
    onBlur: e => {
      if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
        flags.current.focus = false
        syncDesktopHold()
      }
    },
  }

  return { projects, rooms, listProps }
}
