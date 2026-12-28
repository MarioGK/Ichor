import { activeAnswer } from "../../answer-session.ts"

function shift(top: number, bottom: number, start: number, end: number) {
  return top < start ? top - start : bottom > end ? bottom - end : 0
}

// Textarea contents have no DOM Range. Lay out the same wrapped text at the
// usable width, without touching the live value or moving either selection end.
function caretLine(field: HTMLTextAreaElement) {
  const css = getComputedStyle(field)
  const mirror = document.createElement("div")
  mirror.style.cssText = "position:fixed;left:0;top:0;visibility:hidden;pointer-events:none;box-sizing:content-box"
  for (const name of ["font-family", "font-size", "font-weight", "font-style", "line-height",
    "letter-spacing", "word-spacing", "white-space", "overflow-wrap", "word-break", "tab-size", "direction"]) {
    mirror.style.setProperty(name, css.getPropertyValue(name))
  }
  mirror.style.width = field.clientWidth - parseFloat(css.paddingLeft) - parseFloat(css.paddingRight) + "px"
  const pos = field.selectionDirection === "backward" ? field.selectionStart : field.selectionEnd
  const marker = document.createElement("span")
  marker.style.cssText = "display:inline-block;width:0;height:1lh;vertical-align:top"
  mirror.append(field.value.slice(0, pos), marker, field.value.slice(pos))
  document.body.append(mirror)
  const rect = marker.getBoundingClientRect()
  const top = rect.top - mirror.getBoundingClientRect().top + parseFloat(css.paddingTop)
  mirror.remove()
  return { top, bottom: top + rect.height }
}

export function revealChatAnswer(box: HTMLDivElement): void {
  const session = activeAnswer()
  const field = document.activeElement
  if (!session || !box.contains(session.root) || !(field instanceof HTMLElement) || !session.root.contains(field)) return

  const viewport = window.visualViewport
  const chat = box.getBoundingClientRect()
  const rect = field.getBoundingClientRect()
  const start = Math.max(chat.top + box.clientTop, viewport?.offsetTop ?? 0)
  const button = box.parentElement?.querySelector(".fresh-controls, .fresh")?.getBoundingClientRect()
  const end = Math.min(chat.top + box.clientTop + box.clientHeight,
    viewport ? viewport.offsetTop + viewport.height : window.innerHeight,
    button && button.right > rect.left && button.left < rect.right ? button.top : Infinity)
  if (end <= start || !rect.height) return

  let { top, bottom } = rect
  if (field instanceof HTMLTextAreaElement && (field.scrollHeight > field.clientHeight || rect.height > end - start)) {
    const line = caretLine(field)
    field.scrollTop += shift(line.top, line.bottom, field.scrollTop, field.scrollTop + field.clientHeight)
    if (rect.height > end - start) {
      top = rect.top + field.clientTop + line.top - field.scrollTop
      bottom = top + line.bottom - line.top
    }
  }
  const delta = shift(top, bottom, start, end)
  if (delta) box.scrollTop += delta
}
