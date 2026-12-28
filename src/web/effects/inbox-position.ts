// Look upwards from the visible bottom edge for a gap between controls.
// On a crowded page, keep the answer controls clear before the quest links.
export function inboxNoticeTop(box: DOMRect, top: number, fallback: number) {
  const controls = Array.from(document.querySelectorAll(".ib-page :is(button, input, textarea, select, summary, a, :focus), .mn-phonebar, .tabbar, .toast"),
    el => ({ link: el.matches("a:not(:focus)"), r: el.getBoundingClientRect() }))
    .filter(({ r }) => r.width && r.height && r.left < box.right && r.right > box.left && r.bottom > top && r.top < fallback + box.height)
    .sort((a, b) => b.r.top - a.r.top)
  for (const includeLinks of [true, false]) {
    let y = fallback
    for (const { link, r } of controls) {
      if (link && !includeLinks) continue
      if (r.bottom > y && r.top < y + box.height) y = r.top - box.height
    }
    if (y >= top) return y
  }
}
