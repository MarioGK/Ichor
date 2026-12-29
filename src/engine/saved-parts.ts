/**
 * A quest leaves its finished parts behind only after storage has them.
 *
 * Every document is saved on its own, so a quest can be stored as delivered while the last save of its task still waits.
 * A crash then keeps that task as running for ever, because nothing looks at the parts of a delivered quest again.
 * While the quest is still `working`, the same crash is harmless: the part is taken up again.
 *
 * The step waits, never the store: everything else that happens to the quest is saved at once.
 */
import { get, isUnsaved } from "../store.ts"
import type { Task } from "../types.ts"
import { wakeQuest } from "../quests.ts"
import { type Kept, fresh, tasksOf } from "./kept.ts"
import { wait } from "./waits.ts"

/** Shorter than the shutdown waits for a step. The next tick looks again. */
const SAVE_MS = 4_000

/** Synchronous on the ready path so nothing can change between the final
 * task check and the move. Poll only this quest's outstanding writes. */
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
  // Re-enter the normal step with fresh tasks, including edits, any new part,
  // or a newer task from another writer replacing our pending save.
  if (tasks.every(t => t.state === "done") && tasks.some(t => isUnsaved("task", t.id)))
    wait(now, { wait: "Waiting for storage to save the finished tasks.", cause: "room" })
  else wakeQuest(q.id)
}
