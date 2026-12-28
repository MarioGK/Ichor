/**
 * Standalone view of changes for a quest, task, saved step (commit), or running builder's uncommitted work.
 * Uses @pierre/diffs lazily through ../diff-lazy.tsx for all diff lines, word marks, syntax colours,
 * virtualization, and context expansion; draws the surrounding file list, folding, search, preferences,
 * and before/after image views in Ichor's style.
 */
import {
  useCallback,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
} from "react"
import changesCss from "../changes.css" with { type: "text" }
import { CiteGoneBanner, registerDiffSelection } from "../cite.tsx"
import { reducedMotion } from "../effects/prefs.ts"
import * as diffSelection from "../game/cite-diff.ts"
import { Button } from "../game/kit.tsx"
import { changesCache, changesViewKey, seedQuestSummaryFromChanges } from "./cache-store.ts"
import { ChangesBody } from "./file-list.tsx"
import { ChangesHeader } from "./header.tsx"
import { copyText, defaultFolded, sortFilesLikeTree } from "./helpers.ts"
import { httpChangesLoader } from "./loader.ts"
import type {
  ChangeFile,
  ChangesLoader,
  ChangesSummary,
  ChangesViewProps,
  ChangesViews,
} from "./types.ts"
import { useChangesCite } from "./use-cite.ts"
import { usePatchCache } from "./use-patch-cache.ts"
import { useChangesSearch } from "./use-search.ts"
import { useViewMeasure } from "./use-view-measure.ts"

registerDiffSelection(diffSelection)

export function ChangesView({
  questId,
  projectId,
  questN,
  citeDisabled,
  view,
  path,
  line,
  onPlace,
  now,
  load,
  initial,
}: ChangesViewProps) {
  const loader = useMemo<ChangesLoader>(() => ({
    views: load?.views ?? httpChangesLoader.views,
    summary: load?.summary ?? httpChangesLoader.summary,
    file: load?.file ?? httpChangesLoader.file,
    text: load?.text ?? httpChangesLoader.text,
    imageUrl: load?.imageUrl ?? httpChangesLoader.imageUrl,
  }), [load?.views, load?.summary, load?.file, load?.text, load?.imageUrl])

  const idPrefix = useId()
  const rootRef = useRef<HTMLDivElement>(null)
  const {
    scrollContainer,
    canSplit,
    isWideTree,
    effectiveStyle,
    prefs,
    updatePrefs,
  } = useViewMeasure(rootRef)

  const useCache = !load?.summary && !load?.file && !load?.views
  const cacheKey = changesViewKey(questId, view)
  const cachedEntry = useMemo(
    () => (useCache && !initial?.summary && !initial?.error ? changesCache.get(cacheKey) : undefined),
    [useCache, cacheKey, initial?.summary, initial?.error],
  )
  const effectiveInitial = useMemo(() => {
    if (initial || !cachedEntry) return initial
    const patches: Record<string, import("./types.ts").ChangeFilePatch[]> = {}
    for (const [p, st] of cachedEntry.patches) {
      if (st.parts.length > 0 && st.mark === cachedEntry.summary?.mark) patches[p] = st.parts
    }
    return {
      views: cachedEntry.views ?? undefined,
      summary: cachedEntry.summary ?? undefined,
      patches,
    }
  }, [initial, cachedEntry])

  // Data state
  const [viewsData, setViewsData] = useState<ChangesViews | null>(() => effectiveInitial?.views ?? null)
  const [summary, setSummary] = useState<ChangesSummary | null>(() => effectiveInitial?.summary ?? null)
  const [loadingSummary, setLoadingSummary] = useState<boolean>(() => !effectiveInitial?.summary && !effectiveInitial?.error)
  const [summaryError, setSummaryError] = useState<string | null>(() => effectiveInitial?.error ?? null)
  const [openEndedNote, setOpenEndedNote] = useState<string | null>(null)
  const [reloadTick, setReloadTick] = useState(0)

  // File UI state
  const [foldedMap, setFoldedMap] = useState<Record<string, boolean>>(() => cachedEntry?.foldedMap ?? {})
  const [requestedLarge, setRequestedLarge] = useState<Set<string>>(() =>
    path ? new Set([path]) : new Set(),
  )
  const [copiedPath, setCopiedPath] = useState<string | null>(null)
  const [treeOpenPhone, setTreeOpenPhone] = useState(false)
  const [targetScrollSeq, setTargetScrollSeq] = useState(0)

  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const summaryRef = useRef<ChangesSummary | null>(summary)
  summaryRef.current = summary
  const summaryKeyRef = useRef<string>(summary ? cacheKey : "")
  const viewsDataRef = useRef<ChangesViews | null>(viewsData)
  viewsDataRef.current = viewsData
  const foldedMapRef = useRef(foldedMap)
  foldedMapRef.current = foldedMap
  const requestedLargeRef = useRef(requestedLarge)
  requestedLargeRef.current = requestedLarge
  const skipInitialLoadRef = useRef(!!effectiveInitial?.summary || !!effectiveInitial?.error)

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    }
  }, [])

  // Load views catalog for questId
  useEffect(() => {
    if (initial?.views && reloadTick === 0) return
    const ac = new AbortController()
    loader.views(questId, ac.signal)
      .then(v => {
        if (!ac.signal.aborted) setViewsData(v)
      })
      .catch(() => {})
    return () => ac.abort()
  }, [questId, loader, reloadTick, initial?.views])

  const matchedTargetFile = useMemo(() => {
    if (!path || !summary) return undefined
    return summary.files.find(f => f.path === path || f.old === path)
  }, [path, summary])

  const missingTargetPath = !!(path && summary && !matchedTargetFile)

  const generatedCount = useMemo(
    () => (summary ? summary.files.filter(f => f.generated).length : 0),
    [summary],
  )

  const visibleFiles = useMemo(() => {
    if (!summary) return [] as ChangeFile[]
    const filtered = !prefs.hideGenerated
      ? summary.files
      : summary.files.filter(f => !f.generated || (matchedTargetFile && f.path === matchedTargetFile.path))
    return sortFilesLikeTree(filtered)
  }, [summary, prefs.hideGenerated, matchedTargetFile])

  const hiddenGeneratedCount = useMemo(
    () => (!summary || !prefs.hideGenerated ? 0 : summary.files.length - visibleFiles.length),
    [summary, prefs.hideGenerated, visibleFiles.length],
  )

  const isFileFolded = useCallback(
    (file: ChangeFile) => {
      const override = foldedMap[file.path]
      return override !== undefined ? override : defaultFolded(file, matchedTargetFile?.path)
    },
    [foldedMap, matchedTargetFile?.path],
  )

  const isOpenView = !!(summary?.open || view.startsWith("open-"))

  const {
    fileStates,
    setFileStates,
    fileStatesRef,
    fileElMapRef,
    fileHeightsRef,
    bindFileEl,
    resetForNewSummary,
    fetchFilePart,
    getWholeLoader,
  } = usePatchCache({
    questId,
    view,
    loader,
    initial: effectiveInitial,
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
  })

  const showGenerated = useCallback(() => {
    updatePrefs({ hideGenerated: false })
  }, [updatePrefs])

  const {
    linePick,
    citedMark,
    citeScrollSeq,
    goneCite,
    setGoneCite,
    partElMapRef,
    canCiteChanges,
    clearCiteState,
    handleLineSelectionEnd,
  } = useChangesCite({
    questId,
    projectId,
    questN,
    citeDisabled,
    view,
    onPlace,
    loader,
    summary,
    summaryRef,
    loadingSummary,
    summaryError,
    fileStatesRef,
    setFileStates,
    fileElMapRef,
    rootRef,
    setFoldedMap,
    setRequestedLarge,
    hideGenerated: prefs.hideGenerated,
    onShowGenerated: showGenerated,
  })

  const search = useChangesSearch({
    view,
    summary,
    visibleFiles,
    fileStates,
    fileElMapRef,
    setFoldedMap,
    setRequestedLarge,
    fetchFilePart,
  })

  // Load summary when questId or view changes
  useEffect(() => {
    if (skipInitialLoadRef.current) {
      skipInitialLoadRef.current = false
      return
    }
    const ac = new AbortController()
    resetForNewSummary()
    setLoadingSummary(true)
    setSummaryError(null)
    setOpenEndedNote(null)
    setFoldedMap({})
    setRequestedLarge(path ? new Set([path]) : new Set())
    search.setHitIndex(-1)
    clearCiteState()

    loader.summary(questId, view, ac.signal)
      .then(data => {
        if (ac.signal.aborted || ("same" in data && data.same)) return
        const nextSummary = data as ChangesSummary
        summaryKeyRef.current = cacheKey
        setSummary(nextSummary)
        setLoadingSummary(false)
        setSummaryError(null)
        if (useCache && view === "quest") seedQuestSummaryFromChanges(questId, nextSummary)
      })
      .catch(err => {
        if (ac.signal.aborted) return
        const msg = err instanceof Error ? err.message : "Could not load these changes."
        summaryKeyRef.current = ""
        setSummary(null)
        setSummaryError(msg)
        setLoadingSummary(false)
      })

    return () => ac.abort()
  }, [questId, view, cacheKey, loader, reloadTick, resetForNewSummary, clearCiteState, search.setHitIndex, useCache])

  // Persist summary and loaded patches to bounded LRU cache across tab switches (Quest -> Changes -> Proof -> Changes).
  useEffect(() => {
    if (!useCache || !summary || summaryKeyRef.current !== cacheKey) return
    changesCache.set(cacheKey, {
      views: viewsDataRef.current,
      summary,
      patches: fileStatesRef.current,
      foldedMap: foldedMapRef.current,
    })
    if (view === "quest") seedQuestSummaryFromChanges(questId, summary)
  }, [useCache, cacheKey, questId, view, summary, viewsData, fileStates, foldedMap, fileStatesRef])

  useEffect(() => {
    if (!useCache) return
    return () => {
      if (summaryRef.current && summaryKeyRef.current === cacheKey) {
        changesCache.set(cacheKey, {
          views: viewsDataRef.current,
          summary: summaryRef.current,
          patches: fileStatesRef.current,
          foldedMap: foldedMapRef.current,
        })
      }
    }
  }, [useCache, cacheKey, fileStatesRef])

  // Ensure target path is unfolded, requested, and scrolled into view
  useEffect(() => {
    if (!matchedTargetFile) return
    const p = matchedTargetFile.path
    setFoldedMap(prev => (prev[p] === false ? prev : { ...prev, [p]: false }))
    if (matchedTargetFile.large) {
      setRequestedLarge(prev => {
        if (prev.has(p)) return prev
        const next = new Set(prev)
        next.add(p)
        return next
      })
    }
    if (line && line > 0) setTargetScrollSeq(s => s + 1)
    const raf = requestAnimationFrame(() => {
      const el = fileElMapRef.current.get(p)
      if (el) {
        el.scrollIntoView({ block: "start", behavior: reducedMotion() ? "auto" : "smooth" })
      }
    })
    return () => cancelAnimationFrame(raf)
  }, [matchedTargetFile?.path, line, summary?.mark, fileElMapRef])

  // Actions
  const toggleFile = useCallback((file: ChangeFile) => {
    const nextFolded = !isFileFolded(file)
    setFoldedMap(prev => ({ ...prev, [file.path]: nextFolded }))
    if (!nextFolded && file.large) {
      setRequestedLarge(prev => {
        if (prev.has(file.path)) return prev
        const next = new Set(prev)
        next.add(file.path)
        return next
      })
    }
    if (!nextFolded && file.kind === "text") void fetchFilePart(file)
  }, [isFileFolded, fetchFilePart])

  const openAndScrollFile = useCallback((file: ChangeFile) => {
    onPlace(view, file.path)
    setFoldedMap(prev => ({ ...prev, [file.path]: false }))
    if (file.large) {
      setRequestedLarge(prev => {
        if (prev.has(file.path)) return prev
        const next = new Set(prev)
        next.add(file.path)
        return next
      })
    }
    if (file.kind === "text") void fetchFilePart(file)
    if (!isWideTree) setTreeOpenPhone(false)
    requestAnimationFrame(() => {
      const el = fileElMapRef.current.get(file.path)
      if (el) el.scrollIntoView({ block: "start", behavior: reducedMotion() ? "auto" : "smooth" })
    })
  }, [onPlace, view, fetchFilePart, isWideTree, fileElMapRef])

  const requestLargeFile = useCallback((file: ChangeFile) => {
    setRequestedLarge(prev => {
      const next = new Set(prev)
      next.add(file.path)
      return next
    })
    void fetchFilePart(file, undefined, true)
  }, [fetchFilePart])

  const foldAll = useCallback((shut: boolean) => {
    if (!summary) return
    const next: Record<string, boolean> = {}
    for (const f of summary.files) next[f.path] = shut
    setFoldedMap(next)
  }, [summary])

  const handleCopyPath = useCallback((filePath: string) => {
    void copyText(filePath).then(ok => {
      if (!ok) return
      setCopiedPath(filePath)
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
      copyTimerRef.current = setTimeout(() => setCopiedPath(null), 1500)
    })
  }, [])

  const handleFetchPart = useCallback((file: ChangeFile, partCursor?: string, force?: boolean) => {
    void fetchFilePart(file, partCursor, force)
  }, [fetchFilePart])

  // View picker options
  const questView = useMemo(() => (viewsData?.views ?? []).find(v => v.id === "quest"), [viewsData])
  const repoViews = useMemo(() => (viewsData?.views ?? []).filter(v => v.id.startsWith("repo-")), [viewsData])
  const openViews = useMemo(() => (viewsData?.views ?? []).filter(v => v.id.startsWith("open-")), [viewsData])
  const taskViews = useMemo(() => (viewsData?.views ?? []).filter(v => v.id.startsWith("task-")), [viewsData])
  const commitViews = viewsData?.commits ?? []
  const activeCommit = useMemo(() => {
    if (!view.startsWith("commit-")) return undefined
    const sha = view.slice(7)
    return commitViews.find(c => c.sha === sha || c.sha.startsWith(sha))
  }, [view, commitViews])
  const activeShortSha = view.startsWith("commit-") ? (activeCommit?.sha ?? view.slice(7)).slice(0, 7) : undefined
  const viewKnownInPicker = useMemo(
    () =>
      view === "quest"
      || repoViews.some(v => v.id === view)
      || openViews.some(v => v.id === view)
      || taskViews.some(v => v.id === view)
      || (view.startsWith("commit-") && !!activeCommit),
    [view, repoViews, openViews, taskViews, activeCommit],
  )

  return (
    <div ref={rootRef} className="chg" data-wide={isWideTree || undefined}>
      <style>{changesCss}</style>
      <span className="sr-only" aria-live="polite">
        {copiedPath ? `Copied ${copiedPath}` : ""}
      </span>

      <ChangesHeader
        pickerId={`${idPrefix}-view`}
        wordFindId={`${idPrefix}-word-find`}
        view={view}
        onPlace={onPlace}
        questViewLabel={questView?.title}
        repoViews={repoViews}
        openViews={openViews}
        taskViews={taskViews}
        commitViews={commitViews}
        activeCommit={activeCommit}
        activeShortSha={activeShortSha}
        viewKnownInPicker={viewKnownInPicker}
        isOpenView={isOpenView}
        summary={summary}
        summaryError={summaryError}
        openEndedNote={openEndedNote}
        refNow={now ?? Date.now()}
        effectiveStyle={effectiveStyle}
        canSplit={canSplit}
        prefs={prefs}
        onUpdatePrefs={updatePrefs}
        generatedCount={generatedCount}
        visibleFilesCount={visibleFiles.length}
        onFoldAll={foldAll}
        wordQuery={search.wordQuery}
        onWordQueryChange={search.setWordQuery}
        isSearching={search.isSearching}
        searchHits={search.searchHits}
        hitIndex={search.hitIndex}
        onJumpToHit={search.jumpToHit}
        unloadedSearchFiles={search.unloadedSearchFiles}
        partialLoadedCount={search.partialLoadedCount}
        loadingRemaining={search.loadingRemaining}
        onLoadUnloadedForSearch={() => { void search.loadUnloadedForSearch() }}
      />

      {summary?.note && summary.files.length > 0 && (
        <div className="chg-note" role="note">{summary.note}</div>
      )}

      {summary?.more && (
        <div className="chg-note" role="status">
          Too many files to show at once: showing the first {summary.files.length.toLocaleString()} of {summary.total.toLocaleString()} changed files.
        </div>
      )}

      {missingTargetPath && (
        <div className="chg-notice" role="status">
          <span>The file <code>{path}</code> is not in these changes.</span>
          <Button kind="quiet" feelKind={false} type="button" className="quiet" onClick={() => onPlace(view)}>Clear</Button>
        </div>
      )}

      {hiddenGeneratedCount > 0 && (
        <div className="chg-note" role="status">
          <span>
            {hiddenGeneratedCount} generated {hiddenGeneratedCount === 1 ? "file is" : "files are"} hidden.
          </span>
          <Button kind="quiet" feelKind={false} type="button" className="quiet" onClick={showGenerated}>
            Show generated
          </Button>
        </div>
      )}

      {goneCite && (
        <CiteGoneBanner cite={goneCite} onClose={() => setGoneCite(undefined)} />
      )}

      {loadingSummary && !summary && (
        <div className="chg-state-box" role="status">
          <p>Loading changes…</p>
        </div>
      )}

      {summaryError && !summary && (
        <div className="chg-state-box chg-state-err" role="alert">
          <p>{summaryError}</p>
          <Button feelKind={false} type="button" onClick={() => setReloadTick(n => n + 1)}>Try again</Button>
        </div>
      )}

      {!loadingSummary && !summaryError && summary && summary.files.length === 0 && (
        <div className="chg-state-box">
          <p>Nothing was changed.</p>
          {summary.note && summary.note !== "No changes yet." && (
            <p className="dim">{summary.note}</p>
          )}
        </div>
      )}

      {summary && summary.files.length > 0 && (
        <ChangesBody
          questId={questId}
          projectId={projectId}
          questN={questN}
          summary={summary}
          loaderImageUrl={loader.imageUrl}
          visibleFiles={visibleFiles}
          isWideTree={isWideTree}
          treeOpenPhone={treeOpenPhone}
          onToggleTreePhone={() => setTreeOpenPhone(o => !o)}
          fileFindId={`${idPrefix}-file-find`}
          fileFilter={search.fileFilter}
          onFileFilterChange={search.setFileFilter}
          isFiltering={search.isFiltering}
          filteredTreeFiles={search.filteredTreeFiles}
          treeRows={search.treeRows}
          matchedTargetFile={matchedTargetFile}
          onOpenFile={openAndScrollFile}
          onShowGenerated={showGenerated}
          fileStates={fileStates}
          fileHeightsRef={fileHeightsRef}
          requestedLarge={requestedLarge}
          copiedPath={copiedPath}
          effectiveStyle={effectiveStyle}
          wrap={prefs.wrap}
          canCiteChanges={canCiteChanges}
          linePick={linePick}
          citedMark={citedMark}
          citeScrollSeq={citeScrollSeq}
          activeHit={search.activeHit}
          searchScrollSeq={search.searchScrollSeq}
          targetLine={line}
          targetScrollSeq={targetScrollSeq}
          scrollContainer={scrollContainer}
          partElMapRef={partElMapRef}
          isFileFolded={isFileFolded}
          bindFileEl={bindFileEl}
          onToggleFile={toggleFile}
          onCopyPath={handleCopyPath}
          onRequestLarge={requestLargeFile}
          onFetchPart={handleFetchPart}
          getWholeLoader={getWholeLoader}
          onLineSelectionEnd={handleLineSelectionEnd}
        />
      )}
    </div>
  )
}
