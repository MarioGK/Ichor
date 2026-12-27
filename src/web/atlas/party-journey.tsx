/** A road has one direction. Only new work can advance its party. */
import {
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
  type RefObject,
} from "react"
import { createPortal } from "react-dom"
import { prefs, subscribePrefs } from "../effects/prefs.ts"
import { Icon } from "../icons.tsx"
import type { CathedralLayout } from "./cathedral.tsx"
import type { City, Party, WorldLayout, WorldModel } from "./cities.ts"
import { partyLayout, type PartyPosition } from "./party-layout.ts"
import css from "./party-journey.css" with { type: "text" }

type Role = "leader" | "builder" | "angel" | "checker" | "scout" | "tester" | "resident"

// Each layer has 12 rows with four walking, four resting and four working frames.
// Alternate the original smiths with new characters so a whole crew has distinct silhouettes.
const builders = [8, 12, 9, 13, 11, 14, 15, 16, 17]
function outfit(id: string) {
  let seed = 0
  for (const c of id) seed = (seed * 31 + c.charCodeAt(0)) >>> 0
  return seed
}

function isHeld(party: Party): boolean {
  return party.needs || party.state === "paused" || party.state === "stopped" || party.state === "stuck" || party.state === "asking"
}

function isActiveParty(party: Party): boolean {
  return !isHeld(party) && party.state !== "posted" && party.state !== "delivered"
}

function questHref(projectId: string, questId: string): string {
  return `#w/${encodeURIComponent(projectId)}/quest/${encodeURIComponent(questId)}`
}

export function Traveler({ role, avatar = 1, seed = 0 }: { role: Role; avatar?: number; seed?: number }) {
  const row = role === "angel" ? 10 : role === "leader" ? Math.max(0, avatar - 1) % 8
    : role === "resident" ? 12 + avatar : role === "checker" ? 18 : role === "scout" ? 19
    : role === "tester" ? 20 : builders[avatar % builders.length]!
  // The head and held item share the body's animation. Specialists keep their role's tool.
  const style: CSSProperties = row < 12 ? { backgroundPositionY: row / 11 * 100 + "%" } : {
    backgroundPositionY: (row - 12) / 35 * 100 + "%",
    "--head": (12 + (row + seed) % 12) / 35 * 100 + "%",
    "--tool": (24 + (role === "resident" || role === "builder" ? (row + Math.floor(seed / 12)) % 12 : row - 12)) / 35 * 100 + "%",
  } as CSSProperties
  return <span className="atlas-traveler" data-role={role} data-companion={row >= 12 || undefined} aria-hidden="true">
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
  road,
  west,
  checkpoint,
  start,
  end,
  roomy,
  slot,
  open,
  detailRef,
  suppressFocusRef,
  inspect,
  onHoverStart,
  onHoverEnd,
}: {
  projectId: string
  party: Party
  road: string
  west: boolean
  checkpoint: number
  start: number
  end: number
  roomy: boolean
  slot: number
  open?: Inspection
  detailRef: RefObject<HTMLDivElement | null>
  suppressFocusRef: RefObject<HTMLButtonElement | null>
  inspect: (next?: Inspection) => void
  onHoverStart: () => void
  onHoverEnd: () => void
}) {
  const { id, state, progress, avatar } = party
  const previous = useRef({ road, slot })
  const walk = previous.current.road === road && previous.current.slot >= start && previous.current.slot <= end
  useLayoutEffect(() => { previous.current = { road, slot } })
  const held = isHeld(party)
  const moving = !held && state !== "posted" && state !== "delivered"
  const pct = Math.round(progress * 100)
  // The Leader travels even between assignments. Count only actual work in the tooltip.
  const crew = party.workers.slice(0, 6).filter(w => w.kind !== "leader")
  let builder = avatar
  return <button
    type="button"
    className="atlas-journey"
    data-size={crew.length + 1}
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
    data-party={id}
    data-slot={slot}
    data-checkpoint={checkpoint}
    data-roomy={roomy || undefined}
    data-snap={!walk || undefined}
    data-held={held || undefined}
    data-active={moving || undefined}
    data-west={west || undefined}
    style={{
      offsetPath: `path("${road}")`,
      offsetDistance: slot + "%",
    } as CSSProperties}
    onTransitionRun={e => { e.currentTarget.dataset.walking = "" }}
    onTransitionCancel={e => { delete e.currentTarget.dataset.walking }}
    onTransitionEnd={e => { delete e.currentTarget.dataset.walking }}
  >
    <Traveler role="leader" avatar={avatar} />
    {crew.map(member => {
      const role = member.kind === "judge" ? "angel" : member.kind === "checker" ? "checker"
        : member.who === "Scout" ? "scout" : member.who === "Tester" ? "tester" : "builder"
      return <Traveler key={member.key} avatar={role === "builder" ? builder++ : avatar} role={role} seed={outfit(member.key)} />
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
  city: City
  party: Party
  road?: string
  checkpoint: number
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
          {items.map(({ city, party }) => {
            const pct = Math.round(party.progress * 100)
            return (
              <li key={party.id}>
                <a
                  className="atlas-overflow-item"
                  href={questHref(projectId, party.id)}
                  data-party={party.id}
                  aria-label={`Open #${party.n} ${party.title}. ${city.name}. ${party.hero} · ${workerCount(party)}. ${pct}%`}
                  onClick={() => setOpen(false)}
                >
                  <span className="atlas-overflow-num">#{party.n}</span>
                  <span className="atlas-overflow-meta">
                    <b>{party.hero}</b>
                    <small>{city.name} · {workerCount(party)}</small>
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

export function Journeys({
  projectId,
  world,
  layout,
  cathedral,
  inactive,
}: {
  projectId: string
  world: WorldModel
  layout: WorldLayout
  cathedral: CathedralLayout
  inactive: boolean
}) {
  const { strength } = useSyncExternalStore(subscribePrefs, prefs, prefs)
  const containerRef = useRef<HTMLDivElement>(null)
  const detailRef = useRef<HTMLDivElement>(null)
  const suppressFocusRef = useRef<HTMLButtonElement | null>(null)
  const hoverTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const [stage, setStage] = useState<Element | null>(null)
  const [overflowOpen, setOverflowOpen] = useState(false)

  useLayoutEffect(() => {
    setStage(containerRef.current?.closest(".atlas-stage") ?? null)
  }, [])

  const workspaceRef = useRef<{
    projectId: string
    checkpoints: Map<string, number>
    slots: Map<string, number>
  }>({
    projectId,
    checkpoints: new Map(),
    slots: new Map(),
  })

  const prevCheckpoints = workspaceRef.current.projectId === projectId
    ? workspaceRef.current.checkpoints
    : new Map<string, number>()
  const reservedSlots = workspaceRef.current.projectId === projectId
    ? new Map(workspaceRef.current.slots)
    : new Map<string, number>()

  const roads = new Map(layout.roads.map(road => [road.id, road.d]))
  const west = new Set(layout.cities.filter(({ box }) => box.x + box.w / 2 < layout.citadel.box.x + layout.citadel.box.w / 2).map(city => city.id))

  const rawParties: { city: City; party: Party; road?: string }[] = []
  for (const city of world.cities) {
    const road = roads.get(city.id)
    // A finished city keeps its latest delivery in the single-party caption.
    const parties = !city.parties.length && city.party ? [city.party] : city.parties
    for (const party of parties) {
      rawParties.push({ city, party, road })
    }
  }
  rawParties.sort((a, b) =>
    Number(isActiveParty(b.party)) - Number(isActiveParty(a.party))
    || Number(b.party.needs) - Number(a.party.needs)
    || a.party.n - b.party.n
    || a.party.id.localeCompare(b.party.id),
  )

  const nextCheckpoints = new Map<string, number>()
  const entries: PartyEntry[] = rawParties.map(item => {
    const held = isHeld(item.party)
    const prev = prevCheckpoints.get(item.party.id)
    // A retry can lower the quest's percentage. Retain the furthest checkpoint for this
    // quest while it stays on the map. A fresh visit starts at the current live value.
    const checkpoint = prev === undefined
      ? item.party.progress
      : !held && item.party.progress > prev
        ? item.party.progress
        : prev
    nextCheckpoints.set(item.party.id, checkpoint)
    // At a new checkpoint the old slot could displace a stationary party.
    if (checkpoint !== prev) reservedSlots.delete(item.party.id)
    return { ...item, checkpoint }
  })

  const roadEntries = entries
    .filter((item): item is PartyEntry & { road: string } => typeof item.road === "string" && item.road.length > 0)
    .map(item => ({ id: item.party.id, cityId: item.city.id, checkpoint: item.checkpoint }))
  // Routing changes the roads used to score Cathedral sites. Reserve the site actually drawn.
  const placement = partyLayout(layout, roadEntries, reservedSlots, cathedral)
  const nextSlots = new Map<string, number>()
  const visible: (PartyEntry & PartyPosition & { road: string })[] = []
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
    visible.push({ ...item, road: item.road, ...placed })
  }

  useLayoutEffect(() => {
    workspaceRef.current = {
      projectId,
      checkpoints: nextCheckpoints,
      slots: nextSlots,
    }
  })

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
        road={item.road}
        west={west.has(item.city.id)}
        checkpoint={item.checkpoint}
        start={item.start}
        end={item.end}
        roomy={item.roomy}
        slot={item.slot}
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
