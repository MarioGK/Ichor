---
name: ichor-zustand-store
description: Read and derive live Ichor state in src/web/ using Zustand selector hooks (useLiveStore + useShallow). Use when adding or editing React components, hooks, or state slices that read Quest, Task, Project, Message, or Leader documents from src/web/live.ts.
---

# Ichor Zustand Store

Keep every React component subscribed only to the exact slice of `src/web/live.ts` it renders. Coarse subscriptions cause full-app re-renders on every WebSocket message and make phone scrolling janky.

> Note: `src/web/live.ts` still has a legacy `useLive()` whole-store hook for older callers being migrated. Do **not** use it in new code or leave it in components you refactor.

## Hard rules

1. **Never subscribe to the whole store.** Never call `useLive()` or `useLiveStore()` without a selector inside a component.
2. **Never build ad-hoc listener maps.** Do not write manual `Set<() => void>` or `Map<string, Set<() => void>>` registries for React state. Put shared client state in a Zustand store (`create` from `zustand`) and consume it with selectors.
3. **Return primitives, or wrap multi-field/array picks in `useShallow`.** Returning a fresh object or `.filter()` / `.map()` array from a selector without `useShallow` re-renders on every store update.
4. **Select by ID and derive slices cleanly.** Pass the `questId` or `projectId` into the selector (or reuse narrow helpers like `useTasks(questId)`, `useLeader(id)`, `useProjectArchived(id)`, `useProjectLogoId(id)`, `useOwner()`, `useRole()`).
5. **Do not prop-drill `live: State`.** Read the slice inside the component that needs it. Outside React (socket handlers, timers, `order()`/`change()` helpers), read `useLiveStore.getState()` or `liveSnapshot()`.

## Good vs. bad examples

### Single document fields (`Quest`, `Project`)

Bad — re-renders when any message, task, or unrelated quest changes:
```tsx
function QuestTitle({ questId }: { questId: string }) {
  const live = useLive() // whole store!
  const quest = live.quest.find(q => q.id === questId)
  return <h2>{quest ? `Quest ${quest.n}: ${quest.title}` : "Missing"}</h2>
}
```

Good — re-renders only when this quest's `n`, `title`, or `state` changes:
```tsx
import { useShallow } from "zustand/react/shallow"
import { useLiveStore } from "./live.ts"

function QuestBadge({ questId }: { questId: string }) {
  const quest = useLiveStore(
    useShallow(s => {
      const q = s.quest.find(x => x.id === questId)
      return q ? { n: q.n, title: q.title, state: q.state } : undefined
    }),
  )
  if (!quest) return null
  return <span data-state={quest.state}>#{quest.n} {quest.title}</span>
}
```

For a single primitive, skip `useShallow`:
```tsx
const archived = useLiveStore(s => s.project.find(p => p.id === projectId)?.archived !== undefined)
```

### Filtered collections (`Task`, `Message`)

Bad — creates a new array reference on every unrelated tick:
```tsx
const tasks = useLiveStore(s => s.task.filter(t => t.quest === questId))
```

Good — wrap the filtered array in `useShallow` (or use the dedicated indexed hook `useTasks(questId)` for tasks):
```tsx
import { useShallow } from "zustand/react/shallow"
import { useLiveStore, useTasks } from "./live.ts"

// Preferred for tasks of one quest (O(1) lookup, no full scan):
const tasks = useTasks(questId)

// For messages of one project:
const messages = useLiveStore(
  useShallow(s => s.message.filter(m => m.project === projectId)),
)
```

When a component only needs IDs or counts, select those primitives/IDs so edits to `text` or `brief` do not re-render list wrappers:
```tsx
const openQuestIds = useLiveStore(
  useShallow(s =>
    s.quest.filter(q => q.project === projectId && q.state !== "done").map(q => q.id),
  ),
)
```

### Ad-hoc pub/sub

Bad:
```ts
const listeners = new Set<() => void>()
export function subscribe(fn: () => void) {
  listeners.add(fn)
  return () => { listeners.delete(fn) }
}
```

Good:
```ts
import { create } from "zustand"

type PanelStore = {
  open: boolean
  query: string
  setOpen: (open: boolean) => void
  setQuery: (query: string) => void
}

export const usePanelStore = create<PanelStore>(set => ({
  open: false,
  query: "",
  setOpen: open => set({ open }),
  setQuery: query => set({ query }),
}))
```

## Checklist before finishing

- Zero new `useLive()` or un-selected `useLiveStore()` calls.
- Every selector returning an object or array uses `useShallow` (or returns a stable cached reference like `useTasks(questId)`).
- No manual `Set<() => void>` listener sets added for React state.
- Components accept IDs (`questId`, `projectId`) instead of `live: State` where practical.
- No unrelated re-renders when a `Message` arrives in another workspace.
