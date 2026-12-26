export type WaitBox = { left: number; right: number; top: number; bottom: number }
export type WaitCard = { id: string; card: WaitBox; item: WaitBox }
type Point = [number, number]
export type WaitPath = { targetId: string; d: string }

// The grid and the space below a heading both leave 8px. Never go through
// the bottom of an item: the disclosure can extend far below its card.
function above({ item, card }: WaitCard, cards: readonly WaitCard[]): [Point, Point] {
  let gap = 8
  for (const other of cards) {
    if (other.item.bottom <= item.top) gap = Math.min(gap, item.top - other.item.bottom)
  }
  const x = (card.left + card.right) / 2
  return [[x, card.top], [x, item.top - gap / 2]]
}

// Center the lane in the measured body padding shared by all sections,
// even when auto-fit gives each section a different number of columns.
function toLane(end: WaitCard, cards: readonly WaitCard[], firstLeft: number): Point[] {
  const { item, card } = end
  // The SVG starts at the outer edge of the body, so its padding is inside the drawing.
  const lane = firstLeft / 2
  if (item.left === firstLeft) {
    const y = (card.top + card.bottom) / 2
    return [[card.left, y], [lane, y]]
  }
  const [edge, turn] = above(end, cards)
  return [edge, turn, [lane, turn[1]]]
}

export function cityWaitPaths(cards: readonly WaitCard[], sourceId: string, targetIds: readonly string[]): WaitPath[] {
  const byId = new Map(cards.map(c => [c.id, c]))
  const source = byId.get(sourceId)
  if (!source) return []
  const firstLeft = Math.min(...cards.map(c => c.item.left))
  const paths: WaitPath[] = []
  for (const targetId of new Set(targetIds)) {
    const target = byId.get(targetId)
    if (!target || target === source) continue
    const approach = (end: WaitCard) => source.item.top === target.item.top
      ? above(end, cards) : toLane(end, cards, firstLeft)
    const points = [...approach(source), ...approach(target).reverse()]
    paths.push({ targetId, d: "M" + points.map(([x, y]) => x + " " + y).join(" L") })
  }
  return paths
}
