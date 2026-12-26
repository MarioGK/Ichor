import type { Shape } from "./icons.ts"

/** Each # is one square, each . is transparent. Keeping all runs in one path
 * avoids seams when adjacent pixels land between device pixels. Repeated rows
 * become a single band. Expand only once, when the icon table is imported. */
export function pixelPath(pattern: string, grid: 24 | 32 | 64 = 24): string {
  const unit = Math.floor(grid / 12)
  const pad = (grid - unit * 12) / 2
  const rows = pattern.trim().split(/\s+/)
  if (rows.length !== 12 || rows.some(row => !/^[.#]{12}$/.test(row))) {
    throw new Error(`Invalid 12×12 icon pattern: ${pattern}`)
  }
  let d = ""
  for (let y = 0; y < rows.length;) {
    const row = rows[y]!
    let end = y + 1
    while (rows[end] === row) end++
    for (const run of row.matchAll(/#+/g)) {
      const x = pad + run.index * unit
      d += `M${x} ${pad + y * unit}H${x + run[0].length * unit}V${pad + end * unit}H${x}Z`
    }
    y = end
  }
  return d
}

export function pixelIcon(pattern: string, grid: 24 | 32 | 64 = 24): readonly Shape[] {
  return [["s1", pixelPath(pattern, grid)]]
}
