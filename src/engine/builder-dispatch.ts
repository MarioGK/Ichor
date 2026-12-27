import { projectOrder } from "../project-first.ts"
import { firstGroup, orderGroup } from "../first.ts"
import { isLeftover } from "../leftovers.ts"
import { startRank } from "../line.ts"
import type { Wait } from "../models.ts"
import { all, get } from "../store.ts"
import { stepIsHeld } from "../stuck.ts"
import type { Run, Task } from "../types.ts"
import { builderRounds } from "./builder-rounds.ts"
import { hasBegun, tasksOf, type Kept, type KeptTask } from "./kept.ts"
import { scarcity } from "./scarcity.ts"
import { readyTasks } from "./ready-tasks.ts"

type Attempt = {
  task: Task
  model?: string
  start: (commit: () => void) => Promise<Run | Wait>
  resolve: (result: Run | Wait | Promise<Run | Wait>) => void
  reject: (error: unknown) => void
}

const pending = new Map<string, Attempt>()
const starting = new Set<string>()
// A refused placement keeps its position. A successful reservation rejoins
// behind everyone already waiting, ahead of later arrivals.
const tickets = new Map<string, number>()
let next = 0

export function eligibleBuilder(q: Kept, t: Task) {
  const p = get("project", q.project)
  if (!p || p.archived || q.state !== "working" || q.resuming || t.quest !== q.id ||
      q.undo?.state === "taking" || q.undo?.state === "bringing" ||
      t.state !== "waiting" || stepIsHeld(q, "task", t.n) ||
      (q.help?.case?.what === "twice" && q.help.pending?.do === "smaller")) return false
  const tasks = tasksOf(q)
  if (!hasBegun(q, tasks) && (q.began === undefined || q.resetBranch || q.behind?.length)) return false
  if (q.moved && !q.small && !q.reviewOnly && !t.run && t.role !== "repair") return false
  return t.after.every(n => tasks.some(x => x.n === n && x.state === "done"))
}

export function queueBuilder(task: Task, start: Attempt["start"], model?: string) {
  return new Promise<Run | Wait>((resolve, reject) => {
    if (pending.has(task.id) || starting.has(task.id)) return resolve({ wait: "The task is already starting." })
    if (!pending.size) queueMicrotask(dispatch)
    pending.set(task.id, { task, start, resolve, reject, model })
  })
}

function dispatch() {
  const batch = new Map(pending)
  pending.clear()
  try {
    const quests = all("quest").filter(q => !get("project", q.project)?.archived)
    const first = firstGroup(quests)
    const priority = orderGroup(quests.filter(q => first.groupIds.has(q.id)), quests, (a, b) => a.at - b.at || a.n - b.n)
    const ids = new Set([...batch.values()].map(x => x.task.quest))
    for (const id of tickets.keys()) if (get("quest", id)?.state !== "working") tickets.delete(id)
    const ordinary = quests.filter(q => ids.has(q.id) && !first.groupIds.has(q.id))
      .sort((a, b) => Number(!!b.small) - Number(!!a.small) || (a.ready ?? a.at) - (b.ready ?? b.at) || a.n - b.n)
    for (const q of ordinary) if (!tickets.has(q.id)) tickets.set(q.id, next++)
    // Recheck priority at placement, keeping fair turns within each rank.
    const now = Date.now()
    ordinary.sort((a, b) => Number(isLeftover(a)) - Number(isLeftover(b))
      || startRank(a, now) - startRank(b, now)
      || tickets.get(a.id)! - tickets.get(b.id)!)

    for (const tier of [priority, projectOrder(ordinary, quests)]) {
      const groups = tier.filter(q => ids.has(q.id)).map(q => {
        const tasks = tasksOf(q) as KeptTask[]
        return {
          quest: q.id,
          // A submitted start can outlive the process that reserved its slot.
          active: tasks.filter(t => starting.has(t.id) || (t.state === "waiting" && t.workerStart)
            || (t.state === "running" && t.run && !t.run.ended)).length,
          tasks: readyTasks(tasks, scarcity(get("project", q.project), tasks.map(t => batch.get(t.id)))).filter(t => batch.has(t.id)).map(t => t.id),
        }
      })
      const byQuest = new Map(groups.map(g => [g.quest, g]))
      // place + reserve happen synchronously. Never wait for Git, media or
      // a remote start. A blocked task spends no turn, so retry its sibling
      // before giving another quest an extra slot.
      const turns = builderRounds(groups).map(id => byQuest.get(batch.get(id)!.task.quest)!)
      for (const group of turns) {
        while (group.tasks.length) {
          const id = group.tasks.shift()!
          const attempt = batch.get(id)!
          const q = get("quest", group.quest)
          if (q && get("task", id) === attempt.task && eligibleBuilder(q, attempt.task)) {
            const result = attempt.start(() => {
              starting.add(id)
              tickets.set(group.quest, next++)
            })
            attempt.resolve(result.finally(() => starting.delete(id)))
          } else attempt.resolve({ wait: "The task changed." })
          batch.delete(id)
          if (starting.has(id)) break
        }
      }
    }
    for (const a of batch.values()) a.resolve({ wait: "The task changed." })
  } catch (error) {
    for (const a of batch.values()) a.reject(error)
  }
}
