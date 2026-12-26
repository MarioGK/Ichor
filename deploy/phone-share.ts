// Sent to the browser with toString(). Keep the expected cap independent of the tested CSS.
export function shareIssues(): string[] {
  const panel = document.querySelector<HTMLElement>(".gt-share")
  if (!panel?.getClientRects().length || getComputedStyle(panel).visibility !== "visible") return []
  const issues: string[] = []
  const preview = panel.querySelector<HTMLElement>(".gt-share-preview")
  if (preview) {
    const style = getComputedStyle(preview)
    const borders = parseFloat(style.borderTopWidth) + parseFloat(style.borderBottomWidth)
    const cap = 240 - borders
    const needed = Math.min(preview.scrollHeight, cap)
    if (preview.clientHeight + 1 < needed) {
      issues.push(`Share preview shows ${preview.clientHeight}px of ${preview.scrollHeight}px (inner cap ${cap}px)`)
    }
  }

  const row = panel.querySelector<HTMLElement>(".gt-share-row:focus")
  if (!row) return issues
  const style = getComputedStyle(row)
  const width = parseFloat(style.outlineWidth)
  const offset = parseFloat(style.outlineOffset)
  if (!width || style.outlineStyle === "none" || style.outlineColor === "rgba(0, 0, 0, 0)") {
    issues.push(`Share frame missing (${width}px ${style.outlineStyle} ${style.outlineColor})`)
    return issues
  }

  // Intersect the viewport with each ancestor's scrollport, separately for each axis.
  let left = 0, top = 0, right = innerWidth, bottom = innerHeight
  for (let el = row.parentElement; el; el = el.parentElement) {
    const css = getComputedStyle(el)
    const rect = el.getBoundingClientRect()
    if (css.overflowX !== "visible") {
      left = Math.max(left, rect.left + el.clientLeft)
      right = Math.min(right, rect.left + el.clientLeft + el.clientWidth)
    }
    if (css.overflowY !== "visible") {
      top = Math.max(top, rect.top + el.clientTop)
      bottom = Math.min(bottom, rect.top + el.clientTop + el.clientHeight)
    }
  }
  const r = row.getBoundingClientRect()
  const edge = width + offset
  const clipped = [
    ["left", left - r.left + edge], ["right", r.right + edge - right],
    ["top", top - r.top + edge], ["bottom", r.bottom + edge - bottom],
  ] as const
  // Scroll positions and client sizes round to whole CSS pixels.
  const sides = clipped.filter(([, px]) => px > 1).map(([side, px]) => `${side} ${px.toFixed(1)}px`)
  if (sides.length) issues.push(`Share frame clipped on ${sides.join(", ")} (outline ${width}px, offset ${offset}px)`)
  return issues
}
