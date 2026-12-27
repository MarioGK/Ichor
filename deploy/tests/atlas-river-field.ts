import assert from "node:assert/strict"
import { realmScale } from "../../src/web/atlas/growth.ts"

const field = "../../src/web/atlas/river-field.ts"
assert.ok(await Bun.file(new URL(field, import.meta.url)).exists(), "Atlas crossings require shared river geometry")
const { riverField, riverShape, terrainSize } = await import(field) as typeof import("../../src/web/atlas/river-field.ts")

function median(values: number[]) {
  const sorted = [...values].sort((a,b) => a-b)
  return (sorted[Math.floor((sorted.length-1)/2)]! + sorted[Math.floor(sorted.length/2)]!)/2
}

type Span = { start: number; length: number }
function continuous(span: Span, previous: Span | undefined, limit: number) {
  assert.ok(Number.isInteger(span.start) && Number.isInteger(span.length))
  assert.ok(span.start >= 0 && span.length > 0 && span.start+span.length <= limit)
  if (!previous) return
  assert.ok(span.start < previous.start+previous.length && previous.start < span.start+span.length)
  assert.ok(Math.abs(span.start-previous.start) <= 5)
  assert.ok(Math.abs(span.start+span.length-previous.start-previous.length) <= 5)
}

// Exercise the phone pixel minimum, height cap and desktop width cap.
// Expected backing sizes include rounding the homeland separately.
for (const [width, height, delivered, w, h, homeW, homeH] of [
  [360, 640, 0, 450, 800, 225, 400],
  [390, 844, 5, 398, 860, 189, 409],
  [1440, 900, 100, 1080, 675, 432, 270],
] as const) {
  const scale = realmScale(delivered)
  const offset = Math.ceil(width * (scale-1)/2)
  const land = { width: width + 2*offset, height: Math.ceil(height*scale), offset, homeland: { width, height } }
  const size = terrainSize(land.width, land.height, land.homeland)
  assert.deepEqual(size, { w, h, homeW, homeH })
  for (const sky of [true, false]) {
    const { base, rows, branches, river, bank } = riverShape(size, sky)
    const wet = riverField(land, sky)
    assert.equal(base, sky ? Math.round(homeH*.235)+7 : 0)
    const label = `${width}x${height} sky=${sky}`
    for (const [lo,hi] of [[base,homeH],[homeH,h]] as const) {
      for (let third = 0; third < 3; third++) {
        const a = lo+Math.floor((hi-lo)*third/3), b = lo+Math.floor((hi-lo)*(third+1)/3)
        const widths = rows.slice(a,b).map(span => span.length)
        // The former painted diameter included two extra wet pixels on each side.
        const old = median(Array.from({length:b-a}, (_,i) => 2*Math.round(4+10*(a+i)/h+4*Math.sin((a+i)/11))+5))
        const current = median(widths)
        console.log(label, "rows", a, b, "median wet width", old, "->", current)
        assert.ok(current >= 1.5*old, label)
        assert.ok(new Set(widths).size >= 4, "vary the width within each reach")
      }
    }

    const again = riverShape(size, sky)
    assert.deepEqual(again.rows, rows)
    assert.deepEqual(again.branches, branches)
    // Rasterize the union independently so a tributary can cover a main bank.
    const mask = new Uint8Array(w*h)
    const skew = new Set<number>()
    for (let y = 0; y < base; y++) assert.equal(rows[y], undefined)
    for (let y = base; y < h; y++) {
      const span = rows[y]!, center = river(y), end = span.start+span.length
      continuous(span, rows[y-1], w)
      assert.equal(center, again.river(y))
      assert.ok(span.start < center && center < end)
      assert.ok(bank(y) >= Math.max(center-span.start,end-1-center))
      assert.ok(Math.abs(river(y+1)-center) < 3)
      skew.add(Math.round(span.start+end-1-2*center))
      mask.fill(1, y*w+span.start, y*w+end)
    }
    assert.ok(skew.size >= 5, "banks vary independently of the center")
    assert.equal(branches.length, 2)
    for (const [side,columns] of branches.entries()) {
      const xs = Object.keys(columns).map(Number)
      if (!side) xs.reverse()
      assert.ok(xs.length > w*.25)
      const lengths = xs.map(x => columns[x]!.length)
      assert.ok(median(lengths) >= 1.5*median(xs.map((_,i) => Math.round(9+4*Math.sin(i/12)))))
      assert.ok(new Set(lengths).size >= 5)
      for (const [i,x] of xs.entries()) {
        const span = columns[x]!
        assert.ok(span.start >= base)
        if (i) assert.equal(x-xs[i-1]!, side ? 1 : -1)
        continuous(span, i ? columns[xs[i-1]!] : undefined, h)
        let joined = false
        for (let y = span.start; y < span.start+span.length; y++) {
          const row = rows[y]!
          if (row.start <= x && x < row.start+row.length) joined = true
          mask[y*w+x] = 1
        }
        if (!i) assert.ok(joined, "tributary opens into main channel")
      }
    }
    for (let y = -1; y <= h; y++) for (let x = -1; x <= w; x++) {
      const expected = x >= 0 && x < w && mask[y*w+x] === 1
      if (wet((x+.5)*land.width/w, (y+.5)*land.height/h) !== expected)
        assert.fail(`${label} canvas pixel (${x}, ${y}) expected wet=${expected}`)
    }
    console.log(label, "both tributaries and every wet and dry pixel agree")
  }
}
