type Direction = -1 | 1
const path = (route: string) => route.replace(/^[#/]+/, "").split("?")[0]!
let traversal: { from: string; to: string; direction: Direction } | undefined

/** Keep the result readable by both panes of a single navigation. */
export function recordTraversal(from: string, to: string, delta: number) {
  traversal = delta ? { from: path(from), to: path(to), direction: delta < 0 ? -1 : 1 } : undefined
}

function depth(route: string) {
  if (!route || route === "menu") return 0
  const parts = route.split("/")
  if (parts[0] !== "w") return parts.length
  if (parts[2] === "quest") return parts.length
  return !parts[2] || parts[2] === "chat" ? 1 : parts.length - 1
}

export function routeDirection(from: string, to: string): Direction {
  const a = path(from), b = path(to)
  if (traversal?.from === a && traversal.to === b) return traversal.direction
  return depth(b) < depth(a) ? -1 : 1
}
