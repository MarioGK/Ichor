/** Layered SVG surfaces for worn Victorian roads, joined intersections and river bridges. */
import { memo, useId } from "react"
import type { WorldLayout } from "./cities.ts"

type RoadItem = WorldLayout["roads"][number]

const COBBLE_DASHES = ["3 2 5 2", "4 2 2 3", "5 2 3 2", "2 2 4 2"] as const

function roadHash(key: string): number {
  let h = 2166136261
  for (let i = 0; i < key.length; i++) {
    h ^= key.charCodeAt(i)
    h = Math.imul(h, 16777619)
  }
  return h >>> 0
}

function widthFactor(key: string, spread = 0.08): number {
  const h = roadHash(key)
  return 1 + (((h % 101) / 100) * 2 - 1) * spread
}

function cobbleDash(key: string): { dashArray: string; dashOffset: number } {
  const h = roadHash(key)
  return {
    dashArray: COBBLE_DASHES[h % COBBLE_DASHES.length]!,
    dashOffset: (h % 13) * 0.6,
  }
}

type Endpoint = { x: number; y: number }

function cleanId(raw: string): string {
  return raw.replace(/[^a-zA-Z0-9_-]/g, "")
}

/** Extract the start and end coordinates from an SVG path string (M/L/C/H/V). */
function pathEndpoints(d: string): [Endpoint, Endpoint] | null {
  const tokens = d.match(/[MLCHV]|-?[\d.]+(?:e[-+]?\d+)?/gi)
  if (!tokens || tokens.length < 3) return null
  let i = 0
  let cmd = ""
  let x = 0
  let y = 0
  let start: Endpoint | null = null
  let end: Endpoint | null = null
  while (i < tokens.length) {
    const t = tokens[i]!
    if (/^[MLCHV]$/i.test(t)) {
      cmd = t.toUpperCase()
      i++
      continue
    }
    if (cmd === "M" && i + 1 < tokens.length) {
      x = Number(tokens[i]!)
      y = Number(tokens[i + 1]!)
      i += 2
      if (!start) start = { x, y }
      end = { x, y }
      cmd = "L"
    } else if (cmd === "L" && i + 1 < tokens.length) {
      x = Number(tokens[i]!)
      y = Number(tokens[i + 1]!)
      i += 2
      end = { x, y }
    } else if (cmd === "C" && i + 5 < tokens.length) {
      x = Number(tokens[i + 4]!)
      y = Number(tokens[i + 5]!)
      i += 6
      end = { x, y }
    } else if (cmd === "H") {
      x = Number(tokens[i]!)
      i += 1
      end = { x, y }
    } else if (cmd === "V") {
      y = Number(tokens[i]!)
      i += 1
      end = { x, y }
    } else {
      i++
    }
  }
  if (!start || !end) return null
  if (![start.x, start.y, end.x, end.y].every(Number.isFinite)) return null
  return [start, end]
}

/** Shared pixel-aligned cobble grain pattern and stone bank-abutment marker. */
function RoadDefs({ id }: { id: string }) {
  return (
    <defs>
      <pattern
        id={`${id}-cobble`}
        width="8"
        height="8"
        patternUnits="userSpaceOnUse"
      >
        <rect width="8" height="8" fill="#3a2a33" />
        <rect x="0" y="0" width="3" height="2" fill="#6b505a" />
        <rect x="4" y="0" width="3" height="2" fill="#4f3943" />
        <rect x="1" y="3" width="4" height="2" fill="#7c606a" />
        <rect x="6" y="3" width="2" height="2" fill="#42303a" />
        <rect x="0" y="6" width="2" height="2" fill="#4f3943" />
        <rect x="3" y="6" width="4" height="2" fill="#674d58" />
        <rect x="7" y="6" width="1" height="1" fill="#8f727b" />
      </pattern>
      <marker
        id={`${id}-abutment`}
        viewBox="-4 -8 8 16"
        refX="0"
        refY="0"
        markerWidth="8"
        markerHeight="16"
        markerUnits="userSpaceOnUse"
        orient="auto"
      >
        <path
          fill="#170f21"
          d="M-3-7H3V-4H2V4H3V7H-3V4H-2V-4H-3Z"
        />
        <path
          fill="#5c4650"
          d="M-2-6H2V6H-2Z"
        />
        <path
          fill="#826970"
          d="M-2-6H2V-5H-2Z M-2 5H2V6H-2Z"
        />
        <rect x="-1.5" y="-5.5" width="3" height="1.5" fill="#6b493c" />
        <rect x="-1.5" y="4" width="3" height="1.5" fill="#6b493c" />
      </marker>
    </defs>
  )
}

/** Weathered timber and stone bridge decks aligned to continuous crossing centerlines. */
export const BridgeLayers = memo(function BridgeLayers({
  bridges,
  prefix,
  abutmentId,
  deckWidth = 7,
}: {
  bridges: string[]
  prefix: string
  abutmentId?: string
  deckWidth?: number
}) {
  if (!bridges.length) return null
  const marker = abutmentId ? `url(#${abutmentId})` : undefined
  const shadowW = deckWidth + 6
  const supportW = deckWidth + 5
  const railW = deckWidth + 4
  const edgeW = deckWidth + 2
  const plankW = deckWidth - 0.8

  return (
    <g
      className="atlas-bridges"
      data-bridge-prefix={prefix}
      fill="none"
      aria-hidden="true"
    >
      {bridges.map((d, i) => (
        <path
          key={`sh-${prefix}-${i}`}
          className="atlas-bridge-shadow"
          d={d}
          stroke="#120a18"
          strokeOpacity="0.65"
          strokeWidth={shadowW}
          strokeLinecap="butt"
          strokeLinejoin="round"
        />
      ))}
      {bridges.map((d, i) => (
        <path
          key={`sup-${prefix}-${i}`}
          className="atlas-bridge-supports"
          d={d}
          stroke="#2b1c26"
          strokeWidth={supportW}
          strokeDasharray="1.8 9.2"
          strokeDashoffset="2"
          strokeLinecap="butt"
          strokeLinejoin="round"
        />
      ))}
      {bridges.map((d, i) => (
        <path
          key={`rail-${prefix}-${i}`}
          className="atlas-bridge-rail"
          d={d}
          stroke="#170f21"
          strokeWidth={railW}
          strokeLinecap="butt"
          strokeLinejoin="round"
          markerStart={marker}
          markerEnd={marker}
        />
      ))}
      {bridges.map((d, i) => (
        <path
          key={`edge-${prefix}-${i}`}
          className="atlas-bridge-edge"
          d={d}
          stroke="#4f352f"
          strokeWidth={edgeW}
          strokeLinecap="butt"
          strokeLinejoin="round"
        />
      ))}
      {bridges.map((d, i) => (
        <path
          key={`deck-${prefix}-${i}`}
          className="atlas-bridge-deck"
          data-bridge-deck={i}
          d={d}
          stroke="#6b493c"
          strokeWidth={deckWidth}
          strokeLinecap="butt"
          strokeLinejoin="round"
        />
      ))}
      {bridges.map((d, i) => (
        <path
          key={`plank-${prefix}-${i}`}
          className="atlas-bridge-planks"
          d={d}
          stroke="#3a2520"
          strokeWidth={plankW}
          strokeDasharray="1.2 2.4"
          strokeLinecap="butt"
          strokeLinejoin="round"
        />
      ))}
      {bridges.map((d, i) => (
        <path
          key={`wear-${prefix}-${i}`}
          className="atlas-bridge-wear"
          d={d}
          stroke="#8f6754"
          strokeWidth={plankW - 1.2}
          strokeDasharray="0.9 2.7"
          strokeDashoffset="1.3"
          strokeLinecap="butt"
          strokeLinejoin="round"
          strokeOpacity="0.55"
        />
      ))}
    </g>
  )
})

/** Heartland radial and trade/Cathedral connector road surfaces painted in shared layers so intersections join cleanly. */
export const RoadLayers = memo(function RoadLayers({
  roads,
  links,
  bridges,
}: {
  roads: RoadItem[]
  links: string[]
  bridges: string[]
}) {
  const id = cleanId(useId())
  const cobbleFill = `url(#${id}-cobble)`

  return (
    <g className="atlas-roads" data-layered="true" fill="none">
      <RoadDefs id={id} />

      {/* 1. Worn shoulders / trampled verges for all roads before any beds */}
      {links.map((d, i) => {
        const w = 7.4 * widthFactor(`link-sh-${i}-${d}`)
        const dash = cobbleDash(`link-sh-${i}-${d}`)
        return (
          <path
            key={`lsh-${i}`}
            className="atlas-road-shoulder atlas-trade-shoulder"
            data-link-index={i}
            d={d}
            stroke="#1b1222"
            strokeOpacity="0.55"
            strokeWidth={w}
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeDasharray={`${9 + (i % 4) * 2} 1.5 ${5 + (i % 3)} 1.2`}
            strokeDashoffset={dash.dashOffset}
          />
        )
      })}
      {roads.map(r => {
        const w = 10.2 * widthFactor(`rad-sh-${r.id}`)
        const dash = cobbleDash(`rad-sh-${r.id}`)
        return (
          <path
            key={`rsh-${r.id}`}
            className="atlas-road-shoulder"
            d={r.d}
            stroke="#1b1222"
            strokeOpacity="0.6"
            strokeWidth={w}
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeDasharray={`10 1.4 ${6 + Math.round(dash.dashOffset)} 1.2`}
            strokeDashoffset={dash.dashOffset}
          />
        )
      })}

      {/* 2. Continuous dark kerbs / recessed beds before any stone surfaces */}
      {links.map((d, i) => (
        <path
          key={`lb-${i}`}
          className="atlas-road-bed atlas-trade-bed"
          data-link-index={i}
          d={d}
          strokeWidth={5.2 * widthFactor(`link-b-${i}-${d}`, 0.06)}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      ))}
      {roads.map(r => (
        <path
          key={`rb-${r.id}`}
          className="atlas-road-bed"
          d={r.d}
          strokeWidth={7.8 * widthFactor(`rad-b-${r.id}`, 0.06)}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      ))}

      {/* 3. Joined stone / packed-earth road surfaces (no overlapping dark seams at junctions) */}
      {links.map((d, i) => (
        <path
          key={`ls-${i}`}
          className="atlas-road-surface atlas-trade-surface"
          data-link-index={i}
          d={d}
          stroke="#46343e"
          strokeWidth={3.6 * widthFactor(`link-s-${i}-${d}`, 0.06)}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      ))}
      {roads.map(r => (
        <path
          key={`rs-${r.id}`}
          className="atlas-road-surface"
          d={r.d}
          stroke="#523d46"
          strokeWidth={5.6 * widthFactor(`rad-s-${r.id}`, 0.06)}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      ))}

      {/* 4. Gate and junction stone approach aprons (blended beneath cobbles, never covering entry steps) */}
      {(roads.length > 0 || links.length > 0) && (
        <g className="atlas-gate-approaches" aria-hidden="true">
          {links.map((d, i) => {
            const pts = pathEndpoints(d)
            if (!pts) return null
            return pts.map((p, end) => (
              <circle
                key={`lg-${i}-${end}`}
                className="atlas-gate-apron"
                data-link-gate={`${i}-${end}`}
                cx={p.x}
                cy={p.y}
                r={3.2}
              />
            ))
          })}
          {roads.map(r => {
            const pts = pathEndpoints(r.d)
            if (!pts) return null
            const gate = pts[1]
            return (
              <circle
                key={`rg-${r.id}`}
                className="atlas-gate-apron"
                data-gate-hook={r.id}
                cx={gate.x}
                cy={gate.y}
                r={4.2}
              />
            )
          })}
        </g>
      )}

      {/* 5. Broken cobble / grit texture pass */}
      {links.map((d, i) => {
        const dash = cobbleDash(`link-c-${i}-${d}`)
        return (
          <path
            key={`lc-${i}`}
            className="atlas-road-cobble atlas-trade-cobble"
            data-link-index={i}
            d={d}
            stroke={cobbleFill}
            strokeWidth={2.8}
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeDasharray={dash.dashArray}
            strokeDashoffset={dash.dashOffset}
          />
        )
      })}
      {roads.map(r => {
        const dash = cobbleDash(`rad-c-${r.id}`)
        return (
          <path
            key={`rc-${r.id}`}
            className="atlas-road-cobble"
            d={r.d}
            stroke={cobbleFill}
            strokeWidth={4.2}
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeDasharray={dash.dashArray}
            strokeDashoffset={dash.dashOffset}
          />
        )
      })}

      {/* 6. Trade / Cathedral connector line and ordered radial state paths */}
      {links.map((d, i) => (
        <path
          key={`lt-${i}`}
          className="atlas-trade"
          data-link-index={i}
          d={d}
        />
      ))}
      {roads.map(r => (
        <path
          key={r.id}
          className="atlas-road"
          data-road={r.id}
          data-tone={r.tone}
          d={r.d}
        />
      ))}

      {/* 7. Timber/stone bridges over river crossings */}
      <BridgeLayers
        bridges={bridges}
        prefix="heartland"
        abutmentId={`${id}-abutment`}
        deckWidth={7.2}
      />
    </g>
  )
})

/** Outer territory valley lanes and their river crossings in full territory coordinates. */
export const OuterRoadLayers = memo(function OuterRoadLayers({
  roads,
  bridges,
}: {
  roads: string[]
  bridges: string[]
}) {
  const id = cleanId(useId())
  if (!roads.length && !bridges.length) return null
  const cobbleFill = `url(#${id}-cobble)`

  return (
    <g className="atlas-outer-roads" fill="none" aria-hidden="true">
      <RoadDefs id={id} />
      {roads.map((d, i) => {
        const w = 8.4 * widthFactor(`out-sh-${i}-${d}`)
        const dash = cobbleDash(`out-sh-${i}-${d}`)
        return (
          <path
            key={`osh-${i}`}
            className="atlas-road-shoulder atlas-outer-shoulder"
            d={d}
            stroke="#1b1222"
            strokeOpacity="0.55"
            strokeWidth={w}
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeDasharray={`10 1.6 ${5 + (i % 4)} 1.3`}
            strokeDashoffset={dash.dashOffset}
          />
        )
      })}
      {roads.map((d, i) => (
        <path
          key={`ob-${i}`}
          className="atlas-road-bed atlas-outer-bed"
          d={d}
          stroke="#21172a"
          strokeWidth={6 * widthFactor(`out-b-${i}-${d}`, 0.06)}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      ))}
      {roads.map((d, i) => (
        <path
          key={`os-${i}`}
          className="atlas-road-surface atlas-outer-surface"
          d={d}
          stroke="#4c3940"
          strokeWidth={4 * widthFactor(`out-s-${i}-${d}`, 0.06)}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      ))}
      {roads.map((d, i) => {
        const dash = cobbleDash(`out-c-${i}-${d}`)
        return (
          <path
            key={`oc-${i}`}
            className="atlas-road-cobble atlas-outer-cobble"
            d={d}
            stroke={cobbleFill}
            strokeWidth={3}
            strokeLinecap="round"
            strokeLinejoin="round"
            strokeDasharray={dash.dashArray}
            strokeDashoffset={dash.dashOffset}
          />
        )
      })}
      {roads.map((d, i) => (
        <path
          key={`or-${i}`}
          className="atlas-road-rut"
          d={d}
          stroke="var(--road)"
          strokeWidth={1.6}
          strokeLinecap="round"
          strokeDasharray="4 3"
          strokeOpacity="0.85"
        />
      ))}
      <BridgeLayers
        bridges={bridges}
        prefix="outer"
        abutmentId={`${id}-abutment`}
        deckWidth={6.6}
      />
    </g>
  )
})
