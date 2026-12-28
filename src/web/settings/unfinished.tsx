import { createContext, useContext, useLayoutEffect, useState, type ReactNode, type SetStateAction } from "react"
import { createStore, useStore, type StoreApi } from "zustand"
import { isOwner } from "../../rights.ts"
import { holds, liveSnapshot, onLive } from "../live.ts"

// Only an opaque visit id goes into history. Drafts and review choices stay in this tab's memory.
type Fields = Record<string, unknown>
const createFields = () => createStore<Fields>(() => ({}))
const Visit = createContext<StoreApi<Fields> | undefined>(undefined)
const visits = new Map<string, StoreApi<Fields>>()
let account: string | null | undefined
onLive(() => {
  const { me, seen } = liveSnapshot()
  if (!seen || !isOwner(me) || (me?.id ?? null) !== account) visits.clear()
})
holds.add(() => {
  for (const store of visits.values()) {
    if (Object.entries(store.getState()).some(([key, value]) => key.startsWith("editing:") && value)) return true
  }
  return false
})

export function Unfinished({ children, scope }: { children: ReactNode; scope?: string }) {
  const [visit] = useState(() => {
    const entry = typeof history !== "undefined" ? history.state?.ichorVisit : undefined
    const token = typeof entry === "string" ? entry : crypto.getRandomValues(new Uint32Array(4)).join("-")
    const id = JSON.stringify([liveSnapshot().me?.id, scope, scope ? undefined : token])
    return { id, token, store: visits.get(id) ?? createFields() }
  })
  useLayoutEffect(() => {
    account = liveSnapshot().me?.id ?? null
    visits.set(visit.id, visit.store)
    if (!scope && typeof history !== "undefined" && history.state?.ichorVisit !== visit.token) {
      history.replaceState({ ...history.state, ichorVisit: visit.token }, "")
    }
  }, [visit, scope])
  return <Visit.Provider value={visit.store}>{children}</Visit.Provider>
}

/** Late save replies update the same draft even after the page has been reopened. */
export function useUnfinished<T>(key: string, initial: T | (() => T)) {
  const visit = useContext(Visit)
  const [store] = useState(() => visit ?? createFields())
  const [fallback] = useState(initial)
  const read = (fields: Fields) => key in fields ? fields[key] as T : fallback
  const value = useStore(store, read)
  function set(next: SetStateAction<T>) {
    store.setState(fields => ({
      [key]: typeof next === "function" ? (next as (old: T) => T)(read(fields)) : next,
    }))
  }
  return [value, set] as const
}
