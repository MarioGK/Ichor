/**
 * Line-number selection and cite jump-back handling for changed lines in ChangesView.
 */
import { useCallback, useEffect, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from "react"
import { formatChangeWhere } from "../../cite.ts"
import {
  clearLineCiteSelection,
  passageStillInText,
  registerCiteHandler,
  setLineCiteSelection,
  type CiteOpenRequest,
  type CiteTarget,
  type DraftCiteChange,
} from "../cite.tsx"
import type { SelectedLineRange } from "../diff-lazy.tsx"
import { reducedMotion } from "../effects/prefs.ts"
import {
  extractPatchLines,
  measureDiffLinesRect,
  patchContainsLine,
} from "./helpers.ts"
import type {
  ChangeFile,
  ChangeFilePatch,
  ChangesLoader,
  ChangesSummary,
  FilePatchState,
  LineMark,
} from "./types.ts"

type UseChangesCiteArgs = {
  questId: string
  projectId?: string
  questN?: number
  citeDisabled?: boolean
  view: string
  onPlace: (view: string, path?: string) => void
  loader: ChangesLoader
  summary: ChangesSummary | null
  summaryRef: MutableRefObject<ChangesSummary | null>
  loadingSummary: boolean
  summaryError: string | null
  fileStatesRef: MutableRefObject<Map<string, FilePatchState>>
  setFileStates: Dispatch<SetStateAction<Map<string, FilePatchState>>>
  fileElMapRef: MutableRefObject<Map<string, HTMLElement>>
  rootRef: MutableRefObject<HTMLDivElement | null>
  setFoldedMap: Dispatch<SetStateAction<Record<string, boolean>>>
  setRequestedLarge: Dispatch<SetStateAction<Set<string>>>
  hideGenerated: boolean
  onShowGenerated: () => void
}

export function useChangesCite({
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
  hideGenerated,
  onShowGenerated,
}: UseChangesCiteArgs) {
  const [linePick, setLinePick] = useState<LineMark | null>(null)
  const linePickRef = useRef<LineMark | null>(null)
  linePickRef.current = linePick
  const [citedMark, setCitedMark] = useState<LineMark | null>(null)
  const [citeScrollSeq, setCiteScrollSeq] = useState(0)
  const [goneCite, setGoneCite] = useState<CiteTarget | undefined>()
  const [pendingCiteJump, setPendingCiteJump] = useState<{ seq: number; req: CiteOpenRequest } | undefined>()
  const partElMapRef = useRef(new Map<string, HTMLDivElement>())
  const canCiteChanges = Boolean(projectId) && !citeDisabled

  const clearCiteState = useCallback(() => {
    setLinePick(null)
    setCitedMark(null)
    clearLineCiteSelection({ notify: false })
  }, [])

  // Clear published line-number selection on unmount.
  useEffect(() => () => { clearLineCiteSelection({ notify: false }) }, [])

  // Line-number selection handler (mouse click/drag/Shift-click, phone tap + 2nd tap range, keyboard Enter/Shift+Arrow).
  const handleLineSelectionEnd = useCallback((
    file: ChangeFile,
    partIndex: number,
    patch: string,
    range: SelectedLineRange | null,
  ) => {
    const curSummary = summaryRef.current
    if (!projectId || citeDisabled || !curSummary) return
    if (!range) {
      setLinePick(null)
      clearLineCiteSelection({ notify: false })
      return
    }
    let side: "additions" | "deletions" = range.side === "deletions" ? "deletions" : "additions"
    let rStart = Math.min(range.start, range.end)
    let rEnd = Math.max(range.start, range.end)
    const prev = linePickRef.current
    if (
      rStart === rEnd &&
      prev &&
      prev.path === file.path &&
      prev.partIndex === partIndex &&
      prev.start === prev.end &&
      prev.side === side
    ) {
      if (prev.start === rStart) {
        setLinePick(null)
        clearLineCiteSelection({ notify: false })
        return
      }
      const clicked = rStart
      rStart = Math.min(prev.start, clicked)
      rEnd = Math.max(prev.start, clicked)
    }

    let extracted = extractPatchLines(patch, rStart, rEnd, side)
    if (!extracted.text) {
      const altSide: "additions" | "deletions" = side === "deletions" ? "additions" : "deletions"
      const alt = extractPatchLines(patch, rStart, rEnd, altSide)
      if (alt.text) {
        side = altSide
        extracted = alt
      }
    }
    if (!extracted.text) return

    const nextPick: LineMark = { path: file.path, partIndex, start: rStart, end: rEnd, side }
    setLinePick(nextPick)

    const change: DraftCiteChange = {
      view: curSummary.view,
      path: file.path,
      line: rStart,
      ...(rEnd > rStart ? { to: rEnd } : {}),
      side: side === "deletions" ? "old" : "new",
    }
    const where = formatChangeWhere(change, questN !== undefined ? { n: questN } : undefined)
    const partKey = `${file.path}::${partIndex}`
    const partEl = partElMapRef.current.get(partKey)
    if (!partEl) return
    const measured = measureDiffLinesRect(partEl, rStart, rEnd, side)
    if (!measured) return

    setLineCiteSelection({
      source: { quest: questId, project: projectId, from: "quest", change, where },
      chat: projectId,
      text: extracted.text,
      rect: measured.rect,
      endRect: measured.endRect,
      clientRects: measured.clientRects,
      sourceEl: partEl,
      onClear: () => setLinePick(null),
      measureRects: () => measureDiffLinesRect(partElMapRef.current.get(partKey), rStart, rEnd, side),
    })
  }, [projectId, citeDisabled, questId, questN, summaryRef])

  // Register `openCite` jump-back handler for changed lines of this quest.
  const viewRef = useRef(view)
  viewRef.current = view
  const onPlaceRef = useRef(onPlace)
  onPlaceRef.current = onPlace
  useEffect(() => {
    return registerCiteHandler(req => {
      const ch = req.cite.change
      if (req.cite.quest !== questId || !ch) return false
      setGoneCite(undefined)
      setLinePick(null)
      setCitedMark(null)
      clearLineCiteSelection({ notify: false })
      setPendingCiteJump({ seq: req.seq, req })
      if (ch.view && ch.view !== viewRef.current) {
        onPlaceRef.current(ch.view, ch.path)
      }
      return true
    })
  }, [questId])

  // Fulfill an active cite jump: open file, load parts up to the line, verify passage, mark & scroll or show gone notice.
  useEffect(() => {
    if (!pendingCiteJump) return
    const { req } = pendingCiteJump
    const ch = req.cite.change
    if (!ch || !ch.path || !ch.line) {
      setGoneCite(req.cite)
      req.resolve("reached")
      setPendingCiteJump(undefined)
      return
    }
    const wantedView = ch.view || "quest"
    if (wantedView !== view && !summaryError) return
    if (loadingSummary || (!summaryError && (!summary || summary.view !== wantedView))) return

    let cancelled = false
    ;(async () => {
      if (summaryError || !summary) {
        if (!cancelled) {
          setGoneCite(req.cite)
          req.resolve("reached")
          setPendingCiteJump(undefined)
        }
        return
      }

      const targetFile = summary.files.find(f => f.path === ch.path || f.old === ch.path)
      if (!targetFile || targetFile.kind !== "text") {
        if (!cancelled) {
          setGoneCite(req.cite)
          req.resolve("reached")
          setPendingCiteJump(undefined)
        }
        return
      }

      if (targetFile.generated && hideGenerated) {
        onShowGenerated()
      }
      setFoldedMap(prev => (prev[targetFile.path] === false ? prev : { ...prev, [targetFile.path]: false }))
      if (targetFile.large) {
        setRequestedLarge(prev => {
          if (prev.has(targetFile.path)) return prev
          const next = new Set(prev)
          next.add(targetFile.path)
          return next
        })
      }

      const wantedSide: "additions" | "deletions" = ch.side === "old" ? "deletions" : "additions"
      const wantedStart = ch.line!
      const wantedEnd = ch.to && ch.to >= wantedStart ? ch.to : wantedStart

      const existing = fileStatesRef.current.get(targetFile.path)
      let parts: ChangeFilePatch[] =
        existing && existing.mark === summary.mark && existing.parts.length > 0
          ? [...existing.parts]
          : []

      const commitParts = (nextParts: ChangeFilePatch[]) => {
        const bytes = nextParts.reduce((sum, p) => sum + p.patch.length * 2, 0)
        setFileStates(prev => {
          const map = new Map(prev)
          map.set(targetFile.path, {
            mark: summary.mark,
            parts: nextParts,
            loading: false,
            loadingMore: false,
            touchedAt: Date.now(),
            bytes,
          })
          return map
        })
      }

      if (parts.length === 0) {
        try {
          const firstPart = await loader.file(questId, summary.view, summary.mark, targetFile.path)
          if (cancelled) return
          parts = [firstPart]
          commitParts(parts)
        } catch {
          if (cancelled) return
        }
      }

      let foundPartIdx = -1
      let extraLoads = 0
      while (!cancelled && parts.length > 0) {
        for (let i = 0; i < parts.length; i++) {
          if (patchContainsLine(parts[i]!.patch, wantedStart, wantedSide)) {
            foundPartIdx = i
            break
          }
        }
        if (foundPartIdx >= 0) break
        const last = parts[parts.length - 1]
        if (!last?.next || extraLoads >= 10) break
        extraLoads++
        try {
          const nextPart = await loader.file(questId, summary.view, summary.mark, targetFile.path, last.next)
          if (cancelled) return
          parts = [...parts, nextPart]
          commitParts(parts)
        } catch {
          break
        }
      }

      if (cancelled) return

      const part = foundPartIdx >= 0 ? parts[foundPartIdx] : undefined
      let stillMatches = false
      if (part) {
        const extracted = extractPatchLines(part.patch, wantedStart, wantedEnd, wantedSide)
        if (extracted.rawLines.length > 0) {
          const rawJoined = extracted.rawLines.join("\n")
          const codeJoined = extracted.rawLines.map(l => l.slice(1)).join("\n")
          stillMatches = passageStillInText(req.cite.text, rawJoined) || passageStillInText(req.cite.text, codeJoined)
        }
      }

      if (stillMatches && foundPartIdx >= 0) {
        setCitedMark({ path: targetFile.path, partIndex: foundPartIdx, start: wantedStart, end: wantedEnd, side: wantedSide })
        setCiteScrollSeq(s => s + 1)
        requestAnimationFrame(() => {
          const el = fileElMapRef.current.get(targetFile.path)
          if (el) {
            const rect = el.getBoundingClientRect()
            if (rect.bottom < 0 || rect.top > window.innerHeight) {
              el.scrollIntoView({ block: "nearest", behavior: reducedMotion() ? "auto" : "smooth" })
            }
          }
        })
      } else {
        setGoneCite(req.cite)
        requestAnimationFrame(() => {
          const el = rootRef.current
          if (el) el.scrollIntoView({ block: "start", behavior: reducedMotion() ? "auto" : "smooth" })
        })
      }

      req.resolve("reached")
      setPendingCiteJump(undefined)
    })()

    return () => { cancelled = true }
  }, [
    pendingCiteJump,
    loadingSummary,
    summary,
    summaryError,
    view,
    questId,
    loader,
    hideGenerated,
    onShowGenerated,
    fileStatesRef,
    setFileStates,
    fileElMapRef,
    rootRef,
    setFoldedMap,
    setRequestedLarge,
  ])

  return {
    linePick,
    citedMark,
    citeScrollSeq,
    goneCite,
    setGoneCite,
    partElMapRef,
    canCiteChanges,
    clearCiteState,
    handleLineSelectionEnd,
  }
}
