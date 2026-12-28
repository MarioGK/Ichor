/** Quest Watch toggle, and late dependency warning (deferred with the quest page). */
import { useCallback, useEffect, useRef, useState } from "react"
import type { Quest } from "../../../types.ts"
import {
  deadlineWarning,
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
  error?: string
  notice?: string
  toggleWatch: () => void
}

type WatchData = {
  scopeKey: string
  watching: boolean
  deadlineAt: number | null
  loaded: boolean
  loading: boolean
  savingWatch: boolean
  error?: string
  notice?: string
}

const emptyData = (scopeKey: string): WatchData => ({
  scopeKey,
  watching: false,
  deadlineAt: null,
  loaded: false,
  loading: false,
  savingWatch: false,
})

/**
 * Manages quest.watch read, watch saves, reconnect refreshes,
 * stale-reply protection on quest/account switches.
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

  const [state, setState] = useState<WatchData>(() => emptyData(scopeKey))
  // Reset cleanly on quest/account switch.
  const current = state.scopeKey === scopeKey ? state : emptyData(scopeKey)

  useEffect(() => {
    if (state.scopeKey !== scopeKey) {
      readGenRef.current += 1
      watchGenRef.current += 1
      setState(emptyData(scopeKey))
    }
  }, [scopeKey, state.scopeKey])

  useEffect(() => {
    if (!canWatch || !questId || !connected) return
    const myScope = scopeKey
    const gen = ++readGenRef.current
    const watchGenAtStart = watchGenRef.current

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
          deadlineAt: parsed.state.deadlineAt,
        }
      })
    })
  }, [canWatch, questId, connected, reconnectKey, scopeKey])

  const toggleWatch = useCallback(() => {
    if (!canWatch || !questId || current.savingWatch) return
    const myScope = scopeKey
    const gen = ++watchGenRef.current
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
          deadlineAt: parsed.state.deadlineAt,
          notice: parsed.state.watching ? "Watching this quest." : "Stopped watching.",
        }
      })
    })
  }, [canWatch, questId, scopeKey, current.savingWatch, current.watching])

  return {
    canWatch,
    canDeadline,
    watching: current.watching,
    deadlineAt: current.deadlineAt,
    loaded: current.loaded,
    loading: current.loading,
    savingWatch: current.savingWatch,
    error: current.error,
    notice: current.notice,
    toggleWatch,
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
  deadlineAt = watch.deadlineAt,
}: {
  watch: QuestWatchController
  questEta?: QuestEtaWithWatch
  allQuests?: readonly Quest[]
  projectId?: string
  now: number
  deadlineAt?: number | null
}) {
  if (!watch.canDeadline) return null

  const warning = deadlineWarning(deadlineAt, questEta, now)
  if (!warning) return null
  const blocker = warning?.blockerN !== undefined
    ? allQuests?.find(x => x.n === warning.blockerN && (!projectId || x.project === projectId))
    : undefined

  return (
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
  )
}
