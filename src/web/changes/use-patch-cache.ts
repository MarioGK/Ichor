/**
 * Patch cache, IntersectionObserver near-viewport tracking, LRU eviction, whole-file text cache,
 * and 5-second live polling for uncommitted ("Not saved yet") views.
 */
import { useCallback, useEffect, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from "react"
import type { LoadDiffFiles } from "../diff-lazy.tsx"
import { defaultFolded } from "./helpers.ts"
import {
  buildInitialStates,
  ChangesLoadError,
  MAX_LOADED_BYTES,
  MAX_LOADED_FILES,
  MAX_TEXT_CACHE_BYTES,
  MAX_TEXT_CACHE_FILES,
  OPEN_POLL_MS,
  SOFT_LOADED_FILES,
} from "./loader.ts"
import type {
  ChangeFile,
  ChangeFileText,
  ChangesInitial,
  ChangesLoader,
  ChangesSummary,
  ChangesViews,
  FilePatchState,
} from "./types.ts"

type UsePatchCacheArgs = {
  questId: string
  view: string
  loader: ChangesLoader
  initial?: ChangesInitial
  summary: ChangesSummary | null
  summaryRef: MutableRefObject<ChangesSummary | null>
  visibleFiles: readonly ChangeFile[]
  scrollContainer: HTMLElement | null
  matchedTargetFile?: ChangeFile
  foldedMap: Record<string, boolean>
  foldedMapRef: MutableRefObject<Record<string, boolean>>
  requestedLarge: Set<string>
  requestedLargeRef: MutableRefObject<Set<string>>
  isFileFolded: (file: ChangeFile) => boolean
  isOpenView: boolean
  setSummary: Dispatch<SetStateAction<ChangesSummary | null>>
  setSummaryError: Dispatch<SetStateAction<string | null>>
  setLoadingSummary: Dispatch<SetStateAction<boolean>>
  setOpenEndedNote: Dispatch<SetStateAction<string | null>>
  setViewsData: Dispatch<SetStateAction<ChangesViews | null>>
}

export function usePatchCache({
  questId,
  view,
  loader,
  initial,
  summary,
  summaryRef,
  visibleFiles,
  scrollContainer,
  matchedTargetFile,
  foldedMap,
  foldedMapRef,
  requestedLarge,
  requestedLargeRef,
  isFileFolded,
  isOpenView,
  setSummary,
  setSummaryError,
  setLoadingSummary,
  setOpenEndedNote,
  setViewsData,
}: UsePatchCacheArgs) {
  const [fileStates, setFileStates] = useState<Map<string, FilePatchState>>(() =>
    buildInitialStates(initial),
  )
  const [nearPaths, setNearPaths] = useState<Set<string>>(() => new Set())

  const fileElMapRef = useRef<Map<string, HTMLElement>>(new Map())
  const fileHeightsRef = useRef<Map<string, number>>(new Map())
  const observerRef = useRef<IntersectionObserver | null>(null)
  const inFlightRef = useRef<Map<string, AbortController>>(new Map())
  const textCacheRef = useRef<Map<string, { value: ChangeFileText; bytes: number }>>(new Map())
  const wholeLoadersRef = useRef<Map<string, LoadDiffFiles>>(new Map())
  const fileStatesRef = useRef(fileStates)
  fileStatesRef.current = fileStates
  const nearPathsRef = useRef(nearPaths)
  nearPathsRef.current = nearPaths

  useEffect(() => {
    return () => {
      for (const ac of inFlightRef.current.values()) ac.abort()
      inFlightRef.current.clear()
    }
  }, [])

  const resetForNewSummary = useCallback(() => {
    for (const c of inFlightRef.current.values()) c.abort()
    inFlightRef.current.clear()
    textCacheRef.current.clear()
    fileHeightsRef.current.clear()
    setFileStates(new Map())
  }, [])

  // IntersectionObserver tracking which file cards are near the viewport
  useEffect(() => {
    if (typeof IntersectionObserver === "undefined") {
      if (summary) setNearPaths(new Set(summary.files.map(f => f.path)))
      return
    }
    const io = new IntersectionObserver(
      entries => {
        setNearPaths(prev => {
          let changed = false
          const next = new Set(prev)
          for (const entry of entries) {
            const p = (entry.target as HTMLElement).dataset.fileCard
            if (!p) continue
            if (entry.isIntersecting) {
              if (!next.has(p)) {
                next.add(p)
                changed = true
              }
            } else {
              if (next.has(p)) {
                const h = (entry.target as HTMLElement).offsetHeight
                if (h > 40) fileHeightsRef.current.set(p, h)
                next.delete(p)
                changed = true
              }
            }
          }
          return changed ? next : prev
        })
      },
      { root: scrollContainer, rootMargin: "650px 0px 650px 0px", threshold: 0 },
    )
    observerRef.current = io
    for (const el of fileElMapRef.current.values()) io.observe(el)
    return () => {
      io.disconnect()
      observerRef.current = null
    }
  }, [scrollContainer, summary?.mark])

  const bindFileEl = useCallback((filePath: string, el: HTMLElement | null) => {
    const prev = fileElMapRef.current.get(filePath)
    if (prev && prev !== el) {
      observerRef.current?.unobserve(prev)
      fileElMapRef.current.delete(filePath)
    }
    if (el) {
      fileElMapRef.current.set(filePath, el)
      observerRef.current?.observe(el)
    }
  }, [])

  // Evict far-away loaded patches so memory stays bounded
  const evictFarAway = useCallback((
    map: Map<string, FilePatchState>,
    keepPaths: ReadonlySet<string>,
  ): Map<string, FilePatchState> => {
    let totalBytes = 0
    let loadedCount = 0
    for (const st of map.values()) {
      if (st.parts.length > 0) {
        loadedCount++
        totalBytes += st.bytes
      }
    }
    if (loadedCount <= SOFT_LOADED_FILES && totalBytes <= MAX_LOADED_BYTES) return map

    const candidates: [string, FilePatchState][] = []
    for (const [p, st] of map) {
      if (st.parts.length === 0 || st.loading || st.loadingMore) continue
      if (keepPaths.has(p)) continue
      candidates.push([p, st])
    }
    if (!candidates.length) return map

    candidates.sort((a, b) => a[1].touchedAt - b[1].touchedAt)
    const next = new Map(map)
    for (const [p, st] of candidates) {
      if (loadedCount <= SOFT_LOADED_FILES && totalBytes <= MAX_LOADED_BYTES) break
      if (loadedCount <= MAX_LOADED_FILES && totalBytes <= MAX_LOADED_BYTES) {
        if (nearPathsRef.current.has(p)) continue
      }
      next.delete(p)
      loadedCount--
      totalBytes -= st.bytes
    }
    return next
  }, [])

  // Fetch one file's patch (part 0 or next part)
  const fetchFilePart = useCallback(async (
    file: ChangeFile,
    partCursor?: string,
    force = false,
    markOverride?: string,
    keepExistingWhileRefreshing = false,
  ) => {
    const curSummary = summaryRef.current
    const mark = markOverride ?? curSummary?.mark
    if (!curSummary || !mark || file.kind !== "text") return
    const key = `${file.path}::${partCursor ?? "0"}`
    if (inFlightRef.current.has(key) && !force) return
    if (force) {
      inFlightRef.current.get(key)?.abort()
      inFlightRef.current.delete(key)
    }

    const existing = fileStatesRef.current.get(file.path)
    if (!partCursor && !force && !keepExistingWhileRefreshing && existing && existing.mark === mark && (existing.loading || existing.parts.length > 0)) {
      return
    }
    if (partCursor && existing?.loadingMore) return

    const ac = new AbortController()
    inFlightRef.current.set(key, ac)

    setFileStates(prev => {
      const next = new Map(prev)
      const cur = next.get(file.path)
      if (partCursor && cur) {
        next.set(file.path, { ...cur, loadingMore: true, moreError: undefined, touchedAt: Date.now() })
      } else if (keepExistingWhileRefreshing && cur) {
        next.set(file.path, { ...cur, loading: true, error: undefined, touchedAt: Date.now() })
      } else {
        next.set(file.path, {
          mark,
          parts: [],
          loading: true,
          loadingMore: false,
          touchedAt: Date.now(),
          bytes: 0,
        })
      }
      return next
    })

    try {
      const patch = await loader.file(questId, curSummary.view, mark, file.path, partCursor, ac.signal)
      if (ac.signal.aborted) return
      setFileStates(prev => {
        const next = new Map(prev)
        const cur = next.get(file.path)
        const parts = partCursor && cur && cur.mark === mark ? [...cur.parts, patch] : [patch]
        const bytes = parts.reduce((sum, p) => sum + p.patch.length * 2, 0)
        next.set(file.path, {
          mark,
          parts,
          loading: false,
          loadingMore: false,
          touchedAt: Date.now(),
          bytes,
        })
        const keep = new Set(nearPathsRef.current)
        keep.add(file.path)
        if (matchedTargetFile) keep.add(matchedTargetFile.path)
        return evictFarAway(next, keep)
      })
    } catch (err) {
      if (ac.signal.aborted) return
      const msg = err instanceof Error ? err.message : "Could not load this file."
      setFileStates(prev => {
        const next = new Map(prev)
        const cur = next.get(file.path)
        if (partCursor && cur) {
          next.set(file.path, { ...cur, loadingMore: false, moreError: msg })
        } else {
          next.set(file.path, {
            mark,
            parts: keepExistingWhileRefreshing && cur ? cur.parts : [],
            loading: false,
            loadingMore: false,
            error: msg,
            touchedAt: Date.now(),
            bytes: keepExistingWhileRefreshing && cur ? cur.bytes : 0,
          })
        }
        return next
      })
    } finally {
      if (inFlightRef.current.get(key) === ac) inFlightRef.current.delete(key)
    }
  }, [questId, loader, evictFarAway, matchedTargetFile, summaryRef])

  // Trigger lazy loading for unfolded text files near the viewport (except unclicked large files)
  useEffect(() => {
    if (!summary) return
    for (const file of visibleFiles) {
      if (file.kind !== "text") continue
      if (isFileFolded(file)) continue
      const isTarget = matchedTargetFile?.path === file.path
      const isNear = nearPaths.has(file.path)
      if (!isNear && !isTarget) continue
      if (file.large && !requestedLarge.has(file.path) && !isTarget) continue
      const st = fileStatesRef.current.get(file.path)
      if (st && st.mark === summary.mark && (st.loading || st.parts.length > 0 || st.error)) continue
      void fetchFilePart(file)
    }
  }, [summary, visibleFiles, foldedMap, nearPaths, requestedLarge, matchedTargetFile?.path, isFileFolded, fetchFilePart])

  // Touch near files & periodically evict far-away files after scrolling settles
  useEffect(() => {
    if (!summary) return
    const timer = setTimeout(() => {
      setFileStates(prev => {
        if (prev.size <= SOFT_LOADED_FILES) return prev
        const keep = new Set(nearPathsRef.current)
        if (matchedTargetFile) keep.add(matchedTargetFile.path)
        return evictFarAway(prev, keep)
      })
    }, 600)
    return () => clearTimeout(timer)
  }, [nearPaths, summary?.mark, matchedTargetFile?.path, evictFarAway])

  // Auto-refresh uncommitted ("Not saved yet") view every 5 seconds while page is visible
  useEffect(() => {
    if (!isOpenView || initial?.summary) return
    let active = true
    let inPoll = false
    let lastPollAt = Date.now()

    const pollOnce = async () => {
      if (!active || inPoll) return
      if (typeof document !== "undefined" && document.visibilityState !== "visible") return
      inPoll = true
      lastPollAt = Date.now()
      try {
        const prev = summaryRef.current
        const next = await loader.summary(questId, view, undefined, prev?.mark)
        if (!active) return
        setOpenEndedNote(null)
        if ("same" in next && next.same) return
        const nextSummary = next as ChangesSummary
        if (prev && prev.mark === nextSummary.mark) return

        const sc = scrollContainer
        const savedScrollTop = sc ? sc.scrollTop : (typeof window !== "undefined" ? window.scrollY : 0)

        setSummary(nextSummary)
        summaryRef.current = nextSummary
        setSummaryError(null)
        setLoadingSummary(false)

        const nextSet = new Set(nextSummary.files.map(f => f.path))
        setFileStates(oldMap => {
          const cleaned = new Map<string, FilePatchState>()
          for (const [p, st] of oldMap) {
            if (nextSet.has(p)) cleaned.set(p, st)
          }
          return cleaned
        })

        for (const f of nextSummary.files) {
          if (f.kind !== "text") continue
          const folded = foldedMapRef.current[f.path] ?? defaultFolded(f, matchedTargetFile?.path)
          if (folded) continue
          if (!nearPathsRef.current.has(f.path) && matchedTargetFile?.path !== f.path) continue
          if (f.large && !requestedLargeRef.current.has(f.path) && matchedTargetFile?.path !== f.path) continue
          void fetchFilePart(f, undefined, true, nextSummary.mark, true)
        }

        requestAnimationFrame(() => {
          if (!active) return
          if (sc) sc.scrollTop = savedScrollTop
          else if (typeof window !== "undefined") window.scrollTo({ top: savedScrollTop, behavior: "auto" })
        })
      } catch (err) {
        if (!active) return
        if (err instanceof ChangesLoadError && err.status === 404) {
          setOpenEndedNote("This builder finished or stopped, so uncommitted work is no longer open.")
          loader.views(questId).then(v => { if (active) setViewsData(v) }).catch(() => {})
        }
      } finally {
        inPoll = false
      }
    }

    const interval = setInterval(() => { void pollOnce() }, OPEN_POLL_MS)
    const onVisibility = () => {
      if (document.visibilityState === "visible" && Date.now() - lastPollAt >= OPEN_POLL_MS) {
        void pollOnce()
      }
    }
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", onVisibility)
    }
    return () => {
      active = false
      clearInterval(interval)
      if (typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", onVisibility)
      }
    }
  }, [
    isOpenView,
    questId,
    view,
    loader,
    scrollContainer,
    matchedTargetFile?.path,
    fetchFilePart,
    initial?.summary,
    summaryRef,
    foldedMapRef,
    requestedLargeRef,
    setSummary,
    setSummaryError,
    setLoadingSummary,
    setOpenEndedNote,
    setViewsData,
  ])

  const makeWholeLoader = useCallback(
    (filePath: string, mark: string): LoadDiffFiles => {
      return async () => {
        const key = `${mark}\0${filePath}`
        const cached = textCacheRef.current.get(key)
        if (cached) {
          return { oldText: cached.value.old, newText: cached.value.new ?? "" }
        }
        const res = await loader.text(questId, view, mark, filePath)
        const bytes = ((res.old?.length ?? 0) + (res.new?.length ?? 0)) * 2
        if (bytes <= MAX_TEXT_CACHE_BYTES) {
          let total = bytes
          for (const v of textCacheRef.current.values()) total += v.bytes
          while (
            (textCacheRef.current.size >= MAX_TEXT_CACHE_FILES || total > MAX_TEXT_CACHE_BYTES)
            && textCacheRef.current.size > 0
          ) {
            const oldest = textCacheRef.current.keys().next().value as string
            const ev = textCacheRef.current.get(oldest)!
            textCacheRef.current.delete(oldest)
            total -= ev.bytes
          }
          textCacheRef.current.set(key, { value: res, bytes })
        }
        return { oldText: res.old, newText: res.new ?? "" }
      }
    },
    [questId, view, loader],
  )

  const getWholeLoader = useCallback(
    (filePath: string, mark: string): LoadDiffFiles => {
      const key = `${mark}\0${filePath}`
      let fn = wholeLoadersRef.current.get(key)
      if (!fn) {
        if (wholeLoadersRef.current.size > 64) wholeLoadersRef.current.clear()
        fn = makeWholeLoader(filePath, mark)
        wholeLoadersRef.current.set(key, fn)
      }
      return fn
    },
    [makeWholeLoader],
  )

  return {
    fileStates,
    setFileStates,
    fileStatesRef,
    fileElMapRef,
    fileHeightsRef,
    bindFileEl,
    resetForNewSummary,
    fetchFilePart,
    getWholeLoader,
  }
}
