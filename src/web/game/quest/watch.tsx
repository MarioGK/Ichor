/** Quest Watch toggle, local deadline editor, and late dependency warning (deferred with the quest page). */
import { useCallback, useEffect, useId, useRef, useState } from "react"
import type { Quest } from "../../../types.ts"
import {
  deadlineWarning,
  epochToLocalInput,
  formatLocalTime,
  localInputToEpoch,
  parseWatchReply,
  type QuestEtaWithWatch,
} from "../../eta-time.ts"
import { Icon } from "../../icons.tsx"
import { change } from "../../live.ts"
import { injectStyleOnce } from "../../style-once.ts"
import { questPath } from "../../ui.tsx"
import { Button } from "../kit.tsx"
import watchCss from "./watch.css" with { type: "text" }

injectStyleOnce("quest-watch", watchCss)

export type UseQuestWatchOpts = {
  questId?: string
  meId?: string
  canWatch: boolean
  canDeadline: boolean
  connected: boolean
  reconnectKey?: number
}

export type QuestWatchController = {
  canWatch: boolean
  canDeadline: boolean
  watching: boolean
  deadlineAt: number | null
  loaded: boolean
  loading: boolean
  savingWatch: boolean
  savingDeadline: boolean
  error?: string
  notice?: string
  editingDeadline: boolean
  deadlineDraft: string
  deadlineError?: string
  toggleWatch: () => void
  openDeadlineEditor: () => void
  cancelDeadlineEditor: () => void
  setDeadlineDraft: (next: string) => void
  saveDeadline: () => void
  clearDeadline: () => void
}

type WatchData = {
  scopeKey: string
  watching: boolean
  deadlineAt: number | null
  loaded: boolean
  loading: boolean
  savingWatch: boolean
  savingDeadline: boolean
  error?: string
  notice?: string
  editingDeadline: boolean
  deadlineDraft: string
  deadlineError?: string
}

const emptyData = (scopeKey: string): WatchData => ({
  scopeKey,
  watching: false,
  deadlineAt: null,
  loaded: false,
  loading: false,
  savingWatch: false,
  savingDeadline: false,
  editingDeadline: false,
  deadlineDraft: "",
})

/**
 * Manages quest.watch read, independent watching/deadlineAt saves, reconnect refreshes,
 * stale-reply protection on quest/account switches, and active deadline input drafts.
 */
export function useQuestWatch({
  questId,
  meId,
  canWatch,
  canDeadline,
  connected,
  reconnectKey = 0,
}: UseQuestWatchOpts): QuestWatchController {
  const scopeKey = canWatch && questId ? `${meId ?? ""}\0${questId}` : ""
  const scopeRef = useRef(scopeKey)
  scopeRef.current = scopeKey
  const readGenRef = useRef(0)
  const watchGenRef = useRef(0)
  const deadlineGenRef = useRef(0)

  const [state, setState] = useState<WatchData>(() => emptyData(scopeKey))
  // Reset cleanly on quest/account switch while preserving drafts across reconnects.
  const current = state.scopeKey === scopeKey ? state : emptyData(scopeKey)

  useEffect(() => {
    if (state.scopeKey !== scopeKey) {
      readGenRef.current += 1
      watchGenRef.current += 1
      deadlineGenRef.current += 1
      setState(emptyData(scopeKey))
    }
  }, [scopeKey, state.scopeKey])

  useEffect(() => {
    if (!canWatch || !questId || !connected) return
    const myScope = scopeKey
    const gen = ++readGenRef.current
    const watchGenAtStart = watchGenRef.current
    const deadlineGenAtStart = deadlineGenRef.current

    setState(prev => {
      const base = prev.scopeKey === myScope ? prev : emptyData(myScope)
      return { ...base, loading: true }
    })

    void change("quest.watch", { id: questId }).then(reply => {
      if (scopeRef.current !== myScope || readGenRef.current !== gen) return
      const parsed = parseWatchReply(reply)
      setState(prev => {
        const base = prev.scopeKey === myScope ? prev : emptyData(myScope)
        if (!parsed.ok) {
          return { ...base, loading: false, error: parsed.why }
        }
        return {
          ...base,
          loading: false,
          loaded: true,
          error: undefined,
          watching: watchGenRef.current === watchGenAtStart ? parsed.state.watching : base.watching,
          deadlineAt: deadlineGenRef.current === deadlineGenAtStart ? parsed.state.deadlineAt : base.deadlineAt,
        }
      })
    })
  }, [canWatch, questId, connected, reconnectKey, scopeKey])

  const toggleWatch = useCallback(() => {
    if (!canWatch || !questId || current.savingWatch) return
    const myScope = scopeKey
    const gen = ++watchGenRef.current
    const deadlineGenAtStart = deadlineGenRef.current
    const next = !current.watching

    setState(prev => {
      const base = prev.scopeKey === myScope ? prev : emptyData(myScope)
      return { ...base, savingWatch: true, error: undefined, notice: undefined }
    })

    void change("quest.watch", { id: questId, watching: next }).then(reply => {
      if (scopeRef.current !== myScope || watchGenRef.current !== gen) return
      const parsed = parseWatchReply(reply)
      setState(prev => {
        const base = prev.scopeKey === myScope ? prev : emptyData(myScope)
        if (!parsed.ok) {
          return { ...base, savingWatch: false, error: parsed.why }
        }
        return {
          ...base,
          savingWatch: false,
          loaded: true,
          error: undefined,
          watching: parsed.state.watching,
          deadlineAt: deadlineGenRef.current === deadlineGenAtStart ? parsed.state.deadlineAt : base.deadlineAt,
          notice: parsed.state.watching ? "Watching this quest." : "Stopped watching.",
        }
      })
    })
  }, [canWatch, questId, scopeKey, current.savingWatch, current.watching])

  const openDeadlineEditor = useCallback(() => {
    if (!canDeadline) return
    const myScope = scopeKey
    setState(prev => {
      const base = prev.scopeKey === myScope ? prev : emptyData(myScope)
      return {
        ...base,
        editingDeadline: true,
        deadlineDraft: base.deadlineAt !== null ? epochToLocalInput(base.deadlineAt) : "",
        deadlineError: undefined,
        notice: undefined,
      }
    })
  }, [canDeadline, scopeKey])

  const cancelDeadlineEditor = useCallback(() => {
    const myScope = scopeKey
    setState(prev => {
      const base = prev.scopeKey === myScope ? prev : emptyData(myScope)
      return {
        ...base,
        editingDeadline: false,
        deadlineDraft: "",
        deadlineError: undefined,
      }
    })
  }, [scopeKey])

  const setDeadlineDraft = useCallback((next: string) => {
    const myScope = scopeKey
    setState(prev => {
      const base = prev.scopeKey === myScope ? prev : emptyData(myScope)
      return { ...base, deadlineDraft: next, deadlineError: undefined }
    })
  }, [scopeKey])

  const saveDeadline = useCallback(() => {
    if (!canDeadline || !questId || current.savingDeadline) return
    const ms = localInputToEpoch(current.deadlineDraft)
    if (ms === null) {
      const myScope = scopeKey
      setState(prev => {
        const base = prev.scopeKey === myScope ? prev : emptyData(myScope)
        return { ...base, deadlineError: "Choose a valid local date and time." }
      })
      return
    }
    const myScope = scopeKey
    const gen = ++deadlineGenRef.current
    const watchGenAtStart = watchGenRef.current

    setState(prev => {
      const base = prev.scopeKey === myScope ? prev : emptyData(myScope)
      return { ...base, savingDeadline: true, deadlineError: undefined, error: undefined, notice: undefined }
    })

    void change("quest.watch", { id: questId, deadlineAt: ms }).then(reply => {
      if (scopeRef.current !== myScope || deadlineGenRef.current !== gen) return
      const parsed = parseWatchReply(reply)
      setState(prev => {
        const base = prev.scopeKey === myScope ? prev : emptyData(myScope)
        if (!parsed.ok) {
          return { ...base, savingDeadline: false, deadlineError: parsed.why }
        }
        return {
          ...base,
          savingDeadline: false,
          loaded: true,
          error: undefined,
          deadlineError: undefined,
          editingDeadline: false,
          deadlineDraft: "",
          watching: watchGenRef.current === watchGenAtStart ? parsed.state.watching : base.watching,
          deadlineAt: parsed.state.deadlineAt,
          notice: parsed.state.deadlineAt === null ? "Deadline cleared." : "Deadline saved.",
        }
      })
    })
  }, [canDeadline, questId, scopeKey, current.deadlineDraft, current.savingDeadline])

  const clearDeadline = useCallback(() => {
    if (!canDeadline || !questId || current.savingDeadline) return
    const myScope = scopeKey
    const gen = ++deadlineGenRef.current
    const watchGenAtStart = watchGenRef.current

    setState(prev => {
      const base = prev.scopeKey === myScope ? prev : emptyData(myScope)
      return { ...base, savingDeadline: true, deadlineError: undefined, error: undefined, notice: undefined }
    })

    void change("quest.watch", { id: questId, deadlineAt: null }).then(reply => {
      if (scopeRef.current !== myScope || deadlineGenRef.current !== gen) return
      const parsed = parseWatchReply(reply)
      setState(prev => {
        const base = prev.scopeKey === myScope ? prev : emptyData(myScope)
        if (!parsed.ok) {
          return { ...base, savingDeadline: false, deadlineError: parsed.why }
        }
        return {
          ...base,
          savingDeadline: false,
          loaded: true,
          error: undefined,
          deadlineError: undefined,
          editingDeadline: false,
          deadlineDraft: "",
          watching: watchGenRef.current === watchGenAtStart ? parsed.state.watching : base.watching,
          deadlineAt: parsed.state.deadlineAt,
          notice: "Deadline cleared.",
        }
      })
    })
  }, [canDeadline, questId, scopeKey, current.savingDeadline])

  return {
    canWatch,
    canDeadline,
    watching: current.watching,
    deadlineAt: current.deadlineAt,
    loaded: current.loaded,
    loading: current.loading,
    savingWatch: current.savingWatch,
    savingDeadline: current.savingDeadline,
    error: current.error,
    notice: current.notice,
    editingDeadline: current.editingDeadline,
    deadlineDraft: current.deadlineDraft,
    deadlineError: current.deadlineError,
    toggleWatch,
    openDeadlineEditor,
    cancelDeadlineEditor,
    setDeadlineDraft,
    saveDeadline,
    clearDeadline,
  }
}

export function QuestWatchButton({ watch }: { watch: QuestWatchController }) {
  if (!watch.canWatch) return null
  return (
    <Button
      kind="quiet"
      size="sm"
      className="gq-watch-btn"
      data-watch-state={watch.savingWatch ? "saving" : watch.watching ? "on" : "off"}
      aria-pressed={watch.watching}
      aria-label={watch.watching ? "Unwatch this quest" : "Watch this quest"}
      loading={watch.savingWatch}
      icon={<Icon name={watch.watching ? "bell-off" : "bell"} size={14} />}
      onClick={watch.toggleWatch}
    >
      {watch.watching ? "Unwatch" : "Watch"}
    </Button>
  )
}

export function QuestWatchNotice({ watch }: { watch: QuestWatchController }) {
  if (!watch.canWatch) return null
  if (watch.error) {
    return (
      <p className="gq-watch-notice" data-tone="bad" role="alert">
        <Icon name="alert" size={14} />
        <span>{watch.error}</span>
      </p>
    )
  }
  if (watch.notice) {
    return (
      <p className="gq-watch-notice" role="status">
        <span>{watch.notice}</span>
      </p>
    )
  }
  return null
}

export function QuestDeadlineRow({
  watch,
  questEta,
  allQuests,
  projectId,
  now,
  delivered,
  compact,
}: {
  watch: QuestWatchController
  questEta?: QuestEtaWithWatch
  allQuests?: readonly Quest[]
  projectId?: string
  now: number
  delivered?: boolean
  compact?: boolean
}) {
  const inputId = useId()
  if (!watch.canDeadline) return null
  if (delivered && watch.deadlineAt === null && !watch.editingDeadline && !watch.deadlineError) return null

  const warning = !delivered ? deadlineWarning(watch.deadlineAt, questEta, now) : null
  const blocker = warning?.blockerN !== undefined
    ? allQuests?.find(x => x.n === warning.blockerN && (!projectId || x.project === projectId))
    : undefined
  const formattedDeadline = watch.deadlineAt !== null ? formatLocalTime(watch.deadlineAt) : ""

  return (
    <section
      className="gq-deadline"
      aria-label="Quest deadline"
      data-compact={compact ? "true" : undefined}
      data-late={warning ? warning.kind : undefined}
    >
      {watch.editingDeadline ? (
        <form
          className="gq-deadline-form"
          onSubmit={e => {
            e.preventDefault()
            watch.saveDeadline()
          }}
        >
          <label htmlFor={inputId} className="gq-deadline-label">Local deadline</label>
          <input
            id={inputId}
            type="datetime-local"
            className="gq-deadline-input"
            value={watch.deadlineDraft}
            onChange={e => watch.setDeadlineDraft(e.currentTarget.value)}
            onKeyDown={e => {
              if (e.key === "Escape") {
                e.preventDefault()
                e.stopPropagation()
                watch.cancelDeadlineEditor()
              }
            }}
            disabled={watch.savingDeadline}
          />
          <p className="gq-deadline-hint">Saved in your local time zone.</p>
          <div className="gq-deadline-actions">
            <Button type="submit" kind="main" size="sm" loading={watch.savingDeadline}>Save deadline</Button>
            {watch.deadlineAt !== null && (
              <Button kind="quiet" size="sm" disabled={watch.savingDeadline} onClick={watch.clearDeadline}>Clear</Button>
            )}
            <Button kind="quiet" size="sm" disabled={watch.savingDeadline} onClick={watch.cancelDeadlineEditor}>Cancel</Button>
          </div>
        </form>
      ) : (
        <div className="gq-deadline-row">
          <span className="gq-deadline-text">
            <Icon name="calendar" size={14} />
            {watch.deadlineAt !== null ? (
              <span>
                {delivered ? "Deadline was " : "Deadline "}
                <strong>{formattedDeadline}</strong>
              </span>
            ) : (
              <span>No deadline set</span>
            )}
          </span>
          <div className="gq-deadline-actions">
            <Button
              kind="quiet"
              size="sm"
              className="gq-deadline-toggle"
              disabled={watch.savingDeadline}
              onClick={watch.openDeadlineEditor}
            >
              {watch.deadlineAt !== null ? "Edit deadline" : "Set deadline"}
            </Button>
            {watch.deadlineAt !== null && (
              <Button
                kind="quiet"
                size="sm"
                loading={watch.savingDeadline}
                icon={<Icon name="close" size={14} />}
                onClick={watch.clearDeadline}
              >
                Clear
              </Button>
            )}
          </div>
        </div>
      )}

      {watch.deadlineError && (
        <p className="gq-deadline-error" role="alert">
          <Icon name="alert" size={14} />
          <span>{watch.deadlineError}</span>
        </p>
      )}

      {warning && (
        <p className="gq-deadline-warn" data-kind={warning.kind} role="status">
          <Icon name="alert" size={14} />
          <span>
            {warning.lead}
            {warning.blockerN !== undefined && (
              blocker ? (
                <a className="gq-deadline-blocker" href={`#${questPath(blocker)}`}>Quest {warning.blockerN}</a>
              ) : (
                `Quest ${warning.blockerN}`
              )
            )}
            {warning.tail}
          </span>
        </p>
      )}
    </section>
  )
}
