/** A small ambient layer on working landmarks, with a brief burst on delivery. */
import { memo, useEffect, useRef, useState, useSyncExternalStore } from "react"
import { prefs, reducedMotion, subscribePrefs } from "../effects/prefs.ts"
import type { WorldLayout, WorldModel } from "./cities.ts"
import css from "./particles.css" with { type: "text" }

const MAX_LANDMARKS = 8

export const AtlasParticles = memo(function AtlasParticles({ world, layout, inactive }: {
  world: WorldModel
  layout: WorldLayout
  inactive: boolean
}) {
  const { strength } = useSyncExternalStore(subscribePrefs, prefs, prefs)
  const places = [{ ...world.citadel, id: "citadel" }, ...world.cities]
  const previous = useRef<Map<string, number> | undefined>(undefined)
  const [burst, setBurst] = useState<{ ids: string[]; at: number }>()

  useEffect(() => {
    const counts = new Map([
      ["citadel", world.citadel.delivered] as const,
      ...world.cities.map(city => [city.id, city.delivered] as const),
    ])
    const before = previous.current
    previous.current = counts
    if (!before || inactive || strength === "none" || reducedMotion() || document.hidden) return
    const ids = [...counts].filter(([id, count]) => count > (before.get(id) ?? count)).map(([id]) => id)
    if (ids.length) setBurst({ ids: ids.slice(0, MAX_LANDMARKS), at: Date.now() })
  }, [world, inactive, strength])

  useEffect(() => {
    if (!burst) return
    const timer = setTimeout(() => setBurst(undefined), 1600)
    return () => clearTimeout(timer)
  }, [burst])

  if (inactive || strength === "none") return null
  const layouts = new Map<string, Pick<WorldLayout["citadel"], "box" | "art">>([["citadel", layout.citadel] as const, ...layout.cities.map(city => [city.id, city] as const)])
  const active = places.filter(place => place.running > 0).slice(0, MAX_LANDMARKS).map(place => place.id)
  if (!active.length && !burst) return null

  return <div className="atlas-particles" aria-hidden="true" data-strength={strength}>
    <style>{css}</style>
    {[...new Set([...burst?.ids ?? [], ...active])].slice(0, MAX_LANDMARKS).map(id => {
      const place = layouts.get(id)
      if (!place) return null
      const { box, art } = place
      const delivered = burst?.ids.includes(id)
      return <div key={id} className="atlas-particle-anchor" data-landmark={id}
        style={{ left: box.x + art.x + art.w / 2, top: box.y + art.y + art.h / 2 }}>
        {active.includes(id) && <span className="atlas-embers"><i /><i /><i /></span>}
        {delivered && <span key={burst?.at} className="atlas-delivery-sparks"><i /><i /><i /><i /></span>}
      </div>
    })}
  </div>
})
