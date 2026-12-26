// Both CDP callers send this function's source to the page. Keep all helpers inside it.
export function atlasFit(): string[] {
  const failures: string[] = []
  const tolerance = 0.75
  const range = document.createRange()

  // The camera scales the whole world. Computed sizes and borders are still in layout px.
  function interior(rect: DOMRect, style: CSSStyleDeclaration) {
    const left = parseFloat(style.borderLeftWidth)
    const right = parseFloat(style.borderRightWidth)
    const top = parseFloat(style.borderTopWidth)
    const bottom = parseFloat(style.borderBottomWidth)
    const contentBox = style.boxSizing === "content-box"
    const extraW = contentBox ? left + right + parseFloat(style.paddingLeft) + parseFloat(style.paddingRight) : 0
    const extraH = contentBox ? top + bottom + parseFloat(style.paddingTop) + parseFloat(style.paddingBottom) : 0
    const sx = rect.width / (parseFloat(style.width) + extraW || 1)
    const sy = rect.height / (parseFloat(style.height) + extraH || 1)
    return {
      left: rect.left + left * sx,
      right: rect.right - right * sx,
      top: rect.top + top * sy,
      bottom: rect.bottom - bottom * sy,
    }
  }

  for (const card of document.querySelectorAll("button.atlas-city, button.atlas-citadel")) {
    const citadel = card.matches(".atlas-citadel")
    const place = citadel ? "citadel" : card.getAttribute("data-place") || card.getAttribute("aria-label") || "city"
    const box = card.getBoundingClientRect()
    if (box.width < 44 || box.height < 44) {
      failures.push(`${place} tap size ${box.width} × ${box.height} px, minimum 44 × 44 px`)
    }
    const art = card.querySelector(citadel ? ".atlas-citadel-art" : ".atlas-city-art")?.getBoundingClientRect()
    const bounds = [{ ...interior(box, getComputedStyle(card)), x: true, y: true, reason: "outside card" }]

    function measure(rect: DOMRect, content: string, heading = false) {
      if (!rect.width || !rect.height) return
      for (const limit of bounds) {
        function spill(edge: string, distance: number) {
          if (distance > tolerance) {
            failures.push(`${place} ${content} ${limit.reason} at ${edge} by ${distance.toFixed(3)} px`)
          }
        }
        if (limit.x) {
          spill("left", limit.left - rect.left)
          spill("right", rect.right - limit.right)
        }
        if (limit.y) {
          spill("top", limit.top - rect.top)
          spill("bottom", rect.bottom - limit.bottom)
        }
      }
      if (!art) return
      const w = Math.min(rect.right, art.right) - Math.max(rect.left, art.left)
      const h = Math.min(rect.bottom, art.bottom) - Math.max(rect.top, art.top)
      const artTolerance = heading ? 0 : tolerance
      if (w > artTolerance && h > artTolerance) {
        failures.push(`${place} ${content} overlaps art by ${w.toFixed(3)} × ${h.toFixed(3)} px`)
      }
    }

    // Range rectangles retain the full text even when a wrapper hides the overflow.
    function visit(el: Element) {
      if (el.matches(".atlas-sr-only, .atlas-city-glow")) return
      const style = getComputedStyle(el)
      if (style.display === "none" || style.opacity === "0") return
      const visible = style.visibility === "visible"
      if (el.matches(".atlas-num img, .atlas-num svg")) {
        const kind = el.closest(".atlas-num")?.getAttribute("data-kind") || "number"
        if (visible) measure(el.getBoundingClientRect(), `${kind} icon`)
        return
      }
      const x = style.overflowX !== "visible"
      const y = style.overflowY !== "visible"
      const clips = el !== card && (x || y)
      if (clips) {
        const reason = `clipped by ${el.className || el.localName}`
        bounds.push({ ...interior(el.getBoundingClientRect(), style), x, y, reason })
      }
      for (const node of el.childNodes) {
        if (node instanceof Element) {
          visit(node)
        } else if (visible && node instanceof Text && node.data.trim()) {
          range.selectNodeContents(node)
          const heading = !!el.closest(".atlas-city-name, .atlas-citadel-name")
          for (const rect of range.getClientRects()) measure(rect, JSON.stringify(node.data.trim()), heading)
        }
      }
      if (clips) bounds.pop()
    }
    visit(card)
  }
  return failures
}
