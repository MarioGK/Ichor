import { useState, useSyncExternalStore, type ReactNode } from "react"

const narrow = typeof matchMedia === "function" ? matchMedia("(max-width: 1179px)") : undefined
const sideBySide = () => !narrow?.matches
function listen(change: () => void) {
  narrow?.addEventListener("change", change)
  return () => narrow?.removeEventListener("change", change)
}

export function useWideWorkspace() {
  return useSyncExternalStore(listen, sideBySide, () => true)
}

export function WorkspacePane({ visible, children }: { visible: boolean; children: ReactNode }) {
  const wide = useWideWorkspace()
  const show = wide || visible
  const [opened, setOpened] = useState(show)
  if (show && !opened) setOpened(true)
  return show || opened ? children : null
}
