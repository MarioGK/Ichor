/** Sample the emitted SVG independently, including the party paths. */
import assert from "node:assert/strict"
import { madeUpWorld } from "../made-up-worlds.ts"
import { counts } from "../../src/web/counts.ts"
import { atlasModel } from "../../src/web/atlas/model.ts"
import { worldModel } from "../../src/web/atlas/cities.ts"
import { landmarkLayout } from "../../src/web/atlas/landmarks.ts"
import { skyline } from "../../src/web/atlas/sky.ts"
import { tradeRoads } from "../../src/web/atlas/trade-roads.ts"

import { existsSync } from "node:fs"
import { territory } from "../../src/web/atlas/territory.ts"
import type { Box } from "../../src/web/atlas/cities.ts"

const { project, leaders, quests, tasks } = madeUpWorld({ cities: 7, quests: 42 })
const now = Date.now()
const model = atlasModel({ project, leaders, quests, tasks, messages: [], sending: [], now })
const scope = counts({ projects: [project], leaders, quests, tasks, now, guest: false }).forProject(project.id)
const world = worldModel({ project, leaders, quests, model, scope, now })

type Point = { x: number; y: number }
const dist = (a: Point,b: Point) => Math.hypot(a.x-b.x,a.y-b.y)
function sample(d: string) {
  const points: Point[] = []
  for (const [,op,args] of d.matchAll(/([MLCHV])([^MLCHV]*)/g)) {
    const nums = args!.trim().split(/[ ,]+/).map(Number)
    assert.ok(nums.every(Number.isFinite), d)
    const a = points.at(-1)!
    const b = op === "H" ? { x:nums[0]!,y:a.y } : op === "V" ? { x:a.x,y:nums[0]! }
      : { x:nums.at(-2)!,y:nums.at(-1)! }
    if (op === "M") { assert.equal(points.length,0); points.push(b); continue }
    const c = { x:nums[0]!,y:nums[1]! }, e = { x:nums[2]!,y:nums[3]! }
    const steps = Math.ceil(2*(op === "C" ? dist(a,c)+dist(c,e)+dist(e,b) : dist(a,b)))
    for (let j = 1; j < steps; j++) {
      const t = j/steps
      const lerp = (u: Point,v: Point) => ({ x:u.x+t*(v.x-u.x),y:u.y+t*(v.y-u.y) })
      if (op !== "C") points.push(lerp(a,b))
      else {
        const mid = lerp(c,e)
        points.push(lerp(lerp(lerp(a,c),mid),lerp(mid,lerp(e,b))))
      }
    }
    points.push(b)
  }
  return points
}

function inside(p: Point,r: Box,pad: number) {
  return p.x > r.x-pad && p.x < r.x+r.w+pad && p.y > r.y-pad && p.y < r.y+r.h+pad
}
function check(before: string,after: string,boxes: Box[]) {
  const old = sample(before), points = sample(after)
  assert.deepEqual(points[0],old[0])
  assert.deepEqual(points.at(-1),old.at(-1))
  for (const box of boxes) {
    if (inside(old[0]!,box,.001) || inside(old.at(-1)!,box,.001)) continue
    assert.ok(!points.some(p => inside(p,box,-.01)), after+" enters "+JSON.stringify(box))
  }
  return points
}

// Owner's reference: Scheduling's approach disappears behind General.
// Keep the two gate anchors just inside their respective walls.
const reference = landmarkLayout({...world,cities:world.cities.slice(0,2)},{width:899,height:715})
const general = { x:407,y:377,w:160,h:109 }
const fort = { x:419,y:249,w:136,h:128 }
const approach = "M 615 548 C 399 607 424 170 252 239"
const scene = {
  ...reference,
  citadel: { ...reference.citadel,box:{x:580,y:560,w:187,h:78},art:{x:30,y:-131,w:135,h:131} },
  cities: [
    { ...reference.cities[0]!,box:{x:108,y:254,w:168,h:107},art:{x:16,y:-135,w:136,h:135} },
    { ...reference.cities[1]!,box:general,art:{x:12,y:-128,w:136,h:128} },
  ],
  roads: [{ ...reference.roads[0]!,d:approach }],
}
assert.ok(sample(approach).some(p => inside(p,general,0)))
// Before refinement the map painted layout.roads directly. Exercise that
// same path on the baseline, before loading either new module.
const roadNetwork = existsSync(new URL("../../src/web/atlas/road-geometry.ts",import.meta.url))
  ? (await import("../../src/web/atlas/road-geometry.ts")).roadNetwork : undefined
const shown = roadNetwork ? roadNetwork(scene,territory(scene,0),[],[]).layout : scene
const rerouted = shown.roads[0]!.d
const route = check(approach,rerouted,[general,fort,scene.citadel.box,scene.cities[0]!.box])
for (const p of route) {
  assert.ok(!inside(p,general,3) && !inside(p,fort,3),"General needs room for the painted road edge")
  if (dist(p,route[0]!) > 6) assert.ok(!inside(p,{x:610,y:429,w:135,h:131},0))
  if (dist(p,route.at(-1)!) > 9) assert.ok(!inside(p,{x:124,y:119,w:136,h:135},0))
}
console.log("Scheduling reaches its gate without crossing General's label or fort.")
assert.ok(roadNetwork)

for (const [width,height,count,delivered] of [[360,518,4,0],[390,558,7,5],[1440,880,6,0],[360,518,24,0],[1440,880,12,150]] as const) {
  const cities = Array.from({length:count},(_,slot) => ({ ...world.cities[slot%7]!,id:String(slot),slot }))
  const layout = landmarkLayout({ ...world,cities },{width,height})
  const land = territory(layout,delivered)
  const links = tradeRoads(layout)
  const outer = [`M30 280 C45 300 60 330 80 360 V420 H100`]
  const before = structuredClone({layout,land,links,outer})
  const result = roadNetwork(layout,land,links,outer)
  assert.deepEqual({layout,land,links,outer},before)
  assert.deepEqual(result,roadNetwork(layout,land,links,outer))
  assert.notEqual(result.layout,layout)
  assert.deepEqual({...result.layout,roads:layout.roads},layout)
  assert.equal(result.layout.roads.length,count)
  assert.equal(result.links.length,links.length)
  assert.equal(result.outer.length,outer.length)
  const boxes = [layout.citadel,...layout.cities].flatMap(({box,art}) => [box,{...art,x:box.x+art.x,y:box.y+art.y}])
  const sky = layout.citadel.art.y < 0
  if (sky) boxes.push(skyline(width,height).sun)
  for (const [i,road] of result.layout.roads.entries()) {
    const old = layout.roads[i]!
    assert.deepEqual({...road,d:old.d},old)
    const points = check(old.d,road.d,boxes)
    if (!sky) {
      const trunk = sample(layout.roads[0]!.d.split(" L ").slice(0,2).join(" L "))
      assert.deepEqual(points.slice(0,trunk.length),trunk)
    }
  }
  if (width === 1440 && count === 6) {
    assert.ok(result.layout.roads.some(({d}) => d.split(" C ").length >= 4))
  }
  result.links.forEach((d,i) => check(links[i]!,d,boxes))
  check(outer[0]!,result.outer[0]!,boxes.map(r => ({...r,x:r.x+land.offset})))
  console.log(width,height,count,"routes checked with",links.length,"trade roads and territory offset",land.offset)
}

// Short straight sections pin two independent traversals across the real
// channel. Find banks by scanning rows, without using router internals.
const layout = landmarkLayout({...world,cities:[]},{width:720,height:700})
const land = territory(layout,100)
const { riverField } = await import("../../src/web/atlas/river-field.ts")
const wet = riverField(land,true)
const hub = layout.citadel.box
const level = hub.y+hub.h/2
const blocked = `M 80 ${level} C 240 ${level} 480 ${level} 640 ${level}`
const diverted = roadNetwork(layout,land,[blocked],[]).links[0]!
assert.ok(sample(blocked).some(p => inside(p,hub,0)))
assert.ok(check(blocked,diverted,[hub]).every(p => !inside(p,hub,3)))

const rows: {y:number;left:number;right:number}[] = []
for (let y = 465; y < layout.height-4; y++) {
  if (y <= layout.citadel.box.y+layout.citadel.box.h+6 || y < (rows.at(-1)?.y ?? 0)+35) continue
  const water = Array.from({length:layout.width},(_,x) => x).filter(x => wet(x+land.offset,y))
  if (water.length < 10) continue
  const left = water[0]!, right = water.at(-1)!
  if (right-left+1 !== water.length) continue
  if ([left,right].some(x => [-4,4].some(dy => !wet(x+land.offset+(x===left?4:-4),y+dy)
    || wet(x+land.offset+(x===left?-4:4),y+dy)))) continue
  rows.push({y,left,right})
  if (rows.length === 2) break
}
assert.equal(rows.length,2)
const first = rows[0]!, second = rows[1]!
function traverse(offset: number) {
  let path = "M "+(offset+120)+" "+first.y
  for (let x = 132; x <= 600; x += 12) path += " H"+(offset+x)
  path += " V"+second.y
  for (let x = 588; x >= 120; x -= 12) path += " H"+(offset+x)
  return path
}
const local = traverse(0), remote = traverse(land.offset)
const spans = roadNetwork(layout,land,[local,local],[remote,remote])
for (const [paths,offset] of [[spans.bridges,0],[spans.outerBridges,land.offset]] as const) {
  assert.equal(paths.length,2,"one deck per bank-to-bank span")
  for (const [i,path] of paths.entries()) {
    const line = sample(path), row = rows[i]!
    assert.ok(line.every(p => p.y === row.y))
    const xs = line.map(p => p.x-offset)
    assert.ok(Math.min(...xs) < row.left && Math.max(...xs) > row.right)
    assert.ok(xs.some(x => wet(x+land.offset,row.y)))
  }
}
const touch = `M ${first.left-8} ${first.y} H${first.left+1} H${first.left-8}`
assert.deepEqual(roadNetwork(layout,land,[touch],[]).bridges,[])
console.log("Repeated crossings in both coordinate systems, duplicate spans and a same-bank return checked.")
