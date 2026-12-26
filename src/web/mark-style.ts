/** Injects mark.css once on demand so it stays out of the first-load stylesheet. */
import css from "./mark.css" with { type: "text" }

let mounted = false

export function ensureMarkCss() {
  if (mounted || typeof document === "undefined") return
  mounted = true
  if (document.querySelector('style[data-ichor-mark="1"]')) return
  const el = document.createElement("style")
  el.dataset.ichorMark = "1"
  el.textContent = css
  document.head.appendChild(el)
}
