import type { Shape } from "./icons.ts"

/** One 36×36 bitmap, stored as 18×9 Unicode braille cells so it stays
 * readable in source. Each dot is a real pixel. No font is used on screen. */
const dots = [1, 2, 4, 64, 8, 16, 32, 128]

export function pixelPath(pattern: string): string {
  const cells = pattern.replace(/\s/g, "")
  if (!/^[\u2800-\u28ff]{162}$/.test(cells)) throw new Error("Expected a 36×36 icon")
  // A transparent border gives the outside edges the same treatment as holes.
  const ink = new Uint8Array(38 * 38)
  for (let i = 0; i < cells.length; i++) {
    const mask = cells.charCodeAt(i) & 255
    if (!mask) continue
    const start = 39 + (i % 18) * 2 + Math.floor(i / 18) * 152
    for (let j = 0; j < 8; j++) {
      if (mask & dots[j]!) ink[start + (j % 4) * 38 + (j >> 2)] = 1
    }
  }

  // At a corner an odd number of the four neighbouring pixels is filled.
  // Pair corners along each axis. Tracing those runs avoids per-row seams
  // and makes a long vertical edge a single command.
  const horizontal = new Uint16Array(38 * 38)
  const vertical = new Uint16Array(38 * 38)
  const top = new Uint16Array(37)
  for (let y = 0; y <= 36; y++) {
    let left = 0
    for (let x = 0; x <= 36; x++) {
      const i = y * 38 + x + 39
      if (!(ink[i]! ^ ink[i - 1]! ^ ink[i - 38]! ^ ink[i - 39]!)) continue
      if (left) {
        horizontal[left] = i
        horizontal[i] = left
        left = 0
      } else left = i
      if (top[x]) {
        vertical[top[x]!] = i
        vertical[i] = top[x]!
        top[x] = 0
      } else top[x] = i
    }
  }
  let path = ""
  for (let start = 39; start < horizontal.length; start++) {
    if (!horizontal[start]) continue
    path += `M${start % 38 - 1} ${Math.floor(start / 38) - 1}`
    let i = start
    do {
      const end = horizontal[i]!
      path += "H" + (end % 38 - 1)
      horizontal[i] = horizontal[end] = 0
      i = vertical[end]!
      if (i !== start) path += "V" + (Math.floor(i / 38) - 1)
    } while (i !== start)
    path += "Z"
  }
  return path
}

export function pixelIcon(pattern: string): readonly Shape[] {
  return [["s1", pixelPath(pattern), 1]]
}
