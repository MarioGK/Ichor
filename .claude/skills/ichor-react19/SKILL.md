---
name: ichor-react19
description: Use React 19, Bun, and Wouter correctly in src/web/. Use when building or changing pages, routes, tabs, search/filter inputs, lazy-loaded widgets, or render performance in Ichor's browser app.
---

# Ichor React 19 + Wouter

Ichor runs mostly on phones. Keep taps instant, typing smooth, and the first bundle small.

## 1. `useTransition` for view switches and heavy filters

Wrap route, tab, panel, and heavy filter-category changes in `startTransition` so the UI stays tappable while React renders the next view.

```tsx
import { useState, useTransition } from "react"

function BoardTabs({ onPick }: { onPick: (tab: Tab) => void }) {
  const [tab, setTab] = useState<Tab>("board")
  const [isPending, startTransition] = useTransition()

  const pick = (next: Tab) => {
    startTransition(() => {
      setTab(next)
      onPick(next)
    })
  }

  return <div aria-busy={isPending}>{/* tab buttons + panel */}</div>
}
```

Do **not** wrap controlled text input `onChange` values in `startTransition` — keep the input value urgent and defer the filtered results instead.

## 2. `useDeferredValue` for search and filter inputs

Use `useDeferredValue` wherever typing filters a large list (e.g., `SearchPanel` in `src/web/game/search.tsx`, `ChangesView` filter in `src/web/changes.tsx`, settings search).

Bad — blocks keystrokes on every character:
```tsx
const [query, setQuery] = useState("")
const hits = useMemo(() => filterItems(items, query), [items, query])
```

Good — input stays responsive on phones while filtering catches up:
```tsx
const [query, setQuery] = useState("")
const deferredQuery = useDeferredValue(query)
const isStale = query !== deferredQuery
const hits = useMemo(() => filterItems(items, deferredQuery), [items, deferredQuery])
```

Keep `<input>` font size at `16px` or larger so iOS Safari does not zoom.

## 3. `React.lazy` + `<Suspense>` (with retry/error boundary) for secondary pages and heavy widgets

Never statically import secondary pages or large dependencies into the first-load path (`src/web/app.tsx`). Lazy-load:
- Secondary pages (board, quest, agent, history, servers, inbox, quota, skills, folder, schedules, settings).
- Heavy widgets and libs: `@pierre/diffs`, `pdfjs-dist`, `Atlas` (`src/web/atlas/index.tsx`), `libheif-js`, file viewer.

Use `React.lazy` inside `<Suspense>` wrapped by an error/retry boundary (or reuse `later()` in `src/web/game/later.tsx`, which already handles slow skeletons, retry on failed chunks after deploys, and offline recovery):

```tsx
import { Component, lazy, Suspense, type ReactNode } from "react"

const DiffWidget = lazy(() =>
  import("./diff.tsx").then(m => ({ default: m.DiffWidget })),
)

class ChunkBoundary extends Component<
  { fallback: ReactNode; children: ReactNode },
  { failed: boolean }
> {
  state = { failed: false }
  static getDerivedStateFromError() { return { failed: true } }
  render() {
    if (this.state.failed) return this.props.fallback
    return this.props.children
  }
}

export function ChangesDiff(props: DiffProps) {
  return (
    <ChunkBoundary fallback={<button onClick={() => location.reload()}>Reload to view diff</button>}>
      <Suspense fallback={<p role="status">Opening…</p>}>
        <DiffWidget {...props} />
      </Suspense>
    </ChunkBoundary>
  )
}
```

When changing first-load weight intentionally, run `bun run phone -- --update-budget` to update `deploy/phone-budget.json`.

## 4. Fix selectors before adding `memo()`

Do **not** spam `React.memo()` to hide a coarse `useLive()` subscription. Every `memo()` adds comparison overhead and hides the real bug.

Order of fixes:
1. Replace `useLive()` / broad selectors with narrow `useLiveStore(s => ...)` + `useShallow` (see `ichor-zustand-store`).
2. Split fast-changing parts (streaming text, timers, counters) into small sibling components.
3. Add `memo()` only when profiling proves a pure leaf still re-renders with identical props.

## 5. Use `wouter` instead of manual hash splitting

Route definitions live in `src/web/routes.ts`. Do **not** scatter `location.hash.replace(/^#/, "").split("/")` parsers across components.

Bad:
```tsx
const [, projectId = "", view = ""] = location.hash.slice(1).split("/")
```

Good — use `wouter` with hash location for matching, params, and navigation:
```tsx
import { Route, Switch, useLocation, useParams } from "wouter"
import { useHashLocation } from "wouter/use-hash-location"
```

Keep links as real `<a href="#...">` / wouter `<Link>` elements so mobile browsers handle Back/Forward, long-press, and accessibility properly. Always preserve dark-only styling (`deploy/tests/dark-only.ts`).

## Checklist before finishing

- Heavy switches use `useTransition`; search/filter inputs use `useDeferredValue`.
- Heavy libraries (`@pierre/diffs`, `pdfjs-dist`, `Atlas`) stay behind lazy imports with `<Suspense>` + retry/error boundary or `later()`.
- No new `memo()` workarounds added in front of `useLive()`.
- No new manual `location.hash.split("/")` parsing in components.
- Verified with `bun run phone` for UI changes.
