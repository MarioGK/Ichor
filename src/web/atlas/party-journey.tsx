/** A road has one direction. Only new work can advance its party. */
import { useEffect, useState, useSyncExternalStore, type CSSProperties } from "react"
import { createPortal } from "react-dom"
import { Icon } from "../icons.tsx"
import { prefs, subscribePrefs } from "../effects/prefs.ts"
import type { City, WorldLayout, WorldModel } from "./cities.ts"
import css from "./party-journey.css" with { type: "text" }

type Party = NonNullable<City["party"]>
type Role = "leader" | "builder" | "angel"

/** Twelve rows, each with four walking, four waiting and four working frames. */
export function Traveler({ role, avatar = 1 }: { role: Role; avatar?: number }) {
  const row = role === "angel" ? 10 : role === "builder" ? [8, 9, 11][avatar % 3]! : Math.max(0, avatar - 1) % 8
  return <span className="atlas-traveler" data-role={role} aria-hidden="true">
    <i style={{ backgroundPositionY: row / 11 * 100 + "%" }} />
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
  // Keep large teams inside one road marker. The crest represents an idle quest.
  const group = party.workers.slice(0, 6)
  return <button type="button" className="atlas-journey" data-size={group.length}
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
    {!group.length && <Icon name="quests" size={16} />}
    {group.map((member, index) => <Traveler key={member.key} avatar={member.sigil ?? avatar + index}
      role={member.kind === "judge" ? "angel" : member.kind === "leader" ? "leader" : "builder"} />)}
    {party.workers.length > group.length && <b aria-hidden="true">{party.workers.length}</b>}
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
      if (e.key !== "Escape") return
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
    {parties.map(city => <Journey key={city.party!.id} party={city.party!} road={roads.get(city.id)!} west={west.has(city.id)}
      inspect={inspect} open={active?.target.dataset.party === city.party!.id ? active : undefined} />)}
  </div>
}
