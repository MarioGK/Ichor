/**
 * Single changed-file card with header, fold controls, image/binary/hidden/large placeholders,
 * and lazy @pierre/diffs parts.
 */
import type { MutableRefObject } from "react"
import { Button } from "../game/kit.tsx"
import {
  ChangeCount,
  DiffFile,
  type LoadDiffFiles,
  type SelectedLineRange,
} from "../diff-lazy.tsx"
import {
  foldedReason,
  formatBytes,
  patchContainsLine,
  patchHasHunks,
  stateInfo,
} from "./helpers.ts"
import { defaultImageUrl } from "./loader.ts"
import { ImageDiff, SmallIcon } from "./parts.tsx"
import type {
  ChangeFile,
  ChangesLoader,
  ChangesSummary,
  FilePatchState,
  LineMark,
  SearchHit,
} from "./types.ts"

export type FileCardProps = {
  file: ChangeFile
  questId: string
  projectId?: string
  questN?: number
  summary: ChangesSummary
  loaderImageUrl?: ChangesLoader["imageUrl"]
  folded: boolean
  isTarget: boolean
  isCopied: boolean
  needsLargeClick: boolean
  patchState?: FilePatchState
  savedHeight?: number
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

export function FileCard({
  file,
  questId,
  projectId,
  questN,
  summary,
  loaderImageUrl,
  folded,
  isTarget,
  isCopied,
  needsLargeClick,
  patchState,
  savedHeight,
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
  bindFileEl,
  onToggleFile,
  onCopyPath,
  onRequestLarge,
  onFetchPart,
  getWholeLoader,
  onLineSelectionEnd,
}: FileCardProps) {
  const st = stateInfo(file.state)
  const whyFolded = foldedReason(file)
  const lastPart = patchState?.parts[patchState.parts.length - 1]
  const imgUrl = loaderImageUrl ?? defaultImageUrl
  const oldImgUrl =
    file.kind === "image" && file.state !== "added"
      ? imgUrl(questId, summary.view, summary.mark, file.path, "old")
      : undefined
  const newImgUrl =
    file.kind === "image" && file.state !== "deleted"
      ? imgUrl(questId, summary.view, summary.mark, file.path, "new")
      : undefined

  return (
    <article
      ref={el => bindFileEl(file.path, el)}
      className="chg-file"
      data-file-card={file.path}
      data-kind={file.kind}
      data-state={file.state}
      data-folded={folded || undefined}
      data-target={isTarget || undefined}
    >
      <header className="chg-file-head">
        <button
          type="button"
          className="chg-file-toggle"
          aria-expanded={!folded}
          onClick={() => onToggleFile(file)}
        >
          <SmallIcon kind="chev" />
          <span className="chg-state" data-state={file.state}>
            <span className="chg-state-letter" aria-hidden="true">{st.letter}</span>
            <span className="chg-state-word">{st.word}</span>
          </span>
          <span className="chg-file-path">
            {file.state === "renamed" && file.old ? (
              <>
                <span className="chg-file-old">{file.old}</span>
                <span className="chg-file-arrow" aria-hidden="true"> → </span>
                <span>{file.path}</span>
              </>
            ) : (
              file.path
            )}
          </span>
        </button>

        <div className="chg-file-meta">
          {file.generated && <span className="chg-tag">Generated</span>}
          {file.large && <span className="chg-tag">Large</span>}
          {file.kind === "hidden" && <span className="chg-tag chg-tag-warn">Key</span>}
          {file.kind === "image" && <span className="chg-tag">Image</span>}
          {file.kind === "binary" && <span className="chg-tag">Binary</span>}
          {file.kind === "submodule" && <span className="chg-tag">Submodule</span>}
          <ChangeCount added={file.added} removed={file.removed} />
          <Button
            feelKind={false}
            type="button"
            className="quiet chg-copy"
            aria-label={`Copy path ${file.path}`}
            onClick={() => onCopyPath(file.path)}
          >
            <SmallIcon kind={isCopied ? "check" : "copy"} />
            <span>{isCopied ? "Copied" : "Copy path"}</span>
          </Button>
        </div>
      </header>

      {folded ? (
        whyFolded && (
          <div className="chg-folded-bar">
            <span className="dim">{whyFolded} — folded to keep this page fast.</span>
            <Button kind="quiet" feelKind={false} type="button" className="quiet" onClick={() => onToggleFile(file)}>
              {file.large ? "Load and show" : "Show file"}
            </Button>
          </div>
        )
      ) : (
        <div className="chg-file-body">
          {file.kind === "hidden" ? (
            <div className="chg-msg chg-msg-hidden" role="note">
              This file holds a key, so it is not shown.
            </div>
          ) : file.kind === "binary" ? (
            <div className="chg-msg">
              Binary file{file.size !== undefined ? ` (${formatBytes(file.size)})` : ""} — cannot be shown as text.
            </div>
          ) : file.kind === "submodule" ? (
            <div className="chg-msg">Submodule change — cannot be shown here.</div>
          ) : file.kind === "image" ? (
            <ImageDiff file={file} oldUrl={oldImgUrl} newUrl={newImgUrl} />
          ) : needsLargeClick ? (
            <div className="chg-msg chg-msg-action">
              <span>
                Large file ({(file.added + file.removed).toLocaleString()} changed lines).
              </span>
              <Button feelKind={false} type="button" onClick={() => onRequestLarge(file)}>
                Load changes
              </Button>
            </div>
          ) : patchState?.loading && patchState.parts.length === 0 ? (
            <div className="chg-msg dim" role="status">Loading file…</div>
          ) : patchState?.error && patchState.parts.length === 0 ? (
            <div className="chg-msg chg-msg-action chg-msg-err" role="alert">
              <span>{patchState.error}</span>
              <Button feelKind={false} type="button" onClick={() => onFetchPart(file, undefined, true)}>
                Try again
              </Button>
            </div>
          ) : patchState && patchState.parts.length > 0 ? (
            <div className="chg-parts">
              {patchState.parts.map((part, idx) => {
                const hasHunks = patchHasHunks(part.patch)
                if (!hasHunks) {
                  const msg =
                    file.state === "mode"
                      ? "File permissions changed."
                      : file.state === "renamed"
                        ? "Renamed without text changes."
                        : "No text lines changed."
                  return (
                    <div key={idx} className="chg-msg dim">
                      {msg}
                    </div>
                  )
                }

                let marked: SelectedLineRange | number | null | undefined
                let scrollSeq = 0
                let isCiteLit = false
                if (linePick && linePick.path === file.path && linePick.partIndex === idx) {
                  marked = { start: linePick.start, end: linePick.end, side: linePick.side }
                } else if (citedMark && citedMark.path === file.path && citedMark.partIndex === idx) {
                  marked = { start: citedMark.start, end: citedMark.end, side: citedMark.side }
                  scrollSeq = citeScrollSeq
                  isCiteLit = true
                } else if (activeHit && activeHit.path === file.path && activeHit.partIndex === idx) {
                  marked = { start: activeHit.line, end: activeHit.line, side: activeHit.side }
                  scrollSeq = searchScrollSeq
                } else if (
                  isTarget &&
                  targetLine &&
                  targetLine > 0 &&
                  (idx === 0 || patchContainsLine(part.patch, targetLine, "additions"))
                ) {
                  if (patchContainsLine(part.patch, targetLine, "additions")) {
                    marked = { start: targetLine, end: targetLine, side: "additions" }
                    scrollSeq = targetScrollSeq
                  } else if (patchContainsLine(part.patch, targetLine, "deletions")) {
                    marked = { start: targetLine, end: targetLine, side: "deletions" }
                    scrollSeq = targetScrollSeq
                  }
                }

                const partKey = `${file.path}::${idx}`
                const citeDiffMeta = canCiteChanges
                  ? JSON.stringify({
                      quest: questId,
                      project: projectId,
                      ...(questN !== undefined ? { questN } : {}),
                      view: summary.view,
                      path: file.path,
                    })
                  : undefined

                return (
                  <div
                    key={`${patchState.mark}:${idx}`}
                    ref={el => {
                      if (el) partElMapRef.current.set(partKey, el)
                      else partElMapRef.current.delete(partKey)
                    }}
                    className="chg-part"
                    data-cite-diff={citeDiffMeta}
                    data-cite-lit={isCiteLit ? "true" : undefined}
                  >
                    <DiffFile
                      patch={part.patch}
                      name={file.path}
                      style={effectiveStyle}
                      wrap={wrap}
                      header={false}
                      loadFiles={part.whole ? getWholeLoader(file.path, patchState.mark) : undefined}
                      markedLine={marked ?? null}
                      scrollToMarked={scrollSeq}
                      enableLineSelection={canCiteChanges}
                      onLineSelectionEnd={canCiteChanges ? (range => onLineSelectionEnd(file, idx, part.patch, range)) : undefined}
                      scrollContainer={scrollContainer}
                      className="chg-diff-body"
                    />
                  </div>
                )
              })}
              {lastPart?.next && (
                <div className="chg-more-bar">
                  {patchState.moreError && (
                    <span className="chg-err-inline" role="alert">{patchState.moreError}</span>
                  )}
                  <Button
                    feelKind={false}
                    type="button"
                    disabled={patchState.loadingMore}
                    onClick={() => onFetchPart(file, lastPart.next, true)}
                  >
                    {patchState.loadingMore ? "Loading more…" : "Load more of this file"}
                  </Button>
                </div>
              )}
            </div>
          ) : (
            <div
              className="chg-msg chg-msg-action dim"
              style={savedHeight ? { minHeight: Math.min(savedHeight, 600) } : undefined}
            >
              <span>Waiting to load this file.</span>
              <Button
                kind="quiet"
                feelKind={false}
                type="button"
                className="quiet"
                onClick={() => onFetchPart(file, undefined, true)}
              >
                Load now
              </Button>
            </div>
          )}
        </div>
      )}
    </article>
  )
}
