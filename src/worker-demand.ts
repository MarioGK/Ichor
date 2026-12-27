/** Match each request once. A flexible request can move to another worker to
 * leave the only compatible slot for a more restricted request. */
export function uncoveredWorkers(options: string[][], slots: Map<string, number>): number {
  const assigned = new Map<string, number[]>()
  function match(request: number, seen: Set<string>): boolean {
    for (const id of options[request]!) {
      const capacity = slots.get(id)
      if (!capacity || seen.has(id)) continue
      seen.add(id)
      const held = assigned.get(id) ?? []
      if (held.length < capacity) {
        held.push(request)
        assigned.set(id, held)
        return true
      }
      const move = held.findIndex(other => match(other, seen))
      if (move >= 0) {
        held[move] = request
        return true
      }
    }
    return false
  }
  return options.filter((_, i) => !match(i, new Set())).length
}
