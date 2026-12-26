export type CityPosition = {
  path: string
  top: number
  open: boolean
  openId?: string
  anchor?: { id: string; offset: number }
}

type DependencyReturn = CityPosition & { projectId: string; source: string }

// The router pushes a fresh entry after the disclosure's click bubbles to window.
// Each hop therefore keeps its own source, even when two visits have the same URL.
export function rememberDependency(visit: DependencyReturn) {
  history.replaceState({ ...history.state, ichorCityReturn: visit }, "")
}

export function dependencyReturn(projectId: string, path: string) {
  if (typeof history === "undefined") return
  const visit: DependencyReturn | undefined = history.state?.ichorCityReturn
  return visit?.projectId === projectId && visit.path === path ? visit : undefined
}

export function focusDependency(list: HTMLElement, source: string) {
  // Consume only this entry's snapshot. A later trip to World or a quest from
  // this page must not reopen an old disclosure.
  const { ichorCityReturn, ...rest } = history.state
  history.replaceState(rest, "")
  const card = list.querySelector<HTMLElement>(`.atlas-city-card[data-place="${CSS.escape(source)}"]`)
  const toggle = card?.parentElement?.querySelector<HTMLElement>('.atlas-wait-toggle[aria-expanded="true"]')
  const target = toggle ?? card ?? list.closest(".atlas-city-view")?.querySelector<HTMLElement>(".atlas-city-back")
  target?.focus({ preventScroll: true })
  target?.scrollIntoView({ block: "nearest", inline: "nearest" })
}
