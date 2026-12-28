type Inventory = ReadonlyMap<string, readonly string[]>

function counts(rows: Inventory) {
  const files = new Map<string, Map<string, number>>()
  for (const [file, actions] of rows) {
    if (typeof file !== "string" || !file.trim() || !Array.isArray(actions) || files.has(file))
      throw Error("invalid capability inventory row " + file)
    const totals = new Map<string, number>()
    for (const action of actions) {
      if (typeof action !== "string" || !action.trim()) throw Error("invalid action in src/" + file)
      totals.set(action, (totals.get(action) ?? 0) + 1)
    }
    files.set(file, totals)
  }
  return files
}

/** Positive counts need classification. Negative counts have lost their source. */
export function reviewDiff(actual: Inventory, reviewed: Inventory): string[] {
  const have = counts(actual), want = counts(reviewed)
  const lines: string[] = []
  for (const file of [...new Set([...have.keys(), ...want.keys()])].sort()) {
    const a = have.get(file), b = want.get(file)
    for (const action of [...new Set([...(a?.keys() ?? []), ...(b?.keys() ?? [])])].sort()) {
      const delta = (a?.get(action) ?? 0) - (b?.get(action) ?? 0)
      if (!delta) continue
      const operation = action.startsWith("operation:")
        ? ` (${delta > 0 ? "stale" : "missing"} ${file} operation ${action.slice(10)})` : ""
      lines.push(`${delta > 0 ? "+" : "-"}${Math.abs(delta)} ${delta > 0 ? "unclassified" : "stale"} site src/${file} ${action}${operation}`)
    }
  }
  return lines
}
