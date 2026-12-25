/** Blood Atlas interactive SVG map, real SVG mapGround, ResizeObserver host, keyboard/SR list, and live region. */
import { memo, useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type CSSProperties } from "react"
import type { Project } from "../../types.ts"
import { svgUrl } from "../game/art.tsx"
import { useThemeMode } from "../game/kit.tsx"
import type { SigilTone } from "../game/sigil/icons.ts"
import { mapGround } from "../game/sigil/world.ts"
import { Citadel } from "./citadel.tsx"
import {
  layoutAtlas,
  type AtlasLayout,
  type CrackLayout,
  type LabelLayout,
  type PlaceLayout,
  type VeinLayout,
} from "./layout.ts"
import type { AtlasModel } from "./model.ts"
import { PlaceLabel, PlaceSign } from "./sign.tsx"

/** Real engraved SVG ground from sigil/world.ts (mapGround grid + topo + rings) plus elliptical proximity guides. */
const AtlasGround = memo(function AtlasGround({
  width,
  height,
  cx,
  cy,
}: {
  width: number
  height: number
  cx: number
  cy: number
}) {
  const theme = useThemeMode()
  const tone: SigilTone = theme === "light" ? "light" : "dark"
  const patId = useId().replace(/[^a-z0-9]/gi, "")

  const groundUrls = useMemo(() => ({
    grid: svgUrl(mapGround("grid", { tone, size: 240 })),
    rings: svgUrl(mapGround("rings", { tone, size: 240 })),
    topo: svgUrl(mapGround("topo", { tone, size: 240 })),
  }), [tone])

  const rxMax = Math.max(40, width * 0.45)
  const ryMax = Math.max(40, height * 0.45)
  const ringDim = Math.round(Math.min(width, height) * 0.92)
  const topoW = Math.round(width * 0.96)
  const topoH = Math.round(height * 0.96)

  return <g className="atlas-rings" aria-hidden="true">
    <defs>
      <pattern id={`ag-${patId}`} width="240" height="240" patternUnits="userSpaceOnUse">
        <image href={groundUrls.grid} width="240" height="240" opacity="0.28" />
      </pattern>
    </defs>

    {/* Faint tiled engraved grid ground */}
    <rect x="0" y="0" width={width} height={height} fill={`url(#ag-${patId})`} />

    {/* Faint topographical contour & compass rings from mapGround */}
    <image
      href={groundUrls.topo}
      x={Math.round((width - topoW) / 2)}
      y={Math.round((height - topoH) / 2)}
      width={topoW}
      height={topoH}
      preserveAspectRatio="none"
      opacity="0.22"
    />
    <image
      href={groundUrls.rings}
      x={Math.round(cx - ringDim / 2)}
      y={Math.round(cy - ringDim / 2)}
      width={ringDim}
      height={ringDim}
      opacity="0.26"
    />

    {/* Subtle proximity-ring guides (Inner: Angel/Live -> Middle: Active -> Outer: Waiting/Planned) */}
    <ellipse className="atlas-ring" cx={cx} cy={cy} rx={Math.round(rxMax * 0.48)} ry={Math.round(ryMax * 0.48)} />
    <ellipse className="atlas-ring-dashed" cx={cx} cy={cy} rx={Math.round(rxMax * 0.76)} ry={Math.round(ryMax * 0.76)} />
    <ellipse className="atlas-ring" cx={cx} cy={cy} rx={Math.round(rxMax * 0.98)} ry={Math.round(ryMax * 0.98)} />
  </g>
})

const AtlasVeins = memo(function AtlasVeins({ veins }: { veins: VeinLayout[] }) {
  return <g className="atlas-veins">
    {veins.map((v, idx) => {
      const sparkStyle: CSSProperties | undefined = v.flow === "active"
        ? ({
            offsetPath: `path("${v.d}")`,
            animationDelay: `${((idx % 5) * 0.45).toFixed(2)}s`,
          } as CSSProperties)
        : undefined
      return (
        <g key={v.id}>
          <path className="atlas-vein-bed" d={v.d} />
          <path className="atlas-vein-line" data-flow={v.flow} d={v.d} />
          {v.flow === "active" && <>
            <path className="atlas-vein-pulse" d={v.d} />
            <circle className="atlas-vein-spark" r="2.8" style={sparkStyle} />
          </>}
        </g>
      )
    })}
  </g>
})

const AtlasCracks = memo(function AtlasCracks({ cracks }: { cracks: CrackLayout[] }) {
  if (!cracks.length) return null
  return <g className="atlas-cracks">
    {cracks.map(cr => <path key={cr.placeId} className="atlas-vein-crack" d={cr.d} />)}
  </g>
})

const AtlasLeaders = memo(function AtlasLeaders({ labels }: { labels: LabelLayout[] }) {
  return <g className="atlas-leaders">
    {labels.map(lb => lb.leader ? (
      <line
        key={lb.placeId}
        className="atlas-leader"
        x1={lb.leader.x1}
        y1={lb.leader.y1}
        x2={lb.leader.x2}
        y2={lb.leader.y2}
      />
    ) : null)}
  </g>
})

function matchesId(place: PlaceLayout, targetId: string | null): boolean {
  if (!targetId) return false
  return place.id === targetId || place.ids.includes(targetId)
}

const AtlasSigns = memo(function AtlasSigns({
  places,
  leaderAvatars,
  leaderNames,
  selectedId,
  focusedId,
  freshIds,
  onSelectPlace,
}: {
  places: PlaceLayout[]
  leaderAvatars: Readonly<Record<string, number>>
  leaderNames?: Readonly<Record<string, string>>
  selectedId: string | null
  focusedId: string | null
  freshIds?: ReadonlySet<string>
  onSelectPlace: (place: PlaceLayout) => void
}) {
  const byId = useMemo(() => new Map(places.map(p => [p.id, p])), [places])
  const handleSelect = useCallback((id: string) => {
    const found = byId.get(id)
    if (found) onSelectPlace(found)
  }, [byId, onSelectPlace])

  return <g className="atlas-places">
    {places.map(p => (
      <PlaceSign
        key={p.id}
        place={p}
        heroAvatar={p.hero ? leaderAvatars[p.hero] : undefined}
        heroName={p.hero ? leaderNames?.[p.hero] : undefined}
        selected={matchesId(p, selectedId)}
        focused={matchesId(p, focusedId)}
        fresh={freshIds?.has(p.id)}
        onSelect={handleSelect}
      />
    ))}
  </g>
})

const AtlasLabels = memo(function AtlasLabels({
  labels,
  places,
  selectedId,
  focusedId,
  onSelectPlace,
}: {
  labels: LabelLayout[]
  places: PlaceLayout[]
  selectedId: string | null
  focusedId: string | null
  onSelectPlace: (place: PlaceLayout) => void
}) {
  const byId = useMemo(() => new Map(places.map(p => [p.id, p])), [places])
  const handleSelect = useCallback((id: string) => {
    const found = byId.get(id)
    if (found) onSelectPlace(found)
  }, [byId, onSelectPlace])

  return <g className="atlas-labels">
    {labels.map(lb => {
      const p = byId.get(lb.placeId)
      const isSelected = p ? matchesId(p, selectedId) : lb.placeId === selectedId
      const isFocused = p ? matchesId(p, focusedId) : lb.placeId === focusedId
      return (
        <PlaceLabel
          key={lb.placeId}
          label={lb}
          selected={isSelected}
          focused={isFocused}
          onSelect={handleSelect}
        />
      )
    })}
  </g>
})

export type AtlasMapViewProps = {
  project: Project
  model: AtlasModel
  layout: AtlasLayout
  leaderAvatars: Readonly<Record<string, number>>
  leaderNames?: Readonly<Record<string, string>>
  selectedId: string | null
  focusedId: string | null
  freshIds?: ReadonlySet<string>
  liveWave?: number
  announcement?: string
  onSelectPlace: (place: PlaceLayout) => void
  onSelectEntry: (id: string) => void
  onSelectCitadel: () => void
  onClearSelection: () => void
  onFocusPlace: (id: string | null) => void
}

/** Pure Blood Atlas map view (props in, no live store) so tests can render it directly with renderToStaticMarkup. */
export const AtlasMapView = memo(function AtlasMapView({
  project,
  model,
  layout,
  leaderAvatars,
  leaderNames,
  selectedId,
  focusedId,
  freshIds,
  liveWave = 0,
  announcement,
  onSelectPlace,
  onSelectEntry,
  onSelectCitadel,
  onClearSelection,
  onFocusPlace,
}: AtlasMapViewProps) {
  const isEmpty = model.places.length === 0
  const { citadel } = layout
  const hintTop = Math.min(layout.height - 28, citadel.caption.y + citadel.caption.h + 18)

  return <section className="atlas-map" aria-label={`${project.name} map`}>
    <svg
      className="atlas-svg"
      aria-hidden="true"
      viewBox={`0 0 ${layout.width} ${layout.height}`}
      onClick={onClearSelection}
    >
      {/* Exact draw order: ground/rings, veins, cracks, leaders, citadel, signs, labels */}
      <AtlasGround width={layout.width} height={layout.height} cx={citadel.cx} cy={citadel.cy} />
      <AtlasVeins veins={layout.veins} />
      <AtlasCracks cracks={layout.cracks} />
      <AtlasLeaders labels={layout.labels} />
      <Citadel
        citadel={citadel}
        delivered={model.citadel.delivered}
        stuck={model.citadel.stuck}
        active={model.citadel.active}
        liveWave={liveWave}
        selected={selectedId === "citadel"}
        focused={focusedId === "citadel"}
        onSelect={onSelectCitadel}
      />
      <AtlasSigns
        places={layout.places}
        leaderAvatars={leaderAvatars}
        leaderNames={leaderNames}
        selectedId={selectedId}
        focusedId={focusedId}
        freshIds={freshIds}
        onSelectPlace={onSelectPlace}
      />
      <AtlasLabels
        labels={layout.labels}
        places={layout.places}
        selectedId={selectedId}
        focusedId={focusedId}
        onSelectPlace={onSelectPlace}
      />
    </svg>

    {isEmpty && (
      <p className="atlas-empty-note" style={{ top: `${hintTop}px` }}>
        {project.archived
          ? "No quests yet."
          : `No quests yet. Write below what you want ${project.name} to do.`}
      </p>
    )}

    {/* Screen-reader and keyboard equivalent in reading order; focused entries mark their place on the map */}
    <div className="atlas-sr-only">
      <ul className="atlas-sr-list" aria-label={`${project.name} quests and places`}>
        {model.list.map(entry => {
          const detail = model.byId[entry.id]
          const nowText = detail?.kind === "quest" ? detail.status.now : entry.summary
          const etaText = detail?.kind === "quest" && detail.eta
            ? [detail.eta.text, detail.eta.longer].filter(Boolean).join(". ")
            : ""
          return (
            <li key={entry.id}>
              <button
                type="button"
                data-sr-place={entry.id}
                data-state={entry.state}
                data-needs={entry.needs || undefined}
                onFocus={() => onFocusPlace(entry.id)}
                onBlur={() => onFocusPlace(null)}
                onClick={() => onSelectEntry(entry.id)}
              >
                {entry.title}. {entry.sub}. {nowText}{etaText ? ` ${etaText}.` : ""}
              </button>
            </li>
          )
        })}
        <li>
          <button
            type="button"
            data-sr-place="citadel"
            onFocus={() => onFocusPlace("citadel")}
            onBlur={() => onFocusPlace(null)}
            onClick={onSelectCitadel}
          >
            {project.name} Citadel. {model.citadel.delivered} delivered
            {model.citadel.stuck > 0 ? `, ${model.citadel.stuck} stuck` : ", nothing stuck"}.
          </button>
        </li>
      </ul>
    </div>

    {/* Politely announces when something new needs the owner */}
    <div className="atlas-sr-only" aria-live="polite" aria-atomic="true">
      {announcement ?? ""}
    </div>
  </section>
})

export type AtlasMapProps = {
  project: Project
  model: AtlasModel
  leaderAvatars: Readonly<Record<string, number>>
  leaderNames?: Readonly<Record<string, string>>
  selectedId: string | null
  announcement: string
  onSelectPlace: (place: PlaceLayout) => void
  onSelectEntry: (id: string) => void
  onSelectCitadel: () => void
  onClearSelection: () => void
}

function isWritingFocused(): boolean {
  if (typeof document === "undefined") return false
  const el = document.activeElement
  return !!el && !!el.closest?.(".atlas .write")
}

export const AtlasMap = memo(function AtlasMap({
  project,
  model,
  leaderAvatars,
  leaderNames,
  selectedId,
  announcement,
  onSelectPlace,
  onSelectEntry,
  onSelectCitadel,
  onClearSelection,
}: AtlasMapProps) {
  const hostRef = useRef<HTMLDivElement>(null)
  const [size, setSize] = useState<{ width: number; height: number }>(() => {
    if (typeof window === "undefined") return { width: 390, height: 520 }
    const w = Math.max(320, Math.round(window.innerWidth >= 1180 ? window.innerWidth - 268 - 384 : window.innerWidth))
    const h = Math.max(260, Math.round(window.innerHeight - 190))
    return { width: w, height: h }
  })
  const [focusedId, setFocusedId] = useState<string | null>(null)
  const [freshIds, setFreshIds] = useState<ReadonlySet<string>>(() => new Set())
  const [liveWave, setLiveWave] = useState(0)

  const measure = useCallback(() => {
    const el = hostRef.current
    if (!el || isWritingFocused()) return
    const rect = el.getBoundingClientRect()
    const w = Math.round(rect.width)
    const h = Math.round(rect.height)
    if (w < 80 || h < 80) return
    setSize(prev => (prev.width === w && prev.height === h ? prev : { width: w, height: h }))
  }, [])

  useLayoutEffect(() => {
    measure()
  }, [measure])

  useEffect(() => {
    const el = hostRef.current
    if (!el || typeof ResizeObserver === "undefined") return
    const ro = new ResizeObserver(() => measure())
    ro.observe(el)
    const onFocusOut = (e: FocusEvent) => {
      if ((e.target as Element | null)?.closest?.(".atlas .write")) {
        setTimeout(measure, 120)
      }
    }
    document.addEventListener("focusout", onFocusOut)
    return () => {
      ro.disconnect()
      document.removeEventListener("focusout", onFocusOut)
    }
  }, [measure])

  // Cache layout inputs by modelKey so frequent live updates that don't change the map never re-run layoutAtlas.
  const stableRef = useRef({
    key: model.modelKey,
    campaigns: model.campaigns,
    places: model.places,
    links: model.links,
  })
  if (stableRef.current.key !== model.modelKey) {
    stableRef.current = {
      key: model.modelKey,
      campaigns: model.campaigns,
      places: model.places,
      links: model.links,
    }
  }
  const stableKey = stableRef.current.key

  const layout = useMemo(
    () => layoutAtlas({
      width: size.width,
      height: size.height,
      campaigns: stableRef.current.campaigns,
      places: stableRef.current.places,
      links: stableRef.current.links,
    }),
    [stableKey, size.width, size.height],
  )

  // Real-event wave from Citadel when a quest goes live (never on first paint, never when hidden or reduced motion)
  const prevDeliveredRef = useRef<number | null>(null)
  useEffect(() => {
    const prev = prevDeliveredRef.current
    prevDeliveredRef.current = model.citadel.delivered
    if (prev === null || model.citadel.delivered <= prev) return
    if (typeof document !== "undefined" && document.hidden) return
    if (typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches) return
    setLiveWave(n => n + 1)
  }, [model.citadel.delivered])

  // Track newly appeared or state-changed places for a single subtle glow (only on real modelKey changes, never on resize).
  const prevStatesRef = useRef<{ key: string; map: Map<string, string> } | null>(null)
  useEffect(() => {
    const nextMap = new Map(layout.places.map(p => [p.id, `${p.state}:${p.needs ? 1 : 0}`]))
    const prev = prevStatesRef.current
    prevStatesRef.current = { key: stableKey, map: nextMap }
    if (!prev || prev.key === stableKey) return
    if (typeof document !== "undefined" && document.hidden) return
    if (typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches) return

    const changed = new Set<string>()
    for (const [id, sig] of nextMap) {
      if (prev.map.get(id) !== sig) changed.add(id)
    }
    if (!changed.size) return
    setFreshIds(changed)
    const t = setTimeout(() => setFreshIds(new Set()), 950)
    return () => clearTimeout(t)
  }, [layout, stableKey])

  return <div ref={hostRef} className="atlas-map-host">
    <AtlasMapView
      project={project}
      model={model}
      layout={layout}
      leaderAvatars={leaderAvatars}
      leaderNames={leaderNames}
      selectedId={selectedId}
      focusedId={focusedId}
      freshIds={freshIds}
      liveWave={liveWave}
      announcement={announcement}
      onSelectPlace={onSelectPlace}
      onSelectEntry={onSelectEntry}
      onSelectCitadel={onSelectCitadel}
      onClearSelection={onClearSelection}
      onFocusPlace={setFocusedId}
    />
  </div>
})
