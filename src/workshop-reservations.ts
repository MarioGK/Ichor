/** Match one open workshop to each waiting release in age order. A flexible
 * project can move to another eligible server, but can never lose its turn. */
export function matchWorkshops(candidates: ReadonlyMap<string, readonly string[]>) {
  const held = new Map<string, string>()
  function place(project: string, seen: Set<string>): boolean {
    const options = candidates.get(project) ?? []
    for (const server of options) if (!held.has(server)) {
      held.set(server, project)
      return true
    }
    for (const server of options) {
      if (seen.has(server)) continue
      seen.add(server)
      if (place(held.get(server)!, seen)) {
        held.set(server, project)
        return true
      }
    }
    return false
  }
  for (const id of candidates.keys()) place(id, new Set())
  return held
}
