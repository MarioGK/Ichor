/**
 * Editable quest search filter chips, local date range helpers, and inline filter editor
 * used by the Search command palette (`src/web/game/search.tsx`).
 */
import { useEffect, useId, useRef, useState, type RefObject } from "react"
import { readQuestFilters, type QuestFilters } from "../../search-language.ts"
import { SvgArt } from "./art.tsx"
import { Button } from "./kit.tsx"
import { uiIcon, type SigilTone } from "./sigil/icons.ts"

export type QuestFilterKey = "owner" | "state" | "range" | "screenshots"

export const FILTER_ORDER: readonly QuestFilterKey[] = ["owner", "state", "range", "screenshots"]

export const FILTER_TITLES: Record<QuestFilterKey, string> = {
  owner: "Requester",
  state: "State",
  range: "Dates",
  screenshots: "Screenshots",
}

const pad2 = (n: number) => String(n).padStart(2, "0")

/** Format a timestamp as a local calendar `YYYY-MM-DD` string. */
export function formatLocalDate(ts: number): string {
  const d = new Date(ts)
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
}

/** Format a timestamp as a local `YYYY-MM-DD HH:MM` bound. */
export function formatLocalBound(ts: number): string {
  const d = new Date(ts)
  return `${formatLocalDate(ts)} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`
}

/** Convert inclusive local `YYYY-MM-DD` start/end dates into `[from, until)` next-midnight bounds. */
export function localDateInputRange(fromStr: string, toStr: string): { from: number; until: number } | undefined {
  const parseDay = (s: string) => {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s.trim())
    if (!m) return undefined
    const y = Number(m[1])
    const mo = Number(m[2])
    const d = Number(m[3])
    const dt = new Date(y, mo - 1, d, 0, 0, 0, 0)
    if (dt.getFullYear() !== y || dt.getMonth() !== mo - 1 || dt.getDate() !== d) return undefined
    return dt
  }
  const start = parseDay(fromStr)
  const end = parseDay(toStr)
  if (!start || !end) return undefined
  const from = start.getTime()
  const until = new Date(end.getFullYear(), end.getMonth(), end.getDate() + 1, 0, 0, 0, 0).getTime()
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(until) || from < 0 || from >= until) return undefined
  return { from, until }
}

/** Copy only valid, defined filter keys into a plain object ready for the server `search` order. */
export function cleanQuestFilters(filters: QuestFilters | undefined): QuestFilters | undefined {
  if (!filters) return undefined
  const next: QuestFilters = {}
  if (filters.owner === "mine" || filters.owner === "others") next.owner = filters.owner
  if (filters.state === "delivered" || filters.state === "working" || filters.state === "stopped") next.state = filters.state
  if (filters.range) next.range = { from: filters.range.from, until: filters.range.until }
  if (typeof filters.screenshots === "boolean") next.screenshots = filters.screenshots
  return readQuestFilters(next)
}

export function activeFilterKeys(filters: QuestFilters | undefined): QuestFilterKey[] {
  if (!filters) return []
  return FILTER_ORDER.filter(k => filters[k] !== undefined)
}

export function describeFilter(key: QuestFilterKey, filters: QuestFilters): {
  value: string
  meaning: string
  aria: string
} {
  switch (key) {
    case "owner": {
      const mine = filters.owner === "mine"
      const value = mine ? "Mine" : "Others"
      const meaning = mine
        ? "Original wish by you (unknown excluded)"
        : "Original wish by someone else (unknown excluded)"
      return { value, meaning, aria: `${FILTER_TITLES.owner}: ${value}. ${meaning}` }
    }
    case "state": {
      const s = filters.state ?? "delivered"
      const value = s === "delivered" ? "Delivered" : s === "working" ? "Working" : "Stopped"
      const meaning = `State is ${value}`
      return { value, meaning, aria: `${FILTER_TITLES.state}: ${value}. ${meaning}` }
    }
    case "range": {
      const range = filters.range!
      const startDay = formatLocalDate(range.from)
      const endDay = formatLocalDate(range.until - 1)
      const value = startDay === endDay ? startDay : `${startDay} – ${endDay}`
      const field = filters.state === "delivered" ? "delivery date" : "posted date"
      const meaning = `Local ${formatLocalBound(range.from)} to excl. ${formatLocalBound(range.until)} (${field})`
      return { value, meaning, aria: `${FILTER_TITLES.range}: ${value}. ${meaning}` }
    }
    case "screenshots": {
      const want = filters.screenshots === true
      const value = want ? "With screenshots" : "Without screenshots"
      const meaning = want ? "At least one visible screenshot in Proof" : "No visible screenshots in Proof"
      return { value, meaning, aria: `${FILTER_TITLES.screenshots}: ${value}. ${meaning}` }
    }
  }
}

export type QuestFilterBarProps = {
  filters: QuestFilters
  residualText: string
  literal: boolean
  editing: QuestFilterKey | undefined
  tone: SigilTone
  editRefs: RefObject<Partial<Record<QuestFilterKey, HTMLButtonElement | null>>>
  onToggleEdit: (key: QuestFilterKey) => void
  onCloseEdit: (focusChip?: QuestFilterKey) => void
  onUpdate: (next: QuestFilters) => void
  onRemove: (key: QuestFilterKey) => void
  onUseLiteral: () => void
  onUseFilters: () => void
  onReset: () => void
}

export function QuestFilterBar({
  filters,
  residualText,
  literal,
  editing,
  tone,
  editRefs,
  onToggleEdit,
  onCloseEdit,
  onUpdate,
  onRemove,
  onUseLiteral,
  onUseFilters,
  onReset,
}: QuestFilterBarProps) {
  const editorId = useId()
  const keys = activeFilterKeys(filters)
  const showEditor = !literal && editing !== undefined && filters[editing] !== undefined

  return (
    <section
      className="sr-filters"
      aria-label={literal ? "Literal search active" : "Active quest filters"}
      data-search-mode={literal ? "literal" : "filtered"}
    >
      <div className="sr-filters-head">
        <span className="sr-filters-summary">
          {literal
            ? "Searching exact wording."
            : keys.length > 0
              ? `Quest filters (${keys.length})${residualText ? ` · words: “${residualText}”` : ""}`
              : `No active quest filters${residualText ? ` · words: “${residualText}”` : ""}`}
        </span>
        <div className="sr-filters-actions">
          {literal ? (
            <button
              type="button"
              className="sr-filter-action"
              data-search-use-filters="true"
              onClick={onUseFilters}
            >
              Back to filters
            </button>
          ) : (
            <button
              type="button"
              className="sr-filter-action"
              data-search-literal="true"
              onClick={onUseLiteral}
            >
              Search words literally
            </button>
          )}
          <button
            type="button"
            className="sr-filter-action"
            data-search-reset="true"
            onClick={onReset}
          >
            Reset
          </button>
        </div>
      </div>

      {!literal && keys.length > 0 && (
        <div className="sr-filter-chips" role="group" aria-label="Applied filters">
          {keys.map(key => {
            const info = describeFilter(key, filters)
            const isEditing = editing === key
            return (
              <div
                key={key}
                className="sr-filter-chip"
                data-filter={key}
                data-open={isEditing || undefined}
              >
                <button
                  ref={el => { editRefs.current[key] = el }}
                  type="button"
                  className="sr-filter-edit"
                  data-filter-edit={key}
                  aria-expanded={isEditing}
                  aria-controls={isEditing ? editorId : undefined}
                  aria-label={info.aria}
                  onClick={() => onToggleEdit(key)}
                >
                  <span className="sr-filter-text">
                    <span className="sr-filter-k">{FILTER_TITLES[key]}: </span>
                    <b className="sr-filter-v">{info.value}</b>
                    <span className="sr-filter-m">{info.meaning}</span>
                  </span>
                </button>
                <button
                  type="button"
                  className="sr-filter-remove"
                  data-filter-remove={key}
                  aria-label={`Remove ${FILTER_TITLES[key].toLowerCase()} filter`}
                  onClick={() => onRemove(key)}
                >
                  <span aria-hidden="true"><SvgArt svg={uiIcon("close", { tone, size: 12 })} /></span>
                </button>
              </div>
            )
          })}
        </div>
      )}

      {showEditor && editing && (
        <FilterEditor
          id={editorId}
          filterKey={editing}
          filters={filters}
          onUpdate={onUpdate}
          onClose={() => onCloseEdit(editing)}
        />
      )}
    </section>
  )
}

function FilterEditor({
  id,
  filterKey,
  filters,
  onUpdate,
  onClose,
}: {
  id: string
  filterKey: QuestFilterKey
  filters: QuestFilters
  onUpdate: (next: QuestFilters) => void
  onClose: () => void
}) {
  const fromId = useId()
  const toId = useId()
  const errorId = useId()
  const panelRef = useRef<HTMLDivElement>(null)
  const [fromStr, setFromStr] = useState(() => (filters.range ? formatLocalDate(filters.range.from) : ""))
  const [toStr, setToStr] = useState(() => (filters.range ? formatLocalDate(filters.range.until - 1) : ""))
  const [dateError, setDateError] = useState("")

  // Keep draft inputs in sync if the range changes externally (e.g. reopened editor).
  useEffect(() => {
    if (filterKey === "range" && filters.range) {
      setFromStr(formatLocalDate(filters.range.from))
      setToStr(formatLocalDate(filters.range.until - 1))
      setDateError("")
    }
  }, [filterKey, filters.range?.from, filters.range?.until])

  // Move focus to the first interactive control inside the editor when opened.
  useEffect(() => {
    const first = panelRef.current?.querySelector<HTMLElement>("button, input")
    first?.focus()
  }, [filterKey])

  const previewRange = filterKey === "range" ? localDateInputRange(fromStr, toStr) : undefined

  const applyDates = () => {
    const next = localDateInputRange(fromStr, toStr)
    if (!next) {
      setDateError("Choose valid local dates where the end date is on or after the start date.")
      return
    }
    setDateError("")
    onUpdate({ ...filters, range: next })
    onClose()
  }

  return (
    <div
      ref={panelRef}
      id={id}
      className="sr-filter-editor"
      role="group"
      aria-label={`Edit ${FILTER_TITLES[filterKey].toLowerCase()} filter`}
      data-filter-editor={filterKey}
    >
      <div className="sr-filter-editor-head">
        <strong>{FILTER_TITLES[filterKey]}</strong>
        <Button kind="quiet" size="sm" className="sr-filter-done" onClick={onClose}>Done</Button>
      </div>

      {filterKey === "owner" && (
        <>
          <p className="sr-filter-help">
            Matches the original wish requester on your signed-in account. Unknown requesters match neither option.
          </p>
          <div className="sr-filter-opts">
            <button
              type="button"
              className="sr-filter-opt"
              data-filter-value="mine"
              aria-pressed={filters.owner === "mine"}
              onClick={() => { onUpdate({ ...filters, owner: "mine" }); onClose() }}
            >
              Mine
            </button>
            <button
              type="button"
              className="sr-filter-opt"
              data-filter-value="others"
              aria-pressed={filters.owner === "others"}
              onClick={() => { onUpdate({ ...filters, owner: "others" }); onClose() }}
            >
              Others
            </button>
          </div>
        </>
      )}

      {filterKey === "state" && (
        <>
          <p className="sr-filter-help">
            Matches quests currently in the selected state. With Delivered selected, the date filter checks delivery date.
          </p>
          <div className="sr-filter-opts">
            {(["delivered", "working", "stopped"] as const).map(st => (
              <button
                key={st}
                type="button"
                className="sr-filter-opt"
                data-filter-value={st}
                aria-pressed={filters.state === st}
                onClick={() => { onUpdate({ ...filters, state: st }); onClose() }}
              >
                {st === "delivered" ? "Delivered" : st === "working" ? "Working" : "Stopped"}
              </button>
            ))}
          </div>
        </>
      )}

      {filterKey === "range" && (
        <>
          <p className="sr-filter-help">
            Inclusive local dates. End date is converted to the next local midnight (exclusive).
            {filters.state === "delivered" ? " Checks when delivered." : " Checks when posted."}
          </p>
          <div className="sr-date-grid">
            <label className="sr-date-field" htmlFor={fromId}>
              <span>From (local)</span>
              <input
                id={fromId}
                type="date"
                className="sr-date-input"
                data-filter-date="from"
                value={fromStr}
                aria-invalid={dateError ? true : undefined}
                aria-describedby={dateError ? errorId : undefined}
                onChange={e => { setFromStr(e.target.value); if (dateError) setDateError("") }}
                onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); applyDates() } }}
              />
            </label>
            <label className="sr-date-field" htmlFor={toId}>
              <span>Through (local, inclusive)</span>
              <input
                id={toId}
                type="date"
                className="sr-date-input"
                data-filter-date="to"
                value={toStr}
                aria-invalid={dateError ? true : undefined}
                aria-describedby={dateError ? errorId : undefined}
                onChange={e => { setToStr(e.target.value); if (dateError) setDateError("") }}
                onKeyDown={e => { if (e.key === "Enter") { e.preventDefault(); applyDates() } }}
              />
            </label>
          </div>
          {previewRange && (
            <p className="sr-filter-bound" data-filter-bounds={`${previewRange.from}:${previewRange.until}`}>
              Bound: {formatLocalBound(previewRange.from)} up to, excluding {formatLocalBound(previewRange.until)}
            </p>
          )}
          {dateError && <p id={errorId} className="sr-filter-error" role="alert">{dateError}</p>}
          <div className="sr-filter-opts">
            <button
              type="button"
              className="sr-filter-opt"
              data-filter-apply="range"
              onClick={applyDates}
            >
              Apply dates
            </button>
          </div>
        </>
      )}

      {filterKey === "screenshots" && (
        <>
          <p className="sr-filter-help">
            Counts only screenshots you can see in Proof. Mentioning screenshots in text does not match.
          </p>
          <div className="sr-filter-opts">
            <button
              type="button"
              className="sr-filter-opt"
              data-filter-value="true"
              aria-pressed={filters.screenshots === true}
              onClick={() => { onUpdate({ ...filters, screenshots: true }); onClose() }}
            >
              With screenshots
            </button>
            <button
              type="button"
              className="sr-filter-opt"
              data-filter-value="false"
              aria-pressed={filters.screenshots === false}
              onClick={() => { onUpdate({ ...filters, screenshots: false }); onClose() }}
            >
              Without screenshots
            </button>
          </div>
        </>
      )}
    </div>
  )
}
