// Injected into the phone audit with toString(). Keep all browser dependencies local.
export function editorIssues(): string[] {
  const form = document.querySelector<HTMLElement>(".folder-editor:not(.boxed)")
  if (!form?.getClientRects().length) return []
  const issues: string[] = []
  const vv = window.visualViewport
  const top = vv?.offsetTop ?? 0
  const left = vv?.offsetLeft ?? 0
  const bottom = top + (vv?.height ?? innerHeight)
  const right = left + (vv?.width ?? innerWidth)
  const bounds = (a: number, b: number) => `${Math.round(a)}..${Math.round(b)}`

  function check(name: string, selector: string) {
    const el = form?.querySelector<HTMLElement>(selector)
    if (!el) {
      issues.push(`Folder editor missing ${name} in viewport ${bounds(top, bottom)}`)
      return
    }
    const r = el.getBoundingClientRect()
    const focused = el === document.activeElement
    // Track every possible top edge after normal scrolling, from inner clips out.
    // The focused field must fit where it is, without scrolling to repair the fault.
    let low = r.top, high = r.top
    let x1 = left, x2 = right
    let y1 = top, y2 = bottom
    for (let p = el.parentElement; p; p = p.parentElement) {
      const style = getComputedStyle(p)
      const box = p.getBoundingClientRect()
      if (style.overflowX !== "visible") {
        x1 = Math.max(x1, box.left + p.clientLeft)
        x2 = Math.min(x2, box.left + p.clientLeft + p.clientWidth)
      }
      if (style.overflowY === "visible") continue
      if (!focused && /^(auto|scroll|overlay)$/.test(style.overflowY)) {
        low -= p.scrollHeight - p.clientHeight - p.scrollTop
        high += p.scrollTop
      }
      const start = box.top + p.clientTop
      low = Math.max(low, start)
      high = Math.min(high, start + p.clientHeight - r.height)
      y1 = Math.max(y1, start)
      y2 = Math.min(y2, start + p.clientHeight)
      if (low > high + 1) break
    }
    if (Math.max(low, top) > Math.min(high, bottom - r.height) + 1 ||
        r.left < x1 - 1 || r.right > x2 + 1 || !r.width || r.height < 44 ||
        getComputedStyle(el).visibility !== "visible") {
      issues.push(`Folder editor ${name} ${focused ? "clipped" : "unreachable"}: ${bounds(r.top, r.bottom)} (${Math.round(r.height)}px), visible ${bounds(y1, y2)}, x ${bounds(r.left, r.right)} within ${bounds(x1, x2)}`)
    }
  }

  check("textarea", ".folder-textarea")
  check("Reason", "label > input")
  check("Save", ":scope > .orders > button[type=submit]")
  check("Cancel", ":scope > .orders > button[type=button]")
  return issues
}
