import { useCallback, useEffect, useState } from "react"
import { OLDER_QUESTS_MAX } from "../../../quest-window.ts"
import type { Quest } from "../../../types.ts"
import { change, liveSnapshot, loadOlderQuests, loadQuestById, questsHeard, retryConnection, useConnectionState, useLiveStore } from "../../live.ts"
import { failureWords, outageReason } from "../older-failure.ts"
import { lookUpQuest, type LookupResult } from "./older-lookup.ts"

export type QuestLookup =
  | { state: "loading"; again: boolean }
  | { state: "missing" }
  | { state: "failed"; why: string; connected: boolean; retry: () => void }

export const isQuest = (q: Quest, project: string | undefined, questId: string, n?: number) =>
  q.project === project && (q.id === questId || (n !== undefined && q.n === n))

/** Loads a quest that is not on this page: once for each connection, and again when somebody asks. */
export function useOlderQuest(found: boolean, project: string | undefined, questId: string, n?: number): QuestLookup {
  const connected = useConnectionState() === "open"
  const opening = useLiveStore(s => s.state === "opening")
  const reason = useLiveStore(s => outageReason(s.outage))
  const hellos = useLiveStore(s => s.hellos)
  const person = useLiveStore(s => `${s.me?.id ?? ""} ${s.me?.role ?? ""}`)
  const [attempt, setAttempt] = useState(0)
  const [settled, setSettled] = useState<{ subject: string; round: string; result: LookupResult }>()
  const subject = JSON.stringify([person, project, questId])
  const round = `${hellos}:${attempt}`

  useEffect(() => {
    if (found) { setSettled(undefined); return }
    if (!connected || !questId) return
    let current = true
    void lookUpQuest({
      current: () => current,
      has: () => [...questsHeard()].some(q => isQuest(q, project, questId, n)),
      ...((n === undefined || !project) && { one: () => loadQuestById(questId, project) }),
      more: () => liveSnapshot().moreQuests?.[project ?? ""] ?? 0,
      page: () => loadOlderQuests({ project, limit: OLDER_QUESTS_MAX }),
      every: () => change("quests.older", { project, all: true }, 15_000),
    }).then(result => { if (current && result) setSettled({ subject, round, result }) })
    return () => { current = false }
  }, [found, connected, project, questId, n, subject, round])

  const retry = useCallback(() => {
    if (liveSnapshot().state === "open") setAttempt(x => x + 1)
    else retryConnection()
  }, [])

  const known = settled?.subject === subject ? settled : undefined
  // What Ichor confirmed stays true while the connection is away.
  if (known?.result === "missing" && (!connected || known.round === round)) return { state: "missing" }
  if (opening) return { state: "loading", again: false }
  if (!connected) return { state: "failed", why: failureWords(undefined, false, reason), connected, retry }
  if (known?.round === round && typeof known.result === "object") return { state: "failed", why: failureWords(known.result, true, reason), connected, retry }
  return { state: "loading", again: attempt > 0 }
}
