/**
 * Keyboard navigation and filter shortcuts (j/k/Enter/f/1..5) for the Quest Board.
 */
import { useCallback, type RefObject } from "react"
import type { Quest } from "../../../types.ts"
import { feel } from "../../effects/feel.ts"
import { reducedMotion } from "../../effects/prefs.ts"
import { switchFeedback } from "../local-view-motion.ts"
import { useKeys } from "../kit.tsx"
import type { StateFilter } from "./model.ts"

export function useBoardKeys({
  enabled,
  owner,
  navigableQuests,
  selectedId,
  setSelectedId,
  searchInputRef,
  openQuest,
  switchStateFilter,
}: {
  enabled: boolean
  owner: boolean
  navigableQuests: readonly Quest[]
  selectedId?: string
  setSelectedId: (id: string) => void
  searchInputRef: RefObject<HTMLInputElement | null>
  openQuest: (q: Quest) => void
  switchStateFilter: (next: StateFilter) => void
}) {
  const moveSelection = useCallback((delta: number) => {
    if (!navigableQuests.length) return
    const curIdx = selectedId ? navigableQuests.findIndex(q => q.id === selectedId) : -1
    const nextIdx = curIdx < 0
      ? (delta > 0 ? 0 : navigableQuests.length - 1)
      : Math.max(0, Math.min(navigableQuests.length - 1, curIdx + delta))
    const target = navigableQuests[nextIdx]
    if (!target) return
    setSelectedId(target.id)
    feel("switch", { silent: true })
    // Chat and the collapsed Lv panel can each contain the same quest.
    document.querySelector<HTMLElement>(`.gb-deck [data-quest="${CSS.escape(target.id)}"]`)?.scrollIntoView({
      block: "nearest",
      behavior: reducedMotion() ? "auto" : "smooth",
    })
  }, [navigableQuests, selectedId, setSelectedId])

  useKeys([
    { key: "j", label: "Next quest", group: "Board", run: () => moveSelection(1) },
    { key: "k", label: "Previous quest", group: "Board", run: () => moveSelection(-1) },
    {
      key: "Enter",
      label: "Open selected quest",
      group: "Board",
      run: e => {
        if (!owner || !selectedId) return false
        if (e.defaultPrevented || (e.target instanceof Element && e.target.closest("button, a, summary, [role=button], [role=tab]"))) return false
        const q = navigableQuests.find(x => x.id === selectedId)
        if (!q) return false
        feel("open")
        openQuest(q)
      },
    },
    { key: "f", label: "Filter quests", group: "Board", run: () => { searchInputRef.current?.focus() } },
    { key: "1", label: "Show all quests", group: "Filters", run: () => { switchFeedback(); switchStateFilter("all") } },
    { key: "2", label: "Filter: Needs you", group: "Filters", run: () => { switchFeedback(); switchStateFilter("you") } },
    { key: "3", label: "Filter: Running", group: "Filters", run: () => { switchFeedback(); switchStateFilter("run") } },
    { key: "4", label: "Filter: Waiting", group: "Filters", run: () => { switchFeedback(); switchStateFilter("wait") } },
    { key: "5", label: "Filter: Done", group: "Filters", run: () => { switchFeedback(); switchStateFilter("done") } },
  ], enabled)
}
