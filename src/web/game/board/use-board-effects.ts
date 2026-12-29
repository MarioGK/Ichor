/** Short-lived board feedback for real changes, independent of unrelated feed updates. */
import { useEffect, useRef, useState } from "react"
import type { Project, Quest, Task } from "../../../types.ts"
import { confirmedDelivery } from "../delivery.ts"

type Snapshot = { state: Quest["state"]; doneTasks: number; fp: string }
type Marks = Map<string, number>
const empty = () => ({ changedIds: new Map<string, number>(), partDoneIds: new Map<string, number>(), justLiveIds: new Map<string, number>() })

export function useQuestChangeMarks(
  quests: readonly Quest[],
  tasksByQuest: ReadonlyMap<string, Task[]>,
  projectById: ReadonlyMap<string, Project>,
) {
  const prevStateRef = useRef(new Map<string, Snapshot>())
  const [marks, setMarks] = useState(empty)

  useEffect(() => {
    const next = new Map<string, Snapshot>()
    const updates = empty()
    const expires = performance.now() + 2000
    for (const q of quests) {
      const qTasks = tasksByQuest.get(q.id) ?? []
      const doneT = qTasks.filter(t => t.state === "done").length
      const runT = qTasks.filter(t => t.state === "running").length
      const fp = `${q.state}|${q.round}|${doneT}/${qTasks.length}|${runT}|${q.wants?.model ?? ""}|${q.anyway ? 1 : 0}|${q.first?.at ?? 0}|${q.firstFor ?? 0}`
      next.set(q.id, { state: q.state, doneTasks: doneT, fp })
      const prev = prevStateRef.current.get(q.id)
      if (!prev) continue
      if (prev.state !== "delivered" && q.state === "delivered") {
        if (confirmedDelivery(q, projectById.get(q.project)?.live)) updates.justLiveIds.set(q.id, expires)
        continue
      }
      if (prev.fp !== fp) updates.changedIds.set(q.id, expires)
      if (doneT > prev.doneTasks) updates.partDoneIds.set(q.id, expires)
    }
    prevStateRef.current = next
    if (!Object.values(updates).some(map => map.size)) return
    setMarks(current => ({
      changedIds: new Map([...current.changedIds, ...updates.changedIds]),
      partDoneIds: new Map([...current.partDoneIds, ...updates.partDoneIds]),
      justLiveIds: new Map([...current.justLiveIds, ...updates.justLiveIds]),
    }))
  }, [quests, tasksByQuest, projectById])

  // One timer for the next deadline. New marks may extend their own deadline only.
  useEffect(() => {
    let first = Infinity
    for (const map of Object.values(marks)) for (const end of map.values()) first = Math.min(first, end)
    if (!Number.isFinite(first)) return
    const timer = setTimeout(() => {
      const now = performance.now()
      const active = (map: Marks) => new Map([...map].filter(([, end]) => end > now))
      setMarks(current => ({
        changedIds: active(current.changedIds),
        partDoneIds: active(current.partDoneIds),
        justLiveIds: active(current.justLiveIds),
      }))
    }, Math.ceil(first - performance.now()))
    return () => clearTimeout(timer)
  }, [marks])

  return marks
}
