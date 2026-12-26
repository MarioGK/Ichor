/** Keep the original facet, cut and socket geometry. Trace the edge at the centre of
 * each sprite row on a 32×32 grid. Shared edges must step identically in either
 * direction, otherwise neighbouring silver facets have holes between them. */
const paths = new Map<string, string>()
const snap = (v: number) => Math.round(v / 2) * 2

export function steppedPath(d: string): string {
  const found = paths.get(d)
  if (found !== undefined) return found
  const parts = d.match(/[A-Za-z]|-?[\d.]+/g) ?? []
  let i = 0, x = 0, y = 0, startX = 0, startY = 0, out = ""
  let valid = true
  const read = () => Number(parts[i++])

  function edge(toX: number, toY: number) {
    // The built-in drawings are in a 64-unit view box. Keep unfamiliar
    // coordinates from third-party subject packs out of the row loop.
    if (!(Math.abs(y - toY) <= 128)) {
      valid = false
      return
    }
    const end = snap(toY)
    let col = snap(x), row = snap(y)
    const dir = end > row ? 2 : -2
    for (let j = row; (end - j) * dir > 0; j += dir) {
      const next = snap(x + (toX - x) * (j + dir / 2 - y) / (toY - y))
      if (next === col) continue
      if (row !== j) out += "V" + j
      out += "H" + next
      col = next
      row = j
    }
    if (row !== end) out += "V" + end
    if (col !== snap(toX)) out += "H" + snap(toX)
    x = toX
    y = toY
  }

  while (valid && i < parts.length) {
    switch (parts[i++]) {
      case "M":
        startX = x = read()
        startY = y = read()
        out += `M${snap(x)} ${snap(y)}`
        break
      case "H": edge(read(), y); break
      case "V": edge(x, read()); break
      case "L": edge(read(), read()); break
      case "Z": edge(startX, startY); out += "Z"; break
      case "C": {
        // The quill has two curved edges.
        const x0 = x, y0 = y, ax = read(), ay = read(), bx = read(), by = read(), cx = read(), cy = read()
        for (let k = 1; k <= 8; k++) {
          const t = k / 8, u = 1 - t
          edge(u ** 3 * x0 + 3 * u * u * t * ax + 3 * u * t * t * bx + t ** 3 * cx,
               u ** 3 * y0 + 3 * u * u * t * ay + 3 * u * t * t * by + t ** 3 * cy)
        }
        break
      }
      default: return d // An external subject pack can supply other SVG commands.
    }
  }
  if (!valid) return d
  if (paths.size >= 2048) paths.clear()
  paths.set(d, out)
  return out
}

/** Act markup includes negative masks, stitches and sometimes a second subject. */
export function steppedAct(svg: string): string {
  return svg && svg.replace(/ d="([^"]+)"/g, (_, d) => ` d="${steppedPath(d)}"`)
}
