import type { Box, WorldLayout } from "./cities.ts"
import { riverMap } from "./river-field.ts"
import { skyline } from "./sky.ts"
import type { territory } from "./territory.ts"

type Point = { x: number; y: number }
type Segment = { a: Point; b: Point; c?: Point; d?: Point }
type Water = (x: number, y: number) => boolean
const distance = (a: Point, b: Point) => Math.hypot(a.x - b.x, a.y - b.y)
const pair = (p: Point) => p.x + " " + p.y
const mix = (a: Point, b: Point, t: number) => ({ x: a.x + (b.x-a.x)*t, y: a.y + (b.y-a.y)*t })
const round = (p: Point) => ({ x: Math.round(p.x*100)/100, y: Math.round(p.y*100)/100 })

export function parseRoad(path: string) {
  const tokens = path.match(/[MLCHV]|-?[\d.]+(?:e[-+]?\d+)?/gi)!
  let i = 1
  const point = () => ({ x: Number(tokens[i++]), y: Number(tokens[i++]) })
  let a = point()
  const parts: Segment[] = []
  while (i < tokens.length) {
    const op = tokens[i++]
    const c = op === "C" ? point() : undefined, d = c && point()
    const b: Point = op === "H" ? { x: Number(tokens[i++]), y: a.y }
      : op === "V" ? { x: a.x, y: Number(tokens[i++]) } : point()
    parts.push({ a, b, c, d })
    a = b
  }
  return parts
}

export function roadSvg(parts: Segment[]) {
  return "M " + pair(parts[0]!.a) + parts.map(({ b, c, d }) =>
    c && d ? " C " + pair(c) + " " + pair(d) + " " + pair(b) : " L " + pair(b)).join("")
}

function at({ a, b, c, d }: Segment, t: number) {
  if (!c || !d) return mix(a, b, t)
  const s = 1-t
  return {
    x: a.x*s**3 + 3*t*s*(s*c.x+t*d.x) + b.x*t**3,
    y: a.y*s**3 + 3*t*s*(s*c.y+t*d.y) + b.y*t**3,
  }
}

function samples(parts: Segment[], step: number, subdivisions = 1) {
  const points = [parts[0]!.a]
  for (const part of parts) {
    const { a, b, c, d } = part
    const length = c && d ? distance(a,c) + distance(c,d) + distance(d,b) : distance(a,b)
    const n = Math.max(1, Math.ceil(length/step)) * subdivisions
    for (let i = 1; i <= n; i++) points.push(at(part, i/n))
  }
  return points
}

/** Follow every gate approach and bend when measuring CSS offset-distance. */
export function roadPoints(path: string) {
  return samples(parseRoad(path), 4)
}

// Displace interior knots across the old lane. Matching tangents keep the joins
// smooth along each bend. Leave gate coordinates at their original precision.
function curve(part: Segment, bend: number, phase: number): Segment[] {
  const { a, b } = part
  const length = distance(a,b)
  if (length < 18) return [part]
  const count = Math.max(3, Math.ceil(length/105))
  const knots = [a]
  for (let i = 1; i < count; i++) {
    const t = i/count, p = at(part,t)
    const drift = bend*Math.sin(Math.PI*t)*(.65 + .85*Math.sin(phase + 2*Math.PI*t*count/3))
    knots.push(round({ x: p.x + (a.y-b.y)*drift/length, y: p.y + (b.x-a.x)*drift/length }))
  }
  knots.push(b)
  const tangent = knots.map((p,i) => {
    const prev = knots[i-1] ?? p, next = knots[i+1] ?? p
    const scale = i === 0 || i === count ? 3 : 6
    return { x: (next.x-prev.x)/scale, y: (next.y-prev.y)/scale }
  })
  return knots.slice(1).map((b,i) => {
    const a = knots[i]!, u = tangent[i]!, v = tangent[i+1]!
    return { a, b, c: round({ x: a.x+u.x, y: a.y+u.y }), d: round({ x: b.x-v.x, y: b.y-v.y }) }
  })
}

function gap(p: Point, r: Box) {
  return Math.max(r.x-p.x, p.x-r.x-r.w, r.y-p.y, p.y-r.y-r.h)
}

// Gate anchors can be a few pixels inside the painted fort. Connect only
// that last stretch through its wall, then block the entire fort again.
function gate(p: Point, toward: Point, boxes: Box[], bounds: { width: number; height: number }, floor: number) {
  const wall = boxes.find(r => gap(p,r) < 0)
  if (!wall) return p
  let best = p, score = Infinity
  for (const pad of [5,2,0]) {
    const exits = [
      { x: wall.x-pad,y:p.y }, { x: wall.x+wall.w+pad,y:p.y },
      { x:p.x,y:wall.y-pad }, { x:p.x,y:wall.y+wall.h+pad },
    ]
    for (const q of exits) {
      if (q.x < 0 || q.x > bounds.width || q.y < floor || q.y > bounds.height) continue
      const cost = (distance(p,q)-pad)*2 + distance(q,toward) + (5-pad)*2
      if (cost < score && boxes.every(r => r === wall || gap(q,r) >= Math.min(pad,gap(p,r)))) {
        best = q
        score = cost
      }
    }
  }
  return best
}

// Some original radial roads run directly through a third settlement. Route
// those around visible corners, relaxing the shoulder only in tight passages.
function detour(a: Point, b: Point, boxes: Box[], width: number, height: number, floor: number, party: boolean) {
  for (const pad of party ? [26, 6, 2, .25] : [6, 2, .25]) {
    const nodes = [a,b]
    for (const r of boxes) for (const x of [r.x-pad, r.x+r.w+pad]) for (const y of [r.y-pad, r.y+r.h+pad]) {
      if (x >= 0 && x <= width && y >= floor && y <= height && boxes.every(o => gap({x,y},o) >= pad)) nodes.push({x,y})
    }
    const costs = nodes.map(() => Infinity), previous = new Map<Point, Point>()
    costs[0] = 0
    const visited = new Set<Point>()
    while (true) {
      let best = Infinity, from = a
      nodes.forEach((p,i) => {
        if (!visited.has(p) && costs[i]! < best) { best = costs[i]!; from = p }
      })
      if (!Number.isFinite(best)) break
      if (from === b) {
        const route: Segment[] = []
        for (let p = b; p !== a;) {
          const q = previous.get(p)!
          route.unshift({ a: q, b: p })
          p = q
        }
        // Round the corner inside its reserved shoulder.
        const smooth: Segment[] = []
        let start = a
        for (const [i,edge] of route.entries()) {
          const next = route[i+1]
          if (!next) { smooth.push({ a:start,b }); break }
          const corner = edge.b
          const radius = Math.min(pad*.8,distance(edge.a,corner)/3,distance(corner,next.b)/3)
          const before = mix(corner,edge.a,radius/distance(edge.a,corner))
          const after = mix(corner,next.b,radius/distance(corner,next.b))
          smooth.push({ a:start,b:before },{ a:before,c:corner,d:corner,b:after })
          start = after
        }
        return smooth
      }
      visited.add(from)
      nodes.forEach((to,i) => {
        const cost = best + distance(from,to)
        if (visited.has(to) || cost >= costs[i]!) return
        for (const r of boxes) {
          const margin = Math.min(pad, gap(from,r), gap(to,r)) - .001
          let lo = 0, hi = 1
          for (const axis of ["x","y"] as const) {
            const delta = to[axis]-from[axis], start = r[axis]-margin-from[axis]
            const end = start + (axis === "x" ? r.w : r.h) + 2*margin
            if (!delta) {
              if (start >= 0 || end <= 0) hi = -1
            } else {
              lo = Math.max(lo, Math.min(start/delta,end/delta))
              hi = Math.min(hi, Math.max(start/delta,end/delta))
            }
          }
          if (lo < hi) return
        }
        costs[i] = cost
        previous.set(to,from)
      })
    }
  }
}

function refine(part: Segment, boxes: Box[], water: Water, width: number, height: number, floor: number, party: boolean) {
  const { a,b } = part
  const length = distance(a,b)
  const margin = boxes.map(r => Math.min(4,gap(a,r),gap(b,r)))
  const phase = Math.sin(a.x*.13 + b.y*.07)*Math.PI
  const amplitude = Math.min(34, length*.105)
  let best = [part], score = Infinity
  for (const factor of [1,-1,.45,-.45,1.7,-1.7,0]) {
    const path = factor ? curve(part, amplitude*factor, phase) : [part]
    const points = samples(path,1.5)
    let cost = factor ? Math.abs(Math.abs(factor)-1)*4 : 8
    let run = 0
    for (const [i,p] of points.entries()) {
      const t = i/(points.length-1)
      const shoulder = party && t >= .14 && t <= .86 ? 24 : 5
      let clear = Math.min(p.x,width-p.x,p.y-floor,height-p.y)
      for (let j = 0; j < boxes.length; j++) {
        const available = gap(p,boxes[j]!)
        if (available < margin[j]!-.0001) { clear = -1; break }
        clear = Math.min(clear,available)
      }
      if (clear < -.0001) { cost = Infinity; break }
      cost += Math.max(0,shoulder-clear)**2 * .12
      if (water(p.x,p.y)) cost += 1 + ++run*.12
      else run = 0
    }
    if (cost < score) { score = cost; best = path }
  }
  if (!Number.isFinite(score)) return detour(a,b,boxes,width,height,floor,party) ?? best
  return best
}

function crossings(water: Water, across: ReturnType<typeof riverMap>["across"], offset: number) {
  const decks: Point[][] = []
  function trace(parts: Segment[], coverEnds = false) {
    // Include the placement samples exactly, even for a pixel-wide bend
    // grazing a bank. Trace ten times as finely between them.
    const points = coverEnds ? samples(parts, 4, 10) : samples(parts, .4)
    let start = -1
    for (let i = 0; i <= points.length; i++) {
      const p = points[i]
      if (p && water(p.x,p.y)) {
        if (start < 0) start = i
        continue
      }
      if (start >= 0) {
        const before = points[start-1]
        if (coverEnds || (before && p && across(before.x+offset,before.y,p.x+offset,p.y))) {
          // Keep the abutments on dry road, even beside a second bend.
          let lo = start, hi = i
          while (lo > 0 && start-lo < 5 && !water(points[lo-1]!.x,points[lo-1]!.y)) lo--
          while (hi < points.length && hi-i < 5 && !water(points[hi]!.x,points[hi]!.y)) hi++
          // Shared lanes can diverge between the banks. Check every wet
          // sample, trying the same index first for repeated grid trunks.
          const near = (p: Point, q: Point) => (p.x-q.x)**2 + (p.y-q.y)**2 < 4
          if (!decks.some(deck => {
            for (let j = start; j < i; j++) {
              const p = points[j]!, q = deck[j-lo]
              if (!(q && near(p,q)) && !deck.some(r => near(p,r))) return false
            }
            return true
          })) decks.push(points.slice(lo,hi))
        }
      }
      start = -1
    }
  }
  return { trace, paths: () => decks.map(line => "M " + line.map(p => pair(round(p))).join(" L ")) }
}

export function roadNetwork(layout: WorldLayout, land: ReturnType<typeof territory>, links: string[], outer: string[],
  entrance?: { path: string; walls: Box[]; height: number }) {
  const sky = layout.citadel.art.y < 0
  const { wet: river, across } = riverMap(land,sky)
  const water: Water = (x,y) => river(x+land.offset,y)
  const home = crossings(water,across,land.offset), abroad = crossings(river,across,0)
  const { ground,sun } = skyline(layout.width,land.homeland.height)
  const places = [layout.citadel,...layout.cities]
  const boxes = places.flatMap(({box,art}) => [box,{ ...art,x: box.x+art.x,y: box.y+art.y }])
  if (sky) boxes.push(sun)
  const full = boxes.map(r => ({ ...r,x: r.x+land.offset }))
  if (entrance) boxes.push(...entrance.walls)
  // Outer lanes start or finish at a village center. Keep unrelated
  // cottages clear using the same scale as the outpost drawing.
  const scale = Math.min(3,Math.max(1,Math.floor(Math.min(land.offset/74,land.homeland.height/166))))
  const villages = new Map<string,Box>()
  for (const path of outer) {
    const parts = parseRoad(path)
    for (const p of [parts[0]!.a,parts.at(-1)!.b]) {
      if (p.x >= land.offset && p.x <= land.offset+layout.width && p.y <= land.homeland.height) continue
      villages.set(pair(p),{ x: p.x-24*scale, y: p.y-22*scale, w: 48*scale, h: 30*scale })
    }
  }
  full.push(...villages.values())
  function route(path: string, outside: boolean, party = false) {
    const original = parseRoad(path)
    const start = original[0]!.a, end = original.at(-1)!.b
    const approach = !outside && !party && path === entrance?.path ? entrance : undefined
    const obstacles = outside ? full : boxes
    const bounds = outside ? land : approach ? { width: layout.width, height: approach.height } : layout
    const floor = sky ? Math.min(ground,start.y,end.y) : 0
    const exit = gate(start,end,obstacles,bounds,floor)
    const entry = gate(end,start,obstacles,bounds,floor)
    // The phone layout chooses its bend before the Cathedral is placed.
    // If the bend is now inside it, let the router pick a clear detour.
    if (party && original.length === 2 && entrance?.walls.some(r => gap(original[0]!.b,r) < 4)) {
      original.splice(0,2,{ a: exit, b: entry })
    } else {
      original[0]!.a = exit
      original.at(-1)!.b = entry
    }
    const parts = original.flatMap(part => refine(part,obstacles,outside ? river : water,
      bounds.width,bounds.height,floor,party))
    const spans = outside ? abroad : home
    if (exit !== start) parts.unshift({ a:start,b:exit })
    if (entry !== end) parts.push({ a:entry,b:end })
    // A party may stand even on a short same-bank crossing or a wet gate.
    spans.trace(parts, !!approach || party)
    return roadSvg(parts)
  }
  // Split at every branch before bending a shared trunk. Even a route
  // continuing past a junction uses exactly the same geometry up to it.
  const gutters = sky ? [] : layout.roads.map(r => parseRoad(r.d))
  const junctions = new Map<number,Set<number>>()
  for (const parts of gutters) for (const {b} of parts) {
    if (!junctions.has(b.x)) junctions.set(b.x,new Set())
    junctions.get(b.x)!.add(b.y)
  }
  const cache = new Map<string,Segment[]>()
  function gutter({a,b}: Segment) {
    const stops = a.x === b.x ? [...(junctions.get(a.x) ?? [])]
      .filter(y => (y-a.y)*(y-b.y) < 0).sort((u,v) => (u-v)*Math.sign(b.y-a.y)).map(y => ({x:a.x,y})) : []
    return [...stops,b].flatMap(end => {
      const key = pair(a)+" "+pair(end)
      let lane = cache.get(key)
      if (!lane) {
        lane = curve({a,b:end},1.4,0)
        if (samples(lane,3).some(p => boxes.some(r => gap(p,r) < 4))) lane = [{a,b:end}]
        cache.set(key,lane)
      }
      a = end
      return lane
    })
  }
  const roads = layout.roads.map((r,i) => {
    if (sky) return { ...r,d: route(r.d,false,true) }
    const parts = gutters[i]!.flatMap(gutter)
    home.trace(parts, true)
    return { ...r,d: roadSvg(parts) }
  })
  // Radial roads can leave opposite gates. Paint the connecting lane around
  // the Citadel too, so switching gates never requires an invisible shortcut.
  const gateRoads: string[] = []
  if (sky && entrance) {
    const hub = parseRoad(entrance.path)[0]!.a
    const seen = new Set([pair(hub)])
    for (const road of roads) {
      const start = parseRoad(road.d)[0]!.a
      if (seen.has(pair(start))) continue
      seen.add(pair(start))
      gateRoads.push(route(roadSvg([{ a: start, b: hub }]), false, true))
    }
  }
  const rendered: WorldLayout = { ...layout, roads }
  if (gateRoads.length) rendered.gateRoads = gateRoads
  return { layout: rendered, links: links.map(d => route(d,false)), outer: outer.map(d => route(d,true)),
    bridges: home.paths(), outerBridges: abroad.paths() }
}
