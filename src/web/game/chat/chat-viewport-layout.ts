const ATTRIBUTE = "data-chat-viewport"
const HEIGHT_PROPERTY = "--gchat-viewport-height"
const TOP_PROPERTY = "--gchat-viewport-top"

type Owned = {
  pane: HTMLElement
  hadAttribute: boolean
  attribute: string | null
  height: string
  heightPriority: string
  top: string
  topPriority: string
  appliedTop: number
}

const owned = new WeakMap<HTMLDivElement, Owned>()

const round = (value: number) => Math.round(value * 100) / 100

function viewportBand(): { top: number; bottom: number } | undefined {
  const viewport = window.visualViewport
  const layoutHeight = window.innerHeight || document.documentElement.clientHeight
  if (!Number.isFinite(layoutHeight) || layoutHeight <= 0) return undefined
  const height = viewport && Number.isFinite(viewport.height) && viewport.height > 0
    ? viewport.height
    : layoutHeight
  const offset = viewport && Number.isFinite(viewport.offsetTop) ? viewport.offsetTop : 0
  const top = Math.min(layoutHeight, Math.max(0, offset))
  const bottom = Math.min(layoutHeight, top + height)
  if (!(bottom > top)) return undefined
  return { top, bottom }
}

function restoreProperty(element: HTMLElement, name: string, value: string, priority: string): void {
  if (value) element.style.setProperty(name, value, priority)
  else element.style.removeProperty(name)
}

function release(state: Owned): void {
  const { pane } = state
  if (state.hadAttribute) pane.setAttribute(ATTRIBUTE, state.attribute ?? "")
  else pane.removeAttribute(ATTRIBUTE)
  restoreProperty(pane, HEIGHT_PROPERTY, state.height, state.heightPriority)
  restoreProperty(pane, TOP_PROPERTY, state.top, state.topPriority)
}

function writeProperty(element: HTMLElement, name: string, value: string): void {
  if (element.style.getPropertyValue(name) === value) return
  element.style.setProperty(name, value)
}

export function syncChatViewport(box: HTMLDivElement): void {
  const pane = box.closest<HTMLElement>(".chatpane.gchat")
  if (!pane) {
    clearChatViewport(box)
    return
  }
  let state = owned.get(box)
  if (state && state.pane !== pane) {
    release(state)
    owned.delete(box)
    state = undefined
  }
  const band = viewportBand()
  if (!band) return
  if (!state) {
    state = {
      pane,
      hadAttribute: pane.hasAttribute(ATTRIBUTE),
      attribute: pane.getAttribute(ATTRIBUTE),
      height: pane.style.getPropertyValue(HEIGHT_PROPERTY),
      heightPriority: pane.style.getPropertyPriority(HEIGHT_PROPERTY),
      top: pane.style.getPropertyValue(TOP_PROPERTY),
      topPriority: pane.style.getPropertyPriority(TOP_PROPERTY),
      appliedTop: 0,
    }
    owned.set(box, state)
  }
  const baseTop = pane.getBoundingClientRect().top - state.appliedTop
  const top = round(Math.max(0, band.top - baseTop))
  const maxHeight = round(Math.max(0, band.bottom - (baseTop + top)))
  if (!(maxHeight > 0)) return
  if (pane.getAttribute(ATTRIBUTE) !== "") pane.setAttribute(ATTRIBUTE, "")
  writeProperty(pane, HEIGHT_PROPERTY, `${maxHeight}px`)
  writeProperty(pane, TOP_PROPERTY, `${top}px`)
  state.appliedTop = top
}

export function clearChatViewport(box: HTMLDivElement): void {
  const state = owned.get(box)
  if (!state) return
  owned.delete(box)
  release(state)
}
