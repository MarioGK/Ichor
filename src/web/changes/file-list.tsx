/**
 * Main body layout for ChangesView: phone drawer / wide sidebar file tree plus the list of FileCards.
 */
import { useCallback, useLayoutEffect, useRef, type MutableRefObject } from "react"
import { ChangeCount, type LoadDiffFiles, type SelectedLineRange } from "../diff-lazy.tsx"
import { cancelControlMotion, controlMotion } from "../effects/control-motion.ts"
import { Button } from "../game/kit.tsx"
import { FileCard } from "./file-card.tsx"
import { SmallIcon } from "./parts.tsx"
import { FileTree } from "./tree.tsx"
import type {
  ChangeFile,
  ChangesLoader,
  ChangesSummary,
  FilePatchState,
  LineMark,
  SearchHit,
  TreeRow,
} from "./types.ts"

export type ChangesBodyProps = {
  questId: string
  projectId?: string
  questN?: number
  summary: ChangesSummary
  loaderImageUrl?: ChangesLoader["imageUrl"]
  visibleFiles: readonly ChangeFile[]
  isWideTree: boolean
  treeOpenPhone: boolean
  onToggleTreePhone: () => void
  fileFindId: string
  fileFilter: string
  onFileFilterChange: (value: string) => void
  isFiltering: boolean
  filteredTreeFiles: readonly ChangeFile[]
  treeRows: readonly TreeRow[]
  matchedTargetFile?: ChangeFile
  onOpenFile: (file: ChangeFile) => void
  onShowGenerated: () => void
  fileStates: ReadonlyMap<string, FilePatchState>
  fileHeightsRef: MutableRefObject<Map<string, number>>
  requestedLarge: ReadonlySet<string>
  copiedPath: string | null
  effectiveStyle: "unified" | "split"
  wrap: boolean
  canCiteChanges: boolean
  linePick: LineMark | null
  citedMark: LineMark | null
  citeScrollSeq: number
  activeHit?: SearchHit
  searchScrollSeq: number
  targetLine?: number
  targetScrollSeq: number
  scrollContainer: HTMLElement | null
  partElMapRef: MutableRefObject<Map<string, HTMLDivElement>>
  isFileFolded: (file: ChangeFile) => boolean
  bindFileEl: (filePath: string, el: HTMLElement | null) => void
  onToggleFile: (file: ChangeFile) => void
  onCopyPath: (filePath: string) => void
  onRequestLarge: (file: ChangeFile) => void
  onFetchPart: (file: ChangeFile, partCursor?: string, force?: boolean) => void
  getWholeLoader: (filePath: string, mark: string) => LoadDiffFiles
  onLineSelectionEnd: (
    file: ChangeFile,
    partIndex: number,
    patch: string,
    range: SelectedLineRange | null,
  ) => void
}

export function ChangesBody({
  questId,
  projectId,
  questN,
  summary,
  loaderImageUrl,
  visibleFiles,
  isWideTree,
  treeOpenPhone,
  onToggleTreePhone,
  fileFindId,
  fileFilter,
  onFileFilterChange,
  isFiltering,
  filteredTreeFiles,
  treeRows,
  matchedTargetFile,
  onOpenFile,
  onShowGenerated,
  fileStates,
  fileHeightsRef,
  requestedLarge,
  copiedPath,
  effectiveStyle,
  wrap,
  canCiteChanges,
  linePick,
  citedMark,
  citeScrollSeq,
  activeHit,
  searchScrollSeq,
  targetLine,
  targetScrollSeq,
  scrollContainer,
  partElMapRef,
  isFileFolded,
  bindFileEl,
  onToggleFile,
  onCopyPath,
  onRequestLarge,
  onFetchPart,
  getWholeLoader,
  onLineSelectionEnd,
}: ChangesBodyProps) {
  const drawerRef = useRef<HTMLDivElement>(null)
  const drawerExitedRef = useRef(false)
  const captureDrawerExit = useCallback(() => {
    const el = drawerRef.current
    if (!el || !el.isConnected || drawerExitedRef.current) return
    drawerExitedRef.current = true
    controlMotion(el, "exit", "drawer")
  }, [])

  useLayoutEffect(() => {
    if (isWideTree || !treeOpenPhone) return
    const el = drawerRef.current
    if (!el) return
    drawerExitedRef.current = false
    cancelControlMotion(el)
    const stop = controlMotion(el, "enter", "drawer")
    return () => {
      captureDrawerExit()
      stop()
    }
  }, [isWideTree, treeOpenPhone, captureDrawerExit])

  const handleOpenFile = useCallback((file: ChangeFile) => {
    if (!isWideTree && treeOpenPhone) captureDrawerExit()
    onOpenFile(file)
  }, [isWideTree, treeOpenPhone, captureDrawerExit, onOpenFile])

  const treeNode = (
    <FileTree
      fileFindId={fileFindId}
      fileFilter={fileFilter}
      onFileFilterChange={onFileFilterChange}
      isFiltering={isFiltering}
      filteredTreeFiles={filteredTreeFiles}
      visibleCount={visibleFiles.length}
      treeRows={treeRows}
      activePath={matchedTargetFile?.path}
      onOpenFile={handleOpenFile}
    />
  )

  return (
    <div className="chg-body">
      {!isWideTree && (
        <section className="chg-tree-phone">
          <button
            type="button"
            className="chg-tree-toggle"
            aria-expanded={treeOpenPhone}
            onClick={() => {
              if (treeOpenPhone) captureDrawerExit()
              onToggleTreePhone()
            }}
          >
            <SmallIcon kind="chev" />
            <span>Files ({visibleFiles.length})</span>
            <ChangeCount added={summary.added} removed={summary.removed} />
          </button>
          {treeOpenPhone && (
            <div ref={drawerRef} className="chg-tree-drawer">
              {treeNode}
            </div>
          )}
        </section>
      )}

      {isWideTree && (
        <aside className="chg-tree-side" aria-label="Files in these changes">
          <div className="chg-tree-side-head">
            <h2>Files ({visibleFiles.length})</h2>
          </div>
          {treeNode}
        </aside>
      )}

      <div className="chg-files">
        {visibleFiles.length === 0 ? (
          <div className="chg-state-box">
            <p>All changed files are generated and currently hidden.</p>
            <Button feelKind={false} type="button" onClick={onShowGenerated}>
              Show generated files
            </Button>
          </div>
        ) : (
          visibleFiles.map(file => {
            const patchState = fileStates.get(file.path)
            const isTarget = matchedTargetFile?.path === file.path
            const needsLargeClick =
              file.kind === "text" &&
              !!file.large &&
              !requestedLarge.has(file.path) &&
              !isTarget &&
              !(patchState?.parts.length)

            return (
              <FileCard
                key={file.path}
                file={file}
                questId={questId}
                projectId={projectId}
                questN={questN}
                summary={summary}
                loaderImageUrl={loaderImageUrl}
                folded={isFileFolded(file)}
                isTarget={isTarget}
                isCopied={copiedPath === file.path}
                needsLargeClick={needsLargeClick}
                patchState={patchState}
                savedHeight={fileHeightsRef.current.get(file.path)}
                effectiveStyle={effectiveStyle}
                wrap={wrap}
                canCiteChanges={canCiteChanges}
                linePick={linePick}
                citedMark={citedMark}
                citeScrollSeq={citeScrollSeq}
                activeHit={activeHit}
                searchScrollSeq={searchScrollSeq}
                targetLine={targetLine}
                targetScrollSeq={targetScrollSeq}
                scrollContainer={scrollContainer}
                partElMapRef={partElMapRef}
                bindFileEl={bindFileEl}
                onToggleFile={onToggleFile}
                onCopyPath={onCopyPath}
                onRequestLarge={onRequestLarge}
                onFetchPart={onFetchPart}
                getWholeLoader={getWholeLoader}
                onLineSelectionEnd={onLineSelectionEnd}
              />
            )
          })
        )}
      </div>
    </div>
  )
}
