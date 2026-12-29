/**
 * Top bar and controls toolbar for ChangesView: view picker, uncommitted badge, layout/wrap/fold
 * toggles, and in-diff word search.
 */
import { useRef } from "react"
import { Button } from "../game/kit.tsx"
import { switchFeedback, useLocalViewMotion } from "../game/local-view-motion.ts"
import { ChangeCount } from "../diff-lazy.tsx"
import { Icon } from "../icons.tsx"
import { formatCommitDate, formatViewOptionLabel } from "./helpers.ts"
import { SmallIcon } from "./parts.tsx"
import type {
  ChangeCommit,
  ChangeFile,
  ChangesPrefs,
  ChangesSummary,
  SearchHit,
} from "./types.ts"

export type ChangesHeaderProps = {
  pickerId: string
  wordFindId: string
  view: string
  onPlace: (view: string, path?: string) => void
  questViewLabel?: string
  repoViews?: readonly { id: string; title: string }[]
  openViews: readonly { id: string; title: string }[]
  taskViews: readonly { id: string; title: string }[]
  commitViews: readonly ChangeCommit[]
  activeCommit?: ChangeCommit
  activeShortSha?: string
  viewKnownInPicker: boolean
  isOpenView: boolean
  summary: ChangesSummary | null
  summaryError: string | null
  openEndedNote: string | null
  refNow: number
  effectiveStyle: "unified" | "split"
  canSplit: boolean
  prefs: ChangesPrefs
  onUpdatePrefs: (patch: Partial<ChangesPrefs>) => void
  generatedCount: number
  visibleFilesCount: number
  onFoldAll: (shut: boolean) => void
  wordQuery: string
  onWordQueryChange: (value: string) => void
  isSearching?: boolean
  searchHits: readonly SearchHit[]
  hitIndex: number
  onJumpToHit: (index: number) => void
  unloadedSearchFiles: readonly ChangeFile[]
  partialLoadedCount: number
  loadingRemaining: boolean
  onLoadUnloadedForSearch: () => void
}

export function ChangesHeader({
  pickerId,
  wordFindId,
  view,
  onPlace,
  questViewLabel,
  repoViews = [],
  openViews,
  taskViews,
  commitViews,
  activeCommit,
  activeShortSha,
  viewKnownInPicker,
  isOpenView,
  summary,
  summaryError,
  openEndedNote,
  refNow,
  effectiveStyle,
  canSplit,
  prefs,
  onUpdatePrefs,
  generatedCount,
  visibleFilesCount,
  onFoldAll,
  wordQuery,
  onWordQueryChange,
  isSearching,
  searchHits,
  hitIndex,
  onJumpToHit,
  unloadedSearchFiles,
  partialLoadedCount,
  loadingRemaining,
  onLoadUnloadedForSearch,
}: ChangesHeaderProps) {
  const segRef = useRef<HTMLDivElement>(null)
  useLocalViewMotion({
    scope: `changes-layout:${pickerId}`,
    key: effectiveStyle,
    order: ["unified", "split"],
    selected: () => segRef.current?.querySelector<HTMLElement>('[aria-pressed="true"]') ?? null,
    content: () => segRef.current?.closest(".chg")?.querySelector<HTMLElement>(".chg-body") ?? null,
    enabled: !!(summary && summary.files.length > 0),
  })
  const repoSwitchTabs = repoViews.length > 0
    ? [
        {
          id: "quest",
          label: questViewLabel?.replace(/^(?:The\s+)?Whole quest \((.+)\)$/i, "$1") || "Primary",
        },
        ...repoViews.map(v => ({
          id: v.id,
          label: v.title.replace(/^Repository:\s*/i, "") || v.id.slice(5),
        })),
      ]
    : []
  return (
  <header className="chg-head">
    {repoSwitchTabs.length > 1 && (
      <div className="chg-repo-bar" role="group" aria-label="Choose repository">
        <span className="chg-repo-bar-label">
          <Icon name="repo" size={14} />
          <span>Repositories</span>
        </span>
        <div className="chg-repo-tabs">
          {repoSwitchTabs.map(tab => (
            <button
              key={tab.id}
              type="button"
              className="chg-repo-tab"
              data-repo-view={tab.id}
              aria-pressed={view === tab.id}
              onClick={() => onPlace(tab.id)}
            >
              <Icon name="repo" size={13} />
              <span>{tab.label}</span>
            </button>
          ))}
        </div>
      </div>
    )}
    <div className="chg-pick-row">
      <label htmlFor={pickerId} className="chg-pick-label">Show</label>
      <div className="chg-pick-wrap">
        <select
          id={pickerId}
          className="chg-pick"
          value={view}
          aria-label="Choose which changes to show"
          onChange={e => onPlace(e.target.value)}
        >
          <option value="quest">{formatViewOptionLabel("quest", questViewLabel ?? "")}</option>
          {repoViews.length > 0 && (
            <optgroup label="Repositories">
              {repoViews.map(v => (
                <option key={v.id} value={v.id}>
                  {v.title}
                </option>
              ))}
            </optgroup>
          )}
          {openViews.length > 0 && (
            <optgroup label="Not saved yet">
              {openViews.map(v => (
                <option key={v.id} value={v.id}>
                  {formatViewOptionLabel(v.id, v.title)}
                </option>
              ))}
            </optgroup>
          )}
          {taskViews.length > 0 && (
            <optgroup label="Tasks">
              {taskViews.map(v => (
                <option key={v.id} value={v.id}>
                  {formatViewOptionLabel(v.id, v.title)}
                </option>
              ))}
            </optgroup>
          )}
          {commitViews.length > 0 && (
            <optgroup label="Saved steps">
              {commitViews.map(c => {
                const short = c.sha.slice(0, 7)
                const when = formatCommitDate(c.at, refNow)
                const repoTag = c.repo ? `[${c.repo}] ` : ""
                const label = c.title
                  ? `${repoTag}${c.title} (${short}${when ? `, ${when}` : ""})`
                  : `${repoTag}Saved step (${short})`
                return (
                  <option key={c.sha} value={`commit-${c.sha}`}>
                    {label}
                  </option>
                )
              })}
            </optgroup>
          )}
          {!viewKnownInPicker && (
            <option value={view}>
              {view.startsWith("commit-")
                ? `Saved step (${view.slice(7, 14)})`
                : view.startsWith("open-")
                  ? "Not saved yet"
                  : summary?.title || view}
            </option>
          )}
        </select>
        {activeShortSha && (
          <code className="chg-sha" title={activeCommit?.sha ?? view.slice(7)}>
            {activeCommit?.repo ? `${activeCommit.repo}: ` : ""}{activeShortSha}
          </code>
        )}
        {isOpenView && (
          <span className="chg-open-pill">
            <SmallIcon kind="diamond" />
            <span>Not saved yet</span>
          </span>
        )}
      </div>
      {summary && summary.files.length > 0 && (
        <div className="chg-totals">
          <span className="chg-total-files">
            {summary.total.toLocaleString()} {summary.total === 1 ? "file" : "files"}
          </span>
          <ChangeCount added={summary.added} removed={summary.removed} />
        </div>
      )}
    </div>

    {/* Uncommitted banner */}
    {isOpenView && !summaryError && (
      <div className="chg-open-banner" role="status">
        <SmallIcon kind="diamond" />
        <span>
          <strong>Not saved yet.</strong> The builder is still working, so these changes can still change. Updates every 5 seconds while you look.
        </span>
      </div>
    )}

    {openEndedNote && (
      <div className="chg-notice" role="status">
        <span>{openEndedNote}</span>
        <Button feelKind={false} type="button" onClick={() => onPlace("quest")}>Show the whole quest</Button>
      </div>
    )}

    {/* Controls toolbar: layout, wrap, generated, fold/unfold, search words */}
    {summary && summary.files.length > 0 && (
      <div className="chg-toolbar">
        <div className="chg-controls">
          <div ref={segRef} className="chg-seg" role="group" aria-label="Diff layout">
            <button
              type="button"
              aria-pressed={effectiveStyle === "unified"}
              onClick={() => {
                if (effectiveStyle === "unified") return
                switchFeedback()
                onUpdatePrefs({ layout: "unified" })
              }}
            >
              Unified
            </button>
            <button
              type="button"
              aria-pressed={effectiveStyle === "split"}
              disabled={!canSplit}
              title={!canSplit ? "Needs a wider screen for side by side" : undefined}
              onClick={() => {
                if (effectiveStyle === "split") return
                switchFeedback()
                onUpdatePrefs({ layout: "split" })
              }}
            >
              Side by side
            </button>
          </div>
          <button
            type="button"
            className="chg-toggle"
            aria-pressed={prefs.wrap}
            onClick={() => onUpdatePrefs({ wrap: !prefs.wrap })}
          >
            Wrap lines
          </button>
          {generatedCount > 0 && (
            <button
              type="button"
              className="chg-toggle"
              aria-pressed={prefs.hideGenerated}
              onClick={() => onUpdatePrefs({ hideGenerated: !prefs.hideGenerated })}
            >
              Hide generated ({generatedCount})
            </button>
          )}
          {visibleFilesCount > 1 && (
            <div className="chg-fold-group">
              <Button kind="quiet" feelKind={false} type="button" className="quiet" onClick={() => onFoldAll(false)}>
                Unfold all
              </Button>
              <Button kind="quiet" feelKind={false} type="button" className="quiet" onClick={() => onFoldAll(true)}>
                Fold all
              </Button>
            </div>
          )}
        </div>

        <div className="chg-search" role="search" aria-busy={isSearching || undefined}>
          <label htmlFor={wordFindId} className="sr-only">Find words in changes</label>
          <input
            id={wordFindId}
            type="search"
            value={wordQuery}
            placeholder="Find in changes"
            aria-label="Find in changes"
            autoComplete="off"
            spellCheck={false}
            onChange={e => onWordQueryChange(e.target.value)}
            onKeyDown={e => {
              if (e.key === "Enter" && searchHits.length > 0) {
                e.preventDefault()
                if (e.shiftKey) {
                  onJumpToHit(hitIndex <= 0 ? searchHits.length - 1 : hitIndex - 1)
                } else {
                  onJumpToHit(hitIndex < 0 ? 0 : hitIndex + 1)
                }
              } else if (e.key === "Escape" && wordQuery) {
                onWordQueryChange("")
              }
            }}
          />
          {wordQuery.trim() && (
            <span className="chg-hits" role="status">
              {isSearching
                ? "Searching…"
                : searchHits.length === 0
                  ? "0 hits"
                  : hitIndex >= 0
                    ? `${hitIndex + 1} of ${searchHits.length}`
                    : `${searchHits.length} ${searchHits.length === 1 ? "hit" : "hits"}`}
            </span>
          )}
          <button
            type="button"
            className="icon-button chg-step-btn"
            aria-label="Previous match"
            disabled={searchHits.length === 0}
            onClick={() => onJumpToHit(hitIndex <= 0 ? searchHits.length - 1 : hitIndex - 1)}
          >
            <SmallIcon kind="up" />
          </button>
          <button
            type="button"
            className="icon-button chg-step-btn"
            aria-label="Next match"
            disabled={searchHits.length === 0}
            onClick={() => onJumpToHit(hitIndex < 0 ? 0 : hitIndex + 1)}
          >
            <SmallIcon kind="down" />
          </button>
          {wordQuery && (
            <button
              type="button"
              className="icon-button chg-step-btn"
              aria-label="Clear search"
              onClick={() => onWordQueryChange("")}
            >
              <SmallIcon kind="close" />
            </button>
          )}
        </div>

        {wordQuery.trim() && (unloadedSearchFiles.length > 0 || partialLoadedCount > 0) && (
          <div className="chg-search-note" role="status">
            {unloadedSearchFiles.length > 0 && (
              <>
                <span>
                  {unloadedSearchFiles.length}{" "}
                  {unloadedSearchFiles.length === 1 ? "file is" : "files are"} not loaded yet, so search only checked loaded files.
                </span>
                <Button
                  feelKind={false}
                  type="button"
                  disabled={loadingRemaining}
                  onClick={onLoadUnloadedForSearch}
                >
                  {loadingRemaining ? "Loading files…" : "Load them"}
                </Button>
              </>
            )}
            {partialLoadedCount > 0 && (
              <span>
                {partialLoadedCount}{" "}
                {partialLoadedCount === 1 ? "large file has" : "large files have"} more parts not loaded yet.
              </span>
            )}
          </div>
        )}
      </div>
    )}
  </header>
)
}
