/** Pixel Atlas with live parties, growing settlements and thumb controls. */
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type MouseEvent as ReactMouseEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
  type RefObject,
} from "react"
import type { Project } from "../../types.ts"
import { svgUrl } from "../game/art.tsx"
import { Icon } from "../icons.tsx"
import { Button } from "../game/kit.tsx"
import { cityLevel, type RealmStyle } from "./growth.ts"
import { PixelTerrain } from "./pixel-terrain.tsx"
import { Journeys } from "./party-journey.tsx"
import { Weather } from "./weather.tsx"
import { AtlasParticles } from "./particles.tsx"
import { territory } from "./territory.ts"
import { Outposts, outpostRoads } from "./outposts.tsx"
import { tradeRoads } from "./trade-roads.ts"
import { roadNetwork } from "./road-geometry.ts"
import { RoadLayers } from "./road-surface.tsx"
import { landmarkLayout } from "./landmarks.ts"
import { cityParts } from "./city-parts.ts"
import { pixelFort } from "./pixel-fort.ts"
import { useCamera } from "./camera.ts"
import { cathedralRoad, cathedralSite } from "./cathedral-road.ts"
import { Cathedral, cathedralGate, cathedralInControls, type CathedralReview } from "./cathedral.tsx"
import { CathedralPanel } from "./cathedral-panel.tsx"
import { Citadel, PlaceBody, boxStyle } from "./citadel.tsx"
import {
  CONTROLS_H,
  placeWords,
  type Box,
  type City,
  type WorldLayout,
  type WorldModel,
} from "./cities.ts"
import css from "./world-map.css" with { type: "text" }

const ROAD_ORDER: Record<"calm" | "run" | "you", number> = {
  calm: 0,
  run: 1,
  you: 2,
}

export function worldRoadNetwork(layout: WorldLayout, land: ReturnType<typeof territory>) {
  const site = cathedralSite(layout)
  const cathedral = site.fallback ? cathedralInControls(layout) ?? site : site
  const { box, art } = cathedral
  const top = box.y + art.y
  const path = cathedralRoad(layout, cathedral)
  const height = Math.max(layout.height, box.y + box.h + 4)
  const walls = [box, { ...art, x: box.x + art.x, y: top, h: cathedralGate(cathedral).y - top }]
  const network = roadNetwork(layout, land, [...tradeRoads(layout), path],
    outpostRoads(layout, land.width, land.height, land.offset), { path, walls, height })
  return { ...network, cathedral, height }
}

type RoadNetwork = ReturnType<typeof worldRoadNetwork>

const WorldGroundAndRoads = memo(function WorldGroundAndRoads({
  width,
  height,
  roads,
  gateRoads,
  links,
  bridges,
}: {
  width: number
  height: number
  links: string[]
  gateRoads?: string[]
  roads: WorldLayout["roads"]
  bridges: string[]
}) {
  const orderedRoads = useMemo(
    () => [...roads].sort((a, b) => ROAD_ORDER[a.tone] - ROAD_ORDER[b.tone]),
    [roads],
  )

  return (
    <svg
      className="atlas-svg"
      aria-hidden="true"
      viewBox={`0 0 ${width} ${height}`}
      width={width}
      height={height}
    >
      {gateRoads?.map(d => <g key={d} fill="none" strokeLinecap="round" strokeLinejoin="round">
        <path className="atlas-road-bed" d={d} strokeWidth={6} />
        <path className="atlas-road-surface" d={d} stroke="#523d46" strokeWidth={4} />
      </g>)}
      <RoadLayers roads={orderedRoads} links={links} bridges={bridges} />
    </svg>
  )
})

const CityCard = memo(function CityCard({
  realmStyle,
  city,
  item,
  selected,
  onSelect,
  onFocus,
}: {
  realmStyle?: RealmStyle
  city: City
  item: WorldLayout["cities"][number]
  selected: boolean
  onSelect: (id: string) => void
  onFocus?: (box: Box) => void
}) {
  const { box, art, border } = item
  const buildingSrc = useMemo(
    () => svgUrl(pixelFort(city.slot, city.stage, city.tone, false, false, city.delivered, cityParts(city.founder, realmStyle))),
    [city.slot, city.stage, city.tone, city.delivered, city.founder, realmStyle],
  )
  const glowSrc = useMemo(
    () => (city.tone === "run" ? svgUrl(pixelFort(city.slot, city.stage, city.tone, true)) : undefined),
    [city.slot, city.stage, city.tone],
  )

  const words = placeWords(city).trim()
  const ariaLabel = words ? `${city.name}. ${words}` : `${city.name}.`
  const journey = city.parties.length === 1
    ? (() => {
        const party = city.parties[0]!
        return `${party.hero}, quest ${party.n}, ${Math.round(party.progress * 100)}% complete.`
      })()
    : city.parties.length > 1
      ? `${city.parties.length} quests: ${city.parties.map(p => `${p.hero} #${p.n} (${Math.round(p.progress * 100)}%)`).join(", ")}.`
      : undefined

  return (
    <li className="atlas-city-item">
      <button
        type="button"
        className="atlas-city"
        data-place={city.id}
        data-tone={city.tone}
        data-stage={city.stage}
        data-pin={art.y < 0 || undefined}
        data-selected={selected || undefined}
        data-holds={city.holds.join(" ")}
        data-members={city.quests.join(" ")}
        data-leaders={city.leaders.join(" ")}
        aria-label={ariaLabel + " Level " + cityLevel(city.delivered) + "."}
        aria-description={journey}
        title={journey}
        style={{ ...boxStyle(box), borderWidth: `${border}px` }}
        onClick={e => {
          e.stopPropagation()
          onSelect(city.id)
        }}
        onFocus={e => {
          // Pointer focus precedes the click. Moving the city now can move it out from under the tap.
          if (e.currentTarget.matches(":focus-visible")) onFocus?.(box)
        }}
      >
        <span
          className="atlas-city-frame"
          style={boxStyle(art, border)}
          aria-hidden="true"
        >
          <img
            className="atlas-city-art"
            src={buildingSrc}
            width={art.w}
            height={art.h}
            alt=""
            draggable={false}
          />
          {glowSrc && (
            <img
              className="atlas-city-glow"
              src={glowSrc}
              width={art.w}
              height={art.h}
              alt=""
              draggable={false}
            />
          )}
        </span>
        <PlaceBody layout={item} />
      </button>
    </li>
  )
})

export type WorldViewProps = {
  project: Project
  realmStyle?: RealmStyle
  world: WorldModel
  layout: WorldLayout
  land?: ReturnType<typeof territory>
  network?: RoadNetwork
  reviews?: readonly CathedralReview[]
  selectedId: string | null
  cathedralOpen?: boolean
  announcement?: string
  onSelectCity: (id: string) => void
  onSelectCitadel: () => void
  onSelectCathedral?: () => void
  cathedralRef?: RefObject<HTMLButtonElement | null>
  cathedralPanel?: ReactNode
  stageRef?: RefObject<HTMLDivElement | null>
  layerRef?: RefObject<HTMLDivElement | null>
  onFocusPlace?: (box: Box) => void
  isWhole?: boolean
  onZoomIn?: () => void
  onZoomOut?: () => void
  expanded?: boolean
  toggleSize?: () => void
  onWhole?: () => void
}

const NOOP = () => {}
const EMPTY_REVIEWS: readonly CathedralReview[] = []

/** Pure world map view (props in, no live store) so tests render it directly with renderToStaticMarkup. */
export const WorldView = memo(function WorldView({
  project,
  realmStyle,
  world,
  layout: layoutProp,
  land: landProp,
  network: networkProp,
  reviews,
  selectedId,
  cathedralOpen,
  announcement,
  onSelectCity,
  onSelectCitadel,
  onSelectCathedral,
  cathedralRef,
  cathedralPanel,
  stageRef,
  layerRef,
  onFocusPlace,
  isWhole,
  onZoomIn,
  onZoomOut,
  onWhole,
  expanded,
  toggleSize,
}: WorldViewProps) {
  const cityById = useMemo(() => new Map(world.cities.map(c => [c.id, c])), [world.cities])
  const needs = world.citadel.needs || world.cities.some(c => c.needs)
  const working = world.citadel.running || world.cities.some(c => c.running)
    || [project.god, project.memberGod].some(run => run && !run.ended)

  const noCities = world.cities.length === 0
  const hasQuests =
    world.citadel.running > 0
    || world.citadel.waiting > 0
    || world.citadel.needs > 0
    || world.citadel.delivered > 0
    || world.citadel.stuck > 0
    || world.citadel.holds.length > 0

  let emptyNote: string | null = null
  if (noCities) {
    if (!hasQuests) {
      emptyNote = project.archived
        ? "No quests yet."
        : `No quests yet. Write below what you want ${project.name} to do.`
    } else {
      emptyNote = "No active cities right now. New work opens one."
    }
  }

  // When layerRef is passed, useCamera owns layer.style.transform imperatively so re-renders never snap the camera.
  const land = useMemo(
    () => landProp ?? territory(layoutProp, world.citadel.delivered),
    [landProp, layoutProp, world.citadel.delivered],
  )
  const network = useMemo(
    () => networkProp ?? worldRoadNetwork(layoutProp, land),
    [networkProp, layoutProp, land],
  )
  const { layout, cathedral } = network
  const worldStyle: CSSProperties = {
    width: land.width, height: land.height,
    ...(cathedral.inControls && {
      "--map-fit-height": (layout.height * layout.fit.z + 2 * layout.fit.y + CONTROLS_H) + "px",
      "--map-fit-scale": layout.fit.z,
    }),
    transform: layerRef ? undefined : `translate(${layout.fit.x}px, ${layout.fit.y}px) scale(${layout.fit.z})`,
  }

  return (
    <section className="atlas-map" aria-label={`${project.name} map`} data-size={layout.size} data-full-grid={cathedral.inControls}>
      <style>{css}</style>
      <div ref={stageRef} className="atlas-stage">
        <div ref={layerRef} className="atlas-world" style={worldStyle}
          data-labels={JSON.stringify([layout.citadel, ...layout.cities].map(({ box, body }) =>
            [box.x + body.x, box.y + body.y, body.w, body.h]))}>
          <div className="atlas-country" style={{ left: -land.offset }}>
            <PixelTerrain className="atlas-realm" sky={layout.citadel.art.y < 0} realmStyle={realmStyle} width={land.width} height={land.height} homeland={land.homeland} seed={project.id} />
            <Outposts world={world} layout={layout} width={land.width} height={land.height} offset={land.offset} roads={network.outer} bridges={network.outerBridges} />
          </div>
          <Weather width={land.width} offset={land.offset} height={land.homeland.height} />
          <div className="atlas-heartland" style={{ width: layout.width, height: network.height }}>
            <WorldGroundAndRoads width={layout.width} height={network.height} roads={layout.roads} gateRoads={layout.gateRoads} links={network.links} bridges={network.bridges} />

            <Citadel
              identity={project.id}
              logoId={project.logo?.show?.id}
              godTone={needs ? "you" : working ? "run" : "calm"}
              realmStyle={realmStyle}
              place={world.citadel}
              layout={layout.citadel}
              selected={selectedId === "citadel"}
              onSelect={onSelectCitadel}
              onFocus={onFocusPlace}
            />

            <Cathedral
              layout={cathedral}
              reviews={reviews}
              open={Boolean(cathedralOpen)}
              onSelect={onSelectCathedral ?? NOOP}
              onFocus={onFocusPlace}
              buttonRef={cathedralRef}
            />

            <ul className="atlas-cities" aria-label="Cities">
              {layout.cities.map(item => {
                const city = cityById.get(item.id)
                if (!city) return null
                return (
                  <CityCard
                    realmStyle={realmStyle}
                    key={city.id}
                    city={city}
                    item={item}
                    selected={selectedId === city.id}
                    onSelect={onSelectCity}
                    onFocus={onFocusPlace}
                  />
                )
              })}
            </ul>
            <Journeys key={`journeys-${project.id}`} projectId={project.id} world={world} layout={layout} cathedral={cathedral}
              cathedralPath={network.links.at(-1) ?? ""} inactive={!!project.archived} />
            <AtlasParticles key={project.id} world={world} layout={layout} inactive={!!project.archived} />
          </div>
        </div>

        {emptyNote && (
          <p className="atlas-empty-note" style={{ bottom: `${CONTROLS_H + 10}px` }}>
            {emptyNote}
          </p>
        )}

        {!emptyNote && !noCities && (world.cities.some(c => c.running > 0 || c.needs > 0)) && (() => {
          const runCities = world.cities.filter(c => c.running > 0).length
          const needCities = world.cities.filter(c => c.needs > 0).length
          const parts: string[] = []
          if (runCities > 0) parts.push(`${runCities} ${runCities === 1 ? "city" : "cities"} working`)
          if (needCities > 0) parts.push(`${needCities} ${needCities === 1 ? "needs" : "need"} you`)
          return (
            <p
              className={cathedral.inControls ? "atlas-sr-only" : "atlas-flow-note"}
              data-motion-caption="vein"
              data-tone={needCities > 0 ? "you" : "run"}
              data-grid={layout.citadel.art.y >= 0 || undefined}
              style={layout.citadel.art.y < 0 ? { bottom: `${CONTROLS_H + 10}px` } : undefined}
            >
              Flowing to Citadel: {parts.join(" · ")}
            </p>
          )
        })()}

        {toggleSize && <Button kind="quiet" className="atlas-size" onClick={toggleSize}
          aria-label={expanded ? "Exit full map" : "Expand map"} title={expanded ? "Exit full map" : "Expand map"}
          icon={<Icon name={expanded ? "collapse" : "expand"} size={17} />}>{null}</Button>}
        <div
          className="atlas-controls"
          role="group"
          aria-label="Move the map"
        >
          <Button
            kind="quiet"
            className="atlas-ctrl atlas-ctrl-zoom"
            aria-label="Zoom out"
            title="Zoom out"
            onClick={onZoomOut}
          >
            −
          </Button>
          <Button
            kind="quiet"
            className="atlas-ctrl atlas-ctrl-whole"
            aria-label="Whole world"
            title="Whole world"
            disabled={Boolean(isWhole)}
            onClick={onWhole}
          >
            <Icon name="map" size={16} />
          </Button>
          <Button
            kind="quiet"
            className="atlas-ctrl atlas-ctrl-zoom"
            aria-label="Zoom in"
            title="Zoom in"
            onClick={onZoomIn}
          >
            +
          </Button>
        </div>
      </div>

      {cathedralPanel}

      <div className="atlas-sr-only" aria-live="polite" aria-atomic="true">
        {announcement ?? ""}
      </div>
    </section>
  )
})

export type WorldMapProps = {
  project: Project
  realmStyle?: RealmStyle
  world: WorldModel
  reviews?: readonly CathedralReview[]
  selectedId: string | null
  announcement: string
  onSelectCity: (id: string) => void
  onSelectCitadel: () => void
  onClearSelection: () => void
}

function isWritingFocused(): boolean {
  if (typeof document === "undefined") return false
  const el = document.activeElement
  return !!el && !!el.closest?.(".atlas .write")
}

function worldKey(w: WorldModel): string {
  const c = w.citadel
  const parts: string[] = [
    `C:${c.name}|${c.tone}|${c.running}|${c.waiting}|${c.needs}|${c.delivered}|${c.stuck}|${c.eta ?? ""}`,
  ]
  for (const city of w.cities) {
    parts.push(
      `T:${city.id}|${city.name}|${city.slot}|${city.tone}|${city.running}|${city.waiting}|${city.needs}|${city.delivered}|${city.stage}|${city.eta ?? ""}|${city.parties.map(p => `${p.id}:${p.hero}:${p.n}`).join(",")}`,
    )
  }
  return parts.join("\n")
}

export const WorldMap = memo(function WorldMap(props: WorldMapProps) {
  const [expanded, setExpanded] = useState(false)
  const [cathedralOpen, setCathedralOpen] = useState(false)
  const dialog = useRef<HTMLDialogElement>(null)
  const cathedralRef = useRef<HTMLButtonElement | null>(null)
  const cathedralReturnRef = useRef<HTMLElement | null>(null)
  const show = useCallback(() => setExpanded(true), [])
  const close = useCallback(() => setExpanded(false), [])

  const closeCathedral = useCallback(() => {
    setCathedralOpen(false)
    const back = cathedralReturnRef.current
    cathedralReturnRef.current = null
    const target = back && back.isConnected ? back : cathedralRef.current
    if (target && target.isConnected) {
      requestAnimationFrame(() => target.focus({ preventScroll: true }))
    }
  }, [])

  const toggleCathedral = useCallback(() => {
    if (cathedralOpen) {
      closeCathedral()
      return
    }
    if (typeof document !== "undefined") {
      const active = document.activeElement
      cathedralReturnRef.current = active instanceof HTMLElement && active !== document.body
        ? active
        : cathedralRef.current
    }
    setCathedralOpen(true)
  }, [cathedralOpen, closeCathedral])

  // Clear stale Cathedral panel state when switching workspaces.
  useEffect(() => {
    setCathedralOpen(false)
    cathedralReturnRef.current = null
  }, [props.project.id])

  // Close the Cathedral panel on Escape when the map is not expanded.
  useEffect(() => {
    if (!cathedralOpen || expanded) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.defaultPrevented || document.querySelector("dialog[open]")) return
      e.preventDefault()
      e.stopPropagation()
      closeCathedral()
    }
    document.addEventListener("keydown", onKey)
    return () => document.removeEventListener("keydown", onKey)
  }, [cathedralOpen, expanded, closeCathedral])

  useLayoutEffect(() => {
    if (!expanded) return
    const el = dialog.current!
    el.showModal()
    el.querySelector<HTMLElement>(".atlas-size")?.focus({ preventScroll: true })
    return () => el.close()
  }, [expanded])

  const cathedralPanel = cathedralOpen ? (
    <CathedralPanel
      portalTarget={dialog.current}
      project={props.project}
      reviews={props.reviews ?? EMPTY_REVIEWS}
      onClose={closeCathedral}
    />
  ) : null

  const surfaceProps = {
    ...props,
    cathedralOpen,
    onSelectCathedral: toggleCathedral,
    cathedralRef,
    cathedralPanel,
  }

  if (!expanded) {
    return (
      <MapSurface
        {...surfaceProps}
        expanded={false}
        toggleSize={show}
        onSelectCity={id => { setCathedralOpen(false); props.onSelectCity(id) }}
        onSelectCitadel={() => { setCathedralOpen(false); props.onSelectCitadel() }}
      />
    )
  }
  return <dialog className="atlas-full" ref={dialog} aria-label={props.project.name + " map"} onCancel={e => {
    if (cathedralOpen) { e.preventDefault(); closeCathedral(); return }
    close()
  }}
    onKeyDown={e => {
      if (e.key === "Escape") {
        e.stopPropagation()
        if (cathedralOpen) { e.preventDefault(); closeCathedral() }
      }
    }}>
    <MapSurface
      {...surfaceProps}
      expanded
      toggleSize={close}
      onSelectCity={id => { setCathedralOpen(false); close(); props.onSelectCity(id) }}
      onSelectCitadel={() => { setCathedralOpen(false); close(); props.onSelectCitadel() }}
    />
  </dialog>
})

const MapSurface = memo(function MapSurface({
  expanded, toggleSize,
  project,
  realmStyle,
  world,
  reviews,
  selectedId,
  cathedralOpen,
  announcement,
  onSelectCity,
  onSelectCitadel,
  onSelectCathedral,
  cathedralRef,
  cathedralPanel,
  onClearSelection,
}: WorldMapProps & {
  expanded: boolean
  toggleSize: () => void
  cathedralOpen?: boolean
  onSelectCathedral?: () => void
  cathedralRef?: RefObject<HTMLButtonElement | null>
  cathedralPanel?: ReactNode
}) {
  const hostRef = useRef<HTMLDivElement>(null)
  const stageRef = useRef<HTMLDivElement | null>(null)
  const layerRef = useRef<HTMLDivElement | null>(null)

  const [size, setSize] = useState<{ width: number; height: number }>(() => {
    if (typeof window === "undefined") return { width: 390, height: 520 }
    const w = Math.max(320, Math.round(window.innerWidth >= 1180 ? window.innerWidth - 268 - 384 : window.innerWidth))
    const h = Math.max(260, Math.round(window.innerHeight - 190))
    return { width: w, height: h }
  })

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

  // Re-run worldLayout only when what is drawn or the host size changes.
  const key = worldKey(world)
  const stableRef = useRef({ key, world })
  if (stableRef.current.key !== key) {
    stableRef.current = { key, world }
  }

  const layout = useMemo(
    () => landmarkLayout(stableRef.current.world, { width: size.width, height: size.height }),
    [key, size.width, size.height],
  )

  const land = useMemo(
    () => territory(layout, world.citadel.delivered),
    [layout, world.citadel.delivered],
  )
  const network = useMemo(
    () => worldRoadNetwork(layout, land),
    [layout, land],
  )
  const cam = useCamera({
    id: expanded ? "full:" + project.id : project.id,
    stage: stageRef,
    layer: layerRef,
    fit: layout.fit,
    world: land,
    view: size,
  })

  // Tap on empty land clears selection; a drag to pan does not.
  const downRef = useRef<{ x: number; y: number } | null>(null)
  const movedRef = useRef(false)

  const onPointerDown = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    downRef.current = { x: e.clientX, y: e.clientY }
    movedRef.current = false
  }, [])

  const onPointerMove = useCallback((e: ReactPointerEvent<HTMLDivElement>) => {
    const start = downRef.current
    if (!start || movedRef.current) return
    if (Math.hypot(e.clientX - start.x, e.clientY - start.y) > 8) {
      movedRef.current = true
    }
  }, [])

  const onHostClick = useCallback((e: ReactMouseEvent<HTMLDivElement>) => {
    const dragged = movedRef.current
    downRef.current = null
    movedRef.current = false
    if (dragged) return
    const target = e.target as Element | null
    if (target?.closest?.("button, a, .atlas-controls")) return
    onClearSelection()
  }, [onClearSelection])

  return (
    <div
      ref={hostRef}
      className="atlas-map-host"
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onClick={onHostClick}
    >
      <WorldView
        project={project}
        realmStyle={realmStyle}
        world={world}
        layout={layout}
        land={land}
        network={network}
        reviews={reviews}
        selectedId={selectedId}
        cathedralOpen={cathedralOpen}
        announcement={announcement}
        onSelectCity={onSelectCity}
        onSelectCitadel={onSelectCitadel}
        onSelectCathedral={onSelectCathedral}
        cathedralRef={cathedralRef}
        cathedralPanel={cathedralPanel}
        stageRef={stageRef}
        layerRef={layerRef}
        onFocusPlace={cam.show}
        expanded={expanded}
        toggleSize={toggleSize}
        isWhole={cam.isWhole}
        onZoomIn={cam.zoomIn}
        onZoomOut={cam.zoomOut}
        onWhole={cam.whole}
      />
    </div>
  )
})
