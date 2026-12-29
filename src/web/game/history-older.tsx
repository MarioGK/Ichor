import { useCallback, useMemo, useRef, useState } from "react"
import { loadOlderQuests, useConnectionState, useLiveStore, useMoreQuests } from "../live.ts"
import historyOlderCss from "./history-older.css" with { type: "text" }
import { Button } from "./kit.tsx"
import { failureWords, olderFailure, outageReason, type OlderFailure } from "./older-failure.ts"

export type OlderPages = {
  more: number
  loading?: "page" | "all"
  failed?: { what: "page" | "all"; why: string }
  onLoad: (what: "page" | "all") => void
}

type Job = { project?: string; what: "page" | "all"; hellos: number; more: number; failure?: OlderFailure }

export function useOlderPages(project?: string): OlderPages {
  const more = useMoreQuests(project)
  const hellos = useLiveStore(s => s.hellos)
  const connected = useConnectionState() === "open"
  const reason = useLiveStore(s => outageReason(s.outage))
  const [job, setJob] = useState<Job>()
  const run = useRef(0)
  const mine = job?.project === project ? job : undefined
  const loading = mine && !mine.failure ? mine.what : undefined

  const onLoad = useCallback((what: "page" | "all") => {
    if (loading) return
    const turn = ++run.current
    const next: Job = { project, what, hellos, more }
    setJob(next)
    void loadOlderQuests({ project, ...(what === "all" && { all: true }) }).then(answer => {
      if (run.current !== turn) return
      const failure = olderFailure(answer)
      setJob(failure && { ...next, failure })
    })
  }, [loading, project, hellos, more])

  const failedWhat = mine?.failure && mine.hellos === hellos && mine.more === more ? mine.what : undefined
  const why = failedWhat && failureWords(mine?.failure, connected, reason)
  return useMemo(
    () => ({ more, loading, failed: failedWhat && { what: failedWhat, why: why ?? "" }, onLoad }),
    [more, loading, failedWhat, why, onLoad],
  )
}

export function OlderLoadNote({ why, subject = "quests" }: { why?: string; subject?: "quests" | "relics" }) {
  if (!why) return null
  return (
    <>
      <style>{historyOlderCss}</style>
      <p className="hist-older-note" role="status">
        <strong>Older {subject} did not load.</strong> {why}
      </p>
    </>
  )
}

export function OlderQuests({ more, loading, failed, onLoad }: OlderPages) {
  if (more <= 0) return null
  const label = (what: "page" | "all", usual: string) =>
    loading === what ? "Loading older…" : failed?.what === what ? `Try again (${what === "all" ? `all ${more}` : `${more} more`})` : usual
  return (
    <div className="hist-older">
      <style>{historyOlderCss}</style>
      <p className="hist-older-note" role="status">
        {failed && <><strong>Older quests did not load.</strong> {failed.why}</>}
      </p>
      <Button kind="quiet" size="sm" disabled={!!loading} onClick={() => onLoad("page")}>
        {label("page", `Load older quests (${more} more)`)}
      </Button>
      {more > 25 && (
        <Button kind="quiet" size="sm" disabled={!!loading} onClick={() => onLoad("all")}>
          {label("all", `Load all (${more})`)}
        </Button>
      )}
    </div>
  )
}
