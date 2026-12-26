import assert from "node:assert/strict"
import { cityWaitPaths, type WaitBox, type WaitCard } from "../../src/web/atlas/city-wait-paths.ts"

type Point = { x: number; y: number }

function onEdge({ x, y }: Point, { left, right, top, bottom }: WaitBox) {
  return ((x === left || x === right) && y > top && y < bottom)
    || ((y === top || y === bottom) && x > left && x < right)
}

// Open intervals let a segment end at the border, but never enter the box.
function crosses(a: Point, b: Point, box: WaitBox) {
  return Math.max(a.x, b.x) > box.left && Math.min(a.x, b.x) < box.right
    && Math.max(a.y, b.y) > box.top && Math.min(a.y, b.y) < box.bottom
}

function check(body: WaitBox, cards: WaitCard[], headings: WaitBox[], source: WaitCard, targets: WaitCard[]) {
  const ids = targets.map(c => c.id)
  const paths = cityWaitPaths(cards, source.id, [...ids, "missing", source.id, ...ids])
  assert.deepEqual(paths.map(p => p.targetId), ids)
  for (const { targetId, d } of paths) {
    // Read the actual SVG commands passed to <path>, including both end segments.
    assert.ok(d.startsWith("M"))
    const points = d.slice(1).split(" L").map(pair => {
      const values = pair.split(" ").map(Number)
      assert.equal(values.length, 2)
      assert.ok(values.every(Number.isFinite))
      return { x: values[0]!, y: values[1]! }
    })
    assert.ok(points.length >= 2)
    const target = targets.find(c => c.id === targetId)!
    for (const { x, y } of points) {
      // Keep the full 2px stroke inside the drawing.
      assert.ok(x >= body.left + 1 && x <= body.right - 1, d + " clipped horizontally")
      assert.ok(y >= body.top + 1 && y <= body.bottom - 1, d + " clipped vertically")
    }
    if (source.item.top !== target.item.top && source.item.left === 16) {
      assert.equal(points[0]!.x, source.card.left, d)
    }
    assert.ok(onEdge(points[0]!, source.card), d)
    assert.ok(onEdge(points.at(-1)!, target.card), d)
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1]!
      const b = points[i]!
      assert.ok((a.x === b.x) !== (a.y === b.y), d)
      for (const { id, card, item } of cards) {
        assert.ok(!crosses(a, b, card), d + " enters card " + id)
        assert.ok(!crosses(a, b, item), d + " enters item " + id)
      }
      for (const heading of headings) assert.ok(!crosses(a, b, heading), d + " enters heading")
    }
  }
}

function layout(width: number, columns: number) {
  const cards: WaitCard[] = []
  const headings: WaitBox[] = []
  const inset = 16 // .atlas-city-body, measured from its outer edge like CityWaitLines
  let y = 18
  function group(count: number) {
    headings.push({ left: inset + 2, right: width - inset - 2, top: y, bottom: y + 21.5 })
    y += 21.5 + 8
    const cols = Math.min(count, columns)
    const step = (width - 2 * inset + 8) / cols
    for (let i = 0; i < count; i += cols) {
      const row: WaitCard[] = []
      for (let j = 0; j < cols && i + j < count; j++) {
        const id = String(cards.length + row.length)
        const height = 88 + ((i + j) % 3) * 19.25
        const card = { left: inset + j * step, right: inset + (j + 1) * step - 8, top: y, bottom: y + height }
        row.push({ id, card, item: { ...card, bottom: card.bottom + (id === "5" ? 248 : 44) } })
      }
      const bottom = Math.max(...row.map(c => c.item.bottom))
      for (const c of row) c.item.bottom = bottom
      cards.push(...row)
      y = bottom + 8
    }
    y += 10
  }
  group(1)
  group(11)
  group(2)
  const body = { left: 0, right: width, top: 0, bottom: y - 18 + 20 }
  for (const source of cards) check(body, cards, headings, source, cards.filter(c => c !== source))
  assert.deepEqual(cityWaitPaths(cards, "5", []), [])
  assert.deepEqual(cityWaitPaths(cards, "missing", ["5"]), [])
  assert.deepEqual(cityWaitPaths(cards, "5", ["missing", "5"]), [])
}

assert.deepEqual(cityWaitPaths([], "5", ["1"]), [])
layout(360, 1)
layout(390, 1)
layout(1120, 3)
console.log("City waits: every SVG segment clears cards, disclosures and headings in one and three columns")
