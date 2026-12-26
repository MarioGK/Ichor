import { memo, useId } from "react"
import { CONTROLS_H, type WorldLayout, type WorldModel } from "./cities.ts"
import { OuterRoadLayers } from "./road-surface.tsx"

type Props = {
  world: WorldModel
  layout: WorldLayout
  width: number
  height: number
  offset: number
  roads?: string[]
  bridges?: string[]
}
type Point = { x: number; y: number }
type OutpostStop = Point & { nearestId?: string }

// A single lane follows the two valleys and crosses below the central settlements.
function lane(a: Point, b: Point) {
  const x = Math.round((a.x + b.x) / 2), y = Math.round((a.y + b.y) / 2)
  const bend = Math.min(44, Math.round(Math.hypot(a.x - b.x, a.y - b.y) / 5))
  return Math.abs(b.x - a.x) > Math.abs(b.y - a.y)
    ? `M${a.x} ${a.y} C${x} ${a.y + bend} ${x} ${b.y - bend} ${b.x} ${b.y}`
    : `M${a.x} ${a.y} C${a.x - bend} ${y} ${b.x + bend} ${y} ${b.x} ${b.y}`
}

function computeOutposts(
  layout: WorldLayout,
  width: number,
  height: number,
  offset: number,
): { scale: number; stops: OutpostStop[]; roads: string[] } | null {
  const home = layout.height + CONTROLS_H
  if (offset < 70 || height - home < 120) return null

  const scale = Math.min(3, Math.max(1, Math.floor(Math.min(offset / 74, home / 166))))
  const floor = Math.ceil(home * .32)
  const gates = layout.cities.map(({ box, id }) => ({
    id, x: offset + box.x + box.w / 2, y: box.y + box.h / 2, box,
  }))
  const roads: string[] = []
  const linked = new Set<string>()
  function bank(east: boolean): OutpostStop[] {
    const side = east ? 1 : -1
    const inset = (x: number) => Math.round(east ? width - x : x)
    const stops = [
      { x: inset(offset * .54), y: Math.max(floor + 26 * scale, Math.round(home * .55)) },
      { x: inset(Math.max(28 * scale, offset * .33)), y: Math.round(home * .94) },
      { x: inset(offset * .63), y: Math.round(home + (height - home) * .38) },
      { x: inset(width * .33), y: Math.round(home + (height - home) * (east ? .69 : .8)) },
    ]
    return stops.map((stop, i) => {
      const distance = (gate: Point) => Math.hypot(stop.x - gate.x, stop.y - gate.y)
      const nearest = gates.reduce<typeof gates[number] | undefined>((best, g) =>
        !best || distance(g) < distance(best) ? g : best, undefined)
      // Approach just outside the city card edge with a natural curve, never entering a city or hub.
      if (nearest && !linked.has(nearest.id) && layout.citadel.art.y < 0 && nearest.y >= floor) {
        const edge = inset(offset)
        const gateX = Math.round(nearest.x + side * (nearest.box.w / 2 + 6))
        if (i < 2 && Math.abs(edge - gateX) < layout.width * .22) {
          const gateY = Math.round(nearest.box.y + 4)
          const midX = Math.round((stop.x + gateX) / 2)
          const bend = Math.min(18, Math.round(Math.abs(stop.y - gateY) * 0.25))
          const midY = Math.round((stop.y + gateY) / 2 + bend * 0.4)
          roads.push(`M${stop.x} ${stop.y} C${midX} ${stop.y} ${midX} ${midY} ${gateX} ${gateY}`)
          linked.add(nearest.id)
        } else if (i === 3 && nearest.y > home * .68) {
          const gateY = Math.round(nearest.box.y + nearest.box.h + 4)
          roads.push(lane(stop, { x: nearest.x, y: gateY }))
          linked.add(nearest.id)
        }
      }
      return { ...stop, nearestId: nearest?.id }
    })
  }
  const stops = [...bank(false), ...bank(true).reverse()]
  stops.slice(1).forEach((v, i) => roads.push(lane(stops[i]!, v)))
  return { scale, stops, roads }
}

/** Pure helper returning the outer valley lane SVG paths in full territory coordinates. */
export function outpostRoads(
  layout: WorldLayout,
  width: number,
  height: number,
  offset: number,
): string[] {
  return computeOutposts(layout, width, height, offset)?.roads ?? []
}

/** Villages outside the opening view grow with the deliveries of their nearest city. */
export const Outposts = memo(function Outposts({
  world,
  layout,
  width,
  height,
  offset,
  roads: roadPaths,
  bridges = [],
}: Props) {
  const cottage = useId()
  const outposts = computeOutposts(layout, width, height, offset)
  if (!outposts) return null
  const { scale, stops } = outposts
  const roads = roadPaths ?? outposts.roads
  const counts = new Map(world.cities.map(city => [city.id, city.delivered]))
  const villages = stops.map(stop => ({
    x: stop.x,
    y: stop.y,
    n: stop.nearestId ? counts.get(stop.nearestId) ?? 0 : world.citadel.delivered,
  }))
  return <svg aria-hidden="true" className="atlas-outposts" width={width} height={height}
    style={{ position: "absolute", inset: 0, pointerEvents: "none" }} shapeRendering="crispEdges">
    <defs>
      <g id={cottage}>
        <path fill="#170f21" d="M-7 1v-3h1v-6h-2v-2h2v-2h2v-2h2v-2h4v2h2v-2h2v6h2v2H6v9Z" />
        <path fill="#ab6253" d="M-5-8h10v8H-5z" />
        <path fill="#47273c" d="M0-8h5v8H0zM-2-5h3v5h-3z" />
        <path fill="currentColor" d="M-6-9v-2h2v-2h2v-2h4v2h2v2h2v2Z" />
        <path fill="#ef936b" d="M-6-10h2v1h-2zM-4-12h2v1h-2zM-2-14h3v1h-3z" />
        <path fill="#ffd791" d="M-4-6h1v3h-1zM2-6h2v3H2z" />
      </g>
    </defs>
    <OuterRoadLayers roads={roads} bridges={bridges} />
    {villages.map(({ x, y, n }, i) => <g key={i} transform={`translate(${x} ${y}) scale(${scale})`}
      color={["#ad4252", "#555889", "#934e75", "#377070"][i % 4]}>
      <path fill="#211528" d="M-22-7h9v-4h23v2h12v5h5v7h-4v3h-9v2h-24v-2h-11V4h-6v-8h5Z" />
      <path fill="#643b45" d="M-20-6h10v-3H7v2h13v5h4v4h-9v2H6v2h-14V3h-12v-4h-3v-2h3Z" />
      <path fill="#ac6959" d="M-4 4h9v1h-9zM-19-3h8v1h-8zM12-4h6v1h-6zM-7 1h13v1H-7z" />
      {n < 5 && <g transform={i % 2 && n < 2 ? "scale(-1 1)" : undefined}>
        <path fill="#2a1c30" d="M8-9h14V3H8zM-22-8h2v9h-2zM-16-7h2v8h-2zM-23-5h15v2h-15z" />
        <path fill="#a95b3c" d="M9-8h11v2H9zM10-5h11v2H10zM9-2h11v2H9z" />
        <path fill="#efac61" d="M9-8h5v1H9zM17-8h3v1h-3zM12-5h6v1h-6zM9-2h3v1H9zM16-2h4v1h-4z" />
        <path fill="#b47165" d="M-22-8h2v2h-2zM-16-7h2v2h-2zM-23-5h14v1h-14z" />
      </g>}
      {n >= 10 && <use href={`#${cottage}`} x={-9} y={-7} />}
      {n >= 20 && <use href={`#${cottage}`} x={9} y={-6} />}
      <use href={`#${cottage}`} y={-2} />
      {n >= 2 && <use href={`#${cottage}`} x={-15} y={3} />}
      {n >= 5 && <use href={`#${cottage}`} x={15} y={3} />}
      {n >= 40 && <path fill="#d08a61" d="M-24 1h2v4h17v2h-19zM24 1h-2v4H5v2h19z" />}
    </g>)}
  </svg>
})
