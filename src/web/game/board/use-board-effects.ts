/**
 * Tracks real-event quest transitions for localized board flash, part-done bar fill,
 * and live-victory highlights.
 */
import { useEffect, useRef, useState } from "react"
import type { Quest, Task } from "../../../types.ts"

export function useQuestChangeMarks(
  quests: readonly Quest[],
  tasksByQuest: ReadonlyMap<string, Task[]>,
): {
  changedIds: Record<string, true>
  partDoneIds: Record<string, true>
  justLiveIds: Record<string, true>
} {
  const prevStateRef = useRef<Map<string, { state: Quest["state"]; doneTasks: number; fp: string }>>(new Map())
  const [changedIds, setChangedIds] = useState<Record<string, true>>({})
  const [partDoneIds, setPartDoneIds] = useState<Record<string, true>>({})
  const [justLiveIds, setJustLiveIds] = useState<Record<string, true>>({})

  useEffect(() => {
    const next = new Map<string, { state: Quest["state"]; doneTasks: number; fp: string }>()
    const newlyChanged: string[] = []
    const newlyPartDone: string[] = []
    const newlyLive: string[] = []

    for (const q of quests) {
      const qTasks = tasksByQuest.get(q.id) ?? []
      const doneT = qTasks.filter(t => t.state === "done").length
      const runT = qTasks.filter(t => t.state === "running").length
      const fp = `${q.state}|${q.round}|${doneT}/${qTasks.length}|${runT}|${q.wants?.model ?? ""}|${q.anyway ? 1 : 0}|${q.first?.at ?? 0}|${q.firstFor ?? 0}`
      next.set(q.id, { state: q.state, doneTasks: doneT, fp })
      const prev = prevStateRef.current.get(q.id)
      if (!prev) continue
      const becameLive = prev.state !== "delivered" && q.state === "delivered"
      if (becameLive) newlyLive.push(q.id)
      else if (prev.fp !== fp) newlyChanged.push(q.id)
      if (!becameLive && doneT > prev.doneTasks) newlyPartDone.push(q.id)
    }
    prevStateRef.current = next

    if (newlyLive.length) {
      setJustLiveIds(cur => {
        const copy = { ...cur }
        for (const id of newlyLive) copy[id] = true
        return copy
      })
    } else if (newlyPartDone.length) {
      setPartDoneIds(cur => {
        const copy = { ...cur }
        for (const id of newlyPartDone) copy[id] = true
        return copy
      })
    }

    if (!newlyChanged.length && !newlyPartDone.length && !newlyLive.length) return
    if (newlyChanged.length) {
      setChangedIds(cur => {
        const copy = { ...cur }
        for (const id of newlyChanged) copy[id] = true
        return copy
      })
    }
    const timer = setTimeout(() => {
      if (newlyChanged.length) {
        setChangedIds(cur => {
          const copy = { ...cur }
          for (const id of newlyChanged) delete copy[id]
          return copy
        })
      }
      if (newlyPartDone.length) {
        setPartDoneIds(cur => {
          const copy = { ...cur }
          for (const id of newlyPartDone) delete copy[id]
          return copy
        })
      }
      if (newlyLive.length) {
        setJustLiveIds(cur => {
          const copy = { ...cur }
          for (const id of newlyLive) delete copy[id]
          return copy
        })
      }
    }, 2000)
    return () => clearTimeout(timer)
  }, [quests, tasksByQuest])

  return { changedIds, partDoneIds, justLiveIds }
}
