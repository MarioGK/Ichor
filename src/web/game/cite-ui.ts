/** Install the stylesheet before publishing any of the controls, including the chat's HoldBar. */
import css from "../cite.css" with { type: "text" }

export { openCite } from "./cite-jump.ts"
export { CiteControls } from "./cite-controls.tsx"
export { CiteGoneBanner, ComposerCites, MessageCites, OutboxCites } from "./cite-cards.tsx"

if (typeof document !== "undefined" && !document.querySelector("style[data-ichor-cite]")) {
  const style = document.createElement("style")
  style.dataset.ichorCite = "1"
  style.textContent = css
  document.head.appendChild(style)
}
