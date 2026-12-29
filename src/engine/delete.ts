import { seraphRuns } from "../seraphim.ts"
import { closeQuestions } from "../ask.ts"
import { cleanupTiming, sweepQuestServers } from "../cleanup.ts"
import { deletedQuests } from "../deleted-quests.ts"
import { buildsOnNumbers } from "../first.ts"
import { forgetDeletedEta } from "../first-eta.ts"
import { rested } from "../leaders.ts"
import { canRejectQuest } from "../reject-quest.ts"
import { all, get, remove } from "../store.ts"
import { clearQuestHelp } from "../stuck.ts"
import { tasksOf, type Kept } from "./kept.ts"
import { planNeeds, staging, stagingMessage } from "./plan-release.ts"
import { act } from "./orders.ts"
import { halt } from "./threads.ts"
import { taskWaits } from "./waits.ts"

// Run the normal safe sweep without finish's branch removal or quest saves.
async function cleanup(project: string, id: string, n: number) {
  const valid = () => !get("quest", id) && !get("project", project)?.archived
    && deletedQuests().get(id)?.project === project && deletedQuests().get(id)?.n === n
  for (let i = 0; valid(); i++) {
    const p = get("project", project)
    if (!p) return
    const result = await sweepQuestServers(p, n, valid)
    const delay = cleanupTiming.waits[i]
    if (!result?.hasRetryable || delay === undefined) return
    await Bun.sleep(delay)
  }
}

/** Only for an owner-confirmed target. No await between validation, stop and removal. */
export function deleteQuest(projectId: string, questId: string, ownerId: string): { ok: boolean; why?: string } {
  const p = get("project", projectId)
  if (!p || p.archived || get("user", ownerId)?.role !== "owner")
    return { ok: false, why: "Only the owner of an active workspace can delete a quest." }
  const q = get("quest", questId) as Kept | undefined
  if (!q && deletedQuests().get(questId)?.project === projectId) {
    forgetDeletedEta(questId)
    return { ok: true }
  }
  if (!q || q.project !== projectId) return { ok: false, why: "Quest not found in this workspace." }
  if (staging(q)) return { ok: false, why: stagingMessage }
  if (planNeeds(q)) return { ok: false, why: "Another quest still needs this prerequisite." }
  if (!Number.isSafeInteger(q.n) || q.n <= 0 || all("quest").some(o => o.id !== q.id && o.project === projectId && o.n === q.n))
    return { ok: false, why: "The quest number is missing or ambiguous." }
  if ((q.state !== "stopped" && !canRejectQuest(q)) || q.may || q.pushed !== undefined || q.undo || q.broke
    || q.train || q.ride || q.turn?.with?.length || q.backWanted || q.earlier?.length
    || (q.before && ["pushing", "going", "delivered"].includes(q.before))
    || q.events?.some(e => e.what === "pushing" || e.what === "delivered" || e.step === "send"))
    return { ok: false, why: "This quest may already be part of a release." }

  for (const other of all("quest") as Kept[]) {
    if (other.project !== projectId || other.id === questId || other.state === "delivered" || other.state === "stopped") continue
    if (other.ride === q.n || other.turn?.with?.includes(q.n) || (!other.anyway &&
      (other.after?.includes(q.n) || other.behind?.includes(q.n) || buildsOnNumbers(other).includes(q.n))))
      return { ok: false, why: `Resolve the dependency in quest ${other.n} before deleting quest ${q.n}.` }
  }

  if (q.state !== "stopped") act(q, "stop")
  else clearQuestHelp(q.id)
  closeQuestions(q, "The quest was deleted.")
  const stopped = get("quest", questId)
  if (stopped?.state !== "stopped" || stopped.project !== projectId || stopped.pushed !== undefined)
    return { ok: false, why: "The quest changed before it could be deleted." }
  if (!stopped.closed || all("leader").some(l => l.quest === questId)) rested(stopped)
  const tasks = tasksOf(stopped)
  const runs = [stopped.leader, stopped.judge, stopped.short?.by, ...seraphRuns(stopped), ...tasks.flatMap(t => [t.run, t.check])]
  deletedQuests().set(questId, { project: projectId, n: stopped.n })
  forgetDeletedEta(questId)
  for (const task of tasks) {
    taskWaits.delete(task.id)
    remove("task", task.id)
  }
  remove("quest", questId)
  void Promise.all(runs.flatMap(r => r && !r.ended ? [halt(r)] : []))
    .then(() => cleanup(projectId, questId, stopped.n))
    .catch(e => console.error("Deleted quest cleanup failed", stopped.n, e))
  return { ok: true }
}
