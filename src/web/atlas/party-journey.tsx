/** A road has one direction. Only new work can advance its party. */
import { useEffect, useState, useSyncExternalStore, type CSSProperties } from "react"
import { createPortal } from "react-dom"
import { prefs, subscribePrefs } from "../effects/prefs.ts"
import type { City, WorldLayout, WorldModel } from "./cities.ts"
import css from "./party-journey.css" with { type: "text" }

type Party = NonNullable<City["party"]>
type Role = "leader" | "builder" | "angel" | "checker" | "scout" | "tester" | "resident"

// Each layer has 12 rows with four walking, four resting and four working frames.
// Alternate the original smiths with new characters so a whole crew has distinct silhouettes.
const builders = [8, 12, 9, 13, 11, 14, 15, 16, 17]
function outfit(id: string) {
  let seed = 0
  for (const c of id) seed = (seed * 31 + c.charCodeAt(0)) >>> 0
  return seed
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

// Keep the details at reading size even when the camera is zoomed out.
function PartyDetail({ party, target }: { party: Party; target: HTMLButtonElement }) {
  const stage = target.closest(".atlas-stage")
  if (!stage) return null
  const map = stage.getBoundingClientRect()
  const button = target.getBoundingClientRect()
  const x = button.left + button.width / 2 - map.left
  const y = button.top + button.height / 2 - map.top
  const place = y > (map.height - 48) / 2
    ? { bottom: Math.max(50, map.bottom - button.top + 4) }
    : { top: Math.max(4, button.bottom - map.top + 4) }
  const roles = new Map<string, number>()
  for (const { who } of party.workers) roles.set(who, (roles.get(who) ?? 0) + 1)
  return createPortal(<div className="atlas-party-detail" role="tooltip"
    style={{ ...place, left: `clamp(6px, ${x}px - var(--card) / 2, 100% - var(--card) - 6px)` }}>
    <b>#{party.n} {party.title}</b>
    <span>{party.hero} · {workerCount(party)}</span>
    {!!roles.size && <span>{[...roles].map(([name, n]) => n > 1 ? `${name} ×${n}` : name).join(" · ")}</span>}
    <strong>{party.status} · {Math.round(party.progress * 100)}%</strong>
  </div>, stage)
}

function workerCount(party: Party) {
  const n = party.workers.length
  return n === 1 ? "1 worker" : n + " workers"
}

type Inspection = { target: HTMLButtonElement; hover: boolean }

function Journey({ party, road, west, open, inspect }: {
  party: Party; road: string; west: boolean
  open?: Inspection; inspect: (next?: Inspection) => void
}) {
  const { id, state, progress, avatar, needs } = party
  const held = needs || state === "paused" || state === "stopped" || state === "stuck" || state === "asking"
  // A retry can lower the quest's percentage. Retain the furthest checkpoint on this
  // road until the party changes. A fresh visit starts at the current live value.
  const [checkpoint, setCheckpoint] = useState(progress)
  if (!held && progress > checkpoint) setCheckpoint(progress)
  const moving = !held && state !== "posted" && state !== "delivered"
  // The Leader travels even between assignments. Count only actual work in the tooltip.
  const crew = party.workers.slice(0, 6).filter(w => w.kind !== "leader")
  let builder = avatar
  return <button type="button" className="atlas-journey" data-size={crew.length + 1}
    aria-label={`#${party.n} ${party.title}. ${party.hero} · ${workerCount(party)}. ${party.status} · ${Math.round(progress * 100)}%`}
    aria-expanded={!!open}
    onPointerEnter={e => { if (e.pointerType === "mouse" && !e.buttons) inspect({ target: e.currentTarget, hover: true }) }}
    onPointerLeave={() => { if (open?.hover) inspect() }}
    onFocus={e => { if (e.currentTarget.matches(":focus-visible")) inspect({ target: e.currentTarget, hover: false }) }}
    onBlur={() => { if (open) inspect() }}
    onClick={e => {
      e.stopPropagation()
      inspect(open && !open.hover ? undefined : { target: e.currentTarget, hover: false })
    }}
    data-state={state} data-party={id} data-held={held || undefined}
    data-active={moving || undefined} data-west={west || undefined}
    style={{ offsetPath: `path("${road}")`, offsetDistance: (16 + 68 * checkpoint) + "%" }}
    onTransitionRun={e => { e.currentTarget.dataset.walking = "" }}
    onTransitionCancel={e => { delete e.currentTarget.dataset.walking }}
    onTransitionEnd={e => { delete e.currentTarget.dataset.walking }}>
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
      data-tone={needs ? "you" : held ? "wait" : moving ? "run" : "calm"}
      aria-hidden="true"
    >
      <span className="atlas-journey-title">#{party.n} {party.title}</span>
      <span className="atlas-journey-meta">{party.hero} · {party.status} · {Math.round(progress * 100)}%</span>
    </span>
    {open && <PartyDetail target={open.target} party={party} />}
  </button>
}

export function Journeys({ world, layout, inactive }: { world: WorldModel; layout: WorldLayout; inactive: boolean }) {
  const { strength } = useSyncExternalStore(subscribePrefs, prefs, prefs)
  const roads = new Map(layout.roads.map(road => [road.id, road.d]))
  const west = new Set(layout.cities.filter(({ box }) => box.x + box.w / 2 < layout.citadel.box.x + layout.citadel.box.w / 2).map(city => city.id))
  const parties = world.cities.filter(city => city.party && roads.has(city.id))
    .sort((a, b) => Number(b.running > 0) - Number(a.running > 0) || Number(b.needs > 0) - Number(a.needs > 0))
    .slice(0, 8)
  const [inspection, inspect] = useState<Inspection>()
  const active = parties.find(city => city.party!.id === inspection?.target.dataset.party) && inspection
  useEffect(() => {
    if (!active) return
    const outside = (e: PointerEvent) => { if (!active.target.contains(e.target as Node)) inspect(undefined) }
    const escape = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || document.querySelector('dialog[open]:not(.atlas-full), [aria-modal="true"]')) return
      e.preventDefault()
      e.stopPropagation()
      inspect(undefined)
    }
    document.addEventListener("pointerdown", outside, true)
    document.addEventListener("keydown", escape, true)
    return () => {
      document.removeEventListener("pointerdown", outside, true)
      document.removeEventListener("keydown", escape, true)
    }
  }, [active])
  return <div className="atlas-journeys" style={{ "--party-scale": 1 / layout.fit.z } as CSSProperties} data-strength={inactive ? "none" : strength}>
    <style>{css}</style>
    {!world.cities.length && layout.citadel.art.y < 0 && <Gatehouse layout={layout} seed={outfit(world.citadel.name)} />}
    {parties.map(city => <Journey key={city.party!.id} party={city.party!} road={roads.get(city.id)!} west={west.has(city.id)}
      inspect={inspect} open={active?.target.dataset.party === city.party!.id ? active : undefined} />)}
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
