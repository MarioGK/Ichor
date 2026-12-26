/**
 * Deferred file-tree filtering and in-diff word search for ChangesView.
 */
import {
  useCallback,
  useDeferredValue,
  useEffect,
  useMemo,
  useState,
  type Dispatch,
  type MutableRefObject,
  type SetStateAction,
} from "react"
import { reducedMotion } from "../effects/prefs.ts"
import { buildFileTree, searchLoadedPatches } from "./helpers.ts"
import { MAX_LOADED_FILES } from "./loader.ts"
import type {
  ChangeFile,
  ChangeFilePatch,
  ChangesSummary,
  FilePatchState,
} from "./types.ts"

type UseChangesSearchArgs = {
  view: string
  summary: ChangesSummary | null
  visibleFiles: readonly ChangeFile[]
  fileStates: ReadonlyMap<string, FilePatchState>
  fileElMapRef: MutableRefObject<Map<string, HTMLElement>>
  setFoldedMap: Dispatch<SetStateAction<Record<string, boolean>>>
  setRequestedLarge: Dispatch<SetStateAction<Set<string>>>
  fetchFilePart: (
    file: ChangeFile,
    partCursor?: string,
    force?: boolean,
  ) => Promise<void>
}

export function useChangesSearch({
  view,
  summary,
  visibleFiles,
  fileStates,
  fileElMapRef,
  setFoldedMap,
  setRequestedLarge,
  fetchFilePart,
}: UseChangesSearchArgs) {
  const [fileFilter, setFileFilter] = useState("")
  const deferredFileFilter = useDeferredValue(fileFilter)
  const [wordQuery, setWordQuery] = useState("")
  const deferredWordQuery = useDeferredValue(wordQuery)
  const [hitIndex, setHitIndex] = useState(-1)
  const [searchScrollSeq, setSearchScrollSeq] = useState(0)
  const [loadingRemaining, setLoadingRemaining] = useState(false)

  const partsByPath = useMemo(() => {
    const map = new Map<string, readonly ChangeFilePatch[]>()
    for (const [p, st] of fileStates) {
      if (st.parts.length > 0) map.set(p, st.parts)
    }
    return map
  }, [fileStates])

  const searchHits = useMemo(
    () => searchLoadedPatches(visibleFiles, partsByPath, deferredWordQuery),
    [visibleFiles, partsByPath, deferredWordQuery],
  )

  useEffect(() => {
    setHitIndex(-1)
  }, [deferredWordQuery, view, summary?.mark])

  const activeHit = hitIndex >= 0 && hitIndex < searchHits.length ? searchHits[hitIndex] : undefined

  const unloadedSearchFiles = useMemo(() => {
    if (!deferredWordQuery.trim()) return [] as ChangeFile[]
    return visibleFiles.filter(f => {
      if (f.kind !== "text") return false
      const st = fileStates.get(f.path)
      return !st || st.parts.length === 0
    })
  }, [deferredWordQuery, visibleFiles, fileStates])

  const partialLoadedCount = useMemo(() => {
    if (!deferredWordQuery.trim()) return 0
    let n = 0
    for (const f of visibleFiles) {
      const st = fileStates.get(f.path)
      const last = st?.parts[st.parts.length - 1]
      if (last?.next) n++
    }
    return n
  }, [deferredWordQuery, visibleFiles, fileStates])

  const jumpToHit = useCallback((nextIndex: number) => {
    if (!searchHits.length) return
    const wrapped = ((nextIndex % searchHits.length) + searchHits.length) % searchHits.length
    const hit = searchHits[wrapped]!
    setHitIndex(wrapped)
    setFoldedMap(prev => (prev[hit.path] === false ? prev : { ...prev, [hit.path]: false }))
    setSearchScrollSeq(s => s + 1)
    requestAnimationFrame(() => {
      const el = fileElMapRef.current.get(hit.path)
      if (el) {
        const rect = el.getBoundingClientRect()
        if (rect.bottom < 0 || rect.top > window.innerHeight) {
          el.scrollIntoView({ block: "nearest", behavior: reducedMotion() ? "auto" : "smooth" })
        }
      }
    })
  }, [searchHits, fileElMapRef, setFoldedMap])

  const loadUnloadedForSearch = useCallback(async () => {
    if (!unloadedSearchFiles.length || loadingRemaining) return
    setLoadingRemaining(true)
    const batch = unloadedSearchFiles.slice(0, MAX_LOADED_FILES)
    try {
      for (const f of batch) {
        if (f.large) {
          setRequestedLarge(prev => {
            const next = new Set(prev)
            next.add(f.path)
            return next
          })
        }
        await fetchFilePart(f, undefined, false)
      }
    } finally {
      setLoadingRemaining(false)
    }
  }, [unloadedSearchFiles, loadingRemaining, fetchFilePart, setRequestedLarge])

  const filteredTreeFiles = useMemo(() => {
    const q = deferredFileFilter.trim().toLowerCase()
    if (!q) return visibleFiles
    return visibleFiles.filter(f =>
      f.path.toLowerCase().includes(q) || (f.old ? f.old.toLowerCase().includes(q) : false),
    )
  }, [visibleFiles, deferredFileFilter])

  const treeRows = useMemo(() => buildFileTree(filteredTreeFiles), [filteredTreeFiles])

  return {
    fileFilter,
    setFileFilter,
    isFiltering: fileFilter !== deferredFileFilter,
    wordQuery,
    setWordQuery,
    isSearching: wordQuery !== deferredWordQuery,
    hitIndex,
    setHitIndex,
    searchHits,
    activeHit,
    searchScrollSeq,
    unloadedSearchFiles,
    partialLoadedCount,
    loadingRemaining,
    jumpToHit,
    loadUnloadedForSearch,
    filteredTreeFiles,
    treeRows,
  }
}
