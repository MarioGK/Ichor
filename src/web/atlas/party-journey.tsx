/** A road has one direction. Only new work can advance its party. */
import { useState, useSyncExternalStore } from "react"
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

function Journey({ party, road, west }: { party: Party; road: string; west: boolean }) {
  const { id, state, progress, avatar, needs } = party
  const held = needs || state === "paused" || state === "stopped" || state === "stuck" || state === "asking"
  // A retry can lower the quest's percentage. Retain the furthest checkpoint on this
  // road until the party changes. A fresh visit starts at the current live value.
  const [checkpoint, setCheckpoint] = useState(progress)
  if (!held && progress > checkpoint) setCheckpoint(progress)
  const moving = !held && state !== "posted" && state !== "delivered"
  return <div className="atlas-journey" data-state={state} data-party={id} data-held={held || undefined}
    data-active={moving || undefined} data-west={west || undefined}
    style={{ offsetPath: `path("${road}")`, offsetDistance: (16 + 68 * checkpoint) + "%" }}
    onTransitionRun={e => { e.currentTarget.dataset.walking = "" }}
    onTransitionCancel={e => { delete e.currentTarget.dataset.walking }}
    onTransitionEnd={e => { delete e.currentTarget.dataset.walking }}>
    <Traveler role="leader" avatar={avatar} />
    {(state === "working" || state === "judging") &&
      <Traveler role={state === "judging" ? "angel" : "builder"} avatar={avatar} />}
  </div>
}

export function Journeys({ world, layout, inactive }: { world: WorldModel; layout: WorldLayout; inactive: boolean }) {
  const { strength } = useSyncExternalStore(subscribePrefs, prefs, prefs)
  const roads = new Map(layout.roads.map(road => [road.id, road.d]))
  const west = new Set(layout.cities.filter(({ box }) => box.x + box.w / 2 < layout.citadel.box.x + layout.citadel.box.w / 2).map(city => city.id))
  const parties = world.cities.filter(city => city.party && roads.has(city.id))
    .sort((a, b) => Number(b.running > 0) - Number(a.running > 0) || Number(b.needs > 0) - Number(a.needs > 0))
    .slice(0, 8)
  return <div className="atlas-journeys" aria-hidden="true" data-strength={inactive ? "none" : strength}>
    <style>{css}</style>
    {parties.map(city => <Journey key={city.party!.id} party={city.party!} road={roads.get(city.id)!} west={west.has(city.id)} />)}
  </div>
}
