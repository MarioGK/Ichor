/**
 * Unframed command header (telemetry line, summary sentence, filter tabs, search, Leader select)
 * for the forged Quest Board.
 */
import type { ReactNode, RefObject } from "react"
import { feel } from "../../effects/feel.ts"
import { switchFeedback } from "../local-view-motion.ts"
import { Icon } from "../../ui.tsx"
import { Button, CountUp, Glyph, Tip, type Tone } from "../kit.tsx"
import type { BoardTelemetry, StateFilter } from "./model.ts"

export function TelemetryLine({
  telemetry,
  historyBtn,
}: {
  telemetry: BoardTelemetry
  historyBtn?: ReactNode
}) {
  return (
    <div className="gb-dev-line" role="region" aria-label="Developer telemetry">
      <div className="gb-dev-items">
        {telemetry.items.map(it => (
          <Tip key={it.key} text={it.tip} title={it.title} tone={it.tone}>
            <button
              type="button"
              className="gb-dev-item"
              data-telem={it.key}
              data-tone={it.tone ?? "calm"}
            >
              {it.text}
            </button>
          </Tip>
        ))}
      </div>
      {historyBtn}
    </div>
  )
}

export type FilterTab = { id: StateFilter; label: string; count?: number; tone?: Tone }
export type LeaderOption = { id: string; name: string; count: number }

export function BoardCommandHead({
  owner,
  telemetry,
  historyBtn,
  summaryLine,
  filterTabs,
  stateFilter,
  query,
  leaderFilter,
  leaderOptions,
  isFiltered,
  searchInputRef,
  onStateFilter,
  onQuery,
  onLeaderFilter,
  onReset,
}: {
  owner: boolean
  telemetry?: BoardTelemetry
  historyBtn?: ReactNode
  summaryLine: string
  filterTabs: readonly FilterTab[]
  stateFilter: StateFilter
  query: string
  leaderFilter: string
  leaderOptions: readonly LeaderOption[]
  isFiltered: boolean
  searchInputRef: RefObject<HTMLInputElement | null>
  onStateFilter: (next: StateFilter) => void
  onQuery: (next: string) => void
  onLeaderFilter: (next: string) => void
  onReset: () => void
}) {
  const hasAlert = owner && telemetry && telemetry.issues.total > 0
  const hasSummary = summaryLine.trim().length > 0

  return (
    <header className="gb-head" aria-label="Board summary">
      {(hasSummary || hasAlert) && (
        <div className="gb-summary-row">
          {hasSummary && <p className="gb-summary-line">{summaryLine}</p>}
          {hasAlert && (
            <button
              type="button"
              className="gb-alert-inline"
              onClick={() => {
                feel("switch")
                onStateFilter("you")
              }}
            >
              <Glyph name="repair" size={12} />
              <span>{telemetry.issues.summary}</span>
            </button>
          )}
        </div>
      )}

      {owner && telemetry && <TelemetryLine telemetry={telemetry} historyBtn={historyBtn} />}

      <div className="gb-filter-bar">
        <div className="gb-state-tabs" role="group" aria-label="Filter by state">
          {filterTabs.map(t => (
            <button
              key={t.id}
              type="button"
              className="gb-ftab"
              data-group={t.id}
              aria-pressed={stateFilter === t.id}
              onClick={() => {
                const next = stateFilter === t.id && t.id !== "all" ? "all" : t.id
                if (next !== stateFilter) switchFeedback()
                onStateFilter(next)
              }}
            >
              <span>{t.label}</span>
              {t.count !== undefined && t.count > 0 && (
                <span className="gb-ftab-n" data-tone={t.tone}><CountUp value={t.count} /></span>
              )}
            </button>
          ))}
        </div>

        <div className="gb-filter-inputs">
          <div className="gb-search-wrap">
            <span className="gb-search-icon"><Icon name="search" size={14} /></span>
            <input
              ref={searchInputRef}
              type="search"
              className="gb-search"
              value={query}
              onChange={e => onQuery(e.target.value)}
              onKeyDown={e => {
                if (e.key === "Escape") {
                  if (query) onQuery("")
                  else e.currentTarget.blur()
                }
              }}
              placeholder="Filter…"
              aria-label="Filter quests"
              autoCapitalize="none"
              spellCheck={false}
            />
            {query && (
              <button
                type="button"
                className="gb-search-clear"
                aria-label="Clear filter"
                onClick={() => {
                  onQuery("")
                  searchInputRef.current?.focus()
                }}
              >
                <Glyph name="close" size={14} />
              </button>
            )}
          </div>

          {owner && leaderOptions.length > 0 && (
            <select
              className="gb-select"
              aria-label="Filter by Leader"
              value={leaderFilter}
              onChange={e => {
                feel("switch")
                onLeaderFilter(e.target.value)
              }}
            >
              <option value="all">Leaders</option>
              {leaderOptions.map(l => (
                <option key={l.id} value={l.id}>
                  {l.name} ({l.count})
                </option>
              ))}
            </select>
          )}

          {isFiltered && (
            <Button kind="quiet" size="sm" onClick={onReset}>
              Reset
            </Button>
          )}

          <span className="gb-filter-hint" aria-hidden="true">
            <kbd className="gk-kbd">j</kbd>/<kbd className="gk-kbd">k</kbd> · <kbd className="gk-kbd">Enter</kbd> · <kbd className="gk-kbd">?</kbd>
          </span>
        </div>
      </div>
    </header>
  )
}
