import { get, isUnsaved } from "../store.ts"
import type { Task } from "../types.ts"
import { wakeQuest } from "../quests.ts"
import { type Kept, fresh, tasksOf } from "./kept.ts"
import { wait } from "./waits.ts"

const SAVE_MS = 4_000

export function partsUnsaved(q: Kept, tasks: Task[]): Promise<void> | undefined {
  const pending = tasks.filter(t => isUnsaved("task", t.id))
  if (pending.length) return waitForParts(q, pending)
}

async function waitForParts(q: Kept, pending: Task[]) {
  const end = performance.now() + SAVE_MS
  for (let delay = 10; pending.some(t => isUnsaved("task", t.id)) && performance.now() < end;) {
    await Bun.sleep(delay)
    delay = Math.min(100, delay * 2)
    if (fresh(q)?.state !== "working") return
  }
  const now = fresh(q)
  if (now?.state !== "working" || get("project", now.project)?.archived) return
  const tasks = tasksOf(now)
  if (tasks.every(t => t.state === "done") && tasks.some(t => isUnsaved("task", t.id)))
    wait(now, { wait: "Waiting for storage to save the finished tasks.", cause: "room" })
  else wakeQuest(q.id)
}
