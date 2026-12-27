/** Each quest walks its assigned route segments from Citadel to city, Cathedral, and back. */
import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type RefObject,
} from "react"
import { createPortal } from "react-dom"
import type { Quest } from "../../types.ts"
import { prefs, subscribePrefs } from "../effects/prefs.ts"
import { Icon } from "../icons.tsx"
import type { CathedralLayout } from "./cathedral.tsx"
import type { Party, WorldLayout, WorldModel } from "./cities.ts"
import { journeyState, type JourneyState } from "./journey-state.ts"
import { partyLayout, type PartyPosition } from "./party-layout.ts"
import { journeyPath, type JourneyLeg } from "./party-routes.ts"
import { roadPoints } from "./road-geometry.ts"
import css from "./party-journey.css" with { type: "text" }

type Role = "leader" | "builder" | "angel" | "checker" | "scout" | "tester" | "resident"
type TravelerSpec = { key: string; role: Role; avatar: number; seed: number }

type RoadTable = {
  points: { x: number; y: number }[]
  lengths: number[]
  total: number
}

function buildRoadTable(d: string): RoadTable {
  const points = roadPoints(d)
  let total = 0
  const lengths = points.map((p, i) => {
    const prev = points[i - 1]
    if (prev) total += Math.hypot(p.x - prev.x, p.y - prev.y)
    return total
  })
  return { points, lengths, total }
}

function pointAtPct(table: RoadTable, pct: number): { x: number; y: number } {
  const { points, lengths, total } = table
  if (!points.length) return { x: 0, y: 0 }
  if (!total || points.length === 1) return points[0]!
  const target = Math.max(0, Math.min(1, pct / 100)) * total
  let lo = 0
  let hi = lengths.length - 1
  while (lo < hi) {
    const mid = (lo + hi) >> 1
    if (lengths[mid]! < target) lo = mid + 1
    else hi = mid
  }
  if (lo === 0) return points[0]!
  const a = points[lo - 1]!
  const b = points[lo]!
  const la = lengths[lo - 1]!
  const lb = lengths[lo]!
  const span = lb - la
  const t = span > 0 ? (target - la) / span : 0
  return { x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t }
}

// Each layer has 12 rows with four walking, four resting and four working frames.
// Alternate the original smiths with new characters so a whole crew has distinct silhouettes.
const builders = [8, 12, 9, 13, 11, 14, 15, 16, 17]
function outfit(id: string) {
  let seed = 0
  for (const c of id) seed = (seed * 31 + c.charCodeAt(0)) >>> 0
  return seed
}

function workerRole(kind: Party["workers"][number]["kind"], who: string): Role {
  return kind === "judge" ? "angel" : kind === "checker" ? "checker"
    : who === "Scout" ? "scout" : who === "Tester" ? "tester" : "builder"
}

function crewSpecs(party: Party, quest: Quest, leg: JourneyLeg): TravelerSpec[] {
  const specs: TravelerSpec[] = []
  let builder = party.avatar
  const pushWorker = (member: Party["workers"][number]) => {
    const role = workerRole(member.kind, member.who)
    specs.push({
      key: member.key,
      role,
      avatar: role === "builder" ? builder++ : party.avatar,
      seed: outfit(member.key),
    })
  }
  const hasHero = Boolean(quest.hero)
  if (leg === "home") {
    specs.push({ key: "angel-lead", role: "angel", avatar: party.avatar, seed: outfit(party.id + ":angel") })
    for (const member of party.workers.filter(w => w.kind !== "judge" && w.kind !== "leader").slice(0, 6)) {
      pushWorker(member)
    }
    return specs
  }
  if (hasHero) {
    specs.push({ key: "leader", role: "leader", avatar: party.avatar, seed: 0 })
    for (const member of party.workers.filter(w => w.kind !== "leader").slice(0, 6)) {
      pushWorker(member)
    }
    return specs
  }
  const active = party.workers.slice(0, 6)
  if (!active.length) {
    specs.push({ key: "unassigned", role: "resident", avatar: party.avatar % 12, seed: outfit(party.id) })
    return specs
  }
  for (const member of active) pushWorker(member)
  return specs
}

function questHref(projectId: string, questId: string): string {
  return `#w/${encodeURIComponent(projectId)}/quest/${encodeURIComponent(questId)}`
}

export function Traveler({
  role,
  avatar = 1,
  seed = 0,
  foot,
  style: outerStyle,
}: {
  role: Role
  avatar?: number
  seed?: number
  foot?: number
  style?: CSSProperties
}) {
  const row = role === "angel" ? 10 : role === "leader" ? Math.max(0, avatar - 1) % 8
    : role === "resident" ? 12 + avatar : role === "checker" ? 18 : role === "scout" ? 19
    : role === "tester" ? 20 : builders[avatar % builders.length]!
  // The head and held item share the body's animation. Specialists keep their role's tool.
  const style: CSSProperties = row < 12 ? { backgroundPositionY: row / 11 * 100 + "%" } : {
    backgroundPositionY: (row - 12) / 35 * 100 + "%",
    "--head": (12 + (row + seed) % 12) / 35 * 100 + "%",
    "--tool": (24 + (role === "resident" || role === "builder" ? (row + Math.floor(seed / 12)) % 12 : row - 12)) / 35 * 100 + "%",
  } as CSSProperties
  return <span
    className="atlas-traveler"
    data-role={role}
    data-companion={row >= 12 || undefined}
    data-foot={foot !== undefined ? foot.toFixed(3) : undefined}
    style={outerStyle}
    aria-hidden="true"
  >
    <i style={style} />
  </span>
}

function workerCount(party: Party) {
  const n = party.workers.length
  return n === 1 ? "1 worker" : n + " workers"
}

type Inspection = { id: string; target: HTMLButtonElement; hover: boolean }

// Keep the details at reading size even when the camera is zoomed out.
function PartyDetail({
  projectId,
  party,
  target,
  detailRef,
  onClose,
  onHoverStart,
  onHoverEnd,
}: {
  projectId: string
  party: Party
  target: HTMLButtonElement
  detailRef: RefObject<HTMLDivElement | null>
  onClose: () => void
  onHoverStart: () => void
  onHoverEnd: () => void
}) {
  const stage = target.closest(".atlas-stage")
  if (!stage) return null
  const map = stage.getBoundingClientRect()
  const button = target.getBoundingClientRect()
  const x = button.left + button.width / 2 - map.left
  const y = button.top + button.height / 2 - map.top
  const place = y > (map.height - 48) / 2
    ? { bottom: Math.max(54, map.bottom - button.top + 6) }
    : { top: Math.max(6, button.bottom - map.top + 6) }
  const roles = new Map<string, number>()
  for (const { who } of party.workers) roles.set(who, (roles.get(who) ?? 0) + 1)
  return createPortal(<div
    ref={detailRef}
    className="atlas-party-detail"
    role="region"
    aria-label={`#${party.n} ${party.title}`}
    style={{ ...place, left: `clamp(6px, ${x}px - var(--card) / 2, 100% - var(--card) - 6px)` }}
    onPointerDown={e => e.stopPropagation()}
    onClick={e => e.stopPropagation()}
    onWheel={e => e.stopPropagation()}
    onPointerEnter={onHoverStart}
    onPointerLeave={onHoverEnd}
  >
    <b>#{party.n} {party.title}</b>
    <span>{party.hero} · {workerCount(party)}</span>
    {!!roles.size && <span>{[...roles].map(([name, n]) => n > 1 ? `${name} ×${n}` : name).join(" · ")}</span>}
    <strong>{party.status} · {Math.round(party.progress * 100)}%</strong>
    <a
      className="atlas-party-open"
      href={questHref(projectId, party.id)}
      onClick={e => {
        e.stopPropagation()
        onClose()
      }}
      onKeyDown={e => {
        if (e.key !== "Tab") return
        // The portal bubbles to Journey, whose Tab handler would refocus this link.
        e.stopPropagation()
        const next = e.shiftKey ? target : target.nextElementSibling
        if (!(next instanceof HTMLButtonElement)) return
        e.preventDefault()
        next.focus({ preventScroll: true })
      }}
      onBlur={e => {
        const next = e.relatedTarget as Node | null
        if (next && (target.contains(next) || detailRef.current?.contains(next))) return
        onClose()
      }}
    >
      Open quest
    </a>
  </div>, stage)
}

function Journey({
  projectId,
  party,
  journey,
  travelers,
  road,
  west,
  layoutSize,
  start,
  end,
  roomy,
  slot,
  feet,
  arriving,
  onSettled,
  open,
  detailRef,
  suppressFocusRef,
  inspect,
  onHoverStart,
  onHoverEnd,
}: {
  projectId: string
  party: Party
  journey: JourneyState
  travelers: readonly TravelerSpec[]
  road: string
  west: boolean
  layoutSize: { width: number; height: number; z: number }
  start: number
  end: number
  roomy: boolean
  slot: number
  feet: readonly number[]
  arriving: boolean
  onSettled: (id: string) => void
  open?: Inspection
  detailRef: RefObject<HTMLDivElement | null>
  suppressFocusRef: RefObject<HTMLButtonElement | null>
  inspect: (next?: Inspection) => void
  onHoverStart: () => void
  onHoverEnd: () => void
}) {
  const { id, state, progress } = party
  const held = journey.held
  const moving = !held && state !== "posted" && state !== "delivered"
  const pct = Math.round(progress * 100)
  const { width, height, z } = layoutSize
  const roadTable = useMemo(() => buildRoadTable(road), [road])

  const buttonRef = useRef<HTMLButtonElement | null>(null)
  const rafRef = useRef<number | null>(null)
  const previous = useRef({ road, leg: journey.leg, slot, feet: [...feet], width, height, z })
  const walkFromRef = useRef<{ slot: number; feet: number[]; road: string; z: number } | null>(null)

  const sameGeometry = previous.current.road === road
    && previous.current.leg === journey.leg
    && previous.current.width === width
    && previous.current.height === height
    && previous.current.z === z
  const walk = sameGeometry
    && !held
    && previous.current.slot >= start
    && previous.current.slot <= end
    && previous.current.slot !== slot

  const fromSnap = walk ? {
    slot: previous.current.slot,
    feet: previous.current.feet.length === feet.length ? [...previous.current.feet] : feet.map(() => previous.current.slot),
    road,
    z,
  } : null

  const applyOffsets = useCallback((leadPct: number, memberPcts: readonly number[]) => {
    const btn = buttonRef.current
    if (!btn) return
    const leadPt = pointAtPct(roadTable, leadPct)
    const nodes = btn.querySelectorAll<HTMLElement>(":scope > .atlas-traveler")
    for (let i = 0; i < nodes.length; i++) {
      const mp = memberPcts[i] ?? leadPct
      const pt = pointAtPct(roadTable, mp)
      const dx = (pt.x - leadPt.x) * z
      const dy = (pt.y - leadPt.y) * z
      nodes[i]!.style.translate = `${dx.toFixed(2)}px ${dy.toFixed(2)}px`
    }
  }, [roadTable, z])

  const stopRaf = useCallback(() => {
    if (rafRef.current !== null) {
      cancelAnimationFrame(rafRef.current)
      rafRef.current = null
    }
  }, [])

  useLayoutEffect(() => {
    walkFromRef.current = fromSnap
    previous.current = { road, leg: journey.leg, slot, feet: [...feet], width, height, z }
    if (!walk) {
      stopRaf()
      const btn = buttonRef.current
      if (btn) delete btn.dataset.walking
      applyOffsets(slot, feet)
    }
  })

  useEffect(() => {
    return () => stopRaf()
  }, [stopRaf])

  useEffect(() => {
    if (arriving && journey.leg === "home" && journey.confirmed && !walk) {
      onSettled(id)
    }
  }, [arriving, journey.leg, journey.confirmed, walk, id, onSettled])

  const startTrack = () => {
    stopRaf()
    const from = walkFromRef.current
    const btn = buttonRef.current
    if (!from || !btn || from.road !== road || from.z !== z || from.slot === slot) return
    const span = slot - from.slot
    const tick = () => {
      const live = parseFloat(getComputedStyle(btn).offsetDistance)
      if (!Number.isFinite(live)) {
        rafRef.current = null
        applyOffsets(slot, feet)
        return
      }
      const t = Math.max(0, Math.min(1, (live - from.slot) / span))
      const liveFeet = feet.map((target, i) => {
        const startFoot = from.feet[i] ?? from.slot
        return startFoot + (target - startFoot) * t
      })
      applyOffsets(live, liveFeet)
      if (btn.hasAttribute("data-walking")) {
        rafRef.current = requestAnimationFrame(tick)
      } else {
        rafRef.current = null
        applyOffsets(slot, feet)
      }
    }
    rafRef.current = requestAnimationFrame(tick)
  }

  const finishWalk = () => {
    stopRaf()
    if (buttonRef.current) delete buttonRef.current.dataset.walking
    applyOffsets(slot, feet)
    if (arriving && journey.leg === "home" && journey.confirmed) {
      onSettled(id)
    }
  }

  const leadPt = pointAtPct(roadTable, slot)
  const memberOffsets = feet.map(f => {
    const pt = pointAtPct(roadTable, f)
    return { dx: (pt.x - leadPt.x) * z, dy: (pt.y - leadPt.y) * z }
  })

  return <button
    ref={buttonRef}
    type="button"
    className="atlas-journey"
    data-size={travelers.length}
    aria-label={`#${party.n} ${party.title}. ${party.hero} · ${workerCount(party)}. ${party.status} · ${pct}%`}
    aria-expanded={!!open}
    onPointerEnter={e => {
      if (e.pointerType !== "mouse" || e.buttons) return
      onHoverStart()
      inspect({ id, target: e.currentTarget, hover: true })
    }}
    onPointerLeave={() => {
      if (open?.hover) onHoverEnd()
    }}
    onFocus={e => {
      if (suppressFocusRef.current === e.currentTarget) return
      if (e.currentTarget.matches(":focus-visible")) inspect({ id, target: e.currentTarget, hover: false })
    }}
    onBlur={e => {
      if (!open) return
      const next = e.relatedTarget as Node | null
      if (next && (e.currentTarget.contains(next) || detailRef.current?.contains(next))) return
      inspect(undefined)
    }}
    onKeyDown={e => {
      if (open && !e.shiftKey && e.key === "Tab") {
        const link = detailRef.current?.querySelector<HTMLAnchorElement>(".atlas-party-open")
        if (link) {
          e.preventDefault()
          link.focus({ preventScroll: true })
        }
      }
    }}
    onClick={e => {
      e.stopPropagation()
      inspect(open && !open.hover ? undefined : { id, target: e.currentTarget, hover: false })
    }}
    data-state={state}
    data-leg={journey.leg}
    data-quest={id}
    data-party={id}
    data-slot={slot}
    data-checkpoint={journey.checkpoint}
    data-confirmed={journey.confirmed || undefined}
    data-roomy={roomy || undefined}
    data-snap={!walk || undefined}
    data-held={held || undefined}
    data-active={moving || undefined}
    data-west={west || undefined}
    style={{
      offsetPath: `path("${road}")`,
      offsetDistance: slot + "%",
    } as CSSProperties}
    onTransitionRun={e => {
      if (e.propertyName !== "offset-distance") return
      e.currentTarget.dataset.walking = ""
      startTrack()
    }}
    onTransitionCancel={e => {
      if (e.propertyName !== "offset-distance") return
      finishWalk()
    }}
    onTransitionEnd={e => {
      if (e.propertyName !== "offset-distance") return
      finishWalk()
    }}
  >
    {travelers.map((member, i) => {
      const off = memberOffsets[i] ?? { dx: 0, dy: 0 }
      return <Traveler
        key={member.key}
        role={member.role}
        avatar={member.avatar}
        seed={member.seed}
        foot={feet[i] ?? slot}
        style={{ translate: `${off.dx.toFixed(2)}px ${off.dy.toFixed(2)}px` }}
      />
    })}
    {party.workers.length > 6 && <b aria-hidden="true">{party.workers.length}</b>}
    <span
      className="atlas-journey-label"
      data-motion-caption="party"
      data-quest={id}
      data-tone={party.needs ? "you" : held ? "wait" : moving ? "run" : "calm"}
      aria-hidden="true"
    >
      <span className="atlas-party-tag">#{party.n} {pct}%</span>
      <span className="atlas-journey-title">{party.title}</span>
      <span className="atlas-journey-meta">{party.hero} · {party.status}</span>
    </span>
    {open && (
      <PartyDetail
        projectId={projectId}
        target={open.target}
        party={party}
        detailRef={detailRef}
        onClose={() => inspect(undefined)}
        onHoverStart={onHoverStart}
        onHoverEnd={() => {
          if (open.hover) onHoverEnd()
        }}
      />
    )}
  </button>
}

type PartyEntry = {
  cityId: string
  cityName: string
  party: Party
  quest: Quest
  journey: JourneyState
  travelers: TravelerSpec[]
  road?: string
  arriving: boolean
}

function PartyOverflow({
  projectId,
  items,
  stage,
  open,
  setOpen,
}: {
  projectId: string
  items: readonly PartyEntry[]
  stage: Element
  open: boolean
  setOpen: (next: boolean) => void
}) {
  const panelId = useId()
  const rootRef = useRef<HTMLDivElement>(null)
  const toggleRef = useRef<HTMLButtonElement>(null)

  useEffect(() => {
    if (!open) return
    const outside = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false)
    }
    const escape = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || document.querySelector('dialog[open]:not(.atlas-full), [aria-modal="true"]')) return
      e.preventDefault()
      e.stopPropagation()
      setOpen(false)
      toggleRef.current?.focus({ preventScroll: true })
    }
    document.addEventListener("pointerdown", outside, true)
    document.addEventListener("keydown", escape, true)
    return () => {
      document.removeEventListener("pointerdown", outside, true)
      document.removeEventListener("keydown", escape, true)
    }
  }, [open, setOpen])

  const label = items.length === 1 ? "1 more party" : `${items.length} more parties`
  return createPortal(
    <div
      ref={rootRef}
      className="atlas-party-overflow"
      onPointerDown={e => e.stopPropagation()}
      onClick={e => e.stopPropagation()}
      onWheel={e => e.stopPropagation()}
    >
      <button
        ref={toggleRef}
        type="button"
        className="atlas-overflow-toggle"
        aria-expanded={open}
        aria-controls={panelId}
        aria-label={`Show ${label}`}
        onClick={() => setOpen(!open)}
      >
        <Icon name="list" size={16} />
        <span>+{items.length}</span>
      </button>
      {open && (
        <ul id={panelId} className="atlas-overflow-panel" aria-label="More traveling parties">
          {items.map(({ cityName, party }) => {
            const pct = Math.round(party.progress * 100)
            return (
              <li key={party.id}>
                <a
                  className="atlas-overflow-item"
                  href={questHref(projectId, party.id)}
                  data-party={party.id}
                  aria-label={`Open #${party.n} ${party.title}. ${cityName}. ${party.hero} · ${workerCount(party)}. ${pct}%`}
                  onClick={() => setOpen(false)}
                >
                  <span className="atlas-overflow-num">#{party.n}</span>
                  <span className="atlas-overflow-meta">
                    <b>{party.hero}</b>
                    <small>{cityName} · {workerCount(party)}</small>
                  </span>
                  <strong className="atlas-overflow-pct">{pct}%</strong>
                </a>
              </li>
            )
          })}
        </ul>
      )}
    </div>,
    stage,
  )
}

type WorkspaceMemory = {
  projectId: string
  states: Map<string, JourneyState>
  slots: Map<string, number>
  roads: Map<string, string>
  legs: Map<string, JourneyLeg>
  arriving: Set<string>
}

export function Journeys({
  projectId,
  world,
  layout,
  cathedral,
  cathedralPath,
  inactive,
}: {
  projectId: string
  world: WorldModel
  layout: WorldLayout
  cathedral: CathedralLayout
  cathedralPath: string
  inactive: boolean
}) {
  const { strength } = useSyncExternalStore(subscribePrefs, prefs, prefs)
  const containerRef = useRef<HTMLDivElement>(null)
  const detailRef = useRef<HTMLDivElement>(null)
  const suppressFocusRef = useRef<HTMLButtonElement | null>(null)
  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const [stage, setStage] = useState<Element | null>(null)
  const [overflowOpen, setOverflowOpen] = useState(false)
  const [, setSettleTick] = useState(0)

  useLayoutEffect(() => {
    setStage(containerRef.current?.closest(".atlas-stage") ?? null)
  }, [])

  const workspaceRef = useRef<WorkspaceMemory>({
    projectId,
    states: new Map(),
    slots: new Map(),
    roads: new Map(),
    legs: new Map(),
    arriving: new Set(),
  })

  const sameWorkspace = workspaceRef.current.projectId === projectId
  const prevStates = sameWorkspace ? workspaceRef.current.states : new Map<string, JourneyState>()
  const prevSlots = sameWorkspace ? workspaceRef.current.slots : new Map<string, number>()
  const prevRoads = sameWorkspace ? workspaceRef.current.roads : new Map<string, string>()
  const prevLegs = sameWorkspace ? workspaceRef.current.legs : new Map<string, JourneyLeg>()
  const prevArriving = sameWorkspace ? workspaceRef.current.arriving : new Set<string>()
  const reservedSlots = new Map<string, number>()

  const cityById = new Map(world.cities.map(city => [city.id, city]))
  const west = new Set(
    layout.cities
      .filter(({ box }) => box.x + box.w / 2 < layout.citadel.box.x + layout.citadel.box.w / 2)
      .map(city => city.id),
  )

  const nextStates = new Map<string, JourneyState>()
  const nextRoads = new Map<string, string>()
  const nextLegs = new Map<string, JourneyLeg>()
  const nextArriving = new Set<string>()

  const entries: PartyEntry[] = []
  for (const { party, cityId, quest } of world.journeys.values()) {
    const prev = prevStates.get(party.id)
    const journey = journeyState(quest, party.progress, prev)
    const road = journeyPath(layout, cathedralPath, cityId, journey.leg)
    const travelers = crewSpecs(party, quest, journey.leg)

    // Retain an arriving quest through its final movement even alongside active siblings.
    const justConfirmed = Boolean(
      prev
      && journey.leg === "home"
      && journey.confirmed
      && (prev.leg !== "home" || !prev.confirmed || prev.checkpoint < 1),
    )
    const arriving = justConfirmed || (prevArriving.has(party.id) && journey.leg === "home" && journey.confirmed)
    if (arriving) nextArriving.add(party.id)

    nextStates.set(party.id, journey)
    nextLegs.set(party.id, journey.leg)
    if (road) nextRoads.set(party.id, road)

    // Invalidate obsolete slots on rerouting, leg change, or checkpoint advance.
    const oldSlot = prevSlots.get(party.id)
    if (
      oldSlot !== undefined
      && road
      && prevRoads.get(party.id) === road
      && prevLegs.get(party.id) === journey.leg
      && prev?.checkpoint === journey.checkpoint
    ) {
      reservedSlots.set(party.id, oldSlot)
    }

    entries.push({
      cityId,
      cityName: cityById.get(cityId)?.name ?? world.citadel.name,
      party,
      quest,
      journey,
      travelers,
      road,
      arriving,
    })
  }

  const isActive = (entry: PartyEntry) =>
    !entry.journey.held && entry.party.state !== "posted" && entry.party.state !== "delivered"

  entries.sort((a, b) =>
    Number(b.arriving) - Number(a.arriving)
    || Number(isActive(b)) - Number(isActive(a))
    || Number(b.party.needs) - Number(a.party.needs)
    || a.party.n - b.party.n
    || a.party.id.localeCompare(b.party.id),
  )

  const roadEntries = entries
    .filter((item): item is PartyEntry & { road: string } => typeof item.road === "string" && item.road.length > 0)
    .map(item => ({
      id: item.party.id,
      cityId: item.cityId,
      road: item.road,
      leg: item.journey.leg,
      crew: item.travelers.length,
      checkpoint: item.journey.checkpoint,
    }))

  const placement = partyLayout(layout, roadEntries, reservedSlots, cathedral)
  const nextSlots = new Map<string, number>()
  const visible: (PartyEntry & PartyPosition & { road: string; feet: number[] })[] = []
  const overflow: PartyEntry[] = []

  for (const item of entries) {
    if (!item.road) {
      overflow.push(item)
      continue
    }
    const placed = placement.get(item.party.id)
    if (!placed || placed.overflow) {
      overflow.push(item)
      continue
    }
    nextSlots.set(item.party.id, placed.slot)
    const feet = placed.feet && placed.feet.length >= item.travelers.length
      ? [...placed.feet]
      : item.travelers.map((_, i) => placed.feet?.[i] ?? placed.slot)
    visible.push({ ...item, road: item.road, ...placed, feet })
  }

  useLayoutEffect(() => {
    workspaceRef.current = {
      projectId,
      states: nextStates,
      slots: nextSlots,
      roads: nextRoads,
      legs: nextLegs,
      arriving: nextArriving,
    }
  })

  const onSettled = useCallback((id: string) => {
    if (workspaceRef.current.projectId !== projectId) return
    if (!workspaceRef.current.arriving.delete(id)) return
    setSettleTick(t => t + 1)
  }, [projectId])

  useEffect(() => {
    if (!overflow.length && overflowOpen) setOverflowOpen(false)
  }, [overflow.length, overflowOpen])

  const [inspection, inspect] = useState<Inspection>()
  const active = visible.find(item => item.party.id === inspection?.id) ? inspection : undefined

  useEffect(() => {
    if (inspection && !active) inspect(undefined)
  }, [inspection, active])

  const cancelHoverClose = () => {
    if (hoverTimerRef.current !== undefined) {
      clearTimeout(hoverTimerRef.current)
      hoverTimerRef.current = undefined
    }
  }
  const scheduleHoverClose = () => {
    cancelHoverClose()
    hoverTimerRef.current = setTimeout(() => {
      hoverTimerRef.current = undefined
      inspect(current => (current?.hover ? undefined : current))
    }, 100)
  }

  useEffect(() => cancelHoverClose, [])

  useEffect(() => {
    if (!active) return
    const outside = (e: PointerEvent) => {
      const node = e.target as Node
      if (active.target.contains(node) || detailRef.current?.contains(node)) return
      inspect(undefined)
    }
    const escape = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || document.querySelector('dialog[open]:not(.atlas-full), [aria-modal="true"]')) return
      e.preventDefault()
      e.stopPropagation()
      const target = active.target
      inspect(undefined)
      suppressFocusRef.current = target
      target.focus({ preventScroll: true })
      suppressFocusRef.current = null
    }
    document.addEventListener("pointerdown", outside, true)
    document.addEventListener("keydown", escape, true)
    return () => {
      document.removeEventListener("pointerdown", outside, true)
      document.removeEventListener("keydown", escape, true)
    }
  }, [active])

  const layoutSize = { width: layout.width, height: layout.height, z: layout.fit.z }

  return <div
    ref={containerRef}
    className="atlas-journeys"
    style={{ "--party-scale": 1 / layout.fit.z } as CSSProperties}
    data-strength={inactive ? "none" : strength}
  >
    <style>{css}</style>
    {!world.cities.length && layout.citadel.art.y < 0 && <Gatehouse layout={layout} seed={outfit(world.citadel.name)} />}
    {visible.map(item => (
      <Journey
        key={item.party.id}
        projectId={projectId}
        party={item.party}
        journey={item.journey}
        travelers={item.travelers}
        road={item.road}
        west={west.has(item.cityId)}
        layoutSize={layoutSize}
        start={item.start}
        end={item.end}
        roomy={item.roomy}
        slot={item.slot}
        feet={item.feet}
        arriving={item.arriving}
        onSettled={onSettled}
        detailRef={detailRef}
        suppressFocusRef={suppressFocusRef}
        inspect={next => {
          cancelHoverClose()
          inspect(next)
        }}
        open={active?.id === item.party.id ? active : undefined}
        onHoverStart={cancelHoverClose}
        onHoverEnd={scheduleHoverClose}
      />
    ))}
    {overflow.length > 0 && stage && (
      <PartyOverflow
        projectId={projectId}
        items={overflow}
        stage={stage}
        open={overflowOpen}
        setOpen={setOverflowOpen}
      />
    )}
  </div>
}

/** These residents belong to the scenery. They have no quest, worker count or hit target. */
function Gatehouse({ layout, seed }: { layout: WorldLayout; seed: number }) {
  const { box } = layout.citadel
  return <div className="atlas-residents" aria-hidden="true"
    style={{ left: box.x + box.w / 2, top: box.y }}>
    {[0, 1, 2, 3, 4, 5].map((i) => {
      const side = i < 3 ? -1 : 1
      const gap = Math.min(48, (layout.width - box.w - 48) / 4)
      const offset = [0, gap, gap * .55][i % 3]!
      return <div key={i} style={{
        left: side * (box.w / 2 + 22 + offset),
        top: [-14, 1, 22, -10, -22, 13][i],
        transform: side === 1 ? "scaleX(-1)" : undefined,
      }}>
        <Traveler role="resident" avatar={[0, 3, 10, 11, 7, 9][i]} seed={seed} />
      </div>
    })}
  </div>
}
